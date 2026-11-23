/**
 * 积分消耗账本。
 *
 * ## 这个数字的性质
 *
 * 它来自上游响应里的 `usage.credit`（真实扣费读数），网关只负责**累加**。
 * 所以测试要钉住两件事：
 * 1. 只累加**非零**的读数（0 表示没扣费，不是「扣了 0」）
 * 2. 按**本地日**分桶（用户 UTC+8，用 UTC 会把凌晨算成昨天）
 *
 * @module workbuddy-agent-gateway/test/spend
 */

import { describe, expect, it } from 'vitest'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SPEND_KEEP_DAYS, SpendLedgerStore, localDayKey } from '../src/server/spend.ts'

const dir = async (): Promise<string> => await mkdtemp(join(tmpdir(), 'gw-spend-'))

describe('localDayKey：按本地日分桶', () => {
  it('同一天不同时刻给同一个键', () => {
    const morning = localDayKey(new Date(2026, 10, 21, 0, 1).getTime())
    const night = localDayKey(new Date(2026, 10, 21, 23, 59).getTime())
    expect(morning).toBe(night)
  })

  it('跨零点换键（用 UTC 会让凌晨算成昨天）', () => {
    const before = localDayKey(new Date(2026, 10, 21, 23, 59).getTime())
    const after = localDayKey(new Date(2026, 10, 22, 0, 1).getTime())
    expect(before).not.toBe(after)
  })
})

describe('记录与累加', () => {
  it('正数累加，0 / 负数 / 非数字忽略', async () => {
    const base = await dir()
    try {
      const store = new SpendLedgerStore(join(base, 's.json'))
      const now = new Date(2026, 10, 21, 12, 0).getTime()
      store.record({ credit: 10 }, now)
      store.record({ credit: 5.5 }, now)
      store.record({ credit: 0 }, now)          // 0 = 没扣费，不记
      store.record({ credit: -3 }, now)         // 负数无意义
      store.record({ credit: undefined }, now)
      store.record({ credit: '12' }, now)       // 字符串不认
      expect(store.today(now).credit).toBe(15.5)
      await store.flush()
    } finally {
      await rm(base, { recursive: true, force: true })
    }
  })

  it('不同日期分开记', async () => {
    const base = await dir()
    try {
      const store = new SpendLedgerStore(join(base, 's.json'))
      const day1 = new Date(2026, 10, 21, 12, 0).getTime()
      const day2 = new Date(2026, 10, 22, 12, 0).getTime()
      store.record({ credit: 10 }, day1)
      store.record({ credit: 7 }, day2)
      expect(store.today(day1).credit).toBe(10)
      expect(store.today(day2).credit).toBe(7)
      await store.flush()
    } finally {
      await rm(base, { recursive: true, force: true })
    }
  })

  it('落盘后重新加载仍在（网关重启不会清零当天）', async () => {
    const base = await dir()
    try {
      const path = join(base, 's.json')
      const now = new Date(2026, 10, 21, 12, 0).getTime()
      const first = new SpendLedgerStore(path)
      first.record({ credit: 42.5 }, now)
      await first.flush()

      const second = new SpendLedgerStore(path)
      await second.load()
      expect(second.today(now).credit, '重启后当天的消耗必须还在').toBe(42.5)
    } finally {
      await rm(base, { recursive: true, force: true })
    }
  })

  it('文件损坏时退回空账本（不影响服务）', async () => {
    const base = await dir()
    try {
      const path = join(base, 's.json')
      await writeFile(path, '{ this is not json')
      const store = new SpendLedgerStore(path)
      await expect(store.load()).resolves.toBeUndefined()
      expect(store.today().credit).toBe(0)
    } finally {
      await rm(base, { recursive: true, force: true })
    }
  })

  it('recentDays 按时间顺序给最近 N 天', async () => {
    const base = await dir()
    try {
      const store = new SpendLedgerStore(join(base, 's.json'))
      const now = new Date(2026, 10, 21, 12, 0).getTime()
      store.record({ credit: 9 }, now)
      const days = store.recentDays(3, now)
      expect(days).toHaveLength(3)
      expect(days[2].credit, '最后一个是今天').toBe(9)
      // 顺序是「旧 → 新」。
      expect(days[0].day < days[1].day).toBe(true)
      await store.flush()
    } finally {
      await rm(base, { recursive: true, force: true })
    }
  })

  it('保留上限：超过 SPEND_KEEP_DAYS 天会丢掉最旧的', async () => {
    const base = await dir()
    try {
      const store = new SpendLedgerStore(join(base, 's.json'))
      const start = new Date(2026, 0, 1, 12, 0).getTime()
      for (let i = 0; i < SPEND_KEEP_DAYS + 10; i++) {
        store.record({ credit: 1 }, start + i * 86_400_000)
      }
      await store.flush()
      const text = await readFile(join(base, 's.json'), 'utf8')
      const days = Object.keys((JSON.parse(text) as { days: Record<string, number> }).days)
      expect(days.length).toBeLessThanOrEqual(SPEND_KEEP_DAYS)
    } finally {
      await rm(base, { recursive: true, force: true })
    }
  })

  it('写盘失败不影响记账（内存里仍有）', async () => {
    const base = await dir()
    try {
      const blocker = join(base, 'blocker')
      await writeFile(blocker, 'x')
      const store = new SpendLedgerStore(join(blocker, 'sub', 's.json'))
      const now = new Date(2026, 10, 21, 12, 0).getTime()
      expect(() => { store.record({ credit: 5 }, now) }).not.toThrow()
      await store.flush()
      expect(store.today(now).credit, '内存里照样记得住').toBe(5)
      expect(store.failures()).toBeGreaterThan(0)
    } finally {
      await rm(base, { recursive: true, force: true })
    }
  })
})

