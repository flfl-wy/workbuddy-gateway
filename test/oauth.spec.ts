/**
 * 扫码登录（OAuth）的测试。
 *
 * ## 这块的核心风险
 *
 * 1. **登录成功的凭据必须真的能写进凭据库** —— 否则「网关能独立使用」不成立。
 * 2. **协议形状必须与上游一致** —— 这是按上游实现对照着重写的，任何一处
 *    请求形状写错都会让登录静默失败（上游返回 code != 0，我们当成「还没好」）。
 * 3. **不能把未完成当成失败** —— 用户扫码需要几十秒，中间每次轮询都必须
 *    返回 `done:false`，否则页面会提前报错。
 *
 * 用一个可编排的假 fetch 覆盖这三条。
 *
 * @module workbuddy-agent-gateway/test/oauth
 */

import { describe, expect, it, vi, beforeEach } from 'vitest'
import {
  clearOAuthSessions, jwtClaimsOf, oauthBase, oauthPoll, oauthStart,
  OAUTH_POLL_INTERVAL_MS, OAUTH_TIMEOUT_MS,
} from '../src/server/oauth.ts'

/** 造一个可编排的 fetch：按 URL 与调用次数返回不同响应。 */
function fakeFetch(routes: Record<string, Array<unknown>>): typeof fetch {
  const counters = new Map<string, number>()
  return (async (input: string | URL | Request) => {
    const url = String(input)
    for (const [pattern, replies] of Object.entries(routes)) {
      if (!url.includes(pattern)) continue
      const index = counters.get(pattern) ?? 0
      counters.set(pattern, index + 1)
      const reply = replies[Math.min(index, replies.length - 1)]
      if (reply instanceof Error) throw reply
      return new Response(JSON.stringify(reply), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    throw new Error(`unexpected fetch: ${url}`)
  }) as unknown as typeof fetch
}

beforeEach(() => { clearOAuthSessions() })

describe('oauthBase：登录走计费域', () => {
  it('国内版用 codebuddy.cn（不是 copilot.tencent.com）', () => {
    // copilot.tencent.com 没有登录接口——填错这个值会让登录永远失败。
    expect(oauthBase('cn')).toBe('https://www.codebuddy.cn')
    expect(oauthBase('cn')).not.toContain('copilot.tencent.com')
  })

  it('国际版用 workbuddy.ai', () => {
    expect(oauthBase('global')).toBe('https://www.workbuddy.ai')
  })
})

describe('jwtClaimsOf：只解 payload，不当权限用', () => {
  it('能从 JWT 里取出 sub / nickname', () => {
    // 手工构造一个未签名 JWT（header.payload.signature）。
    const payload = Buffer.from(JSON.stringify({ sub: 'user-1', nickname: '账号A' })).toString('base64url')
    const token = `header.${payload}.signature`
    const claims = jwtClaimsOf(token)
    expect(claims.sub).toBe('user-1')
    expect(claims.nickname).toBe('账号A')
  })

  it('畸形 token 返回空对象，不抛错', () => {
    expect(jwtClaimsOf('not-a-jwt')).toEqual({})
    expect(jwtClaimsOf('a.b')).toEqual({})
    expect(jwtClaimsOf('')).toEqual({})
  })
})

describe('oauthStart', () => {
  it('成功时返回 state、loginId 与 loginUrl', async () => {
    const fetched = fakeFetch({
      '/v2/plugin/auth/state': [{ code: 0, data: { state: 'state-abc' } }],
    })
    const result = await oauthStart({ region: 'cn', fetchImpl: fetched })
    expect('error' in result ? result.error : undefined, '不该报错').toBeUndefined()
    if ('error' in result) return
    expect(result.state).toBe('state-abc')
    expect(result.loginId.startsWith('wbo_')).toBe(true)
    expect(result.loginUrl).toBe('https://www.codebuddy.cn/login?state=state-abc')
    expect(result.expiresAtMs).toBeGreaterThan(Date.now())
  })

  it('请求形状与上游一致（POST + JSON + platform=workbuddy）', async () => {
    const seen: Array<{ url: string, method?: string, body?: string }> = []
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      seen.push({ url: String(input), method: init?.method, body: init?.body as string })
      return new Response(JSON.stringify({ code: 0, data: { state: 's' } }), { status: 200 })
    }) as unknown as typeof fetch
    await oauthStart({ region: 'cn', fetchImpl })
    expect(seen[0].url).toContain('/v2/plugin/auth/state?platform=workbuddy')
    expect(seen[0].method).toBe('POST')
    expect(seen[0].body).toBe('{}')
  })

  it('连不上时报错而不是抛异常', async () => {
    const fetchImpl = (async () => { throw new Error('ECONNREFUSED') }) as unknown as typeof fetch
    const result = await oauthStart({ region: 'cn', fetchImpl })
    expect('error' in result).toBe(true)
    if ('error' in result) expect(result.error).toContain('连不上')
  })

  it('非 JSON 响应报错', async () => {
    const fetchImpl = (async () => new Response('<html>', { status: 502 })) as unknown as typeof fetch
    const result = await oauthStart({ region: 'cn', fetchImpl })
    expect('error' in result).toBe(true)
    if ('error' in result) expect(result.error).toContain('非 JSON')
  })

  it('没有 state 时报错（而不是返回一个空链接）', async () => {
    const fetchImpl = fakeFetch({ '/v2/plugin/auth/state': [{ code: 0, data: {} }] })
    const result = await oauthStart({ region: 'cn', fetchImpl })
    expect('error' in result).toBe(true)
    if ('error' in result) expect(result.error).toContain('没有签发 state')
  })
})

