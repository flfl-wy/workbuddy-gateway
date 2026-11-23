/**
 * 探测消耗的 token 必须进账本。
 *
 * ## 用户报的问题
 *
 * 「探测模型消耗的 token 好像没有统计到当日消耗中」——这是真的。
 *
 * 原来 `probeOne` 只从 SSE 里用正则抓 `"credit":`（`creditOfStream`），
 * token 字段全丢了；记账处也只传 `{ credit }`。于是：
 *
 * - 「当日消耗积分」**含**探测
 * - 「当日消耗 Token」**不含**探测
 *
 * 两个数口径不一致，而且 Token 明显偏小（每次探测约 25k 输入 token）。
 */

import { describe, expect, it } from 'vitest'
import { usageOfStream, creditOfStream } from '../src/server/probe-model.ts'

/** 造一段与上游同形状的 SSE。 */
function sse(usage: Record<string, unknown>): string {
  return [
    'data: {"id":"x","choices":[{"delta":{"content":"好"}}]}',
    '',
    `data: ${JSON.stringify({ id: 'x', choices: [], usage })}`,
    '',
    'data: [DONE]',
    '',
  ].join('\n')
}

describe('usageOfStream：完整解析探测用量', () => {
  it('取出输入 / 输出 / 思考 / 缓存命中', () => {
    const usage = usageOfStream(sse({
      prompt_tokens: 25023,
      completion_tokens: 12,
      completion_thinking_tokens: 5,
      prompt_cache_hit_tokens: 20000,
      credit: 0.72,
    }))
    expect(usage.inputTokens).toBe(25023)
    expect(usage.outputTokens).toBe(12)
    expect(usage.thinkingTokens).toBe(5)
    expect(usage.cacheHitTokens).toBe(20000)
    expect(usage.credit).toBe(0.72)
  })

  it('思考 token 也能从标准位置取（completion_tokens_details）', () => {
    const usage = usageOfStream(sse({
      prompt_tokens: 100,
      completion_tokens: 50,
      completion_tokens_details: { reasoning_tokens: 33 },
    }))
    expect(usage.thinkingTokens).toBe(33)
  })

  it('缓存命中也能从 prompt_tokens_details.cached_tokens 取', () => {
    const usage = usageOfStream(sse({
      prompt_tokens: 100,
      prompt_tokens_details: { cached_tokens: 60 },
    }))
    expect(usage.cacheHitTokens).toBe(60)
  })

  it('没有 usage 时返回空对象，不抛错', () => {
    expect(usageOfStream('data: {"choices":[{"delta":{"content":"x"}}]}\n\ndata: [DONE]\n')).toEqual({})
    expect(usageOfStream('')).toEqual({})
  })

  it('畸形 JSON 被跳过，不影响其它行', () => {
    const text = [
      'data: {broken json',
      `data: ${JSON.stringify({ usage: { prompt_tokens: 7 } })}`,
      'data: [DONE]',
    ].join('\n')
    expect(usageOfStream(text).inputTokens).toBe(7)
  })

  it('负值 / 非数字被忽略（不记脏数据）', () => {
    const usage = usageOfStream(sse({ prompt_tokens: -5, completion_tokens: 'x' }))
    expect(usage.inputTokens).toBeUndefined()
    expect(usage.outputTokens).toBeUndefined()
  })

  it('creditOfStream 仍可用（判定免费模型用）', () => {
    expect(creditOfStream('data: {"usage":{"credit":0.72}}\n')).toBe(0.72)
    expect(creditOfStream('no usage')).toBeUndefined()
  })
})

describe('探测路径把 token 记进账本', () => {
  it('routes.ts 的探测记账包含 token 字段', async () => {
    const { readFile } = await import('node:fs/promises')
    const source = await readFile(new URL('../src/admin/routes.ts', import.meta.url), 'utf8')
    /**
     * 找探测那段记账。它必须在 summarize 之前、probeRepo.setMany 之后。
     */
    const at = source.indexOf('deps.probeRepo.setMany(results)')
    expect(at).toBeGreaterThan(-1)
    const block = source.slice(at, at + 900)
    expect(block, '记账必须包含 inputTokens').toContain('inputTokens:')
    expect(block, '记账必须包含 outputTokens').toContain('outputTokens:')
    expect(block, '记账必须包含 thinkingTokens').toContain('thinkingTokens:')
    expect(block, '记账必须包含 cacheHitTokens').toContain('cacheHitTokens:')
    // 不能退回「只记 credit」
    expect(block, '不该只有 credit').not.toMatch(/record\(\{\s*credit:\s*[^,}]+\s*\}\)/)
  })

  it('probeOne 会填充 token 字段', async () => {
    const { readFile } = await import('node:fs/promises')
    const source = await readFile(new URL('../src/server/probe-model.ts', import.meta.url), 'utf8')
    const at = source.indexOf('const usage = answer.ok ? usageOfStream(body)')
    expect(at, 'probeOne 必须调用 usageOfStream').toBeGreaterThan(-1)
    const block = source.slice(at, at + 1200)
    for (const field of ['inputTokens', 'outputTokens', 'thinkingTokens', 'cacheHitTokens']) {
      expect(block, `返回值必须带 ${field}`).toContain(field)
    }
  })

  it('ProbeResult 类型声明了这些字段', async () => {
    const { readFile } = await import('node:fs/promises')
    const source = await readFile(new URL('../src/server/probe-model.ts', import.meta.url), 'utf8')
    const at = source.indexOf('export interface ProbeResult')
    const block = source.slice(at, source.indexOf('}', at))
    for (const field of ['inputTokens', 'outputTokens', 'thinkingTokens', 'cacheHitTokens']) {
      expect(block, `ProbeResult 应有 ${field}`).toContain(field)
    }
  })
})

describe('探测记账传真实请求次数', () => {
  /**
   * 「探测 18 个账号花了 0.9 积分，但请求只有一次」——requests 必须显式传。
   */
  it('记账调用带 requests: targets.length', async () => {
    const { readFile } = await import('node:fs/promises')
    const source = await readFile(new URL('../src/admin/routes.ts', import.meta.url), 'utf8')
    const at = source.indexOf('deps.probeRepo.setMany(results)')
    expect(at).toBeGreaterThan(-1)
    const block = source.slice(at, at + 1200)
    expect(block, '必须显式传请求次数').toContain('requests: targets.length')
  })

  it('用 targets.length 而不是成功数（失败的请求也真实发生）', async () => {
    const { readFile } = await import('node:fs/promises')
    const source = await readFile(new URL('../src/admin/routes.ts', import.meta.url), 'utf8')
    const at = source.indexOf('deps.probeRepo.setMany(results)')
    const block = source.slice(at, at + 1200)
    // 不该只数 outcome === 'ok' 的
    expect(block, '不能只记成功的').not.toMatch(/requests:\s*\w*[Ss]uccess/)
  })
})
