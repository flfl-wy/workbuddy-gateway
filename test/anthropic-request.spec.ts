/**
 * Anthropic 请求转换的单元测试。
 *
 * 重点覆盖**不对称的结构转换**——那是这一层唯一真正难的地方，也是如果写错
 * 会让 Agent 静默失能的地方（模型看到一堆 JSON 而不是工具结果，然后开始
 * 胡编一个答案，不报任何错）。
 *
 * @module workbuddy-agent-gateway/test/anthropic-request
 */

import { describe, expect, it } from 'vitest'
import {
  collapseParts,
  convertMessage,
  imageUrlOf,
  systemTextOf,
  toOpenAIRequest,
  toOpenAITool,
  toolChoiceOf,
  toolResultText,
  type AnthropicMessage,
  type AnthropicRequest,
} from '../src/anthropic/request.ts'

const base = (overrides: Partial<AnthropicRequest> = {}): AnthropicRequest => ({
  model: 'deepseek-v4.1-flash',
  max_tokens: 1024,
  messages: [{ role: 'user', content: 'hi' }],
  ...overrides,
})

describe('system 处理', () => {
  it('字符串 system 变成第一条 system 消息', () => {
    const out = toOpenAIRequest(base({ system: '你是助手' }))
    expect(out.messages[0]).toEqual({ role: 'system', content: '你是助手' })
  })

  it('text block 数组拼成一个字符串', () => {
    const out = toOpenAIRequest(base({ system: [{ type: 'text', text: 'A' }, { type: 'text', text: 'B' }] }))
    expect(out.messages[0]).toEqual({ role: 'system', content: 'AB' })
  })

  it('没有 system 时不添加 system 消息（把「补默认」留给上游唯一那处实现）', () => {
    const out = toOpenAIRequest(base())
    expect(out.messages.some(message => message.role === 'system')).toBe(false)
  })

  it('空字符串 system 不产生消息', () => {
    const out = toOpenAIRequest(base({ system: '' }))
    expect(out.messages.some(message => message.role === 'system')).toBe(false)
  })

  it('systemTextOf 对 undefined 返回 undefined', () => {
    expect(systemTextOf(undefined)).toBeUndefined()
  })

  /**
   * Claude Code 的计费标识行必须被丢弃，否则上游渠道校验直接 400 / 11128。
   * 依据是 2026-11 用真实请求体做的二分：只有删掉这一块才变 200。
   */
  it('丢弃 Claude Code 的 x-anthropic-billing-header 块', () => {
    const BILLING = 'x-anthropic-billing-header: cc_version=2.1.330.d01; cc_entrypoint=sdk-cli;'
    const out = toOpenAIRequest(
      base({ system: [{ type: 'text', text: BILLING }, { type: 'text', text: '你是助手' }] }),
    )
    expect(out.messages[0]).toEqual({ role: 'system', content: '你是助手' })
  })

  it('标识行前有空白也照样丢弃', () => {
    const BILLING = '  x-anthropic-billing-header: cc_version=2.1.330.d01; cc_entrypoint=cli;'
    expect(systemTextOf([{ type: 'text', text: BILLING }])).toBe('')
  })

  it('标识行是字符串形式时也丢弃', () => {
    expect(systemTextOf('x-anthropic-billing-header: cc_version=2.1.330.d01;')).toBe('')
  })

  it('丢弃标识行后只剩空 system 时不产生 system 消息', () => {
    const BILLING = 'x-anthropic-billing-header: cc_version=2.1.330.d01;'
    const out = toOpenAIRequest(base({ system: [{ type: 'text', text: BILLING }] }))
    expect(out.messages.some(message => message.role === 'system')).toBe(false)
  })

  it('普通 system 文本不受影响', () => {
    const out = toOpenAIRequest(base({ system: [{ type: 'text', text: 'x-anthropic 不是标识行' }] }))
    expect(out.messages[0]).toEqual({ role: 'system', content: 'x-anthropic 不是标识行' })
  })
})