describe('token 统计与缓存命中率', () => {
  it('累加输入/输出/思考/缓存命中，并计入请求数', async () => {
    const base = await dir()
    try {
      const store = new SpendLedgerStore(join(base, 's.json'))
      const now = new Date(2026, 10, 21, 12, 0).getTime()
      store.record({ credit: 0.1, inputTokens: 100, outputTokens: 50, thinkingTokens: 20, cacheHitTokens: 60 }, now)
      store.record({ credit: 0.2, inputTokens: 200, outputTokens: 80, thinkingTokens: 30, cacheHitTokens: 40 }, now)
      const day = store.today(now)
      expect(day.credit).toBeCloseTo(0.3)
      expect(day.inputTokens).toBe(300)
      expect(day.outputTokens).toBe(130)
      expect(day.thinkingTokens).toBe(50)
      expect(day.cacheHitTokens).toBe(100)
      expect(day.requests, '两次记账 = 两次请求').toBe(2)
      await store.flush()
    } finally {
      await rm(base, { recursive: true, force: true })
    }
  })

  it('credit 为 0 但有 token 时仍然记账（免费模型也要统计）', async () => {
    const base = await dir()
    try {
      const store = new SpendLedgerStore(join(base, 's.json'))
      const now = new Date(2026, 10, 21, 12, 0).getTime()
      // 实测上游常返回 credit: 0 —— 旧实现只在 credit > 0 时记，token 全丢。
      store.record({ credit: 0, inputTokens: 14, outputTokens: 2 }, now)
      const day = store.today(now)
      expect(day.inputTokens).toBe(14)
      expect(day.outputTokens).toBe(2)
      expect(day.requests).toBe(1)
      await store.flush()
    } finally {
      await rm(base, { recursive: true, force: true })
    }
  })

  it('全零（上游没给 usage）不记账', async () => {
    const base = await dir()
    try {
      const store = new SpendLedgerStore(join(base, 's.json'))
      const now = new Date(2026, 10, 21, 12, 0).getTime()
      store.record({}, now)
      store.record({ credit: 0, inputTokens: 0 }, now)
      expect(store.today(now).requests, '没数据不等于一次请求').toBe(0)
      await store.flush()
    } finally {
      await rm(base, { recursive: true, force: true })
    }
  })

  it('缓存命中率：有输入才算，无输入返回 undefined', () => {
    expect(SpendLedgerStore.cacheHitRate({ inputTokens: 100, cacheHitTokens: 60 })).toBeCloseTo(0.6)
    expect(SpendLedgerStore.cacheHitRate({ inputTokens: 0, cacheHitTokens: 0 }), '无输入不该是 0%').toBeUndefined()
    // 命中数异常大于输入时封顶 1，不给出 >100% 的荒谬值。
    expect(SpendLedgerStore.cacheHitRate({ inputTokens: 10, cacheHitTokens: 99 })).toBe(1)
  })

  it('旧格式（纯数字）能读回，升级不丢历史', async () => {
    const base = await dir()
    try {
      const path = join(base, 's.json')
      // v1 早期的格式：days 的值是 number
      await writeFile(path, JSON.stringify({ version: 1, days: { '2026-11-21': 12.34 } }))
      const store = new SpendLedgerStore(path)
      await store.load()
      expect(store.on('2026-11-21').credit, '旧格式的积分必须还在').toBeCloseTo(12.34)
      expect(store.on('2026-11-21').inputTokens, '旧格式没有 token 数据，补 0').toBe(0)
    } finally {
      await rm(base, { recursive: true, force: true })
    }
  })

  it('新格式落盘后能读回 token 数据', async () => {
    const base = await dir()
    try {
      const path = join(base, 's.json')
      const now = new Date(2026, 10, 21, 12, 0).getTime()
      const first = new SpendLedgerStore(path)
      first.record({ inputTokens: 500, outputTokens: 200, thinkingTokens: 80, cacheHitTokens: 300 }, now)
      await first.flush()

      const second = new SpendLedgerStore(path)
      await second.load()
      const day = second.today(now)
      expect(day.inputTokens).toBe(500)
      expect(day.thinkingTokens).toBe(80)
      expect(day.cacheHitTokens).toBe(300)
      expect(day.requests).toBe(1)
    } finally {
      await rm(base, { recursive: true, force: true })
    }
  })
})

