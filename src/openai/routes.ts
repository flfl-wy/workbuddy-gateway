/**
 * OpenAI 兼容路由：`POST /v1/chat/completions`、`GET /v1/models`。
 *
 * 适配的边界很清楚：
 *
 * - **请求方向基本直通**。上游本来就是 OpenAI 兼容协议，所以 `messages`、
 *   `tools`、`tool_choice`、`max_tokens`、`temperature` 都能原样过去；
 *   上游的 `prepareChatBody` 会补 system 头、归一化 tool schema、处理渠道指纹。
 * - **响应方向必须重建**。见 `./sse.ts` 的说明。
 *
 * 唯一需要网关自己做主的是**错误映射**：上游的错误分类（`kind`）决定返回什么
 * HTTP 状态码。这里刻意不复刻上游 shim 的映射表，而是按 OpenAI 协议语义重写，
 * 因为两者的「用户」不同：上游 shim 的消费者是 pi-ai（它有自己的重试逻辑），
 * 网关的消费者是任意 Agent 客户端。
 *
 * @module workbuddy-agent-gateway/openai/routes
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { UpstreamRuntime } from '../upstream/runtime.ts'
import type { GatewayConfig } from '../config/types.ts'
import { aggregateFrames, normalizeUsage, parseLine, splitLines, toChatCompletion } from './sse.ts'
import { admitModel, withOffEffort } from '../upstream/model-policy.ts'
import { chatWithFailover as runFailover, failureToProbeRecord, hasImagePart } from '../server/failover.ts'
import { imageAllowed } from '../upstream/model-policy.ts'
import type { Logger } from '../server/logger.ts'

export type { Logger } from '../server/logger.ts'

/** 上游失败 → 对外 HTTP 状态码。 */
export function statusForKind(kind: string, upstreamStatus: number): number {
  switch (kind) {
    // 凭据问题：调用方（或运维者）需要重新登录/换号，不是它的错，但也不是 500。
    case 'session_dead': return 401
    // 额度与限流：429 是 OpenAI 约定俗成、且客户端普遍会退避的状态。
    case 'hard_credit': return 402
    case 'soft_rate': return 429
    // 模型忙 / 排队：上游明确说「等一会儿再来」，与限流同属可重试类。
    case 'model_busy': return 429
    case 'model_queue': return 429
    // 内容策略拒绝：请求本身不合法。
    case 'policy_reject': return 400
    // 渠道校验（11128）：网关救不了，且换号无用；对调用方来说仍是「你的请求被拒」。
    case 'channel_reject': return 400
    // 账号被上游限制：需要人工处理，对调用方是「服务不可用」。
    case 'account_restricted': return 403
    case 'not_found': return 404
    case 'client': return 400
    case 'server': return 502
    default:
      // 未知分类不装作正常：上游状态码可用的就用它，否则 502。
      return upstreamStatus >= 400 && upstreamStatus < 600 ? upstreamStatus : 502
  }
}

/** 写一个 OpenAI 形状的错误体。 */
export function writeError(res: ServerResponse, status: number, message: string, type = 'upstream_error', code?: string | number): void {
  const body = JSON.stringify({
    error: {
      message,
      type,
      ...(code === undefined ? {} : { code }),
    },
  })
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(body)
}

/** 写一个 JSON 成功响应。 */
export function writeJson(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(value))
}

/** 读请求体，带上限。 */
export function readBody(req: IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const parts: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > limit) {
        reject(new Error(`request body exceeds ${String(limit)} bytes`))
        req.destroy()
        return
      }
      parts.push(chunk)
    })
    req.on('end', () => { resolve(Buffer.concat(parts).toString('utf8')) })
    req.on('error', reject)
  })
}

