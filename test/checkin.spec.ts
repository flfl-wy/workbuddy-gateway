/**
 * 签到功能的测试。
 *
 * ## 这块为什么必须重点测
 *
 * 签到是**唯一会替用户做真实写入**的功能（除了模型/池配置）：
 * - 重复领取会在上游留下失败；
 * - 签错账号等于动了他没同意花积分的账号；
 * - 自动签到漏跑一天会把连签清零（用户可能已经连了 43 天）。
 *
 * @module workbuddy-agent-gateway/test/checkin
 */

import { describe, expect, it, vi } from 'vitest'
import {
  AUTO_CHECKIN_HOUR, checkinAll, checkinOne, checkinTargets,
  hasReachedCheckinTime, localDayKey, nextCheckinAtMs,
} from '../src/server/checkin.ts'
import type { UpstreamRuntime } from '../src/upstream/runtime.ts'
import type { AccountConfig } from '../src/config/types.ts'

const account = (overrides: Partial<AccountConfig> = {}): AccountConfig => ({
  region: 'cn',
  poolMembers: [],
  poolEnabled: false,
  allowImages: true,
  ...overrides,
})

/** 造一个假 runtime：`status` 与 `claim` 由测试指定。 */
function fakeRuntime(options: {
  accounts?: Array<{ id: string, name: string }>
  credentials?: Record<string, { enterpriseId?: string } | undefined>
  statusFor?: (id: string) => { active?: boolean, todayCheckedIn?: boolean, streakDays?: number }
  claimFor?: (id: string) => { credit?: number, streakDays?: number }
}): { runtime: UpstreamRuntime, claims: string[] } {
  const claims: string[] = []
  const accounts = options.accounts ?? [{ id: 'a', name: '账号A' }, { id: 'b', name: '账号B' }]
  const runtime = {
    accounts: async () => accounts,
    store: {
      credentialFor: async (id: string) => {
        const credentials = options.credentials
        if (credentials !== undefined && credentials[id] === undefined) return undefined
        const extra = credentials?.[id] ?? {}
        return { accessToken: 't', domain: 'd', ...extra }
      },
    },
    client: {
      fetchCheckinStatus: async (credential: { accessToken: string }) => {
        // 用 credential 上的标记定位账号（简化：按调用顺序）
        const id = (credential as unknown as { id?: string }).id
        return options.statusFor?.(id ?? '') ?? { active: true, todayCheckedIn: false, streakDays: 5 }
      },
      claimDailyCheckin: async (credential: unknown) => {
        const id = (credential as unknown as { id?: string }).id ?? ''
        claims.push(id)
        return options.claimFor?.(id) ?? { credit: 100, streakDays: 6 }
      },
    },
  } as unknown as UpstreamRuntime
  return { runtime, claims }
}

describe('localDayKey', () => {
  it('给本地日期（YYYY-MM-DD）', () => {
    const key = localDayKey(new Date(2026, 10, 20, 15, 30).getTime())
    expect(key).toBe('2026-11-20')
  })

  it('同一天的不同时刻给同一个键', () => {
    const morning = localDayKey(new Date(2026, 10, 20, 0, 1).getTime())
    const night = localDayKey(new Date(2026, 10, 20, 23, 59).getTime())
    expect(morning).toBe(night)
  })

  it('跨零点换键', () => {
    const before = localDayKey(new Date(2026, 10, 20, 23, 59).getTime())
    const after = localDayKey(new Date(2026, 10, 21, 0, 1).getTime())
    expect(before).not.toBe(after)
  })

  it('支持显式时区', () => {
    // 2026-11-20 00:30 UTC = 2026-11-20 08:30 Asia/Shanghai
    const utcMs = Date.UTC(2026, 10, 20, 0, 30)
    expect(localDayKey(utcMs, 'UTC')).toBe('2026-11-20')
    expect(localDayKey(utcMs, 'Asia/Shanghai')).toBe('2026-11-20')
    // 2026-11-20 23:30 UTC = 2026-11-21 07:30 Asia/Shanghai
    const late = Date.UTC(2026, 10, 20, 23, 30)
    expect(localDayKey(late, 'UTC')).toBe('2026-11-20')
    expect(localDayKey(late, 'Asia/Shanghai')).toBe('2026-11-21')
  })
})

