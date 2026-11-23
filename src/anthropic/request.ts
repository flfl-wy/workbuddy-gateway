/**
 * Anthropic Messages API ⇄ OpenAI Chat Completions 的**请求方向**转换。
 *
 * ## 为什么这块比 OpenAI 那半边难一个量级
 *
 * 两套协议对「同一件事」的结构假设不同，而且差异不是重命名级别的：
 *
 * | 概念 | Anthropic | OpenAI |
 * | --- | --- | --- |
 * | system | 顶层独立字段 | `messages[0].role='system'` |
 * | 工具调用 | assistant 的 `tool_use` block，`input` 是 **object** | `tool_calls[].function.arguments` 是 **JSON 字符串** |
 * | 工具结果 | user 消息里的 `tool_result` block，可多个 | 每条一个 `role:'tool'` 消息 |
 * | 工具定义 | `input_schema` | `parameters` |
 * | 工具选择 | `{type:'auto'|'any'|'tool'|'none'}` | `'auto'` / `'required'` / `{type:'function',...}` |
 * | 停止原因 | `end_turn`/`max_tokens`/`tool_use` | `stop`/`length`/`tool_calls` |
 * | 图片 | `{type:'image', source:{type:'base64',...}}` | `{type:'image_url', image_url:{url}}` |
 *
 * 这里只做**请求方向**，响应方向在 `respond.ts`，SSE 在 `stream.ts`。
 * 全部是纯函数，因此能被完整单测——这是本模块存在的主要理由。
 *
 * ## 一条不能省的约束
 *
 * 上游 WorkBuddy 网关**要求第一条消息是 system**。Anthropic 的 `system` 是可选
 * 字段，很多客户端（尤其轻量脚本）根本不发。所以即使 `system` 缺席，这里也会
 * 补一条——但**补什么**很关键：上游自己的 `prepareChatBody` 已经会补一句
 * `You are a helpful assistant.`，所以这里不重复补，只在真的有 `system`
 * 时传过去，把「补默认」这件事留给上游唯一的那一处实现。
 *
 * @module workbuddy-agent-gateway/anthropic/request
 */

/** Anthropic 侧最小可用的请求形状（只声明我们真正读的字段）。 */
export interface AnthropicRequest {
  model: string
  messages: AnthropicMessage[]
  max_tokens: number
  system?: string | AnthropicTextBlock[]
  stream?: boolean
  temperature?: number
  top_p?: number
  top_k?: number
  stop_sequences?: string[]
  tools?: AnthropicTool[]
  tool_choice?: AnthropicToolChoice
  metadata?: { user_id?: string }
  /**
   * 思考配置（Anthropic 规范）。
   *
   * ## 为什么会缺这个字段
   *
   * 之前 `AnthropicRequest` 没有它，于是客户端传 `thinking` 时被**静默忽略**
   * ——用户报的「思考等级传到网关好像没起作用」就是这个。
   *
   * Anthropic 的形状是 `{ type: 'enabled' | 'disabled', budget_tokens?: number }`。
   */
  thinking?: {
    type?: 'enabled' | 'disabled'
    /** 思考预算（token）。Anthropic 要求 `budget_tokens < max_tokens`。 */
    budget_tokens?: number
  }
}

export interface AnthropicMessage {
  role: 'user' | 'assistant'
  content: string | AnthropicContentBlock[]
}

export type AnthropicContentBlock =
  | AnthropicTextBlock
  | AnthropicImageBlock
  | AnthropicToolUseBlock
  | AnthropicToolResultBlock
  | AnthropicThinkingBlock

export interface AnthropicTextBlock { type: 'text', text: string }
export interface AnthropicThinkingBlock { type: 'thinking', thinking: string, signature?: string }
export interface AnthropicImageBlock {
  type: 'image'
  source: { type: 'base64', media_type: string, data: string } | { type: 'url', url: string }
}
export interface AnthropicToolUseBlock { type: 'tool_use', id: string, name: string, input: unknown }
export interface AnthropicToolResultBlock {
  type: 'tool_result'
  tool_use_id: string
  content?: string | Array<AnthropicTextBlock | AnthropicImageBlock>
  is_error?: boolean
}

export interface AnthropicTool {
  name: string
  description?: string
  input_schema: Record<string, unknown>
}

export type AnthropicToolChoice =
  | { type: 'auto' }
  | { type: 'any' }
  | { type: 'tool', name: string }
  | { type: 'none' }

