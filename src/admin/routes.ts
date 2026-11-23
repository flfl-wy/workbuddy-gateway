/**
 * 管理页面路由。
 *
 * ## 没有鉴权：这是产品决定，不是遗漏
 *
 * 上一版要求 `?token=` 换会话。理由是"页面会显示账号与配置"。但它同时带来
 * 一个真实成本：**浏览器地址栏无法带 Authorization 头**，所以必须把 token
 * 放进 URL —— 而那会进浏览器历史、代理日志、截图。用一次换会话只是把窗口
 * 收窄，并没有消除。
 *
 * 现在按产品要求**去掉认证**，前提是以下三条同时成立：
 *
 * 1. **默认只监听回环**（`127.0.0.1`）。页面因此只对本机可见。
 * 2. **账号标识符不出现在页面上**（见 `snapshot.ts` 的 `AccountDiagnosis.id`）。
 *    这是上游 `docs/DESIGN.md:543` 的隐私约定：token / uin / uid 不进 HTTP 响应。
 *    「能看到有几个账号、各自是否可用」与「能拿到一个可用于身份关联的 id」
 *    是两件不同的事，后者不做。
 * 3. **来源白名单仍然生效**。若部署者设了 `auth.allowIps`，不在名单里的来源
 *    依旧拿不到（包括管理页）。它不是认证，但它挡得住"同一个局域网里的别人"。
 *
 * 若监听非回环地址，页脚与启动日志都会明确说出来——把一个「打开即看」的
 * 页面放在局域网上，用户应当是被明确告知过才那么做的。
 *
 * ## 为什么不做成「可开关的认证」
 *
 * 一个"默认无认证、可选加认证"的页面，在实践中等同于无认证：没人会为了一个
 * 诊断页去配 token。与其提供一个大概率不被使用的开关，不如把暴露面直接压到
 * 最小（回环 + 无标识符 + 来源白名单），并把这件事写在页面上。
 *
 * @module workbuddy-agent-gateway/admin/routes
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { GatewayConfig } from '../config/types.ts'
import type { UpstreamRuntime } from '../upstream/runtime.ts'
import type { BridgeResult } from '../upstream/bridge.ts'
import type { Logger } from '../server/logger.ts'
import { collectDiagnostics, envKeysOf, readFileKeys, stripAccountIds, type DiagnosticsSnapshot } from './snapshot.ts'
import { loadConfig } from '../config/load.ts'
import { localDayKey as localDayKeyOfSpend } from '../server/spend.ts'
import { probeOne, type ProbeResult } from '../server/probe-model.ts'
import { normalizeAccountInput, normalizeModelsInput, saveAccount, saveModels } from './save-models.ts'
import { checkinAll } from '../server/checkin.ts'
import { OAUTH_POLL_INTERVAL_MS, oauthPoll, oauthStart } from '../server/oauth.ts'
import { exportAccounts, importAccounts, previewTransferFile } from './account-transfer.ts'
import { normalizeCapabilityInput, normalizeCheckinInput, saveAlias, saveCapability, saveCheckin } from './save-models.ts'
import { restartProcess } from '../server/restart.ts'
import { renderPage } from './page.ts'

export interface AdminDeps {
  config: GatewayConfig
  runtime: UpstreamRuntime
  bridge: BridgeResult
  gatewayVersion: string
  logger: Logger
  /** 结构化日志（可持久化、页面可读）。 */
  journal?: import('../server/journal.ts').Journal
  /** 积分消耗账本。 */
  spend?: import('../server/spend.ts').SpendLedgerStore
  /** 网关自己的账号探测仓库。 */
  probeRepo?: import('../server/probe-model.ts').ProbeRepository
  /** 自动续期调度器。 */
  tokenRefreshScheduler?: import('../server/token-refresh-scheduler.ts').TokenRefreshScheduler
  /** 配置文件的实际路径，用于标出「这个值来自配置文件」。 */
  configPath: string
  /** 由 http.ts 预先算好的来源闸门结果。 */
  sourceAllowed: boolean
  /** 自动签到调度器（页面读它的状态）。 */
  checkinScheduler?: import('../server/checkin-scheduler.ts').CheckinScheduler
  /** HTTP server 实例（重启时要关它）。 */
  server: import('node:http').Server
  /** 监听地址与端口（重启后要用同一组值）。 */
  host: string
  port: number
}

/** 管理面路径。 */
export function isAdminPath(path: string): boolean {
  return path === '/admin' || path === '/admin/'
    || path === '/admin/diagnostics.json'
    || path === '/admin/models/save'
    || path === '/admin/restart'
    || path === '/admin/account/save'
    || path === '/admin/checkin'
    || path === '/admin/checkin/save'
    || path === '/admin/capability/save'
    || path === '/admin/login/start'
    || path === '/admin/login/poll'
    || path === '/admin/account/remove'
    || path === '/admin/accounts/export'
    || path === '/admin/accounts/import'
    || path === '/admin/accounts/preview'
    || path === '/admin/journal'
    || path === '/admin/account/alias'
    || path === '/admin/probe'
    || path === '/admin/refresh-tokens'
}

/**
 * 处理管理面请求。返回 `true` 表示已接管。
 *
 * 仍然放在统一 token 闸门**之前**：管理页不需要 API token，而 API 路由需要。
 * 这两件事现在是分开的两道门。
 */
