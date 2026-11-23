/**
 * 流式方向：上游的 OpenAI chunk 流 → Anthropic 的 SSE 事件流。
 *
 * ## 为什么这一层必须"造事件"而非映射
 *
 * Anthropic 的流不是「一串 delta」，而是一个**带生命周期的对象**：
 *
 * ```
 * message_start            ← 先声明外层（id/model/usage）
 *  content_block_start(0)  ← 每个块显式开
 *   content_block_delta(0)  ← 块内增量（text / thinking / input_json）
 *  content_block_stop(0)   ← 显式关
 *  content_block_start(1)
 *   …
 *  content_block_stop(1)
 * message_delta           ← 只带 stop_reason 与最终 usage
 * message_stop
 * ```
 *
 * 上游的 OpenAI 流没有这些边界（它一次性在 delta 里混着 content /
 * reasoning_content / tool_calls）。所以网关必须**从无边界流里推断边界**：
 *
 * - 正文与思考各自是一个 `content_block`：类型切换时关掉旧的、开一个新的。
 * - 每个 `tool_calls[].index` 是一个独立的 `tool_use` block；它的参数走
 *   `input_json_delta`（**分片字符串**，客户端自己拼）。
 *
 * 这个「推断边界」的状态机是本模块的全部复杂度，也正因如此它被写成一个
 * 独立的、可被单测穷举的类。
 *
 * @module workbuddy-agent-gateway/anthropic/stream
 */

import type { AnthropicStopReason } from './respond.ts'

/** Anthropic 的一个流事件。 */
export type AnthropicEvent = Record<string, unknown>

/** 当前打开的块。 */
type OpenBlock =
  | { kind: 'text', index: number }
  | { kind: 'thinking', index: number }
  | { kind: 'tool_use', index: number, toolIndex: number }

/**
 * 把上游 chunk 系列翻译成 Anthropic 事件系列。
 *
 * 用法：
 * ```ts
 * const translator = new StreamTranslator('claude-3-5-sonnet')
 * for (const frame of frames) {
 *   for (const event of translator.onChunk(frame)) send(event)
 * }
 * for (const event of translator.finish()) send(event)
 * ```
 *
 * 刻意做成「推入 chunk、拉出事件」，而不是一个 Transform 流：测试可以直接
 * 断言事件序列，不需要假装自己是流。
 */
export class StreamTranslator {
  private readonly model: string
  private readonly messageId: string
  private nextIndex = 0
  private open: OpenBlock | undefined
  private started = false
  private finished = false
  /** 已打开的 tool_use 块，按上游的 tool_call index 索引。 */
  private readonly tools = new Map<number, { blockIndex: number, id: string, name: string }>()
  private stopReason: AnthropicStopReason = 'end_turn'
  private usage: Record<string, unknown> | undefined
  /** 每见到一帧带 usage 的内容就回调一次（记账用）。 */
  private readonly onUsage?: (usage: Record<string, unknown>) => void

  constructor(
    model: string,
    messageId?: string,
    /** 每见到一帧带 usage 的内容就回调（记账用）。 */
    onUsage?: (usage: Record<string, unknown>) => void,
  ) {
    this.model = model
    this.messageId = messageId !== undefined && messageId !== ''
      ? (messageId.startsWith('msg_') ? messageId : `msg_${messageId}`)
      : `msg_${Math.random().toString(36).slice(2, 16)}`
    this.onUsage = onUsage
  }