describe('工具定义', () => {
  it('input_schema 改名为 parameters', () => {
    const tool = toOpenAITool({
      name: 'get_weather',
      description: '查天气',
      input_schema: { type: 'object', properties: { city: { type: 'string' } } },
    })
    expect(tool).toEqual({
      type: 'function',
      function: {
        name: 'get_weather',
        description: '查天气',
        parameters: { type: 'object', properties: { city: { type: 'string' } } },
      },
    })
  })

  it('没有 description 时不输出该字段（不写 undefined）', () => {
    const tool = toOpenAITool({ name: 'f', input_schema: { type: 'object' } })
    expect('description' in tool.function).toBe(false)
  })
})

describe('tool_choice 映射', () => {
  it('any → required', () => {
    expect(toolChoiceOf({ type: 'any' })).toBe('required')
  })

  it('tool → 指名 function', () => {
    expect(toolChoiceOf({ type: 'tool', name: 'get_weather' })).toEqual({ type: 'function', function: { name: 'get_weather' } })
  })

  it('none → none', () => {
    expect(toolChoiceOf({ type: 'none' })).toBe('none')
  })

  it('auto → auto', () => {
    expect(toolChoiceOf({ type: 'auto' })).toBe('auto')
  })

  it('未给时不输出（走上游默认）', () => {
    expect(toolChoiceOf(undefined)).toBeUndefined()
  })
})

describe('消息转换：基础', () => {
  it('字符串 content 直通', () => {
    expect(convertMessage({ role: 'user', content: 'hello' })).toEqual([{ role: 'user', content: 'hello' }])
  })

  it('单个 text block 降级成纯字符串', () => {
    const out = convertMessage({ role: 'user', content: [{ type: 'text', text: 'hello' }] })
    expect(out).toEqual([{ role: 'user', content: 'hello' }])
  })
})

describe('消息转换：assistant 的工具调用', () => {
  it('tool_use 的 input（object）序列化成 arguments（JSON 字符串）', () => {
    const out = convertMessage({
      role: 'assistant',
      content: [{ type: 'tool_use', id: 'toolu_1', name: 'get_weather', input: { city: '北京' } }],
    })
    expect(out).toHaveLength(1)
    expect(out[0].tool_calls).toEqual([{
      id: 'toolu_1',
      type: 'function',
      function: { name: 'get_weather', arguments: '{"city":"北京"}' },
    }])
  })

  it('只有工具调用时 content 为 null（OpenAI 规范）', () => {
    const out = convertMessage({
      role: 'assistant',
      content: [{ type: 'tool_use', id: 't', name: 'f', input: {} }],
    })
    expect(out[0].content).toBeNull()
  })

  it('正文 + 工具调用同时存在时都保留', () => {
    const out = convertMessage({
      role: 'assistant',
      content: [
        { type: 'text', text: '我来查一下' },
        { type: 'tool_use', id: 't', name: 'f', input: { a: 1 } },
      ],
    })
    expect(out[0].content).toBe('我来查一下')
    expect(out[0].tool_calls).toHaveLength(1)
  })

  it('thinking block 映射到 reasoning_content', () => {
    const out = convertMessage({
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: '先想一下' },
        { type: 'text', text: '答案' },
      ],
    })
    expect(out[0].reasoning_content).toBe('先想一下')
    expect(out[0].content).toBe('答案')
  })

  it('多个工具调用各自独立，顺序保持', () => {
    const out = convertMessage({
      role: 'assistant',
      content: [
        { type: 'tool_use', id: 'a', name: 'first', input: {} },
        { type: 'tool_use', id: 'b', name: 'second', input: {} },
      ],
    })
    expect(out[0].tool_calls?.map(call => call.function.name)).toEqual(['first', 'second'])
  })
})