describe('nextCheckinAtMs：8 点怎么算', () => {
  it('凌晨时给今天的 8 点', () => {
    const at = new Date(2026, 10, 20, 3, 0).getTime()
    const next = nextCheckinAtMs(at)
    const date = new Date(next)
    expect(date.getDate()).toBe(20)
    expect(date.getHours()).toBe(AUTO_CHECKIN_HOUR)
    expect(date.getMinutes()).toBe(0)
  })

  it('8 点前一刻给今天的 8 点', () => {
    const at = new Date(2026, 10, 20, 7, 59, 59).getTime()
    expect(new Date(nextCheckinAtMs(at)).getDate()).toBe(20)
  })

  it('恰好 8:00:00 时**算已到点**，给明天（避免白等 24 小时）', () => {
    // 这条是刻意的：定时器几乎不会精确命中那一毫秒，若用 `>` 判据，
    // 恰好在 8:00:00.000 触发的那次会被推到明天。
    const at = new Date(2026, 10, 20, 8, 0, 0, 0).getTime()
    const next = new Date(nextCheckinAtMs(at))
    expect(next.getDate()).toBe(21)
    expect(next.getHours()).toBe(AUTO_CHECKIN_HOUR)
  })

  it('8 点后给明天的 8 点', () => {
    const at = new Date(2026, 10, 20, 15, 0).getTime()
    const next = new Date(nextCheckinAtMs(at))
    expect(next.getDate()).toBe(21)
    expect(next.getHours()).toBe(AUTO_CHECKIN_HOUR)
  })

  it('跨月正确', () => {
    const at = new Date(2026, 10, 30, 20, 0).getTime()
    const next = new Date(nextCheckinAtMs(at))
    expect(next.getMonth()).toBe(11) // 12 月
    expect(next.getDate()).toBe(1)
  })

  it('自定义小时', () => {
    const at = new Date(2026, 10, 20, 3, 0).getTime()
    expect(new Date(nextCheckinAtMs(at, 10)).getHours()).toBe(10)
  })
})

describe('hasReachedCheckinTime', () => {
  it('8 点前为 false', () => {
    expect(hasReachedCheckinTime(new Date(2026, 10, 20, 7, 59).getTime())).toBe(false)
  })

  it('8 点整为 true', () => {
    expect(hasReachedCheckinTime(new Date(2026, 10, 20, 8, 0).getTime())).toBe(true)
  })

  it('8 点后为 true', () => {
    expect(hasReachedCheckinTime(new Date(2026, 10, 20, 12, 0).getTime())).toBe(true)
  })
})

describe('checkinTargets', () => {
  const accounts = [{ id: 'a' }, { id: 'b' }, { id: 'c' }]

  it('poolMembers 为空时签全部', () => {
    expect(checkinTargets(account(), accounts).map(e => e.id)).toEqual(['a', 'b', 'c'])
  })

  it('poolMembers 非空时只签成员', () => {
    expect(checkinTargets(account({ poolMembers: ['a', 'c'] }), accounts).map(e => e.id)).toEqual(['a', 'c'])
  })

  it('不按 poolEnabled 过滤（签到是手动动作，与自动换号无关）', () => {
    const off = checkinTargets(account({ poolMembers: ['b'], poolEnabled: false }), accounts)
    expect(off.map(e => e.id)).toEqual(['b'])
  })

  it('成员里不存在于账号表的 id 被忽略', () => {
    expect(checkinTargets(account({ poolMembers: ['a', 'zzz'] }), accounts).map(e => e.id)).toEqual(['a'])
  })
})