  /** 处理一个上游 chunk，返回它产生的事件（可能为空）。 */
  onChunk(frame: Record<string, unknown>): AnthropicEvent[] {
    const events: AnthropicEvent[] = []

    // usage 要在 message_start **之前**读：上游常在同一个 chunk 里既给首帧
    // content 又给 usage，而 message_start 需要 input_tokens。曾经把这段放在
    // emit message_start 之后，导致 message_start 永远报 input_tokens: 0。
    if (typeof frame.usage === 'object' && frame.usage !== null) {
      /**
       * 顺手把原始 usage 交给调用方（记账用）。
       *
       * 记账必须读**原始帧的 usage**：缓存命中（`prompt_cache_hit_tokens`）
       * 与思考 token（`completion_thinking_tokens`）是非标准字段，
       * 任何「规范化」都可能把它们裁掉——OpenAI 侧就因为读了 rebuilt 而
       * 让缓存命中率永远是 0。
       */
      this.usage = frame.usage as Record<string, unknown>
      this.onUsage?.(frame.usage as Record<string, unknown>)
    }

    // message_start 必须在任何块之前，且只发一次。
    if (!this.started) {
      events.push(this.messageStart())
      this.started = true
    }

    const choices = Array.isArray(frame.choices) ? frame.choices : []
    for (const choice of choices) {
      if (typeof choice !== 'object' || choice === null) continue
      const c = choice as Record<string, unknown>
      const delta = typeof c.delta === 'object' && c.delta !== null ? c.delta as Record<string, unknown> : {}

      // 思考内容：它是一个独立的块。
      if (typeof delta.reasoning_content === 'string' && delta.reasoning_content !== '') {
        this.ensureThinking(events)
        events.push(deltaEvent(this.open!.index, { type: 'thinking_delta', thinking: delta.reasoning_content }))
      }

      // 正文：切到 text 块。
      if (typeof delta.content === 'string' && delta.content !== '') {
        this.ensureText(events)
        events.push(deltaEvent(this.open!.index, { type: 'text_delta', text: delta.content }))
      }

      // 工具调用：每个 index 一个块；参数分片走 input_json_delta。
      if (Array.isArray(delta.tool_calls)) {
        for (const entry of delta.tool_calls) {
          if (typeof entry !== 'object' || entry === null) continue
          events.push(...this.onToolCall(entry as Record<string, unknown>))
        }
      }

      if (typeof c.finish_reason === 'string' && c.finish_reason !== '') {
        this.stopReason = finishToStopReason(c.finish_reason)
      }
    }

    return events
  }

  /**
   * 收尾：关掉打开的块，发 message_delta 与 message_stop。
   *
   * 幂等：重复调用只返回空数组。上游的流可能因为客户端断开而没有 `[DONE]`，
   * 那种情况下我们仍然要给出一个完整的收尾（否则客户端会一直等）。
   */
  finish(): AnthropicEvent[] {
    if (this.finished) return []
    this.finished = true

    const events: AnthropicEvent[] = []
    if (!this.started) {
      // 一个 chunk 都没来（例如立即失败）；仍要给客户端一个合法的空消息。
      events.push(this.messageStart())
      this.started = true
    }
    this.closeBlock(events)

    if (this.tools.size > 0) this.stopReason = 'tool_use'

    const usage = this.anthropicUsage()
    events.push({
      type: 'message_delta',
      delta: { stop_reason: this.stopReason, stop_sequence: null },
      usage,
    })
    events.push({ type: 'message_stop' })
    return events
  }

  /** message_start 事件。 */
  private messageStart(): AnthropicEvent {
    return {
      type: 'message_start',
      message: {
        id: this.messageId,
        type: 'message',
        role: 'assistant',
        model: this.model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: {
          input_tokens: this.promptTokens(),
          output_tokens: 0,
          cache_creation_input_tokens: null,
          cache_read_input_tokens: null,
        },
      },
    }
  }

  /** 确保当前打开的是 text 块。 */
  private ensureText(events: AnthropicEvent[]): void {
    if (this.open?.kind === 'text') return
    this.closeBlock(events)
    const index = this.nextIndex++
    this.open = { kind: 'text', index }
    events.push({
      type: 'content_block_start',
      index,
      content_block: { type: 'text', text: '' },
    })
  }

  /** 确保当前打开的是 thinking 块。 */
  private ensureThinking(events: AnthropicEvent[]): void {
    if (this.open?.kind === 'thinking') return
    this.closeBlock(events)
    const index = this.nextIndex++
    this.open = { kind: 'thinking', index }
    events.push({
      type: 'content_block_start',
      index,
      content_block: { type: 'thinking', thinking: '', signature: '' },
    })
  }