describe('oauthPoll：未完成 ≠ 失败', () => {
  const startWith = async (fetchImpl: typeof fetch) => {
    const started = await oauthStart({ region: 'cn', fetchImpl })
    if ('error' in started) throw new Error(started.error)
    return started.loginId
  }

  it('上游还没发 token 时返回 done:false（不是错误）', async () => {
    const fetchImpl = fakeFetch({
      '/v2/plugin/auth/state': [{ code: 0, data: { state: 's' } }],
      '/v2/plugin/auth/token': [{ code: 40001, msg: 'pending' }],
    })
    const loginId = await startWith(fetchImpl)
    const result = await oauthPoll({ loginId, region: 'cn', fetchImpl })
    expect(result).toEqual({ done: false })
  })

  it('code 为 200 也算成功（上游两种都发）', async () => {
    const fetchImpl = fakeFetch({
      '/v2/plugin/auth/state': [{ code: 0, data: { state: 's' } }],
      '/v2/plugin/auth/token': [{ code: 200, data: { accessToken: 'at-1', refreshToken: 'rt-1', expiresIn: 3600, domain: 'www.codebuddy.cn' } }],
      '/v2/plugin/account': [{ code: 0, data: { uid: 'u-1', nickname: '账号A' } }],
    })
    const loginId = await startWith(fetchImpl)
    const result = await oauthPoll({ loginId, region: 'cn', fetchImpl })
    expect(result.done).toBe(true)
    expect('error' in result ? result.error : undefined, 'code 200 应当被当成成功').toBeUndefined()
    if (!result.done || 'error' in result) return
    expect(result.account.accessToken).toBe('at-1')
    expect(result.account.uid).toBe('u-1')
    expect(result.account.nickname).toBe('账号A')
    // expiresIn 相对秒数应换算成未来时刻。
    expect(result.account.expiresAtMs).toBeGreaterThan(Date.now())
  })

  it('网络错误返回 done:false（抖动不该让登录作废）', async () => {
    const fetchImpl = fakeFetch({
      '/v2/plugin/auth/state': [{ code: 0, data: { state: 's' } }],
      '/v2/plugin/auth/token': [new Error('socket hang up')],
    })
    const loginId = await startWith(fetchImpl)
    expect(await oauthPoll({ loginId, region: 'cn', fetchImpl })).toEqual({ done: false })
  })

  it('会话不存在时给出可执行的错误', async () => {
    const result = await oauthPoll({ loginId: 'nope', region: 'cn' })
    expect(result.done).toBe(true)
    if (result.done && 'error' in result) expect(result.error).toContain('重新发起')
  })

  it('区域不匹配时拒绝（防止跨区串号）', async () => {
    const fetchImpl = fakeFetch({ '/v2/plugin/auth/state': [{ code: 0, data: { state: 's' } }] })
    const loginId = await startWith(fetchImpl)
    const result = await oauthPoll({ loginId, region: 'global', fetchImpl })
    expect(result.done).toBe(true)
    if (result.done && 'error' in result) expect(result.error).toContain('另一个区域')
  })

  it('超时后返回错误并清掉会话', async () => {
    const fetchImpl = fakeFetch({ '/v2/plugin/auth/state': [{ code: 0, data: { state: 's' } }] })
    const started = await oauthStart({ region: 'cn', fetchImpl, timeoutMs: 1000, nowMs: 1_000_000 })
    if ('error' in started) throw new Error(started.error)
    const result = await oauthPoll({ loginId: started.loginId, region: 'cn', fetchImpl, nowMs: 1_000_000 + 2000 })
    expect(result.done).toBe(true)
    if (result.done && 'error' in result) expect(result.error).toContain('超时')
  })

  it('资料接口答空时从 JWT 兜底取身份', async () => {
    const payload = Buffer.from(JSON.stringify({ sub: 'jwt-user', nickname: 'JWT账号' })).toString('base64url')
    const token = `h.${payload}.s`
    const fetchImpl = fakeFetch({
      '/v2/plugin/auth/state': [{ code: 0, data: { state: 's' } }],
      '/v2/plugin/auth/token': [{ code: 0, data: { accessToken: token, domain: 'www.codebuddy.cn' } }],
      '/v2/plugin/account': [{ code: 0, data: {} }],
      '/v2/plugin/login/account': [{ code: 0, data: {} }],
    })
    const loginId = await startWith(fetchImpl)
    const result = await oauthPoll({ loginId, region: 'cn', fetchImpl })
    expect(result.done).toBe(true)
    /**
     * 这里**不能**用 `if (... 'error' in result) return` 提前返回。
     *
     * 我最初就是这么写的，结果变异验证发现盲区：把 JWT 兜底删掉后，
     * result 变成 `{done:true, error:...}`，`'error' in result` 为真 →
     * 直接 return → **断言从未执行** → 测试仍然绿。
     *
     * 正确写法是先断言「没有 error」，让失败在那里就红。
     */
    expect('error' in result ? result.error : undefined, '资料接口答空时应当能从 token 拿到身份').toBeUndefined()
    if (!result.done || 'error' in result) return
    expect(result.account.uid, '资料接口答空时必须能从 token 取身份').toBe('jwt-user')
    expect(result.account.nickname).toBe('JWT账号')
  })

  it('两个资料接口都失败且 token 无身份时报错（不造一个假 uid）', async () => {
    const fetchImpl = fakeFetch({
      '/v2/plugin/auth/state': [{ code: 0, data: { state: 's' } }],
      // 一个不含 payload 的 token
      '/v2/plugin/auth/token': [{ code: 0, data: { accessToken: 'plain-token' } }],
      '/v2/plugin/account': [new Error('404')],
      '/v2/plugin/login/account': [new Error('404')],
    })
    const loginId = await startWith(fetchImpl)
    const result = await oauthPoll({ loginId, region: 'cn', fetchImpl })
    expect(result.done).toBe(true)
    if (result.done && 'error' in result) expect(result.error).toContain('无法识别这个账号')
  })
})

