/**
 * HTTP 服务器：路由分发、鉴权闸门、错误兜底。
 *
 * 路由表刻意保持极小——第一期只做 OpenAI 兼容，Anthropic 是下一期。每加一条
 * 路由都是一次「暴露面扩张」的判断，所以它们集中在这一个 switch 里。
 *
 * @module workbuddy-agent-gateway/server/http
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { GatewayConfig } from '../config/types.ts'
import type { UpstreamRuntime } from '../upstream/runtime.ts'
import type { BridgeResult } from '../upstream/bridge.ts'
import type { Logger } from '../openai/routes.ts'
import { handleChatCompletions, handleModels, writeError } from '../openai/routes.ts'
import { handleCountTokens, handleMessages, handleModelsList, writeAnthropicError } from '../anthropic/routes.ts'
import { sourceAllowed, tokenOk } from './auth.ts'
import { handleAdmin } from '../admin/routes.ts'

/**
 * Anthropic 面的路径前缀。
 *
 * 两套协议各自有独立的 base URL，而不是都挤在 `/v1/*` 下：
 *
 * - OpenAI：根路径（`/v1/chat/completions`、`/v1/models`）——它的 SDK 自己
 *   拼 `/v1/...`，所以 base_url 写成 `http://host:port/v1` 即可。
 * - Anthropic：`/anthropic` 前缀（`/anthropic/v1/messages`）——同样因为它的
 *   SDK 自己拼 `/v1/messages`，baseURL 写成 `http://host:port/anthropic`。
 *
 * 分开的理由不是美观：两套协议都有 `v1`，如果都挂在根上，`/v1/models` 究竟是
 * 谁的、`/v1/messages` 与 `/v1/chat/completions` 会不会有一天撞名，都需要逐个
 * 判断。给 Anthropic 一个前缀之后，「这个请求属于哪套协议」由前缀唯一决定，
 * 错误体形状、能力判定、文档全都跟着前缀走。
 */
export const ANTHROPIC_PREFIX = '/anthropic'

/**
 * 把请求路径归一化成「路由内部使用的形状」。
 *
 * Anthropic 前缀被剥掉，于是内部路由仍然只认 `/v1/messages`——这样加前缀
 * 不需要把前缀写进每一条路由判断里（写进去意味着将来加第二个前缀要改七处）。
 * 归一化只影响**路由匹配**，不影响错误体形状的判断（那是 `isAnthropicPath`
 * 用原始路径判的）。
 */
export function normalizeRoutePath(path: string): { path: string, anthropic: boolean } {
  if (path === ANTHROPIC_PREFIX || path === `${ANTHROPIC_PREFIX}/`) {
    return { path: '/', anthropic: true }
  }
  if (path.startsWith(`${ANTHROPIC_PREFIX}/`)) {
    return { path: path.slice(ANTHROPIC_PREFIX.length), anthropic: true }
  }
  return { path, anthropic: false }
}

/**
 * OpenAI 面额外接受的**无 `/v1` 前缀**路径。
 *
 * ## 为什么两种都要接受
 *
 * OpenAI 官方 SDK 的默认 baseURL 是 `https://api.openai.com/v1`——它**自带**
 * `/v1`，而各资源路径是 `/chat/completions`、`/models`（实测
 * `node_modules/openai/resources/chat/completions/completions.mjs:81` 的
 * `.post('/chat/completions', …)`）。于是：
 *
 * | 用户设置的 OPENAI_BASE_URL | SDK 实际请求 | 需要网关有 |
 * | --- | --- | --- |
 * | `http://host:port/v1` | `/v1/chat/completions` | 带前缀的路由 |
 * | `http://host:port` | `/chat/completions` | **不带前缀的路由** |
 *
 * 两种写法在真实用户里都很常见（OpenAI 官方文档写 `.../v1`，而很多第三方
 * 兼容服务把根地址直接当 base URL）。只支持一种就会让另一种配置拿到一个
 * 莫名其妙的 404——而且看起来像「网关坏了」而不是「URL 少写了 /v1」。
 *
 * ## 为什么只在 OpenAI 面上这样做
 *
 * Anthropic SDK 的 baseURL **不带** `/v1`（它把 `/v1/messages` 作为完整路径
 * 拼上去），所以那一面没有这个歧义，加别名只会制造混乱。
 */
