/**
 * 自动签到的调度器：持有定时器与「今天签过了吗」的状态。
 *
 * ## 与 checkin.ts 的分工
 *
 * - `checkin.ts` 拥有**规则**（该签谁、怎么签、8 点怎么算），纯函数，可测。
 * - 这个文件拥有**副作用**（定时器、状态读写），薄到不需要单测逻辑。
 *
 * 分开的理由与上游一致：规则要能脱离时钟与网络被验证，而定时器一旦混进去，
 * 每条用例都得伪装时间。
 *
 * ## 四条安全性质
 *
 * 1. **幂等**：调的是同一个 `checkinAll`，它先读状态、已签到不发写请求。
 *    所以重复定时器、重启、手动点一次都不会重复领取。
 * 2. **按本地日去重**：用一个「最后成功签到的本地日期」标记，同一天不重复跑。
 * 3. **失败有界**：失败后 30 分钟重试，最多 3 次，然后等明天。
 *    不做无限重试——上游挂了不该被每分钟敲一次。
 * 4. **可观测**：状态与结果都留在内存里，页面能读到「今天签了几个」。
 *
 * @module workbuddy-agent-gateway/server/checkin-scheduler
 */

import type { Logger } from './logger.ts'
import type { AccountConfig, CheckinConfig } from '../config/types.ts'
import type { UpstreamRuntime } from '../upstream/runtime.ts'
import {
  checkinAll, hasReachedCheckinTime, localDayKey, nextCheckinAtMs,
  type CheckinSummary,
} from './checkin.ts'

/** 连续失败多少次后放弃今天。 */
export const CHECKIN_MAX_RETRIES = 3

/** 失败后多久重试。 */
export const CHECKIN_RETRY_MS = 30 * 60_000

/** 调度器对外暴露的状态（页面读取）。 */
export interface CheckinSchedulerState {
  /** 是否启用。 */
  enabled: boolean
  /** 本机时区下「今天」的日期键。 */
  today: string
  /** 今天是否已经完成过一次（成功）。 */
  doneToday: boolean
  /** 今天已经连续失败几次。 */
  failures: number
  /** 下一次自动签到的时间戳。 */
  nextAtMs: number
  /** 最近一次执行的结果。 */
  lastRun?: CheckinSummary
  /** 最近一次错误。 */
  lastError?: string
}

/**
 * 自动签到调度器。
 *
 * 生命周期由 `apply` 的 `ctx.effect` 管理：插件卸载时 `stop()`。
 */
export class CheckinScheduler {
  private timer: ReturnType<typeof setTimeout> | undefined
  private stopped = false
  private running = false
  private doneDay: string | undefined
  private failures = 0
  private nextAtMs = 0
  private lastRun: CheckinSummary | undefined
  private lastError: string | undefined

  constructor(
    private readonly options: {
      runtime: UpstreamRuntime
      account: AccountConfig
      config: CheckinConfig
      logger: Logger
      /** 现在时刻（测试可注入）。 */
      now?: () => number
    },
  ) {}

  private now(): number {
    return this.options.now?.() ?? Date.now()
  }

  /** 当前状态（页面读取）。 */
  state(): CheckinSchedulerState {
    const now = this.now()
    const today = localDayKey(now, this.options.config.timeZone)
    return {
      enabled: this.options.config.enabled,
      today,
      doneToday: this.doneDay === today,
      failures: this.failures,
      nextAtMs: this.nextAtMs,
      ...(this.lastRun === undefined ? {} : {
        lastRun: this.lastRun,
        lastClaimed: this.lastRun.claimed,
        lastAlready: this.lastRun.already,
        lastFailed: this.lastRun.failed,
      }),
      ...(this.lastError === undefined ? {} : { lastError: this.lastError }),
    }
  }

  /** 启动：安排下一次。未启用时什么都不做。 */
  start(): void {
    if (!this.options.config.enabled) {
      this.options.logger.info('自动签到：未启用')
      return
    }
    this.stopped = false
    this.schedule()
    /**
     * 日志必须说**实际会发生什么**，不能说配置值。
     *
     * 第一版写的是「每天 8:00 执行；下一次 <nextAtMs>」，而在「今天已过 8 点」
     * 这种情况下 `nextAtMs` 是**现在**（要立刻补签）——于是日志自相矛盾：
     * 说每天 8 点，却给出一个当天晚上 9 点的时间。运维看到这种日志会以为
     * 调度器算错了。
     */
    const now = this.now()
    const today = localDayKey(now, this.options.config.timeZone)
    if (this.doneDay === today) {
      this.options.logger.info(
        `自动签到：明天 ${String(this.options.config.hour)}:00 执行（今天已完成）`,
      )
    } else if (!hasReachedCheckinTime(now, this.options.config.hour)) {
      this.options.logger.info(
        `自动签到：今天 ${String(this.options.config.hour)}:00 执行`,
      )
    } else {
      this.options.logger.info(
        `自动签到：今天 ${String(this.options.config.hour)}:00 已过且尚未签到，立即补签一次`,
      )
    }
  }

