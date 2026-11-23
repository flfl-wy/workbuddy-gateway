/**
 * Anthropic 协议与 OpenAI 协议的**行为一致性**。
 *
 * 用户报的三处不一致：
 * 1. 「消耗的 token 没有统计」——流式路径不记账
 * 2. 「思考等级传到网关好像没起作用」——`thinking` 字段根本没被解析
 * 3. 「在 Agent 端暂停操作，上游没有显示日志」——见文件末尾的说明
 *
 * 前两个已修，这里是防回归。
 */

import { describe, expect, it } from 'vitest'
import { readFile } from 'node:fs/promises'
import { thinkingToEffort } from '../src/anthropic/request.ts'

describe('Anthropic 流式路径必须记账', () => {
  it('streamAsAnthropic 接收 spend 参数并逐帧记录', async () => {
    const source = await readFile(new URL('../src/anthropic/routes.ts', import.meta.url), 'utf8')
    const at = source.indexOf('async function streamAsAnthropic(')
    expect(at).toBeGreaterThan(-1)
    const fn = source.slice(at, source.indexOf('\nexport ', at + 10) === -1
      ? source.length
      : source.indexOf('\nexport ', at + 10))
    /**
     * 之前这里既没有 `spend` 参数、也没有任何 record 调用——DSH 默认走流式，
     * 所以用 Anthropic 协议接入时页面上的「当日消耗」永远是 0。
     */
    expect(fn, '必须接收 spend').toContain('spend?')
    expect(fn, '必须有 record 调用').toContain('spend?.record(')
    // 记账字段要与 OpenAI 侧一致（不能只记 credit）。
    expect(fn).toContain('inputTokens')
    expect(fn).toContain('outputTokens')
    expect(fn).toContain('thinkingTokens')
    expect(fn).toContain('cacheHitTokens')
  })

  it('调用处把 spend 传进 streamAsAnthropic', async () => {
    const source = await readFile(new URL('../src/anthropic/routes.ts', import.meta.url), 'utf8')
    expect(source).toMatch(/streamAsAnthropic\([^)]*spend\s*\)/)
  })

  it('translator 在收到 usage 帧时回调（记账的数据来源）', async () => {
    const source = await readFile(new URL('../src/anthropic/stream.ts', import.meta.url), 'utf8')
    expect(source).toContain('this.onUsage?.(frame.usage')
  })
})

describe('thinking → reasoning_effort 映射', () => {
  it('disabled → off', () => {
    expect(thinkingToEffort({ type: 'disabled' }, 1000, ['low', 'high', 'max'])).toBe('off')
  })

  it('没传 thinking → 不注入（网关不替客户端决定档位）', () => {
    expect(thinkingToEffort(undefined, 1000, ['low', 'high', 'max'])).toBeUndefined()
  })

  it('enabled 但没有 budget → 不注入（不猜）', () => {
    expect(thinkingToEffort({ type: 'enabled' }, 1000, ['low', 'high', 'max'])).toBeUndefined()
    expect(thinkingToEffort({ type: 'enabled', budget_tokens: 0 }, 1000, ['low', 'high', 'max'])).toBeUndefined()
  })

  it('按预算占 max_tokens 的比例映射档位', () => {
    const options = ['low', 'high', 'max']
    // 预算 < 1/4 → low
    expect(thinkingToEffort({ type: 'enabled', budget_tokens: 100 }, 1000, options)).toBe('low')
    // 1/4 ~ 3/4 → high
    expect(thinkingToEffort({ type: 'enabled', budget_tokens: 400 }, 1000, options)).toBe('high')
    expect(thinkingToEffort({ type: 'enabled', budget_tokens: 700 }, 1000, options)).toBe('high')
    // > 3/4 → max
    expect(thinkingToEffort({ type: 'enabled', budget_tokens: 900 }, 1000, options)).toBe('max')
  })

  it('模型不支持目标档位时退回它能用的', () => {
    // 只有 high/xhigh 的模型（如 deepseek-v4-pro），要 low 时退回 high。
    expect(thinkingToEffort({ type: 'enabled', budget_tokens: 100 }, 1000, ['high', 'xhigh'])).toBe('high')
    // 要 max 但列表里没有 → 用它声明的最高档。
    expect(thinkingToEffort({ type: 'enabled', budget_tokens: 900 }, 1000, ['low', 'high'])).toBe('high')
  })

  it('没有 supportedEfforts 时直接用目标档位', () => {
    expect(thinkingToEffort({ type: 'enabled', budget_tokens: 900 }, 1000, undefined)).toBe('max')
  })
})

