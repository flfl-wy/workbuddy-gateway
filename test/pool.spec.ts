/**
 * 账号池判定与排序的测试。
 *
 * ## 这些用例的数字来自哪里
 *
 * 不是凑的：它们复现上游注释里记录的**真实病例**。最典型的是 issue #70 那个
 * 「196.4 分当天作废」的账号——它只因为比另两个账号少约 1,200 分就永远排在
 * 最后，于是那 196 分必然烂掉。把「快过期先花」提到「积分多优先」之前，
 * 正是在修这个。
 *
 * 移植一致性：`src/upstream/pool.ts` 的函数体与上游 `lib/index.js` 里的版本
 * 逐行等价。这些用例是那份等价性的证据。
 *
 * @module workbuddy-agent-gateway/test/pool
 */

import { describe, expect, it } from 'vitest'
import {
  MODEL_BUSY_COOLDOWN_MS,
  POOL_UNKNOWN_COOLDOWN_MS,
  exclusionOf,
  pickAccount,
  rankPool,
  recoversAtOf,
  retryDue,
  type PoolMember,
  type Probe,
} from '../src/upstream/pool.ts'

const NOW = 1_800_000_000_000

function member(id: string, overrides: Partial<PoolMember> = {}): PoolMember {
  return { account: { id }, ...overrides }
}

describe('exclusionOf：哪些结果让账号出池', () => {
  it('无测量 = 候选（「还没测过」不等于「不能用」）', () => {
    expect(exclusionOf(undefined, NOW)).toBeUndefined()
  })

  it('ok = 候选', () => {
    expect(exclusionOf({ outcome: 'ok', atMs: NOW }, NOW)).toBeUndefined()
  })

  it('policy-rejected 仍是候选（拒的是这次请求，不是账号）', () => {
    expect(exclusionOf({ outcome: 'policy-rejected', atMs: NOW }, NOW)).toBeUndefined()
  })

  it('channel-rejected 仍是候选（网关扫的是提示内容，换号无用）', () => {
    expect(exclusionOf({ outcome: 'channel-rejected', atMs: NOW }, NOW)).toBeUndefined()
  })

  it('credential-rejected 无冷却（等待修不好，必须人工处理）', () => {
    expect(exclusionOf({ outcome: 'credential-rejected', atMs: NOW }, NOW)).toBe('credential-rejected')
    // 一年后仍然出池——这不是时间能解决的问题。
    expect(exclusionOf({ outcome: 'credential-rejected', atMs: NOW }, NOW + 365 * 86_400_000)).toBe('credential-rejected')
  })

  it('account-restricted 无冷却', () => {
    expect(exclusionOf({ outcome: 'account-restricted', atMs: NOW }, NOW + 365 * 86_400_000)).toBe('account-restricted')
  })

  it('out-of-credit 时间不能解除（要等正余额读数）', () => {
    expect(exclusionOf({ outcome: 'out-of-credit', atMs: NOW }, NOW + 365 * 86_400_000)).toBe('out-of-credit')
  })

  it('rate-limited 冷却期内出池，过后回池', () => {
    const probe = { outcome: 'rate-limited', atMs: NOW, retryAtMs: NOW + 60_000 }
    expect(exclusionOf(probe, NOW + 30_000)).toBe('rate-limited')
    expect(exclusionOf(probe, NOW + 60_001)).toBeUndefined()
  })

  it('rate-limited 没有 retryAtMs 时用 30 分钟兜底', () => {
    const probe = { outcome: 'rate-limited', atMs: NOW }
    expect(exclusionOf(probe, NOW + POOL_UNKNOWN_COOLDOWN_MS - 1)).toBe('rate-limited')
    expect(exclusionOf(probe, NOW + POOL_UNKNOWN_COOLDOWN_MS + 1)).toBeUndefined()
  })

  it('model-busy 用 2 分钟的短钟，不是 30 分钟（issue #56）', () => {
    const probe = { outcome: 'model-busy', atMs: NOW }
    // 2 分钟多一点就该回池；若用 30 分钟兜底，这里仍会出池——那正是 #56 的缺陷。
    expect(exclusionOf(probe, NOW + MODEL_BUSY_COOLDOWN_MS + 1)).toBeUndefined()
    expect(exclusionOf(probe, NOW + MODEL_BUSY_COOLDOWN_MS - 1)).toBe('model-busy')
  })

  it('未知 outcome 按不可用处理（不带着未知状态去计费）', () => {
    expect(exclusionOf({ outcome: 'something-new', atMs: NOW }, NOW)).toBe('unusable')
  })
})

