/**
 * 换号逻辑的测试。
 *
 * 换号是这个网关里**唯一会主动花钱**的路径：每一次尝试都是一次真实计费。
 * 所以测试的重点不是「换号能工作」，而是**不该换的时候它真的不换**——
 * 那些才是烧钱的缺陷。
 *
 * @module workbuddy-agent-gateway/test/failover
 */

import { describe, expect, it, vi } from 'vitest'
import { chatWithFailover, failureToProbeRecord, hasImagePart, shouldFailover, shouldRemember } from '../src/server/failover.ts'
import type { GatewayConfig } from '../src/config/types.ts'
import type { UpstreamRuntime } from '../src/upstream/runtime.ts'

const logger = { info: () => {}, warn: () => {}, error: () => {} }

function config(overrides: Partial<GatewayConfig['account']> = {}): GatewayConfig {
  return {
    listen: { host: '127.0.0.1', port: 0 },
    auth: { token: 'x'.repeat(32), allowIps: [], trustProxy: false },
    account: { region: 'cn', poolMembers: [], poolEnabled: true, allowImages: true, ...overrides },
    models: { enabledModelIds: [], imageModelIds: [], defaultEfforts: {}, contextBudgets: {}, offModelIds: [] },
    checkin: { enabled: false, hour: 8 },
    tokenRefresh: { enabled: false },
    accountAliases: {},
    upstream: { channelPerturbation: 'failure', keepPromptLast: false, usageIdentity: false, stableConversationId: false, probeModel: '' },
    maxBodyBytes: 1024,
  }
}

/** 造一个假的 runtime：`credentialFor` 依次给出 id，`chat` 按顺序返回预设结果。 */
function fakeRuntime(options: {
  ids: string[]
  results: Array<{ ok: boolean, kind?: string, status?: number }>
}): { runtime: UpstreamRuntime, chatCalls: () => number } {
  let chatCount = 0
  const runtime = {
    /**
     * 与真实 `credentialFor` 的**关键语义**保持一致：池耗尽时必须抛错。
     *
     * 去掉换号上限之后，这是唯一的终止保障。旧夹具在 id 耗尽后总是返回最后
     * 一个 id，于是去掉上限后必然死循环——测试直接挂了 12 秒超时，反而验证了
     * 「不抛错就会无限循环」这件事。
     */
    credentialFor: async (_account: unknown, tried: readonly string[] = []) => {
      const next = options.ids.find(id => !tried.includes(id))
      if (next === undefined) {
        throw new Error(`池内所有可用的账号都试过了（${String(tried.length)} 个），仍然失败。`)
      }
      return { credential: { accessToken: 't', domain: 'd' }, accountId: next }
    },
    chat: async () => {
      const spec = options.results[chatCount] ?? options.results[options.results.length - 1]
      chatCount++
      if (spec.ok) {
        return { ok: true, status: 200, response: new Response('{}') }
      }
      return { ok: false, status: spec.status ?? 429, kind: spec.kind ?? 'soft_rate', message: 'failed' }
    },
  } as unknown as UpstreamRuntime
  return { runtime, chatCalls: () => chatCount }
}

describe('shouldFailover：哪些失败值得换号', () => {
  it('限流值得换（下一个号可能就过了）', () => {
    expect(shouldFailover('soft_rate')).toBe(true)
  })

  it('额度耗尽值得换', () => {
    expect(shouldFailover('hard_credit')).toBe(true)
  })

  it('凭据失效值得换', () => {
    expect(shouldFailover('session_dead')).toBe(true)
  })

  it('服务端错误值得换', () => {
    expect(shouldFailover('server')).toBe(true)
  })

  it('client 不换（同一份请求体换谁都 400）', () => {
    expect(shouldFailover('client')).toBe(false)
  })

  it('model_busy 不换（模型级事实，换号拿到同一次繁忙）', () => {
    expect(shouldFailover('model_busy')).toBe(false)
  })

  it('model_queue 不换（换号拿到同一个队位）', () => {
    expect(shouldFailover('model_queue')).toBe(false)
  })

  it('channel_reject 不换（网关扫的是提示内容，每个号发同一份）', () => {
    expect(shouldFailover('channel_reject')).toBe(false)
  })
})

