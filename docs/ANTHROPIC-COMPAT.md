# Anthropic 兼容层：协议对照与实现说明

> **base URL**：`http://host:port/anthropic`（不是根路径）。
> Anthropic SDK 自己拼 `/v1/messages`，所以实际请求落到 `/anthropic/v1/messages`。
> OpenAI 面仍在根路径（`/v1/chat/completions`），两者互不穿透。

> 这份文档记录「Anthropic Messages API」与「上游 OpenAI 兼容协议」之间的每一条
> 不对称，以及网关是怎么处理的。它是 `src/anthropic/**` 的设计依据，也是将来
> 排查兼容问题的第一份材料。

---

## 零、两条 base URL 的边界

| 面 | base URL | 实际路径 |
| --- | --- | --- |
| OpenAI | `http://host:port`（也接受 `/v1` 后缀） | `/chat/completions`、`/models` |
| Anthropic | `http://host:port/anthropic` | `/anthropic/v1/messages`、`/anthropic/v1/messages/count_tokens` |

**交叉访问一律 404**：`/v1/messages`（根下）与 `/anthropic/v1/chat/completions`
都不通。

**OpenAI 面为什么接受两种写法**：OpenAI 官方 SDK 的默认 baseURL 是
`https://api.openai.com/v1`——它**自带** `/v1`，资源路径是 `/chat/completions`。
所以 `OPENAI_BASE_URL=http://host:port` 时 SDK 拼出 `/chat/completions`，
而 `=http://host:port/v1` 时拼出 `/v1/chat/completions`。两种在真实用户里都
常见，只支持一种会让另一种拿到一个看起来像「网关坏了」的 404。Anthropic SDK
的 baseURL 不带 `/v1`，所以那一面没有这个歧义。这不是疏漏——一套协议只在一个 base URL 下服务，混着来会让「这个请求
归谁管」变成需要逐个判断的事。

实现上，`normalizeRoutePath()` 把 `/anthropic` 前缀剥掉，于是内部路由仍然只认
`/v1/messages`；分发层再用 `anthropic` 标志把两套协议隔开。归一化与策略分开，
是为了将来加第二个前缀时只改一处。

## 一、请求方向（`request.ts`）

| 概念 | Anthropic | OpenAI | 实现要点 |
| --- | --- | --- | --- |
| system | 顶层 `system` 字段（字符串或 text block 数组） | `messages[0].role='system'` | 两种形态都支持；**没有 system 时不补**，把「补默认 system 头」留给上游唯一那处实现（它有一条 `You are a helpful assistant.`，且网关无法区分「真没发」和「上游补的」） |
| 消息内容 | `content` 可以是字符串或 block 数组 | 同样两态 | 单 text block 降级成纯字符串（更符合上游习惯） |
| 工具调用 | assistant 的 `tool_use` block，`input` 是 **object** | `tool_calls[].function.arguments` 是 **JSON 字符串** | `JSON.stringify(input)`；`input` 为 undefined 时给 `{}` |
| 工具结果 | user 消息里的 `tool_result` block，**可多个** | 每条一个 `role:'tool'` 消息 | **拆开**。合成一条会让模型看到一堆 JSON 而不是工具结果，它随后会胡编答案且不报错 |
| 工具结果顺序 | 无规定 | tool 消息应紧随触发它的 assistant 消息 | 工具结果排在用户追问**之前** |
| 工具定义 | `input_schema` | `parameters` | 字段改名 |
| 工具选择 | `{type:'auto'}` / `{type:'any'}` / `{type:'tool',name}` / `{type:'none'}` | `'auto'` / `'required'` / `{type:'function',...}` / `'none'` | `any → 'required'`；未给时**不输出**该字段 |
| 图片 | `{type:'image', source:{type:'base64', media_type, data}}` | `{type:'image_url', image_url:{url}}` | base64 → data URL；`url` 源直通 |
| thinking | `{type:'thinking', thinking, signature}` | 上游扩展字段 `reasoning_content` | 取 `thinking` 文本，**忽略 signature**（见下） |
| `top_k` / `metadata` | 有 | 无等价物 | 丢弃，不塞进扩展字段 |
| `stop_sequences` | `stop_sequences` | `stop` | 改名 |

### 为什么「没有 system 时不补」

上游的 `prepareChatBody` 已经会确保首条是 system。网关若也补一条，会出现两个
默认值来源，且**网关无法知道上游补了什么**。所以网关只在真的有 system 时传，
把这件事留给唯一的那处实现。

---

## 二、响应方向（`respond.ts`）

### SDK 强制的三件事

依据 `@anthropic-ai/sdk` **0.123.0** 的 `resources/messages/messages.d.ts`：

1. **`ToolUseBlock.caller` 是必填**（`:2824`）。缺失会让严格客户端判为非法
   Message。值固定 `{type:'direct'}`（「模型直接发起」）。
2. **`usage` 四个字段都要在**：`input_tokens`、`output_tokens`、
   `cache_creation_input_tokens`、`cache_read_input_tokens`，且都是
   `number | null`。缺字段会让客户端读出 undefined 然后算错上下文占用。
3. **`stop_reason` 必须是 `StopReason` 枚举**（`:2295`）：
   `end_turn` / `max_tokens` / `stop_sequence` / `tool_use` / `pause_turn` /
   `refusal` / `model_context_window_exceeded`。

### 映射表

| 上游 `finish_reason` | Anthropic `stop_reason` |
| --- | --- |
| `tool_calls` / `function_call` | `tool_use` |
| `length` | `max_tokens` |
| `stop` | `end_turn` |
| `content_filter` | `refusal` |
| 其它未知值 | `end_turn`（不猜 `max_tokens`——那会让客户端以为被截断而自动续写） |

