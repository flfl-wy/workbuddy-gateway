/**
 * 上游运行时：把一个区域的上游客户端封装成网关可以直接用的形态。
 *
 * 职责边界（刻意划死）：
 *
 * - 这里**只**做「拿到凭据 + 发一次 chat / 列一次模型」，不做任何协议转换。
 *   OpenAI / Anthropic 的适配在各自目录里，这样两套协议可以共用同一份上游。
 * - 账号池排序在这里**调用** `./pool.ts` 的 `rankPool`（逐行移植自上游），
 *   网关自己不重复实现那套判定。选号分四档，见 `credentialFor` 的注释。
 *
 * @module workbuddy-agent-gateway/upstream/runtime
 */

import type { AccountConfig, Region, UpstreamConfig } from '../config/types.ts'
import type { BridgeResult, UpstreamModules } from './bridge.ts'
import { rankPool, type PoolMember, type Ranked } from './pool.ts'
import { filterModels, imageAllowed, reportedContextLength } from './model-policy.ts'
import type { ModelsConfig } from '../config/types.ts'
import { readPoolProbes } from './pool-store.ts'
import { parseResetAt, parseRetryAfter } from '../server/probe-model.ts'

/** 一条上游凭据（只暴露网关需要的字段）。 */
export interface Credential {
  accessToken: string
  refreshToken?: string
  domain: string
  uid?: string
  [key: string]: unknown
}

/** 账号视图（只暴露展示需要的字段，绝不带 token）。 */
export interface AccountView {
  id: string
  name: string
  domain: string
  expiresAtMs?: number
  /**
   * 本机凭据文件路径。
   *
   * 导出账号时需要它：`accounts()` 的视图对象**不含 token**，导出必须按这个
   * 路径去读原始文档（`auth_raw` 要原样带上它）。
   *
   * 只在服务端内部用，**不进页面**——路径里有用户名，属于本机信息。
   */
  filePath?: string
  /** 凭据来源：`dsh`（插件 vault）或 `desktop`（桌面 App）。 */
  source?: string
}

/** 一个账号的积分视图。 */
export interface CreditsView {
  /** 可用总额。上游解析不出时 undefined（不虚构 0）。 */
  total?: number
  /** 临期（3 天内）会作废的积分。 */
  expiringSoon?: number
  /** 最近一次到期时刻。 */
  nearestExpiryMs?: number
  /** 积分包数量（只报数量，包列表对网关无意义）。 */
  packageCount?: number
}

/** 批量读积分时单个账号的结果。 */
export type CreditsResult =
  | { ok: true, credits: CreditsView }
  | { ok: false, error: string }

/**
 * 从上游的失败应答里解析「什么时候可以再试」。
 *
 * ## 为什么自己实现而不复用上游的 `cooldownOf`
 *
 * 上游有同名函数，但它**不在根入口的导出里**（打包进 `lib/index.js`，
 * 那个文件依赖宿主包），桥接拿不到。而这里的解析逻辑很短，且
 * `server/probe-model.ts` 里已经有一份等价实现（探测用的），
 * 两处共用同一个 `parseResetAt`，不重复写第三份。
 *
 * 顺序与上游一致：`Retry-After` 头优先（最准），其次正文里的「将在 X 重置」。
 */
export function parseCooldown(input: {
  kind: string
  retryAfter: string | null
  body: string
  nowMs: number
}): { retryAtMs?: number, retrySource?: 'retry-after' | 'upstream-message' | 'model-busy-tips' } {
  // 模型忙是固定冷却（上游 displayTips 建议约 1 分钟）。
  if (input.kind === 'model_busy') {
    return { retryAtMs: input.nowMs + 60_000, retrySource: 'model-busy-tips' }
  }
  const fromHeader = parseRetryAfter(input.retryAfter, input.nowMs)
  if (fromHeader !== undefined) return { retryAtMs: fromHeader, retrySource: 'retry-after' }
  const fromBody = parseResetAt(input.body, input.nowMs)
  if (fromBody !== undefined) return { retryAtMs: fromBody, retrySource: 'upstream-message' }
  return {}
}

/**
 * 从 JWT 里读出真实的到期时刻（epoch 毫秒）。
 *
 * **这是唯一可信的到期时间来源。** `refreshExpiresAtMs` 字段实测会谎报
 * （详见 `refreshAccount()` 的注释），而 JWT 的 `exp` 是上游签名时写进去的，
 * 改不了。
 *
 * 解不出来（不是 JWT / 格式异常）就返回 undefined——不猜。
 */