/** `GET /v1/models`。 */
export async function handleModels(
  runtime: UpstreamRuntime,
  config: GatewayConfig,
  res: ServerResponse,
  logger: Logger,
): Promise<void> {
  try {
    const { credential } = await runtime.credentialFor(config.account)
    // 传入配置：启用列表过滤、contextBudgets 压低窗口、imageModelIds 收窄图片。
    const models = await runtime.models(credential, config.models)
    writeJson(res, 200, {
      object: 'list',
      data: models.map(model => ({
        id: model.id,
        object: 'model',
        created: 0,
        owned_by: `workbuddy-${runtime.region}`,
        // 非标准但对选择模型极有用：积分倍率 0 就是免费模型（上游会改，
        // 所以照实读、不缓存成一个固定名单）。
        ...(model.multiplier === undefined ? {} : { multiplier: model.multiplier }),
        // 上报的是**应用 contextBudgets 之后**的值：调用方据此判断能塞多少。
        ...(model.reportedContextLength === undefined ? {} : { context_length: model.reportedContextLength }),
        ...(model.maxOutputTokens === undefined ? {} : { max_output_tokens: model.maxOutputTokens }),
        // 给实测支持 off 的模型补上 `off`（见 withOffEffort 的注释）。
        ...(model.reasoning === undefined ? {} : { reasoning: withOffEffort(model.id, model.reasoning) }),
      })),
    })
  } catch (error) {
    logger.error('listing models failed', error)
    writeError(res, 502, `无法从 WorkBuddy 读取模型目录：${String(error)}`, 'upstream_error')
  }
}

