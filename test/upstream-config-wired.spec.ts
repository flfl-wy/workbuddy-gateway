/**
 * 上游配置项必须**真的传到上游**，不能只是存在。
 *
 * 这两条来自一次自查：`cnBase` 与 `keepPromptLast` 都写在配置类型里、
 * 也在管理页上显示，但运行时**从来没读过它们**——典型的「界面能勾、勾了没反应」。
 *
 * 这里用假 bridge 捕获网关到底把什么交给了上游，断言那两个值真的传下去了。
 *
 * @module workbuddy-agent-gateway/test/upstream-config-wired
 */

import { describe, expect, it } from 'vitest'
import { UpstreamRuntime } from '../src/upstream/runtime.ts'
import type { BridgeResult } from '../src/upstream/bridge.ts'
import { defaultConfig } from '../src/config/types.ts'

/** 记录上游 client 收到了哪些选项、prepareChatBody 收到了哪些参数。 */
function capturingBridge(): {
  bridge: BridgeResult
  captured: { clientOptions?: Record<string, unknown>, prepareOptions?: unknown }
} {
  const captured: { clientOptions?: Record<string, unknown>, prepareOptions?: unknown } = {}

  class FakeClient {
    constructor(_logger: unknown, options?: Record<string, unknown>) {
      captured.clientOptions = options
    }
    async fetchModels() { return [] }
    async chatStream() { return { ok: true, response: new Response('{}') } }
  }

  const modules = {
    WorkBuddyCredentialStore: class {
      async accounts() { return [] }
      async credentialFor() { return { accessToken: 't', domain: 'd' } }
      async resolve() { return { accessToken: 't', domain: 'd' } }
    },
    WorkBuddyCatalog: class {},
    WorkBuddyUpstreamClient: FakeClient,
    nativeModalityOf: () => 'unknown',
    // 与上游同形：返回 {ok:true, base, host, overridden} 或 {ok:false, ...}
    resolveCnGateway: (value: string | undefined | null) => {
      const raw = typeof value === 'string' ? value.trim() : ''
      if (raw === '') return { ok: true, base: 'https://copilot.tencent.com', host: 'copilot.tencent.com', overridden: false }
      if (!raw.startsWith('https://')) return { ok: false, reason: 'insecure', value: raw }
      return { ok: true, base: raw, host: new URL(raw).host, overridden: true }
    },
    prepareChatBody: (source: string, options?: unknown) => {
      captured.prepareOptions = options
      return source
    },
  }
  const bridge = { modules, root: '', version: 'test', chunk: '', aliasCount: 0 } as unknown as BridgeResult
  return { bridge, captured }
}

describe('cnBase 必须真的交给上游', () => {
  it('配置了 cnBase 时，client 收到一个读取器而不是值', () => {
    const { bridge, captured } = capturingBridge()
    const runtime = new UpstreamRuntime({
      bridge, region: 'cn',
      upstreamConfig: { channelPerturbation: 'failure', keepPromptLast: false, cnBase: 'https://wb.tencentbuddy.com', usageIdentity: false, stableConversationId: false, probeModel: '' },
    })
    void runtime
    const receive = captured.clientOptions?.cnBase
    expect(typeof receive, 'cnBase 必须以函数形式交给上游（它每次请求都问一次）').toBe('function')
    expect((receive as () => string)()).toBe('https://wb.tencentbuddy.com')
  })

  it('被允许清单拒绝时返回空串（上游据此用内置网关）', () => {
    const { bridge, captured } = capturingBridge()
    const runtime = new UpstreamRuntime({
      bridge, region: 'cn',
      upstreamConfig: { channelPerturbation: 'failure', keepPromptLast: false, cnBase: 'http://insecure.example.com', usageIdentity: false, stableConversationId: false, probeModel: '' },
    })
    void runtime
    const receive = captured.clientOptions?.cnBase as () => string
    expect(receive()).toBe('')
  })

  it('没配置 cnBase 时完全不传这个选项', () => {
    const { bridge, captured } = capturingBridge()
    const runtime = new UpstreamRuntime({
      bridge, region: 'cn',
      upstreamConfig: { channelPerturbation: 'failure', keepPromptLast: false, usageIdentity: false, stableConversationId: false, probeModel: '' },
    })
    void runtime
    expect(captured.clientOptions?.cnBase).toBeUndefined()
  })

  it('国际区不传 cnBase（国际 token 按品牌绑定，换主机只会 401）', () => {
    const { bridge, captured } = capturingBridge()
    const runtime = new UpstreamRuntime({
      bridge, region: 'global',
      upstreamConfig: { channelPerturbation: 'failure', keepPromptLast: false, cnBase: 'https://wb.tencentbuddy.com', usageIdentity: false, stableConversationId: false, probeModel: '' },
    })
    void runtime
    expect(captured.clientOptions?.cnBase, '国际区不该带 CN 覆盖').toBeUndefined()
  })
})