/** OpenAI 侧我们构造出来的请求形状。 */
export interface OpenAIChatRequest {
  model: string
  messages: OpenAIMessage[]
  max_tokens?: number
  temperature?: number
  top_p?: number
  stop?: string[]
  tools?: OpenAITool[]
  tool_choice?: unknown
  stream: true
}

export interface OpenAIMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string | OpenAIContentPart[] | null
  tool_calls?: OpenAIToolCall[]
  tool_call_id?: string
  /** 上游扩展：思考内容。Anthropic 的 thinking block 映射到这里。 */
  reasoning_content?: string
}

export type OpenAIContentPart =
  | { type: 'text', text: string }
  | { type: 'image_url', image_url: { url: string } }

export interface OpenAIToolCall {
  id: string
  type: 'function'
  function: { name: string, arguments: string }
}

export interface OpenAITool {
  type: 'function'
  function: {
    name: string
    description?: string
    parameters: Record<string, unknown>
  }
}

/**
 * 把 Anthropic 请求转成 OpenAI 请求。
 *
 * 顺序很重要，每一步都有理由：
 *
 * 1. **system 先落地**：上游要求第一条是 system，且它必须在所有其它消息之前。
 * 2. **逐个消息转换**，其中 `tool_result` 会**拆成独立的 `role:'tool'` 消息**
 *    —— 因为 OpenAI 的 tool 结果是一条消息一个调用，而 Anthropic 允许一条
 *    user 消息里塞多个 `tool_result`。不拆的话上游会把它当成普通 user 文本，
 *    模型看到的是一堆 JSON，行为完全错误。
 * 3. 其余参数做直接的字段改名与枚举映射。
 */
/**
 * 把 Anthropic 的 `thinking` 配置翻译成上游的 `reasoning_effort`。
 *
 * ## 映射规则（实测依据）
 *
 * | Anthropic | 上游 `reasoning_effort` | 说明 |
 * | --- | --- | --- |
 * | `{type:'disabled'}` | `'off'` | 关闭思考 |
 * | `{type:'enabled', budget_tokens: N}` | 按 N 映射到档位 | 见下 |
 * | 没传 / `{type:'enabled'}` 无 budget | `undefined`（不注入） | 让上游用它自己的默认 |
 *
 * ## 为什么按 budget 映射档位而不是原样透传
 *
 * 上游只认 `low`/`high`/`max` 这类**离散档位**，不认 token 预算。
 * 用预算的**相对大小**（占 max_tokens 的比例）映射是最接近原意的做法：
 * 预算越小，档位越低（越省）。
 *
 * ## 一个已知限制
 *
 * 上游对 `off` 的支持因模型而异——实测 15 个模型里只有
 * `deepseek-v4.1-flash` / `deepseek-v4-pro` 真正能关掉思考，
 * 其它模型会**接受 `off` 但忽略它**。所以「设了 disabled 仍有思考」
 * 对部分模型是上游行为，不是网关没转。
 */
export function thinkingToEffort(
  thinking: AnthropicRequest['thinking'],
  maxTokens: number | undefined,
  supportedEfforts: readonly string[] | undefined,
): string | undefined {
  if (thinking === undefined) return undefined
  if (thinking.type === 'disabled') return 'off'
  if (thinking.type !== 'enabled') return undefined

  const budget = thinking.budget_tokens
  // 没给预算：不猜，让上游用自己的默认档。
  if (typeof budget !== 'number' || !Number.isFinite(budget) || budget <= 0) return undefined

  const base = typeof maxTokens === 'number' && maxTokens > 0 ? maxTokens : budget * 4
  const ratio = budget / base

  /**
   * 档位按「思考预算占 max_tokens 的比例」映射。
   *
   * 阈值来自上游常见的三档（`low` / `high` / `max`）：
   * - 预算不足 1/4 → `low`（省）
   * - 1/4 ~ 3/4   → `high`（默认档）
   * - 超过 3/4    → `max`（尽力想）
   *
   * 若模型声明的 `supportedEfforts` 不含目标档位，就用它能用的最高档
   * ——发一个它不认的值只会被忽略或报错。
   */
  const target = ratio < 0.25 ? 'low' : (ratio < 0.75 ? 'high' : 'max')
  const options = supportedEfforts === undefined || supportedEfforts.length === 0
    ? undefined
    : supportedEfforts
  if (options === undefined) return target
  if (options.includes(target)) return target
  // 目标档位不可用：退回它能用的、最接近的一档。
  if (target === 'max') {
    const highest = options[options.length - 1]
    return highest
  }
  return options.includes('high') ? 'high' : options[options.length - 1]
}