/** `POST /v1/chat/completions`。 */
export async function handleChatCompletions(
  req: IncomingMessage,
  res: ServerResponse,
  runtime: UpstreamRuntime,
  config: GatewayConfig,
  logger: Logger,
  /**
   * 消耗账本（可选）。每次成功响应里的 `usage.credit` 会被记进去，
   * 用于页面顶部的「当日消耗」。
   */
  spend?: { record: (usage: Record<string, unknown>) => void },
  /** 探测仓库：换号时把失败的账号记进去（让池排序避开它）。 */
  probeRepo?: import('../server/probe-model.ts').ProbeRepository,
): Promise<void> {
  let raw: string
  try {
    raw = await readBody(req, config.maxBodyBytes)
  } catch (error) {
    writeError(res, 413, String(error), 'invalid_request_error')
    return
  }

  let parsed: Record<string, unknown>
  try {
    const value: unknown = JSON.parse(raw)
    if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('body must be a JSON object')
    parsed = value as Record<string, unknown>
  } catch (error) {
    writeError(res, 400, `请求体不是合法的 JSON 对象：${String(error)}`, 'invalid_request_error')
    return
  }

  const wantsStream = parsed.stream === true

  const modelId = typeof parsed.model === 'string' ? parsed.model : ''

  // 模型准入：**在发请求之前**。配置里禁用的模型必须真的调不动——只把它从
  // `/v1/models` 里藏起来、却仍允许调用，等于「看不见但能用」，调用方会以为
  // 列表是权威。
  const admission = admitModel(config.models, modelId)
  if (!admission.allowed) {
    writeError(res, 400, admission.reason ?? '模型未被启用', 'invalid_request_error')
    return
  }

  // 图片判定：同样在发请求之前——这类拒绝是确定性的，发出去只会花一次真实
  // 额度换回一个 400，而且上游的错误信息不会说「这个模型读不了图」。
  if (!config.account.allowImages) {
    if (hasImagePart(parsed.messages)) {
      writeError(res, 400, '网关配置为不接受图片输入（account.allowImages=false）', 'invalid_request_error')
      return
    }
  } else if (hasImagePart(parsed.messages)) {
    const verified = runtime.isVerifiedMultimodal(modelId)
    if (!imageAllowed(modelId, config.models, verified)) {
      writeError(
        res, 400,
        `模型 ${modelId} 不允许接收图片。`
          + (verified
            ? '它被核验为多模态，但不在 imageModelIds 名单里。'
            : '厂商核验表没有把它收录为多模态。')
          + '请改用允许图片的模型，或去掉图片后重试。',
        'invalid_request_error',
      )
      return
    }
  }

  /**
   * **不注入任何默认推理档位。**
   *
   * 客户端说什么就发什么；客户端没说就不发——让上游用它自己的默认行为。
   *
   * ## 为什么去掉（曾经有过三级优先级）
   *
   * 之前这里会在请求未带档位时依次尝试：配置的 `defaultEfforts` → 上游声明的
   * `reasoning.defaultEffort`。两条依据都站不住：
   *
   * 1. **上游的 `defaultEffort` 不代表实际默认行为。** 实测
   *    （2026-11-21，5 次采样）`deepseek-v4.1-flash` 与 `deepseek-v4-pro`：
   *    不带 effort 时思考帧 **0/0/0/0/0**，而带 `high` 时 **720 帧**。
   *    如果 `defaultEffort: "high"` 是真的，两者该一样——它们完全不同。
   * 2. **替客户端决定档位会改变成本与延迟**，且用户无从察觉。网关是传输层，
   *    不该替调用方做这类决定。
   */
  // 声明过的 body 已被就地修改，重新序列化后发给上游。
  const preparedBody = JSON.stringify(parsed)

  // 调用方断开时中止上游请求：否则一个被取消的对话会继续烧积分。
  const controller = new AbortController()
  res.on('close', () => { if (!res.writableEnded) controller.abort() })

  const { outcome } = await runFailover({
    runtime, config, body: preparedBody, signal: controller.signal, logger, label: 'chat',
    /**
     * 换号时把失败的账号记进探测仓库。
     *
     * 这是用户要求的行为：被限流的账号要**被记住**，让池排序按恢复时间
     * 决定它是否参与后续的自动切换。不记的话，下一条请求还会优先挑它。
     */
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
    const status = statusForKind(outcome.kind, outcome.status)
    logger.warn(`upstream chat failed: kind=${outcome.kind} status=${String(outcome.status)}`)
    writeError(res, status, outcome.message === '' ? `上游返回 ${String(outcome.status)}` : outcome.message, outcome.kind, outcome.status)
    return
  }

  /**
   * 从一帧里挖出 `usage` 记账。
   *
   * 上游把 usage 放在**最后一帧**（流式）或响应体里（非流式）。这里按帧回调，
   * 每帧都看一眼——只有带 usage 的帧才会真的记，所以不会重复计数。
   *
   * **记的是完整用量**（credit / 输入 / 输出 / 思考 / 缓存命中），不只是积分。
   */
  const recordUsageFrom = (_rebuilt: Record<string, unknown>, original: Record<string, unknown>): void => {
    /**
     * 必须读**原始帧**的 usage，不能读 rebuilt。
     *
     * `rebuildChunk` 为保证客户端兼容只保留
     * `prompt_tokens` / `completion_tokens` / `total_tokens` / `credit`，
     * 缓存命中与思考 token 都在那一步被裁掉——读 rebuilt 会永远得到 0。
     */
    const usage = typeof original.usage === 'object' && original.usage !== null
      ? original.usage as Record<string, unknown>
      : undefined
    if (usage === undefined) return
    spend?.record({
      credit: usage.credit,
      inputTokens: usage.prompt_tokens,
      // `completion_tokens` 已含思考 token（实测：思考 33 时报 259，其中含 33）。
      outputTokens: usage.completion_tokens,
      thinkingTokens: usage.completion_thinking_tokens,
      cacheHitTokens: usage.prompt_cache_hit_tokens,
    })
  }

  if (wantsStream) {
    await streamThrough(outcome.response, res, logger, recordUsageFrom)
    return
  }

  // 非流式：上游只支持流式，所以这里把流读干再聚合。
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
        // `[DONE]` 之后不会再有内容帧，但流可能还挂着直到 EOF；直接继续读，
        // 把剩余的字节排空即可（上游的行为是一致的）。
      }
    }
    const aggregated = aggregateFrames(frames)
    // 非流式路径也要记账：客户端没要 stream 时走的是这条分支。
    // 非流式：`aggregated.usage` 来自 aggregateFrames，它保留了原始帧的
    // 完整 usage（不经 rebuildChunk），所以缓存/思考字段仍可用。
    recordUsageFrom({}, { usage: aggregated.usage })
    writeJson(res, 200, toChatCompletion(aggregated))
  } catch (error) {
    logger.error('aggregating the upstream stream failed', error)
    writeError(res, 502, `聚合上游流式响应失败：${String(error)}`, 'upstream_error')
  }
}