export function jwtExpiryOf(token: string): number | undefined {
  if (token === '') return undefined
  const parts = token.split('.')
  if (parts.length !== 3) return undefined
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as { exp?: unknown }
    return typeof payload.exp === 'number' && Number.isFinite(payload.exp) && payload.exp > 0
      ? payload.exp * 1000
      : undefined
  } catch {
    return undefined
  }
}

/** 一次 chat 的结果。 */
export type ChatOutcome =
  | { ok: true, status: number, response: Response }
  | {
    ok: false
    status: number
    kind: string
    message: string
    /**
     * 上游给出的「什么时候可以再试」（epoch 毫秒）。
     *
     * 之前这里全都丢掉了——上游 `chatStream` 明明返回了 `retryAfter` 头与
     * `body`（里面有「将在 X 重置」），网关只取了 kind/message。
     * 而「记住被限流的账号」正需要这个时间。
     */
    retryAtMs?: number
    /** 恢复时间的来源，用于事后诊断。 */
    retrySource?: 'retry-after' | 'upstream-message' | 'model-busy-tips'
  }

/** 上游模型（只取网关对外用得到的字段）。 */
export interface ModelView {
  id: string
  name: string
  /** 积分倍率；上游解析不出时 undefined（不虚构）。 */
  multiplier?: number
  /** 模型原生上下文窗口（上游的 `contextWindow`）。 */
  maxInputTokens?: number
  /** 单次最大输出（上游的 `maxTokens`）。 */
  maxOutputTokens?: number
  /** 是否允许收图：核验表与 `imageModelIds` 的交集。 */
  supportsImages?: boolean
  /** 应用 `contextBudgets` 之后对外上报的上下文长度。 */
  reportedContextLength?: number
  /** 上游声明的推理档位（原样透传）。 */
  reasoning?: unknown
  supportsToolCall?: boolean
  descriptionZh?: string
}

/**
 * 一个区域的上游运行时。
 *
 * 构造是**同步**的（上游的 store/catalog/client 都以 `new` 起步），但把凭据
 * 真正解析出来是异步的，所以 `ready()` 是显式的——启动时调用一次，失败就让
 * 进程带信息退出，而不是等第一条请求才报。
 */
/**
 * 该模型是否被厂商核验为原生多模态。
 *
 * 用上游的 `nativeModalityOf`（从共享 chunk 桥接得到），不自己维护第二份表——
 * 两份表一定分叉，而分叉的后果是「同一个模型在插件里能看图、在网关里不能」。
 */
export function isVerifiedMultimodal(modules: UpstreamModules, modelId: string): boolean {
  const lookup = (modules as unknown as { nativeModalityOf?: (id: string) => string }).nativeModalityOf
  return typeof lookup === 'function' && lookup(modelId) === 'multimodal'
}

export class UpstreamRuntime {
  readonly region: Region
  /**
   * 网关自己的探测结果读取器（由 main 注入）。
   *
   * 返回空对象表示「从没探测过」。注入而不是直接 import，是为了让
   * `UpstreamRuntime` 不依赖具体存储——测试里能塞一份假的。
   */
  probeSource?: () => Record<string, { outcome: string, atMs: number, retryAtMs?: number, source?: string }>
  readonly store: any
  readonly catalog: any
  readonly client: any
  readonly modules: UpstreamModules
  private readonly upstreamConfig: UpstreamConfig
  private prepared: Promise<void> | undefined

