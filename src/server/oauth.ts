/**
 * 扫码登录（OAuth）。
 *
 * ## 为什么这里要自己实现，而不是复用上游
 *
 * 上游的 `oauthStart` / `oauthPoll` 在源码里是**独立函数**（只依赖 `fetch`
 * 与几个纯工具），但它们被打包进了 `lib/index.js`——那个文件顶层依赖宿主包，
 * 独立进程加载不了，而共享 chunk 里没有它们。
 *
 * 所以这里按上游协议**独立实现**。好在它只是一条很短的 HTTP 协议，且上游的
 * 实现就是最好的规格说明（本文件的每个请求形状都对照过上游的 `oauthStart` /
 * `oauthPoll` / `collectAccount`）。三处刻意的差异见下。
 *
 * ## 协议（两个请求 + 一个轮询）
 *
 * ```
 * POST {base}/v2/plugin/auth/state?platform=workbuddy   → { data: { state } }
 * 用户在浏览器打开 {base}/login?state=<state> 并扫码授权
 * GET  {base}/v2/plugin/auth/token?state=<state>        → { data: { accessToken, ... } }
 * GET  {base}/v2/plugin/account                         → { data: { uid, nickname, ... } }
 * ```
 *
 * ## 三处与上游不同的地方
 *
 * 1. **会话存在本进程内存**（上游也是），但这里**额外把登录结果直接写进凭据库**
 *    （上游走的是插件的 store，网关走自己的 `WorkBuddyCredentialStore`）。
 * 2. **身份可以从 JWT 兜底**：上游的 `collectAccount` 在资料接口答空时解开 token
 *    的未签名 payload 取 `sub`/`nickname`。这里照做——但只在**所有资料接口都拿不到
 *    身份**时才用，且只取非空字符串，绝不当作权限。
 * 3. **超时 10 分钟**（上游 `OAUTH_LOGIN_TIMEOUT_SECONDS`），过期的会话在轮询时清掉。
 *
 * @module workbuddy-agent-gateway/server/oauth
 */

import { randomUUID } from 'node:crypto'
import type { Region } from '../config/types.ts'

/** 登录会话有效期：10 分钟（与上游一致）。 */
export const OAUTH_TIMEOUT_MS = 600_000

/** 建议的轮询间隔（与上游一致）。 */
export const OAUTH_POLL_INTERVAL_MS = 2_000

/** 上游协议前缀。 */
const API_PREFIX = '/v2/plugin'

/** 两个区域各自的登录入口主机。 */
export function oauthBase(region: Region): string {
  // 登录走计费域（与上游 `oauthBillingBase` 一致）：国内 codebuddy.cn，
  // 国际 workbuddy.ai。**不能用 copilot.tencent.com** —— 那个主机没有登录接口。
  return region === 'cn' ? 'https://www.codebuddy.cn' : 'https://www.workbuddy.ai'
}

/** 一个进行中的登录会话。 */
interface OAuthSession {
  state: string
  region: Region
  base: string
  loginId: string
  expiresAtMs: number
  done: boolean
  result?: LoginAccount
  error?: string
}

/** 登录成功后从上游解析出的账号。 */
export interface LoginAccount {
  accessToken: string
  refreshToken: string
  expiresAtMs: number
  refreshExpiresAtMs?: number
  domain: string
  uid: string
  nickname?: string
  uin?: string
  enterpriseId?: string
}

/** 轮询结果。 */
export type PollResult =
  | { done: false }
  | { done: true, account: LoginAccount }
  | { done: true, error: string }

/** 会话表。进程内，重启即失效——这符合「扫码是几分钟内的事」。 */
const sessions = new Map<string, OAuthSession>()

/** 清空会话（测试用）。 */
export function clearOAuthSessions(): void {
  sessions.clear()
}

/** 把上游的响应体解出 `data`（有时是顶层，有时包在 `data` 里）。 */
function envelopeData(document: Record<string, unknown>): Record<string, unknown> {
  const data = document['data']
  if (typeof data === 'object' && data !== null && !Array.isArray(data)) {
    return data as Record<string, unknown>
  }
  // 有些接口把字段直接放在顶层。
  if (document['accessToken'] !== undefined || document['access_token'] !== undefined) return document
  return {}
}

/** 取第一个非空字符串。 */
function firstString(source: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const value = source[key]
    if (typeof value === 'string' && value !== '') return value
  }
  return ''
}

/** 取第一个非空字符串，没有则 undefined。 */
function optionalString(source: Record<string, unknown>, keys: readonly string[]): string | undefined {
  const value = firstString(source, keys)
  return value === '' ? undefined : value
}

