/**
 * 入口：加载上游 → 自检凭据 → 建服务器 → listen。
 *
 * 启动顺序是刻意的：**先验证上游能桥接、凭据能读到，再监听端口**。理由是
 * 一个「端口起来了但每条请求都 401」的网关比一个「直接起不来」的网关更难排查
 * ——前者会让调用方以为是自己的 token 错了。
 *
 * @module workbuddy-agent-gateway/main
 */

import { loadUpstream } from './upstream/bridge.ts'
import { UpstreamRuntime } from './upstream/runtime.ts'
import { loadConfig } from './config/load.ts'
import { createGatewayServer } from './server/http.ts'
import { primeLanAddress } from './admin/snapshot.ts'
import { CheckinScheduler } from './server/checkin-scheduler.ts'
import { Journal, defaultJournalPath } from './server/journal.ts'
import { SpendLedgerStore, defaultSpendPath } from './server/spend.ts'
import { ProbeRepository, defaultProbeStorePath } from './server/probe-model.ts'
import { TokenRefreshScheduler } from './server/token-refresh-scheduler.ts'
import { dshHome } from './upstream/pool-store.ts'
import type { Logger } from './openai/routes.ts'

const logger: Logger = {
  info: message => { process.stdout.write(`[gateway] ${message}\n`) },
  warn: message => { process.stderr.write(`[gateway] ${message}\n`) },
  error: (message, error) => {
    process.stderr.write(`[gateway] ${message}${error === undefined ? '' : `: ${String(error)}`}\n`)
  },
}

/** 命令行参数解析（刻意不引依赖）。 */
export function parseArgs(argv: string[]): {
  configPath?: string
  host?: string
  port?: number
  region?: string
  token?: string
  help: boolean
  version: boolean
} {
  const out: ReturnType<typeof parseArgs> = { help: false, version: false }
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    const next = (): string | undefined => {
      const value = argv[index + 1]
      if (value === undefined || value.startsWith('--')) return undefined
      index++
      return value
    }
    switch (arg) {
      case '--config': { const v = next(); if (v !== undefined) out.configPath = v; break }
      case '--host': { const v = next(); if (v !== undefined) out.host = v; break }
      case '--port': { const v = next(); if (v !== undefined) out.port = Number(v); break }
      case '--region': { const v = next(); if (v !== undefined) out.region = v; break }
      case '--token': { const v = next(); if (v !== undefined) out.token = v; break }
      case '--help': case '-h': out.help = true; break
      case '--version': case '-v': out.version = true; break
      default: break
    }
  }
  return out
}

/** 读网关自身的版本号（发布包里 lib/ 与 package.json 相邻）。 */
async function readGatewayVersion(): Promise<string> {
  try {
    const { readFile } = await import('node:fs/promises')
    const { join, dirname } = await import('node:path')
    const { fileURLToPath } = await import('node:url')
    const here = dirname(fileURLToPath(import.meta.url))
    const raw = await readFile(join(here, '..', 'package.json'), 'utf8')
    const version = (JSON.parse(raw) as { version?: unknown }).version
    return typeof version === 'string' ? version : 'unknown'
  } catch {
    return 'unknown'
  }
}

const HELP = `workbuddy-gateway —— 把 WorkBuddy 积分暴露成本地 Agent 可调用的 API

用法：
  workbuddy-gateway [选项]

选项：
  --config <path>    配置文件路径（默认 ~/.workbuddy-gateway/config.json）
  --host <addr>      监听地址（默认 127.0.0.1）
  --port <n>         监听端口（默认 8099）
  --region <cn|global>  使用哪个区域（默认 cn）
  --token <token>    API token（也可用 WORKBUDDY_GATEWAY_TOKEN）
  --help, -h         显示本帮助
  --version, -v      显示版本

环境变量：
  WORKBUDDY_GATEWAY_TOKEN        必填。调用方需要携带的 token
  WORKBUDDY_GATEWAY_HOST / _PORT 监听地址与端口
  WORKBUDDY_GATEWAY_REGION       cn 或 global
  WORKBUDDY_GATEWAY_ACCOUNT_ID   钉死使用的账号
  WORKBUDDY_GATEWAY_POOL_MEMBERS 逗号分隔的账号白名单
  WORKBUDDY_GATEWAY_ALLOW_IPS    逗号分隔的来源 IP / CIDR 白名单
  WORKBUDDY_GATEWAY_TRUST_PROXY  1/true 时读取 X-Forwarded-For

已实现的路由：
  GET  /v1/models                                模型列表（含积分倍率）
  POST /v1/chat/completions                      OpenAI 兼容对话
  POST /anthropic/v1/messages                    Anthropic 兼容对话
  POST /anthropic/v1/messages/count_tokens       token 数估算（保守偏高）
  GET  /healthz                       健康检查（不鉴权）
  GET  /admin                         管理页面：概览/账号/配置/接入（无需 token）
  GET  /admin/diagnostics.json        同一份数据的 JSON 版本（无需 token）
`