export function handleAdmin(req: IncomingMessage, res: ServerResponse, deps: AdminDeps): boolean {
  const rawUrl = req.url ?? '/'
  const path = rawUrl.split('?')[0] ?? '/'
  if (!isAdminPath(path)) return false

  // 唯一的一条写路径：保存模型配置。它同样是"没有 token"的，所以约束只能靠
  // 来源白名单 + 只监听回环 —— 这也是为什么它被限制成"只能改 models 这一块"。
  if (path === '/admin/models/save') {
    if (req.method !== 'POST') {
      plain(res, 405, '保存接口只支持 POST')
      return true
    }
    if (!deps.sourceAllowed) {
      plain(res, 403, '来源地址不在 allowIps 白名单内')
      return true
    }
    void saveModelsRequest(req, res, deps)
    return true
  }

  /**
   * 重启网关。
   *
   * 按产品要求这一步**不需要 token**（与模型保存一致）。它的风险与保存不同：
   * 重启会让所有在途的 Agent 调用断开几十毫秒，所以额外加了两道**不依赖鉴权**
   * 的护栏：
   *
   * 1. **只接受 POST**：GET 会被浏览器预取、被截图工具触发、被代理重放。
   * 2. **必须带确认 JSON**（`{"confirm":true}`）：一个空的 POST 也可能是误触，
   *    而显式确认体至少能挡住「表单自动提交」这类意外。
   *
   * 这两道都挡不住一个**故意**调用它的本地进程——这正是「无需鉴权」的含义。
   * 页面上把这句话写出来，不假装它安全。
   */
  /**
   * 一键签到所有账号。
   *
   * 这是**真实写入**：会在每个账号上领取当日奖励。所以只接受 POST，且必须
   * 带 `{"confirm":true}`——一个空 POST 也能领取的话，任何误触都是真钱。
   */
  if (path === '/admin/checkin') {
    if (req.method !== 'POST') { plain(res, 405, '签到只支持 POST'); return true }
    if (!deps.sourceAllowed) { plain(res, 403, '来源地址不在 allowIps 白名单内'); return true }
    void checkinRequest(req, res, deps)
    return true
  }

  // 自动签到开关的保存。
  if (path === '/admin/checkin/save') {
    if (req.method !== 'POST') { plain(res, 405, '保存只支持 POST'); return true }
    if (!deps.sourceAllowed) { plain(res, 403, '来源地址不在 allowIps 白名单内'); return true }
    void checkinSaveRequest(req, res, deps)
    return true
  }

  /**
   * 扫码登录：开始 / 轮询。
   *
   * 不做「自己渲染二维码」：网关把上游的登录页 URL 给页面，用户在浏览器
   * 打开它、扫码、授权。这与上游插件的做法一致（它也是 window.open）。
   *
   * 登录成功后凭据**直接写进本机凭据库**（上游 `addOAuthAccount`），
   * 所以不需要 DSH 插件在场——这是网关能独立使用的关键一环。
   */
  if (path === '/admin/login/start') {
    if (req.method !== 'POST') { plain(res, 405, '只支持 POST'); return true }
    if (!deps.sourceAllowed) { plain(res, 403, '来源地址不在 allowIps 白名单内'); return true }
    void loginStartRequest(res, deps)
    return true
  }

  if (path === '/admin/login/poll') {
    if (req.method !== 'POST') { plain(res, 405, '只支持 POST'); return true }
    if (!deps.sourceAllowed) { plain(res, 403, '来源地址不在 allowIps 白名单内'); return true }
    void loginPollRequest(req, res, deps)
    return true
  }

  /**
   * 删除一个账号。
   *
   * 这是本页面**唯一不可逆**的操作：它删掉凭据库里的那个账号文件（上游的
   * `removeAccount`），并写入「已删除」记录以防重新扫描时又冒出来。
   *
   * 因此三道护栏，缺一不可：
   * 1. **必须 POST + `{"confirm":true}` + 回显账号名**：只发 confirm 挡不住
   *    「点错了行」，所以要页面把**它认为要删的账号名**发回来，服务端核对该
   *    名字确实对应那个 id 才动手。名字与 id 不符时拒绝——那说明页面与
   *    服务端看到的是两份不同的账号表。
   * 2. **页面用序号提交，不用 id**：延续本页的隐私约定（id 不出现在响应里）。
   * 3. **不能删掉最后一个账号**：删光之后网关没有任何可用凭据，而它自己
   *    不一定有扫码登录的入口可用（例如网络连不上登录服务）。留一个能用的
   *    是「让用户还能回来」的最低保证。
   */
  if (path === '/admin/account/remove') {
    if (req.method !== 'POST') { plain(res, 405, '删除只支持 POST'); return true }
    if (!deps.sourceAllowed) { plain(res, 403, '来源地址不在 allowIps 白名单内'); return true }
    void removeAccountRequest(req, res, deps)
    return true
  }

  /**
   * 保存账号备注（别名）。
   *
   * 它**不触发重启**：只影响显示，刷新页面即可。
   *
   * 这条分发曾经**整个漏掉**——`isAdminPath` 允许了这个路径、
   * `aliasSaveRequest` 函数也写好了，但这里没有 `if` 分支去调它。
   * 结果 POST 落到文件末尾的 `if (req.method !== 'GET') { 405 管理面只支持 GET }`
   * 兜底上，页面收到一段 **纯文本** 405，而前端按 JSON 解析 →
   * `SyntaxError: Unexpected token '管'`。
   */
  if (path === '/admin/account/alias') {
    if (req.method !== 'POST') { plain(res, 405, '保存备注只支持 POST'); return true }
    if (!deps.sourceAllowed) { plain(res, 403, '来源地址不在 allowIps 白名单内'); return true }
    void aliasSaveRequest(req, res, deps)
    return true
  }

  /**
   * 账号凭据的导出。
   *
   * **只接受 POST**：这是凭据明文（含 access_token），绝不能通过一个 GET URL
   * 拿到——那会进浏览器历史、进代理日志、进 `Referer`。页面用 POST 拿响应体
   * 再自己触发下载。
   */
  if (path === '/admin/accounts/export') {
    if (req.method !== 'POST') { plain(res, 405, '导出只支持 POST（凭据明文不该出现在 URL 里）'); return true }
    if (!deps.sourceAllowed) { plain(res, 403, '来源地址不在 allowIps 白名单内'); return true }
    void accountsExportRequest(req, res, deps)
    return true
  }

  /** 导入预览：解析文件、报告会导入哪几个账号（**不回显 token**）。 */
  if (path === '/admin/accounts/preview') {
    if (req.method !== 'POST') { plain(res, 405, '只支持 POST'); return true }
    if (!deps.sourceAllowed) { plain(res, 403, '来源地址不在 allowIps 白名单内'); return true }
    void accountsPreviewRequest(req, res, deps)
    return true
  }

  /** 导入：真正写库。 */
  if (path === '/admin/accounts/import') {
    if (req.method !== 'POST') { plain(res, 405, '只支持 POST'); return true }
    if (!deps.sourceAllowed) { plain(res, 403, '来源地址不在 allowIps 白名单内'); return true }
    void accountsImportRequest(req, res, deps)
    return true
  }

  /**
   * 读日志。
   *
   * 只读，**刻意不提供「清空」**：一个能改日志的界面，它的日志在追查问题时
   * 不可信。要看更早的历史，去读 `~/.dsh/journal.ndjson`（滚动后是 `.1`）。
   */
  if (path === '/admin/journal') {
    if (deps.journal === undefined) { json(res, 200, { ok: true, entries: [], total: 0, note: '本次运行没有启用日志' }); return true }
    const url = new URL(req.url ?? '/', 'http://localhost')

    /**
     * 日志的读取语义。
     *
     * ## 默认读磁盘
     *
     * 内存只留最近 500 条，而且**进程一重启就清空**——一个跑了一天的网关，
     * 重启后内存里只剩启动那一条。用户打开日志看到「1 条」会以为日志坏了。
     * 所以默认读磁盘历史；只有显式传 `memory=1` 才只看本次运行。
     *
     * ## 分页
     *
     * `page` 从 1 开始，`pageSize` 默认 50、上限 200。响应里回 `total` 与
     * `pageCount`，页面据此画分页控件——**服务端算总数**，不要页面自己猜
     * （它只看得到当前页）。
     */
    const kindParams = url.searchParams.getAll('kind').filter(k => k !== '')
    const fromMemory = url.searchParams.get('memory') === '1'
    const rawLimit = Number(url.searchParams.get('limit') ?? '200')
    const rawPage = Number(url.searchParams.get('page') ?? '1')
    const rawPageSize = Number(url.searchParams.get('pageSize') ?? '50')
    const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.trunc(rawLimit), 1), 500) : 200
    const pageSize = Number.isFinite(rawPageSize) ? Math.min(Math.max(Math.trunc(rawPageSize), 1), 200) : 50
    const page = Number.isFinite(rawPage) ? Math.max(Math.trunc(rawPage), 1) : 1
    void (async () => {
      try {
        // 先取满足条件的**全部**（上限 limit），再在内存里切页——
        // 日志是 NDJSON 追加文件，没有索引，随机定位代价比读一遍更高。
        const all = fromMemory
          ? deps.journal!.recent(limit, kindParams as never)
          : await deps.journal!.readFromDisk(limit, kindParams as never)
        const newestFirst = [...all].reverse()
        const total = newestFirst.length
        const pageCount = Math.max(1, Math.ceil(total / pageSize))
        const safePage = Math.min(page, pageCount)
        const start = (safePage - 1) * pageSize
        json(res, 200, {
          ok: true,
          entries: newestFirst.slice(start, start + pageSize),
          total,
          page: safePage,
          pageSize,
          pageCount,
          source: fromMemory ? 'memory' : 'disk',
          ...(deps.journal!.failures() > 0 ? { writeFailures: deps.journal!.failures() } : {}),
        })
      } catch (error) {
        json(res, 500, { ok: false, error: `读日志失败：${String(error)}` })
      }
    })()
    return true
  }

  /**
   * 探测账号可用性。
   *
   * ## 这个接口会**真实花积分**
   *
   * 每个账号发一次 25,000 token 的请求，实测单次约 0.72 积分。19 个账号一轮
   * 约 13.7 积分。所以三道护栏：
   * 1. 只接受 POST，且必须 `{"confirm":true}`——与删除、签到同一标准；
   * 2. 一次最多探测 N 个（默认全部，但显式传 `indexes` 可只探测几个）；
   * 3. 落在 journal 里，事后能查到「什么时候探了几个、花了多少」。
   */
  if (path === '/admin/probe') {
    if (req.method !== 'POST') { plain(res, 405, '探测只支持 POST'); return true }
    if (!deps.sourceAllowed) { plain(res, 403, '来源地址不在 allowIps 白名单内'); return true }
    void probeRequest(req, res, deps)
    return true
  }

  /**
   * 一键续期所有账号的 token。
   *
   * ## 为什么它不是「顺便在后台自动做」
   *
   * 续期会真实发上游 OAuth 请求。做成后台定时任务，用户就**不知道它发生过**
   * ——而续期失败时（refresh token 真过期）必须让用户知道「这个账号需要重新登录」，
   * 否则他只会看到账号某天突然变成「凭据被拒」。所以做成显式按钮。
   */
  if (path === '/admin/refresh-tokens') {
    if (req.method !== 'POST') { plain(res, 405, '续期只支持 POST'); return true }
    if (!deps.sourceAllowed) { plain(res, 403, '来源地址不在 allowIps 白名单内'); return true }
    void refreshTokensRequest(req, res, deps)
    return true
  }

  if (path === '/admin/capability/save') {
    if (req.method !== 'POST') { plain(res, 405, '保存只支持 POST'); return true }
    if (!deps.sourceAllowed) { plain(res, 403, '来源地址不在 allowIps 白名单内'); return true }
    void capabilitySaveRequest(req, res, deps)
    return true
  }

  if (path === '/admin/account/save') {
    if (req.method !== 'POST') {
      plain(res, 405, '保存接口只支持 POST')
      return true
    }
    if (!deps.sourceAllowed) {
      plain(res, 403, '来源地址不在 allowIps 白名单内')
      return true
    }
    void saveAccountRequest(req, res, deps)
    return true
  }

  if (path === '/admin/restart') {
    if (req.method !== 'POST') {
      plain(res, 405, '重启只支持 POST')
      return true
    }
    if (!deps.sourceAllowed) {
      plain(res, 403, '来源地址不在 allowIps 白名单内')
      return true
    }
    void restartRequest(req, res, deps)
    return true
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    plain(res, 405, '管理面只支持 GET')
    return true
  }

  // 来源白名单仍生效。它不是认证，但能挡住"同一个局域网里的别人"。
  if (!deps.sourceAllowed) {
    plain(res, 403, '来源地址不在 allowIps 白名单内')
    return true
  }

  void serve(res, deps, path)
  return true
}