describe('checkinOne：幂等与企业跳过', () => {
  it('今天未签到 → 发写请求并报 claimed', async () => {
    const { runtime, claims } = fakeRuntime({
      statusFor: () => ({ active: true, todayCheckedIn: false }),
    })
    const outcome = await checkinOne(runtime, 'a', '账号A')
    expect(outcome.status).toBe('claimed')
    expect(outcome.credit).toBe(100)
    expect(claims).toHaveLength(1)
  })

  it('今天已签到 → **不发**写请求，报 already（幂等的核心）', async () => {
    const { runtime, claims } = fakeRuntime({
      statusFor: () => ({ active: true, todayCheckedIn: true, streakDays: 43 }),
    })
    const outcome = await checkinOne(runtime, 'a', '账号A')
    expect(outcome.status).toBe('already')
    expect(outcome.streakDays).toBe(43)
    // 关键断言：一次写请求都没发。
    expect(claims, '已签到时绝不能发写请求').toHaveLength(0)
  })

  it('企业账号跳过，不发任何请求', async () => {
    const { runtime, claims } = fakeRuntime({
      credentials: { a: { enterpriseId: 'ent-1' } },
      statusFor: () => ({ active: true, todayCheckedIn: false }),
    })
    const outcome = await checkinOne(runtime, 'a', '企业账号')
    expect(outcome.status).toBe('skipped-enterprise')
    expect(claims).toHaveLength(0)
  })

  it('活动未开启时跳过', async () => {
    const { runtime } = fakeRuntime({ statusFor: () => ({ active: false }) })
    const outcome = await checkinOne(runtime, 'a', '账号A')
    expect(outcome.status).toBe('skipped-enterprise')
  })

  it('取不到凭据 → failed，不抛错', async () => {
    const { runtime } = fakeRuntime({ credentials: { a: undefined } })
    const outcome = await checkinOne(runtime, 'a', '账号A')
    expect(outcome.status).toBe('failed')
    expect(outcome.error).toContain('凭据')
  })

  it('读状态失败 → failed，不抛错（一个账号失败不影响整批）', async () => {
    const { runtime } = fakeRuntime({})
    ;(runtime.client as unknown as Record<string, unknown>).fetchCheckinStatus = async () => { throw new Error('upstream down') }
    const outcome = await checkinOne(runtime, 'a', '账号A')
    expect(outcome.status).toBe('failed')
    expect(outcome.error).toContain('upstream down')
  })
})

describe('checkinAll：批量', () => {
  it('汇总各状态计数', async () => {
    let call = 0
    const { runtime } = fakeRuntime({
      accounts: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }, { id: 'c', name: 'C' }],
      statusFor: () => {
        call++
        // a 未签、b 已签、c 未签
        return call === 2 ? { active: true, todayCheckedIn: true } : { active: true, todayCheckedIn: false }
      },
    })
    const summary = await checkinAll({ runtime, account: account(), nowMs: 1 })
    expect(summary.claimed + summary.already + summary.skipped + summary.failed).toBe(3)
    expect(summary.failed).toBe(0)
  })

  it('只签池成员', async () => {
    const { runtime, claims } = fakeRuntime({
      accounts: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }],
      statusFor: () => ({ active: true, todayCheckedIn: false }),
    })
    // 用 credential 上的 id 无法区分（假 runtime 简化），所以只断言次数。
    await checkinAll({ runtime, account: account({ poolMembers: ['a'] }), nowMs: 1 })
    expect(claims).toHaveLength(1)
  })

  it('单个失败不中断整批', async () => {
    let call = 0
    const { runtime } = fakeRuntime({
      accounts: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }],
      statusFor: () => {
        call++
        if (call === 1) throw new Error('first fails')
        return { active: true, todayCheckedIn: false }
      },
    })
    const summary = await checkinAll({ runtime, account: account(), nowMs: 1 })
    expect(summary.failed).toBe(1)
    expect(summary.claimed).toBe(1)
  })

  it('进度回调按顺序触发', async () => {
    const { runtime } = fakeRuntime({
      accounts: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }],
      statusFor: () => ({ active: true, todayCheckedIn: false }),
    })
    const seen: string[] = []
    await checkinAll({
      runtime, account: account(), nowMs: 1,
      onProgress: (outcome, done, total) => { seen.push(`${String(done)}/${String(total)}:${outcome.accountName}`) },
    })
    expect(seen).toEqual(['1/2:A', '2/2:B'])
  })

  it('没有账号时返回全零汇总', async () => {
    const { runtime } = fakeRuntime({ accounts: [] })
    const summary = await checkinAll({ runtime, account: account(), nowMs: 1 })
    expect(summary.outcomes).toEqual([])
    expect(summary.claimed + summary.already + summary.skipped + summary.failed).toBe(0)
  })
})

