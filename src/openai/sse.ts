/**
 * SSE 帧解析与聚合。
 *
 * ## 为什么不能把上游的流直接透传给调用方
 *
 * 2026-11-20 实测（`docs/UPSTREAM-SYNC.md` 记录了原始帧）：上游的 chunk 里带着
 * `reasoning_content`、`extra_fields`、`refusal`、`prompt_cache_hit_tokens`、
 * `completion_thinking_tokens`、`credit`、`quota` 等一堆**非标准字段**，
 * 而且 `delta` 里总是同时出现空的 `content: ""` 与 `tool_calls: []`。
 *
 * 宽松的客户端会忽略它们，但严格校验的客户端（以及不少 SDK 的 zod/类型断言）
 * 会因此报错或产生意外行为。所以网关**重建**每一帧：只输出 OpenAI 规范里的
 * 字段，把上游的有用信息（推理内容、积分）放到规范允许的位置。
 *
 * 这一段是纯函数，不碰网络，因此可以被完整单测。
 *
 * @module workbuddy-agent-gateway/openai/sse
 */

/** 一条解析后的 SSE data 载荷；`null` 表示 `[DONE]` 或无法解析。 */
export type ParsedFrame =
  | { kind: 'chunk', data: Record<string, unknown> }
  | { kind: 'done' }
  | { kind: 'ignore' }

/**
 * 从缓冲区里切出完整行，返回剩余部分。
 *
 * SSE 以 `\n\n` 分帧，但**不能**按 `\n\n` 切：上游偶尔会在一个 chunk 里塞
 * 多条 `data:` 行，也可能把一行拆在两次 TCP 读之间。按行切、把不完整的尾行
 * 留在缓冲区，是唯一稳的做法。
 */
export function splitLines(buffer: string): { lines: string[], rest: string } {
  const lines = buffer.split('\n')
  const rest = lines.pop() ?? ''
  return { lines, rest }
}

/** 解析一行 `data: ...`。 */
export function parseLine(line: string): ParsedFrame {
  const trimmed = line.trimEnd()
  if (trimmed === '') return { kind: 'ignore' }
  if (!trimmed.startsWith('data:')) {
    // 上游也会发 `: keep-alive` 注释行与 `event:` 行；OpenAI 的流里没有这些，
    // 一律丢弃，由网关自己决定要不要发注释保活。
    return { kind: 'ignore' }
  }
  const payload = trimmed.slice(5).trim()
  if (payload === '[DONE]') return { kind: 'done' }
  try {
    const parsed: unknown = JSON.parse(payload)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return { kind: 'ignore' }
    return { kind: 'chunk', data: parsed as Record<string, unknown> }
  } catch {
    return { kind: 'ignore' }
  }
}

/** 聚合后的结果。 */
export interface Aggregated {
  id: string
  model: string
  created: number
  content: string
  reasoning: string
  finishReason: string
  toolCalls: Array<{ id: string, type: 'function', function: { name: string, arguments: string } }>
  usage?: Record<string, unknown>
}

/**
 * 把一整条 SSE 流聚合成一次完整的回答。
 *
 * `stream: false` 的请求走这里：上游**只**支持流式（`prepareChatBody` 无条件
 * 把 `stream` 设成 true），所以非流式必须由网关自己聚合。
 *
 * 工具调用按 `index` 累积：上游把一个 `tool_call` 拆在多帧里发（第一帧给
 * `id` + `name`、后续帧给 `arguments` 的分片），必须按 index 合并，不能简单
 * 追加成数组——否则一次调用会变成多条。
 */
export function aggregateFrames(frames: Record<string, unknown>[]): Aggregated {
  let id = ''
  let model = ''
  let created = 0
  let content = ''
  let reasoning = ''
  let finishReason = ''
  let usage: Record<string, unknown> | undefined
  const toolCalls = new Map<number, { id: string, type: 'function', function: { name: string, arguments: string } }>()

  for (const frame of frames) {
    if (typeof frame.id === 'string' && frame.id !== '') id = frame.id
    if (typeof frame.model === 'string' && frame.model !== '') model = frame.model
    if (typeof frame.created === 'number') created = frame.created
    if (isRecord(frame.usage)) usage = frame.usage

    const choices = frame.choices
    if (!Array.isArray(choices) || choices.length === 0) continue
    const choice = choices[0]
    if (!isRecord(choice)) continue
    if (typeof choice.finish_reason === 'string' && choice.finish_reason !== '') {
      finishReason = choice.finish_reason
    }
    const delta = choice.delta
    if (!isRecord(delta)) continue
    if (typeof delta.content === 'string') content += delta.content
    // 上游把自己的思考放在 `reasoning_content`（非标准）；保留它，因为对
    // Agent 客户端来说「模型想了什么」往往比答案本身更有用，而且丢弃它就
    // 等于网关替使用者决定。
    if (typeof delta.reasoning_content === 'string') reasoning += delta.reasoning_content
    if (Array.isArray(delta.tool_calls)) {
      for (const entry of delta.tool_calls) {
        if (!isRecord(entry)) continue
        const index = typeof entry.index === 'number' ? entry.index : 0
        const current = toolCalls.get(index) ?? { id: '', type: 'function' as const, function: { name: '', arguments: '' } }
        if (typeof entry.id === 'string' && entry.id !== '') current.id = entry.id
        const fn = entry.function
        if (isRecord(fn)) {
          if (typeof fn.name === 'string' && fn.name !== '') current.function.name += fn.name
          if (typeof fn.arguments === 'string') current.function.arguments += fn.arguments
        }
        toolCalls.set(index, current)
      }
    }
  }

  return {
    id: id === '' ? `chatcmpl-${Date.now()}` : id,
    model,
    created: created === 0 ? Math.floor(Date.now() / 1000) : created,
    content,
    reasoning,
    finishReason: finishReason === '' ? 'stop' : finishReason,
    toolCalls: [...toolCalls.entries()].sort((a, b) => a[0] - b[0]).map(([, value]) => value),
    ...(usage === undefined ? {} : { usage }),
  }
}