describe('record 的 requests 次数（批量操作要能记 N 次）', () => {
  /**
   * 用户报：「探测了 18 个账号，消耗 0.9 积分，但请求只有一次」。
   *
   * 根因：探测循环发 N 次真实请求，最后**合并成一次** `record()` 调用；
   * 而 `record()` 无条件 `requests + 1`。于是 N 次只记 1 次——
   * 积分与 token 是对的，请求次数严重偏小。
   */
  it('不传 requests 时按 1 次算（默认行为不变）', async () => {
    const base = await dir()
    try {
      const store = new SpendLedgerStore(join(base, 's.json'))
      const now = new Date(2026, 10, 23, 12, 0).getTime()
      store.record({ credit: 0.05, inputTokens: 25023 }, now)
      expect(store.today(now).requests).toBe(1)
      await store.flush()
    } finally {
      await rm(base, { recursive: true, force: true })
    }
  })

  it('传 requests=N 时累计 N 次', async () => {
    const base = await dir()
    try {
      const store = new SpendLedgerStore(join(base, 's.json'))
      const now = new Date(2026, 10, 23, 12, 0).getTime()
      store.record({ credit: 0.9, inputTokens: 450414, requests: 18 }, now)
      expect(store.today(now).requests, '18 次探测记 18 次').toBe(18)
      await store.flush()
    } finally {
      await rm(base, { recursive: true, force: true })
    }
  })

  it('requests 为 0 / 负数 / 非数字时退回 1（不出现「有消耗但无请求」）', async () => {
    const base = await dir()
    try {
      const store = new SpendLedgerStore(join(base, 's.json'))
      const now = new Date(2026, 10, 23, 12, 0).getTime()
      store.record({ credit: 0.1, requests: 0 }, now)
      store.record({ credit: 0.1, requests: -5 }, now)
      store.record({ credit: 0.1, requests: 'x' }, now)
      expect(store.today(now).requests, '三次都按 1 次算').toBe(3)
      await store.flush()
    } finally {
      await rm(base, { recursive: true, force: true })
    }
  })

  it('小数次数向下取整', async () => {
    const base = await dir()
    try {
      const store = new SpendLedgerStore(join(base, 's.json'))
      const now = new Date(2026, 10, 23, 12, 0).getTime()
      store.record({ credit: 0.1, requests: 4.9 }, now)
      expect(store.today(now).requests).toBe(4)
      await store.flush()
    } finally {
      await rm(base, { recursive: true, force: true })
    }
  })
})
