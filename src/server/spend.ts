/**
 * 积分消耗账本：按本地日期累加「今天花了多少」。
 *
 * ## 数据从哪来
 *
 * 上游在**每次响应**的 usage 里带一个 `credit` 字段——那是本次请求的扣费读数。
 * 网关不自己算积分（算不出来：倍率、缓存命中、供应商计费规则都在上游），
 * 只是把上游报的数**加起来**。
 *
 * 所以这个数字的性质是：
 * - **真实**：它来自上游的扣费读数，不是估算；
 * - **只统计经过本网关的请求**：直接在 WorkBuddy 桌面 App 里的使用不在其中；
 * - **只对成功的请求计数**：失败的请求没有 credit。
 *
 * ## 为什么按本地日期
 *
 * 用户在 UTC+8，「今天花了多少」按本地日算才符合直觉。用 UTC 会让凌晨 0-8 点
 * 的消耗算到「昨天」。
 *
 * ## 为什么落盘
 *
 * 进程会重启（保存配置后自动重启是常规操作）。如果只在内存里，
 * 每次重启都会把「今天」清零——这个数字就失去意义了。
 *
 * @module workbuddy-agent-gateway/server/spend
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { randomBytes } from 'node:crypto'

/** 账本文件结构。 */
/** 某一天的累计。 */
export interface DaySpend {
  /** 消耗的积分。 */
  credit: number
  /** 输入 token（上游 `prompt_tokens`）。 */
  inputTokens: number
  /** 输出 token（上游 `completion_tokens`，**含**思考 token）。 */
  outputTokens: number
  /**
   * 思考 token（上游 `completion_thinking_tokens`）。
   *
   * 它是 `outputTokens` 的**子集**，单独存是为了回答「思考占了多少成本」。
   */
  thinkingTokens: number
  /**
   * 命中缓存的输入 token（上游 `prompt_cache_hit_tokens`）。
   *
   * 用来算命中率：`cacheHit / inputTokens`。命中部分通常便宜得多。
   */
  cacheHitTokens: number
  /** 记了几次账（= 经过网关的成功请求数，含探测）。 */
  requests: number
}

/** 账本文件结构。 */
interface SpendLedger {
  version: 1
  /**
   * 日期键（YYYY-MM-DD）→ 当日累计。
   *
   * ## 为什么不直接存 number
   *
   * v1 初期这里就是 `number`（只记积分）。后来加了 token 统计，改成对象。
   * 读取时对「数字」和「对象」两种形态都做兼容——一个跑了两周的账本不该
   * 因为升级而丢掉历史（见 `normalizeDay`）。
   */
  days: Record<string, DaySpend | number>
  /** 最后更新时间（epoch 毫秒），仅用于诊断。 */
  updatedAtMs?: number
}

/** 把账本里某一天的原始值归一到 {@link DaySpend}。兼容旧的纯数字形态。 */
function normalizeDay(raw: unknown): DaySpend {
  const zero: DaySpend = {
    credit: 0, inputTokens: 0, outputTokens: 0, thinkingTokens: 0, cacheHitTokens: 0, requests: 0,
  }
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 ? { ...zero, credit: raw } : zero
  }
  if (typeof raw !== 'object' || raw === null) return zero
  const d = raw as Partial<DaySpend>
  const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0)
  return {
    credit: num(d.credit),
    inputTokens: num(d.inputTokens),
    outputTokens: num(d.outputTokens),
    thinkingTokens: num(d.thinkingTokens),
    cacheHitTokens: num(d.cacheHitTokens),
    requests: num(d.requests),
  }
}

/** 账本最多保留多少天（防止无限增长）。 */
export const SPEND_KEEP_DAYS = 60

/**
 * 本地日期键（YYYY-MM-DD）。
 *
 * 与 `checkin.ts` 的 `localDayKey` 同一个口径：本地日，不是 UTC 日。
 */
