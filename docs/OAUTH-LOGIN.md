# 扫码登录：让网关不需要 DSH 插件也能加账号

> 这是「网关能独立运行」的最后一环。在此之前，Gateway 的账号只能来自
> `~/.dsh/workbuddy-vault/`——而那个目录通常由 **DSH 插件**或桌面 App 填充。
> 有了扫码登录，网关可以自己产生第一个账号。

---

## 一、协议（两个请求 + 一个轮询）

```
POST {base}/v2/plugin/auth/state?platform=workbuddy
  → { code:0, data:{ state, authUrl } }

用户在浏览器打开 **authUrl**（不要自己拼！）
  authUrl = https://www.codebuddy.cn/login?platform=workbuddy&state=<state>

GET  {base}/v2/plugin/auth/token?state=<state>
  → 未授权: { code:11217, msg:"login ing..." }      ← 这是「还没好」，不是失败
  → 已授权: { code:0, data:{ accessToken, ... } }

GET  {base}/v2/plugin/account                         → { code:0, data:{ uid, nickname, ... } }
```

### ⚠️ 登录 URL 必须用上游返回的 `authUrl`

**不要自己拼 `${base}/login?state=...`** —— 那会漏掉 `platform=workbuddy`。

这是踩过的真实缺陷：漏了那个参数之后，用户扫码授权，**上游登录页一直转圈**
——授权结果不回写到 `/auth/token`，网关永远看到 `code:11217 login ing...`，
于是页面也永远停在「等待扫码授权」。

上游的 `oauthStart` 优先取 `authUrl`（候选字段 `authUrl` / `auth_url` /
`url` / `Url`），自己拼只是兜底。照它的形状来才不会漏参数。

`base` 是**计费域**，不是聊天域：

| 区域 | 登录主机 |
| --- | --- |
| cn | `https://www.codebuddy.cn` |
| global | `https://www.workbuddy.ai` |

**不能用 `copilot.tencent.com`** —— 那个主机没有登录接口，填错它登录会永远失败。

---

## 二、为什么自己实现，不复用上游

上游的 `oauthStart` / `oauthPoll` 在源码里是独立函数（只依赖 `fetch` 与几个
纯工具），但它们被打包进了 `lib/index.js`——那个文件顶层依赖宿主包，**独立进程
加载不了**，而共享 chunk 里没有它们。

所以本模块按上游协议独立实现。好在它很短，且上游实现本身就是最好的规格说明：
本文件的每个请求形状都对照过上游的 `oauthStart` / `oauthPoll` / `collectAccount`。

---

## 三、与上游一致的三件事

1. **不自己渲染二维码**。网关把上游的登录页 URL 给页面，用户在浏览器打开它。
   上游插件也是 `window.open(loginUrl)`。
2. **未完成 ≠ 失败**。用户扫码需要几十秒，中间每次轮询都必须返回
   `done:false`。上游没答 `code` 0/200 时也是这个。
3. **身份可以从 JWT 兜底**。资料接口答空时，解开 token 的未签名 payload 取
   `sub` / `nickname`。这**不是认证**——token 已由 `/auth/token` 接受过，
   每个字节都是上游可控的，只用作显示名与账号 id 的种子。

---

## 四、登录成功后凭据去哪

直接写进本机凭据库，走上游的 `addOAuthAccount(credential)`：

- 遍历 `~/.dsh/workbuddy-vault/`，按 `sha256(uin)` 算账号 id
- 写入 `<region>/<accountId>.json`
- 清掉该账号「被删除」的隐藏记录（`forgetDismissal`）
- 失效扫描缓存

**桌面 App 的登录不受影响**——这个流程只写插件自己的 vault，从不碰桌面端文件。

---

## 五、页面上的交互

点「扫码登录」后：

1. 向 `/admin/login/start` 申请 `state`，拿到 `loginUrl`
2. **不自动跳转**，只把链接摆出来，由「打开登录页」按钮决定何时打开
   （早期版本会 `window.open` 直接开新标签，那是替用户做了它没要求过的动作）
3. 显示 10 分钟倒计时
4. 每 2 秒轮询一次 `/admin/login/poll`
5. 成功后显示账号名并自动刷新页面；失败显示具体原因

轮询**单次失败会重试**——网络抖动不该让整个登录作废。