/**
 * 把聚合结果摊成标准的 OpenAI `chat.completion`。
 *
 * `usage` 只保留 OpenAI 规范里的三个数，并额外附上 `credit`（上游的扣费读数）：
 * 多出来的非标准字段会让严格客户端报错，而 `credit` 放在顶层是被容忍的，
 * 且它是这个网关最有价值的信息——「这次调用花了我多少积分」。
 */
export function toChatCompletion(aggregated: Aggregated): Record<string, unknown> {
  const message: Record<string, unknown> = { role: 'assistant', content: aggregated.content === '' && aggregated.toolCalls.length > 0 ? null : aggregated.content }
  if (aggregated.reasoning !== '') message.reasoning_content = aggregated.reasoning
  if (aggregated.toolCalls.length > 0) message.tool_calls = aggregated.toolCalls

  const usage = aggregated.usage === undefined ? undefined : normalizeUsage(aggregated.usage)

  return {
    id: aggregated.id,
    object: 'chat.completion',
    created: aggregated.created,
    model: aggregated.model,
    choices: [{ index: 0, message, finish_reason: aggregated.finishReason }],
    ...(usage === undefined ? {} : { usage }),
  }
}

/**
 * 把上游 usage 归一成 OpenAI 规范形状。
 *
 * ## 保留哪些
 *
 * - 三个标准计数：`prompt_tokens` / `completion_tokens` / `total_tokens`
 * - **`prompt_tokens_details.cached_tokens`**：缓存命中的输入 token 数。
 *   这是 OpenAI 规范里缓存命中率的**唯一标准来源**，客户端据此算命中率。
 *   上游其实一直在报它（实测 `cached_tokens: 1024`），之前这里把整个
 *   `prompt_tokens_details` 裁掉，于是客户端拿不到、命中率无从显示。
 * - **`completion_tokens_details.reasoning_tokens`**：思考 token。
 *   同样是标准字段，同样是上游一直在报、之前被裁掉的。
 * - `credit`：上游的扣费读数。放在**顶层**而不是塞进 details——
 *   严格客户端对 details 内部的多余键更敏感，顶层额外字段是被容忍的。
 *
 * ## 丢弃哪些
 *
 * `prompt_cache_hit_tokens` / `prompt_cache_miss_tokens` /
 * `completion_thinking_tokens` / `cached_tokens`(顶层) / `quota` 等
 * 非标准字段：网关自己记账时读原始帧（见 `recordUsageFrom`），
 * 不需要把它们透给客户端。
 */
export function normalizeUsage(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (typeof raw.prompt_tokens === 'number') out.prompt_tokens = raw.prompt_tokens
  if (typeof raw.completion_tokens === 'number') out.completion_tokens = raw.completion_tokens
  if (typeof raw.total_tokens === 'number') out.total_tokens = raw.total_tokens

  /**
   * `prompt_tokens_details`：只保留 OpenAI 定义的 `cached_tokens`。
   *
   * 上游这个对象里还有 `accepted_prediction_tokens` / `audio_tokens` /
   * `reasoning_tokens` / `rejected_prediction_tokens`——它们是 OpenAI 规范的
   * 合法字段，但当前全是 0、对客户端无信息量。只挑 `cached_tokens`
   * 能让响应更小，且不影响任何按规范解析的客户端。
   */
  const promptDetails = raw.prompt_tokens_details
  if (typeof promptDetails === 'object' && promptDetails !== null) {
    const cached = (promptDetails as Record<string, unknown>).cached_tokens
    if (typeof cached === 'number') out.prompt_tokens_details = { cached_tokens: cached }
  }

  /**
   * `completion_tokens_details.reasoning_tokens`：思考 token。
   *
   * 上游给了两个等价来源（`completion_tokens_details.reasoning_tokens` 与
   * 非标准的 `completion_thinking_tokens`），取有值的那个。
   */
  const completionDetails = raw.completion_tokens_details
  const reasoningFromDetails = typeof completionDetails === 'object' && completionDetails !== null
    ? (completionDetails as Record<string, unknown>).reasoning_tokens
    : undefined
  const reasoning = typeof reasoningFromDetails === 'number' && reasoningFromDetails > 0
    ? reasoningFromDetails
    : (typeof raw.completion_thinking_tokens === 'number' ? raw.completion_thinking_tokens : undefined)
  if (reasoning !== undefined && reasoning > 0) {
    out.completion_tokens_details = { reasoning_tokens: reasoning }
  }

  if (typeof raw.credit === 'number') out.credit = raw.credit
  return out
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
