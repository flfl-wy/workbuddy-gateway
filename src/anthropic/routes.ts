/**
 * Anthropic 兼容路由：
 * - `POST /v1/messages`（stream:true / false）
 * - `POST /v1/messages/count_tokens`
 *
 * 鉴权、错误体与来源闸门复用 `src/server/auth.ts` 与 `src/openai/routes.ts`
 * 的公共件，但**错误体形状必须换成 Anthropic 的**：
 * Anthropic 的客户端读 `{type:'error', error:{type, message}}`，而 OpenAI 读的是
 * `{error:{message, type, code}}`。形状错了，客户端会显示 "unknown error" 而不是
 * 真正的原因——这类「协议正确但错误不可读」是最难排查的一类。
 *
 * @module workbuddy-agent-gateway/anthropic/routes
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { UpstreamRuntime } from '../upstream/runtime.ts'
import type { GatewayConfig } from '../config/types.ts'
import type { Logger } from '../openai/routes.ts'
import { readBody, writeJson } from '../openai/routes.ts'
import { chatWithFailover as runFailover, failureToProbeRecord, hasImagePart } from '../server/failover.ts'
import { admitModel, imageAllowed } from '../upstream/model-policy.ts'
import { parseLine, splitLines, aggregateFrames } from '../openai/sse.ts'
import { thinkingToEffort, toOpenAIRequest, type AnthropicRequest } from './request.ts'
import { toAnthropicMessage } from './respond.ts'
import { StreamTranslator } from './stream.ts'

/** Anthropic 形状的错误体。 */
export function writeAnthropicError(
  res: ServerResponse,
  status: number,
  message: string,
  type: string,
): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify({ type: 'error', error: { type, message } }))
}

/**
 * 上游 kind → Anthropic 错误类型。
 *
 * Anthropic 的错误类型是一个封闭集合（`invalid_request_error` /
 * `authentication_error` / `permission_error` / `not_found_error` /
 * `rate_limit_error` / `api_error` / `overloaded_error`）。用错类型通常不会
 * 让客户端崩，但会让它做出错误的自动处置（例如把 `api_error` 当成可重试）。
 */
export function anthropicErrorTypeOf(kind: string, status: number): string {
  switch (kind) {
    case 'session_dead': return 'authentication_error'
    case 'account_restricted': return 'permission_error'
    case 'policy_reject':
    case 'channel_reject':
    case 'client': return 'invalid_request_error'
    case 'not_found': return 'not_found_error'
    case 'soft_rate':
    case 'hard_credit':
    case 'model_busy':
    case 'model_queue': return 'rate_limit_error'
    case 'server': return 'api_error'
    default:
      if (status === 401) return 'authentication_error'
      if (status === 403) return 'permission_error'
      if (status === 404) return 'not_found_error'
      if (status === 429) return 'rate_limit_error'
      if (status >= 500) return 'api_error'
      return 'api_error'
  }
}

/** Anthropic 状态码映射（与 OpenAI 那半边的策略一致，但 402 不存在于 Anthropic）。 */
export function anthropicStatusOf(kind: string, upstreamStatus: number): number {
  switch (kind) {
    case 'session_dead': return 401
    case 'account_restricted': return 403
    // Anthropic 用 400 表达「额度不足」不是标准做法，但 402 更不标准；
    // 用 429 + rate_limit_error 让客户端走它的退避逻辑。
    case 'hard_credit': return 429
    case 'soft_rate': return 429
    case 'model_busy': return 429
    case 'model_queue': return 429
    case 'policy_reject': return 400
    case 'channel_reject': return 400
    case 'not_found': return 404
    case 'client': return 400
    case 'server': return 502
    default: return upstreamStatus >= 400 && upstreamStatus < 600 ? upstreamStatus : 502
  }
}

/**
 * 校验 Anthropic 请求的必填字段。
 *
 * 只校验**协议要求**的两个：`model` 与 `max_tokens`。
 * 其余（`messages` 为空、content 为空）交给上游判断，避免网关成为一个会
 * 与上游意见不一致的第二仲裁者。
 */