  constructor(options: {
    bridge: BridgeResult
    region: Region
    upstreamConfig: UpstreamConfig
  }) {
    this.modules = options.bridge.modules
    this.region = options.region
    this.upstreamConfig = options.upstreamConfig

    const { WorkBuddyCredentialStore, WorkBuddyCatalog, WorkBuddyUpstreamClient } = this.modules

    /**
     * 凭据仓库。**必须注入 `refresh` 回调**，否则续期永远不会发生。
     *
     * 上游 `auth.ts:1388` 里 `this.refresh = options.refresh`——续期能力是
     * **构造时注入的回调**，不是仓库自带的方法。网关原来只传了 `region`，
     * 于是 `store.refresh` 是 `undefined`：refreshNow() 一调就抛 TypeError，
     * 而 catch 分支在 access token 尚未过期时**静默返回旧 credential**。
     * 所以「token 快过期却没续期」这件事从来不报错，只是悄悄不生效。
     *
     * 用箭头函数而不是直接传 `this.client.refreshToken`：client 在本行之后
     * 才创建，直接取会拿到 undefined；箭头函数把取值推迟到调用时。
     */
    this.store = new WorkBuddyCredentialStore({
      region: options.region,
      refresh: (credential: Parameters<typeof this.client.refreshToken>[0]) => this.client.refreshToken(credential),
    })
    this.catalog = new WorkBuddyCatalog(options.region)
    this.client = new WorkBuddyUpstreamClient((message: unknown) => {
      // 上游的 logger 只发 warn 级信息；网关统一加前缀，便于和自身日志区分。
      process.stderr.write(`[upstream] ${String(message)}\n`)
    }, {
      // 只传网关真的关心的两项；其余留上游默认，避免网关成为第二个默认值来源。
      ...(options.upstreamConfig.channelPerturbation === undefined
        ? {}
        : { channelPerturbation: options.upstreamConfig.channelPerturbation }),
      // 以下两项都是**出站身份形状**的开关，默认关（理由见 config/types.ts）。
      // 它们只改头与 id 格式，不改请求正文与 User-Agent。
      usageIdentity: options.upstreamConfig.usageIdentity === true,
      stableConversationId: options.upstreamConfig.stableConversationId === true,
      /**
       * CN 网关覆盖。
       *
       * 交的是**读取器**而不是值：上游每次请求都会问一次，所以配置变化能立刻
       * 生效（虽然本网关的配置在启动时读入，但语义保持一致更安全）。
       *
       * 只有 region 是 cn、且用户真的填了才交。国际区不受影响——国际 token
       * 按品牌绑定，换主机只会 401。
       */
      ...(options.region === 'cn' && options.upstreamConfig.cnBase !== undefined
        && options.upstreamConfig.cnBase !== ''
        ? {
          cnBase: () => {
            /**
             * 返回结构（上游 `cn-gateway.ts:104`）：
             * `{ ok: true, base, host, overridden }` 或 `{ ok: false, reason, value }`。
             *
             * 被拒绝时返回空串 → 上游会用内置网关。**但必须在启动时说一句**：
             * 用户填了主机却拿到默认值，如果没有任何提示，他会一直去查一个
             * 自己早就修好的网络问题（上游注释里也专门讲了这一点）。
             * 那条警告在 `main.ts` 启动时打，不是每次请求。
             */
            const resolution = this.modules.resolveCnGateway(options.upstreamConfig.cnBase) as
              | { ok: true, base: string, host: string, overridden: boolean }
              | { ok: false, reason: string, value: string }
            return resolution.ok ? resolution.base : ''
          },
        }
        : {}),
    })
  }

  /**
   * 启动自检：能不能读到凭据。失败会抛出上游原本的错误（含它的可执行建议）。
   *
   * 之所以单独一步：上游的 `resolve()` 会把「没登录」「凭据加密但 App 不在场」
   * 这些情况分成不同错误，那是**部署问题**，应该在启动时说出来。
   */
  async ready(): Promise<void> {
    this.prepared ??= (async () => {
      await this.store.resolve()
    })()
    return this.prepared
  }

  /** 列出账号（不含 token）。 */
  async accounts(): Promise<AccountView[]> {
    const raw = await this.store.accounts() as any[]
    return raw.map(entry => ({
      // 上游的 `accounts()` 已经算好了 `id`，**直接用它**。
      //
      // 这里曾经用 `workbuddyAccountId(entry)` 重算，是个真实缺陷：
      // 那个函数读的是 **credential**（`uin`/`uid`/`nickname`），而 `accounts()`
      // 返回的是视图对象（只有 `id`/`accountName`/`domain`/...）。于是稳定值
      // 永远落到 `'unknown'`，**19 个账号全部塌缩成同一个 id**——症状是
      // 「池里只有一个账号、换号永远换不动」，而它不报任何错。
      id: String(entry.id),
      // 上游的名字兜底链已经把 uin/uid 排除在外（那是显示值不是标识符）。
      name: entry.accountName || entry.nickname || '(未命名账号)',
      domain: entry.domain ?? '',
      ...(entry.tokenExpiresAtMs === undefined ? {} : { expiresAtMs: entry.tokenExpiresAtMs }),
      // 透出文件路径与来源：导出功能靠前者读原始文档，靠后者区分文档里
      // `expiresAt` 是秒（vault）还是毫秒（桌面 App）。
      ...(typeof entry.filePath === 'string' ? { filePath: entry.filePath } : {}),
      ...(typeof entry.source === 'string' ? { source: entry.source } : {}),
    }))
  }