describe('消息转换：user 的 tool_result（最不对称的一处）', () => {
  it('单个 tool_result 变成独立的 role:tool 消息', () => {
    const out = convertMessage({
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: '晴，25度' }],
    })
    expect(out).toEqual([{ role: 'tool', tool_call_id: 'toolu_1', content: '晴，25度' }])
  })

  it('多个 tool_result 拆成多条 role:tool 消息（不能合成一条）', () => {
    // 这是最容易写错的地方：Anthropic 允许一条 user 塞多个 tool_result，
    // 而 OpenAI 的 tool 消息一条只能对应一个 tool_call_id。
    const out = convertMessage({
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'a', content: '结果A' },
        { type: 'tool_result', tool_use_id: 'b', content: '结果B' },
      ],
    })
    expect(out).toHaveLength(2)
    expect(out[0]).toMatchObject({ role: 'tool', tool_call_id: 'a' })
    expect(out[1]).toMatchObject({ role: 'tool', tool_call_id: 'b' })
  })

  it('tool_result 与用户追问同时存在时，工具结果在前、追问在后', () => {
    const out = convertMessage({
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'a', content: '25度' },
        { type: 'text', text: '那明天呢？' },
      ],
    })
    expect(out).toHaveLength(2)
    expect(out[0].role).toBe('tool')
    expect(out[1]).toEqual({ role: 'user', content: '那明天呢？' })
  })

  it('tool_result 的 block 数组内容被拍平成文本', () => {
    expect(toolResultText({
      type: 'tool_result',
      tool_use_id: 'a',
      content: [{ type: 'text', text: '第一行' }, { type: 'text', text: '第二行' }],
    })).toBe('第一行\n第二行')
  })

  it('无内容的 tool_result 产出空字符串，而不是 undefined', () => {
    expect(toolResultText({ type: 'tool_result', tool_use_id: 'a' })).toBe('')
  })

  it('错误结果有占位文案（不能变成空字符串，模型会以为成功了）', () => {
    expect(toolResultText({ type: 'tool_result', tool_use_id: 'a', is_error: true })).toContain('错误')
  })
})

describe('图片转换', () => {
  it('base64 源转成 data URL', () => {
    expect(imageUrlOf({
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data: 'AAAA' },
    })).toBe('data:image/png;base64,AAAA')
  })

  it('url 源直通', () => {
    expect(imageUrlOf({ type: 'image', source: { type: 'url', url: 'https://x/y.png' } })).toBe('https://x/y.png')
  })

  it('图片进入 content parts', () => {
    const out = convertMessage({
      role: 'user',
      content: [
        { type: 'text', text: '这是什么' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'BBBB' } },
      ],
    })
    const parts = out[0].content
    expect(Array.isArray(parts)).toBe(true)
    expect((parts as Array<{ type: string }>).some(part => part.type === 'image_url')).toBe(true)
  })
})

describe('collapseParts', () => {
  it('单 text part 降级成字符串', () => {
    expect(collapseParts([{ type: 'text', text: 'x' }])).toBe('x')
  })

  it('多 part 保留数组', () => {
    const parts = [{ type: 'text' as const, text: 'x' }, { type: 'image_url' as const, image_url: { url: 'u' } }]
    expect(Array.isArray(collapseParts(parts))).toBe(true)
  })
})

describe('顶层参数', () => {
  it('max_tokens / temperature / top_p / stop_sequences 正确映射', () => {
    const out = toOpenAIRequest(base({
      max_tokens: 512, temperature: 0.7, top_p: 0.9, stop_sequences: ['STOP'],
    }))
    expect(out.max_tokens).toBe(512)
    expect(out.temperature).toBe(0.7)
    expect(out.top_p).toBe(0.9)
    expect(out.stop).toEqual(['STOP'])
  })

  it('发出去的请求永远是 stream:true（上游只支持流式）', () => {
    expect(toOpenAIRequest(base({ stream: false })).stream).toBe(true)
    expect(toOpenAIRequest(base({ stream: true })).stream).toBe(true)
  })

  it('top_k 与 metadata 被丢弃（OpenAI 协议没有等价物）', () => {
    const out = toOpenAIRequest(base({ top_k: 40, metadata: { user_id: 'x' } }))
    expect('top_k' in out).toBe(false)
    expect('metadata' in out).toBe(false)
  })
})

describe('多轮对话的完整性', () => {
  it('完整的「用户→工具调用→工具结果→助理回答」链路结构正确', () => {
    const request = base({
      system: '你是助手',
      messages: [
        { role: 'user', content: '北京天气？' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'call_1', name: 'get_weather', input: { city: '北京' } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: '晴 25度' }] },
        { role: 'assistant', content: '北京晴，25 度。' },
      ] as AnthropicMessage[],
    })
    const out = toOpenAIRequest(request)
    expect(out.messages.map(message => message.role)).toEqual(['system', 'user', 'assistant', 'tool', 'assistant'])
    expect(out.messages[2].tool_calls?.[0].id).toBe('call_1')
    expect(out.messages[3].tool_call_id).toBe('call_1')
  })
})