export function validateRequest(body: Record<string, unknown>): string | undefined {
  if (typeof body.model !== 'string' || body.model === '') return 'model 是必填字段'
  if (typeof body.max_tokens !== 'number' || !Number.isFinite(body.max_tokens) || body.max_tokens <= 0) {
    return 'max_tokens 是必填字段，且必须是正数'
  }
  if (!Array.isArray(body.messages)) return 'messages 必须是数组'
  return undefined
}

/** `POST /v1/messages`。 */
export async function handleMessages(
  req: IncomingMessage,
  res: ServerResponse,
  runtime: UpstreamRuntime,
  config: GatewayConfig,
  logger: Logger,
  /** 消耗账本（可选）。见 `server/spend.ts` 的说明。 */
  spend?: { record: (usage: Record<string, unknown>) => void },
  /** 探测仓库：换号时把失败的账号记进去。 */
  probeRepo?: import('../server/probe-model.ts').ProbeRepository,
): Promise<void> {
  let raw: string
  try {
    raw = await readBody(req, config.maxBodyBytes)
  } catch (error) {
    writeAnthropicError(res, 413, String(error), 'invalid_request_error')
    return
  }

  let parsed: Record<string, unknown>
  try {
    const value: unknown = JSON.parse(raw)
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      throw new Error('body must be a JSON object')
    }
    parsed = value as Record<string, unknown>
  } catch (error) {
    writeAnthropicError(res, 400, `请求体不是合法的 JSON 对象：${String(error)}`, 'invalid_request_error')
    return
  }

  const invalid = validateRequest(parsed)
  if (invalid !== undefined) {
    writeAnthropicError(res, 400, invalid, 'invalid_request_error')
    return
  }

  const anthropicRequest = parsed as unknown as AnthropicRequest
  const wantsStream = anthropicRequest.stream === true
  const openaiRequest = toOpenAIRequest(anthropicRequest)

  // 模型准入：与 OpenAI 面同一套策略（`admitModel`），保证两套协议对「哪些
  // 模型可用」给出同一个答案。
  const admission = admitModel(config.models, anthropicRequest.model)
  if (!admission.allowed) {
    writeAnthropicError(res, 400, admission.reason ?? '模型未被启用', 'invalid_request_error')
    return
  }

  // 图片判定：在发请求之前。这里检查的是**转换后**的 messages，
  // 因为 Anthropic 的 `{type:'image'}` 到这一步已经变成 `image_url`。
  if (!config.account.allowImages) {
    if (hasImagePart(openaiRequest.messages)) {
      writeAnthropicError(res, 400, '网关配置为不接受图片输入（account.allowImages=false）', 'invalid_request_error')
      return
    }
  } else if (hasImagePart(openaiRequest.messages)) {
    const verified = runtime.isVerifiedMultimodal(anthropicRequest.model)
    if (!imageAllowed(anthropicRequest.model, config.models, verified)) {
      writeAnthropicError(
        res, 400,
        `模型 ${anthropicRequest.model} 不允许接收图片。`
          + (verified ? '它被核验为多模态，但不在 imageModelIds 名单里。' : '厂商核验表没有把它收录为多模态。'),
        'invalid_request_error',
      )
      return
    }
  }

  /**
   * 把 Anthropic 的 `thinking` 配置翻译成上游的 `reasoning_effort`。
   *
   * ## 这是一个真实缺口（用户报「思考等级没起作用」）
   *
   * 之前这里写死成「不注入任何档位」——`AnthropicRequest` 连 `thinking`
   * 字段都没有，客户端传什么都被静默丢掉。
   *
   * 现在按 `thinkingToEffort()` 的规则映射：
   * - `disabled` → `off`
   * - `enabled` + `budget_tokens` → 按预算占 max_tokens 的比例映射档位
   * - 没传 / 没预算 → 不注入（让上游用它的默认）
   *
   * ## 不注入「网关自己的默认档位」
   *
   * 与 OpenAI 侧同一个原则：网关是传输层，不替客户端决定档位。
   * 差异只在于 Anthropic 客户端**真的有**一个表达意愿的字段（`thinking`），
   * 所以照着它转；OpenAI 侧则是「客户端没说就不发」。
   */
  const effortFromThinking = thinkingToEffort(
    anthropicRequest.thinking,
    openaiRequest.max_tokens,
    undefined,
  )
  const bodyJson = JSON.stringify(effortFromThinking === undefined
    ? openaiRequest
    : { ...openaiRequest, reasoning_effort: effortFromThinking })

  const controller = new AbortController()
  res.on('close', () => { if (!res.writableEnded) controller.abort() })

  const { outcome } = await runFailover({
    runtime, config, body: bodyJson, signal: controller.signal, logger, label: 'anthropic',
    ...(probeRepo === undefined ? {} : {
      recordFailure: (accountId, failed) => {
        probeRepo.setMany({ [accountId]: failureToProbeRecord(failed) })
      },
      /**
       * 成功时把该账号的坏状态清掉。
       *
       * 场景：账号因限流被记成 `rate-limited`，到期后池把它收回、
       * 请求打到它上面并且成功了——这时页面不该再显示「限流中」。
       *
       * 不更新的代价是：用户只能靠手点「探测可用性」去刷新状态，而那次探测
       * 要真实花积分（约 25k token / 账号）。这里既然已经有了一次真实的成功
       * 请求，就是最可靠的状态来源。
       *
       * 写 `outcome: 'ok'` 而不是删掉记录：`exclusionOf` 对 `'ok'` 返回
       * undefined（不排除），语义比「记录不存在」更明确。
       */
      recordSuccess: (accountId) => {
        /**
         * 用 `status: 200` 标记「这是一次真实的成功请求」，而不是一次探测
         * 测量——`ProbeResult` 里没有 `source` 字段，也不该为这个用途加一个。
         * 页面据此仍能显示该账号「最近成功时刻」。
         */
        probeRepo.setMany({ [accountId]: { outcome: 'ok', atMs: Date.now(), status: 200 } })
      },
    }),
  })
  if (!outcome.ok) {
    const status = anthropicStatusOf(outcome.kind, outcome.status)
    logger.warn(`anthropic upstream failure: kind=${outcome.kind} status=${String(outcome.status)}`)
    writeAnthropicError(
      res,
      status,
      outcome.message === '' ? `上游返回 ${String(outcome.status)}` : outcome.message,
      anthropicErrorTypeOf(outcome.kind, status),
    )
    return
  }

  if (wantsStream) {
    await streamAsAnthropic(outcome.response, res, anthropicRequest.model, logger, spend)
    return
  }

  // 非流式：读干上游流再聚合后转成 Anthropic Message。
  try {
    const frames: Record<string, unknown>[] = []
    const reader = outcome.response.body!.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const { lines, rest } = splitLines(buffer)
      buffer = rest
      for (const line of lines) {
        const frame = parseLine(line)
        if (frame.kind === 'chunk') frames.push(frame.data)
      }
    }
    const aggregated = aggregateFrames(frames)
    // 记账。`usage.credit` 是上游的扣费读数；`toAnthropicMessage` 是纯函数，
    // 副作用留在这里。
    const usage = aggregated.usage ?? {}
    const u = usage as Record<string, unknown>
    spend?.record({
      credit: u.credit,
      inputTokens: u.prompt_tokens,
      outputTokens: u.completion_tokens,
      thinkingTokens: u.completion_thinking_tokens,
      cacheHitTokens: u.prompt_cache_hit_tokens,
    })
    writeJson(res, 200, toAnthropicMessage(aggregated, anthropicRequest.model))
  } catch (error) {
    logger.error('aggregating the upstream stream for /v1/messages failed', error)
    writeAnthropicError(res, 502, `聚合上游流式响应失败：${String(error)}`, 'api_error')
  }
}