describe('retryDue', () => {
  it('有 retryAtMs 时以它为准', () => {
    expect(retryDue({ outcome: 'failed', atMs: NOW, retryAtMs: NOW + 100 }, NOW + 99)).toBe(false)
    expect(retryDue({ outcome: 'failed', atMs: NOW, retryAtMs: NOW + 100 }, NOW + 100)).toBe(true)
  })

  it('没有 retryAtMs 时用兜底', () => {
    expect(retryDue({ outcome: 'failed', atMs: NOW }, NOW + POOL_UNKNOWN_COOLDOWN_MS)).toBe(true)
  })

  it('可传更短的兜底', () => {
    expect(retryDue({ outcome: 'model-busy', atMs: NOW }, NOW + 1000, 500)).toBe(true)
  })
})

describe('recoversAtOf', () => {
  it('时间型结果给出恢复时刻', () => {
    expect(recoversAtOf({ outcome: 'rate-limited', atMs: NOW, retryAtMs: NOW + 500 }, 'rate-limited')).toBe(NOW + 500)
  })

  it('永久类返回 Infinity', () => {
    expect(recoversAtOf({ outcome: 'credential-rejected', atMs: NOW }, 'credential-rejected')).toBe(Number.POSITIVE_INFINITY)
    expect(recoversAtOf({ outcome: 'out-of-credit', atMs: NOW }, 'out-of-credit')).toBe(Number.POSITIVE_INFINITY)
  })

  it('候选返回 Infinity', () => {
    expect(recoversAtOf(undefined, undefined)).toBe(Number.POSITIVE_INFINITY)
  })
})

describe('rankPool：排序键的顺序', () => {
  it('可用优先于不可用', () => {
    const rows = rankPool([
      member('a', { probe: { outcome: 'credential-rejected', atMs: NOW } }),
      member('b'),
    ], NOW)
    expect(rows[0].account.id).toBe('b')
    expect(rows[1].excludedBy).toBe('credential-rejected')
  })

  it('都不可用时，先恢复的排前面', () => {
    const rows = rankPool([
      member('slow', { probe: { outcome: 'rate-limited', atMs: NOW, retryAtMs: NOW + 600_000 } }),
      member('fast', { probe: { outcome: 'rate-limited', atMs: NOW, retryAtMs: NOW + 60_000 } }),
    ], NOW)
    expect(rows.map(row => row.account.id)).toEqual(['fast', 'slow'])
  })

  it('临期积分优先于积分总量（issue #70 的修法）', () => {
    // 真实病例：expiring 账号只有 196.4 分当天作废，但另一个账号有约 1,400 分。
    // 若按「积分总量优先」的严格字典序，196 分那个永远排最后、必然烂掉。
    const rows = rankPool([
      member('rich', { credits: { total: 1400 } }),
      member('expiring', { credits: { total: 196.4, expiringSoon: 196.4, nearestExpiryMs: NOW + 3600_000 } }),
    ], NOW)
    expect(rows[0].account.id).toBe('expiring')
  })

  it('都临期时，先到期的排前面', () => {
    const rows = rankPool([
      member('later', { credits: { total: 100, expiringSoon: 100, nearestExpiryMs: NOW + 7200_000 } }),
      member('sooner', { credits: { total: 100, expiringSoon: 100, nearestExpiryMs: NOW + 3600_000 } }),
    ], NOW)
    expect(rows[0].account.id).toBe('sooner')
  })

  it('都不临期时才比积分总量', () => {
    const rows = rankPool([
      member('low', { credits: { total: 10 } }),
      member('high', { credits: { total: 500 } }),
    ], NOW)
    expect(rows[0].account.id).toBe('high')
  })

  it('积分相同则凭据更晚过期的优先', () => {
    const rows = rankPool([
      member('older', { credits: { total: 100 }, tokenExpiresAtMs: NOW + 1000 }),
      member('newer', { credits: { total: 100 }, tokenExpiresAtMs: NOW + 9000 }),
    ], NOW)
    expect(rows[0].account.id).toBe('newer')
  })

  it('不再支持用户手写顺序（该机制已删除）', () => {
    /**
     * `orderAccountIds` 参数已移除：它从来没有被任何调用方传入，是死代码。
     *
     * 所以现在积分是主导——「rich」排在前面，即使有人在旧参数里
     * 指定过「first」。这条测试固定住「顺序只由排序因子决定」这个事实。
     */
    const rows = rankPool([
      member('rich', { credits: { total: 999 } }),
      member('first', { credits: { total: 1 } }),
    ], NOW)
    expect(rows[0].account.id, '积分高的在前，不再能被外部顺序覆盖').toBe('rich')
  })

  it('rankPool 只接受两个参数（签名层面就没有顺序入口）', () => {
    // 编译期已保证；这里再从运行时确认函数不读第三个参数。
    const fn = rankPool as unknown as (...args: unknown[]) => unknown
    expect(fn.length, '函数只声明 2 个形参').toBe(2)
  })

  it('账号 id 是全序的兜底，保证可复现', () => {
    const a = rankPool([member('b'), member('a')], NOW)
    const b = rankPool([member('a'), member('b')], NOW)
    expect(a.map(row => row.account.id)).toEqual(['a', 'b'])
    expect(b.map(row => row.account.id)).toEqual(['a', 'b'])
  })

  it('没有积分数据时不崩（按 0 排）', () => {
    const rows = rankPool([member('x'), member('y', { credits: { total: 5 } })], NOW)
    expect(rows[0].account.id).toBe('y')
  })

  it('score 反映积分总量，缺失为 0', () => {
    const rows = rankPool([member('x'), member('y', { credits: { total: 42 } })], NOW)
    expect(rows.find(row => row.account.id === 'x')?.score).toBe(0)
    expect(rows.find(row => row.account.id === 'y')?.score).toBe(42)
  })
})

