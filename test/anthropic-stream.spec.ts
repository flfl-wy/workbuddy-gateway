/**
 * Anthropic 流式事件与响应转换的测试。
 *
 * 这一层的失败模式特别隐蔽：事件序列错了，客户端**不会报错**，它只是显示
 * 空白、或者丢工具调用。所以测试必须断言**完整的事件序列**，而不是只看
 * 「有没有输出」。
 *
 * @module workbuddy-agent-gateway/test/anthropic-stream
 */

import { describe, expect, it } from 'vitest'
import { StreamTranslator } from '../src/anthropic/stream.ts'
import { parseArguments, stopReasonOf, toAnthropicMessage, usageOf } from '../src/anthropic/respond.ts'
import type { Aggregated } from '../src/openai/sse.ts'

/** 从事件序列里只取 type，便于断言生命周期。 */
function typesOf(events: Array<Record<string, unknown>>): string[] {
  return events.map(event => String(event.type))
}

describe('StreamTranslator：生命周期', () => {
  it('第一个 chunk 触发 message_start，且只触发一次', () => {
    const translator = new StreamTranslator('m')
    const first = translator.onChunk({ choices: [{ delta: { content: 'a' } }] })
    const second = translator.onChunk({ choices: [{ delta: { content: 'b' } }] })
    expect(typesOf(first)[0]).toBe('message_start')
    expect(typesOf(second)).not.toContain('message_start')
  })

  it('完整生命周期的顺序正确', () => {
    const translator = new StreamTranslator('m')
    const events = [
      ...translator.onChunk({ choices: [{ delta: { content: '你好' } }] }),
      ...translator.finish(),
    ]
    expect(typesOf(events)).toEqual([
      'message_start',
      'content_block_start',
      'content_block_delta',
      'content_block_stop',
      'message_delta',
      'message_stop',
    ])
  })

  it('finish() 幂等：重复调用不再产生事件', () => {
    const translator = new StreamTranslator('m')
    translator.onChunk({ choices: [{ delta: { content: 'x' } }] })
    expect(translator.finish().length).toBeGreaterThan(0)
    expect(translator.finish()).toEqual([])
  })

  it('一个 chunk 都没来时，finish() 仍给出合法的空消息', () => {
    const translator = new StreamTranslator('m')
    const events = translator.finish()
    expect(typesOf(events)).toEqual(['message_start', 'message_delta', 'message_stop'])
  })

  it('message_start 里带 model 与 input_tokens', () => {
    const translator = new StreamTranslator('deepseek-v4.1-flash')
    const events = translator.onChunk({ usage: { prompt_tokens: 42 }, choices: [{ delta: { content: 'x' } }] })
    const start = events.find(event => event.type === 'message_start')
    const message = (start as { message: Record<string, unknown> }).message
    expect(message.model).toBe('deepseek-v4.1-flash')
    expect((message.usage as Record<string, unknown>).input_tokens).toBe(42)
  })
})

describe('StreamTranslator：块的边界推断', () => {
  it('连续的正文增量不会重复开块', () => {
    const translator = new StreamTranslator('m')
    const events = [
      ...translator.onChunk({ choices: [{ delta: { content: 'a' } }] }),
      ...translator.onChunk({ choices: [{ delta: { content: 'b' } }] }),
      ...translator.onChunk({ choices: [{ delta: { content: 'c' } }] }),
    ]
    expect(typesOf(events).filter(type => type === 'content_block_start')).toHaveLength(1)
    expect(typesOf(events).filter(type => type === 'content_block_delta')).toHaveLength(3)
  })

  it('thinking → text 时关掉旧块、开新块', () => {
    // 这是上游最常见的形状：先一堆 reasoning_content，然后开始写 content。
    const translator = new StreamTranslator('m')
    const events = [
      ...translator.onChunk({ choices: [{ delta: { reasoning_content: '想一想' } }] }),
      ...translator.onChunk({ choices: [{ delta: { content: '答案' } }] }),
    ]
    expect(typesOf(events)).toEqual([
      'message_start',
      'content_block_start',   // thinking 块（index 0）
      'content_block_delta',
      'content_block_stop',    // 关掉 thinking
      'content_block_start',   // text 块（index 1）
      'content_block_delta',
    ])
    const starts = events.filter(event => event.type === 'content_block_start')
    expect((starts[0] as { index: number }).index).toBe(0)
    expect((starts[1] as { index: number }).index).toBe(1)
  })

  it('块的 index 单调递增', () => {
    const translator = new StreamTranslator('m')
    const events = [
      ...translator.onChunk({ choices: [{ delta: { reasoning_content: 'a' } }] }),
      ...translator.onChunk({ choices: [{ delta: { content: 'b' } }] }),
      ...translator.onChunk({ choices: [{ delta: { tool_calls: [{ index: 0, id: 't', function: { name: 'f', arguments: '{}' } }] } }] }),
    ]
    const indices = events.filter(event => event.type === 'content_block_start').map(event => (event as { index: number }).index)
    expect(indices).toEqual([0, 1, 2])
  })
})