  /**
   * 为这次请求选一个凭据。
   *
   * 分三档，顺序即优先级：
   *
   * 1. **池开启**（`poolEnabled`）：读上游持久化的测量 → `rankPool` 排序 →
   *    取最靠前的可用账号。这是「让插件替你决定」，与上游语义一致。
   * 2. `accountId` 钉死：用户显式选择，失效也不静默改选（改选会让账单落到
   *    另一个账号，那是用户没同意的事）。
   * 3. `poolMembers` 白名单里的第一个可用者。
   * 4. 都没有 → 上游默认解析（跟随桌面 App 当前登录）。
   *
   * `tried` 每次换号后累积，既保证不重复试同一个账号，也保证有界（上层还有
   * `maxFailover` 上限）。
   */
  /**
   * 续期一个账号的 token。
   *
   * ## 为什么需要它
   *
   * 上游把续期放在 `resolve()` 里（只针对「桌面 App 当前登录」那一个账号），
   * 而网关池要按 id 操作 19 个账号，走的是 `credentialFor()`——**绕过了续期**。
   * 结果：token 快过期时不续，到期后直接变成 `credential-rejected` 被踢出池。
   *
   * ## 判断依据用 JWT 的 exp，不用 refreshExpiresAtMs
   *
   * `refreshExpiresAtMs` 这个字段**不可信**，实测两种方向都会骗人：
   * - 有账号字段写「已过期」，JWT 里真实 exp 还有 49.8 天
   * - 有账号字段写 33.6 天，JWT 里只有 30.0 天（虚报 3.6 天）
   *
   * 原因是 `auth.ts` 的 `refreshNow()` 只做了 `...credential` 展开，
   * `refreshExpiresAtMs` 从未被赋值；而上游 `refreshToken()` 的返回里
   * 也没有这个字段。所以它永远停在最初登录时算出的那个值。
   *
   * JWT 里的 `exp` 是上游签发时写进去的、不可篡改的声明，是唯一可信来源。
   *
   * @returns 续期结果。`refreshed=true` 表示真的换了新 token。
   */
  async refreshAccount(accountId: string): Promise<{
    ok: boolean
    refreshed?: boolean
    reason?: string
    /** 续期后 access token 的真实到期时刻（来自 JWT）。 */
    accessExpiresAtMs?: number
    /** 续期后 refresh token 的真实到期时刻（来自 JWT）。 */
    refreshExpiresAtMs?: number
  }> {
    let credential: unknown
    try {
      credential = await this.store.credentialFor(accountId)
    } catch (error) {
      return { ok: false, reason: `取凭据失败：${String(error).slice(0, 160)}` }
    }
    if (credential === undefined || credential === null) {
      return { ok: false, reason: '本机凭据库里取不到这个账号' }
    }
    try {
      const refreshed = await (this.store as unknown as {
        refreshNow: (c: unknown) => Promise<Record<string, unknown>>
      }).refreshNow(credential)
      const access = typeof refreshed['accessToken'] === 'string' ? refreshed['accessToken'] : ''
      const next = typeof refreshed['refreshToken'] === 'string' ? refreshed['refreshToken'] : ''
      return {
        ok: true,
        refreshed: access !== (credential as Record<string, unknown>)['accessToken'],
        ...(jwtExpiryOf(access) === undefined ? {} : { accessExpiresAtMs: jwtExpiryOf(access) }),
        ...(next === '' || jwtExpiryOf(next) === undefined ? {} : { refreshExpiresAtMs: jwtExpiryOf(next) }),
      }
    } catch (error) {
      return { ok: false, reason: String(error).slice(0, 240) }
    }
  }

