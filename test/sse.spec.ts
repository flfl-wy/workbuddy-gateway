/**
 * SSE 解析与聚合的单元测试。
 *
 * 这些是全纯函数，所以能覆盖真实缺陷而不碰网络。每一条都对应一个实测到或
 * 真实存在的失败模式，不是凑覆盖率。
 *
 * @module workbuddy-agent-gateway/test/sse
 */

import { describe, expect, it } from 'vitest'
import { aggregateFrames, normalizeUsage, parseLine, splitLines, toChatCompletion } from '../src/openai/sse.ts'

describe('splitLines', () => {
  it('把不完整的尾行留在缓冲区，不丢字符', () => {
    const { lines, rest } = splitLines('a\nb\npart')
    expect(lines).toEqual(['a', 'b'])
    expect(rest).toBe('part')
  })

  it('一个 trailing 换行不会产生空行', () => {
    const { lines, rest } = splitLines('a\n')
    expect(lines).toEqual(['a'])
    expect(rest).toBe('')
  })
})

describe('parseLine', () => {
  it('识别 [DONE]', () => {
    expect(parseLine('data: [DONE]')).toEqual({ kind: 'done' })
  })

  it('丢弃注释行与 event: 行（上游不发这些，OpenAI 流里也没有）', () => {
    expect(parseLine(': keep-alive').kind).toBe('ignore')
    expect(parseLine('event: message').kind).toBe('ignore')
    expect(parseLine('').kind).toBe('ignore')
  })

  it('丢弃无法解析的载荷而不是抛错', () => {
    // 一个解析失败就中断整条流，是这类实现最常见的自伤方式。
    expect(parseLine('data: {not json').kind).toBe('ignore')
    expect(parseLine('data: 123').kind).toBe('ignore')
    expect(parseLine('data: []').kind).toBe('ignore')
  })

  it('解析正常的 chunk', () => {
    const frame = parseLine('data: {"id":"x","choices":[]}')
    expect(frame.kind).toBe('chunk')
  })
})