/**
 * 处理保存模型配置的 POST。
 *
 * 只读写文件里的 `models` 一块（见 `save-models.ts`），因此这个"没有鉴权的
 * 写接口"能造成的最大损失是改错模型配置；它改不了 token、监听地址与账号。
 */
async function saveModelsRequest(req: IncomingMessage, res: ServerResponse, deps: AdminDeps): Promise<void> {
  let raw = ''
  try {
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of req) {
      const buffer = chunk as Buffer
      size += buffer.length
      // 这份 body 只是一份模型配置，几十 KB 就到顶了。
      if (size > 256 * 1024) {
        json(res, 413, { ok: false, error: '请求体过大' })
        return
      }
      chunks.push(buffer)
    }
    raw = Buffer.concat(chunks).toString('utf8')
  } catch (error) {
    json(res, 400, { ok: false, error: `读取请求失败：${String(error)}` })
    return
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    json(res, 400, { ok: false, error: `请求体不是合法 JSON：${String(error)}` })
    return
  }

  const payload = typeof parsed === 'object' && parsed !== null ? parsed as Record<string, unknown> : {}
  const normalized = normalizeModelsInput(payload.models)
  if (!normalized.ok) {
    json(res, 400, { ok: false, error: normalized.error })
    return
  }

  const result = await saveModels(deps.configPath, normalized.models)
  if (!result.ok) {
    deps.logger.warn(`saving models config failed: ${String(result.error)}`)
    json(res, 500, { ok: false, error: result.error })
    return
  }

  deps.logger.info('models config saved; restart the gateway for it to take effect')
  deps.journal?.info('config', '保存模型配置', '保存后网关自动重启')
  json(res, 200, {
    ok: true,
    models: result.models,
    // 说清楚什么时候生效：配置在启动时读入，所以必须重启。
    // 不写这句会让用户以为保存后立刻生效。
    note: '已保存，网关正在自动重启以使其生效。页面稍后会自动重连。',
  })
  await saveThenRestart(res, deps, '模型配置')
}

/**
 * 处理重启请求。
 *
 * 先把响应**写完**再重启：否则浏览器拿到的是一个被截断的连接，页面脚本会把它
 * 显示成「重启失败」，而实际上重启正在进行。
 */
/**
 * 保存成功后自动重启网关。
 *
 * ## 为什么必须「先答复、后重启」
 *
 * 重启会关掉监听 socket，正在进行的请求会被切断。如果先重启再答复，前端
 * 拿不到「保存成功」，用户看到的是一个失败的请求——而配置其实已经写进去了。
 * 所以顺序是：`json(...)` → 等 `finish` → 再 `restartProcess()`。
 *
 * ## 为什么不做成「前端保存后再调 /admin/restart」
 *
 * 那样会在中间留一个窗口：保存成功了但重启请求丢了（比如用户这时关了页面），
 * 于是配置与运行状态不一致，而**页面上不会有任何提示**。
 * 由服务端在同一次请求里接力，这个窗口不存在。
 *
 * 失败不静默：重启没起来会写 journal + stderr，`restart.log` 里有细节。
 */
async function saveThenRestart(res: ServerResponse, deps: AdminDeps, what: string): Promise<void> {
  // 先让响应刷出去。
  await new Promise(resolve => { res.once('finish', resolve); setTimeout(resolve, 200) })
  deps.journal?.info('lifecycle', `${what}保存后自动重启网关`)
  try {
    const result = await restartProcess({
      server: deps.server,
      host: deps.host,
      port: deps.port,
      logger: deps.logger,
    })
    if (!result.started) {
      deps.logger.error(`自动重启没有发生：${String(result.reason)}`)
    }
  } catch (error) {
    deps.logger.error('自动重启失败', error)
  }
}