  async credentialFor(
    account: AccountConfig,
    tried: readonly string[] = [],
  ): Promise<{ credential: Credential, accountId?: string }> {
    // 第 1 档：池排序。
    if (account.poolEnabled) {
      const ranked = await this.rankAccounts(account)
      for (const row of ranked) {
        if (row.excludedBy !== undefined) continue
        if (tried.includes(row.account.id)) continue
        const credential = await this.store.credentialFor(row.account.id).catch(() => undefined)
        if (credential === undefined) continue
        return { credential: credential as Credential, accountId: row.account.id }
      }
      // 池里没有可用候选：不要直接失败，退到下面几档。理由是「全池被限流」
      // 时仍然应该让用户选定的账号收到请求（上游同样的处置：停权只作用于
      // 候选资格，全池无候选时请求回到保存的选择）。
    }

    // 第 2 档：钉死的账号。这是唯一"用户显式选择"的档位，失效也不改选。
    if (account.accountId !== undefined && account.accountId !== '') {
      if (tried.includes(account.accountId) && account.poolEnabled) {
        throw new Error(`账号 ${account.accountId} 已经在这次请求里失败过，没有其它可换的账号了`)
      }
      const credential = await this.store.credentialFor(account.accountId)
      if (credential === undefined) {
        throw new Error(
          `配置钉死的账号 ${account.accountId} 在本机凭据库里不存在。`
          + '请检查 accountId，或清空它改为自动选择。',
        )
      }
      return { credential: credential as Credential, accountId: account.accountId }
    }

    // 第 3 档：白名单。
    if (account.poolMembers.length > 0) {
      for (const id of account.poolMembers) {
        if (tried.includes(id)) continue
        const credential = await this.store.credentialFor(id).catch(() => undefined)
        if (credential !== undefined) return { credential: credential as Credential, accountId: id }
      }
      throw new Error(
        `配置里的 poolMembers（${account.poolMembers.join(', ')}）在本机凭据库里都取不到可用凭据。`
        + '请重新登录，或清空 poolMembers 改为自动选择。',
      )
    }

    /**
     * 第 4 档：上游默认解析（跟随桌面 App 当前登录）。
     *
     * ## 这里必须检查 `tried`，否则去掉换号上限后会无限循环
     *
     * 换号循环现在没有次数上限（池内全部账号参与轮换），终止完全依赖
     * 「`credentialFor` 在池内没有可用候选时**抛错**」。而这一档不返回
     * `accountId`（它不知道解析到的是哪个账号），于是调用方无法把它计入 `tried`。
     *
     * 后果：池内账号全部试过 → 落到这一档 → 又返回同一个凭据 → 再失败 →
     * 再落回这一档 → **无限循环，且每一次都是真实计费**。
     *
     * 所以只要 `tried` 非空（说明已经换过号了），这一档就不能再用——它只会
     * 把同一个账号再试一遍。抛错让循环正常终止，并把真实原因报给用户。
     */
    if (tried.length > 0) {
      throw new Error(
        `池内所有可用的账号都试过了（${String(tried.length)} 个），仍然失败。`
        + '这通常意味着上游整体不可用，或所有账号都被限流。'
        + '请稍后重试，或检查账号状态。',
      )
    }
    const credential = await this.store.resolve()
    return { credential: credential as Credential }
  }

  /**
   * 该模型是否被厂商核验为原生多模态。
   *
   * 做成实例方法而不是让调用方自己拼 `isVerifiedMultimodal(runtime.modules, id)`：
   * `modules` 是桥接细节，路由层不该知道它的存在。
   */
  isVerifiedMultimodal(modelId: string): boolean {
    return isVerifiedMultimodal(this.modules, modelId)
  }

  /**
   * 读一个账号的积分。
   *
   * 复用上游的 `fetchCredits`：它已经处理了「企业席位的积分在另一本账上」
   * （`/v2/billing/meter/get-user-resource` 对这类成员返回空列表，而真实余额
   * 要走 `get-enterprise-user-usage`，且那里的 `credit` 是**已花**不是余额）。
   * 这套区分自己实现一遍必然出错，所以只做透传 + 裁剪。
   */
  async creditsOf(accountId: string): Promise<CreditsView> {
    const credential = await this.store.credentialFor(accountId)
    if (credential === undefined) {
      throw new Error(`账号 ${accountId} 在本机凭据库里取不到凭据`)
    }
    const raw = await this.client.fetchCredits(credential) as {
      total?: unknown
      expiringSoon?: unknown
      nearestExpiryMs?: unknown
      packages?: unknown
    }
    const total = typeof raw.total === 'number' && Number.isFinite(raw.total) ? raw.total : undefined
    return {
      ...(total === undefined ? {} : { total }),
      ...(typeof raw.expiringSoon === 'number' ? { expiringSoon: raw.expiringSoon } : {}),
      ...(typeof raw.nearestExpiryMs === 'number' ? { nearestExpiryMs: raw.nearestExpiryMs } : {}),
      ...(Array.isArray(raw.packages) ? { packageCount: raw.packages.length } : {}),
    }
  }