/** 从一个字段族里解出过期时刻（epoch 毫秒或秒数）。 */
function expiryMs(
  source: Record<string, unknown>,
  absoluteKeys: readonly string[],
  relativeKeys: readonly string[],
  nowMs = Date.now(),
): number | undefined {
  for (const key of absoluteKeys) {
    const value = source[key]
    if (typeof value === 'number' && Number.isFinite(value)) {
      // 上游给的是秒（10 位）还是毫秒（13 位）？用数量级判断。
      return value > 100_000_000_000 ? value : value * 1000
    }
    if (typeof value === 'string' && value !== '') {
      const parsed = Number(value)
      if (Number.isFinite(parsed)) return parsed > 100_000_000_000 ? parsed : parsed * 1000
      const date = Date.parse(value)
      if (Number.isFinite(date)) return date
    }
  }
  for (const key of relativeKeys) {
    const value = source[key]
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
      return nowMs + value * 1000
    }
  }
  return undefined
}

/**
 * 解出 JWT 的**未签名** payload。
 *
 * 这**不是认证**：token 已经由 `/auth/token` 接受过了，这里每个字节都是上游
 * 可控的。只取非空字符串作为**显示名与账号 id 的种子**，绝不当权限用。
 * 格式不认识就返回空对象。
 */
export function jwtClaimsOf(token: string): Record<string, unknown> {
  const parts = token.split('.')
  if (parts.length < 2) return {}
  try {
    const payload = parts[1].replace(/-/g, '+').replace(/_/g, '/')
    const padded = payload + '='.repeat((4 - (payload.length % 4)) % 4)
    const decoded = Buffer.from(padded, 'base64').toString('utf8')
    const parsed: unknown = JSON.parse(decoded)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {}
    return parsed as Record<string, unknown>
  } catch {
    return {}
  }
}

/**
 * 开始一次登录。
 *
 * 返回 `state` 与用户要在浏览器打开的 `loginUrl`。网关**不自己渲染二维码**
 * ——用户在浏览器里打开那个 URL，上游自己给二维码或登录页。
 * 这一点与上游插件一致：它也是 `window.open(loginUrl)`。
 */