describe('pickAccount', () => {
  it('挑第一个可用账号', () => {
    const picked = pickAccount([
      member('bad', { probe: { outcome: 'credential-rejected', atMs: NOW } }),
      member('good'),
    ], NOW)
    expect(picked?.account.id).toBe('good')
  })

  it('跳过已经试过的账号（换号的刹车）', () => {
    const picked = pickAccount([
      member('tried'),
      member('next'),
    ], NOW, { tried: ['tried'] })
    expect(picked?.account.id).toBe('next')
  })

  it('全部试过时返回 undefined（不能无限循环）', () => {
    expect(pickAccount([member('a'), member('b')], NOW, { tried: ['a', 'b'] })).toBeUndefined()
  })

  it('全池不可用时返回 undefined', () => {
    expect(pickAccount([
      member('a', { probe: { outcome: 'credential-rejected', atMs: NOW } }),
    ], NOW)).toBeUndefined()
  })

  it('空池返回 undefined', () => {
    expect(pickAccount([], NOW)).toBeUndefined()
  })
})

describe('限流账号到期后自动回到池里（无需重新探测）', () => {
  /**
   * 用户问：「确认一下限流的账号在到了限流截止日期之后，没有重新探测的情况下
   * 是否会重新加入账号池进行轮换」。
   *
   * 答案：**会**。`rankPool` 每轮都用当前 `nowMs` 重新调 `exclusionOf`，
   * 而 `exclusionOf` 对 `rate-limited` 返回 `retryDue(...) ? undefined : 'rate-limited'`
   * ——`undefined` 就是「不排除」。所以时间一到，下一轮排序自然把它收回可用集。
   *
   * 原有的 `retryDue` 单测只覆盖了时间比较本身，**没有覆盖整条链路**
   * （exclusionOf → rankPool → 实际可用账号集合）。这里补上，因为用户问的
   * 正是「会不会真的回到轮换里」这个结果，不是 `retryDue` 的返回值。
   */
  const NOW = 1_800_000_000_000
  const LIMIT_END = NOW + 30 * 60_000

  const member = (id: string, probe: Probe) => ({
    account: { id, name: id },
    probe,
    credits: { expiringSoon: 0, nearestExpiryMs: Number.POSITIVE_INFINITY },
  })

  const pool = (): ReturnType<typeof member>[] => [
    member('A', { outcome: 'rate-limited', atMs: NOW, retryAtMs: LIMIT_END }),
    member('B', { outcome: 'ok', atMs: NOW }),
  ]

  it('到期前：限流账号不在可用集里', () => {
    const ranked = rankPool(pool(), LIMIT_END - 60_000)
    const usable = ranked.filter(r => r.excludedBy === undefined).map(r => r.account.id)
    expect(usable).toEqual(['B'])
  })

  it('到期那一刻：自动收回可用集（不需要重新探测）', () => {
    const ranked = rankPool(pool(), LIMIT_END)
    const usable = ranked.filter(r => r.excludedBy === undefined).map(r => r.account.id)
    expect(usable, '到期后两个账号都可用').toEqual(['A', 'B'])
  })

  it('到期后：仍可用，且能真的被选中（不只是标记可用）', () => {
    /**
     * `pickAccount(members, nowMs)` —— 注意它要的是**成员数组**与当前时间，
     * 不是 rankPool 的结果（它内部会自己排）。第一版我误传了 ranked，
     * 编译直接报错。
     */
    const picked = pickAccount(pool(), LIMIT_END + 60_000)
    expect(picked?.account.id, '排序靠前的应该就是原来的限流账号').toBe('A')
  })

  it('没有 retryAtMs 时按 30 分钟固定冷却兜底', () => {
    const p = [member('A', { outcome: 'rate-limited', atMs: NOW })]
    expect(exclusionOf(p[0].probe, NOW + 10 * 60_000), '10 分钟内仍排除').toBe('rate-limited')
    expect(exclusionOf(p[0].probe, NOW + POOL_UNKNOWN_COOLDOWN_MS), '30 分钟后解除').toBeUndefined()
  })

  it('积分耗尽不会因时间而解除（只能等一次正余额读数）', () => {
    /**
     * 这条是反例，防止「所有排除都靠时间解除」的误解。
     * `out-of-credit` 在 `exclusionOf` 里直接返回，不看时间。
     */
    const probe: Probe = { outcome: 'out-of-credit', atMs: NOW, retryAtMs: NOW + 1000 }
    expect(exclusionOf(probe, NOW + 365 * 86_400_000), '一年后仍然排除').toBe('out-of-credit')
  })
})