describe('aggregateFrames', () => {
  it('拼接 content 分片', () => {
    const result = aggregateFrames([
      { id: 'a', model: 'm', created: 1, choices: [{ delta: { content: '你' } }] },
      { choices: [{ delta: { content: '好' } }] },
    ])
    expect(result.content).toBe('你好')
    expect(result.id).toBe('a')
    expect(result.model).toBe('m')
  })

  it('按 index 合并同一次工具调用的分片（不能变成两条）', () => {
    // 上游把一个 tool_call 拆在多帧里：第一帧给 id 与 name，后续帧给 arguments
    // 的分片。按数组追加会让一次调用变成多条，这是最容易写错的一处。
    const result = aggregateFrames([
      { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"city"' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: ':"北京"}' } }] } }] },
    ])
    expect(result.toolCalls).toHaveLength(1)
    expect(result.toolCalls[0].id).toBe('call_1')
    expect(result.toolCalls[0].function.name).toBe('get_weather')
    expect(result.toolCalls[0].function.arguments).toBe('{"city":"北京"}')
  })

  it('两个不同 index 的工具调用各自独立、按 index 排序', () => {
    const result = aggregateFrames([
      { choices: [{ delta: { tool_calls: [{ index: 1, id: 'b', function: { name: 'second', arguments: '{}' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, id: 'a', function: { name: 'first', arguments: '{}' } }] } }] },
    ])
    expect(result.toolCalls.map(call => call.function.name)).toEqual(['first', 'second'])
  })

  it('保留 reasoning_content（上游把思考放这里，非标准但有用）', () => {
    const result = aggregateFrames([
      { choices: [{ delta: { reasoning_content: '先想一想' } }] },
      { choices: [{ delta: { content: '答案' } }] },
    ])
    expect(result.reasoning).toBe('先想一想')
    expect(result.content).toBe('答案')
  })

  it('缺 finish_reason 时回落到 stop（不返回空字符串）', () => {
    const result = aggregateFrames([{ choices: [{ delta: { content: 'x' } }] }])
    expect(result.finishReason).toBe('stop')
  })

  it('忽略空 choices 与畸形帧', () => {
    const result = aggregateFrames([
      { choices: [] },
      { choices: 'nope' as unknown as unknown[] },
      { choices: [{ delta: { content: 'ok' } }] },
    ])
    expect(result.content).toBe('ok')
  })
})

describe('toChatCompletion', () => {
  it('纯工具调用时 content 为 null（OpenAI 规范如此）', () => {
    const out = toChatCompletion({
      id: 'x', model: 'm', created: 1, content: '', reasoning: '', finishReason: 'tool_calls',
      toolCalls: [{ id: 'c', type: 'function', function: { name: 'f', arguments: '{}' } }],
    })
    const message = (out.choices as Array<{ message: Record<string, unknown> }>)[0].message
    expect(message.content).toBeNull()
    expect(Array.isArray(message.tool_calls)).toBe(true)
  })

  it('text 可用时 content 保留文本', () => {
    const out = toChatCompletion({
      id: 'x', model: 'm', created: 1, content: 'hi', reasoning: '', finishReason: 'stop', toolCalls: [],
    })
    const message = (out.choices as Array<{ message: Record<string, unknown> }>)[0].message
    expect(message.content).toBe('hi')
  })

  it('保留规范三数 + credit，剥掉上游的非标准字段', () => {
    const normalized = normalizeUsage({
      prompt_tokens: 1, completion_tokens: 2, total_tokens: 3, credit: 0,
      prompt_cache_hit_tokens: 9, quota: { x: 1 },
    })
    // `prompt_cache_hit_tokens` / `quota` 这类非标准字段不透给客户端
    // （网关记账时读原始帧，见 recordUsageFrom）。
    expect(normalized).toEqual({ prompt_tokens: 1, completion_tokens: 2, total_tokens: 3, credit: 0 })
  })

  it('保留 prompt_tokens_details.cached_tokens（缓存命中率的唯一标准来源）', () => {
    /**
     * 用户报「OpenAI 协议下客户端看不到缓存命中率」。
     *
     * 上游其实一直在报 `prompt_tokens_details.cached_tokens`（实测 1024），
     * 而这里把整个 details 裁掉，客户端拿不到、命中率无从显示。
     */
    const normalized = normalizeUsage({
      prompt_tokens: 1207, completion_tokens: 1, total_tokens: 1208, credit: 0.01,
      prompt_tokens_details: { cached_tokens: 1024, audio_tokens: 0, reasoning_tokens: 0 },
    })
    expect(normalized.prompt_tokens_details).toEqual({ cached_tokens: 1024 })
  })

  it('保留 completion_tokens_details.reasoning_tokens（思考 token）', () => {
    const normalized = normalizeUsage({
      prompt_tokens: 10, completion_tokens: 20, total_tokens: 30,
      completion_tokens_details: { reasoning_tokens: 33, audio_tokens: 0 },
    })
    expect(normalized.completion_tokens_details).toEqual({ reasoning_tokens: 33 })
  })

  it('思考 token 也能从非标准字段取（两个来源等价）', () => {
    const normalized = normalizeUsage({
      prompt_tokens: 10, completion_tokens: 20, total_tokens: 30,
      completion_thinking_tokens: 55,
    })
    expect(normalized.completion_tokens_details).toEqual({ reasoning_tokens: 55 })
  })

  it('全为 0 的 details 不出现（不制造无信息量的空对象）', () => {
    const normalized = normalizeUsage({
      prompt_tokens: 10, completion_tokens: 20, total_tokens: 30,
      prompt_tokens_details: { cached_tokens: 0 },
      completion_tokens_details: { reasoning_tokens: 0 },
    })
    // cached_tokens: 0 是有效信息（确实没命中），保留。
    expect(normalized.prompt_tokens_details).toEqual({ cached_tokens: 0 })
    // reasoning_tokens: 0 无信息量，省掉。
    expect(normalized.completion_tokens_details).toBeUndefined()
  })
})