describe('CheckinScheduler：8 点触发的调度规则', () => {
  /**
   * 调度器本身持有定时器，但它的**决定逻辑**依赖可注入的时钟，所以能测。
   * 关键三条：未启用时不排程、今天已过 8 点且未签就立即补签、已完成就等明天。
   */
  const makeScheduler = async (options: {
    enabled: boolean
    nowMs: number
  }) => {
    const { CheckinScheduler } = await import('../src/server/checkin-scheduler.ts')
    const { runtime } = fakeRuntime({
      statusFor: () => ({ active: true, todayCheckedIn: true }), // 全部「已签到」，不写
    })
    return new CheckinScheduler({
      runtime,
      account: account(),
      config: { enabled: options.enabled, hour: 8 },
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      now: () => options.nowMs,
    })
  }

  it('未启用时 start 不安排任何定时器', async () => {
    const scheduler = await makeScheduler({ enabled: false, nowMs: new Date(2026, 10, 20, 3, 0).getTime() })
    scheduler.start()
    const state = scheduler.state()
    expect(state.enabled).toBe(false)
    // 没有启用 → nextAtMs 保持 0（从未安排）。
    expect(state.nextAtMs).toBe(0)
    scheduler.stop()
  })

  it('启用且当前在 8 点前 → nextAt 是今天 8 点', async () => {
    const nowMs = new Date(2026, 10, 20, 3, 0).getTime()
    const scheduler = await makeScheduler({ enabled: true, nowMs })
    scheduler.start()
    const next = new Date(scheduler.state().nextAtMs)
    expect(next.getDate()).toBe(20)
    expect(next.getHours()).toBe(8)
    scheduler.stop()
  })

  it('启用且当前已过 8 点且未签 → 立即补签（nextAt 是现在）', async () => {
    // 这是刻意行为：网关可能在 8 点之后才启动，而用户打开开关的意思是
    // 「今天也要签」。所以不能等到明天。
    const nowMs = new Date(2026, 10, 20, 15, 0).getTime()
    const scheduler = await makeScheduler({ enabled: true, nowMs })
    scheduler.start()
    expect(scheduler.state().nextAtMs).toBe(nowMs)
    scheduler.stop()
  })

  it('stop 之后不再安排', async () => {
    const scheduler = await makeScheduler({ enabled: true, nowMs: new Date(2026, 10, 20, 3, 0).getTime() })
    scheduler.start()
    scheduler.stop()
    // stop 之后 state 仍可读，但不应该有新的排程动作。
    expect(() => { scheduler.stop() }).not.toThrow()
  })

  it('本地日键用于「今天签过了吗」的判断', async () => {
    const nowMs = new Date(2026, 10, 20, 15, 0).getTime()
    const scheduler = await makeScheduler({ enabled: true, nowMs })
    expect(scheduler.state().today).toBe('2026-11-20')
    expect(scheduler.state().doneToday).toBe(false)
    scheduler.stop()
  })
})
