/**
 * 网关自己的账号可用性探测。
 *
 * ## 与上游 `dsh-connect-workbuddy` 的关系：**只借协议，不借数据**
 *
 * 之前网关卡片的「上游测量」是**读上游写的文件**（`~/.dsh/.workbuddy-pool.cn.json`）。
 * 那个设计的问题不是错的，但耦合：上游没跑过探测、或者文件被删，网关就没有任何
 * 可用性信息。这个模块把它换掉——探测由网关自己做，结论存在自己的文件里。
 *
 * **探测请求的形状**参考上游 `probe.ts`（它的注释里有三条实测结论，值得照抄）：
 *
 * 1. **首条消息必须是 system**。国际网关对 `[{role:'user'}]` 一律返回 400 /
 *    11128（`first message is not system prompt`）。只发 user 会把整个国际版
 *    误报成不可用。
 * 2. **恢复时间在上游的响应体里，不在响应头里**。实测被限流的 429 正文写着
 *    「将在 2026-09-30 02:30:30 UTC+8 重置」。所以要从正文解析，不能只看头。
 * 3. **限流按请求体积触发**。极小请求永远「可用」，而真实长对话会越过阈值被拒
 *    ——这就是「测试通过、实际被限」。所以探测故意发**真实体积**的请求。
 *
 * 但**结论不共享**：`probe-model.ts` 不读上游的池文件，结果写在自己的
 * `~/.dsh/.workbuddy-gateway-probe.<region>.json` 里。
 *
 * ## 成本
 *
 * 一次探测约 25,000 token（112KB body），实测单次 `credit: 0.72`。
 * 19 个账号一轮约 13.7 积分。所以它**只能手动触发**，绝不自动跑。
 *
 * @module workbuddy-agent-gateway/server/probe-model
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { randomBytes } from 'node:crypto'
import type { Region } from '../config/types.ts'
import type { UpstreamRuntime } from '../upstream/runtime.ts'

/**
 * 探测结论。
 *
 * 与上游同名的那些值语义一致（这样两边的心智模型不分裂），但**来源独立**。
 */
export type ProbeOutcome =
  /** 成功：账号能正常服务 */
  | 'ok'
  /** 被限流（用得太频繁），通常带恢复时间 */
  | 'rate-limited'
  /** 模型忙（14003）——是模型的问题，不是账号的问题 */
  | 'model-busy'
  /** 积分耗尽 */
  | 'out-of-credit'
  /** 凭据失效，需要重新登录 */
  | 'credential-rejected'
  /** 内容策略拒绝——是请求的问题，不该记成账号不可用 */
  | 'policy-rejected'
  /** 账号被上游限制（异常活动） */
  | 'account-restricted'
  /** 被渠道校验拦截（11128）——是提示词开头的问题 */
  | 'channel-rejected'
  /** 上游不可达 */
  | 'unavailable'
  /** 其它失败 */
  | 'failed'

/** 一次探测的结果。 */
export interface ProbeResult {
  outcome: ProbeOutcome
  /** 测量时刻。 */
  atMs: number
  /** 往返耗时（仅成功时）。 */
  elapsedMs?: number
  /** 上游的 HTTP 状态；0 表示请求没发出去。 */
  status?: number
  /** 上游原话（已打码）。失败时才有。 */
  message?: string
  /** 上游给出的「什么时候可以再试」。没说就是 undefined——不编。 */
  retryAtMs?: number
  /** 恢复时间的来源，用于说明这个时间有多可信。 */
  retrySource?: 'retry-after' | 'upstream-message' | 'model-busy-tips'
  /** 这次探测消耗的积分（上游报的 credit）。 */
  creditSpent?: number
  /**
   * 这次探测消耗的 token（输入 / 输出 / 思考 / 缓存命中）。
   *
   * **探测会真实消耗 token**（约 25k 输入），所以这些数必须进账本——否则
   * 「当日消耗积分」含探测、「当日消耗 Token」不含，两个数口径不一致。
   */
  inputTokens?: number
  outputTokens?: number
  thinkingTokens?: number
  cacheHitTokens?: number
  /**
   * 用哪个模型探测的。
   *
   * **必须记录**：限流是**按模型**判定的——同一个账号用 flash 探测可能 `ok`，
   * 用 pro 就可能 `rate-limited`（pro 的阈值更高或更忙）。不记下这个字段，
   * 页面就无法说明「是哪个模型被限流」，而用户看到的「限流」也就失去了前提。
   */
  modelId?: string
}

