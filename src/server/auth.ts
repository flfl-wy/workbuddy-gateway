/**
 * 入站鉴权。
 *
 * ## 与上游 shim 的区别（这是刻意的，不是遗漏）
 *
 * 上游 shim 的 bearer 是**进程内随机 secret**，因为它只服务本进程里的 pi-ai，
 * 且绝不能把真 token 交给第三方。网关的位置不同：它的调用方是**别人写的
 * Agent 程序**，拿不到随机值，所以必须有一个**长期、可配置、可撤销**的 token。
 *
 * 代价要说清楚：一个写在配置文件里的 token 比随机 secret 弱——它会进进程
 * 环境、可能被日志带出。所以这里额外做三件事：
 *
 * 1. **常数时间比对**，避免按字节泄漏。
 * 2. **空 token 拒绝启动**，而不是「空时放行」——那是最常见的自伤写法。
 * 3. **来源 IP 白名单**（可选），让一个泄漏的 token 在局域网里也受限。
 *
 * @module workbuddy-agent-gateway/server/auth
 */

import { timingSafeEqual } from 'node:crypto'
import { isIP } from 'node:net'
import type { IncomingMessage } from 'node:http'
import type { AuthConfig } from '../config/types.ts'

/** 常数时间比较两个字符串。长度不同直接 false（长度本身不是秘密）。 */
export function secureEquals(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8')
  const right = Buffer.from(b, 'utf8')
  if (left.length !== right.length) return false
  return timingSafeEqual(left, right)
}

/**
 * 取出请求携带的 token。
 *
 * 同时接受两种写法，因为它们在实际生态里都很常见：
 * - `Authorization: Bearer <token>`（OpenAI / Anthropic SDK 的默认）
 * - `x-api-key: <token>`（Anthropic SDK 的默认）
 */
export function tokenOf(req: IncomingMessage): string | undefined {
  const auth = req.headers.authorization
  if (typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')) {
    return auth.slice(7).trim()
  }
  const apiKey = req.headers['x-api-key']
  if (typeof apiKey === 'string' && apiKey !== '') return apiKey.trim()
  return undefined
}

/** 校验 token。 */
export function tokenOk(req: IncomingMessage, config: AuthConfig): boolean {
  const provided = tokenOf(req)
  if (provided === undefined || provided === '') return false
  return secureEquals(provided, config.token)
}

/**
 * 一条 IP / CIDR 规则是否匹配某地址。
 *
 * 只支持 IPv4 与完整 IPv6 字面量的精确匹配 + IPv4 的 CIDR：网关的用途是
 * 「同机 / 同一局域网」，不需要一张完整的路由表，而半吊子的前缀匹配
 * （例如把 `1.2.3.4/8` 当成字符串前缀）比不支持更危险。
 */
export function ipMatches(rule: string, address: string): boolean {
  const trimmed = rule.trim()
  if (trimmed === '') return false
  if (!trimmed.includes('/')) return normalizeIp(trimmed) === normalizeIp(address)

  const [base, bitsRaw] = trimmed.split('/')
  const bits = Number(bitsRaw)
  if (!Number.isInteger(bits)) return false
  if (isIP(base) === 4 && isIP(address) === 4 && bits >= 0 && bits <= 32) {
    const mask = bits === 0 ? 0 : (0xFFFFFFFF << (32 - bits)) >>> 0
    return (ipv4ToInt(base) & mask) === (ipv4ToInt(address) & mask)
  }
  // IPv6 的 CIDR 需要 128 位位运算；网关不提供，明确拒绝而不是近似。
  return false
}

/**
 * 判断来源是否被允许。
 *
 * `allowIps` 为空 = 不限制。
 *
 * **代理头只在 `trustProxy` 为真时读**，因为 `X-Forwarded-For` 完全可伪造；
 * 默认不信，才能让「没配反向代理」的部署有一个安全的默认值。
 */
export function sourceAllowed(req: IncomingMessage, config: AuthConfig): boolean {
  if (config.allowIps.length === 0) return true
  const address = sourceAddressOf(req, config)
  if (address === undefined) return false
  return config.allowIps.some(rule => ipMatches(rule, address))
}

/**
 * 请求的真实来源地址。
 *
 * 注意 `X-Forwarded-For` 是一个**列表**（客户端, 代理1, 代理2 …），只有最左边
 * 那一个是客户端自己声明的；当 `trustProxy` 为真时取最左边，与主流做法一致。
 */
export function sourceAddressOf(req: IncomingMessage, config: AuthConfig): string | undefined {
  if (config.trustProxy) {
    const forwarded = req.headers['x-forwarded-for']
    if (typeof forwarded === 'string' && forwarded !== '') {
      const first = forwarded.split(',')[0]?.trim()
      if (first !== undefined && first !== '') return normalizeIp(first)
    }
    const real = req.headers['x-real-ip']
    if (typeof real === 'string' && real !== '') return normalizeIp(real)
  }
  const socket = req.socket.remoteAddress
  return socket === undefined ? undefined : normalizeIp(socket)
}

/** `::ffff:127.0.0.1` → `127.0.0.1`；其余原样返回。 */
export function normalizeIp(value: string): string {
  const trimmed = value.trim()
  if (trimmed.toLowerCase().startsWith('::ffff:') && isIP(trimmed.slice(7)) === 4) {
    return trimmed.slice(7)
  }
  return trimmed
}

function ipv4ToInt(value: string): number {
  return value.split('.').reduce((acc, part) => ((acc << 8) + Number(part)) >>> 0, 0) >>> 0
}
