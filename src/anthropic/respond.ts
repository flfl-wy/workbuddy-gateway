/**
 * 响应方向：上游的 OpenAI 形状 → Anthropic Messages 形状。
 *
 * ## 三条不能违背的规则（都由 SDK 的类型强制，写错会被真实客户端拒绝）
 *
 * 1. **`ToolUseBlock.caller` 是必填的**（`@anthropic-ai/sdk` 0.123.0 的
 *    `messages.d.ts:2824`）。缺失它，严格客户端（以及 SDK 自己的类型断言）
 *    会判定这不是一个合法的 Message。值固定是 `{type:'direct'}`——那是
 *    「模型直接发起」的意思，与我们的场景相符。
 * 2. **`usage` 的四个字段都要在**，且 `input_tokens` / `output_tokens` 是
 *    `number | null`，而 `cache_*` 也是 `number | null`。缺失字段比 null 更糟：
 *    有的客户端会读出一个 undefined 然后算错上下文占用。
 * 3. **`stop_reason` 必须是 `StopReason` 枚举里的值**，不是 OpenAI 的那套。
 *
 * @module workbuddy-agent-gateway/anthropic/respond
 */

import type { Aggregated } from '../openai/sse.ts'

/** Anthropic 的 content block（只声明我们产出的三种）。 */
export type AnthropicOutBlock =
  | { type: 'text', text: string }
  | { type: 'thinking', thinking: string, signature: string }
  | { type: 'tool_use', id: string, name: string, input: unknown, caller: { type: 'direct' } }

/** Anthropic 的 usage。 */
export interface AnthropicUsage {
  input_tokens: number
  output_tokens: number
  cache_creation_input_tokens: number | null
  cache_read_input_tokens: number | null
}

/** Anthropic 的完整 Message 响应。 */
export interface AnthropicMessageResponse {
  id: string
  type: 'message'
  role: 'assistant'
  model: string
  content: AnthropicOutBlock[]
  stop_reason: string | null
  stop_sequence: string | null
  usage: AnthropicUsage
  /** 上游扩展：本次扣了多少积分（Anthropic 没有这个字段，放在顶层是被容忍的）。 */
  credit?: number
}

/** Anthropic 的 StopReason 枚举。 */
export type AnthropicStopReason = 'end_turn' | 'max_tokens' | 'stop_sequence' | 'tool_use' | 'pause_turn' | 'refusal' | 'model_context_window_exceeded'

/**
 * `finish_reason` → `stop_reason`。
 *
 * 只有这四个映射是确定的；其余（包括上游可能新增的值）落到 `end_turn`，
 * 因为「回答自然结束」是最不误导的默认——把它说成 `max_tokens` 会让客户端
 * 以为被截断了，进而自动续写，那是更糟的错误。
 */
export function stopReasonOf(finishReason: string): AnthropicStopReason {
  switch (finishReason) {
    case 'tool_calls':
    case 'function_call':
      return 'tool_use'
    case 'length':
      return 'max_tokens'
    case 'stop':
      return 'end_turn'
    case 'content_filter':
      return 'refusal'
    default:
      return 'end_turn'
  }
}

/**
 * 把聚合后的上游结果转成一个 Anthropic Message。
 *
 * content 的顺序刻意是 **thinking → text → tool_use**：
 * Anthropic 自己的流里也是先 `thinking` 再正文，最后工具调用；把 thinking
 * 放到后面会让某些客户端在渲染时先显示答案再显示推理，观感错乱。
 */
export function toAnthropicMessage(aggregated: Aggregated, model: string): AnthropicMessageResponse {
  const content: AnthropicOutBlock[] = []

  if (aggregated.reasoning !== '') {
    content.push({
      type: 'thinking',
      thinking: aggregated.reasoning,
      // Anthropic 用 signature 做 thinking 的完整性校验。上游没有这个签名，
      // 而空字符串会让部分客户端判为无效；用一段可识别的占位值，并在
      // 下次发回时由 `request.ts` 忽略它（我们只取 thinking 文本）。
      signature: 'workbuddy-gateway',
    })
  }

  if (aggregated.content !== '') {
    content.push({ type: 'text', text: aggregated.content })
  }

  for (const call of aggregated.toolCalls) {
    content.push({
      type: 'tool_use',
      id: call.id === '' ? `toolu_${Math.random().toString(36).slice(2, 14)}` : call.id,
      name: call.function.name,
      // OpenAI 的 arguments 是 JSON 字符串，Anthropic 要 object。
      // 解析失败时给空对象而不是抛错：把一个坏参数变成一次空调用，
      // 好过让整个响应 500——客户端至少能看到工具被调用了。
      input: parseArguments(call.function.arguments),
      caller: { type: 'direct' },
    })
  }

  // 完全空的回答也要有一个 text block：`content: []` 会让部分客户端崩。
  if (content.length === 0) content.push({ type: 'text', text: '' })

  const usage = usageOf(aggregated)

  return {
    id: aggregated.id.startsWith('msg_') ? aggregated.id : `msg_${aggregated.id}`,
    type: 'message',
    role: 'assistant',
    model: aggregated.model === '' ? model : aggregated.model,
    content,
    stop_reason: aggregated.toolCalls.length > 0 ? 'tool_use' : stopReasonOf(aggregated.finishReason),
    stop_sequence: null,
    usage: usage.usage,
    ...(usage.credit === undefined ? {} : { credit: usage.credit }),
  }
}