/** 流式：把上游 chunk 翻译成 Anthropic 事件流。 */
async function streamAsAnthropic(
  upstream: Response,
  res: ServerResponse,
  model: string,
  logger: Logger,
  /** 消耗账本。**流式路径也必须记账**——DSH 等客户端默认走流式。 */
  spend?: { record: (usage: Record<string, unknown>) => void },
): Promise<void> {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  })

  /**
   * 流式记账。
   *
   * ## 这是一个真实缺口
   *
   * 之前只有**非流式**路径记账，而 DSH / 各 SDK **默认都用流式**——
   * 于是用 Anthropic 协议接入时，页面的「当日消耗积分 / Token」永远是 0，
   * 而 OpenAI 协议正常。用户报的「消耗的 token 没有统计」就是这个。
   *
   * 回调按帧触发，只有带 usage 的帧才真正记（不会重复计数）。
   */
  const translator = new StreamTranslator(model, undefined, (usage) => {
    spend?.record({
      credit: usage.credit,
      inputTokens: usage.prompt_tokens,
      outputTokens: usage.completion_tokens,
      thinkingTokens: usage.completion_thinking_tokens,
      cacheHitTokens: usage.prompt_cache_hit_tokens,
    })
  })
  const reader = upstream.body!.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let emittedStart = false

  const send = (event: Record<string, unknown>): void => {
    // Anthropic 的 SSE 用 `event:` 行声明类型，客户端（及 SDK）据此分发。
    // 只发 `data:` 是不行的——SDK 会拿不到 type 而直接把事件丢掉。
    res.write(`event: ${String(event.type)}\n`)
    res.write(`data: ${JSON.stringify(event)}\n\n`)
  }

  /** 是否已看到上游的 `[DONE]`（协议约定的流结束标记）。 */
  let sawDoneMarker = false
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const { lines, rest } = splitLines(buffer)
      buffer = rest
      for (const line of lines) {
        const frame = parseLine(line)
        if (frame.kind === 'done') {
          /**
           * 收到 `[DONE]` 就停止读上游（理由见 openai/routes.ts 同位置注释：
           * 上游发完 `[DONE]` 常主动关连接，那个关闭表现为 `AbortError`，
           * 会让**每一次成功请求**都记一条假中断）。
           *
           * 但这里**不能直接 return**：Anthropic 的 `message_stop` 是由
           * 循环之后的 `translator.finish()` 发出的。提前返回会让客户端
           * 永远收不到 `message_stop` —— 那才是真的流不完整。
           * 所以只标记并跳出循环，让下面的 finish() 照常执行。
           */
          sawDoneMarker = true
          break
        }
        if (frame.kind !== 'chunk') continue
        for (const event of translator.onChunk(frame.data)) {
          if (event.type === 'message_start') emittedStart = true
          send(event)
        }
      }
      if (sawDoneMarker) break
    }
    if (sawDoneMarker) await reader.cancel().catch(() => undefined)
  } catch (error) {
    // 已发完 [DONE] 后的读尾异常不是真中断（理由同 openai 侧）。
    if (sawDoneMarker) logger.info(`anthropic streaming closed after [DONE]: ${String(error)}`)
    else logger.warn(`anthropic streaming aborted: ${String(error)}`)
    // 已经写了头就不能再改状态码；发一个 error 事件让客户端知道流不完整。
    if (!emittedStart) {
      res.write('event: error\n')
      res.write(`data: ${JSON.stringify({ type: 'error', error: { type: 'api_error', message: String(error) } })}\n\n`)
    }
    res.end()
    return
  }

  for (const event of translator.finish()) send(event)
  res.end()
}

