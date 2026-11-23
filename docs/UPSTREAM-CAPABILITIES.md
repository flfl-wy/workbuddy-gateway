# 上游「能力」页的 12 项：网关移植了哪些

> 对照项：`dsh-connect-workbuddy` 插件「设置 → WorkBuddy → 能力」分栏。
> 逐项按**源码实际行为**核对，不看配置名。

---

## 一、总表

| 上游能力 | 网关状态 | 核查方式 |
| --- | --- | --- |
| CN 网关主机覆盖 | ✅ **已实现**（本轮补上） | `src/upstream/runtime.ts` 传 `cnBase` 读取器给上游 client |
| 记录真实输入（`keepPromptLast`） | ✅ **已实现**（本轮补上） | `prepareChatBody(body, { keepPromptLast })` |
| 模型启用/禁用 | ✅ 有 | `models.enabledModelIds`（列表过滤 + 请求拒绝） |
| 图片白名单 | ✅ 有 | `models.imageModelIds` ∩ 厂商核验表 |
| 可关思考 | ✅ 有 | `models.offModelIds` |
| 允许调用本机 CodeBuddy CLI | ❌ 无 | 无 `ctx.tools.register`、无 `/codebuddy` |
| 允许模型自主生图 | ❌ 无 | 无 `/v2/images/generations` 调用 |
| 允许模型自主生视频 | ❌ 无 | 无 `/v2/videos/generations` 调用 |
| 在输入框工具栏显示积分读数 | ❌ 无 | 网关是独立进程，没有宿主输入框可挂 |
| 显示新出现的模型 | ❌ 无 | — |
| 用量页记成官方客户端（`usageIdentity`） | ❌ 无 | — |
| 会话标题改用轻量模型 | ❌ 无 | — |
| 渠道校验后自动重发「继续」 | ❌ 无 | — |
| 把历史思考从请求里删掉 | ❌ 无 | — |
| 在侧边栏显示 | ❌ 无 | 网关是独立进程，没有宿主侧边栏 |

**为什么多数「没有」是合理的，不是遗漏：**

- **生图 / 生视频 / CLI 三条是需要注册 Agent 工具的能力**。网关不是 DSH 插件，
  它没有 `ctx.tools` 去注册工具；它的消费者是外部 Agent（Claude Code、Cline 等），
  那些工具应该由**宿主**去提供。网关能做的只是把这些上游能力暴露成 HTTP 接口——
  那是另一件事，本轮没做。
- **输入框读数 / 侧边栏 / 用量页 / 会话标题**都依赖宿主 UI 或宿主请求生命周期。
  网关看不到宿主的输入框，也拦不到宿主的标题请求。这些能力**只能**在插件里做。
### 「继续」重发：结构上不可能，不是没做

上游的实现（`src/channel-continue.ts`）依赖两个**宿主 API**：

```ts
ctx.on('session/event', listener)   // 监听宿主会话的失败事件
agents.get(sessionId)               // 向那个会话追加一条消息（followup）
```

核心引擎还直接 import 了 `@deepseek-ai/dsh-llm`（`channel-continue.ts:69`）。

而网关是**无状态 HTTP 代理**。查证过：网关里唯一的 `session` 是 OAuth 登录会话
（`src/server/oauth.ts:86`），**不存在任何 Agent 会话概念**。它不知道「这一轮失败了」，
也没有入口「往会话里再发一条消息」。

所以这个能力**只能**由宿主提供。用户已确认不做（2026-11-21）。

> 附带的后果：11128 被拒时，网关的救援只有**上游那三级**（中性头 + 两档零宽扰动），
> 没有「换一轮重发」。这一点在 `/v1/*` 的错误响应里是可见的——它会把上游的
> 原文带回去，Agent 侧可以自己决定要不要重发。

### 删历史思考：技术上可做，用户选择不做

上游的实现（`src/adapter.ts:1214` `dropThinkingBlocks`）操作的是 **pi-ai 的 `Context`
对象**——按 `messageIndex` / `blockIndex` 删掉 `thinking` 类型的块。

网关拿到的是 OpenAI 协议的 JSON（`assistant` 消息里的 `reasoning_content` 字段），
结构不同。但**效果可以等价**：把那个字段从历史消息里删掉即可，不需要宿主。

**为什么没做**：代价是真的，而且网关场景下可能更大。上游注释原话——

> 模型看不到自己之前的思考，而这个代价是真的（那是它的工作记忆，不是装饰）。

外部 Agent（Claude Code、Cline 等）自己管理对话历史；如果它们把
`reasoning_content` 当作上下文的一部分带回来，删掉它会改变模型行为。用户已确认
保持现状（2026-11-21）。

**如果你以后需要它**（典型场景：11128 反复报，且被拒文本里含 thinking 内容），
这是一个**改请求体、不依赖宿主**的改动，可以直接在能力 tab 里加开关。

---

## 二、本轮补上的两项（它们之前是「配置项存在但不生效」）

### `cnBase`：CN 网关主机覆盖

**之前的状态**：字段写在 `config/types.ts`、也在管理页「配置」分栏里显示，
但 `runtime.ts` / `main.ts` / `load.ts` **没有任何读取**。用户在界面上填了主机，
填了也不会生效——典型的「界面摆设」。

**现在**：交给上游 client 的是一个**读取器**（`() => string`），由上游的
`resolveCnGateway` 做允许清单校验：

