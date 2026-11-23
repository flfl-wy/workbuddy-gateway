/**
 * 每日签到：手动一键 + 每天 8 点自动。
 *
 * ## 两条不可妥协的规则
 *
 * 1. **签到是真实写入**，会在用户账号上领取奖励。所以自动签到是**默认关闭**
 *    的开关，且「一键签到」只在用户点击时执行。
 * 2. **幂等**：签到前先读状态，已签到的直接报「已签到」而**不发写入请求**。
 *    这保证了重启、重试、重复定时器都不可能重复领取。上游对重复领取会报错，
 *    但依赖上游报错是错的——那会在日志里留下一次真实失败。
 *
 * ## 企业 / 教育版账号不适用
 *
 * 上游对带 `enterpriseId` 的席位（企业版或教育版）的个人权益**写**接口一律
 * 拒绝，而它的**读**接口照样把活动列出来、标着「未领」。所以「读到了」绝不能
 * 当成「可以领」。这类账号直接跳过，不发任何写请求。
 *
 * ## 为什么调度是纯函数
 *
 * 每一个决定（「到点了吗」「该签哪些账号」「报告什么」）都写在导出的纯函数里，
 * 模块自身不持有定时器、不读时钟。定时器与磁盘在 `src/server/checkin-scheduler.ts`。
 * 这样规则可以脱离 Host、网络与假时间被测试。
 *
 * @module workbuddy-agent-gateway/server/checkin
 */

import type { AccountConfig } from '../config/types.ts'
import type { UpstreamRuntime } from '../upstream/runtime.ts'

/** 自动签到的目标时间（本地时区的小时数）。 */
export const AUTO_CHECKIN_HOUR = 8

/** 一个账号的签到结果。 */
export interface CheckinOutcome {
  accountId: string
  accountName: string
  status: 'claimed' | 'already' | 'skipped-enterprise' | 'failed'
  /** 领取到的积分（仅 `claimed`）。 */
  credit?: number
  /** 连签天数（上游读数）。 */
  streakDays?: number
  /** 失败原因。 */
  error?: string
}

/** 一次批量签到的汇总。 */
export interface CheckinSummary {
  atMs: number
  outcomes: CheckinOutcome[]
  claimed: number
  already: number
  skipped: number
  failed: number
}

/**
 * 本地时间的「今天」标识（YYYY-MM-DD）。
 *
 * 用本地日期而不是 UTC：用户在 UTC+8，签到按本地上午刷新，用 UTC 会让
 * 「今天签过了吗」在早上 8 点前后给出错误答案。
 */