describe('StreamTranslator：工具调用', () => {
  it('第一帧开 tool_use 块，带 id 与 name', () => {
    const translator = new StreamTranslator('m')
    const events = translator.onChunk({
      choices: [{ delta: { tool_calls: [{ index: 0, id: 'toolu_x', function: { name: 'get_weather', arguments: '' } }] } }],
    })
    const start = events.find(event => event.type === 'content_block_start')
    const block = (start as { content_block: Record<string, unknown> }).content_block
    expect(block.type).toBe('tool_use')
    expect(block.id).toBe('toolu_x')
    expect(block.name).toBe('get_weather')
    // SDK 0.123.0 要求 caller 必填，缺失会被判为非法 Message。
    expect(block.caller).toEqual({ type: 'direct' })
  })

  it('参数分片走 input_json_delta，且保证是原始分片（不解析）', () => {
    const translator = new StreamTranslator('m')
    const events = translator.onChunk({
      choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"city"' } }] } }],
    })
    const delta = events.find(event => event.type === 'content_block_delta')
    const payload = (delta as { delta: Record<string, unknown> }).delta
    expect(payload.type).toBe('input_json_delta')
    // 分片本身是不完整的 JSON；解析它必然失败，所以必须原样透传。
    expect(payload.partial_json).toBe('{"city"')
  })

  it('同一 index 的多个分片累积在同一个块上', () => {
    const translator = new StreamTranslator('m')
    const first = translator.onChunk({
      choices: [{ delta: { tool_calls: [{ index: 0, id: 't', function: { name: 'f', arguments: '{"a"' } }] } }],
    })
    const second = translator.onChunk({
      choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: ':1}' } }] } }],
    })
    expect(first.filter(event => event.type === 'content_block_start')).toHaveLength(1)
    expect(second.filter(event => event.type === 'content_block_start')).toHaveLength(0)
    const delta = second.find(event => event.type === 'content_block_delta')
    expect((delta as { index: number }).index).toBe((first.find(event => event.type === 'content_block_start') as { index: number }).index)
  })

  it('两个不同 index 各开一个块', () => {
    const translator = new StreamTranslator('m')
    const events = translator.onChunk({
      choices: [{
        delta: {
          tool_calls: [
            { index: 0, id: 'a', function: { name: 'first', arguments: '{}' } },
            { index: 1, id: 'b', function: { name: 'second', arguments: '{}' } },
          ],
        },
      }],
    })
    const starts = events.filter(event => event.type === 'content_block_start')
    expect(starts).toHaveLength(2)
  })

  it('有工具调用时 stop_reason 收敛为 tool_use（即使 finish_reason 是 stop）', () => {
    const translator = new StreamTranslator('m')
    translator.onChunk({
      choices: [{ delta: { tool_calls: [{ index: 0, id: 't', function: { name: 'f', arguments: '{}' } }] }, finish_reason: 'stop' }],
    })
    const events = translator.finish()
    const delta = events.find(event => event.type === 'message_delta')
    expect((delta as { delta: Record<string, unknown> }).delta.stop_reason).toBe('tool_use')
  })

  it('缺 id 时生成一个，不让空 id 流到客户端', () => {
    const translator = new StreamTranslator('m')
    const events = translator.onChunk({
      choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'f', arguments: '{}' } }] } }],
    })
    const start = events.find(event => event.type === 'content_block_start')
    const id = (start as { content_block: Record<string, unknown> }).content_block.id
    expect(typeof id).toBe('string')
    expect(id).not.toBe('')
  })
})