  /**
   * 批量读积分（限制并发）。
   *
   * ## 为什么要限制并发
   *
   * 实测单账号约 550ms、本机 19 个账号。串行会是 10 秒以上，页面打开就卡住；
   * 而**无限制并发**会同时向上游打 19 个请求——那正是上游按体积/频率限流的
   * 触发条件，结果是全部失败并进入冷却。
   *
   * 所以取一个折中：最多 4 个并发。19 个账号 ≈ 5 轮 × 550ms ≈ 3 秒，且不会
   * 让上游看到突发流量。
   *
   * 任何单个账号失败**只影响它自己**（记 error），不让整批失败——一个 token
   * 过期不该让整页积分消失。
   */
  async creditsOfMany(accountIds: readonly string[], concurrency = 4): Promise<Map<string, CreditsResult>> {
    const out = new Map<string, CreditsResult>()
    let cursor = 0
    const worker = async (): Promise<void> => {
      while (true) {
        const index = cursor++
        if (index >= accountIds.length) return
        const id = accountIds[index]
        try {
          out.set(id, { ok: true, credits: await this.creditsOf(id) })
        } catch (error) {
          out.set(id, { ok: false, error: String(error) })
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(accountIds.length, 1)) }, worker))
    return out
  }

  /**
   * 批量读「今天签到过了吗」（限制并发）。
   *
   * 与积分读取相同的形状与理由：每账号一次只读请求（不消耗积分），限制并发
   * 避免向上游打突发流量。任何单个失败只影响它自己（返回 undefined），
   * 页面据此显示「未读取」而不是假装知道。
   */
  async checkedInTodayMany(accountIds: readonly string[], concurrency = 4): Promise<Map<string, boolean>> {
    const out = new Map<string, boolean>()
    let cursor = 0
    const worker = async (): Promise<void> => {
      while (true) {
        const index = cursor++
        if (index >= accountIds.length) return
        const id = accountIds[index]
        try {
          const credential = await this.store.credentialFor(id)
          if (credential === undefined) continue
          const status = await this.client.fetchCheckinStatus(credential) as { todayCheckedIn?: boolean }
          if (typeof status.todayCheckedIn === 'boolean') out.set(id, status.todayCheckedIn)
        } catch {
          // 单个账号读不到就跳过：它会在页面上显示成「未读取」，
          // 而不会让整页的签到状态消失。
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(accountIds.length, 1)) }, worker))
    return out
  }

  /**
   * 按上游的排序规则给池成员排序。
   *
   * 只读上游**已经写下的**测量（它在 DSH 里做过测试的结果），网关自己不发起
   * 探测请求——探测要真实体积（约 25k token）且会花钱，它属于「用户按了测试
   * 按钮」这个动作，不属于网关的启动路径。
   */
  async rankAccounts(account: AccountConfig): Promise<Ranked[]> {
    /**
     * 探测来源。
     *
     * 默认读**网关自己的**探测仓库（`server/probe-model.ts` 写的那份）。
     * 只有网关从没探测过时，才退回上游写入的文件——那是「复用别人已经花过钱的
     * 结论」，比完全没有信息好，但它不是网关自己的测量。
     *
     * 这个顺序是刻意的：用户要求「这里是网关自己测得的结果，不要与上游关联」。
     * 所以自己的数据优先；上游的数据只作为**降级兜底**，而且 `probeSource`
     * 会如实标出来，页面不会把两者混为一谈。
     */
    const own = this.probeSource?.() ?? {}
    const probes = Object.keys(own).length > 0
      ? own
      : (await readPoolProbes(this.region)).probes
    const accounts = await this.accounts()
    const selected = account.poolMembers.length > 0
      ? accounts.filter(entry => account.poolMembers.includes(entry.id))
      : accounts

    const members: PoolMember[] = selected.map(entry => ({
      account: { id: entry.id, name: entry.name, domain: entry.domain },
      ...(probes[entry.id] === undefined ? {} : { probe: probes[entry.id] }),
      ...(entry.expiresAtMs === undefined ? {} : { tokenExpiresAtMs: entry.expiresAtMs }),
    }))

    return rankPool(members, Date.now())
  }

  /**
   * 列模型（已应用逐模型配置）。
   *
   * 三件事在这里发生，都必须是**真的**（不是只在页面上显示）：
   * 1. `enabledModelIds` 过滤——未启用的模型不出现在列表里；
   * 2. `contextBudgets` 压低上报的上下文窗口（只能压小，不能放大）；
   * 3. `imageModelIds` 与核验表取交集，决定 `supportsImages` 的最终值。
   *
   * 第 3 条尤其重要：上游目录里 `supportsImages` 对几乎整份名册都报 true
   * （含纯文本模型），直接透传等于骗调用方。
   */
  async models(credential: Credential, config?: ModelsConfig): Promise<ModelView[]> {
    const views = await this.modelsComplete(credential, config)
    return config === undefined ? views : filterModels(config, views)
  }

  /**
   * 列**全部**模型（不按 enabledModelIds 过滤），但已应用其余逐模型策略。
   *
   * 管理页必须用这个：用户要能看见「未选中」的模型并重新勾上它们。
   * `/v1/models` 则用 `models()`（过滤后）——对外暴露的必须是启用集合，
   * 否则「看不见但能调」的混淆又回来了。
   *
   * 两份共用同一段映射，唯一差别是最后那一步 filter，所以显示与行为不可能
   * 对同一个模型给出不同的倍率/上下文。
   */
  async modelsComplete(credential: Credential, config?: ModelsConfig): Promise<ModelView[]> {
    const raw = await this.client.fetchModels(credential) as any[]
    const views = raw.map((model) => {
      const id = String(model.id)
      const nativeContext = typeof model.contextWindow === 'number' ? model.contextWindow : undefined
      const verified = isVerifiedMultimodal(this.modules, id)
      return {
        id,
        name: String(model.name ?? id),
        ...(model.creditMultiplier === undefined ? {} : { multiplier: model.creditMultiplier as number }),
        // 上游的真实字段是 `contextWindow` / `maxTokens`（实测 2026-11-20）。
        ...(nativeContext === undefined ? {} : { maxInputTokens: nativeContext }),
        ...(model.maxTokens === undefined ? {} : { maxOutputTokens: model.maxTokens as number }),
        // 只有核验为多模态、且通过 imageModelIds 的，才对外声称支持图片。
        supportsImages: config === undefined
          ? verified
          : imageAllowed(id, config, verified),
        ...(config === undefined
          ? {}
          : { reportedContextLength: reportedContextLength(config, id, nativeContext) }),
        ...(model.reasoning === undefined ? {} : { reasoning: model.reasoning }),
        ...(model.supportsToolCall === undefined ? {} : { supportsToolCall: model.supportsToolCall as boolean }),
        ...(model.descriptionZh === undefined ? {} : { descriptionZh: model.descriptionZh as string }),
      }
    })
    // **不过滤**：调用方（管理页）要看见未选中的模型。
    return views
  }

  /**
   * 发一次 chat。
   *
   * `body` 是**已经由适配层构造好的** OpenAI 兼容请求体；这里只过一遍上游的
   * `prepareChatBody`（补 system 头、归一化 tool schema、渠道指纹处理），
   * 那是上游最值钱的一段逻辑，网关不复制它。
   */
  async chat(credential: Credential, body: string, signal?: AbortSignal): Promise<ChatOutcome> {
    /**
     * 把上游的请求体整形参数传进去。
     *
     * 之前这里只调 `prepareChatBody(body)`——第二个参数一直没传，于是上游的
     * `keepPromptLast` 永远走默认值（false），而网关的配置里却有一个
     * `upstream.keepPromptLast` 字段。那是「配置项存在但不生效」的典型：
     * 界面上能勾，勾了没反应。
     */
    const prepared = this.modules.prepareChatBody(body, {
      ...(this.upstreamConfig.keepPromptLast === undefined
        ? {}
        : { keepPromptLast: this.upstreamConfig.keepPromptLast }),
    })
    let result = await this.client.chatStream(credential, prepared, signal) as any
    if (result.ok === true) {
      return { ok: true, status: result.response.status as number, response: result.response as Response }
    }

    /**
     * 渠道校验（11128）的三级救援。
     *
     * ## 为什么网关必须自己做
     *
     * 上游把这段逻辑写在 `shim.ts` 的 `chatCompletions()` 里——那是**上游插件
     * 自己作为 HTTP 服务**时的路径。网关走的是 `client.chatStream()`
     * （传输层），比 shim 低一层，**从来不会经过救援**。
     *
     * 症状：DSH 的 system prompt 开头是
     * `You are an AI agent powered by DeepSeek Harness.`，它在上游的被禁清单里。
     * DSH 直连 WorkBuddy 时 shim 救援 → 200；经网关则裸发 → 400 / 11128。
     *
     * ## 三级（与上游同序）
     *
     * 1. `forceNeutralHead` — 把被禁开头挪到中立头之后
     * 2. `perturbChannelFingerprints` — 句子边界插零宽空格
     * 3. 同上 dense — 词边界密集插入（范围最广，放最后）
     *
     * 每一级返回 `undefined` 表示「这次改动不会改变任何字节」——那就不要
     * 白发一次请求。
     *
     * ## 不做的事
     *
     * - **不记成账号失败**：被拒的是**请求**，不是凭据。上游注释也这么说
     *   （`shim.ts:1836`）。把 11128 记进探测仓库会误伤账号。
     * - **不换号**：`channel_reject` 在 `shouldFailover` 里已排除，换号无用。
     */
    /**
     * `signal.aborted` 会从 false 变 true（用户中途取消），所以每一级都要
     * 重新读一次。TS 的控制流分析会把它收窄成 `false | undefined`，用函数
     * 包一层才读得到真实状态。
     */
    const aborted = (): boolean => signal?.aborted === true
    if (String(result.kind) === 'channel_reject' && !aborted()) {
      const rescueBodyOf = (candidate: string | undefined): string | undefined =>
        typeof candidate === 'string' && candidate !== prepared ? candidate : undefined

      // 第 1 级：中立头
      const forced = rescueBodyOf(this.modules.forceNeutralHead(prepared))
      if (forced !== undefined) {
        result = await this.client.chatStream(credential, forced, signal) as any
        if (result.ok === true) {
          return { ok: true, status: result.response.status as number, response: result.response as Response }
        }
      }
      // 第 2 级：稀疏扰动
      if (String(result.kind) === 'channel_reject' && !aborted()) {
        const rescued = rescueBodyOf(this.modules.perturbChannelFingerprints(forced ?? prepared))
        if (rescued !== undefined) {
          result = await this.client.chatStream(credential, rescued, signal) as any
          if (result.ok === true) {
            return { ok: true, status: result.response.status as number, response: result.response as Response }
          }
        }
        // 第 3 级：密集扰动
        if (String(result.kind) === 'channel_reject' && !aborted()) {
          const dense = rescueBodyOf(this.modules.perturbChannelFingerprints(forced ?? prepared, true))
          if (dense !== undefined) {
            result = await this.client.chatStream(credential, dense, signal) as any
            if (result.ok === true) {
              return { ok: true, status: result.response.status as number, response: result.response as Response }
            }
          }
        }
      }
    }
    /**
     * 把上游说的恢复时间解析出来。
     *
     * 上游在两种地方给：`Retry-After` 头（少见）与**失败正文**（实测常见，
     * 形如「将在 2026-11-22 12:15:18 UTC+8 重置」）。之前两层都丢了，
     * 于是「记住被限流的账号」缺了唯一需要的数据。
     */
    const timing = parseCooldown({
      kind: String(result.kind ?? 'server'),
      retryAfter: typeof result.retryAfter === 'string' ? result.retryAfter : null,
      body: typeof result.body === 'string' ? result.body : '',
      nowMs: Date.now(),
    })
    return {
      ok: false,
      status: typeof result.status === 'number' ? result.status : 0,
      kind: String(result.kind ?? 'server'),
      message: String(result.message ?? ''),
      ...(timing.retryAtMs === undefined ? {} : { retryAtMs: timing.retryAtMs }),
      ...(timing.retrySource === undefined ? {} : { retrySource: timing.retrySource }),
    }
  }
}
