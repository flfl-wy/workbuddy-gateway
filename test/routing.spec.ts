/**
 * 路径路由的测试：两套协议各有独立 base URL。
 *
 * ## 为什么需要这一层
 *
 * OpenAI 与 Anthropic 的 SDK 都自己拼 `/v1/...`。如果两套协议都挂在根路径上：
 *
 * - `/v1/models` 究竟是谁的？
 * - 将来某一方新增 `/v1/something`，会不会和另一方撞名？
 * - 同一个 404 该返回哪种错误体形状？
 *
 * 给 Anthropic 一个 `/anthropic` 前缀之后，「这个请求属于哪套协议」由前缀唯一
 * 决定。这些用例钉住的就是那条前缀边界——包括**不能穿过去**的方向。
 *
 * @module workbuddy-agent-gateway/test/routing
 */

import { describe, expect, it } from 'vitest'
import { ANTHROPIC_PREFIX, isAnthropicPath, normalizeRoutePath, openAIPathCandidates } from '../src/server/http.ts'

describe('normalizeRoutePath', () => {
  it('OpenAI 路径原样通过，标记为非 Anthropic', () => {
    expect(normalizeRoutePath('/v1/models')).toEqual({ path: '/v1/models', anthropic: false })
    expect(normalizeRoutePath('/v1/chat/completions')).toEqual({ path: '/v1/chat/completions', anthropic: false })
  })

  it('Anthropic 前缀被剥掉，标记为 Anthropic', () => {
    expect(normalizeRoutePath('/anthropic/v1/messages')).toEqual({ path: '/v1/messages', anthropic: true })
    expect(normalizeRoutePath('/anthropic/v1/messages/count_tokens')).toEqual({ path: '/v1/messages/count_tokens', anthropic: true })
  })

  it('前缀本身（带与不带尾斜杠）归一成根，且仍标记为 Anthropic', () => {
    expect(normalizeRoutePath('/anthropic')).toEqual({ path: '/', anthropic: true })
    expect(normalizeRoutePath('/anthropic/')).toEqual({ path: '/', anthropic: true })
  })

  it('只剥完整前缀，不剥「长得像」的前缀', () => {
    // `/anthropicx/v1/messages` 不是我们的前缀，不能被当成 Anthropic。
    // 这一条防的是「按 startsWith 剥字符串」最容易出的错。
    expect(normalizeRoutePath('/anthropicx/v1/messages')).toEqual({
      path: '/anthropicx/v1/messages', anthropic: false,
    })
  })

  it('healthz 与 admin 不在 Anthropic 前缀下', () => {
    expect(normalizeRoutePath('/healthz')).toEqual({ path: '/healthz', anthropic: false })
    expect(normalizeRoutePath('/admin')).toEqual({ path: '/admin', anthropic: false })
  })

  it('前缀常量就是 /anthropic', () => {
    expect(ANTHROPIC_PREFIX).toBe('/anthropic')
  })
})

describe('两套协议不能穿到对方的 base URL 下', () => {
  it('OpenAI 路径不会被判成 Anthropic（决定错误体形状）', () => {
    const { anthropic } = normalizeRoutePath('/v1/chat/completions')
    expect(anthropic).toBe(false)
  })

  it('Anthropic 路径被判成 Anthropic', () => {
    const { anthropic } = normalizeRoutePath('/anthropic/v1/messages')
    expect(anthropic).toBe(true)
  })

  it('/anthropic/v1/chat/completions 归一后虽然是 /v1/chat/completions，但 anthropic=true', () => {
    // 这是刻意允许归一化发生、由调用方用 `anthropic` 标志拒绝的情况：
    // OpenAI 路由只在 `!anthropic` 分支里匹配，所以它仍然会 404。
    // 归一化不负责拒绝，拒绝由分发逻辑负责——两件事分开，避免归一化里藏策略。
    const normalized = normalizeRoutePath('/anthropic/v1/chat/completions')
    expect(normalized.path).toBe('/v1/chat/completions')
    expect(normalized.anthropic).toBe(true)
  })
})

describe('isAnthropicPath（用原始路径判断，与归一化独立）', () => {
  it('识别无前缀的旧路径（错误体形状需要）', () => {
    expect(isAnthropicPath('/v1/messages')).toBe(true)
    expect(isAnthropicPath('/v1/messages/count_tokens')).toBe(true)
  })

  it('不把 OpenAI 路径误判', () => {
    expect(isAnthropicPath('/v1/chat/completions')).toBe(false)
    expect(isAnthropicPath('/v1/models')).toBe(false)
  })
})