/**
 * 探测体积：25,000 token。
 *
 * 与上游的默认值一致。对应约 112KB body、实测 `prompt_tokens: 25023`。
 * 更小会更便宜，但**小体积探测会误报可用**（限流按体积触发），
 * 所以这里选一个被实测验证过的值，不做成可配置。
 */
export const PROBE_INPUT_TOKENS = 25_000

/** 探测体积换算成字符的系数（上游实测约 4.5 字符/token）。 */
const CHARS_PER_TOKEN = 4.5

/** 中性填充文本，只为凑体积，不含任何用户内容。 */
const FILLER = 'The quick brown fox jumps over the lazy dog. '

/**
 * 探测用的 system 提示词。
 *
 * **必须是一条 system 消息**：国际网关对 `[{role:'user'}]` 一律 400 + 11128。
 * 内容保持中性，避免触发内容策略。
 */
const PROBE_SYSTEM = 'You are a health check. Reply with a single word.'

/** 探测请求的 max_tokens。只要一个词，不需要长回答。 */
const PROBE_MAX_TOKENS = 8

/**
 * 构造探测请求体。
 *
 * `stream` 强制 true：上游拒绝非流式的 chat 请求。
 */
export function probeRequestBody(modelId: string, inputTokens = PROBE_INPUT_TOKENS): string {
  const targetChars = Math.ceil(inputTokens * CHARS_PER_TOKEN)
  const filler = FILLER.repeat(Math.ceil(targetChars / FILLER.length))
  return JSON.stringify({
    model: modelId,
    messages: [
      { role: 'system', content: PROBE_SYSTEM },
      { role: 'user', content: `${filler}Reply with a single word.` },
    ],
    max_tokens: PROBE_MAX_TOKENS,
    stream: true,
  })
}

/** 模型忙时上游建议的等待（`displayTips`：建议等待约 1 分钟）。 */
export const MODEL_BUSY_COOLDOWN_MS = 60_000

/**
 * 从上游的回复正文里解析「什么时候重置」。
 *
 * 实测形态：
 * ```
 * {"code":6004,"msg":"您的使用量已超出频率限制，将在 2026-09-30 02:30:30 UTC+8 重置，…"}
 * ```
 * 也可能带英文（`reset at 2026-09-30 02:30:30 UTC+8`）。
 *
 * 解析不出来就返回 undefined——**不编一个倒计时**。
 */
export function parseResetAt(body: string, nowMs = Date.now()): number | undefined {
  // 2026-09-30 02:30:30，后面可能跟 UTC+8 / +08:00 / 无时区
  const dateMatch = /(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/u.exec(body)
  if (dateMatch === null) return undefined
  const [, y, mo, d, h, mi, s] = dateMatch
  // 时区偏移：`UTC+8` / `+08:00` / `GMT+8`
  const zoneMatch = /(?:UTC|GMT)?\s*([+-])(\d{1,2})(?::?(\d{2}))?/iu.exec(body.slice((dateMatch.index ?? 0) + dateMatch[0].length))
  let offsetMinutes = -new Date().getTimezoneOffset()
  if (zoneMatch !== null) {
    const sign = zoneMatch[1] === '-' ? -1 : 1
    const hours = Number(zoneMatch[2])
    const mins = zoneMatch[3] === undefined ? 0 : Number(zoneMatch[3])
    if (hours <= 14) offsetMinutes = sign * (hours * 60 + mins)
  }
  const utcMs = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s))
  if (!Number.isFinite(utcMs)) return undefined
  const atMs = utcMs - offsetMinutes * 60_000
  // 明显过去的时间戳（超过 1 天）当作解析失败：上游不会给一个已经过去的重置点。
  if (atMs < nowMs - 86_400_000) return undefined
  return atMs
}

/** 解析响应头里的 `Retry-After`（秒数或 HTTP 日期）。 */
export function parseRetryAfter(value: string | null, nowMs = Date.now()): number | undefined {
  if (value === null || value.trim() === '') return undefined
  const seconds = Number(value.trim())
  if (Number.isFinite(seconds) && seconds >= 0) return nowMs + seconds * 1000
  const date = Date.parse(value)
  return Number.isFinite(date) ? date : undefined
}

/**
 * 把上游的一次探测应答归类。
 *
 * 判据按**上游自己的语义**分，不做「都是失败」的粗分——因为池的处置不同：
 * - `model-busy`：模型的问题，不该把账号踢出池
 * - `policy-rejected`：请求的问题，同样不该踢账号
 * - `account-restricted`：账号级限制，该踢
 */