---

## 六、修掉的一个测试盲区（值得记）

写「资料接口答空时从 JWT 兜底」这条测试时，我用了这个写法：

```ts
if (!result.done || 'error' in result) return   // ← 危险
expect(result.account.uid).toBe('jwt-user')
```

变异验证时把 JWT 兜底删掉，**测试仍然全绿**。原因：删掉兜底后 `result` 变成
`{done:true, error:...}`，`'error' in result` 为真 → 直接 `return` →
**后面的断言从未执行**。

正确写法是先断言「没有 error」，让失败在那里就红：

```ts
expect('error' in result ? result.error : undefined).toBeUndefined()
if (!result.done || 'error' in result) return
```

修完后重做变异，立刻变红。全仓搜索发现另外两处同样写法，一并修了。

> 教训：`if (something) return` 当守卫条件**恰好是故障表现**时，
> 它会把测试变成恒绿。守卫条件要么与断言互斥，要么先断言再返回。

---

## 七、`code:11217` 是「还没好」，不是错误

上游在用户还没完成授权时返回：

```json
{"code":11217,"msg":"login ing...","requestId":"..."}
```

网关必须把它判成 `done:false`（继续轮询），而不是失败。判据与上游一致：
`code !== 0 && code !== 200` 就是「还没好」。

反过来说，**如果 `11217` 一直出现而用户明明已经授权了**，那几乎一定是登录 URL
少了 `platform` 参数（见第一节）。

---

## 八、实测记录

环境：macOS / Node 24.15.0 / 上游 5.25.2 / 2026-11-20

| 项 | 结果 |
| --- | --- |
| 真实上游 `POST /auth/state` | ✓ 返回 state 与 loginUrl |
| 国内版登录主机 | ✓ `www.codebuddy.cn/login?state=…` |
| 未扫码时轮询 | ✓ `{ ok: true, done: false }`（不是错误） |
| 会话不存在 | ✓ 提示「重新发起扫码登录」 |
| 跨区域会话 | ✓ 拒绝（防止串号） |
| 页面渲染 | ✓ 「添加账号 / 扫码登录」卡片 + 倒计时 + 三个按钮 |

467 个测试全绿。四组变异：未完成当失败（1 红）、登录主机写成 copilot（2 红）、
JWT 兜底删除（1 红，修了盲区后才捕获）、code 200 不认（1 红）。

---

## 九、删除账号（同一个凭据库的另一半）

账号表每行有一个「删除」。它走上游的 `removeAccount(accountId)`：
加文件锁 → 删 `<region>/<accountId>.json` → **写入「已删除」名单**
（`.dismissed.json`，重新扫描时按它过滤）→ 失效扫描缓存。

### 三道护栏

1. **`confirm:true`** —— 一个空 POST 不该删掉任何东西。
2. **名字核对** —— 页面提交 `{index, expectName}`，服务端核对「第 index 行的
   名字」确实等于 `expectName` 才动手。只靠序号，一次过早的点击就可能删掉
   另一个账号（两次采集之间账号表可能变动，例如刚扫码加了一个）。
   不符时返回 409 并说明「账号表已变化，请刷新后再删」。
3. **不允许删最后一个** —— 删光之后网关没有任何可用凭据，而它不一定能立刻
   扫码登录（例如网络连不上登录服务）。留一个是「让用户还能回来」的最低保证。

### 页面用序号提交，不用 id

延续本页的隐私约定：账号 id 不出现在任何响应与表单里。按钮上是
`data-remove-index`（行序号）与 `data-remove-name`（用于确认框显示与核对），
没有 id。

### 实测（隔离环境，不碰真实账号）

复制一份 vault 到临时 `DSH_HOME`，在其中删除第一个账号：
**19 个 → 18 个**，`removeAccount` 返回 `true`；重新构造 store（模拟重启后
重新扫描）**仍是 18 个**——被删的没有回来。

---

## 十、还没做的

- **真正的二维码渲染**：目前靠浏览器打开上游登录页（那里有二维码）。
  如果要「网关页面里直接显示二维码」，需要上游提供二维码图片接口——目前没有。
- **国际版网页登录**：上游国际版是浏览器登录页（没有二维码），协议相同，
  但本网关只在 cn 上实测过。