async function restartRequest(req: IncomingMessage, res: ServerResponse, deps: AdminDeps): Promise<void> {
  let body = ''
  try {
    for await (const chunk of req) body += String(chunk)
  } catch {
    // 读不动 body 就不重启：一个读不完的请求不能触发一次中断。
    json(res, 400, { ok: false, error: '无法读取请求体' })
    return
  }

  let parsed: unknown = {}
  try {
    parsed = body.trim() === '' ? {} : JSON.parse(body)
  } catch {
    json(res, 400, { ok: false, error: '请求体不是合法 JSON' })
    return
  }
  const confirm = typeof parsed === 'object' && parsed !== null
    ? (parsed as Record<string, unknown>).confirm
    : undefined
  if (confirm !== true) {
    json(res, 400, { ok: false, error: '需要在请求体里显式声明 {"confirm":true}' })
    return
  }

  // 先把「即将重启」答复出去，再动服务器。
  json(res, 200, {
    ok: true,
    note: '正在重启。页面会自动重连；若 15 秒内仍未恢复，请查看 ~/.workbuddy-gateway/restart.log。',
  })

  // 等响应真正刷出去，再进入重启流程。
  await new Promise(resolve => { res.once('finish', resolve); setTimeout(resolve, 200) })

  const result = await restartProcess({
    server: deps.server,
    host: deps.host,
    port: deps.port,
    logger: deps.logger,
  })
  if (!result.started) {
    deps.logger.error(`restart did not happen: ${String(result.reason)}`)
  }
}

/** 保存账号池配置。与模型保存同一条纪律：只改 account 里那几个键。 */
async function saveAccountRequest(req: IncomingMessage, res: ServerResponse, deps: AdminDeps): Promise<void> {
  let raw = ''
  try {
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of req) {
      const buffer = chunk as Buffer
      size += buffer.length
      if (size > 256 * 1024) {
        json(res, 413, { ok: false, error: '请求体过大' })
        return
      }
      chunks.push(buffer)
    }
    raw = Buffer.concat(chunks).toString('utf8')
  } catch (error) {
    json(res, 400, { ok: false, error: `读取请求失败：${String(error)}` })
    return
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    json(res, 400, { ok: false, error: `请求体不是合法 JSON：${String(error)}` })
    return
  }

  const payload = typeof parsed === 'object' && parsed !== null ? parsed as Record<string, unknown> : {}
  const rawAccount = typeof payload.account === 'object' && payload.account !== null
    ? { ...(payload.account as Record<string, unknown>) }
    : {}

  /**
   * 页面提交的是**行序号**而不是账号 id（隐私：id 不能出现在 HTTP 响应里，
   * 所以也不能出现在页面表单里）。这里用当次的账号表把序号映射回 id。
   *
   * 顺序必须与页面渲染时一致：两次采集之间若账号表变动（App 重新登录），
   * 序号可能错位。所以采集失败时**拒绝保存**，而不是猜一个映射。
   */
  let memberIndexes: unknown = rawAccount.poolMemberIndexes
  delete rawAccount.poolMemberIndexes
  if (Array.isArray(memberIndexes)) {
    let accounts
    try {
      accounts = await deps.runtime.accounts()
    } catch (error) {
      json(res, 500, { ok: false, error: `无法读取账号表，为避免把成员映射错账号，本次保存已取消：${String(error)}` })
      return
    }
    const resolved: string[] = []
    for (const entry of memberIndexes) {
      // 哨兵值直接透传（它表示"一个都不选"）。
      if (entry === '__none__') { resolved.push('__none__'); continue }
      const index = typeof entry === 'number' ? entry : Number(entry)
      if (!Number.isInteger(index) || index < 0 || index >= accounts.length) {
        json(res, 400, { ok: false, error: `账号序号 ${JSON.stringify(entry)} 超出范围（共 ${String(accounts.length)} 个账号）` })
        return
      }
      resolved.push(accounts[index].id)
    }
    rawAccount.poolMembers = resolved
  }

  const normalized = normalizeAccountInput(rawAccount)
  if (!normalized.ok) {
    json(res, 400, { ok: false, error: normalized.error })
    return
  }

  const result = await saveAccount(deps.configPath, normalized.account)
  if (!result.ok) {
    deps.logger.warn(`saving account config failed: ${String(result.error)}`)
    json(res, 500, { ok: false, error: result.error })
    return
  }
  deps.logger.info('account pool config saved; restart the gateway for it to take effect')
  json(res, 200, { ok: true, account: result.account, note: '已保存，网关正在自动重启以使其生效。页面稍后会自动重连。' })
  // 账号池配置在启动时读入，所以保存后必须重启才生效。
  await saveThenRestart(res, deps, '账号池配置')
}


/** 一键签到。 */
async function checkinRequest(req: IncomingMessage, res: ServerResponse, deps: AdminDeps): Promise<void> {
  let body = ''
  try {
    for await (const chunk of req) body += String(chunk)
  } catch {
    json(res, 400, { ok: false, error: '无法读取请求体' })
    return
  }
  let parsed: unknown = {}
  try {
    parsed = body.trim() === '' ? {} : JSON.parse(body)
  } catch {
    json(res, 400, { ok: false, error: '请求体不是合法 JSON' })
    return
  }
  const confirm = typeof parsed === 'object' && parsed !== null
    ? (parsed as Record<string, unknown>).confirm
    : undefined
  if (confirm !== true) {
    json(res, 400, { ok: false, error: '签到是真实领取，需要在请求体里声明 {"confirm":true}' })
    return
  }

  try {
    const summary = await checkinAll({ runtime: deps.runtime, account: deps.config.account })
    deps.logger.info(
      `手动签到：${String(summary.claimed)} 领取、${String(summary.already)} 已签、`
      + `${String(summary.skipped)} 跳过、${String(summary.failed)} 失败`,
    )
    deps.journal?.write('checkin', summary.failed > 0 ? 'warn' : 'info',
      `手动签到：领取 ${String(summary.claimed)}、已签 ${String(summary.already)}、跳过 ${String(summary.skipped)}、失败 ${String(summary.failed)}`,
      summary.failed > 0
        ? summary.outcomes.filter(e => e.status === 'failed').map(e => `${e.accountName}: ${e.error ?? '未知'}`).slice(0, 3).join('；')
        : undefined)
    // 只回**账号名**，不回 id（与整页一致的隐私约定）。
    json(res, 200, {
      ok: true,
      summary: {
        atMs: summary.atMs,
        claimed: summary.claimed,
        already: summary.already,
        skipped: summary.skipped,
        failed: summary.failed,
        outcomes: summary.outcomes.map(entry => ({
          name: entry.accountName,
          status: entry.status,
          ...(entry.credit === undefined ? {} : { credit: entry.credit }),
          ...(entry.streakDays === undefined ? {} : { streakDays: entry.streakDays }),
          ...(entry.error === undefined ? {} : { error: entry.error }),
        })),
      },
    })
  } catch (error) {
    deps.logger.error('checkin failed', error)
    json(res, 500, { ok: false, error: `签到失败：${String(error)}` })
  }
}