  /** 停止（插件卸载或配置改变时）。 */
  stop(): void {
    this.stopped = true
    if (this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
  }

  /** 安排下一次触发。 */
  private schedule(): void {
    if (this.stopped) return
    if (this.timer !== undefined) clearTimeout(this.timer)
    const now = this.now()
    const today = localDayKey(now, this.options.config.timeZone)

    // 今天已完成 → 安排到明天。
    if (this.doneDay === today) {
      this.nextAtMs = nextCheckinAtMs(now, this.options.config.hour)
      // `nextCheckinAtMs` 在「今天 8 点已过」时给明天，正是我们要的。
      this.timer = setTimeout(() => { void this.tick() }, Math.max(0, this.nextAtMs - now))
      return
    }

    // 今天还没到点 → 安排到今天 8 点。
    if (!hasReachedCheckinTime(now, this.options.config.hour)) {
      this.nextAtMs = nextCheckinAtMs(now, this.options.config.hour)
      this.timer = setTimeout(() => { void this.tick() }, Math.max(0, this.nextAtMs - now))
      return
    }

    // 今天已过点且还没签 → **立刻跑**（补签）。这不是多此一举：网关可能
    // 在 8 点之后才启动，而用户打开开关的意思就是「今天也要签」。
    this.nextAtMs = now
    this.timer = setTimeout(() => { void this.tick() }, 0)
  }

  /** 一次触发。 */
  private async tick(): Promise<void> {
    if (this.stopped || this.running) return
    this.running = true
    try {
      const now = this.now()
      const today = localDayKey(now, this.options.config.timeZone)
      if (this.doneDay === today) { this.schedule(); return }

      this.options.logger.info('自动签到：开始执行')
      const summary = await checkinAll({
        runtime: this.options.runtime,
        account: this.options.account,
        nowMs: now,
      })
      this.lastRun = summary
      this.lastError = undefined

      if (summary.failed > 0) {
        // 有失败就重试，但**有界**：上游挂了不该被每分钟敲一次。
        this.failures++
        this.lastError = summary.outcomes
          .filter(entry => entry.status === 'failed')
          .map(entry => `${entry.accountName}: ${entry.error ?? '未知'}`)
          .slice(0, 3)
          .join('；')
        this.options.logger.warn(
          `自动签到：${String(summary.claimed)} 领取、${String(summary.already)} 已签、`
          + `${String(summary.failed)} 失败（第 ${String(this.failures)} 次）`,
        )
        if (this.failures >= CHECKIN_MAX_RETRIES) {
          // 放弃今天，明天再来。标记成 done 以免在当天剩下的时间里反复重试。
          this.doneDay = today
          this.options.logger.warn('自动签到：今天已达重试上限，明天再试')
        }
        this.nextAtMs = this.now() + CHECKIN_RETRY_MS
        if (this.timer !== undefined) clearTimeout(this.timer)
        this.timer = setTimeout(() => { void this.tick() }, CHECKIN_RETRY_MS)
        return
      }

      // 全部成功（含「已签到」与「企业跳过」）→ 今天完成。
      this.doneDay = today
      this.failures = 0
      this.options.logger.info(
        `自动签到完成：${String(summary.claimed)} 领取、${String(summary.already)} 已签、`
        + `${String(summary.skipped)} 跳过`,
      )
      this.schedule()
    } catch (error) {
      this.failures++
      this.lastError = String(error)
      this.options.logger.error('自动签到执行失败', error)
      if (this.failures >= CHECKIN_MAX_RETRIES) {
        this.doneDay = localDayKey(this.now(), this.options.config.timeZone)
      } else {
        this.nextAtMs = this.now() + CHECKIN_RETRY_MS
        if (this.timer !== undefined) clearTimeout(this.timer)
        this.timer = setTimeout(() => { void this.tick() }, CHECKIN_RETRY_MS)
      }
    } finally {
      this.running = false
    }
  }

  /** 手动触发一次（供「立即签到」用在测试场景），不改 doneDay 语义之外的任何东西。 */
  async runNow(): Promise<CheckinSummary> {
    const summary = await checkinAll({
      runtime: this.options.runtime,
      account: this.options.account,
      nowMs: this.now(),
    })
    this.lastRun = summary
    return summary
  }
}