export function openAIPathCandidates(path: string): string[] {
  // `/chat/completions` 与 `/v1/chat/completions` 互为候选；返回顺序即优先顺序
  // （先试原样，再试另一种），这样两种写法都能命中且互不遮蔽。
  if (path === '/v1' || path === '/v1/') return ['/v1', '/']
  if (path.startsWith('/v1/')) return [path, path.slice(3)]
  return [path, `/v1${path}`]
}

export interface ServerDeps {
  config: GatewayConfig
  runtime: UpstreamRuntime
  logger: Logger
  /** 上游桥接结果（管理面展示版本、chunk、别名数）。 */
  bridge: BridgeResult
  /** 网关自身版本。 */
  gatewayVersion: string
  /** 配置文件路径（管理面用它标「这个值来自文件」）。 */
  configPath: string
  /** 自动签到调度器（管理面读它的状态）。 */
  checkinScheduler?: import('./checkin-scheduler.ts').CheckinScheduler
  /** 结构化日志（管理面读它）。 */
  journal?: import('./journal.ts').Journal
  /** 积分消耗账本（记账 + 页面展示当日消耗）。 */
  spend?: import('./spend.ts').SpendLedgerStore
  /** 网关自己的账号探测仓库。 */
  probeRepo?: import('./probe-model.ts').ProbeRepository
  /** 自动续期调度器。 */
  tokenRefreshScheduler?: import('./token-refresh-scheduler.ts').TokenRefreshScheduler
  /**
   * HTTP server 自身（重启时要关它）。
   *
   * 它是**创建后才存在**的，所以这里允许 undefined，由 `createGatewayServer`
   * 在 listen 之前回填——一个自引用只能这样表达。
   */
  server?: import('node:http').Server
  /** 实际监听地址（可能被回填成 socket 的真实地址）。 */
  host?: string
  port?: number
}

/**
 * 建服务器（不 listen）。
 *
 * 拆开是为了让测试可以 `listen(0)` 拿随机端口，也为了 `main` 能在 listen 之前
 * 打印诊断信息。
 */
export function createGatewayServer(deps: ServerDeps): Server {
  const { logger } = deps

  const server = createServer((req, res) => {
    void handle(req, res, deps).catch(error => {
      // 任何未捕获的异常都必须变成一条有形状的错误响应，而不是让连接挂死。
      logger.error('unhandled request error', error)
      if (!res.headersSent) {
        writeError(res, 500, `网关内部错误：${String(error)}`, 'internal_error')
      } else {
        res.end()
      }
    })
  })

  // 自引用回填：管理面的重启要用到 server 本身，而它在 createServer 之后才存在。
  deps.server = server
  return server
}

