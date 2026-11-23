/**
 * 自动续期的后台调度器：定期检查每个账号的 access token，不足阈值就续期。
 *
 * ## 与一键续期按钮的分工
 *
 * - 按钮：用户显式要求，立刻跑，结果立刻可见。
 * - 这个调度器：**免维护**兜底，用户不用记得点。
 *
 * 两者调的是同一个 `runtime.refreshAccount()`，所以行为一致。
 *
 * ## 为什么阈值是 2 天（而不是上游的 5 分钟）
 *
 * 上游 `needsRefresh()` 用 5 分钟——那是「请求前临时续一下」的语义，适合
 * 单账号、有人值守的场景。网关不一样：
 *
 * 1. **实测 access 与 refresh 只差 48 小时**。若用 5 分钟，一旦错过那个窗口
 *    （网关没运行、上游抖动），下次请求就会撞上「凭证过期」。
 * 2. 用户明确要求「access 不足 2 天自动续期」。
 *
 * 2 天给了约 24 倍于阈值的缓冲：哪怕网关停机一天多，重启后仍来得及。
 *
 * ## 四条安全性质（与 CheckinScheduler 同一套纪律）
 *
 * 1. **不花积分**：续期走 OAuth 刷新接口，不产生推理请求。
 * 2. **幂等**：只有 `expiresAtMs - now < 2 天` 才续，刚续过的不会再续。
 * 3. **失败有界**：一个账号续期失败不重试同一次运行里，等下一轮（6 小时）。
 *    不做紧循环重试——上游抖动不该被每分钟敲一次。
 * 4. **可观测**：状态留在内存里，页面能读到「上次跑是什么时候、续了几个」。
 *
 * ## 判据用 JWT 的 exp
 *
 * `refreshExpiresAtMs` 字段实测会谎报（有账号字段说已过期、JWT 里还有 49.8 天），
 * 所以这里读 `jwtExpiryOf()` 解出的真实时间。
 *
 * @module workbuddy-agent-gateway/server/token-refresh-scheduler
 */

import type { Logger } from './logger.ts'
import type { UpstreamRuntime } from '../upstream/runtime.ts'
import { jwtExpiryOf } from '../upstream/runtime.ts'
import type { Journal } from './journal.ts'

/**
 * 距离 access token 到期多久时开始续期。
 *
 * 用户要求 2 天。上游默认是 5 分钟——那个值在网关场景下太薄（见模块注释）。
 */
export const AUTO_REFRESH_THRESHOLD_MS = 2 * 86_400_000

/** 检查间隔。6 小时：一天 4 次，够及时又不打扰上游。 */
export const AUTO_REFRESH_INTERVAL_MS = 6 * 3_600_000

/** 启动后延迟多久做第一次检查（让网关先服务上请求）。 */
export const AUTO_REFRESH_INITIAL_DELAY_MS = 60_000

/** 调度器对外状态（页面读取）。 */
export interface TokenRefreshState {
  /** 是否启用。 */
  enabled: boolean
  /** 阈值（毫秒）。 */
  thresholdMs: number
  /** 下一次检查的时间戳；0 表示未安排。 */
  nextAtMs: number
  /** 最近一次检查的结果。 */
  lastRun?: {
    atMs: number
    /** 检查了几个账号。 */
    checked: number
    /** 真的续期了几个。 */
    refreshed: number
    /** 失败几个。 */
    failed: number
    /** 失败的账号名与原因（最多 5 条，避免撑爆页面）。 */
    failures: Array<{ name: string, reason: string }>
  }
  /** 最近一次整体错误（例如读不到账号表）。 */
  lastError?: string
}

/** 自动续期调度器。 */
export class TokenRefreshScheduler {
  private timer: ReturnType<typeof setTimeout> | undefined
  private stopped = false
  private running = false
  private nextAtMs = 0
  private lastRun: TokenRefreshState['lastRun']
  private lastError: string | undefined

  constructor(
    private readonly options: {
      runtime: UpstreamRuntime
      logger: Logger
      /** 是否启用（来自配置）。 */
      enabled: boolean
      /** 覆盖阈值（测试用）。 */
      thresholdMs?: number
      /** 覆盖间隔（测试用）。 */
      intervalMs?: number
      /** 覆盖首次延迟（测试用）。 */
      initialDelayMs?: number
      /** 现在时刻（测试可注入）。 */
      now?: () => number
      /** 结构化日志（可选）。 */
      journal?: Journal
    },
  ) {}

  private now(): number {
    return this.options.now?.() ?? Date.now()
  }

  private threshold(): number {
    return this.options.thresholdMs ?? AUTO_REFRESH_THRESHOLD_MS
  }

  private interval(): number {
    return this.options.intervalMs ?? AUTO_REFRESH_INTERVAL_MS
  }