describe('常量', () => {
  it('轮询间隔与上游一致（2 秒）', () => {
    expect(OAUTH_POLL_INTERVAL_MS).toBe(2000)
  })

  it('超时与上游一致（10 分钟）', () => {
    expect(OAUTH_TIMEOUT_MS).toBe(600_000)
  })
})

describe('页面脚本不该在点击「扫码登录」后自动跳转', () => {
  /**
   * 用户报告：「点击扫码登录不需要第一时间自动跳转界面」。
   *
   * 早期版本在拿到 loginUrl 后立刻 `window.open(loginUrl)`，那是替用户做了
   * 一个它没要求过的动作。点「扫码登录」的意思是「给我一个登录入口」，
   * 不是「现在就把我带走」——用户可能想先确认区域、先复制链接到另一台设备、
   * 或者只是误点。
   *
   * 这条测试直接读渲染出的脚本：**发起登录的分支里**不得出现 window.open。
   */
  it('发起登录的分支里没有 window.open', async () => {
    const { renderPage } = await import('../src/admin/page.ts')
    const html = renderPage({
      checkin: { autoEnabled: false, hour: 8, checkedToday: 0, totalAccounts: 0 },
      capability: {
        allowImages: true, channelPerturbation: 'failure', keepPromptLast: false,
        usageIdentity: false, stableConversationId: false, cnBase: '', probeModel: ''
      },
      generatedAtMs: 1_800_000_000_000,
      gateway: { version: '0.1.0', pid: 1, uptimeMs: 1, nodeVersion: 'v24' },
      upstream: { package: 'p', version: '1', chunk: 'c', aliasCount: 1, root: '/x' },
      region: 'cn', switches: { enabled: false, poolMemberCount: 0 }, poolMembers: [],
      creditsSummary: { measured: 0, failed: 0, total: 0, expiringSoon: 0 },
      config: { listen: '127.0.0.1:8099', listenIsLoopback: true, entries: [], token: { configured: true, length: 48 } },
      models: [], accounts: [],
      pool: { enabled: false, probeOrigin: 'none', probesRead: 0, storePath: '/p', usable: 0, excluded: 0 },
      routes: [],
    })

    // 找到「扫码登录」的点击处理器那一段。
    const from = html.indexOf("loginStart.addEventListener('click'")
    // 截到该处理器结束（下一个 addEventListener 之前），不把后面的
    // 「打开登录页」处理器算进来——它本来就应该有 window.open。
    const to = html.indexOf("loginOpen.addEventListener('click'", from)
    const branch = html.slice(from, to === -1 ? from + 1500 : to)
    expect(branch, '发起登录后不该自动打开新标签').not.toContain('window.open')

    // 「打开登录页」按钮仍然要能打开（那是用户显式动作）。
    const openHandler = html.slice(html.indexOf("loginOpen.addEventListener('click'"))
    expect(openHandler.slice(0, 300)).toContain('window.open')
  })

  it('文案不再暗示会自动打开', async () => {
    const { renderPage } = await import('../src/admin/page.ts')
    const html = renderPage({
      checkin: { autoEnabled: false, hour: 8, checkedToday: 0, totalAccounts: 0 },
      generatedAtMs: 1_800_000_000_000,
      gateway: { version: '0.1.0', pid: 1, uptimeMs: 1, nodeVersion: 'v24' },
      upstream: { package: 'p', version: '1', chunk: 'c', aliasCount: 1, root: '/x' },
      region: 'cn', switches: { enabled: false, poolMemberCount: 0 }, poolMembers: [],
      creditsSummary: { measured: 0, failed: 0, total: 0, expiringSoon: 0 },
      config: { listen: '127.0.0.1:8099', listenIsLoopback: true, entries: [], token: { configured: true, length: 48 } },
      models: [], accounts: [],
      pool: { enabled: false, probeOrigin: 'none', probesRead: 0, storePath: '/p', usable: 0, excluded: 0 },
      routes: [],
    })
    expect(html).toContain('点「打开登录页」在浏览器完成授权')
  })
})

