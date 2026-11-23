# workbuddy-agent-gateway

把本机登录的 **WorkBuddy** 积分，暴露成**本地任意 Agent 都能调用**的 OpenAI 兼容 HTTP API。

同时支持 **OpenAI** 与 **Anthropic** 两套兼容面。底层复用 [`dsh-connect-workbuddy`](https://github.com/dingminhua/dsh-connect-workbuddy) 的凭据发现、上游协议、渠道救援与请求整形逻辑——**不复制它的代码**，而是以 npm 依赖的方式引用（机制见 [docs/UPSTREAM-SYNC.md](docs/UPSTREAM-SYNC.md)）。

> **上游版本锁定在 `5.25.2`，不带 caret。** 桥接层依赖的是上游**打包产物的内部结构**（chunk 布局、压缩后的导出别名），比 API 契约更脆——一次 minor 升级若改了 tsdown 配置，网关会在启动时直接起不来。升级请手动改 `package.json` 版本号 → `npm install` → `npm test`（含契约测试）→ 起服务确认日志里的「已桥接」一行正常。变更记录见 [CHANGELOG.md](CHANGELOG.md)。

> ⚠️ **先读风险。** WorkBuddy 没有开放 API，本项目与上游插件一样属于非官方接入。上游服务条款对未经授权的第三方接入设有限制，使用本项目**可能导致账号或功能受限、甚至封禁**。网关会让**更多程序、更高频率**地使用同一批账号，风险高于只装插件。仅限个人学习研究、仅驱动你自己的账号。详见上游 README 的免责声明。

---

## 当前状态

**OpenAI 与 Anthropic 两套兼容面均已可用。**

| 能力 | 状态 |
| --- | --- |
| `POST /v1/chat/completions`（`stream: true`） | ✅ |
| `POST /v1/chat/completions`（`stream: false`，网关侧聚合） | ✅ |
| `POST /anthropic/v1/messages`（Anthropic，`stream: true`） | ✅ |
| `POST /anthropic/v1/messages`（Anthropic，`stream: false`） | ✅ |
| `POST /anthropic/v1/messages/count_tokens` | ✅ 估算（见限制） |
| `GET /v1/models`（含积分倍率） | ✅ |
| 工具调用双向（OpenAI `tool_calls` ⇄ Anthropic `tool_use`） | ✅ |
| 推理内容（`reasoning_content` ⇄ Anthropic `thinking`） | ✅ 保留 |
| token 鉴权 + 来源 IP 白名单 | ✅ |
| **Web 管理页面** `GET /admin`（分栏式：概览 / 账号 / **模型** / 配置 / 接入，**无鉴权**） | ✅ |
| **模型配置**：启用/禁用、图片白名单、默认推理档位、上下文预算、可关思考 | ✅ 页面上可写 |
| **重启按钮**：页面上重启网关（保存模型后生效用） | ✅ 无需 token |
| **账号池配置界面**：勾选入池账号、开关自动换号、换号上限 | ✅ 页面上可写 |
| **积分显示**：顶部总积分（多账号之和 + 临期提示）、逐账号余额 | ✅ |
| **配置导入/导出**：网关配置导出、从插件 cordis.patch.yml 导入 | ✅ |
| **账号凭据迁移**：导出 access_token 到另一台机器，格式与插件互通 | ✅ |
| **账号探测**：网关自己发真实请求测可用性（独立于上游，手动触发） | ✅ |
| **日志**：账号变更 / 签到 / 上游异常 / 配置保存，凭据自动打码 | ✅ |
| **账号备注**：给账号记「这是谁的号」，显示为 `账号名（备注）` | ✅ |
| **扫码登录**：页面上添加账号，凭据直接写进本机凭据库（不需要 DSH 插件） | ✅ |
| **每日签到**：一键签到所有账号 + 每天 8:00 自动签到（默认关闭） | ✅ |
| **CN 网关主机覆盖**（透传上游，含允许清单校验） | ✅ |
| **`keepPromptLast`**（注入块挪到真实输入之前） | ✅ |
| 图片输入（按厂商核验表判定，不信上游 `supportsImages`） | ✅ |
| 账号池自动换号（可用优先 → 快过期先花 → 积分高 → 凭据新） | ✅ |

实测（2026-11-20）：

- 官方 `openai` SDK 7.62.0：非流式、流式、工具调用三项通过
- 官方 `@anthropic-ai/sdk` 0.123.0：非流式、流式、工具调用、**完整多轮工具往返**、`count_tokens`、错误体形状 全部通过
- 图片：`glm-5.2`（核验为纯文本）带图被拒并说明原因；`deepseek-v4.1-flash`（核验多模态）带图正确答出「红色」
- 账号池：读到上游 22 条真实测量、19 个账号各自独立 id；换号路径跑通

---

## 快速开始

### 1. 先确保上游能读到账号

```bash
dsh plugin --profile desktop exec dsh-connect-workbuddy doctor
```

只要上游能在 DSH 里正常用，这里就应该能读到凭据。若报「凭据加密但 App 不在场」，请安装并登录 WorkBuddy 桌面端，或用 `WORKBUDDY_APP_EXECUTABLE` 指定其位置。

### 2. 装依赖并构建

```bash
npm install
npm run build
```

### 3. 生成一个 token 并启动

```bash
export WORKBUDDY_GATEWAY_TOKEN="sk-$(openssl rand -hex 24)"
npm start
```

启动日志会打印上游版本、挂到的 chunk、账号数、监听地址：

```
[gateway] 上游 5.25.2（chunk=host-heartbeat-BDwQzVNz.js, 别名=127 条）已桥接
[gateway] 区域 cn：找到 19 个账号
[gateway] 监听 http://127.0.0.1:8099
```

### 4. 看管理页面

浏览器直接打开，**不需要 token**：

```
http://127.0.0.1:8099/admin
```

五个分栏：**概览**（健康检查 + 账号池）、**账号**（脱敏后的账号表）、
**模型**（可勾选、可保存）、**配置**（逐项标出来源：默认值/配置文件/环境变量）、
**接入**（路由表 + 上游桥接）。支持 `#models` 这类锚点直达某个分栏。

**模型分栏是可写的**：勾选启用、图片、可关思考与默认档位后点「保存」，
写入 `~/.workbuddy-gateway/config.json` 的 `models` 块。
支持**全选 / 全不选**、**从 WorkBuddy 刷新**；已勾选的模型排在前面，
**未勾选的也一并列出（灰显）**，方便随时勾回来。**保存后需重启网关生效**
（配置在启动时读入），页面上会明确提示这一点。

页面底部的**「重启网关」**按钮直接完成这件事：进程关掉 server、确认端口释放后
拉一个接替者进程，页面自动轮询并在恢复后刷新。实测约 500ms 中断。
它**不需要 token**，但只接受 POST 且必须带 `{"confirm":true}`——见
[docs/RESTART.md](docs/RESTART.md)。

**配置分栏**支持导入 / 导出。注意网关与插件是**两套独立配置**（共享凭据库，
但各管各的配置项）——详见 [docs/CONFIG-TRANSFER.md](docs/CONFIG-TRANSFER.md)。
从插件导入时，会逐条列出「搬了什么、哪些没搬、为什么」。

五个配置字段各自的强制点：

| 字段 | 效果 |
| --- | --- |
| `enabledModelIds` | 不在名单里的模型**不出现在列表，且请求被 400 拒绝** |
| `imageModelIds` | 只有「核验为多模态 **且** 在名单里」的模型能收图 |
| `defaultEfforts` | 请求未带档位时补上；显式指定时不覆盖 |
| `contextBudgets` | 压低上报的 `context_length`（只能压小） |
| `offModelIds` | 名单外收到 `off` 会被改成正数档位，而不是发出去换一个 400 |

也可以拿同一份数据的 JSON：

```bash
curl -H "Authorization: Bearer $WORKBUDDY_GATEWAY_TOKEN" \
  http://127.0.0.1:8099/admin/diagnostics.json
```

它**只读**：不修改任何配置，也不发起任何上游请求（账号表读本地凭据库与池状态文件，两者都免费）。

**关于「无鉴权」**：页面不需要 token，因此安全性由三件事承担——

1. 默认只监听 `127.0.0.1`，暴露面限于本机；
2. 账号标识符（uin/uid 的哈希）**不出现在页面上**（上游 `docs/DESIGN.md:543` 的隐私约定），账号名里的手机号打码成 `134****1546`；
3. `auth.allowIps` 白名单仍生效，非白名单来源连页面都拿不到。

若你把监听地址改成非回环，页脚与启动日志都会明确提示暴露面变大。

### 5. 接入你的 Agent

**Anthropic 客户端（Claude Code、Cline 等）：**

```python
from anthropic import Anthropic

client = Anthropic(
    base_url="http://127.0.0.1:8099/anthropic",   # 注意 /anthropic 前缀
    api_key="sk-你刚才生成的那个",   # 走 x-api-key 头，网关两种都接受
)

message = client.messages.create(
    model="deepseek-v4.1-flash",
    max_tokens=1024,
    messages=[{"role": "user", "content": "你好"}],
)
print(message.content)
```

**OpenAI 客户端：**

```python
from openai import OpenAI

client = OpenAI(
    base_url="http://127.0.0.1:8099",   # 不带 /v1 也可以（两种写法都支持）
    api_key="sk-你刚才生成的那个",
)

resp = client.chat.completions.create(
    model="deepseek-v4.1-flash",
    messages=[{"role": "user", "content": "你好"}],
)
print(resp.choices[0].message.content)
```

---

## 配置

优先级：**命令行参数 > 环境变量 > 配置文件 > 内置默认**。

配置文件默认在 `~/.workbuddy-gateway/config.json`（可选，不存在也能跑）：

```json
{
  "listen": { "host": "127.0.0.1", "port": 8099 },
  "auth": {
    "token": "sk-换成一个足够长的随机值",
    "allowIps": ["192.168.1.0/24"],
    "trustProxy": false
  },
  "account": {
    "region": "cn",
    "accountId": "可选：钉死某个账号",
    "poolMembers": [],
    "poolEnabled": false,
    "allowImages": true
  },
  "upstream": { "channelPerturbation": "failure" }
}
```

### 环境变量

| 变量 | 说明 |
| --- | --- |
| `WORKBUDDY_GATEWAY_TOKEN` | **必填**。调用方携带的 token，少于 16 字符拒绝启动 |
| `WORKBUDDY_GATEWAY_HOST` / `_PORT` | 监听地址与端口（默认 `127.0.0.1:8099`） |
| `WORKBUDDY_GATEWAY_REGION` | `cn` 或 `global` |
| `WORKBUDDY_GATEWAY_ACCOUNT_ID` | 钉死使用的账号（上游 accountId） |
| `WORKBUDDY_GATEWAY_POOL_MEMBERS` | 逗号分隔的账号白名单 |
| `WORKBUDDY_GATEWAY_ALLOW_IPS` | 逗号分隔的来源 IP / CIDR 白名单 |
| `WORKBUDDY_GATEWAY_TRUST_PROXY` | `1`/`true` 时读 `X-Forwarded-For` |
| `WORKBUDDY_GATEWAY_POOL_ENABLED` | `1`/`true` 时启用账号池自动换号 |
| `WORKBUDDY_GATEWAY_MAX_FAILOVER` | 换号上限（1-20，默认 3） |
| `WORKBUDDY_GATEWAY_ALLOW_IMAGES` | `0`/`false` 时拒绝一切图片输入 |

### 安全默认值

- **默认只监听 `127.0.0.1`**。绑到非回环地址会在启动时打印警告。
- **token 为空直接拒绝启动**——一个无鉴权的对外端口会让同机任何程序花光你的积分。
- **`X-Forwarded-For` 默认不信**，因为任何直连客户端都能伪造它。只有网关确实在你自己控制的反向代理后面时才开 `trustProxy`。
- 来源 IP 闸门**先于** token 校验：不在白名单的来源连「token 对不对」都问不到。

---

## 为什么不能直接 `import 'dsh-connect-workbuddy'`

上游的根入口是给 DSH 宿主用的，顶层静态 import 了 `@earendil-works/pi-ai` 等三个宿主包，独立进程里会 `ERR_MODULE_NOT_FOUND`。

本项目从上游的**共享 chunk** 取符号，并用「扫目录 + 反向解析 import 别名表」的办法不写死文件名与压缩后的短名。完整原理、失败模式与修法见 **[docs/UPSTREAM-SYNC.md](docs/UPSTREAM-SYNC.md)**；Anthropic 层的协议对照见 **[docs/ANTHROPIC-COMPAT.md](docs/ANTHROPIC-COMPAT.md)**。

上游升级后：

```bash
node scripts/sync-upstream.mjs --update   # 升级 + 检查契约
npm test                                  # 含契约测试
```

退出码 0 就说明无需改代码。

---

## 开发

```bash
npm run typecheck   # 类型检查
npm test            # 44 个单元测试 + 上游契约测试
npm run build       # 编译到 lib/
npm run check       # 上面三步串跑
```

测试不碰网络、不花积分（契约测试只读 `node_modules` 里的上游产物）。

### 目录

```
src/
├── main.js 所在：main.ts       入口、参数解析、启动自检
├── config/    types.ts          配置形状（每个字段都写了为什么存在）
│               load.ts          环境变量/文件/命令行合并 + 校验
├── upstream/  bridge.ts         ★ 与上游的唯一接缝
│               runtime.ts       凭据、模型、chat 的上游封装
├── openai/    sse.ts            SSE 解析与聚合（纯函数，可单测）
│               routes.ts        /v1/chat/completions 与 /v1/models
├── server/    failover.ts       换号与图片检测（两条路由共用一份）
│               restart.ts        进程自重启（关 server → 等端口 → 拉起接替者）
│               checkin.ts        签到规则（纯函数：该签谁、8 点怎么算）
│               checkin-scheduler.ts  自动签到的定时器与状态
│               oauth.ts          扫码登录（按上游协议独立实现）
│     admin/account-transfer.ts   账号凭据导出/导入（跨机迁移）
├── admin/     snapshot.ts       诊断数据（纯函数；token 不出现，账号 id 出站前删除）
│               save-models.ts    模型配置的写入（读-改-写、原子、只改 models 块）
│               page.ts           页面渲染（分栏结构参照上游卡片；escapeHtml 是核心职责）
│               styles.ts         样式（--dsw-alias-* 主题变量对齐上游）
│               routes.ts         /admin 路由（无鉴权，来源白名单仍生效）
├── anthropic/ request.ts        Anthropic ⇄ OpenAI 请求转换（最不对称的一层）
│               respond.ts       响应转换（含 caller/usage 必填字段）
│               stream.ts        SSE 事件生命周期状态机（自己造事件）
│               routes.ts        /v1/messages 与 count_tokens
└── server/    auth.ts           常数时间 token 比对、IP 白名单
               http.ts           路由分发与闸门顺序
test/
├── upstream-contract.spec.ts   ★ 上游契约（同步机制本身）
├── sse.spec.ts                 工具调用按 index 合并等易错点
├── auth.spec.ts                鉴权与来源限制
├── anthropic-request.spec.ts   tool_result 拆分、参数 object⇄string
├── anthropic-stream.spec.ts    事件生命周期、块边界推断、caller 必填
└── anthropic-routes.spec.ts    校验、状态码/错误类型映射、token 估算
scripts/sync-upstream.mjs        升级 + 契约检查
```

---

## 已知限制

- **只支持一个区域**实例（`cn` 或 `global`）。两个区域各起一个进程即可。
- **账号池只读上游的测量，自己不发起探测**。网关读 `$DSH_HOME/.workbuddy-pool.<region>.json`（上游插件做「测试」时写下的结论），因此**首次使用前请在 DSH 里对账号跑一次测试**，否则池内所有账号都是「未测试」状态（按默认可用参与）。
- **网关不写回池状态文件**。那是上游插件的所有物，两个进程同时对它做非原子更新没有好处；换号过程中的失败只写网关自己的日志。
- **不换号的四类失败**：`client`（400，换谁都一样）、`model_busy`、`model_queue`、`channel_reject`。前三类是模型/请求的事实，最后一类网关扫的是提示内容——换号只会白烧额度。
- **非流式请求会读干整条流再聚合**，因此比流式多占内存；长回答时建议用 `stream: true`。
- **上游只支持流式**（`prepareChatBody` 无条件把 `stream` 设成 `true`），所以 `stream: false` 是网关侧聚合出来的，不是上游原生支持。
- **限流按请求体积触发**（上游实测约 20k token 能过、30k 被拒），长对话可能中途 429；上游把重置时间写在**响应体**而不是 `Retry-After` 头里。
- **`count_tokens` 是估算不是真算**。上游没有等价的计数端点，所以网关按「ASCII 4 字符/token、CJK 1 字符/token」估算，并且**刻意偏高**：低估会让客户端塞太多内容、然后在真实请求时撞限流；高估只是让它早一点压缩。不要把它当精确值。
- **Anthropic 的 `top_k` / `metadata` 会被丢弃**：OpenAI 协议没有等价物，塞进扩展字段只会增加被上游网关拒绝的面积。
- **Anthropic 的 `thinking` 签名是占位值**（`workbuddy-gateway`），不是真实签名。上游不提供签名，而空字符串会被部分客户端判为无效。网关在收到 `thinking` 时只取文本、忽略签名，所以往返是安全的；但**不要把这个响应转发给真正的 Anthropic 服务**。
- **渠道校验 11128** 的救援完全依赖上游的三级阶梯（中性头 + 零宽扰动）。这是军备竞赛，上游收紧就失效——失效时表现为 400，网关不做额外处理。

---

## 致谢

本项目的能力几乎全部来自上游 [dingminhua/dsh-connect-workbuddy](https://github.com/dingminhua/dsh-connect-workbuddy)（MIT，Copyright (c) 2026 LaoDing）：凭据发现与多账号、上游协议与请求头、渠道救援阶梯、请求体整形、模型目录解析。本项目只新增了「对外 HTTP 兼容层」与「桥接/同步机制」。

---

## 许可证

MIT。与 WorkBuddy、腾讯、DeepSeek 均无关联，未获其授权或认可。