  /** 当前状态（页面读取）。 */
  state(): TokenRefreshState {
    return {
      enabled: this.options.enabled,
      thresholdMs: this.threshold(),
      nextAtMs: this.nextAtMs,
      ...(this.lastRun === undefined ? {} : { lastRun: this.lastRun }),
      ...(this.lastError === undefined ? {} : { lastError: this.lastError }),
    }
  }

  /** 启动。未启用时什么都不做。 */
  start(): void {
    if (!this.options.enabled) {
      this.options.logger.info('自动续期：未启用')
      return
    }
    this.stopped = false
    const delay = this.options.initialDelayMs ?? AUTO_REFRESH_INITIAL_DELAY_MS
    this.nextAtMs = this.now() + delay
    this.timer = setTimeout(() => { void this.tick() }, delay)
    this.options.logger.info(
      `自动续期：access token 不足 ${String(Math.round(this.threshold() / 3_600_000))} 小时时自动续期，`
      + `每 ${String(Math.round(this.interval() / 3_600_000))} 小时检查一次`,
    )
  }

  /** 停止（卸载或配置改变时）。 */
  stop(): void {
    this.stopped = true
    if (this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
  }

  /**
   * 跑一次检查。**返回本次结果**，便于测试直接调用（不必等定时器）。
   *
   * 不抛错：所有失败都被收进 `lastError` / `lastRun.failures`。
   */
  async runOnce(): Promise<TokenRefreshState['lastRun']> {
    /** 重入保护：上一轮还没跑完就不叠加。 */
    if (this.running) return this.lastRun
    this.running = true
    const atMs = this.now()
    try {
      let accounts
      try {
        accounts = await this.options.runtime.accounts()
      } catch (error) {
        this.lastError = `读不到账号表：${String(error).slice(0, 200)}`
        this.options.logger.warn(`自动续期：${this.lastError}`)
        return undefined
      }

      let refreshed = 0
      const failures: Array<{ name: string, reason: string }> = []
      for (const account of accounts) {
        /**
         * 判断是否该续。用 JWT 的 exp，不用 `expiresAtMs` 字段
         * ——后者是上游记录的，而 JWT 里的是签发时写死的。
         */
        /**
         * 读的是 `runtime.store.credentialFor`（按 id 取**单条凭据**），
         * 不是 `runtime.credentialFor`——后者是「按池规则挑一个账号发请求」，
         * 签名与语义都不同（吃 `AccountConfig`、返回 `{credential, accountId}`）。
         * 这里要的是「第 N 个账号的 token 什么时候过期」，所以走 store。
         */
        let accessExpiresAtMs: number | undefined
        try {
          const credential = await this.options.runtime.store.credentialFor(account.id)
          const token = (credential as { accessToken?: unknown } | undefined)?.accessToken
          accessExpiresAtMs = typeof token === 'string' ? jwtExpiryOf(token) : undefined
        } catch {
          // 取不到凭据就跳过它，不中断整轮（一个坏账号不该挡住其它 18 个）。
          continue
        }
        if (accessExpiresAtMs === undefined) continue
        if (accessExpiresAtMs - atMs >= this.threshold()) continue

        const outcome = await this.options.runtime.refreshAccount(account.id)
        if (outcome.ok && outcome.refreshed === true) {
          refreshed++
        } else if (!outcome.ok) {
          failures.push({ name: account.name, reason: outcome.reason ?? '未知原因' })
        }
      }

      this.lastError = undefined
      this.lastRun = {
        atMs,
        checked: accounts.length,
        refreshed,
        failed: failures.length,
        failures: failures.slice(0, 5),
      }

      if (refreshed > 0 || failures.length > 0) {
        this.options.logger.info(
          `自动续期：续了 ${String(refreshed)} 个`
          + (failures.length > 0 ? `，${String(failures.length)} 个失败` : ''),
        )
        this.options.journal?.[failures.length > 0 ? 'warn' : 'info']('account',
          `自动续期：续了 ${String(refreshed)} 个${failures.length > 0 ? `，${String(failures.length)} 个失败` : ''}`,
          failures.length > 0
            ? `失败的账号需要重新登录：${failures.map(f => f.name).join('、')}`
            : '')
      }
      return this.lastRun
    } finally {
      this.running = false
      this.scheduleNext()
    }
  }

  /** 安排下一轮。 */
  private scheduleNext(): void {
    if (this.stopped) return
    if (this.timer !== undefined) clearTimeout(this.timer)
    const delay = this.interval()
    this.nextAtMs = this.now() + delay
    this.timer = setTimeout(() => { void this.tick() }, delay)
  }

  private async tick(): Promise<void> {
    if (this.stopped) return
    try {
      await this.runOnce()
    } catch (error) {
      // runOnce 内部已经吞掉可预见的错误；这里是最后一道，防止定时器链断掉。
      this.lastError = String(error).slice(0, 240)
      this.options.logger.warn(`自动续期异常：${this.lastError}`)
      this.scheduleNext()
    }
  }
}
