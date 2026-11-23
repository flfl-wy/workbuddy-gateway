/**
 * 鉴权与来源限制的单元测试。
 *
 * 这些东西一旦写错，后果不是「功能不可用」而是「积分被别人花掉」，所以每一条
 * 都要有反例。
 *
 * @module workbuddy-agent-gateway/test/auth
 */

import { describe, expect, it } from 'vitest'
import type { IncomingMessage } from 'node:http'
import { ipMatches, normalizeIp, secureEquals, sourceAddressOf, sourceAllowed, tokenOf, tokenOk } from '../src/server/auth.ts'
import type { AuthConfig } from '../src/config/types.ts'

/** 造一个只带指定头的假请求。 */
function fakeRequest(headers: Record<string, string>, remoteAddress?: string): IncomingMessage {
  return {
    headers,
    socket: { remoteAddress },
  } as unknown as IncomingMessage
}

const baseAuth = (overrides: Partial<AuthConfig> = {}): AuthConfig => ({
  token: 'a'.repeat(32),
  allowIps: [],
  trustProxy: false,
  ...overrides,
})

describe('secureEquals', () => {
  it('相等返回 true', () => {
    expect(secureEquals('abc', 'abc')).toBe(true)
  })

  it('长度不同返回 false（不抛 timingSafeEqual 的异常）', () => {
    expect(secureEquals('abc', 'abcd')).toBe(false)
  })

  it('内容不同返回 false', () => {
    expect(secureEquals('abc', 'abd')).toBe(false)
  })
})

describe('tokenOf', () => {
  it('接受 Authorization: Bearer', () => {
    expect(tokenOf(fakeRequest({ authorization: 'Bearer abc123' }))).toBe('abc123')
  })

  it('大小写不敏感地识别 bearer 前缀', () => {
    expect(tokenOf(fakeRequest({ authorization: 'bearer abc123' }))).toBe('abc123')
  })

  it('接受 x-api-key（Anthropic SDK 的默认写法）', () => {
    expect(tokenOf(fakeRequest({ 'x-api-key': 'abc123' }))).toBe('abc123')
  })

  it('都没有时返回 undefined', () => {
    expect(tokenOf(fakeRequest({}))).toBeUndefined()
  })
})

describe('tokenOk', () => {
  it('正确 token 通过', () => {
    expect(tokenOk(fakeRequest({ authorization: `Bearer ${'a'.repeat(32)}` }), baseAuth())).toBe(true)
  })

  it('缺失 token 不通过', () => {
    expect(tokenOk(fakeRequest({}), baseAuth())).toBe(false)
  })

  it('空 token 不通过（不能因为「没配」就放行）', () => {
    expect(tokenOk(fakeRequest({ authorization: 'Bearer ' }), baseAuth())).toBe(false)
  })
})

describe('ipMatches', () => {
  it('精确匹配 IPv4', () => {
    expect(ipMatches('192.168.1.5', '192.168.1.5')).toBe(true)
    expect(ipMatches('192.168.1.5', '192.168.1.6')).toBe(false)
  })

  it('CIDR 匹配 IPv4', () => {
    expect(ipMatches('192.168.1.0/24', '192.168.1.200')).toBe(true)
    expect(ipMatches('192.168.1.0/24', '192.168.2.1')).toBe(false)
  })

  it('/32 等价于精确匹配，/0 匹配全部', () => {
    expect(ipMatches('10.0.0.1/32', '10.0.0.1')).toBe(true)
    expect(ipMatches('10.0.0.1/32', '10.0.0.2')).toBe(false)
    expect(ipMatches('0.0.0.0/0', '8.8.8.8')).toBe(true)
  })

  it('IPv6 的 CIDR 明确不匹配（不支持就不假装支持）', () => {
    expect(ipMatches('::1/128', '::1')).toBe(false)
  })

  it('空规则不匹配任何地址', () => {
    expect(ipMatches('', '127.0.0.1')).toBe(false)
  })
})

describe('normalizeIp', () => {
  it('把 IPv4-mapped IPv6 归一成 IPv4', () => {
    expect(normalizeIp('::ffff:127.0.0.1')).toBe('127.0.0.1')
  })

  it('普通地址原样返回', () => {
    expect(normalizeIp('10.0.0.1')).toBe('10.0.0.1')
  })
})

describe('sourceAddressOf / sourceAllowed', () => {
  it('默认用 socket 地址', () => {
    expect(sourceAddressOf(fakeRequest({}, '127.0.0.1'), baseAuth())).toBe('127.0.0.1')
  })

  it('trustProxy=false 时忽略 X-Forwarded-For（可伪造，默认不信）', () => {
    const req = fakeRequest({ 'x-forwarded-for': '1.2.3.4' }, '127.0.0.1')
    expect(sourceAddressOf(req, baseAuth({ trustProxy: false }))).toBe('127.0.0.1')
  })

  it('trustProxy=true 时取 X-Forwarded-For 的最左一项（客户端自己声明的那个）', () => {
    const req = fakeRequest({ 'x-forwarded-for': '1.2.3.4, 10.0.0.1' }, '127.0.0.1')
    expect(sourceAddressOf(req, baseAuth({ trustProxy: true }))).toBe('1.2.3.4')
  })

  it('allowIps 为空时不限制', () => {
    expect(sourceAllowed(fakeRequest({}, '8.8.8.8'), baseAuth())).toBe(true)
  })

  it('allowIps 命中时放行', () => {
    const req = fakeRequest({}, '192.168.1.5')
    expect(sourceAllowed(req, baseAuth({ allowIps: ['192.168.1.0/24'] }))).toBe(true)
  })

  it('allowIps 未命中时拒绝', () => {
    const req = fakeRequest({}, '8.8.8.8')
    expect(sourceAllowed(req, baseAuth({ allowIps: ['192.168.1.0/24'] }))).toBe(false)
  })

  it('拿不到来源地址时拒绝（不给「未知」开口子）', () => {
    expect(sourceAllowed(fakeRequest({}, undefined), baseAuth({ allowIps: ['10.0.0.0/8'] }))).toBe(false)
  })
})