### `input_tokens` 不能减 cache

Anthropic 的语义里 `input_tokens` 是**输入总量**，`cache_read_input_tokens` 是
其中一个**子集**（只用于算折扣价）。上游的 `prompt_tokens` 已经是总量，所以直接
对应。若减去 cache，客户端算出的上下文占用会偏小 → **提前压缩或撞超限**。

### thinking 的签名是占位值

上游不提供 thinking 签名。空字符串会被部分客户端判为无效，所以填
`workbuddy-gateway` 作为可识别的占位值。网关在**接收** thinking 时只取文本、
忽略签名，因此网关内部的往返是安全的。

⚠️ **不要把这些响应转发给真正的 Anthropic 服务**——签名无效会导致校验失败。

---

## 三、流式事件（`stream.ts`）

### 事件生命周期

Anthropic 的流是**带生命周期的对象**，不是一串 delta：

```
event: message_start        ← 声明外层（id/model/usage）
event: content_block_start  ← 每个块显式开（带 index）
event: content_block_delta  ← 块内增量
event: content_block_stop   ← 显式关
event: message_delta        ← 只带 stop_reason 与最终 usage
event: message_stop
```

上游的 OpenAI 流**没有这些边界**：它在同一个 `delta` 里混着
`content` / `reasoning_content` / `tool_calls`。所以网关必须**从无边界流里推断
边界**，这是一个状态机：

| 上游出现的字段 | 网关的动作 |
| --- | --- |
| 首个 chunk | 发 `message_start`（usage 在它之前读，否则 `input_tokens` 永远是 0） |
| `reasoning_content` 首次出现 | 关旧块 → 开 thinking 块（`content_block_start` 带 `{type:'thinking',...}`） |
| `content` 首次出现且当前不是 text 块 | 关旧块 → 开 text 块 |
| `tool_calls[].index` 首次出现 | 关旧块 → 开 tool_use 块（带 `id` 与 `name`） |
| 流结束 | 关当前块 → `message_delta` → `message_stop` |

### `input_json_delta` 必须原样透传

工具参数在流式下是**不完整的 JSON 分片**（例如 `{"city"` 与 `:1}`）。
客户端自己拼接。所以：

- **不能** `JSON.parse` 再序列化——分片本身就不是合法 JSON，必然失败；
- 必须原样放进 `partial_json`。

这一条有专门的测试钉住（`test/anthropic-stream.spec.ts` 的「参数分片走
input_json_delta，且保证是原始分片」），并用变异验证确认过：把它改成解析成
object 会让两条测试变红。

### `event:` 行不能省

Anthropic 的 SSE 用 `event:` 行声明类型，SDK 据此分发。只发 `data:` 会让 SDK
拿不到 type 而**直接丢掉事件**——症状是流看起来正常但什么也没收到。

---

## 四、错误体形状

Anthropic 客户端读：

```json
{ "type": "error", "error": { "type": "invalid_request_error", "message": "..." } }
```

OpenAI 客户端读：

```json
{ "error": { "message": "...", "type": "...", "code": ... } }
```

**形状错了客户端只会显示 "unknown error"**，把真实原因（凭据过期、限流、
内容拒绝）全丢掉。所以网关按**路径**选择错误体形状：`/v1/messages*` 用
Anthropic 形状（含鉴权失败与 404），其余用 OpenAI 形状。

### 错误类型映射

Anthropic 的 `error.type` 是一个封闭集合。用错类型不会让客户端崩，但会让它
做出错误的自动处置（把 `api_error` 当可重试、或对 `authentication_error`
反复重试）。

| 上游 kind | HTTP | `error.type` |
| --- | --- | --- |
| `session_dead` | 401 | `authentication_error` |
| `account_restricted` | 403 | `permission_error` |
| `soft_rate` / `model_busy` / `model_queue` / `hard_credit` | 429 | `rate_limit_error` |
| `policy_reject` / `channel_reject` / `client` | 400 | `invalid_request_error` |
| `not_found` | 404 | `not_found_error` |
| `server` | 502 | `api_error` |

`hard_credit` 用 429 而不是 402：402 不在 Anthropic 的语义里，而 429 能让
客户端走它已有的退避逻辑。

---

## 五、`count_tokens` 是估算

上游没有等价的计数端点。网关按「ASCII 4 字符/token、CJK 1 字符/token」估算，
外加每条消息 4 token 的结构开销。

**刻意偏高**：

- 低估 → 客户端以为还能塞，实际请求时撞 429 / 超限；
- 高估 → 客户端早一点压缩，代价小得多。

这个取舍必须让人知道，所以它同时出现在 README 的「已知限制」与
`routes.ts` 的注释里——一份只写在代码里、用户看不到的取舍等于没有取舍。

---

## 六、实测记录

环境：macOS / Node 24.15.0 / 上游 `dsh-connect-workbuddy` 5.25.2 /
`@anthropic-ai/sdk` 0.123.0 / 2026-11-20

| 项 | 结果 |
| --- | --- |
| 非流式 `messages.create` | ✓ 返回 thinking + text 两个 block，`stop_reason: end_turn` |
| 流式 `messages.stream` | ✓ 六种事件全部收到，文本正确拼接 |
| 工具调用（非流式） | ✓ `stop_reason: tool_use`，`caller: {type:'direct'}` |
| **完整多轮工具往返** | ✓ 第 1 轮要求调工具；第 2 轮把结果发回，模型正确读到 `25°C` 并作答 |
| `count_tokens` | ✓ 返回 21 |
| 错误体（缺 max_tokens） | ✓ 400 + `invalid_request_error` + 中文原文 |
| 错误体（错 token） | ✓ 401 + `authentication_error` |