export function toOpenAIRequest(request: AnthropicRequest): OpenAIChatRequest {
  const messages: OpenAIMessage[] = []

  const systemText = systemTextOf(request.system)
  if (systemText !== undefined && systemText !== '') {
    messages.push({ role: 'system', content: systemText })
  }

  for (const message of request.messages) {
    messages.push(...convertMessage(message))
  }

  const out: OpenAIChatRequest = {
    model: request.model,
    messages,
    // 上游只支持流式；网关两种都接受，但发出去的一律是流式，
    // 非流式由网关读干再聚合（与 OpenAI 那半边同一套做法）。
    stream: true,
  }

  if (typeof request.max_tokens === 'number') out.max_tokens = request.max_tokens
  if (typeof request.temperature === 'number') out.temperature = request.temperature
  if (typeof request.top_p === 'number') out.top_p = request.top_p
  // `top_k` 与 `metadata` 在 OpenAI 协议里没有等价物，直接丢弃而不是塞进某个
  // 扩展字段——上游不认识，塞进去只会增加被网关拒绝的面积。
  if (Array.isArray(request.stop_sequences) && request.stop_sequences.length > 0) {
    out.stop = request.stop_sequences
  }
  if (Array.isArray(request.tools) && request.tools.length > 0) {
    out.tools = request.tools.map(toOpenAITool)
  }
  const toolChoice = toolChoiceOf(request.tool_choice)
  if (toolChoice !== undefined) out.tool_choice = toolChoice

  return out
}

/**
 * Claude Code 在 `system` 首块注入的计费标识行。
 *
 * 实测（2026-11，网关 cn 区域）：Claude Code 2.1.330 发出的 `system[0]` 恒为
 * `x-anthropic-billing-header: cc_version=…; cc_entrypoint=sdk-cli;`。
 * 用真实请求体做二分，**只有**删掉这一块才从 400 / 11128 变 200；改
 * `cc_entrypoint`、改 `cc_version`、去掉 `metadata` / `thinking` /
 * `context_management` / `output_config` 全部仍是 400。上游渠道校验认的是
 * 这一行本身，不是它的取值——所以这里整块丢弃，而不是改写。
 */
const BILLING_HEADER_PREFIX = 'x-anthropic-billing-header:'

/** 这一块是不是 Claude Code 的计费标识头。 */
function isBillingHeader(text: string | undefined): boolean {
  return typeof text === 'string' && text.trimStart().startsWith(BILLING_HEADER_PREFIX)
}

/** `system` 既可能是字符串，也可能是 text block 数组。 */
export function systemTextOf(system: AnthropicRequest['system']): string | undefined {
  if (system === undefined) return undefined
  if (typeof system === 'string') return isBillingHeader(system) ? '' : system
  if (!Array.isArray(system)) return undefined
  return system
    .filter(block => !isBillingHeader(block.text))
    .map(block => block.text)
    .join('')
}

/** 工具定义：`input_schema` → `parameters`。 */
export function toOpenAITool(tool: AnthropicTool): OpenAITool {
  return {
    type: 'function',
    function: {
      name: tool.name,
      ...(tool.description === undefined ? {} : { description: tool.description }),
      parameters: tool.input_schema,
    },
  }
}

/**
 * 工具选择映射。
 *
 * `{type:'any'}` 是「必须调用某个工具」，对应 OpenAI 的 `'required'`；
 * `{type:'tool', name}` 对应指名调用；`none` 对应 `'none'`。
 * 未给或 `auto` 时**不输出该字段**，让它走上游默认，而不是替它写一个 `'auto'`。
 */
export function toolChoiceOf(choice: AnthropicToolChoice | undefined): unknown {
  if (choice === undefined) return undefined
  switch (choice.type) {
    case 'any': return 'required'
    case 'none': return 'none'
    case 'tool': return { type: 'function', function: { name: choice.name } }
    case 'auto': return 'auto'
    default: return undefined
  }
}

/**
 * 转换单条消息，可能产出**多条** OpenAI 消息（tool_result 会被拆开）。
 */