/** 解析工具参数；坏 JSON 退化成空对象。 */
export function parseArguments(raw: string): unknown {
  if (raw.trim() === '') return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    return parsed
  } catch {
    return {}
  }
}

/**
 * usage 映射。
 *
 * **`input_tokens` 必须包含缓存部分**：Anthropic 的语义是「这次请求的输入总量」，
 * 而它自己的 `cache_read_input_tokens` 是其中一个子集（用来算折扣价）。
 * 上游给的 `prompt_tokens` 已经是总量，所以直接对应，不要减去 cache——
 * 减去会让客户端算出的上下文占用偏小，进而**提前触发压缩或超限**。
 */
export function usageOf(aggregated: Aggregated): { usage: AnthropicUsage, credit?: number } {
  const raw = aggregated.usage ?? {}
  /**
   * **`input_tokens` 必须减去缓存命中数。**
   *
   * ## Anthropic 规范：三个 input 字段互不重叠
   *
   * ```
   * input_tokens + cache_read_input_tokens + cache_creation_input_tokens
   *   = 本次请求的全部输入
   * ```
   *
   * 而 WorkBuddy 上游的 `prompt_tokens` 是**含缓存的全部输入**
   * （实测：`prompt_tokens=2407`，其中 `cache_hit=2176`、`cache_miss=231`）。
   *
   * 之前直接把 `prompt_tokens` 当成 `input_tokens`，于是同一个请求在
   * Anthropic 协议下报 `input_tokens=35766` + `cache_read=34176`，
   * 客户端一加就是 **两倍** —— 这正是「两个协议 token 差近一倍」的根因。
   *
   * 现在按规范减掉缓存，两种协议的语义就一致了。
   */
  const totalPrompt = typeof raw.prompt_tokens === 'number' ? raw.prompt_tokens : 0
  const output = typeof raw.completion_tokens === 'number' ? raw.completion_tokens : 0
  /**
   * 缓存命中：**上游用 `prompt_cache_hit_tokens`，不是 Anthropic 的
   * `cache_read_input_tokens`**。
   *
   * ## 这是「DSH 客户端缓存命中率一直显示 0%」的根因
   *
   * WorkBuddy 的上游是 OpenAI 形状，它报的缓存字段是
   * `prompt_cache_hit_tokens`；`cache_read_input_tokens` 这个 Anthropic 专有
   * 字段**它从来不给**（实测恒为 0 / undefined）。
   *
   * 之前这里直接读 `cache_read_input_tokens`，于是永远拿到 0，
   * DSH 侧算出的命中率恒为 0% —— 而网关自己的账本（读的是
   * `prompt_cache_hit_tokens`）显示有命中。
   *
   * 实测（同一段长 system 提示词连发两次，直连上游）：
   * ```
   * 第 1 次: cache_read_input_tokens=0, prompt_cache_hit_tokens=0
   * 第 2 次: cache_read_input_tokens=0, prompt_cache_hit_tokens=1024
   * ```
   *
   * 取两者中**有值的那个**：优先 Anthropic 原生字段（万一将来上游真给了），
   * 否则用 WorkBuddy 的字段名。
   */
  const cacheReadRaw = typeof raw.cache_read_input_tokens === 'number' && raw.cache_read_input_tokens > 0
    ? raw.cache_read_input_tokens
    : (typeof raw.prompt_cache_hit_tokens === 'number' ? raw.prompt_cache_hit_tokens : undefined)
  const cacheRead = cacheReadRaw === undefined || cacheReadRaw === 0 ? null : cacheReadRaw

  /**
   * 新增输入 = 全部输入 − 缓存命中。下界取 0：
   * 万一上游报的命中数大于总数（理论上不该发生），也不给出负数。
   */
  const input = Math.max(0, totalPrompt - (cacheRead ?? 0))

  /**
   * 缓存写入（Anthropic 的 `cache_creation_input_tokens`）。
   *
   * 上游的对应概念是 `prompt_cache_miss_tokens`——但那个数包含**所有**
   * 未命中的输入，不等于「本次新写入缓存」的量。两者语义不同，
   * 不做等价转换（宁可留空，也不报一个含义不同却看起来合理的数）。
   */
  const cacheCreation = typeof raw.cache_creation_input_tokens === 'number' ? raw.cache_creation_input_tokens : null
  const credit = typeof raw.credit === 'number' ? raw.credit : undefined
  return {
    usage: {
      input_tokens: input,
      output_tokens: output,
      cache_creation_input_tokens: cacheCreation,
      cache_read_input_tokens: cacheRead,
    },
    ...(credit === undefined ? {} : { credit }),
  }
}