describe('分发层的协议隔离（纯函数测不到，需要真实服务器）', () => {
  /**
   * 这几条来自一个变异验证的教训：把 `if (!anthropic)` 改成 `if (true)`
   * （让 OpenAI 路由也接受 `/anthropic` 下的请求）之后，**11 条纯函数测试全绿**
   * ——因为 `normalizeRoutePath` 本身没错，错的是分发层用不用它的结果。
   *
   * 所以这里起一个真实的 HTTP 服务器，打真实请求，只关心状态码。
   */
  it('交叉路径返回 404（OpenAI 路由不接受 /anthropic 前缀，反之亦然）', async () => {
    const { createGatewayServer } = await import('../src/server/http.ts')
    const { defaultConfig } = await import('../src/config/types.ts')
    const { loadUpstream } = await import('../src/upstream/bridge.ts')
    const { UpstreamRuntime } = await import('../src/upstream/runtime.ts')

    const bridge = await loadUpstream()
    const config = { ...defaultConfig(), auth: { token: 'x'.repeat(32), allowIps: [], trustProxy: false } }
    const runtime = new UpstreamRuntime({ bridge, region: 'cn', upstreamConfig: { channelPerturbation: 'failure', keepPromptLast: false, usageIdentity: false, stableConversationId: false, probeModel: '' } })
    const server = createGatewayServer({
      config, runtime, bridge, gatewayVersion: 'test', configPath: '/nonexistent',
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    })
    await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', () => { resolve() }) })
    const address = server.address()
    const port = typeof address === 'object' && address !== null ? address.port : 0
    const base = `http://127.0.0.1:${String(port)}`
    const auth = { authorization: `Bearer ${'x'.repeat(32)}`, 'content-type': 'application/json' }

    try {
      // 反向：Anthropic 的路径挂在根下 → 404。
      const wrongOpenAI = await fetch(`${base}/v1/messages`, {
        method: 'POST', headers: auth, body: JSON.stringify({ model: 'm', max_tokens: 1, messages: [] }),
      })
      expect(wrongOpenAI.status, '/v1/messages 挂在根下应当 404（Anthropic 面只在 /anthropic 下）').toBe(404)

      // 反向：OpenAI 的路径挂在 /anthropic 下 → 404。
      const wrongAnthropic = await fetch(`${base}/anthropic/v1/chat/completions`, {
        method: 'POST', headers: auth, body: JSON.stringify({ model: 'm', messages: [] }),
      })
      expect(wrongAnthropic.status, '/anthropic/v1/chat/completions 应当 404（OpenAI 面只在根下）').toBe(404)

      // 正向：两条正确路径都能过鉴权闸门（不是 401/403/404）。
      const okOpenAI = await fetch(`${base}/v1/models`, { headers: auth })
      expect(okOpenAI.status, '/v1/models 应当被路由到 OpenAI 处理器').not.toBe(404)
      expect(okOpenAI.status).not.toBe(401)

      const okAnthropic = await fetch(`${base}/anthropic/v1/messages`, {
        method: 'POST', headers: auth, body: JSON.stringify({ model: 'm', max_tokens: 1, messages: [{ role: 'user', content: 'x' }] }),
      })
      expect(okAnthropic.status, '/anthropic/v1/messages 应当被路由到 Anthropic 处理器').not.toBe(404)
      expect(okAnthropic.status).not.toBe(401)
    } finally {
      await new Promise<void>(resolve => { server.close(() => { resolve() }) })
    }
  }, 30_000)
})

describe('OpenAI 面接受两种 base URL 写法', () => {
  /**
   * OpenAI 官方 SDK 的默认 baseURL 是 `https://api.openai.com/v1`——它**自带**
   * `/v1`，资源路径是 `/chat/completions`。所以：
   * - `OPENAI_BASE_URL=http://host:port/v1` → SDK 请求 `/v1/chat/completions`
   * - `OPENAI_BASE_URL=http://host:port`    → SDK 请求 `/chat/completions`
   *
   * 两种在真实用户里都常见。只支持一种，另一种会拿到一个看起来像「网关坏了」
   * 的 404。
   */
  it('openAIPathCandidates 给出两种候选', () => {
    expect(openAIPathCandidates('/chat/completions')).toEqual(['/chat/completions', '/v1/chat/completions'])
    expect(openAIPathCandidates('/v1/chat/completions')).toEqual(['/v1/chat/completions', '/chat/completions'])
  })

  it('models 同理', () => {
    expect(openAIPathCandidates('/models')).toContain('/v1/models')
    expect(openAIPathCandidates('/v1/models')).toContain('/models')
  })

  it('/v1 与根都归一成可匹配的候选', () => {
    expect(openAIPathCandidates('/v1')).toEqual(['/v1', '/'])
    expect(openAIPathCandidates('/v1/')).toEqual(['/v1', '/'])
  })

  it('Anthropic 路径不会被误加 /v1（那面没有这个歧义）', () => {
    // `/anthropic` 前缀由 normalizeRoutePath 先处理，到不了这个函数；
    // 这里只钉住：一旦真的传进来，它也只是普通字符串变换，不会产生穿透。
    expect(openAIPathCandidates('/v1/messages')).toEqual(['/v1/messages', '/messages'])
  })
})