describe('换号成功后清除限流状态（用户要求 2）', () => {
  /**
   * 用户要求：「如果账号池自动切换到了限流到期的账号并且能正常访问，
   * 直接更新限流的状态」。
   *
   * 之前 `failover` 只有 `recordFailure`——失败会记，**成功什么都不做**。
   * 于是账号限流到期、池把它收回、请求打到它上面并成功了，页面仍然显示
   * 「限流中」，只能靠用户手点探测（而那要真实花积分）。
   *
   * 现在加了 `recordSuccess` 回调，成功即写 `outcome: 'ok'`。
   */
  it('成功后写 ok，exclusionOf 立刻不再排除', () => {
    /**
     * 这里直接验证「写 ok 之后判定会变」这个因果关系——
     * 回调本身在 failover 里调用，不便于单测（要 mock runtime.chat）。
     */
    // `Probe` 只有 outcome / atMs / retryAtMs，没有 status（那是 ProbeResult 的字段）。
    const afterSuccess: Probe = { outcome: 'ok', atMs: NOW }
    expect(exclusionOf(afterSuccess, NOW), '成功记录必须解除排除').toBeUndefined()
    // 对照：同一时刻如果记录仍是 rate-limited，就会被排除
    const stillLimited: Probe = { outcome: 'rate-limited', atMs: NOW, retryAtMs: NOW + 60_000 }
    expect(exclusionOf(stillLimited, NOW)).toBe('rate-limited')
  })

  it('failover 在成功分支调用了 recordSuccess', async () => {
    const { readFile } = await import('node:fs/promises')
    const source = await readFile(new URL('../src/server/failover.ts', import.meta.url), 'utf8')
    const code = source
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n').map(l => l.trim()).filter(l => !l.startsWith('//')).join('\n')
    expect(code, '必须有 recordSuccess 选项').toContain('recordSuccess')
    /**
     * 关键：调用点必须在 `if (last.ok)` 分支里，且只在选中了具体账号时。
     * 若放在失败路径或无条件调用，会把失败也标成 ok。
     */
    const okBranch = code.slice(code.indexOf('if (last.ok)'), code.indexOf('if (selected_accountId !== undefined && shouldRemember'))
    expect(okBranch, 'recordSuccess 必须在成功分支里').toContain('recordSuccess?.(')
  })

  it('两条路由都把 recordSuccess 接到 probeRepo 上', async () => {
    const { readFile } = await import('node:fs/promises')
    for (const file of ['../src/openai/routes.ts', '../src/anthropic/routes.ts']) {
      const source = await readFile(new URL(file, import.meta.url), 'utf8')
      expect(source, `${file} 应当有 recordSuccess`).toContain('recordSuccess:')
      // 写的是 ok 状态
      expect(source).toMatch(/recordSuccess[\s\S]{0,300}outcome:\s*'ok'/)
    }
  })
})