describe('StreamTranslator：finish_reason 映射', () => {
  it.each([
    ['length', 'max_tokens'],
    ['stop', 'end_turn'],
    ['content_filter', 'refusal'],
  ])('%s → %s', (finishReason, expected) => {
    const translator = new StreamTranslator('m')
    translator.onChunk({ choices: [{ delta: { content: 'x' }, finish_reason: finishReason }] })
    const events = translator.finish()
    const delta = events.find(event => event.type === 'message_delta')
    expect((delta as { delta: Record<string, unknown> }).delta.stop_reason).toBe(expected)
  })
})

describe('respond：非流式', () => {
  const aggregated = (overrides: Partial<Aggregated> = {}): Aggregated => ({
    id: 'abc123', model: 'deepseek-v4.1-flash', created: 1,
    content: '你好', reasoning: '', finishReason: 'stop', toolCalls: [],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, credit: 0 },
    ...overrides,
  })

  it('基本响应结构正确', () => {
    const message = toAnthropicMessage(aggregated(), 'fallback')
    expect(message.type).toBe('message')
    expect(message.role).toBe('assistant')
    expect(message.id.startsWith('msg_')).toBe(true)
    expect(message.content).toEqual([{ type: 'text', text: '你好' }])
    expect(message.stop_reason).toBe('end_turn')
  })

  it('usage 的四个字段都在（缺字段会让客户端算错上下文）', () => {
    const message = toAnthropicMessage(aggregated(), 'm')
    expect(message.usage).toHaveProperty('input_tokens')
    expect(message.usage).toHaveProperty('output_tokens')
    expect(message.usage).toHaveProperty('cache_creation_input_tokens')
    expect(message.usage).toHaveProperty('cache_read_input_tokens')
    expect(message.usage.input_tokens).toBe(10)
    expect(message.usage.output_tokens).toBe(5)
  })

  it('input_tokens 必须**减去**缓存（Anthropic 规范：三个字段互不重叠）', () => {
    /**
     * ## 这条曾经是反的
     *
     * 原来的断言是「`input_tokens` 包含缓存部分，不减 `cache_read`，
     * 否则客户端会低估占用」——那是**当时基于直觉的决定**，没有对照规范验证。
     *
     * ## 实测证明它错了
     *
     * 用户报「两个协议同一句话，token 差近一倍」。查下去发现：
     *
     * | provider | input | total |
     * | --- | --- | --- |
     * | 客户端 A (OpenAI) | 1552 | 35792 |
     * | sdf (Anthropic) | 35766 | **70006** |
     *
     * 同一次对话、同样的缓存命中数（34176）。因为 Anthropic 侧
     * `input_tokens` 报了全量（含缓存），客户端再加上 `cache_read`
     * 就是两倍。
     *
     * Anthropic 规范明确：`input_tokens + cache_read_input_tokens +
     * cache_creation_input_tokens` = 全部输入，三者不重叠。
     *
     * 所以 100 的全部输入里有 80 是缓存命中，新增输入就是 20。
     */
    const { usage } = usageOf(aggregated({
      usage: { prompt_tokens: 100, completion_tokens: 10, cache_read_input_tokens: 80 },
    }))
    expect(usage.input_tokens, '新增输入 = 全部 − 缓存').toBe(20)
    expect(usage.cache_read_input_tokens).toBe(80)
    // 客户端把两个数相加，能还原出全部输入。
    expect((usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0), '加起来要等于全部输入').toBe(100)
  })

  it('没有缓存时 input_tokens 就是全量', () => {
    const { usage } = usageOf(aggregated({
      usage: { prompt_tokens: 100, completion_tokens: 10 },
    }))
    expect(usage.input_tokens).toBe(100)
    expect(usage.cache_read_input_tokens).toBeNull()
  })

  it('命中数异常大于总数时不给出负数', () => {
    const { usage } = usageOf(aggregated({
      usage: { prompt_tokens: 100, completion_tokens: 10, prompt_cache_hit_tokens: 150 },
    }))
    expect(usage.input_tokens, '下界取 0').toBe(0)
  })

  it('thinking 在正文之前（与 Anthropic 自己的顺序一致）', () => {
    const message = toAnthropicMessage(aggregated({ reasoning: '先想一想' }), 'm')
    expect(message.content[0].type).toBe('thinking')
    expect(message.content[1].type).toBe('text')
  })

  it('工具调用的 input 是 object 而不是 JSON 字符串', () => {
    const message = toAnthropicMessage(aggregated({
      content: '', finishReason: 'tool_calls',
      toolCalls: [{ id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"北京"}' } }],
    }), 'm')
    const block = message.content.find(entry => entry.type === 'tool_use')
    expect(block).toBeDefined()
    expect((block as { input: unknown }).input).toEqual({ city: '北京' })
    expect((block as { caller: unknown }).caller).toEqual({ type: 'direct' })
  })

  it('有工具调用时 stop_reason 是 tool_use', () => {
    const message = toAnthropicMessage(aggregated({
      toolCalls: [{ id: 'c', type: 'function', function: { name: 'f', arguments: '{}' } }],
    }), 'm')
    expect(message.stop_reason).toBe('tool_use')
  })

  it('完全空的回答也给一个 text block（空数组会让客户端崩）', () => {
    const message = toAnthropicMessage(aggregated({ content: '', reasoning: '' }), 'm')
    expect(message.content).toEqual([{ type: 'text', text: '' }])
  })

  it('credit 透传（上游的积分读数）', () => {
    const message = toAnthropicMessage(aggregated(), 'm')
    expect(message.credit).toBe(0)
  })

  it('坏 JSON 参数退化成空对象而不是抛错', () => {
    expect(parseArguments('{not json')).toEqual({})
    expect(parseArguments('')).toEqual({})
    expect(parseArguments('{"a":1}')).toEqual({ a: 1 })
  })

  it.each([
    ['tool_calls', 'tool_use'],
    ['length', 'max_tokens'],
    ['stop', 'end_turn'],
    ['content_filter', 'refusal'],
    ['未知值', 'end_turn'],
  ])('stopReasonOf(%s) = %s', (input, expected) => {
    expect(stopReasonOf(input)).toBe(expected)
  })
})