describe('chatWithFailover', () => {
  it('第一次成功时不换号', async () => {
    const { runtime, chatCalls } = fakeRuntime({ ids: ['a', 'b'], results: [{ ok: true }] })
    const { outcome, attempts } = await chatWithFailover({
      runtime, config: config(), body: '{}', signal: new AbortController().signal, logger, label: 'test',
    })
    expect(outcome.ok).toBe(true)
    expect(attempts).toBe(1)
    expect(chatCalls()).toBe(1)
  })

  it('池关闭时失败也不换号（用户钉死的账号是唯一答案）', async () => {
    const { runtime, chatCalls } = fakeRuntime({ ids: ['a', 'b'], results: [{ ok: false, kind: 'soft_rate' }, { ok: true }] })
    const { outcome } = await chatWithFailover({
      runtime, config: config({ poolEnabled: false }), body: '{}', signal: new AbortController().signal, logger, label: 'test',
    })
    expect(outcome.ok).toBe(false)
    // 关键断言：只发了一次真实请求。
    expect(chatCalls()).toBe(1)
  })

  it('池开启 + 限流时换到下一个账号并成功', async () => {
    const { runtime, chatCalls } = fakeRuntime({
      ids: ['a', 'b'],
      results: [{ ok: false, kind: 'soft_rate' }, { ok: true }],
    })
    const { outcome, attempts } = await chatWithFailover({
      runtime, config: config(), body: '{}', signal: new AbortController().signal, logger, label: 'test',
    })
    expect(outcome.ok).toBe(true)
    expect(attempts).toBe(2)
    expect(chatCalls()).toBe(2)
  })

  it('model_busy 时即使池开着也不换号（不白烧额度）', async () => {
    const { runtime, chatCalls } = fakeRuntime({
      ids: ['a', 'b'],
      results: [{ ok: false, kind: 'model_busy' }, { ok: true }],
    })
    const { outcome } = await chatWithFailover({
      runtime, config: config(), body: '{}', signal: new AbortController().signal, logger, label: 'test',
    })
    expect(outcome.ok).toBe(false)
    // 关键断言：没有因为「模型忙」去试第二个账号。
    expect(chatCalls()).toBe(1)
  })

  it('client 错误不换号', async () => {
    const { runtime, chatCalls } = fakeRuntime({
      ids: ['a', 'b'],
      results: [{ ok: false, kind: 'client', status: 400 }, { ok: true }],
    })
    await chatWithFailover({
      runtime, config: config(), body: '{}', signal: new AbortController().signal, logger, label: 'test',
    })
    expect(chatCalls()).toBe(1)
  })

  it('池内全部账号都会参与轮换（没有次数上限）', async () => {
    // 去掉上限之后，循环必须**单调收敛**：每个账号只试一次，池试完就停。
    // 所以 5 个账号全部失败时，应该恰好发出 5 次真实请求，不多不少。
    const ids = ['a', 'b', 'c', 'd', 'e']
    const results = Array.from({ length: 5 }, () => ({ ok: false, kind: 'soft_rate' }))
    const { runtime, chatCalls } = fakeRuntime({ ids, results })
    const { outcome, attempts } = await chatWithFailover({
      runtime,
      config: config(),
      body: '{}',
      signal: new AbortController().signal,
      logger,
      label: 'test',
    })
    expect(outcome.ok).toBe(false)
    expect(attempts).toBe(5)
    expect(chatCalls(), '每个账号各试一次，不多不少').toBe(5)
  })

  it('账号试完后不再重复试（防止无上限带来的无限循环）', async () => {
    // 这条是去掉上限后最危险的路径：若 credentialFor 在池试完后仍返回同一个
    // 账号，循环会永远转下去，而每一次都是真实计费。
    // 用一个「池里只有 2 个账号」的假 runtime 验证请求次数恰好停在 2。
    let calls = 0
    const runtime = {
      credentialFor: async (_account: unknown, tried: readonly string[]) => {
        const pool = ['a', 'b']
        const next = pool.find(id => !tried.includes(id))
        if (next === undefined) {
          // 与真实实现一致：池里没有候选时抛错，让循环终止。
          throw new Error(`池内所有可用的账号都试过了（${String(tried.length)} 个），仍然失败。`)
        }
        return { credential: { accessToken: 't', domain: 'd' }, accountId: next }
      },
      chat: async () => {
        calls++
        return { ok: false, status: 429, kind: 'soft_rate', message: 'limited' }
      },
    } as unknown as UpstreamRuntime

    const { outcome, attempts } = await chatWithFailover({
      runtime, config: config(), body: '{}', signal: new AbortController().signal, logger, label: 'test',
    })
    expect(outcome.ok).toBe(false)
    expect(attempts, '只试了池里的 2 个账号').toBe(2)
    expect(calls, '恰好 2 次真实请求，没有无限循环').toBe(2)
  })

  it('取不到凭据时立刻停，只试一次', async () => {
    let calls = 0
    const runtime = {
      credentialFor: async () => { calls++; throw new Error('没有账号') },
      chat: async () => { throw new Error('不该被调用') },
    } as unknown as UpstreamRuntime
    const { outcome, attempts } = await chatWithFailover({
      runtime, config: config(), body: '{}', signal: new AbortController().signal, logger, label: 'test',
    })
    expect(outcome.ok).toBe(false)
    expect((outcome as { kind: string }).kind).toBe('session_dead')
    expect(attempts).toBe(0)
    expect(calls).toBe(1)
  })

  it('客户端已断开时不再发请求', async () => {
    const controller = new AbortController()
    controller.abort()
    const { runtime, chatCalls } = fakeRuntime({ ids: ['a'], results: [{ ok: true }] })
    await chatWithFailover({
      runtime, config: config(), body: '{}', signal: controller.signal, logger, label: 'test',
    })
    expect(chatCalls()).toBe(0)
  })

  it('全部失败时返回最后一次的结果（保留真实原因）', async () => {
    const { runtime } = fakeRuntime({
      ids: ['a', 'b'],
      results: [
        { ok: false, kind: 'soft_rate', status: 429 },
        { ok: false, kind: 'server', status: 502 },
      ],
    })
    const { outcome } = await chatWithFailover({
      runtime, config: config(), body: '{}', signal: new AbortController().signal, logger, label: 'test',
    })
    expect(outcome.ok).toBe(false)
    expect((outcome as { kind: string }).kind).toBe('server')
  })
})