describe('页面提示与实际地址一致', () => {
  it('接入提示里写了 /anthropic（Anthropic 的 base URL 必须带前缀）', async () => {
    const { renderPage } = await import('../src/admin/page.ts')
    const html = renderPage({
      generatedAtMs: 1_800_000_000_000,
      gateway: { version: '0.1.0', pid: 1, uptimeMs: 1, nodeVersion: 'v24' },
      upstream: { package: 'p', version: '1', chunk: 'c', aliasCount: 1, root: '/x' },
      region: 'cn',
      switches: { enabled: false, poolMemberCount: 0 },
      config: {
        listen: '127.0.0.1:8099', listenIsLoopback: true, entries: [],
        token: { configured: true, length: 48 },
      },
      models: [],
      poolMembers: [],
    checkin: { autoEnabled: false, hour: 8, checkedToday: 0, totalAccounts: 0 },
    creditsSummary: { measured: 1, failed: 0, total: 100, expiringSoon: 0 },
      accounts: [],
      pool: { enabled: false, probeOrigin: 'none', probesRead: 0, storePath: '/p', usable: 0, excluded: 0 },
      routes: [],
    })
    /**
     * 这两条是用户报告的缺陷：「页面上的提示还没有修改」。
     *
     * 注意现在 host 由**前端**用 location.host 填（监听 0.0.0.0 时服务端
     * 不知道用户走哪个地址），所以服务端渲染里只剩路径后缀。
     */
    expect(html, 'Anthropic 的 base URL 必须带 /anthropic 前缀').toContain('data-path-suffix="/anthropic"')
    expect(html).toContain('ANTHROPIC_BASE_URL')
    expect(html).toContain('OPENAI_BASE_URL')
    // OpenAI 那个没有后缀
    expect(html).toMatch(/data-path-suffix=""/)
    // 旧文案曾写「Anthropic 客户端用 http://host:port」（无前缀），必须是错的。
    expect(html).not.toContain('Anthropic 客户端用 <code>http://127.0.0.1:8099</code> 作为 base')
  })
})

describe('真实服务器：两种 OpenAI base URL 都能用', () => {
  it('/v1/chat/completions 与 /chat/completions 都能进入处理器', async () => {
    const { createGatewayServer } = await import('../src/server/http.ts')
    const { defaultConfig } = await import('../src/config/types.ts')
    const { loadUpstream } = await import('../src/upstream/bridge.ts')
    const { UpstreamRuntime } = await import('../src/upstream/runtime.ts')

    const bridge = await loadUpstream()
    const config = { ...defaultConfig(), auth: { token: 'y'.repeat(32), allowIps: [], trustProxy: false } }
    const runtime = new UpstreamRuntime({ bridge, region: 'cn', upstreamConfig: { channelPerturbation: 'failure', keepPromptLast: false, usageIdentity: false, stableConversationId: false, probeModel: '' } })
    const server = createGatewayServer({
      config, runtime, bridge, gatewayVersion: 'test', configPath: '/nonexistent',
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    })
    await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', () => { resolve() }) })
    const address = server.address()
    const port = typeof address === 'object' && address !== null ? address.port : 0
    const base = `http://127.0.0.1:${String(port)}`
    const headers = { authorization: `Bearer ${'y'.repeat(32)}`, 'content-type': 'application/json' }

    try {
      for (const path of ['/v1/chat/completions', '/chat/completions']) {
        const response = await fetch(`${base}${path}`, {
          method: 'POST', headers,
          body: JSON.stringify({ model: 'no-such-model-for-routing-test', messages: [{ role: 'user', content: 'x' }], max_tokens: 1 }),
        })
        // 关键断言：不是 404 —— 说明它确实进入了 OpenAI 处理器（后续失败是上游的事）。
        expect(response.status, `${path} 应当被路由到 OpenAI 处理器，而不是 404`).not.toBe(404)
      }
    } finally {
      await new Promise<void>(resolve => { server.close(() => { resolve() }) })
    }
  }, 30_000)
})