/** 保存自动签到配置。 */
async function checkinSaveRequest(req: IncomingMessage, res: ServerResponse, deps: AdminDeps): Promise<void> {
  let raw = ''
  try {
    for await (const chunk of req) raw += String(chunk)
  } catch {
    json(res, 400, { ok: false, error: '无法读取请求体' })
    return
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    json(res, 400, { ok: false, error: '请求体不是合法 JSON' })
    return
  }
  const payload = typeof parsed === 'object' && parsed !== null ? parsed as Record<string, unknown> : {}
  const normalized = normalizeCheckinInput(payload.checkin)
  if (!normalized.ok) { json(res, 400, { ok: false, error: normalized.error }); return }
  const result = await saveCheckin(deps.configPath, normalized.checkin)
  if (!result.ok) { json(res, 500, { ok: false, error: result.error }); return }
  deps.logger.info('checkin config saved; restart the gateway for it to take effect')
  deps.journal?.info('config', '保存自动签到配置', '保存后网关自动重启')
  json(res, 200, {
    ok: true,
    checkin: normalized.checkin,
    note: '已保存，网关正在自动重启以使其生效。页面稍后会自动重连。',
  })
  await saveThenRestart(res, deps, '自动签到配置')
}

/** 保存「能力」配置。 */
async function capabilitySaveRequest(req: IncomingMessage, res: ServerResponse, deps: AdminDeps): Promise<void> {
  let raw = ''
  try {
    for await (const chunk of req) raw += String(chunk)
  } catch {
    json(res, 400, { ok: false, error: '无法读取请求体' })
    return
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    json(res, 400, { ok: false, error: '请求体不是合法 JSON' })
    return
  }
  const payload = typeof parsed === 'object' && parsed !== null ? parsed as Record<string, unknown> : {}
  const normalized = normalizeCapabilityInput(payload.capability)
  if (!normalized.ok) { json(res, 400, { ok: false, error: normalized.error }); return }
  const result = await saveCapability(deps.configPath, normalized.capability)
  if (!result.ok) { json(res, 500, { ok: false, error: result.error }); return }
  deps.logger.info('capability config saved; restart the gateway for it to take effect')
  deps.journal?.info('config', '保存能力配置', '保存后网关自动重启')
  json(res, 200, {
    ok: true,
    capability: normalized.capability,
    note: '已保存，网关正在自动重启以使其生效。页面稍后会自动重连。',
  })
  await saveThenRestart(res, deps, '能力配置')
}

/** 开始一次扫码登录。 */
async function loginStartRequest(res: ServerResponse, deps: AdminDeps): Promise<void> {
  try {
    const started = await oauthStart({ region: deps.config.account.region })
    if ('error' in started) {
      json(res, 502, { ok: false, error: started.error })
      return
    }
    deps.logger.info(`扫码登录：已发起（region=${deps.config.account.region}）`)
    deps.journal?.info('account', '发起扫码登录')
    json(res, 200, {
      ok: true,
      loginId: started.loginId,
      loginUrl: started.loginUrl,
      expiresAtMs: started.expiresAtMs,
      pollIntervalMs: OAUTH_POLL_INTERVAL_MS,
      note: '请在浏览器打开 loginUrl 完成扫码授权；页面会自动轮询结果。',
    })
  } catch (error) {
    deps.logger.error('starting the sign-in failed', error)
    json(res, 500, { ok: false, error: `发起登录失败：${String(error)}` })
  }
}

/** 轮询一次登录结果；成功后把凭据写进凭据库。 */
async function loginPollRequest(req: IncomingMessage, res: ServerResponse, deps: AdminDeps): Promise<void> {
  let raw = ''
  try {
    for await (const chunk of req) raw += String(chunk)
  } catch {
    json(res, 400, { ok: false, error: '无法读取请求体' })
    return
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    json(res, 400, { ok: false, error: '请求体不是合法 JSON' })
    return
  }
  const loginId = typeof parsed === 'object' && parsed !== null
    ? (parsed as Record<string, unknown>).loginId
    : undefined
  if (typeof loginId !== 'string' || loginId === '') {
    json(res, 400, { ok: false, error: '缺少 loginId' })
    return
  }

  try {
    const result = await oauthPoll({ loginId, region: deps.config.account.region })
    if (!result.done) {
      json(res, 200, { ok: true, done: false })
      return
    }
    if ('error' in result) {
      json(res, 200, { ok: false, done: true, error: result.error })
      return
    }

    // 写进凭据库。这一步是这个接口存在的主要目的：不依赖 DSH 插件。
    const accountId = await deps.runtime.store.addOAuthAccount(result.account)
    deps.logger.info(`扫码登录：成功，账号已写入凭据库（${String(result.account.nickname ?? '未命名')}）`)
    deps.journal?.info('account', `扫码登录成功，新增账号「${result.account.nickname ?? '未命名'}」`)
    json(res, 200, {
      ok: true,
      done: true,
      // 只回名字，不回 uid/token（与整页的隐私约定一致）。
      accountName: result.account.nickname ?? '(未命名账号)',
      accountId,
      note: '登录成功，账号已加入凭据库。刷新页面即可看到它。',
    })
  } catch (error) {
    deps.logger.error('sign-in poll failed', error)
    json(res, 500, { ok: false, error: `登录失败：${String(error)}` })
  }
}

/**
 * 删除账号。
 *
 * 请求体：`{ confirm: true, index: <账号表里的行序号>, expectName: '<账号名>' }`
 *
 * **为什么还要 expectName**：序号是「第几行」，而两次采集之间账号表可能变动
 * （扫码登录刚加了一个、上游下线了一个）。只靠序号，一次过早的点击就可能删掉
 * 另一个账号。让页面把它显示的**名字**一起发回来、服务端核对，就把「看到的那一行」
 * 与「要删的那一条」绑在一起了。
 */
async function removeAccountRequest(req: IncomingMessage, res: ServerResponse, deps: AdminDeps): Promise<void> {
  let raw = ''
  try {
    for await (const chunk of req) raw += String(chunk)
  } catch {
    json(res, 400, { ok: false, error: '无法读取请求体' })
    return
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    json(res, 400, { ok: false, error: '请求体不是合法 JSON' })
    return
  }
  const payload = typeof parsed === 'object' && parsed !== null ? parsed as Record<string, unknown> : {}
  if (payload.confirm !== true) {
    json(res, 400, { ok: false, error: '删除不可撤销，需要在请求体里声明 {"confirm":true}' })
    return
  }
  const index = typeof payload.index === 'number' ? payload.index : Number(payload.index)
  if (!Number.isInteger(index) || index < 0) {
    json(res, 400, { ok: false, error: '缺少有效的账号序号' })
    return
  }
  const expectName = typeof payload.expectName === 'string' ? payload.expectName : ''

  let accounts
  try {
    accounts = await deps.runtime.accounts()
  } catch (error) {
    json(res, 500, { ok: false, error: `无法读取账号表：${String(error)}` })
    return
  }

  if (index >= accounts.length) {
    json(res, 400, { ok: false, error: `账号序号 ${String(index)} 超出范围（共 ${String(accounts.length)} 个）` })
    return
  }
  const target = accounts[index]

  // 名字核对：页面认为要删的那个账号，必须就是这一行。
  if (expectName !== '' && target.name !== expectName) {
    json(res, 409, {
      ok: false,
      error: `账号表已变化：第 ${String(index)} 行现在是「${target.name}」，不是「${expectName}」。`
        + '请刷新页面确认后再删。',
    })
    return
  }

  // 不允许删掉最后一个能用凭据的账号。
  if (accounts.length <= 1) {
    json(res, 409, {
      ok: false,
      error: '这是最后一个账号，删掉之后网关就没有可用凭据了。请先扫码登录添加一个新账号。',
    })
    return
  }

  try {
    const removed = await deps.runtime.store.removeAccount(target.id)
    deps.logger.info(`删除账号：${target.name}（本次${removed ? '已删除' : '已不存在'}）`)
    deps.journal?.warn('account', `删除账号「${target.name}」`,
      removed ? '凭据文件已删除，并记入「已删除」名单' : '凭据文件本来就不存在')
    json(res, 200, {
      ok: true,
      // 只回名字，不回 id（与整页的隐私约定一致）。
      removedName: target.name,
      existed: removed,
      note: removed
        ? '账号已从凭据库删除，并记入「已删除」名单，重新扫描不会再出现。'
        : '这个账号的凭据文件本来就不存在；已记入「已删除」名单以防再被扫回来。',
    })
  } catch (error) {
    deps.logger.error('removing the account failed', error)
    json(res, 500, { ok: false, error: `删除失败：${String(error)}` })
  }
}