- 必须是 `https`（明文 base 会把 Bearer token 裸露在网络上）；
- 主机必须是 `copilot.tencent.com` / `tencentbuddy.com` / `workbuddy.cn` /
  `codebuddy.cn` 的子域；
- 被拒绝时返回空串 → 上游用内置网关，**并且启动时打一条说清原因的告警**。

最后那条告警很重要：用户填了主机却拿到默认值，如果没有任何提示，他会去查一个
自己早就修好的网络问题（上游 `cn-gateway.ts:118` 的注释讲的就是这件事）。

**国际区不传这个值**：国际 token 按品牌绑定，换主机只会 401。

### `keepPromptLast`：把注入块挪到真实输入之前

**之前的状态**：同样是字段存在、从不读取——`prepareChatBody(body)` 的第二个
参数一直没传，所以上游那个开关永远走默认值 `false`。

**现在**：按配置传给上游。实测效果：

```
关闭时（末条是注入块）：
  ["<acp>m001</acp>帮我看看这个 bug", "Current runtime context...", "<system-reminder>..."]
开启时（末条是真实输入）：
  ["Current runtime context...", "<system-reminder>...", "帮我看看这个 bug"]
```

用途：上游用量页的「请求」列取自 body 里**最后一条** `user` 消息。开启后那一列
才记的是你真正说的话，而不是注入块。

**默认关闭**：它改变的是消息顺序，属于上游会数到的东西。

---

## 三、以后要补哪些（如果你需要）

按价值排序，以及各自的前提：

| 能力 | 工作量 | 前提 |
| --- | --- | --- |
| 生图 `POST /v1/images/generations` | 中 | 复用上游 `image-gen.ts`；需要逐区授权开关（网关不知道你是否同意花钱） |
| 生视频 `POST /v1/videos/generations` | 中 | 异步任务 + 轮询，比生图复杂 |
| `usageIdentity`（用量页身份） | 小 | 纯头改动，但证据是报告者账号级的，本网关未复现 |
| `sessionTitle`（标题改轻量模型） | 小 | 需要识别宿主的标题请求模板——网关看到的是外部 Agent 的请求，模板不同 |

**CLI 路线与「继续」不建议移植**：前者要 spawn 本机 CodeBuddy CLI 进程，而网关的
消费者是外部 Agent，语义不成立；后者依赖宿主 `agent.followup` API。

---

## 四、能力 tab：只放真能生效的

管理页有一个「能力」分栏，里面**只列真的会改变网关行为的项**：

| 项 | 类型 | 默认 | 作用 |
| --- | --- | --- | --- |
| 允许图片输入 | 开关 | 开 | 关掉后任何带图片的请求被 400 拒绝 |
| 记录真实输入（`keepPromptLast`） | 开关 | 关 | 把注入块挪到真实输入之前 |
| 用量页记成官方客户端（`usageIdentity`） | 开关 | 关 | 会话 id 改 UUIDv7 格式 + `X-Request-ID` |
| 会话亲和键（`stableConversationId`） | 开关 | 关 | 从请求前缀派生 `X-Conversation-ID` |
| 渠道指纹扰动 | 下拉 | `failure` | `off` / `failure` / `always` 三档 |
| CN 网关主机 | 输入框 | 空 | 需通过允许清单，否则忽略并告警 |

**自动签到不在这里**：它的开关只在「账号」分栏——那里和签到的结果表、成员
勾选放在一起才讲得清。若两个地方都能改，用户会看到两个独立开关，而它们实际
是同一项设置。同理，`/admin/capability/save` **不接受** `checkinEnabled`：
一个界面上没有的字段若仍被接口接受，就成了隐蔽通道（curl 一下就能改一项他
在页面上找不到的设置）。

**没有放进来的**：生图、生视频、调用本机 CodeBuddy CLI、宿主输入框读数、
侧边栏、会话标题、用量页身份之外的宿主功能。「继续」重发也没有。

理由同第二节：它们要么需要注册 Agent 工具（网关没有 `ctx.tools`），要么依赖
宿主 UI 或宿主请求生命周期。**一个不可用的开关比没有开关更糟**——用户会以为
自己开了某个能力，实际什么也没发生。

### 为什么 `stableConversationId` 网关默认关、上游默认开

上游 5.24.15 起默认 `true`，依据是 #275 的冻结单变量实验（87.1pp）。但那个实验
测的是「同一账号、同一模型、同一提示前缀」下的缓存命中。

网关前面坐着**任意多个外部 Agent**，它们的请求前缀通常各不相同。照搬上游的
默认值，等于让所有网关用户承担一个在这个拓扑下**没被验证过**的形状变化。
所以网关默认关，并由用户在能力 tab 里显式打开。

---

## 五、核查方法（供复核）

```bash
# 逐项搜实现，而不是搜配置名
for k in cnBase keepPromptLast usageIdentity sessionTitle channelRejectContinue; do
  printf "%-22s " "$k"
  grep -rl "$k" src/ | grep -v '\.d\.ts' | tr '\n' ' '; echo
done

# 是否注册过 Agent 工具
grep -rn "tools.register" src/

# 是否有生图/生视频调用
grep -rn "images/generations\|videos/generations" src/
```

判断标准：**一个能力算「有」，必须能在运行时找到读取它的地方**。
只出现在 `config/types.ts` 与 `admin/snapshot.ts`（页面显示）里的字段，
是「配置项存在但不生效」。