describe('keepPromptLast 必须真的传给 prepareChatBody', () => {
  it('开启时会传下去', async () => {
    const { bridge, captured } = capturingBridge()
    const runtime = new UpstreamRuntime({
      bridge, region: 'cn',
      upstreamConfig: { channelPerturbation: 'failure', keepPromptLast: true, usageIdentity: false, stableConversationId: false, probeModel: '' },
    })
    await runtime.chat({ accessToken: 't', domain: 'd' }, JSON.stringify({ model: 'm', messages: [] }))
    expect(captured.prepareOptions).toMatchObject({ keepPromptLast: true })
  })

  it('关闭时也明确传 false（不是靠缺省）', async () => {
    const { bridge, captured } = capturingBridge()
    const runtime = new UpstreamRuntime({
      bridge, region: 'cn',
      upstreamConfig: { channelPerturbation: 'failure', keepPromptLast: false, usageIdentity: false, stableConversationId: false, probeModel: '' },
    })
    await runtime.chat({ accessToken: 't', domain: 'd' }, JSON.stringify({ model: 'm', messages: [] }))
    expect(captured.prepareOptions).toMatchObject({ keepPromptLast: false })
  })
})

describe('默认配置里这两项的默认值', () => {
  it('keepPromptLast 默认 false（改变消息顺序不该是默认行为）', () => {
    expect(defaultConfig().upstream.keepPromptLast).toBe(false)
  })

  it('cnBase 默认不存在（用内置网关）', () => {
    expect(defaultConfig().upstream.cnBase).toBeUndefined()
  })
})

describe('usageIdentity / stableConversationId 必须真的传给上游', () => {
  /**
   * 这两条来自变异验证的发现：把 `usageIdentity: options...=== true` 改成
   * 硬编码 `false`，**8 条测试全绿**——因为没有一条断言这两个值真的传下去了。
   *
   * 它们是「出站身份形状」的开关，改的是头与 id 格式。配了不生效，
   * 用户会以为用量页已经有身份了，而实际没有。
   */
  it('usageIdentity 开启时 client 收到 true', () => {
    const { bridge, captured } = capturingBridge()
    const runtime = new UpstreamRuntime({
      bridge, region: 'cn',
      upstreamConfig: {
        channelPerturbation: 'failure', keepPromptLast: false,
        usageIdentity: true, stableConversationId: false, probeModel: '',
      },
    })
    void runtime
    expect(captured.clientOptions?.usageIdentity).toBe(true)
  })

  it('usageIdentity 关闭时 client 收到 false（不是缺省）', () => {
    const { bridge, captured } = capturingBridge()
    const runtime = new UpstreamRuntime({
      bridge, region: 'cn',
      upstreamConfig: {
        channelPerturbation: 'failure', keepPromptLast: false,
        usageIdentity: false, stableConversationId: false, probeModel: '',
      },
    })
    void runtime
    expect(captured.clientOptions?.usageIdentity).toBe(false)
  })

  it('stableConversationId 开启时 client 收到 true', () => {
    const { bridge, captured } = capturingBridge()
    const runtime = new UpstreamRuntime({
      bridge, region: 'cn',
      upstreamConfig: {
        channelPerturbation: 'failure', keepPromptLast: false,
        usageIdentity: false, stableConversationId: true, probeModel: '',
      },
    })
    void runtime
    expect(captured.clientOptions?.stableConversationId).toBe(true)
  })

  it('两个开关互不影响（可以只开一个）', () => {
    const { bridge, captured } = capturingBridge()
    const runtime = new UpstreamRuntime({
      bridge, region: 'cn',
      upstreamConfig: {
        channelPerturbation: 'failure', keepPromptLast: false,
        usageIdentity: true, stableConversationId: false, probeModel: '',
      },
    })
    void runtime
    expect(captured.clientOptions?.usageIdentity).toBe(true)
    expect(captured.clientOptions?.stableConversationId).toBe(false)
  })
})