/**
 * 流式透传，但**重建每一帧**。
 *
 * 透传原始字节是不行的（见 `./sse.ts` 开头）；重建的代价是每条 `data:` 行都要
 * 解析+序列化一次，好处是调用方拿到的一定是规范帧。
 */
async function streamThrough(
  upstream: Response,
  res: ServerResponse,
  logger: Logger,
  /**
   * 每帧重建后回调，用于把上游报的 `usage.credit` 记进消耗账本。
   *
   * 放在这里而不是 `rebuildChunk` 内部：那个函数是纯函数，被单测直接调用，
   * 加副作用会让它的行为依赖外部状态。
   */
  onFrame?: (rebuilt: Record<string, unknown>, original: Record<string, unknown>) => void,
): Promise<void> {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    // 反向代理常见的缓冲会破坏流式；明确关掉。
    'x-accel-buffering': 'no',
  })

  const reader = upstream.body!.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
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
        if (frame.kind === 'ignore') continue
        if (frame.kind === 'done') {
          res.write('data: [DONE]\n\n')
          sawDoneMarker = true
          /**
           * **收到 `[DONE]` 就结束，不再读上游。**
           *
           * ## 这一行修掉的是一个「假中断」日志
           *
           * 原来这里是 `continue`——继续 `await reader.read()` 等上游 EOF。
           * 但上游发完 `[DONE]` 之后通常会**主动关闭连接**，而那个关闭在某些
           * 时机下表现为 `AbortError` 而不是正常的 `done=true`。
           *
           * 结果是：**每一次完全成功的请求都往日志里写一条
           * `streaming aborted`**。实测诊断（sawDone 标记）：
           * 8 条里 7 条是 `sawDone=true`——也就是 `[DONE]` 早就写给客户端了。
           *
           * 用户看到的表现是「每次请求都有这条日志」，而请求其实完全正常。
           *
           * `[DONE]` 就是协议约定的流结束标记：客户端已经拿到完整结束信号，
           * 再读上游不会有内容帧。主动 `cancel()` 让连接干净释放。
           */
          await reader.cancel().catch(() => undefined)
          return
        }
        const rebuilt = rebuildChunk(frame.data)
        if (rebuilt !== undefined) {
          res.write(`data: ${JSON.stringify(rebuilt)}\n\n`)
          /**
           * 同时交出**原始帧**。
           *
           * `rebuildChunk` 会裁掉非标准字段（`prompt_cache_hit_tokens`、
           * `completion_thinking_tokens` 等）——那对客户端是必要的（严格
           * 客户端见到多余字段会报错），但记账需要它们。
           *
           * 之前只传 rebuilt，导致记进账本的缓存命中数与思考 token **永远是 0**
           * ——哪怕上游明明报了 `cache_hit=1408`。用户看到的「缓存命中率一直
           * 0%」就是这个原因。
           */
          onFrame?.(rebuilt, frame.data)
        }
      }
    }
  } catch (error) {
    /**
     * 区分两种中断，日志级别不同：
     *
     * - **`sawDoneMarker === true`**：`[DONE]` 已经写给客户端了。这次请求
     *   在协议上**已经完成**，之后的异常只可能来自「读尾」——不记 warn。
     * - **`sawDoneMarker === false`**：没发完 `[DONE]` 就断了。这才是真的
     *   中断（客户端取消 / 上游断流 / 网络问题），值得 warn。
     */
    if (sawDoneMarker) {
      logger.info(`streaming closed after [DONE]: ${String(error)}`)
    } else {
      logger.warn(`streaming aborted: ${String(error)}`)
    }
  } finally {
    res.end()
  }
}

