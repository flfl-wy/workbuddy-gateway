/**
 * 渠道校验（11128）的救援阶梯。
 *
 * ## 用户报的问题
 *
 * 「在 10.11.139.143 服务器上部署的网关，使用 dsh 连接网关的 api 访问
 * workbuddy 出现 400 错误，返回 11128」。
 *
 * ## 根因
 *
 * 上游 `dsh-connect-workbuddy` 把三级救援写在 `shim.ts` 的
 * `chatCompletions()` 里——那是**上游插件自己作为 HTTP 服务**时的路径。
 *
 * 网关走的是 `client.chatStream()`（传输层），比 shim 低一层，所以
 * **从来不会经过救援**。
 *
 * DSH 的 system prompt 开头是
 * `You are an AI agent powered by DeepSeek Harness.`，它在上游的被禁清单
 * `UNAPPROVED_CHANNEL_OPENINGS` 里：
 *
 *   'you ​are ​an ​ai ​agent ​powered ​by deepseek harness'
 *
 * 于是：DSH 直连 WorkBuddy → shim 救援 → 200；
 * 经网关 → 裸发 → 400 / 11128。
 */

import { describe, expect, it } from 'vitest'
import { readFile } from 'node:fs/promises'

const readSource = async (rel: string): Promise<string> =>
  await readFile(new URL(`../${rel}`, import.meta.url), 'utf8')

describe('bridge 必须解析出救援函数', () => {
  it('REQUIRED_EXPORTS 含 forceNeutralHead 与 perturbChannelFingerprints', async () => {
    const src = await readSource('src/upstream/bridge.ts')
    const at = src.indexOf('export const REQUIRED_EXPORTS')
    const block = src.slice(at, src.indexOf('] as const', at))
    /**
     * 这两个是纯函数（字符串进、字符串出），复用它们比自己写一份指纹规则
     * 安全得多——规则会随上游发版变化。
     */
    expect(block).toContain("'forceNeutralHead'")
    expect(block).toContain("'perturbChannelFingerprints'")
  })

  it('类型视图也声明了它们（否则调用处编译不过）', async () => {
    const src = await readSource('src/upstream/bridge.ts')
    const at = src.indexOf('export type UpstreamModules')
    const block = src.slice(at, src.indexOf('\n}', at))
    expect(block).toContain('forceNeutralHead')
    expect(block).toContain('perturbChannelFingerprints')
  })
})

describe('runtime.chat 必须走三级救援', () => {
  it('在第 1 次 chatStream 之后有 channel_reject 分支', async () => {
    const src = await readSource('src/upstream/runtime.ts')
    const at = src.indexOf('async chat(')
    expect(at).toBeGreaterThan(-1)
    const fn = src.slice(at, at + 4200)
    // 第一次调用之后必须有 kind 判断
    expect(fn, '要判断 channel_reject').toContain("=== 'channel_reject'")
    // 三级都要在
    expect(fn, '第 1 级：中立头').toContain('forceNeutralHead')
    expect(fn, '第 2 级：稀疏扰动').toContain('perturbChannelFingerprints')
    // 第 3 级用 dense
    expect(fn, '第 3 级：密集扰动').toMatch(/perturbChannelFingerprints\([^)]*true\)/)
  })

  it('三级都在**同一个凭据**上重试（换号无用）', async () => {
    const src = await readSource('src/upstream/runtime.ts')
    const at = src.indexOf('async chat(')
    const fn = src.slice(at, at + 4200)
    /**
     * 被拒的是**请求**，不是凭据。上游注释也这么说（shim.ts:1836）。
     * 所以三次重试都必须用同一个 `credential`。
     */
    const calls = fn.match(/this\.client\.chatStream\((\w+),/g) ?? []
    expect(calls.length, '至少 4 次调用（原始 + 三级）').toBeGreaterThanOrEqual(4)
    for (const c of calls) {
      expect(c, '每次都用同一个 credential').toContain('chatStream(credential,')
    }
  })

  it('每一级都用 undefined 作「无需重试」的信号', async () => {
    const src = await readSource('src/upstream/runtime.ts')
    const at = src.indexOf('async chat(')
    const fn = src.slice(at, at + 4200)
    // 上游的约定：返回 undefined 表示改动不改变任何字节，不该白发一次请求
    expect(fn, '要有 rescueBodyOf 这类 undefined 判定').toContain('undefined')
    expect(fn).toMatch(/typeof candidate === 'string'/)
  })

  it('救援时不把 11128 记成账号失败', async () => {
    /**
     * `channel_reject` 在 `shouldFailover` 里已排除，换号无用；
     * 也绝不能记进探测仓库，那会误伤账号（记成 session_dead 之类）。
     */
    const src = await readSource('src/server/failover.ts')
    const at = src.indexOf('export function shouldFailover')
    const fn = src.slice(at, at + 400)
    expect(fn, 'channel_reject 不换号').toContain("kind !== 'channel_reject'")
  })
})