/**
 * 探测账号可用性（真实花钱）。
 *
 * 用**网关自己**的探测，不读上游的池文件——用户要求独立。
 */
async function probeRequest(req: IncomingMessage, res: ServerResponse, deps: AdminDeps): Promise<void> {
  if (deps.probeRepo === undefined) {
    json(res, 500, { ok: false, error: '探测仓库没有初始化' })
    return
  }
  let payload: Record<string, unknown> = {}
  try {
    const raw = await readBody(req)
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed === 'object' && parsed !== null) payload = parsed as Record<string, unknown>
  } catch {
    json(res, 400, { ok: false, error: '请求体不是合法 JSON' })
    return
  }
  if (payload['confirm'] !== true) {
    json(res, 400, {
      ok: false,
      error: '探测会真实花积分（每账号一次约 25k token 的请求）。需要在请求体里声明 {"confirm":true}',
    })
    return
  }

  // 用哪个模型探测：优先第一个启用的模型，其次是显式指定的。
  /**
   * 用哪个模型探测。优先级：
   * 1. 请求里显式指定的（页面选择器会传）
   * 2. **配置里记住的**（`upstream.probeModel`）——这是用户要求「以后都用这个」
   * 3. 第一个启用的模型（兜底）
   *
   * 第 2 条是关键：配置里记住的那个值才是默认值，不能每次回退到第一个模型。
   */
  const requestedModel = typeof payload['model'] === 'string' ? payload['model'] : ''
  const savedModel = deps.config.upstream.probeModel ?? ''
  const models = deps.config.models.enabledModelIds
  const modelId = requestedModel !== '' ? requestedModel : (savedModel !== '' ? savedModel : (models[0] ?? ''))
  if (modelId === '') {
    json(res, 400, {
      ok: false,
      error: '没有可用的模型。请先在「模型」分栏里勾选至少一个启发模型——探测需要一个真实的模型来发请求。',
    })
    return
  }

  let accounts
  try {
    accounts = await deps.runtime.accounts()
  } catch (error) {
    json(res, 500, { ok: false, error: `无法读取账号表：${String(error)}` })
    return
  }
  const indexes = Array.isArray(payload['indexes'])
    ? (payload['indexes'] as unknown[]).map(Number).filter(Number.isInteger)
    : undefined
  const targets = indexes === undefined || indexes.length === 0
    ? accounts
    : indexes.map(index => accounts[index]).filter((entry): entry is NonNullable<typeof entry> => entry !== undefined)
  if (targets.length === 0) {
    json(res, 400, { ok: false, error: '没有要探测的账号' })
    return
  }

  deps.logger.info(`探测 ${String(targets.length)} 个账号（model=${modelId}，每账号约 25k token）`)
  deps.journal?.warn('account', `开始探测 ${String(targets.length)} 个账号`,
    `model=${modelId}，每账号约 25k token，会真实消耗积分`)

  const results: Record<string, ProbeResult> = {}
  /** 本轮探测的累计用量。全是**真实消耗**，必须进账本。 */
  const total = { credit: 0, inputTokens: 0, outputTokens: 0, thinkingTokens: 0, cacheHitTokens: 0 }
  for (const entry of targets) {
    const result = await probeOne({ runtime: deps.runtime, accountId: entry.id, modelId })
    results[entry.id] = result
    total.credit += result.creditSpent ?? 0
    total.inputTokens += result.inputTokens ?? 0
    total.outputTokens += result.outputTokens ?? 0
    total.thinkingTokens += result.thinkingTokens ?? 0
    total.cacheHitTokens += result.cacheHitTokens ?? 0
  }
  deps.probeRepo.setMany(results)
  /**
   * 记账：**积分与 token 一起记**。
   *
   * 原来这里只传了 `{ credit: totalCredit }`——探测的 token 完全没进账本。
   * 于是页面上「当日消耗积分」含探测、「当日消耗 Token」不含，两个数口径
   * 不一致，而且 Token 偏小（每次探测约 25k 输入 token）。
   */
  /**
   * 记账：积分 / token / **请求次数**。
   *
   * `requests` 必须显式传——探测是「N 个账号各发一次真实请求」，而
   * `record()` 默认每次调用只 `+1`。不传的话 18 次请求只记成 1 次，
   * 页面上「请求次数」严重偏小，而积分与 token 却是对的。
   *
   * 用 `targets.length` 而不是成功数：**失败的那次也真实发了请求**，
   * 上游照样计入额度。按「实际发生了几次上游调用」记才是对的。
   */
  deps.spend?.record({
    credit: total.credit,
    inputTokens: total.inputTokens,
    outputTokens: total.outputTokens,
    thinkingTokens: total.thinkingTokens,
    cacheHitTokens: total.cacheHitTokens,
    requests: targets.length,
  })

  const summary = Object.values(results).reduce<Record<string, number>>((acc, result) => {
    acc[result.outcome] = (acc[result.outcome] ?? 0) + 1
    return acc
  }, {})
  deps.journal?.info('account',
    `探测完成：${targets.length} 个账号`
      + (total.credit > 0 ? `，消耗 ${total.credit.toFixed(2)} 积分` : '')
      + (total.inputTokens + total.outputTokens > 0
        ? `，${String(total.inputTokens + total.outputTokens)} token`
        : ''),
    Object.entries(summary).map(([k, v]) => `${k}=${String(v)}`).join('，'))

  json(res, 200, {
    ok: true,
    model: modelId,
    probed: targets.length,
    creditSpent: Number(total.credit.toFixed(4)),
    /** 本轮探测消耗的 token（输入 / 输出 / 思考 / 缓存命中）。 */
    tokens: {
      input: total.inputTokens,
      output: total.outputTokens,
      thinking: total.thinkingTokens,
      cacheHit: total.cacheHitTokens,
    },
    summary,
    results: targets.map(entry => {
      const result = results[entry.id]
      return {
        index: entriesIndexOf(accounts, entry),
        name: entry.name,
        outcome: result.outcome,
        /**
         * 探测用的模型：限流是**按模型**判定的，页面必须能说清
         * 「是哪个模型被限流」——否则「限流」这个说法就没有前提。
         * 前端增量更新单元格时也需要它。
         */
        modelId,
        ...(result.elapsedMs === undefined ? {} : { elapsedMs: result.elapsedMs }),
        ...(result.retryAtMs === undefined ? {} : { retryAtMs: result.retryAtMs }),
        ...(result.creditSpent === undefined ? {} : { creditSpent: result.creditSpent }),
        ...(result.message === undefined ? {} : { message: result.message.slice(0, 160) }),
      }
    }),
    note: '探测完成。结论已保存到网关自己的探测文件，与上游无关。刷新页面即可看到。',
  })
}