export function classifyProbe(input: {
  ok: boolean
  status: number
  body: string
  retryAfter?: string | null
  nowMs?: number
}): Pick<ProbeResult, 'outcome' | 'retryAtMs' | 'retrySource'> {
  const nowMs = input.nowMs ?? Date.now()
  const body = input.body

  if (input.ok) return { outcome: 'ok' }

  // 业务码优先于 HTTP 状态：上游大量用 200 包错误，也用 400 包错误。
  const codeMatch = /"code"\s*:\s*(-?\d+)/u.exec(body)
  const code = codeMatch === null ? undefined : Number(codeMatch[1])

  // 14003：模型忙（不是账号问题）
  if (code === 14003) {
    return { outcome: 'model-busy', retryAtMs: nowMs + MODEL_BUSY_COOLDOWN_MS, retrySource: 'model-busy-tips' }
  }
  // 11128：渠道校验拦截（提示词开头的问题）
  if (code === 11128) return { outcome: 'channel-rejected' }

  const lower = body.toLowerCase()

  // 积分耗尽
  if (/额度不足|积分不足|余额不足|out of credit|insufficient.{0,12}(credit|quota|balance)/iu.test(body)) {
    return { outcome: 'out-of-credit' }
  }
  // 限流（6004 是实测的「超出频率限制」）
  if (code === 6004 || input.status === 429
    || /频率限制|限流|too many requests|rate.?limit/iu.test(lower)) {
    const fromHeader = parseRetryAfter(input.retryAfter ?? null, nowMs)
    if (fromHeader !== undefined) return { outcome: 'rate-limited', retryAtMs: fromHeader, retrySource: 'retry-after' }
    const fromBody = parseResetAt(body, nowMs)
    if (fromBody !== undefined) return { outcome: 'rate-limited', retryAtMs: fromBody, retrySource: 'upstream-message' }
    return { outcome: 'rate-limited' }
  }
  // 凭据失效
  if (input.status === 401 || input.status === 403) {
    if (/policy|内容|违规|敏感/iu.test(body)) return { outcome: 'policy-rejected' }
    if (/restricted|异常|风控/iu.test(body)) return { outcome: 'account-restricted' }
    return { outcome: 'credential-rejected' }
  }
  if (input.status === 0 || input.status >= 500) return { outcome: 'unavailable' }
  return { outcome: 'failed' }
}

/**
 * 从 SSE 流里取出 `usage.credit`（这次探测花了多少）。
 *
 * 保留这个窄接口是因为探测的**判定**只关心「花没花钱」（免费模型 ×0）。
 * 但记账需要完整的 token，所以另给了 {@link usageOfStream}。
 */
export function creditOfStream(text: string): number | undefined {
  const match = /"credit"\s*:\s*(-?[0-9]*\.?[0-9]+)/u.exec(text)
  if (match === null) return undefined
  const value = Number(match[1])
  return Number.isFinite(value) ? value : undefined
}

/** 探测消耗的完整用量（与推理请求同一套字段）。 */
export interface ProbeUsage {
  credit?: number
  inputTokens?: number
  outputTokens?: number
  thinkingTokens?: number
  cacheHitTokens?: number
}

/**
 * 从 SSE 流里取出**完整** usage。
 *
 * ## 为什么之前漏了 token
 *
 * 原来只有一个 `creditOfStream`——用正则抓 `"credit":`。于是探测消耗的
 * **积分**进了账本，但**token 完全没记**。用户报「探测模型消耗的 token
 * 好像没有统计到当日消耗中」就是这个。
 *
 * 实测一次探测约 25k 输入 token，而页面上的「当日消耗 Token」不含它
 * ——数字偏小，且和「当日消耗积分」的口径不一致（积分含探测、token 不含）。
 *
 * ## 怎么取
 *
 * 按 OpenAI 形状找 `usage` 对象。上游把 usage 放在**最后一帧**，所以扫描
 * 所有 `data:` 行、取最后一个带 `usage` 的。不能简单正则——那是字符串匹配，
 * 容易抓到 message 里恰好出现的 `"credit"` 字样（`creditOfStream` 就有这个
 * 隐患，但它只用于「是不是免费模型」的粗判断，影响小）。
 */