/**
 * `POST /v1/messages/count_tokens`。
 *
 * ## 为什么是估算而不是真算
 *
 * Anthropic 的这个接口由上游自己分词统计。WorkBuddy 网关**没有**一个等价的
 * 计数端点（上游只提供 chat 与目录），所以这里只能估。
 *
 * 估算方式是**保守偏高**：ASCII 按 4 字符/token、CJK 按 1 字符/token。
 * 选偏高而不是偏低的理由很实际——客户端用这个数判断「还能塞多少上下文」，
 * 低估会让它塞得太多、然后在真正请求时撞 429/超限；高估只是让它早一点压缩，
 * 代价小得多。
 *
 * 这个取舍必须如实写进文档，不能让人以为它是精确值。
 */
export function estimateTokens(body: Record<string, unknown>): number {
  const pieces: string[] = []

  const collect = (value: unknown): void => {
    if (typeof value === 'string') { pieces.push(value); return }
    if (Array.isArray(value)) { for (const entry of value) collect(entry); return }
    if (typeof value === 'object' && value !== null) {
      for (const entry of Object.values(value as Record<string, unknown>)) collect(entry)
    }
  }

  collect(body.system)
  collect(body.messages)
  collect(body.tools)

  let ascii = 0
  let wide = 0
  for (const piece of pieces) {
    for (const char of piece) {
      // CJK / 全角：单字约 1 token；其余（拉丁、数字、标点）约 4 字符 1 token。
      if (/[\u3000-\u9fff\uff00-\uffef]/u.test(char)) wide += 1
      else ascii += 1
    }
  }
  // 每条消息的结构开销（role、分隔符）也是要数的，按 4 估。
  const messageCount = Array.isArray(body.messages) ? body.messages.length : 0
  return Math.ceil(ascii / 4) + wide + messageCount * 4
}