/** 按账号对象找回它的原始下标（页面用的序号）。 */
function entriesIndexOf(list: Array<{ id: string }>, target: { id: string }): number {
  return list.findIndex(entry => entry.id === target.id)
}

/**
 * 一键续期所有账号。
 *
 * 逐个续期，**既不并发也不中断**：某个账号失败不该让后面的账号不被尝试。
 */
async function refreshTokensRequest(req: IncomingMessage, res: ServerResponse, deps: AdminDeps): Promise<void> {
  let payload: Record<string, unknown> = {}
  try {
    const raw = await readBody(req)
    const parsed: unknown = raw.trim() === '' ? {} : JSON.parse(raw)
    if (typeof parsed === 'object' && parsed !== null) payload = parsed as Record<string, unknown>
  } catch {
    json(res, 400, { ok: false, error: '请求体不是合法 JSON' })
    return
  }

  let accounts
  try {
    accounts = await deps.runtime.accounts()
  } catch (error) {
    json(res, 500, { ok: false, error: `无法读取账号表：${String(error)}` })
    return
  }

  // 只续指定的（页面点单行按钮），或全部。
  const indexes = Array.isArray(payload['indexes'])
    ? (payload['indexes'] as unknown[]).map(Number).filter(Number.isInteger)
    : undefined
  const targets = indexes === undefined || indexes.length === 0
    ? accounts
    : indexes.map(index => accounts[index]).filter((entry): entry is NonNullable<typeof entry> => entry !== undefined)
  if (targets.length === 0) {
    json(res, 400, { ok: false, error: '没有要续期的账号' })
    return
  }

  deps.logger.info(`续期 ${String(targets.length)} 个账号的 token`)
  deps.journal?.info('account', `开始续期 ${String(targets.length)} 个账号的 token`)

  /**
   * 限并发 4 个。
   *
   * 实测单账号约 530ms：串行 19 个要 10 秒以上，页面看着像卡死；
   * 而无限制并发会同时向上游打 19 个 OAuth 请求——那正是上游按频率限流的
   * 触发条件。与 `creditsOfMany` 用的是同一个折中值，理由也一样。
   */
  const REFRESH_CONCURRENCY = 4
  const results: Array<Record<string, unknown>> = []
  let ok = 0
  let failed = 0
  let unchanged = 0
  for (let offset = 0; offset < targets.length; offset += REFRESH_CONCURRENCY) {
    const batch = targets.slice(offset, offset + REFRESH_CONCURRENCY)
    const settled = await Promise.all(batch.map(async entry => ({
      entry,
      outcome: await deps.runtime.refreshAccount(entry.id),
    })))
    for (const { entry, outcome } of settled) {
      if (outcome.ok) {
        if (outcome.refreshed === true) ok++
        else unchanged++
      } else {
        failed++
      }
      results.push({
        index: accounts.findIndex(candidate => candidate.id === entry.id),
        name: entry.name,
        ok: outcome.ok,
        ...(outcome.refreshed === undefined ? {} : { refreshed: outcome.refreshed }),
        ...(outcome.reason === undefined ? {} : { reason: outcome.reason }),
        ...(outcome.accessExpiresAtMs === undefined ? {} : { accessExpiresAtMs: outcome.accessExpiresAtMs }),
        ...(outcome.refreshExpiresAtMs === undefined ? {} : { refreshExpiresAtMs: outcome.refreshExpiresAtMs }),
      })
    }
  }

  deps.journal?.[failed > 0 ? 'warn' : 'info']('account',
    `续期完成：成功 ${String(ok)} 个${unchanged > 0 ? `，无需续期 ${String(unchanged)} 个` : ''}${failed > 0 ? `，失败 ${String(failed)} 个` : ''}`,
    failed > 0 ? '失败的账号需要去桌面 App 重新登录' : '')

  json(res, 200, {
    ok: true,
    total: targets.length,
    refreshed: ok,
    unchanged,
    failed,
    results,
    note: failed > 0
      ? '有账号续期失败。这通常说明它的 refresh token 真的过期了，需要去 WorkBuddy 桌面 App 重新登录。'
      : '续期完成。刷新页面即可看到新的到期时间。',
  })
}

/** 保存一个账号的备注。 */
async function aliasSaveRequest(req: IncomingMessage, res: ServerResponse, deps: AdminDeps): Promise<void> {
  let payload: Record<string, unknown> = {}
  try {
    const raw = await readBody(req)
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed === 'object' && parsed !== null) payload = parsed as Record<string, unknown>
  } catch {
    json(res, 400, { ok: false, error: '请求体不是合法 JSON' })
    return
  }
  const index = Number(payload['index'])
  if (!Number.isInteger(index) || index < 0) {
    json(res, 400, { ok: false, error: '缺少有效的账号序号' })
    return
  }
  const alias = typeof payload['alias'] === 'string' ? payload['alias'] : ''
  if (alias.length > 60) {
    json(res, 400, { ok: false, error: '备注最多 60 个字符' })
    return
  }
  try {
    const accounts = await deps.runtime.accounts()
    const target = accounts[index]
    if (target === undefined) {
      json(res, 400, { ok: false, error: `账号序号 ${String(index)} 超出范围（共 ${String(accounts.length)} 个）` })
      return
    }
    const result = await saveAlias(deps.configPath, target.id, alias)
    if (!result.ok) { json(res, 500, { ok: false, error: result.error }); return }
    deps.journal?.info('account',
      result.alias === '' ? `清除账号「${target.name}」的备注` : `设置账号「${target.name}」的备注为「${result.alias ?? ''}」`)
    json(res, 200, { ok: true, alias: result.alias, note: '已保存。刷新页面即可看到；这一项不需要重启网关。' })
  } catch (error) {
    json(res, 500, { ok: false, error: `保存备注失败：${String(error)}` })
  }
}

/** 读请求体（这几个接口都可能很大，账号文件能到几百 KB）。 */
async function readBody(req: IncomingMessage): Promise<string> {
  let raw = ''
  for await (const chunk of req) raw += String(chunk)
  return raw
}