describe('AnthropicRequest 类型包含 thinking', () => {
  it('类型定义里有 thinking 字段', async () => {
    const source = await readFile(new URL('../src/anthropic/request.ts', import.meta.url), 'utf8')
    expect(source).toMatch(/thinking\?:\s*\{/)
    expect(source).toContain("'enabled' | 'disabled'")
    expect(source).toContain('budget_tokens')
  })

  it('路由真的调用了 thinkingToEffort（不是摆设）', async () => {
    const source = await readFile(new URL('../src/anthropic/routes.ts', import.meta.url), 'utf8')
    const code = source
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n').map(l => l.trim())
      .filter(l => !l.startsWith('//'))
      .join('\n')
    expect(code).toContain('thinkingToEffort(')
    expect(code).toContain('reasoning_effort')
  })
})

describe('缓存命中字段名：上游用 prompt_cache_hit_tokens', () => {
  /**
   * 用户报「DSH 客户端缓存命中率一直显示 0%」。
   *
   * ## 根因
   *
   * WorkBuddy 的上游是 OpenAI 形状，它报的缓存字段是
   * `prompt_cache_hit_tokens`；Anthropic 专有的
   * `cache_read_input_tokens` **上游从来不给**（实测恒为 0）。
   *
   * 网关两条路径（非流式 `respond.ts` 的 `usageOf`、流式 `stream.ts` 的
   * `anthropicUsage`）之前都直接读 `cache_read_input_tokens`，于是
   * 永远输出 0 —— DSH 侧算出的命中率恒为 0%，而网关自己的账本
   * （读的是 `prompt_cache_hit_tokens`）显示有命中。
   *
   * 实测（同一段长 system 提示词连发两次，直连上游）：
   * ```
   * 第 1 次: cache_read_input_tokens=0,   prompt_cache_hit_tokens=0
   * 第 2 次: cache_read_input_tokens=0,   prompt_cache_hit_tokens=1024
   * ```
   */
  it('非流式：usageOf 从 prompt_cache_hit_tokens 取命中数', async () => {
    const { usageOf } = await import('../src/anthropic/respond.ts')
    const result = usageOf({
      id: 'x', model: 'm', content: '', finishReason: 'stop', toolCalls: [], reasoning: '',
      usage: { prompt_tokens: 1214, completion_tokens: 5, prompt_cache_hit_tokens: 1024 },
    } as never)
    expect(result.usage.cache_read_input_tokens, '必须映射成 cache_read_input_tokens').toBe(1024)
  })

  it('非流式：无命中时输出 null（不是 0——0 与「没数据」在 Anthropic 里含义不同）', async () => {
    const { usageOf } = await import('../src/anthropic/respond.ts')
    const result = usageOf({
      id: 'x', model: 'm', content: '', finishReason: 'stop', toolCalls: [], reasoning: '',
      usage: { prompt_tokens: 100, completion_tokens: 5 },
    } as never)
    expect(result.usage.cache_read_input_tokens).toBeNull()
  })

  it('非流式：Anthropic 原生字段有值时优先用它', async () => {
    const { usageOf } = await import('../src/anthropic/respond.ts')
    const result = usageOf({
      id: 'x', model: 'm', content: '', finishReason: 'stop', toolCalls: [], reasoning: '',
      usage: { prompt_tokens: 100, completion_tokens: 5, cache_read_input_tokens: 77, prompt_cache_hit_tokens: 999 },
    } as never)
    expect(result.usage.cache_read_input_tokens, '原生字段更权威').toBe(77)
  })

  it('流式：anthropicUsage 同样读 prompt_cache_hit_tokens', async () => {
    const source = await readFile(new URL('../src/anthropic/stream.ts', import.meta.url), 'utf8')
    const at = source.indexOf('private anthropicUsage(')
    expect(at, '应当有 anthropicUsage').toBeGreaterThan(-1)
    const fn = source.slice(at, source.indexOf('\n  }', at))
    expect(fn, '必须读上游的字段名').toContain('prompt_cache_hit_tokens')
  })

  it('两条路径都不再单独依赖 cache_read_input_tokens（那是永远 0 的）', async () => {
    for (const file of ['../src/anthropic/respond.ts', '../src/anthropic/stream.ts']) {
      const source = await readFile(new URL(file, import.meta.url), 'utf8')
      const code = source
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .split('\n').map(l => l.trim())
        .filter(l => !l.startsWith('//'))
        .join('\n')
      // 只要出现 cache_read_input_tokens，附近就必须也有 prompt_cache_hit_tokens。
      if (code.includes('cache_read_input_tokens')) {
        expect(code, `${file} 必须同时考虑上游字段名`).toContain('prompt_cache_hit_tokens')
      }
    }
  })
})

describe('OpenAI 侧也透出缓存与思考字段（两协议对齐）', () => {
  /**
   * 用户要求「给 OpenAI 侧也补上缓存字段」。
   *
   * 背景：网关之前把 `prompt_tokens_details` 整个裁掉，所以 OpenAI 协议下
   * 客户端**拿不到缓存命中数**——它只是「不显示」，而 Anthropic 侧因为填了
   * 0 而「显示 0%」，两者观感不同但都是缺数据。
   *
   * 上游其实一直在报：
   * ```
   * prompt_tokens_details: { cached_tokens: 1024 }
   * completion_tokens_details: { reasoning_tokens: 109 }
   * ```
   */
  it('normalizeUsage 保留 cached_tokens', async () => {
    const { normalizeUsage } = await import('../src/openai/sse.ts')
    const out = normalizeUsage({
      prompt_tokens: 1214, completion_tokens: 1, total_tokens: 1215,
      prompt_tokens_details: { cached_tokens: 1024, audio_tokens: 0 },
    })
    expect(out.prompt_tokens_details).toEqual({ cached_tokens: 1024 })
  })

  it('normalizeUsage 保留 reasoning_tokens', async () => {
    const { normalizeUsage } = await import('../src/openai/sse.ts')
    const out = normalizeUsage({
      prompt_tokens: 43, completion_tokens: 443, total_tokens: 486,
      completion_tokens_details: { reasoning_tokens: 109 },
    })
    expect(out.completion_tokens_details).toEqual({ reasoning_tokens: 109 })
  })

  it('流式与非流式共用 normalizeUsage（避免两处白名单漂移）', async () => {
    const source = await readFile(new URL('../src/openai/routes.ts', import.meta.url), 'utf8')
    const at = source.indexOf('export function rebuildChunk(')
    const fn = source.slice(at, source.indexOf('\nexport ', at + 10) === -1
      ? source.length
      : source.indexOf('\nexport ', at + 10))
    /**
     * 之前这里手写四个字段、`sse.ts` 的 normalizeUsage 另写一份。
     * 补缓存字段时只改一处就会漏另一处——流式与非流式不一致，
     * 而这种差异极难发现。
     */
    expect(fn, '应当复用 normalizeUsage').toContain('normalizeUsage(usage)')
    expect(fn, '不该再手写字段白名单').not.toContain('prompt_tokens ===')
  })
})
