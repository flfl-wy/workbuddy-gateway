/**
 * 自动续期调度器。
 *
 * 关键要钉住的不是「能跑」，而是**判据对不对**：
 * 只有真的快到期的才续，还很新的绝不打扰上游。
 */

import { describe, expect, it } from 'vitest'
import { AUTO_REFRESH_INTERVAL_MS, AUTO_REFRESH_THRESHOLD_MS, TokenRefreshScheduler } from '../src/server/token-refresh-scheduler.ts'

const DAY = 86_400_000

/** 造一个 exp 指定的 JWT（只为验证判据，不是真 token）。 */
function fakeJwt(expMs: number): string {
  const payload = Buffer.from(JSON.stringify({ exp: Math.floor(expMs / 1000) }), 'utf8').toString('base64url')
  return `h.${payload}.s`
}

const silentLogger = { info: () => {}, warn: () => {}, error: () => {} } as never

/** 造一个假 runtime。`tokens` 决定每个账号的 access token。 */
function fakeRuntime(tokens: Record<string, string>): {
  runtime: never
  refreshed: string[]
} {
  const refreshed: string[] = []
  const runtime = {
    accounts: async () => Object.keys(tokens).map(id => ({ id, name: `号-${id}`, domain: 'd' })),
    store: { credentialFor: async (id: string) => ({ accessToken: tokens[id] }) },
    refreshAccount: async (id: string) => { refreshed.push(id); return { ok: true, refreshed: true } },
  }
  return { runtime: runtime as never, refreshed }
}

describe('自动续期：只续真正快到期的', () => {
  it('不足 2 天的续，还很新的不碰', async () => {
    const now = Date.now()
    const { runtime, refreshed } = fakeRuntime({
      soon: fakeJwt(now + 1 * DAY),      // 1 天 → 该续
      fresh: fakeJwt(now + 27 * DAY),    // 27 天 → 不该续
    })
    const scheduler = new TokenRefreshScheduler({ runtime, logger: silentLogger, enabled: true, now: () => now })
    const run = await scheduler.runOnce()
    expect(run?.checked).toBe(2)
    expect(refreshed, '只该续快到期的那个').toEqual(['soon'])
    expect(run?.refreshed).toBe(1)
  })

  it('边界：正好 2 天不续，差 1 秒才续', async () => {
    /**
     * JWT 的 `exp` 是**秒级精度**，所以「正好等于阈值」无法精确构造——
     * 取整会丢掉几百毫秒，把边界推过一点点。这里改用「整秒对齐的 now」来
     * 消除这个误差，再分别测边界两侧。
     */
    const alignedNow = Math.floor(Date.now() / 1000) * 1000

    // 正好 2 天 → 不该续（判据是 `<` 不足 2 天）。
    const atEdge = fakeRuntime({ edge: fakeJwt(alignedNow + AUTO_REFRESH_THRESHOLD_MS) })
    const s1 = new TokenRefreshScheduler({ runtime: atEdge.runtime, logger: silentLogger, enabled: true, now: () => alignedNow })
    await s1.runOnce()
    expect(atEdge.refreshed, '正好 2 天不算「不足 2 天」').toEqual([])

    // 差 1 秒到 2 天 → 该续。
    const inside = fakeRuntime({ inside: fakeJwt(alignedNow + AUTO_REFRESH_THRESHOLD_MS - 1000) })
    const s2 = new TokenRefreshScheduler({ runtime: inside.runtime, logger: silentLogger, enabled: true, now: () => alignedNow })
    await s2.runOnce()
    expect(inside.refreshed, '差 1 秒就是「不足」，要续').toEqual(['inside'])
  })

  it('解不出 exp 的 token 跳过（不猜）', async () => {
    const now = Date.now()
    const { runtime, refreshed } = fakeRuntime({ broken: 'not-a-jwt' })
    const scheduler = new TokenRefreshScheduler({ runtime, logger: silentLogger, enabled: true, now: () => now })
    await scheduler.runOnce()
    expect(refreshed, '读不到真实过期时间就不动它').toEqual([])
  })

  it('一个账号失败不影响其它账号', async () => {
    const now = Date.now()
    const refreshed: string[] = []
    const runtime = {
      accounts: async () => [
        { id: 'bad', name: '坏号', domain: 'd' },
        { id: 'good', name: '好号', domain: 'd' },
      ],
      store: { credentialFor: async (id: string) => ({ accessToken: fakeJwt(now + DAY) }) },
      refreshAccount: async (id: string) => {
        if (id === 'bad') return { ok: false, reason: 'refresh token 已过期' }
        refreshed.push(id)
        return { ok: true, refreshed: true }
      },
    }
    const scheduler = new TokenRefreshScheduler({ runtime: runtime as never, logger: silentLogger, enabled: true, now: () => now })
    const run = await scheduler.runOnce()
    expect(refreshed, '坏号失败不该挡住好号').toEqual(['good'])
    expect(run?.failed).toBe(1)
    expect(run?.failures[0]?.name).toBe('坏号')
    expect(run?.failures[0]?.reason).toContain('过期')
  })

  it('读不到账号表时记 lastError，不抛错', async () => {
    const runtime = {
      accounts: async () => { throw new Error('凭据库损坏') },
      store: { credentialFor: async () => undefined },
      refreshAccount: async () => ({ ok: true }),
    }
    const scheduler = new TokenRefreshScheduler({ runtime: runtime as never, logger: silentLogger, enabled: true })
    await expect(scheduler.runOnce()).resolves.toBeUndefined()
    expect(scheduler.state().lastError).toContain('读不到账号表')
  })
})