/** 导出账号凭据。 */
async function accountsExportRequest(req: IncomingMessage, res: ServerResponse, deps: AdminDeps): Promise<void> {
  let payload: Record<string, unknown> = {}
  try {
    const raw = await readBody(req)
    if (raw.trim() !== '') {
      const parsed: unknown = JSON.parse(raw)
      if (typeof parsed === 'object' && parsed !== null) payload = parsed as Record<string, unknown>
    }
  } catch {
    json(res, 400, { ok: false, error: '请求体不是合法 JSON' })
    return
  }

  // `indexes`：页面勾选了哪些行（序号，不用 id）。
  let accountIds: string[] | undefined
  const indexes = Array.isArray(payload['indexes']) ? payload['indexes'] as unknown[] : undefined
  try {
    const accounts = await deps.runtime.accounts()
    if (indexes !== undefined && indexes.length > 0) {
      accountIds = []
      for (const value of indexes) {
        const index = Number(value)
        const entry = accounts[index]
        if (entry !== undefined) accountIds.push(entry.id)
      }
      if (accountIds.length === 0) {
        json(res, 400, { ok: false, error: '勾选的账号都不存在，请刷新页面后重试' })
        return
      }
    }

    const result = await exportAccounts({
      ...(accountIds === undefined ? {} : { accountIds }),
      runtime: deps.runtime,
      // 备注跟着文件走，导到另一台机器上仍显示同一条备注。
      aliases: deps.config.accountAliases ?? {},
    })
    deps.logger.info(`导出账号凭据：${String(result.count)} 条（region=${result.region}）`)
    deps.journal?.warn('account', `导出 ${String(result.count)} 个账号的凭据`,
      '导出文件含 access_token 明文')
    // 响应体就是文件内容；页面据此生成下载。
    json(res, 200, {
      ok: true,
      count: result.count,
      region: result.region,
      filename: `workbuddy-accounts-${result.region}-${new Date(result.exportedAtMs).toISOString().slice(0, 10)}.json`,
      text: result.text,
      // 明确提醒：这个文件就是凭据。
      warning: '这个文件里含 access_token 明文，拿到它就能花这些账号的积分。请只放在可信位置，用完及时删除。',
    })
  } catch (error) {
    deps.logger.error('exporting accounts failed', error)
    json(res, 500, { ok: false, error: `导出失败：${String(error)}` })
  }
}

/** 解析并预览导入文件。 */
async function accountsPreviewRequest(req: IncomingMessage, res: ServerResponse, deps: AdminDeps): Promise<void> {
  let text = ''
  try {
    const raw = await readBody(req)
    const parsed: unknown = JSON.parse(raw)
    const value = typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>)['text'] : undefined
    text = typeof value === 'string' ? value : ''
  } catch {
    json(res, 400, { ok: false, error: '请求体不是合法 JSON' })
    return
  }
  try {
    const preview = previewTransferFile(text)
    json(res, 200, { ok: true, ...preview })
  } catch (error) {
    json(res, 400, { ok: false, error: String(error instanceof Error ? error.message : error) })
  }
  void deps
}

/** 导入账号凭据。 */
async function accountsImportRequest(req: IncomingMessage, res: ServerResponse, deps: AdminDeps): Promise<void> {
  let text = ''
  let indexes: number[] | undefined
  try {
    const raw = await readBody(req)
    const parsed: unknown = JSON.parse(raw)
    const payload = typeof parsed === 'object' && parsed !== null ? parsed as Record<string, unknown> : {}
    text = typeof payload['text'] === 'string' ? payload['text'] : ''
    if (Array.isArray(payload['indexes'])) {
      indexes = (payload['indexes'] as unknown[]).map(Number).filter(Number.isInteger)
    }
  } catch {
    json(res, 400, { ok: false, error: '请求体不是合法 JSON' })
    return
  }
  try {
    const result = await importAccounts({
      runtime: deps.runtime,
      text,
      ...(indexes === undefined ? {} : { indexes }),
    })
    deps.logger.info(
      `导入账号凭据：新增 ${String(result.imported)}、刷新 ${String(result.refreshed)}、跳过 ${String(result.skipped)}`,
    )
    deps.journal?.info('account', `导入账号：新增 ${String(result.imported)}、刷新 ${String(result.refreshed)}、跳过 ${String(result.skipped)}`)
    // 备注单独写进配置（凭据进 vault、备注进配置，两件事分开）。
    let aliasCount = 0
    for (const [accountId, alias] of Object.entries(result.aliases)) {
      const saved = await saveAlias(deps.configPath, accountId, alias).catch(() => ({ ok: false }))
      if (saved.ok) aliasCount++
    }
    if (aliasCount > 0) deps.journal?.info('account', `导入备注 ${String(aliasCount)} 条`)
    json(res, 200, {
      ok: true,
      imported: result.imported,
      refreshed: result.refreshed,
      skipped: result.skipped,
      entries: result.entries,
      aliasCount,
      note: '导入完成。账号列表已更新，无需重启网关即可使用（凭据是每次请求现取的）。',
    })
  } catch (error) {
    deps.logger.error('importing accounts failed', error)
    json(res, 400, { ok: false, error: String(error instanceof Error ? error.message : error) })
  }
}

function json(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(value))
}

async function serve(res: ServerResponse, deps: AdminDeps, path: string): Promise<void> {
  let snapshot: DiagnosticsSnapshot
  try {
    const fileKeys = await readFileKeys(deps.configPath)

    /**
     * 读快照时**重新加载**配置文件，而不是用启动时的 `deps.config`。
     *
     * 这个缺陷是用户报的「账号列表没有显示备注名称」：
     * `deps.config` 是**启动那一刻**的快照，别名保存进文件之后它并不知道，
     * 于是页面上永远看不到备注——而接口的 note 却写着「刷新页面即可看到」，
     * 那是一句假承诺。
     *
     * 为什么只对**展示**重新加载：运行期真正生效的配置（模型白名单、池成员、
     * 能力开关）仍然取自 `deps.config`，因为它们决定请求怎么走，而改变它们
     * 需要重启——这是刻意的。这里只让**显示**跟上文件，不改变任何判定。
     *
     * 加载失败时退回 `deps.config`：一个读不动的配置文件不该让整页白屏。
     */
    let liveConfig = deps.config
    try {
      const reloaded = await loadConfig({ path: deps.configPath })
      liveConfig = reloaded.config
    } catch {
      // 保持启动时的配置。
    }

    snapshot = await collectDiagnostics({
      config: liveConfig,
      runtime: deps.runtime,
      bridge: deps.bridge,
      gatewayVersion: deps.gatewayVersion,
      fileKeys,
      envKeys: envKeysOf(),
      // 把调度器的状态接进去。它自己不会出现在快照里，除非这里显式传——
      // 第一版漏了这一行，于是页面上「下次自动执行」永远显示不出来。
      ...(deps.checkinScheduler === undefined ? {} : { checkinState: () => deps.checkinScheduler!.state() }),
      ...(deps.tokenRefreshScheduler === undefined
        ? {}
        : { tokenRefreshState: () => deps.tokenRefreshScheduler!.state() }),
      ...(deps.probeRepo === undefined ? {} : {
        probeSource: () => deps.probeRepo!.all(),
        probeResults: deps.probeRepo!.all(),
      }),
      ...(deps.spend === undefined ? {} : {
        spend: {
          today: () => deps.spend!.today(),
          day: () => localDayKeyOfSpend(),
          recentDays: (count: number) => deps.spend!.recentDays(count),
        },
      }),
    })
    // 出站前一步脱敏：账号 id 是池判定的输入，但不该出现在任何 HTTP 响应里。
    snapshot = stripAccountIds(snapshot)
  } catch (error) {
    deps.logger.error('collecting diagnostics failed', error)
    plain(res, 500, `采集诊断数据失败：${String(error)}`)
    return
  }

  if (path === '/admin/diagnostics.json') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(JSON.stringify(snapshot, null, 2))
    return
  }

  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  res.end(renderPage(snapshot))
}

function plain(res: ServerResponse, status: number, message: string): void {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
  res.end(message)
}