/**
 * 把上游的一帧改写成规范帧。
 *
 * 保留：`id` / `object` / `created` / `model` / `choices[].index` /
 * `choices[].delta.{content,reasoning_content,tool_calls}` /
 * `choices[].finish_reason` / 规范化的 `usage`。
 * 丢弃：`extra_fields`、`refusal`、`function_call`、`logprobs`、`prompt_*_details`
 * 等一切非规范字段（上游会在每个 chunk 里都带一遍）。
 *
 * 返回 `undefined` 表示这一帧没有任何对外含义（例如只有空的 delta），可以省掉。
 */
export function rebuildChunk(frame: Record<string, unknown>): Record<string, unknown> | undefined {
  const choices = Array.isArray(frame.choices) ? frame.choices : []
  const rebuiltChoices: Record<string, unknown>[] = []

  for (const choice of choices) {
    if (typeof choice !== 'object' || choice === null) continue
    const c = choice as Record<string, unknown>
    const delta = (typeof c.delta === 'object' && c.delta !== null ? c.delta : {}) as Record<string, unknown>
    const outDelta: Record<string, unknown> = {}

    if (typeof delta.role === 'string') outDelta.role = delta.role
    if (typeof delta.content === 'string' && delta.content !== '') outDelta.content = delta.content
    if (typeof delta.reasoning_content === 'string' && delta.reasoning_content !== '') {
      outDelta.reasoning_content = delta.reasoning_content
    }
    if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) {
      outDelta.tool_calls = delta.tool_calls.map(entry => {
        const e = entry as Record<string, unknown>
        const fn = (typeof e.function === 'object' && e.function !== null ? e.function : {}) as Record<string, unknown>
        return {
          index: typeof e.index === 'number' ? e.index : 0,
          ...(typeof e.id === 'string' && e.id !== '' ? { id: e.id } : {}),
          type: 'function',
          function: {
            ...(typeof fn.name === 'string' && fn.name !== '' ? { name: fn.name } : {}),
            ...(typeof fn.arguments === 'string' && fn.arguments !== '' ? { arguments: fn.arguments } : {}),
          },
        }
      })
    }

    const finish = typeof c.finish_reason === 'string' && c.finish_reason !== '' ? c.finish_reason : null
    // 既没有内容也没有结束标记的帧对外没有含义。
    if (Object.keys(outDelta).length === 0 && finish === null) continue
    rebuiltChoices.push({ index: typeof c.index === 'number' ? c.index : 0, delta: outDelta, finish_reason: finish })
  }

  const usage = typeof frame.usage === 'object' && frame.usage !== null ? frame.usage as Record<string, unknown> : undefined
  if (rebuiltChoices.length === 0 && usage === undefined) return undefined

  return {
    id: typeof frame.id === 'string' ? frame.id : `chatcmpl-${Date.now()}`,
    object: 'chat.completion.chunk',
    created: typeof frame.created === 'number' ? frame.created : Math.floor(Date.now() / 1000),
    model: typeof frame.model === 'string' ? frame.model : '',
    choices: rebuiltChoices,
    ...(usage === undefined ? {} : {
      /**
       * 复用 `normalizeUsage` 而不是在这里再列一遍白名单。
       *
       * 之前这里手写了四个字段，与 `sse.ts` 的 `normalizeUsage` 各维护一份
       * ——补缓存字段时只改一处就会漏掉另一处（流式与非流式行为不一致，
       * 而这种差异极难发现）。
       */
      usage: normalizeUsage(usage),
    }),
  }
}