  /**
   * 处理一个工具调用分片。
   *
   * 上游的第一帧给 `id` + `function.name`，后续帧只给 `function.arguments`
   * 的分片。所以：
   * - 第一次见到某个 index：关掉当前块，开一个 tool_use 块（带 id 与 name）；
   * - 后续帧：只发 `input_json_delta`，内容是参数分片的原文。
   *
   * ⚠️ 不能把参数解析成 object 再序列化：分片本身是**不完整的 JSON**，
   * 解析必然失败，而 Anthropic 客户端期待的就是原始分片、由它自己拼接。
   */
  private onToolCall(entry: Record<string, unknown>): AnthropicEvent[] {
    const events: AnthropicEvent[] = []
    const toolIndex = typeof entry.index === 'number' ? entry.index : 0
    const fn = typeof entry.function === 'object' && entry.function !== null
      ? entry.function as Record<string, unknown>
      : {}

    let record = this.tools.get(toolIndex)
    if (record === undefined) {
      this.closeBlock(events)
      const blockIndex = this.nextIndex++
      const id = typeof entry.id === 'string' && entry.id !== ''
        ? entry.id
        : `toolu_${Math.random().toString(36).slice(2, 14)}`
      const name = typeof fn.name === 'string' ? fn.name : ''
      record = { blockIndex, id, name }
      this.tools.set(toolIndex, record)
      this.open = { kind: 'tool_use', index: blockIndex, toolIndex }
      events.push({
        type: 'content_block_start',
        index: blockIndex,
        content_block: { type: 'tool_use', id, name, input: {}, caller: { type: 'direct' } },
      })
    } else if (typeof fn.name === 'string' && fn.name !== '' && fn.name !== record.name) {
      // 上游偶尔把名字也拆成多帧；拼上而不是覆盖。
      record.name += fn.name
    }

    if (typeof fn.arguments === 'string' && fn.arguments !== '') {
      events.push(deltaEvent(record.blockIndex, { type: 'input_json_delta', partial_json: fn.arguments }))
    }
    return events
  }

  /** 关掉当前打开的块（如果有）。 */
  private closeBlock(events: AnthropicEvent[]): void {
    if (this.open === undefined) return
    events.push({ type: 'content_block_stop', index: this.open.index })
    this.open = undefined
  }

  private promptTokens(): number {
    const value = this.usage?.prompt_tokens
    return typeof value === 'number' ? value : 0
  }

  /** 收尾时的 usage：Anthropic 在 message_delta 上只要求累计输出量。 */
  private anthropicUsage(): Record<string, unknown> {
    const raw = this.usage ?? {}
    const output = typeof raw.completion_tokens === 'number' ? raw.completion_tokens : 0

    /**
     * 缓存命中 —— **上游用的是 `prompt_cache_hit_tokens`**。
     *
     * WorkBuddy 的上游是 OpenAI 形状，`cache_read_input_tokens` 这个
     * Anthropic 专有字段它从来不给（实测恒为 0）。之前这里直接读它，
     * 于是流式响应里的缓存命中永远是 0 —— DSH 客户端的命中率就恒显示 0%。
     */
    const cacheReadRaw = (() => {
      const native = typeof raw.cache_read_input_tokens === 'number' ? raw.cache_read_input_tokens : 0
      if (native > 0) return native
      const wb = typeof raw.prompt_cache_hit_tokens === 'number' ? raw.prompt_cache_hit_tokens : 0
      return wb > 0 ? wb : 0
    })()
    const cacheRead = cacheReadRaw > 0 ? cacheReadRaw : null

    /**
     * **`input_tokens` 必须减去缓存命中数。**
     *
     * Anthropic 规范里 `input_tokens` / `cache_read_input_tokens` /
     * `cache_creation_input_tokens` 三者**互不重叠**，加起来才是全部输入。
     *
     * 而 WorkBuddy 的 `prompt_tokens` 是**含缓存的全量**（实测
     * `prompt_tokens=2407` 里 `cache_hit=2176`）。之前直接把全量当
     * `input_tokens`，于是客户端一加就是两倍 —— 这正是「两个协议 token
     * 差近一倍」的根因。与非流式路径（`respond.ts` 的 `usageOf`）同一个修法。
     */
    const totalPrompt = typeof raw.prompt_tokens === 'number' ? raw.prompt_tokens : 0
    const input = Math.max(0, totalPrompt - cacheReadRaw)

    return {
      input_tokens: input,
      output_tokens: output,
      cache_creation_input_tokens: typeof raw.cache_creation_input_tokens === 'number' ? raw.cache_creation_input_tokens : null,
      cache_read_input_tokens: cacheRead,
    }
  }
}

/** 构造一个 content_block_delta 事件。 */
export function deltaEvent(index: number, delta: Record<string, unknown>): AnthropicEvent {
  return { type: 'content_block_delta', index, delta }
}

/** `finish_reason` → `stop_reason`（与 respond.ts 同源，此处内联避免循环依赖）。 */
function finishToStopReason(finishReason: string): AnthropicStopReason {
  switch (finishReason) {
    case 'tool_calls':
    case 'function_call': return 'tool_use'
    case 'length': return 'max_tokens'
    case 'content_filter': return 'refusal'
    default: return 'end_turn'
  }
}