describe('hasImagePart', () => {
  it('识别 image_url', () => {
    expect(hasImagePart([{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'u' } }] }])).toBe(true)
  })

  it('纯文本返回 false', () => {
    expect(hasImagePart([{ role: 'user', content: 'hi' }])).toBe(false)
  })

  it('畸形输入不崩', () => {
    expect(hasImagePart(undefined)).toBe(false)
    expect(hasImagePart([null])).toBe(false)
  })
})

describe('换号时记住被限流的账号', () => {
  /**
   * 用户要求：「在自动换号的过程中会记住被限流的账号，根据限流时间的限制
   * 来决定是否加入自动切换中」。
   *
   * 之前换号成功就返回了，被限流的账号**什么也没记下**——下一条请求
   * 还会优先挑它，白白再撞一次限流。
   */
  it('换号时把失败账号的记录交给 recordFailure', async () => {
    const { runtime } = fakeRuntime({
      ids: ['a', 'b'],
      results: [{ ok: false, kind: 'soft_rate', status: 429 }, { ok: true }],
    })
    const recorded: Array<{ id: string, kind: string }> = []
    const result = await chatWithFailover({
      runtime, config: config(), body: '{}', signal: new AbortController().signal, logger, label: 'test',
      recordFailure: (accountId, outcome) => {
        if (!outcome.ok) recorded.push({ id: accountId, kind: outcome.kind })
      },
    })
    expect(result.outcome.ok).toBe(true)
    expect(recorded, '第一个账号限流后必须被记住').toEqual([{ id: 'a', kind: 'soft_rate' }])
  })

  it('模型忙不记到账号头上（那是模型的错）', async () => {
    const { runtime } = fakeRuntime({
      ids: ['a', 'b'],
      results: [{ ok: false, kind: 'model_busy', status: 429 }, { ok: true }],
    })
    const recorded: string[] = []
    await chatWithFailover({
      runtime, config: config(), body: '{}', signal: new AbortController().signal, logger, label: 'test',
      recordFailure: (accountId) => { recorded.push(accountId) },
    })
    expect(recorded, 'model_busy 不该把账号标成不可用').toEqual([])
  })

  it('请求内容问题也不记（policy_reject / channel_reject）', async () => {
    for (const kind of ['policy_reject', 'channel_reject', 'client']) {
      const { runtime } = fakeRuntime({ ids: ['a'], results: [{ ok: false, kind, status: 400 }] })
      const recorded: string[] = []
      await chatWithFailover({
        runtime, config: config(), body: '{}', signal: new AbortController().signal, logger, label: 'test',
        recordFailure: (accountId) => { recorded.push(accountId) },
      })
      expect(recorded, `${kind} 是请求的问题，不该记到账号上`).toEqual([])
    }
  })

  it('成功时不记任何失败', async () => {
    const { runtime } = fakeRuntime({ ids: ['a'], results: [{ ok: true }] })
    const recorded: string[] = []
    await chatWithFailover({
      runtime, config: config(), body: '{}', signal: new AbortController().signal, logger, label: 'test',
      recordFailure: (accountId) => { recorded.push(accountId) },
    })
    expect(recorded).toEqual([])
  })
})

describe('shouldRemember：只有账号级失败才记', () => {
  it('账号级的记', () => {
    for (const kind of ['soft_rate', 'hard_credit', 'account_restricted', 'session_dead']) {
      expect(shouldRemember(kind), `${kind} 应当被记住`).toBe(true)
    }
  })

  it('模型级 / 请求级 / 上游级的都不记', () => {
    for (const kind of ['model_busy', 'model_queue', 'policy_reject', 'channel_reject', 'client', 'server', 'unavailable']) {
      expect(shouldRemember(kind), `${kind} 不该被记住`).toBe(false)
    }
  })
})

describe('failureToProbeRecord：转成探测仓库的记录', () => {
  it('soft_rate → rate-limited，并带上恢复时间', () => {
    const record = failureToProbeRecord({
      ok: false, status: 429, kind: 'soft_rate', message: '频率限制',
      retryAtMs: 1_800_000_000_000, retrySource: 'upstream-message',
    })
    expect(record.outcome).toBe('rate-limited')
    expect(record.retryAtMs).toBe(1_800_000_000_000)
    expect(record.retrySource).toBe('upstream-message')
  })

  it('hard_credit → out-of-credit', () => {
    expect(failureToProbeRecord({ ok: false, status: 402, kind: 'hard_credit', message: '' }).outcome).toBe('out-of-credit')
  })

  it('没有恢复时间时不编一个', () => {
    const record = failureToProbeRecord({ ok: false, status: 429, kind: 'soft_rate', message: '' })
    expect(record.retryAtMs, '上游没说就不该有').toBeUndefined()
  })
})