describe('流式 usage：input_tokens 也要减去缓存', () => {
  /**
   * 非流式路径（`respond.ts` 的 `usageOf`）已经有行为测试，
   * 流式路径（`stream.ts` 的 `anthropicUsage`）之前只有源码字符串断言
   * ——把「不减缓存」的 bug 改回去，测试不会红。
   *
   * 这里补真正调用 translator 的行为断言。
   */
  it('带缓存命中时 input_tokens = 全部 − 缓存', () => {
    const translator = new StreamTranslator('m')
    // 上游的 usage 帧（OpenAI 形状：prompt_tokens 含缓存）
    translator.onChunk({
      choices: [{ delta: { content: '好' } }],
      usage: { prompt_tokens: 100, completion_tokens: 10, prompt_cache_hit_tokens: 80 },
    })
    const events = translator.finish()
    const delta = events.find(e => e.type === 'message_delta') as
      | { usage?: Record<string, unknown> }
      | undefined
    expect(delta?.usage?.input_tokens, '新增输入 = 100 − 80').toBe(20)
    expect(delta?.usage?.cache_read_input_tokens).toBe(80)
  })

  it('无缓存时 input_tokens 是全量', () => {
    const translator = new StreamTranslator('m')
    translator.onChunk({
      choices: [{ delta: { content: '好' } }],
      usage: { prompt_tokens: 100, completion_tokens: 10 },
    })
    const events = translator.finish()
    const delta = events.find(e => e.type === 'message_delta') as
      | { usage?: Record<string, unknown> }
      | undefined
    expect(delta?.usage?.input_tokens).toBe(100)
    expect(delta?.usage?.cache_read_input_tokens).toBeNull()
  })

  it('命中数异常大于总数时下界取 0', () => {
    const translator = new StreamTranslator('m')
    translator.onChunk({
      choices: [{ delta: { content: '好' } }],
      usage: { prompt_tokens: 100, completion_tokens: 10, prompt_cache_hit_tokens: 150 },
    })
    const events = translator.finish()
    const delta = events.find(e => e.type === 'message_delta') as
      | { usage?: Record<string, unknown> }
      | undefined
    expect(delta?.usage?.input_tokens).toBe(0)
  })
})