export function localDayKey(nowMs = Date.now()): string {
  const date = new Date(nowMs)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${String(date.getFullYear())}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/**
 * 积分消耗账本。
 *
 * 设计成**内存 + 异步落盘**：一次请求结束时记账不该等磁盘 IO。
 * 落盘失败只累计失败次数，绝不让「记账失败」变成「请求失败」。
 */
export class SpendLedgerStore {
  private ledger: SpendLedger = { version: 1, days: {} }
  private loaded = false
  private writeQueue: Promise<void> = Promise.resolve()
  private writeFailures = 0

  constructor(private readonly filePath: string) {}

  /** 从磁盘读入（进程启动时调一次；读不到就用空账本）。 */
  async load(): Promise<void> {
    if (this.loaded) return
    this.loaded = true
    try {
      const text = await readFile(this.filePath, 'utf8')
      const parsed: unknown = JSON.parse(text)
      if (typeof parsed === 'object' && parsed !== null) {
        const document = parsed as Partial<SpendLedger>
        if (document.version === 1 && typeof document.days === 'object' && document.days !== null) {
          /**
           * 每一项都过 `normalizeDay`：
           *
           * - **旧格式**（`{"2026-11-21": 0.02}`，纯数字）→ 转成 `{credit: 0.02, ...}`
           * - **新格式**（对象）→ 原样读入
           *
           * 这里曾经只接受 `typeof value === 'number'`，换格式后会把**所有**
           * 记录丢掉——表现是「网关一重启，当日统计就归零」。测试
           * 「落盘后重新加载仍在」正是抓这个的。
           */
          const days: Record<string, DaySpend | number> = {}
          for (const [key, value] of Object.entries(document.days)) {
            const normalized = normalizeDay(value)
            // 全零的日子不保留（那是历史遗留的空记录）。
            if (normalized.credit > 0 || normalized.inputTokens > 0 || normalized.outputTokens > 0) {
              days[key] = normalized
            }
          }
          this.ledger = { version: 1, days, ...(typeof document.updatedAtMs === 'number' ? { updatedAtMs: document.updatedAtMs } : {}) }
        }
      }
    } catch {
      // 读不到（第一次运行 / 文件损坏）就用空账本，不影响服务。
    }
  }

  /**
   * 记一笔用量。
   *
   * ## 参数来自上游的 `usage` 块
   *
   * | 参数 | 上游字段 |
   * | --- | --- |
   * | `credit` | `credit` |
   * | `inputTokens` | `prompt_tokens` |
   * | `outputTokens` | `completion_tokens`（**含**思考） |
   * | `thinkingTokens` | `completion_thinking_tokens` |
   * | `cacheHitTokens` | `prompt_cache_hit_tokens` |
   *
   * ## 什么时候记一笔
   *
   * 只要**有任何一项有效**就记（并计入 `requests`）。这与旧版不同：旧版
   * 只在 `credit > 0` 时记，而实测 `credit` 常是 0（免费模型 / 不扣费时段），
   * 那样 token 统计会一行都记不上。
   *
   * 全部无效（都是 0 / undefined）时才真的跳过——那是上游没给 usage 的情况。
   */
  record(usage: {
    credit?: unknown
    inputTokens?: unknown
    outputTokens?: unknown
    thinkingTokens?: unknown
    cacheHitTokens?: unknown
    /**
     * 这一笔代表**几次请求**。默认 1。
     *
     * ## 为什么需要它
     *
     * 批量操作（如「探测所有账号」）是循环发 N 次真实请求、最后合并记一笔。
     * 原来 `record` 无条件 `requests + 1`，于是 **N 次请求只记 1 次**——
     * 页面上「请求次数」严重偏小，而积分与 token 却是对的，
     * 两者口径不一致。
     *
     * 修法有两个方向：
     * - 循环内逐个记账：N 次写盘，且每次都要重新序列化
     * - **本方案**：一笔带次数，一次写盘
     *
     * 后者的前提是「这一批请求对账本而言是可合并的」——探测确实如此
     * （同一时刻、同一模型、同一账号集合）。
     */
    requests?: unknown
  }, nowMs = Date.now()): void {
    const num = (v: unknown): number =>
      typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0
    const credit = num(usage.credit)
    const inputTokens = num(usage.inputTokens)
    const outputTokens = num(usage.outputTokens)
    const thinkingTokens = num(usage.thinkingTokens)
    const cacheHitTokens = num(usage.cacheHitTokens)
    /**
     * 次数：显式给了就用它（向下取整、至少 1），否则按 1 次算。
     *
     * 不取 0——「记了一笔但算 0 次请求」会让「有消耗但没请求」这种
     * 自相矛盾的状态出现在账本里。
     */
    const requestCount = Math.max(1, Math.floor(num(usage.requests) || 1))

    // 全零 = 上游没给 usage，不记（避免把「没数据」记成一次请求）。
    if (credit === 0 && inputTokens === 0 && outputTokens === 0 && cacheHitTokens === 0) return

    const day = localDayKey(nowMs)
    const today = normalizeDay(this.ledger.days[day])
    this.ledger.days[day] = {
      credit: today.credit + credit,
      inputTokens: today.inputTokens + inputTokens,
      outputTokens: today.outputTokens + outputTokens,
      thinkingTokens: today.thinkingTokens + thinkingTokens,
      cacheHitTokens: today.cacheHitTokens + cacheHitTokens,
      requests: today.requests + requestCount,
    }
    this.ledger.updatedAtMs = nowMs
    this.prune()
    this.persist()
  }

  /** 今天的累计（没有记录就是全零）。 */
  today(nowMs = Date.now()): DaySpend {
    return normalizeDay(this.ledger.days[localDayKey(nowMs)])
  }

  /** 某一天的累计。 */
  on(day: string): DaySpend {
    return normalizeDay(this.ledger.days[day])
  }

  /**
   * 缓存命中率（0~1）。输入为 0 时返回 `undefined`——**不除以零，也不假装是 0**
   * （0 命中率与「没有数据」是两件事）。
   */
  static cacheHitRate(spend: Pick<DaySpend, 'inputTokens' | 'cacheHitTokens'>): number | undefined {
    if (spend.inputTokens <= 0) return undefined
    return Math.min(1, spend.cacheHitTokens / spend.inputTokens)
  }

  /** 最近 N 天（新的在后），供页面或诊断使用。 */
  recentDays(count = 7, nowMs = Date.now()): Array<{ day: string } & DaySpend> {
    const out: Array<{ day: string } & DaySpend> = []
    for (let offset = count - 1; offset >= 0; offset--) {
      const at = nowMs - offset * 86_400_000
      const day = localDayKey(at)
      out.push({ day, ...normalizeDay(this.ledger.days[day]) })
    }
    return out
  }

  /** 写盘失败次数（页面据此提示账本可能不完整）。 */
  failures(): number {
    return this.writeFailures
  }

  /** 等待挂起的写盘完成（测试与重启前用）。 */
  async flush(): Promise<void> {
    await this.writeQueue.catch(() => undefined)
  }

  /** 丢弃过旧的日期，避免文件无限增长。 */
  private prune(): void {
    const keys = Object.keys(this.ledger.days).sort()
    if (keys.length <= SPEND_KEEP_DAYS) return
    for (const key of keys.slice(0, keys.length - SPEND_KEEP_DAYS)) {
      delete this.ledger.days[key]
    }
  }

  /** 原子写盘（串行，避免并发覆盖）。 */
  private persist(): void {
    const snapshot = JSON.stringify(this.ledger, null, 2)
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

/** 默认账本路径。 */
export function defaultSpendPath(dshHome: string): string {
  return join(dshHome, 'credit-spend.json')
}