/** 启动。 */
export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  const args = parseArgs(argv)
  if (args.help) { process.stdout.write(HELP); return }
  if (args.version) {
    const { readFile } = await import('node:fs/promises')
    const { join, dirname } = await import('node:path')
    const { fileURLToPath } = await import('node:url')
    const here = dirname(fileURLToPath(import.meta.url))
    try {
      const raw = await readFile(join(here, '..', 'package.json'), 'utf8')
      process.stdout.write(`${(JSON.parse(raw) as { version?: string }).version ?? 'unknown'}\n`)
    } catch {
      process.stdout.write('unknown\n')
    }
    return
  }

  const { config, source } = await loadConfig({
    ...(args.configPath === undefined ? {} : { path: args.configPath }),
    overrides: {
      ...(args.host === undefined ? {} : { listen: { host: args.host, port: args.port ?? 8099 } }),
      ...(args.host === undefined && args.port === undefined ? {} : {
        listen: { host: args.host ?? '127.0.0.1', port: args.port ?? 8099 },
      }),
      ...(args.token === undefined ? {} : { auth: { token: args.token, allowIps: [], trustProxy: false } }),
      ...(args.region === undefined ? {} : {
        account: {
          region: args.region === 'global' ? 'global' as const : 'cn' as const,
          poolMembers: [],
          poolEnabled: false,
          allowImages: true,
        },
      }),
    },
  })

  logger.info(`配置来源：${source}`)

  // 第一步：桥接上游。失败要在这里说清楚，而不是等第一条请求。
  const bridge = await loadUpstream()
  logger.info(`上游 ${bridge.version}（chunk=${bridge.chunk}, 别名=${String(bridge.aliasCount)} 条）已桥接`)

  /**
   * CN 网关覆盖的启动校验。
   *
   * 用户填了主机却被拒绝时**必须说一句**：否则他拿到的仍是内置网关，而界面
   * 上写着自定义主机——他会去查一个早就修好的网络问题。这与上游
   * `resolveCnGateway` 的注释是同一个理由。
   */
  if (config.account.region === 'cn' && config.upstream.cnBase !== undefined && config.upstream.cnBase !== '') {
    try {
      const resolution = bridge.modules.resolveCnGateway(config.upstream.cnBase) as
        | { ok: true, base: string, host: string, overridden: boolean }
        | { ok: false, reason: string, value: string }
      if (resolution.ok && resolution.overridden) {
        logger.info(`CN 网关：使用自定义主机 ${resolution.base}`)
      } else if (!resolution.ok) {
        const why = resolution.reason === 'malformed'
          ? '不是一个绝对 URL'
          : resolution.reason === 'insecure'
            ? '只接受 https（明文 base 会把 Bearer token 裸露在网络上）'
            : '主机不在允许清单里（copilot.tencent.com / tencentbuddy.com / workbuddy.cn / codebuddy.cn 的子域）'
        logger.warn(`CN 网关：忽略 cnBase "${resolution.value}" — ${why}。仍使用内置网关。`)
      }
    } catch (error) {
      logger.warn(`CN 网关：校验 cnBase 失败：${String(error)}`)
    }
  }

  // 第二步：构造运行时并自检凭据。
  const runtime = new UpstreamRuntime({
    bridge,
    region: config.account.region,
    upstreamConfig: config.upstream,
  })
  /**
   * 自检凭据。
   *
   * ## 为什么失败不再退出
   *
   * 原来的行为是 `process.exitCode = 1; return`——没有账号就不启动。
   *
   * 但部署到新服务器时，**账号必须通过管理页「扫码登录」添加**（服务器上
   * 没有 WorkBuddy 桌面 App）。而管理页是这台服务器自己提供的服务——
   * 不启动就登录不了，登录不了就永远启动不了，形成死循环。
   *
   * 所以改成：凭据缺失时**警告并继续启动**，管理页照常可用（扫码登录、
   * 看配置、看日志），但推理接口会返回明确错误（见下面的 `credentialMissing`）。
   *
   * ## 为什么仍要检查
   *
   * 完全跳过检查会让「配置写错」变成运行时莫名其妙失败。这里检查并**报告**，
   * 只是不阻止启动。
   */
  const startedAt = Date.now()
  let credentialMissing = false
  try {
    await runtime.ready()
  } catch (error) {
    credentialMissing = true
    process.stderr.write(
      `[gateway] 警告：无法从 WorkBuddy 读取凭据（region=${config.account.region}）：\n${String(error)}\n\n`
      + '网关会继续启动，但**推理接口暂不可用**，直到添加至少一个账号。\n'
      + '请在管理页用「扫码登录」添加账号：http://<本机地址>:' + String(config.listen.port) + '/admin\n'
      + '（若靠桌面 App 登录，请先用 `dsh plugin --profile desktop exec dsh-connect-workbuddy doctor` 确认上游状态。）\n',
    )
  }

  /** 账号列表。凭据不可用时为空数组，不抛错——管理页要能渲染空表。 */
  let accounts: Awaited<ReturnType<typeof runtime.accounts>> = []
  if (!credentialMissing) {
    try {
      accounts = await runtime.accounts()
      logger.info(`区域 ${config.account.region}：找到 ${String(accounts.length)} 个账号`)
    } catch (error) {
      process.stderr.write(`[gateway] 警告：读取账号列表失败：${String(error)}\n`)
    }
  } else {
    logger.warn(`区域 ${config.account.region}：没有可用凭据，等待在管理页添加账号`)
  }
  void startedAt

  // 第三步：建服务器。
  /**
   * 自动签到调度器。
   *
   * 只在配置启用时启动；`ctx`/进程退出时 stop（下面的 shutdown 里）。
   * 手动「一键签到」不经过它——那是一次用户明确发起的动作。
   */
  /**
   * 结构化日志。
   *
   * 落盘位置跟随 DSH_HOME（与凭据库、池测量文件同一个根），这样备份/迁移时
   * 日志跟着走。`~/.dsh/journal.ndjson`。
   */
  const journalPath = process.env['JOURNAL_PATH'] ?? defaultJournalPath(dshHome())
  const journal = new Journal(journalPath)
  journal.info('lifecycle', `网关启动（pid ${String(process.pid)}，region ${config.account.region}）`,
    `监听 ${config.listen.host}:${String(config.listen.port)}，账号池 ${config.account.poolEnabled ? '开启' : '关闭'}`)

  /**
   * 让 logger 也写 journal。
   *
   * 这样 `warn` / `error` 的既有调用点（换号、上游异常、流中断）**自动**
   * 进入结构化日志，不需要逐个改。级别到类型的映射：
   * - 含 failover / 上游错误 → `upstream`
   * - 其余 warn/error → `system`
   */
  const journalLogger: Logger = {
    info: message => { logger.info(message) },
    warn: message => {
      logger.warn(message)
      journal.warn(/failover|upstream|chat|stream|11128|channel/i.test(message) ? 'upstream' : 'system', message)
    },
    error: (message, error) => {
      logger.error(message, error)
      journal.error(/failover|upstream|chat|stream|11128|channel/i.test(message) ? 'upstream' : 'system',
        message, error === undefined ? undefined : String(error))
    },
    journal: (kind, level, message, detail) => {
      journal.write(kind as never, level, message, detail)
    },
  }

  /**
   * 积分消耗账本。
   *
   * 记录「今天经过本网关的请求一共花了多少积分」。数据来自上游响应里的
   * `usage.credit`（真实扣费读数），不是估算。落盘在 `~/.dsh/credit-spend.json`，
   * 所以网关重启不会把当天清零。
   */
  const spend = new SpendLedgerStore(process.env['SPEND_PATH'] ?? defaultSpendPath(dshHome()))
  await spend.load()

  /**
   * 网关自己的账号探测仓库。
   *
   * **与上游的池文件完全独立**：另一个文件名、另一个格式、另一份数据。
   * 用户明确要求「这里是网关自己测得的结果，不要与上游关联」。
   */
  const probeRepo = new ProbeRepository(
    process.env['PROBE_STORE_PATH'] ?? defaultProbeStorePath(dshHome(), config.account.region),
    config.account.region,
  )
  await probeRepo.load()
  runtime.probeSource = () => probeRepo.all()

  const checkinScheduler = new CheckinScheduler({
    runtime,
    account: config.account,
    config: config.checkin,
    logger: journalLogger,
  })
  checkinScheduler.start()

  /**
   * 自动续期：access token 不足 2 天就续。
   *
   * 不花积分（走 OAuth 刷新，不产生推理请求）。默认开启——token 过期会让账号
   * 变成「凭据被拒」被踢出池，而用户不会提前知道。
   */
  const tokenRefreshScheduler = new TokenRefreshScheduler({
    runtime,
    logger: journalLogger,
    enabled: config.tokenRefresh.enabled !== false,
    ...(config.tokenRefresh.thresholdHours === undefined
      ? {}
      : { thresholdMs: config.tokenRefresh.thresholdHours * 3_600_000 }),
    journal,
  })
  tokenRefreshScheduler.start()

  const serverDeps = {
    config,
    runtime,
    logger: journalLogger,
    bridge,
    gatewayVersion: await readGatewayVersion(),
    configPath: source,
    checkinScheduler,
    tokenRefreshScheduler,
    journal,
    spend,
    probeRepo,
  }
  /**
   * 探测本机局域网地址（用于页面上「别的机器该填什么 Base URL」）。
   *
   * 必须在建 server **之前**完成——`renderPage` 是同步的，读的是这次探测
   * 的缓存结果。探测本身有 300ms 上限（UDP connect 在离线时不回调），
   * 所以即使无网络也只会拖慢启动 0.3 秒。
   */
  await primeLanAddress()

  const server = createGatewayServer(serverDeps)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(config.listen.port, config.listen.host, () => { resolve() })
  })
  const address = server.address()
  const boundHost = typeof address === 'object' && address !== null ? address.address : config.listen.host
  const boundPort = typeof address === 'object' && address !== null ? address.port : config.listen.port
  const shown = typeof address === 'object' && address !== null ? `${address.address}:${String(address.port)}` : String(address)
  // 回填真实监听地址：restart 要用同一组值重新绑定。端口可能被系统分配（port:0）。
  Object.assign(serverDeps, { host: boundHost, port: boundPort })
  logger.info(`监听 http://${shown}`)
  logger.info(`OpenAI 路由：GET /v1/models · POST /v1/chat/completions（base_url 用 http://host:port/v1）`)
  logger.info(`Anthropic 路由：POST /anthropic/v1/messages（baseURL 用 http://host:port/anthropic）`)
  logger.info(`公共：GET /healthz`)
  logger.info(`管理：GET /admin（管理页面，无需 token）`)
  if (config.checkin.enabled) {
    logger.info(`自动签到：已启用，每天 ${String(config.checkin.hour)}:00`)
  }

  // 优雅退出：让在途请求有机会结束，但不无限等。
  const shutdown = (signal: string): void => {
    logger.info(`收到 ${signal}，正在停止`)
    checkinScheduler.stop()
    tokenRefreshScheduler.stop()
    server.close(() => { process.exit(0) })
    setTimeout(() => { process.exit(0) }, 5000).unref()
  }
  process.on('SIGINT', () => { shutdown('SIGINT') })
  process.on('SIGTERM', () => { shutdown('SIGTERM') })
}

// 作为可执行文件运行时自动启动（被 import 时不启动，便于测试）。
const isMain = process.argv[1] !== undefined
  && (import.meta.url === `file://${process.argv[1]}` || import.meta.url.endsWith(process.argv[1]))
if (isMain) {
  void main().catch(error => {
    process.stderr.write(`[gateway] 启动失败：${String(error)}\n`)
    process.exitCode = 1
  })
}