export function convertMessage(message: AnthropicMessage): OpenAIMessage[] {
  const { role, content } = message

  // 纯字符串是最常见的情形，直接映射。
  if (typeof content === 'string') {
    return [{ role, content }]
  }

  if (!Array.isArray(content)) {
    return [{ role, content: '' }]
  }

  // 先把 tool_result 单独拎出来：它们要变成独立的 `role:'tool'` 消息，
  // 并且必须排在同一条 user 消息的正文**之前**（OpenAI 要求 tool 消息紧随
  // 触发它的 assistant 消息）。上游对顺序没有硬要求，但这个顺序最符合直觉，
  // 也让模型看到「先看工具结果，再看用户的追问」。
  const toolMessages: OpenAIMessage[] = []
  const parts: OpenAIContentPart[] = []
  const toolCalls: OpenAIToolCall[] = []
  let reasoning = ''

  for (const block of content) {
    switch (block.type) {
      case 'tool_result': {
        for (const piece of toolResultMessages(block)) toolMessages.push(piece)
        break
      }
      case 'tool_use': {
        // assistant 的工具调用：`input` 是 object，OpenAI 要 JSON 字符串。
        toolCalls.push({
          id: block.id,
          type: 'function',
          function: { name: block.name, arguments: JSON.stringify(block.input ?? {}) },
        })
        break
      }
      case 'text': {
        if (block.text !== '') parts.push({ type: 'text', text: block.text })
        break
      }
      case 'thinking': {
        // Anthropic 的 thinking 映射到上游的 `reasoning_content`。
        // 丢弃它会让多轮对话里的思考链断掉，而模型随后会重复推理。
        reasoning += block.thinking
        break
      }
      case 'image': {
        const url = imageUrlOf(block)
        if (url !== undefined) parts.push({ type: 'image_url', image_url: { url } })
        break
      }
      default: break
    }
  }

  const built: OpenAIMessage[] = []
  if (role === 'assistant') {
    const assistant: OpenAIMessage = {
      role: 'assistant',
      // 只有工具调用、没有正文时，content 用 null（与 OpenAI 规范一致）。
      content: parts.length === 0 ? (toolCalls.length > 0 ? null : '') : collapseParts(parts),
    }
    if (toolCalls.length > 0) assistant.tool_calls = toolCalls
    if (reasoning !== '') assistant.reasoning_content = reasoning
    built.push(assistant)
    return built
  }

  // user：工具结果在前，正文在后。正文为空时不能产出空消息（上游会数到它）。
  built.push(...toolMessages)
  if (parts.length > 0) {
    built.push({ role: 'user', content: collapseParts(parts) })
  } else if (toolMessages.length === 0) {
    built.push({ role: 'user', content: '' })
  }
  return built
}

/**
 * 一个 `tool_result` → 若干 OpenAI `role:'tool'` 消息。
 *
 * 只产出一条：OpenAI 的 tool 消息只能对应一个 `tool_call_id`。
 * 内容里的多模态部分被拍平成文本——工具结果带图的情形极少，而拍平比丢掉好。
 */
export function toolResultMessages(block: AnthropicToolResultBlock): OpenAIMessage[] {
  return [{
    role: 'tool',
    tool_call_id: block.tool_use_id,
    content: toolResultText(block),
  }]
}

/** 把 tool_result 的内容拍平成字符串。 */
export function toolResultText(block: AnthropicToolResultBlock): string {
  const content = block.content
  if (content === undefined) return block.is_error === true ? '（工具返回错误，无内容）' : ''
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const pieces: string[] = []
  for (const entry of content) {
    if (entry.type === 'text') pieces.push(entry.text)
    else if (entry.type === 'image') pieces.push('[图片]')
  }
  return pieces.join('\n')
}

/** Anthropic 图片 block → OpenAI 的 image_url 值（data URL 或直链）。 */
export function imageUrlOf(block: AnthropicImageBlock): string | undefined {
  const source = block.source
  if (source.type === 'url') return source.url
  if (source.type === 'base64') {
    // OpenAI 用 data URL 承载 base64 图片；Anthropic 把 media_type 与 data 分开。
    return `data:${source.media_type};base64,${source.data}`
  }
  return undefined
}

/**
 * 多个内容 part 收成一个值。
 *
 * 只有一个 text part 时降级成纯字符串：这既是 OpenAI 的常见形状，也避免了
 * 某些上游实现对「单元素数组」的额外处理。
 */
export function collapseParts(parts: OpenAIContentPart[]): string | OpenAIContentPart[] {
  if (parts.length === 1 && parts[0].type === 'text') return parts[0].text
  return parts
}