export function localDayKey(nowMs: number, timeZone?: string): string {
  const date = new Date(nowMs)
  if (timeZone === undefined) {
    const pad = (value: number): string => String(value).padStart(2, '0')
    return `${String(date.getFullYear())}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
  }
  // 显式时区：用 Intl 的 en-CA 格式（本身就是 YYYY-MM-DD）。
  try {
    const formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    })
    return formatter.format(date)
  } catch {
    return localDayKey(nowMs)
  }
}

/**
 * 下一次该自动签到的时间戳。
 *
 * 规则：**今天 8 点若还没到 → 今天 8 点；否则 → 明天 8 点**。
 *
 * 一个容易写错的地方：`nowMs` 恰好等于 8:00:00 时该不该算「到了」？
 * 这里算**到了**（用 `>=`），因为定时器几乎不会精确命中那一毫秒，而错过它
 * 意味着要等一整天。反过来若用 `>`，那么恰好在 8:00:00.000 触发的那次会被
 * 推到明天，白等 24 小时。
 */
export function nextCheckinAtMs(nowMs: number, hour = AUTO_CHECKIN_HOUR): number {
  const now = new Date(nowMs)
  const target = new Date(nowMs)
  target.setHours(hour, 0, 0, 0)
  if (target.getTime() <= now.getTime()) {
    // 今天 8 点已过 → 明天 8 点。
    const tomorrow = new Date(target)
    tomorrow.setDate(tomorrow.getDate() + 1)
    return tomorrow.getTime()
  }
  return target.getTime()
}

/** 今天是否已经过了签到时间点。 */
export function hasReachedCheckinTime(nowMs: number, hour = AUTO_CHECKIN_HOUR): boolean {
  const now = new Date(nowMs)
  const target = new Date(nowMs)
  target.setHours(hour, 0, 0, 0)
  return now.getTime() >= target.getTime()
}

/**
 * 该签哪些账号。
 *
 * 两个来源，按优先级：
 * 1. `poolMembers` 非空 → 只签这些（这是「同意花这些账号的积分」的表达）；
 * 2. `poolMembers` 为空 → 签**全部**账号（与池的语义一致：空 = 不限制）。
 *
 * 刻意不按 `poolEnabled` 过滤：签到是**手动动作**，关掉自动换号不该让签到
 * 按钮失效（上游同样把这两件事分开，见其 README 的「这个开关到底控制什么」）。
 */
export function checkinTargets<T extends { id: string }>(account: AccountConfig, accounts: readonly T[]): T[] {
  if (account.poolMembers.length === 0) return [...accounts]
  const members = new Set(account.poolMembers)
  return accounts.filter(entry => members.has(entry.id))
}

/**
 * 一键签到。
 *
 * ## 顺序与边界的四条
 *
 * 1. **逐个串行**，不并发。签到是写入，并发会让上游把它当成异常行为。
 * 2. **先读状态再决定**。已签到的不发写请求（幂等）。
 * 3. **企业账号跳过**，不发任何写请求。
 * 4. **单个失败不影响其他账号**——一个账号的 token 过期不该让整批停下。
 */
export async function checkinAll(options: {
  runtime: UpstreamRuntime
  account: AccountConfig
  /** 进度回调（每完成一个账号调一次），让页面能看到进度。 */
  onProgress?: (outcome: CheckinOutcome, done: number, total: number) => void
  nowMs?: number
}): Promise<CheckinSummary> {
  const { runtime, account } = options
  const nowMs = options.nowMs ?? Date.now()

  const accounts = await runtime.accounts()
  const targets = checkinTargets(account, accounts)
  const outcomes: CheckinOutcome[] = []

  for (let index = 0; index < targets.length; index++) {
    const entry = targets[index]
    const outcome = await checkinOne(runtime, entry.id, entry.name)
    outcomes.push(outcome)
    options.onProgress?.(outcome, index + 1, targets.length)
  }

  return {
    atMs: nowMs,
    outcomes,
    claimed: outcomes.filter(entry => entry.status === 'claimed').length,
    already: outcomes.filter(entry => entry.status === 'already').length,
    skipped: outcomes.filter(entry => entry.status === 'skipped-enterprise').length,
    failed: outcomes.filter(entry => entry.status === 'failed').length,
  }
}

/** 签一个账号。永不抛错——失败被收进结果里。 */
export async function checkinOne(
  runtime: UpstreamRuntime,
  accountId: string,
  accountName: string,
): Promise<CheckinOutcome> {
  let credential
  try {
    credential = await runtime.store.credentialFor(accountId)
  } catch (error) {
    return { accountId, accountName, status: 'failed', error: `取凭据失败：${String(error)}` }
  }
  if (credential === undefined) {
    return { accountId, accountName, status: 'failed', error: '本机凭据库里取不到该账号' }
  }

  // 企业 / 教育版席位：上游对个人权益写接口一律拒绝，读了也不代表能领。
  const enterpriseId = (credential as { enterpriseId?: unknown }).enterpriseId
  if (typeof enterpriseId === 'string' && enterpriseId !== '') {
    return { accountId, accountName, status: 'skipped-enterprise' }
  }

  try {
    const status = await runtime.client.fetchCheckinStatus(credential) as {
      active?: boolean
      todayCheckedIn?: boolean
      streakDays?: number
    }
    if (status.active === false) {
      return { accountId, accountName, status: 'skipped-enterprise', error: '上游没有可用的签到活动' }
    }
    // **幂等**：已签到就不发写请求。
    if (status.todayCheckedIn === true) {
      return {
        accountId,
        accountName,
        status: 'already',
        ...(typeof status.streakDays === 'number' ? { streakDays: status.streakDays } : {}),
      }
    }
    const claim = await runtime.client.claimDailyCheckin(credential) as {
      credit?: number
      streakDays?: number
    }
    return {
      accountId,
      accountName,
      status: 'claimed',
      ...(typeof claim.credit === 'number' ? { credit: claim.credit } : {}),
      ...(typeof claim.streakDays === 'number' ? { streakDays: claim.streakDays } : {}),
    }
  } catch (error) {
    return { accountId, accountName, status: 'failed', error: String(error).slice(0, 300) }
  }
}