async function handle(req: IncomingMessage, res: ServerResponse, deps: ServerDeps): Promise<void> {
  const { config, runtime, logger } = deps
  const rawUrl = req.url ?? '/'
  const rawPath = rawUrl.split('?')[0] ?? '/'
  // `path` 是**归一化后**的路径（Anthropic 前缀已剥掉），用于路由匹配；
  // `rawPath` 保留原样，用于判断请求属于哪套协议（决定错误体形状）。
  const { path, anthropic } = normalizeRoutePath(rawPath)

  // 健康检查**不鉴权**：它是给监控与本机探活用的，不含任何账号信息。
  // 把它放在闸门之前是有意的——一个需要 token 的健康检查在排障时毫无用处。
  if (req.method === 'GET' && (path === '/healthz' || path === '/healthz/')) {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ ok: true, region: runtime.region }))
    return
  }

  /**
   * 管理面必须在统一 token 闸门**之前**分发，因为两者现在用**不同的门**：
   *
   * - API 路由（`/v1/*`）要 `Authorization: Bearer`，调用方是程序；
   * - 管理页（`/admin`）**不要 token**，调用方是浏览器地址栏——它无法附加
   *   自定义头，任何"必须带 token"的设计都会让页面打不开（第一版就是这么
   *   坏的：实测打开 `/admin` 拿到的是一段 JSON 401）。
   *
   * 管理页的安全边界改由三件事承担：默认只监听回环、账号标识符不出现在页面上、
   * `allowIps` 白名单仍然生效。
   */
  if (handleAdmin(req, res, {
    config: deps.config,
    runtime: deps.runtime,
    bridge: deps.bridge,
    gatewayVersion: deps.gatewayVersion,
    logger: deps.logger,
    configPath: deps.configPath,
    sourceAllowed: sourceAllowed(req, config.auth),
    ...(deps.checkinScheduler === undefined ? {} : { checkinScheduler: deps.checkinScheduler }),
    ...(deps.journal === undefined ? {} : { journal: deps.journal }),
    ...(deps.spend === undefined ? {} : { spend: deps.spend }),
    ...(deps.probeRepo === undefined ? {} : { probeRepo: deps.probeRepo }),
    ...(deps.tokenRefreshScheduler === undefined ? {} : { tokenRefreshScheduler: deps.tokenRefreshScheduler }),
    server: deps.server as import('node:http').Server,
    host: deps.host ?? config.listen.host,
    port: deps.port ?? config.listen.port,
  })) {
    return
  }

  // 闸门顺序：来源 IP 先于 token。
  // 理由是信息泄漏：对一个不在白名单里的来源，连「token 对不对」都不该告诉它。
  // 错误体形状按**这条路径所属的协议**选：Anthropic 的客户端读
  // `{type:'error',error:{...}}`，给它 OpenAI 的形状会显示成 "unknown error"。
  const anthropicShaped = anthropic || isAnthropicPath(rawPath)
  if (!sourceAllowed(req, config.auth)) {
    logger.warn('rejected a request from a source outside allowIps')
    if (anthropicShaped) {
      writeAnthropicError(res, 403, '来源地址不在 allowIps 白名单内', 'permission_error')
    } else {
      writeError(res, 403, '来源地址不在 allowIps 白名单内', 'permission_error')
    }
    return
  }
  if (!tokenOk(req, config.auth)) {
    if (anthropicShaped) {
      writeAnthropicError(res, 401, '缺少或无效的 API token', 'authentication_error')
    } else {
      writeError(res, 401, '缺少或无效的 API token', 'authentication_error')
    }
    return
  }

  // ===== OpenAI 面：根路径 =====
  // 只接受不带 `/anthropic` 前缀的形式。带前缀的 `/anthropic/v1/chat/completions`
  // 会落到下面 404 —— 这不是疏漏：一套协议只在一个 base URL 下服务，混着来会
  // 让「这个请求归谁管」变成需要逐个判断的事。
  if (!anthropic) {
    // 两种 base URL 写法都接受：`OPENAI_BASE_URL=.../v1`（官方文档的写法，SDK
    // 自己拼 `/v1`）与 `...`（根地址，SDK 拼出 `/chat/completions`）。
    // 见 `openAIPathCandidates` 的说明。
    const candidates = openAIPathCandidates(path)
    if (req.method === 'GET' && candidates.some(entry => entry === '/v1/models' || entry === '/v1/models/')) {
      await handleModels(runtime, config, res, logger)
      return
    }
    if (req.method === 'POST' && candidates.some(entry => entry === '/v1/chat/completions' || entry === '/v1/chat/completions/')) {
      await handleChatCompletions(req, res, runtime, config, logger, deps.spend, deps.probeRepo)
      return
    }
  }

  // ===== Anthropic 面：`/anthropic` 前缀 =====
  // 它的 SDK 自己拼 `/v1/messages`，所以客户端的 baseURL 写成
  // `http://host:port/anthropic`，落到这里就是 `/anthropic/v1/messages`。
  if (anthropic) {
    /**
     * `GET /v1/models`。
     *
     * Anthropic 官方 SDK 与不少客户端启动时会请求它（形如
     * `?limit=1000`）。之前这里没注册，导致**接入即 404**——而对话接口
     * 其实是好的，用户只会看到「接入失败」。
     */
    if (req.method === 'GET' && (path === '/v1/models' || path === '/v1/models/')) {
      await handleModelsList(req, res, runtime, config, logger)
      return
    }
    if (req.method === 'POST' && (path === '/v1/messages' || path === '/v1/messages/')) {
      await handleMessages(req, res, runtime, config, logger, deps.spend, deps.probeRepo)
      return
    }
    if (req.method === 'POST' && (path === '/v1/messages/count_tokens' || path === '/v1/messages/count_tokens/')) {
      await handleCountTokens(req, res, config)
      return
    }
  }

  if (anthropicShaped) {
    writeAnthropicError(res, 404, `没有这条路由：${String(req.method)} ${path}`, 'not_found_error')
    return
  }
  writeError(res, 404, `没有这条路由：${String(req.method)} ${path}`, 'invalid_request_error')
}

/** 这条路径是否属于 Anthropic 协议面（决定错误体形状）。 */
export function isAnthropicPath(path: string): boolean {
  return path === '/v1/messages' || path.startsWith('/v1/messages/')
}