/** `POST /v1/messages/count_tokens` 的处理。 */
/**
 * `GET /v1/models` —— Anthropic 规范的模型列表。
 *
 * ## 为什么会缺这个端点
 *
 * Anthropic 官方 SDK 在初始化模型下拉时（以及不少客户端启动时）会请求
 * `GET /v1/models?limit=1000`。网关之前只注册了 `POST /v1/messages` 与
 * `count_tokens`，于是这一跳拿到 404 —— 客户端表现为「接入失败」，
 * 而真正的对话接口其实一直是好的。
 *
 * ## 响应形状与 OpenAI 侧**不同**，不能复用
 *
 * | 字段 | Anthropic | OpenAI |
 * | --- | --- | --- |
 * | 类型标记 | `type: "model"` | `object: "model"` |
 * | 展示名 | `display_name` | 无（只有 `id`） |
 * | 创建时间 | `created_at`（ISO 8601） | `created`（秒） |
 * | 列表容器 | `data` + `has_more` + `first_id` + `last_id` | `object: "list"` + `data` |
 *
 * 所以这里单独构造，不复用 `handleModels`。
 */
export async function handleModelsList(
  req: IncomingMessage,
  res: ServerResponse,
  runtime: UpstreamRuntime,
  config: GatewayConfig,
  logger: Logger,
): Promise<void> {
  try {
    const { credential } = await runtime.credentialFor(config.account)
    const models = await runtime.models(credential, config.models)

    /**
     * `limit` 与分页。
     *
     * Anthropic 的默认 limit 是 20，最大 1000。客户端常传 `limit=1000`。
     * 我们不实现 `after_id` 游标——模型数量是几十个量级，一次全给更简单，
     * 而 `has_more` 如实反映是否还有剩余。
     */
    const url = new URL(req.url ?? '/', 'http://localhost')
    const rawLimit = Number(url.searchParams.get('limit') ?? '')
    const limit = Number.isFinite(rawLimit) && rawLimit > 0
      ? Math.min(1000, Math.floor(rawLimit))
      : 20
    const sliced = models.slice(0, limit)

    // 创建时间：Anthropic 要求 ISO 8601。网关不知道模型何时上线，
    // 用固定值而不是 `Date.now()`——后者会让每次请求都「刚刚创建」，
    // 客户端缓存会永远失效。
    const CREATED_AT = '2025-01-01T00:00:00Z'

    writeJson(res, 200, {
      data: sliced.map(model => ({
        type: 'model',
        id: model.id,
        display_name: model.name,
        created_at: CREATED_AT,
      })),
      has_more: models.length > sliced.length,
      first_id: sliced.length > 0 ? sliced[0].id : null,
      last_id: sliced.length > 0 ? sliced[sliced.length - 1].id : null,
    })
  } catch (error) {
    logger.error('listing models for /v1/models (anthropic) failed', error)
    writeAnthropicError(res, 502, `无法从 WorkBuddy 读取模型目录：${String(error)}`, 'api_error')
  }
}

export async function handleCountTokens(
  req: IncomingMessage,
  res: ServerResponse,
  config: GatewayConfig,
): Promise<void> {
  let raw: string
  try {
    raw = await readBody(req, config.maxBodyBytes)
  } catch (error) {
    writeAnthropicError(res, 413, String(error), 'invalid_request_error')
    return
  }
  let parsed: Record<string, unknown>
  try {
    const value: unknown = JSON.parse(raw)
    if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('body must be a JSON object')
    parsed = value as Record<string, unknown>
  } catch (error) {
    writeAnthropicError(res, 400, `请求体不是合法的 JSON 对象：${String(error)}`, 'invalid_request_error')
    return
  }
  writeJson(res, 200, { input_tokens: estimateTokens(parsed) })
}