describe('自动续期：配置与状态', () => {
  it('默认阈值是 2 天、间隔 6 小时', () => {
    expect(AUTO_REFRESH_THRESHOLD_MS).toBe(2 * DAY)
    expect(AUTO_REFRESH_INTERVAL_MS).toBe(6 * 3_600_000)
  })

  it('未启用时不安排定时器', () => {
    const { runtime } = fakeRuntime({})
    const scheduler = new TokenRefreshScheduler({ runtime, logger: silentLogger, enabled: false })
    scheduler.start()
    expect(scheduler.state().enabled).toBe(false)
    expect(scheduler.state().nextAtMs, '未启用不该有下次时间').toBe(0)
    scheduler.stop()
  })

  it('state() 在跑过之后带 lastRun', async () => {
    const now = Date.now()
    const { runtime } = fakeRuntime({ soon: fakeJwt(now + DAY) })
    const scheduler = new TokenRefreshScheduler({ runtime, logger: silentLogger, enabled: true, now: () => now })
    expect(scheduler.state().lastRun).toBeUndefined()
    await scheduler.runOnce()
    expect(scheduler.state().lastRun?.checked).toBe(1)
    expect(scheduler.state().lastRun?.refreshed).toBe(1)
  })
})

describe('续期后字段的真实变化（防回归）', () => {
  /**
   * 用户问「续期之后 refreshToken 和它的到期时间会自动更新吧」。
   *
   * 实测答案：**token 会更新，`refreshExpiresAtMs` 字段不会**。
   * 根因是上游 `auth.ts` 的 `refreshNow()` 只做 `...credential` 展开，
   * 那个字段从未被赋值；上游 `refreshToken()` 的返回里也没有它。
   *
   * 这条测试钉住「自动续期不依赖那个字段」——否则将来有人改成读字段，
   * 判据会静默失效（字段会越来越落后于真实值）。
   */
  it('调度器读 JWT 的 exp，不读 refreshExpiresAtMs', async () => {
    const { readFile } = await import('node:fs/promises')
    const source = await readFile(new URL('../src/server/token-refresh-scheduler.ts', import.meta.url), 'utf8')
    expect(source, '必须用 jwtExpiryOf 解真实 exp').toContain('jwtExpiryOf')
    /**
     * 只在**代码**里断言不出现这个字段，注释里解释它为什么不可信是允许的
     * （注释正是防止下一个人改回去的依据）。
     */
    const code = source
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '')
    expect(code, '代码里不该读这个不可信的字段').not.toContain('refreshExpiresAtMs')
  })

  it('续期只依赖 access token 的 exp 是否不足阈值', async () => {
    const now = Math.floor(Date.now() / 1000) * 1000
    const refreshed: string[] = []
    const runtime = {
      accounts: async () => [{ id: 'a', name: 'A', domain: 'd' }],
      store: {
        credentialFor: async () => ({
          accessToken: fakeJwt(now + 1 * DAY),
          // 故意给一个「看似已过期」的 refreshExpiresAtMs：
          // 若实现依赖它，这个账号会被跳过或误判。
          refreshExpiresAtMs: now - 30 * DAY,
          refreshToken: fakeJwt(now - 30 * DAY),
        }),
      },
      refreshAccount: async (id: string) => { refreshed.push(id); return { ok: true, refreshed: true } },
    }
    const scheduler = new TokenRefreshScheduler({ runtime: runtime as never, logger: silentLogger, enabled: true, now: () => now })
    await scheduler.runOnce()
    expect(refreshed, '拉据只看 access 的 exp，不该被 refreshExpiresAtMs 干扰').toEqual(['a'])
  })
})

describe('refreshExpiresAtMs 不参与续期判断（实测推导出的硬约束）', () => {
  /**
   * 用户问：「refreshExpiresAtMs 到期了会影响一键续期吗？续期时有这个字段的
   * 判断条件吗？」
   *
   * 实测答案：**不影响，也没有这个判断条件**。上游 `auth.ts:2221` 的唯一守卫
   * 是 `credential.refreshToken === ''`，然后直接把 token 放进 `X-Refresh-Token`
   * 头发给上游——**上游校验的是 token 本身**（它自己签名、自己知道真 expiry），
   * 不是我们存的字段。
   *
   * 这条测试钉住这一点：如果有人「顺手」加一句按字段跳过，那 3 个字段谎报
   * 过期、token 其实还有 49.8 天的账号就会被永久放弃。
   */
  it('字段显示「已过期」时仍然尝试续期', async () => {
    const now = Math.floor(Date.now() / 1000) * 1000
    const refreshed: string[] = []
    const runtime = {
      accounts: async () => [{ id: 'a', name: '字段谎报过期的号', domain: 'd' }],
      store: {
        credentialFor: async () => ({
          accessToken: fakeJwt(now + 1 * DAY),
          refreshToken: fakeJwt(now + 30 * DAY),
          // 这正是真实事故里的形态：字段说 8 天前就过期了，
          // 而 token 实际还有 49.8 天。
          refreshExpiresAtMs: now - 8 * DAY,
        }),
      },
      refreshAccount: async (id: string) => { refreshed.push(id); return { ok: true, refreshed: true } },
    }
    const scheduler = new TokenRefreshScheduler({ runtime: runtime as never, logger: silentLogger, enabled: true, now: () => now })
    await scheduler.runOnce()
    expect(refreshed, '字段过期不该让我们放弃续期——上游才是判据').toEqual(['a'])
  })

  it('调度器代码里没有任何 refreshExpiresAtMs 判断', async () => {
    const { readFile } = await import('node:fs/promises')
    const source = await readFile(new URL('../src/server/token-refresh-scheduler.ts', import.meta.url), 'utf8')
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
    expect(code, '代码里不该出现这个字段').not.toContain('refreshExpiresAtMs')
  })
})