export function usageOfStream(text: string): ProbeUsage {
  const out: ProbeUsage = {}
  const assign = (usage: Record<string, unknown>): void => {
    const num = (v: unknown): number | undefined =>
      typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined
    const credit = num(usage.credit)
    const inputTokens = num(usage.prompt_tokens)
    const outputTokens = num(usage.completion_tokens)
    /**
     * 思考 token 有两个来源（标准位置与非标准字段），取有值的那个。
     * 与 `openai/routes.ts` 的 `normalizeUsage` 同一套规则。
     */
    const details = usage.completion_tokens_details
    const reasoningFromDetails = typeof details === 'object' && details !== null
      ? num((details as Record<string, unknown>).reasoning_tokens)
      : undefined
    const thinkingTokens = reasoningFromDetails ?? num(usage.completion_thinking_tokens)
    const cacheHitTokens = num(usage.prompt_cache_hit_tokens)
      ?? (typeof usage.prompt_tokens_details === 'object' && usage.prompt_tokens_details !== null
        ? num((usage.prompt_tokens_details as Record<string, unknown>).cached_tokens)
        : undefined)
    if (credit !== undefined) out.credit = credit
    if (inputTokens !== undefined) out.inputTokens = inputTokens
    if (outputTokens !== undefined) out.outputTokens = outputTokens
    if (thinkingTokens !== undefined) out.thinkingTokens = thinkingTokens
    if (cacheHitTokens !== undefined) out.cacheHitTokens = cacheHitTokens
  }

  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim()
    if (!line.startsWith('data: ')) continue
    const payload = line.slice(6)
    if (payload === '[DONE]') continue
    let parsed: unknown
    try {
      parsed = JSON.parse(payload)
    } catch {
      continue
    }
    if (typeof parsed !== 'object' || parsed === null) continue
    const usage = (parsed as Record<string, unknown>).usage
    if (typeof usage === 'object' && usage !== null) {
      assign(usage as Record<string, unknown>)
    }
  }
  return out
}

/** 探测结果存储：`账号 id → 结果`。 */
interface ProbeStore {
  version: 1
  region: Region
  /** 探测体积（记录下来，便于判断历史结论是在什么条件下得出的）。 */
  inputTokens: number
  results: Record<string, ProbeResult>
  updatedAtMs?: number
}

/** 探测一个账号。永不抛错——失败被收进结果里。 */
export async function probeOne(options: {
  runtime: UpstreamRuntime
  accountId: string
  modelId: string
  signal?: AbortSignal
  nowMs?: number
}): Promise<ProbeResult> {
  const nowMs = options.nowMs ?? Date.now()
  const started = Date.now()

  let credential: { accessToken?: unknown }
  try {
    credential = await options.runtime.store.credentialFor(options.accountId) as never
  } catch (error) {
    return { outcome: 'failed', atMs: nowMs, modelId: options.modelId, message: `取凭据失败：${String(error).slice(0, 160)}` }
  }
  if (credential === undefined || credential === null || typeof credential.accessToken !== 'string') {
    return { outcome: 'failed', atMs: nowMs, modelId: options.modelId, message: '本机凭据库里取不到这个账号' }
  }

  try {
    const answer = await options.runtime.client.probeChat(
      credential as never,
      probeRequestBody(options.modelId),
      options.signal,
    ) as {
      ok: boolean
      status: number
      retryAfter: string | null
      /** 失败时的正文摘录（只在 ok=false 时存在）。 */
      body?: string
      /** 成功时是**未读的流**，调用方负责读完并丢弃。 */
      response?: Response
    }

    /**
     * 成功时上游给的是流（`response`），不是字符串——必须自己读干。
     *
     * 这一步不能省：不读的话连接不会被正确关闭，而且拿不到 `usage.credit`
     * （探测花了多少钱）。
     */
    let body = answer.body ?? ''
    if (answer.ok && answer.response !== undefined) {
      try {
        body = await answer.response.text()
      } catch {
        // 读流失败不影响「它可用」这个结论——用户要的是能不能用。
      }
    }

    const classified = classifyProbe({
      ok: answer.ok,
      status: answer.status,
      body,
      retryAfter: answer.retryAfter,
      nowMs,
    })
    /**
     * 解析完整 usage（不只是 credit）。
     *
     * 原来只取 `credit`，导致探测消耗的 **token 完全没进账本**。实测一次
     * 探测约 25k 输入 token，累积起来不是小数目。
     */
    const usage = answer.ok ? usageOfStream(body) : {}
    const credit = answer.ok ? (usage.credit ?? creditOfStream(body)) : undefined

    return {
      outcome: classified.outcome,
      atMs: nowMs,
      modelId: options.modelId,
      ...(answer.ok ? { elapsedMs: Date.now() - started } : {}),
      status: answer.status,
      ...(classified.retryAtMs === undefined ? {} : { retryAtMs: classified.retryAtMs }),
      ...(classified.retrySource === undefined ? {} : { retrySource: classified.retrySource }),
      ...(credit === undefined ? {} : { creditSpent: credit }),
      ...(usage.inputTokens === undefined ? {} : { inputTokens: usage.inputTokens }),
      ...(usage.outputTokens === undefined ? {} : { outputTokens: usage.outputTokens }),
      ...(usage.thinkingTokens === undefined ? {} : { thinkingTokens: usage.thinkingTokens }),
      ...(usage.cacheHitTokens === undefined ? {} : { cacheHitTokens: usage.cacheHitTokens }),
      ...(answer.ok ? {} : { message: body.slice(0, 300) }),
    }
  } catch (error) {
    return {
      outcome: 'unavailable',
      atMs: nowMs,
      modelId: options.modelId,
      status: 0,
      message: String(error).slice(0, 300),
    }
  }
}

