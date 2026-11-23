/**
 * `UpstreamRuntime.accounts()` 的 id 正确性。
 *
 * ## 这条测试来自一个真实缺陷
 *
 * 曾经用 `workbuddyAccountId(entry)` 去算账号 id。那个函数读的是 **credential**
 * （`uin` / `uid` / `nickname`），而 `accounts()` 返回的是**视图对象**
 * （`id` / `accountName` / `domain` / `source` / `tokenExpiresAtMs` / `filePath`），
 * 里面没有 uin/uid/nickname。
 *
 * 后果：稳定值永远落到 `'unknown'`，**19 个账号塌缩成同一个 id**。症状是
 * 「池里只有一个账号、换号永远换不动」，而且**不报任何错**——它看起来只是
 * 「池排序没生效」。
 *
 * 上游的 `accounts()` 已经算好了 `id`，正确做法是直接用它。
 *
 * @module workbuddy-agent-gateway/test/runtime-accounts
 */

import { describe, expect, it } from 'vitest'
import { UpstreamRuntime } from '../src/upstream/runtime.ts'
import type { BridgeResult } from '../src/upstream/bridge.ts'

/**
 * 造一个假 runtime：`store.accounts()` 返回带 `id` 的视图对象，
 * 同时提供一个"会塌缩"的 `workbuddyAccountId`——后者正是曾经被误用的那个。
 */
function makeRuntime(entries: Array<Record<string, unknown>>): UpstreamRuntime {
  const modules = {
    WorkBuddyCredentialStore: class {
      async accounts(): Promise<unknown[]> { return entries }
      async credentialFor(): Promise<unknown> { return { accessToken: 't', domain: 'd' } }
      async resolve(): Promise<unknown> { return { accessToken: 't', domain: 'd' } }
    },
    WorkBuddyCatalog: class {},
    WorkBuddyUpstreamClient: class { constructor() {} },
    // 与上游同形：读 credential 的 uin/uid/nickname，视图对象里一个都没有。
    workbuddyAccountId: (credential: Record<string, unknown>) => {
      const stable = credential.uin ?? credential.uid ?? credential.nickname ?? 'unknown'
      return `hash-${String(stable)}`
    },
    nativeModalityOf: () => 'unknown',
  }
  const bridge = { modules, root: '', version: 'test', chunk: '', aliasCount: 0 } as unknown as BridgeResult
  return new UpstreamRuntime({ bridge, region: 'cn', upstreamConfig: { channelPerturbation: 'failure', keepPromptLast: false, usageIdentity: false, stableConversationId: false, probeModel: '' } })
}

describe('accounts() 的 id', () => {
  it('直接使用上游已算好的 id，不重算', async () => {
    const runtime = makeRuntime([
      { id: 'aaaaaaaaaaaaaaaaaaaaaaaa', accountName: '账号A', domain: 'www.workbuddy.cn' },
    ])
    const accounts = await runtime.accounts()
    expect(accounts[0].id).toBe('aaaaaaaaaaaaaaaaaaaaaaaa')
  })

  it('多个账号得到多个不同 id（这正是曾经塌缩成同一个的地方）', async () => {
    const runtime = makeRuntime([
      { id: 'id-one', accountName: '账号A' },
      { id: 'id-two', accountName: '账号B' },
      { id: 'id-three', accountName: '账号C' },
    ])
    const accounts = await runtime.accounts()
    const ids = accounts.map(entry => entry.id)
    expect(new Set(ids).size).toBe(3)
    // 反面断言：绝不能是同一个塌缩值。
    expect(ids).not.toEqual(['hash-unknown', 'hash-unknown', 'hash-unknown'])
  })

  it('名字缺失时给出占位，而不是 undefined', async () => {
    const runtime = makeRuntime([{ id: 'x' }])
    const accounts = await runtime.accounts()
    expect(accounts[0].name).toBe('(未命名账号)')
  })

  it('domain 缺失时是空字符串', async () => {
    const runtime = makeRuntime([{ id: 'x' }])
    expect((await runtime.accounts())[0].domain).toBe('')
  })

  it('带上过期时间', async () => {
    const runtime = makeRuntime([{ id: 'x', tokenExpiresAtMs: 12345 }])
    expect((await runtime.accounts())[0].expiresAtMs).toBe(12345)
  })
})