describe('登录 URL 必须用上游返回的 authUrl（缺 platform 会让登录页一直转圈）', () => {
  /**
   * 真实缺陷：我最初自己拼 `${base}/login?state=...`，漏掉了 `platform=workbuddy`。
   * 上游登录页靠那个参数分流到对应平台的流程；缺了它，用户扫码授权之后
   * **页面会一直转圈**——授权结果不回写到 `/auth/token`，网关永远看到
   * `code: 11217 login ing...`。
   *
   * 上游的 `oauthStart` 优先取 `authUrl`（4 个候选字段），自己拼只是兜底。
   */
  const startWith = async (data: Record<string, unknown>) => {
    const fetchImpl = (async () => new Response(JSON.stringify({ code: 0, data }), { status: 200 })) as unknown as typeof fetch
    return await oauthStart({ region: 'cn', fetchImpl })
  }

  it('优先用 authUrl（含 platform 参数）', async () => {
    const result = await startWith({
      state: 's1',
      authUrl: 'https://www.codebuddy.cn/login?platform=workbuddy&state=s1',
    })
    if ('error' in result) throw new Error(result.error)
    expect(result.loginUrl).toContain('platform=workbuddy')
    expect(result.loginUrl).toBe('https://www.codebuddy.cn/login?platform=workbuddy&state=s1')
  })

  it('没有 authUrl 时退回自己拼（并明确不含 platform，这是已知的降级）', async () => {
    const result = await startWith({ state: 's2' })
    if ('error' in result) throw new Error(result.error)
    expect(result.loginUrl).toBe('https://www.codebuddy.cn/login?state=s2')
  })

  it('接受 auth_url / url / Url 三个候选字段（与上游一致）', async () => {
    for (const key of ['auth_url', 'url', 'Url']) {
      const result = await startWith({ state: 's3', [key]: 'https://example.com/from-' + key })
      if ('error' in result) throw new Error(result.error)
      expect(result.loginUrl, `${key} 应当被采纳`).toBe('https://example.com/from-' + key)
    }
  })
})