/**
 * 探测结果仓库。
 *
 * 与上游的池文件**完全独立**：另一个文件名、另一个格式、另一份数据。
 * 卸载上游、删掉它的文件，这个仓库照常工作。
 */
export class ProbeRepository {
  private store: ProbeStore
  private writeQueue: Promise<void> = Promise.resolve()
  private writeFailures = 0
  private loaded = false

  constructor(private readonly filePath: string, private readonly region: Region, private readonly inputTokens = PROBE_INPUT_TOKENS) {
    this.store = { version: 1, region, inputTokens, results: {} }
  }

  async load(): Promise<void> {
    if (this.loaded) return
    this.loaded = true
    try {
      const text = await readFile(this.filePath, 'utf8')
      const parsed: unknown = JSON.parse(text)
      if (typeof parsed === 'object' && parsed !== null) {
        const document = parsed as Partial<ProbeStore>
        if (document.version === 1 && typeof document.results === 'object' && document.results !== null) {
          const results: Record<string, ProbeResult> = {}
          for (const [id, value] of Object.entries(document.results)) {
            if (typeof value === 'object' && value !== null && typeof (value as ProbeResult).outcome === 'string') {
              results[id] = value as ProbeResult
            }
          }
          this.store = {
            version: 1,
            region: document.region ?? this.region,
            inputTokens: typeof document.inputTokens === 'number' ? document.inputTokens : this.inputTokens,
            results,
            ...(typeof document.updatedAtMs === 'number' ? { updatedAtMs: document.updatedAtMs } : {}),
          }
        }
      }
    } catch {
      // 读不到就用空的：从没探测过是正常状态，不是错误。
    }
  }

  /** 读一个账号的探测结果。 */
  get(accountId: string): ProbeResult | undefined {
    return this.store.results[accountId]
  }

  /** 全部结果（页面用）。 */
  all(): Readonly<Record<string, ProbeResult>> {
    return this.store.results
  }

  /** 写入一批结果。 */
  setMany(results: Record<string, ProbeResult>): void {
    Object.assign(this.store.results, results)
    this.store.updatedAtMs = Date.now()
    this.persist()
  }

  /** 清空（账号删除时用，避免留下孤儿记录）。 */
  forget(accountId: string): void {
    if (this.store.results[accountId] === undefined) return
    delete this.store.results[accountId]
    this.persist()
  }

  failures(): number {
    return this.writeFailures
  }

  async flush(): Promise<void> {
    await this.writeQueue.catch(() => undefined)
  }

  private persist(): void {
    const snapshot = JSON.stringify(this.store, null, 2)
    this.writeQueue = this.writeQueue
      .then(async () => {
        await mkdir(dirname(this.filePath), { recursive: true })
        const temp = `${this.filePath}.${randomBytes(4).toString('hex')}.tmp`
        await writeFile(temp, `${snapshot}\n`, 'utf8')
        await rename(temp, this.filePath)
      })
      .catch(() => {
        this.writeFailures++
      })
  }
}

/** 默认存储路径（与上游的 `.workbuddy-pool.*` 完全不同名）。 */
export function defaultProbeStorePath(dshHome: string, region: Region): string {
  return join(dshHome, `.workbuddy-gateway-probe.${region}.json`)
}