export async function oauthStart(options: {
  region: Region
  base?: string
  nowMs?: number
  fetchImpl?: typeof fetch
  timeoutMs?: number
}): Promise<{ loginId: string, state: string, loginUrl: string, expiresAtMs: number } | { error: string }> {
  const now = options.nowMs ?? Date.now()
  const base = (options.base ?? oauthBase(options.region)).replace(/\/+$/, '')
  const doFetch = options.fetchImpl ?? fetch

  let response: Response
  try {
    response = await doFetch(`${base}${API_PREFIX}/auth/state?platform=workbuddy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: '{}',
      signal: AbortSignal.timeout(30_000),
    })
  } catch (error) {
    return { error: `连不上 ${base} 的登录服务（${String(error)}）` }
  }

  let document: unknown
  try {
    document = await response.json()
  } catch {
    return { error: `登录服务返回了非 JSON 响应（http ${String(response.status)}）` }
  }
  if (typeof document !== 'object' || document === null) {
    return { error: `登录服务返回了意外的响应（http ${String(response.status)}）` }
  }
  const data = envelopeData(document as Record<string, unknown>)
  const state = firstString(data, ['state', 'State'])
  if (state === '') {
    return { error: `登录服务没有签发 state（http ${String(response.status)}）` }
  }

  /**
   * 登录页 URL：**优先用上游返回的 `authUrl`**，只有拿不到时才自己拼。
   *
   * 这里修过一个真实缺陷：最初我自己拼 `${base}/login?state=...`，于是 URL 少了
   * `platform=workbuddy`。上游的登录页靠那个参数分流到对应平台的流程，缺了它
   * 用户扫码授权之后**页面会一直转圈**——授权结果不会回写到 `/auth/token`，
   * 网关这边就永远看到 `code: 11217 login ing...`。
   *
   * 上游同样优先取 `authUrl`（4 个候选字段），自己拼只是兜底。照它的形状来
   * 才不会漏参数。
   */
  const authUrl = firstString(data, ['authUrl', 'auth_url', 'url', 'Url'])
    || `${base}/login?state=${encodeURIComponent(state)}`

  const loginId = `wbo_${randomUUID().replaceAll('-', '')}`
  const expiresAtMs = now + (options.timeoutMs ?? OAUTH_TIMEOUT_MS)
  sessions.set(loginId, { state, region: options.region, base, loginId, expiresAtMs, done: false })

  return {
    loginId,
    state,
    // 用户在浏览器打开这个；上游在那里给登录页/二维码。
    loginUrl: authUrl,
    expiresAtMs,
  }
}

/**
 * 轮询一次登录结果。
 *
 * 语义与上游一致：**未完成返回 `{done:false}`**，上游还没答 0 也是这个。只有
 * 拿到 accessToken 才算完成。会话过期/不存在都返回带错误信息的 `done:true`。
 */
export async function oauthPoll(options: {
  loginId: string
  region: Region
  nowMs?: number
  fetchImpl?: typeof fetch
}): Promise<PollResult> {
  const session = sessions.get(options.loginId)
  if (session === undefined) {
    return { done: true, error: '登录会话不存在或已过期，请重新发起扫码登录' }
  }
  if (session.region !== options.region) {
    return { done: true, error: '这个登录会话属于另一个区域' }
  }
  if (session.done) {
    return session.result !== undefined
      ? { done: true, account: session.result }
      : { done: true, error: session.error ?? '登录结束但没有结果' }
  }
  const now = options.nowMs ?? Date.now()
  if (now > session.expiresAtMs) {
    session.done = true
    session.error = '登录超时，请重新发起'
    sessions.delete(options.loginId)
    return { done: true, error: session.error }
  }

  const doFetch = options.fetchImpl ?? fetch
  let response: Response
  try {
    response = await doFetch(`${session.base}${API_PREFIX}/auth/token?state=${encodeURIComponent(session.state)}`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(30_000),
    })
  } catch {
    // 网络抖动就是「还没好」，不算失败。
    return { done: false }
  }

  let document: unknown
  try {
    document = await response.json()
  } catch {
    return { done: false }
  }
  if (typeof document !== 'object' || document === null) return { done: false }
  const root = document as Record<string, unknown>
  const code = typeof root['code'] === 'number' ? root['code'] : -1
  // 上游用 0 或 200 表示「这次拿到了」。
  if (code !== 0 && code !== 200) return { done: false }

  const data = envelopeData(root)
  const accessToken = firstString(data, ['accessToken', 'access_token', 'AccessToken'])
  if (accessToken === '') return { done: false }

  session.done = true
  try {
    const account = await collectAccount(session, accessToken, data, doFetch, now)
    sessions.delete(options.loginId)
    return { done: true, account }
  } catch (error) {
    session.error = String(error)
    sessions.delete(options.loginId)
    return { done: true, error: session.error }
  }
}

/**
 * 从 token + 资料接口组装一个账号。
 *
 * 顺序与上游一致：先试两个资料接口，都拿不到身份就解 JWT。
 * **身份必须能找到，否则报错**——一个没有 uid 的账号无法去重、无法作为账号 id。
 */
async function collectAccount(
  session: OAuthSession,
  accessToken: string,
  tokenData: Record<string, unknown>,
  doFetch: typeof fetch,
  nowMs: number,
): Promise<LoginAccount> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${accessToken}`,
    Accept: 'application/json',
  }
  const domain = firstString(tokenData, ['domain', 'Domain'])
  if (domain !== '') headers['X-Domain'] = domain

  let profile: Record<string, unknown> = {}
  for (const path of [`${API_PREFIX}/account`, `${API_PREFIX}/login/account`]) {
    try {
      const response = await doFetch(`${session.base}${path}`, {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(30_000),
      })
      const document: unknown = await response.json()
      if (typeof document !== 'object' || document === null) continue
      const candidate = envelopeData(document as Record<string, unknown>)
      // 有 uid/userId 才算「问到了身份」。
      if (firstString(candidate, ['uid', 'Uid', 'userId', 'UserID']) === '') continue
      profile = candidate
      break
    } catch {
      // 一个接口失败就试下一个。
    }
  }

  const claims = jwtClaimsOf(accessToken)
  const uid = firstString(profile, ['uid', 'Uid', 'userId', 'UserID'])
    || firstString(claims, ['sub'])
  if (uid === '') {
    throw new Error(
      '无法识别这个账号：上游没有返回账号资料，登录令牌里也没有可用的身份信息。'
      + '这通常是上游资料接口临时异常，请稍后重新登录。',
    )
  }

  const nickname = optionalString(profile, ['nickname', 'NickName', 'ScreenName'])
    ?? optionalString(claims, ['nickname'])
    ?? optionalString(claims, ['preferredUsername'])
  const uin = optionalString(profile, ['uin', 'Uin']) ?? optionalString(claims, ['uin'])
  const enterpriseId = optionalString(profile, ['enterpriseId', 'EnterpriseId'])
  const expiresAtMs = expiryMs(tokenData, ['expiresAt', 'expires_at'], ['expiresIn', 'expires_in'], nowMs) ?? 0
  const refreshExpiresAtMs = expiryMs(
    tokenData, ['refreshExpiresAt', 'refresh_expires_at'], ['refreshExpiresIn', 'refresh_expires_in'], nowMs,
  )

  return {
    accessToken,
    refreshToken: firstString(tokenData, ['refreshToken', 'refresh_token', 'RefreshToken']),
    expiresAtMs,
    ...(refreshExpiresAtMs === undefined ? {} : { refreshExpiresAtMs }),
    domain: domain !== '' ? domain : firstString(profile, ['domain', 'Domain']),
    uid,
    ...(nickname === undefined ? {} : { nickname }),
    ...(uin === undefined ? {} : { uin }),
    ...(enterpriseId === undefined ? {} : { enterpriseId }),
  }
}
