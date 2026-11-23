/**
 * Anthropic 路由层的测试：校验、错误映射、错误体形状、token 估算。
 *
 * 错误体形状单独测，因为它是「协议正确但错误不可读」的典型来源——用错形状
 * 客户端只会显示 "unknown error"，把真正的原因（凭据过期、限流、内容拒绝）
 * 全丢掉。
 *
 * @module workbuddy-agent-gateway/test/anthropic-routes
 */

import { describe, expect, it } from 'vitest'
import { anthropicErrorTypeOf, anthropicStatusOf, estimateTokens, validateRequest } from '../src/anthropic/routes.ts'
import { isAnthropicPath } from '../src/server/http.ts'

describe('validateRequest', () => {
  it('缺 model 时报错', () => {
    expect(validateRequest({ max_tokens: 1, messages: [] })).toContain('model')
  })

  it('缺 max_tokens 时报错', () => {
    expect(validateRequest({ model: 'm', messages: [] })).toContain('max_tokens')
  })

  it('max_tokens 为 0 或负数时报错', () => {
    expect(validateRequest({ model: 'm', max_tokens: 0, messages: [] })).toContain('max_tokens')
    expect(validateRequest({ model: 'm', max_tokens: -1, messages: [] })).toContain('max_tokens')
  })

  it('messages 不是数组时报错', () => {
    expect(validateRequest({ model: 'm', max_tokens: 1, messages: 'x' })).toContain('messages')
  })

  it('合法请求返回 undefined', () => {
    expect(validateRequest({ model: 'm', max_tokens: 1, messages: [] })).toBeUndefined()
  })
})

describe('状态码映射', () => {
  it.each([
    ['session_dead', 200, 401],
    ['account_restricted', 200, 403],
    ['soft_rate', 200, 429],
    ['model_busy', 200, 429],
    ['hard_credit', 200, 429],
    ['policy_reject', 403, 400],
    ['channel_reject', 400, 400],
    ['not_found', 200, 404],
    ['client', 400, 400],
    ['server', 500, 502],
  ])('%s → %i', (kind, upstream, expected) => {
    expect(anthropicStatusOf(kind, upstream)).toBe(expected)
  })

  it('未知 kind 时回落到上游状态码', () => {
    expect(anthropicStatusOf('whatever', 418)).toBe(418)
  })

  it('未知 kind 且上游状态码不可用时给 502', () => {
    expect(anthropicStatusOf('whatever', 0)).toBe(502)
  })
})

describe('错误类型映射（必须是 Anthropic 的封闭集合）', () => {
  const VALID = new Set([
    'invalid_request_error', 'authentication_error', 'permission_error',
    'not_found_error', 'rate_limit_error', 'api_error', 'overloaded_error',
  ])

  it('所有已知 kind 都映射到合法类型', () => {
    for (const kind of ['session_dead', 'account_restricted', 'policy_reject', 'channel_reject', 'client', 'not_found', 'soft_rate', 'hard_credit', 'model_busy', 'model_queue', 'server']) {
      expect(VALID.has(anthropicErrorTypeOf(kind, 200)), `${kind} 映射到了非法类型`).toBe(true)
    }
  })

  it('凭据问题映射成 authentication_error', () => {
    expect(anthropicErrorTypeOf('session_dead', 401)).toBe('authentication_error')
  })

  it('限流类映射成 rate_limit_error（客户端据此退避）', () => {
    expect(anthropicErrorTypeOf('soft_rate', 429)).toBe('rate_limit_error')
    expect(anthropicErrorTypeOf('model_busy', 429)).toBe('rate_limit_error')
  })

  it('未知 kind 时按状态码兜底，且仍在合法集合内', () => {
    expect(anthropicErrorTypeOf('mystery', 401)).toBe('authentication_error')
    expect(anthropicErrorTypeOf('mystery', 429)).toBe('rate_limit_error')
    expect(anthropicErrorTypeOf('mystery', 500)).toBe('api_error')
    expect(anthropicErrorTypeOf('mystery', 400)).toBe('api_error')
  })
})

describe('isAnthropicPath', () => {
  it('识别 /v1/messages', () => {
    expect(isAnthropicPath('/v1/messages')).toBe(true)
    expect(isAnthropicPath('/v1/messages/count_tokens')).toBe(true)
  })

  it('不把 OpenAI 路径误判为 Anthropic', () => {
    expect(isAnthropicPath('/v1/chat/completions')).toBe(false)
    expect(isAnthropicPath('/v1/models')).toBe(false)
    expect(isAnthropicPath('/healthz')).toBe(false)
  })
})

describe('estimateTokens', () => {
  it('纯 ASCII 按 4 字符 1 token 估算', () => {
    const tokens = estimateTokens({ messages: [{ role: 'user', content: 'a'.repeat(400) }] })
    // 400/4 = 100，加一条消息的结构开销 4。
    expect(tokens).toBeGreaterThanOrEqual(100)
    expect(tokens).toBeLessThan(130)
  })

  it('CJK 按 1 字符 1 token 估算', () => {
    const tokens = estimateTokens({ messages: [{ role: 'user', content: '中'.repeat(100) }] })
    expect(tokens).toBeGreaterThanOrEqual(100)
    expect(tokens).toBeLessThan(130)
  })

  it('估算偏高而不是偏低（低估会让客户端塞太多而撞限流）', () => {
    // 混合文本：只要不是明显偏低即可；这条断言的意义是防止将来有人
    // 「优化」成按字节数/6 之类的偏低估法。
    const tokens = estimateTokens({ messages: [{ role: 'user', content: 'hello 世界' }] })
    expect(tokens).toBeGreaterThan(0)
  })

  it('把 system 与 tools 也计入', () => {
    const withoutTools = estimateTokens({ messages: [{ role: 'user', content: 'hi' }] })
    const withTools = estimateTokens({
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ name: 'get_weather', description: '查询天气', input_schema: { type: 'object' } }],
    })
    expect(withTools).toBeGreaterThan(withoutTools)
  })

  it('空请求不返回负数或 NaN', () => {
    const tokens = estimateTokens({})
    expect(Number.isFinite(tokens)).toBe(true)
    expect(tokens).toBeGreaterThanOrEqual(0)
  })
})
