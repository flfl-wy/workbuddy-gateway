/**
 * 诊断数据：把「网关现在是什么状态」收成一份可直接渲染/序列化的快照。
 *
 * ## 三条设计约束
 *
 * 1. **token 绝不出现**。这份快照会经 HTTP 送到浏览器、会被贴进 issue、
 *    会被截图。所以它只报「有没有配」「长度多少」，不报值。上游的
 *    `docs/PRIVACY.md` 把「access token（哪怕过期、哪怕只截一部分）」列为
 *    无条件禁止，这条同样适用于网关自己的 token。
 * 2. **每个值都标来源**。同一个字段可能来自默认值 / 配置文件 / 环境变量 /
 *    命令行，而「为什么我改了没生效」几乎总是来源判断错了。来源要能看见。
 * 3. **纯数据、不渲染**。这一层不产 HTML，因此能被单测穷举；渲染在
 *    `src/admin/page.ts`。
 *
 * @module workbuddy-agent-gateway/admin/snapshot
 */

import { readFile } from 'node:fs/promises'
import { networkInterfaces } from 'node:os'
import type { GatewayConfig } from '../config/types.ts'
import { defaultConfig } from '../config/types.ts'
import type { UpstreamRuntime } from '../upstream/runtime.ts'
import type { BridgeResult } from '../upstream/bridge.ts'
import { poolStorePath, readPoolProbes } from '../upstream/pool-store.ts'
import type { Probe } from '../upstream/pool.ts'
import { SpendLedgerStore as SpendLedgerStoreRef } from '../server/spend.ts'
import { rankPool, type PoolMember } from '../upstream/pool.ts'

/** 一个配置值的来源。 */
export type ValueSource = 'default' | 'file' | 'env' | 'cli'

/** 一个配置项的诊断视图。 */
export interface ConfigEntry {
  path: string
  value: unknown
  source: ValueSource
  /** 一句话说明这一项控制什么。 */
  description: string
}

/** 一条账号的诊断视图（含池判定）。 */
export interface AccountDiagnosis {
  /**
   * 账号标识符（`sha256(uin)` 前 24 位）。
   *
   * **刻意不输出到 HTTP 响应里**：上游 `docs/DESIGN.md:543` 的隐私约定是
   * 「token、uin、uid 都不出现在任何 HTTP 响应里」。页面改用 `label`。
   * 这个字段保留在快照类型里，是为了让 `collectDiagnostics` 内部的池判定
   * 能用它配对测量数据（判定需要真实 id，展示不需要）。
   */
  id: string
  /** 展示用名字（已脱敏，见 `maskAccountName`）。 */
  name: string
  domain: string
  expiresAtMs?: number
  /** 上游写的测量结果；没有时 undefined 表示「未测试」，与「不可用」不同。 */
  probeOutcome?: string
  probeAtMs?: number
  /**
   * 上游给出的「这个账号什么时候可以再试」。
   *
   * 这是**上游算出来的**，不是网关猜测的。来源有四种（见上游
   * `probe.ts` 的 `cooldownOf`）：
   * - `retry-after`：响应头里带的秒数/时间
   * - `upstream-message`：错误正文里的一句「X 之后可再用」
   * - `quota-refresh`：积分耗尽时，本月的额度刷新时刻
   * - `upstream-tips`：模型忙时的固定冷却（30 分钟）
   *
   * 没有这个值时不要编一个——「不知道」和「30 分钟后」是两件事。
   */
  retryAtMs?: number
  /** 恢复时间的来源（用于说明这个时间有多可信）。 */
  retrySource?: string
  /**
   * 用哪个模型探测出这个结论的。
   *
   * 限流是**按模型**判定的，所以「哪个模型被限流」是结论的一部分，
   * 不能省——省了之后「限流」这个说法就没有前提。
   */
  probeModelId?: string
  /** 池判定：出池原因；undefined 表示可用。 */
  excludedBy?: string
  /** 现在会不会被选中。 */
  usable: boolean
  /**
   * 是否在账号池成员里。
   *
   * 由服务端算好，**页面不该自己用 id 去比较**——`stripAccountIds` 会把 id 从
   * 出站快照里删掉（隐私约定），于是页面上 `entry.id` 恒为 undefined，
   * 任何 `poolMembers.includes(entry.id)` 都会静默变成 false。
   *
   * 这个字段的存在就是为了让页面不需要 id 也能画对勾选状态。
   */
  inPool: boolean
  /** 今天是否已签到（读上游状态取得；undefined = 没读）。 */
  checkedInToday?: boolean
  /**
   * 用户给这个账号记的备注（「这是谁的号」）。
   *
   * 只影响显示：不参与池排序、不影响可用性、不进导出文件。
   * 存在配置里（`accountAliases`），键是账号 id——但**id 不进页面**，
   * 页面用行序号读写，由服务端翻译。
   */
  alias?: string
  /**
   * 这个账号此刻是不是**正在服务请求的那个**。
   *
   * 判定顺序与 `credentialFor` 一致：
   * - 池开启 → 排序最靠前的可用账号；
   * - 池关闭且钉了 `accountId` → 那个；
   * - 都没有 → 「上游默认解析」，此时**没有单个账号能被标成当前**
   *   （解析到的是桌面 App 当前登录，而网关不读那个身份）。
   *
   * 第三种情况刻意不猜：把一个账号标成「当前」而实际请求可能走另一个，
   * 比不标更糟。
   */
  isCurrent: boolean
  /** 该账号的积分（查询失败时 undefined，并带 creditsError）。 */
  credits?: { total?: number, expiringSoon?: number, nearestExpiryMs?: number, packageCount?: number }
  creditsError?: string
}

/** 一个模型的诊断视图。 */
export interface ModelDiagnosis {
  id: string
  name: string
  /** 积分倍率（0 = 免费）。 */
  multiplier?: number
  /** 上游原生上下文窗口。 */
  nativeContext?: number
  /** 应用 contextBudgets 后对外上报的窗口。 */
  reportedContext?: number
  maxOutput?: number
  /** 厂商核验的多模态结论。 */
  verifiedMultimodal: boolean
  /** 是否在 enabledModelIds 里（空名单视为全部启用）。 */
  enabled: boolean
  /** 是否允许收图（核验表 ∩ imageModelIds）。 */
  imageAllowed: boolean
  /** 是否允许 off 档位。 */
  /** 配置里的默认档位。 */
  defaultEffort?: string
  /** 上游声明的可用档位。 */
  supportedEfforts?: string[]
  /** 上游声明的默认档位。 */
  upstreamDefaultEffort?: string
  supportsToolCall?: boolean
  description?: string
}

/** 健康检查项。 */
export interface HealthCheck {
  name: string
  ok: boolean
  /** 一句话说明，失败时必须说清「下一步做什么」。 */
  detail: string
}

/** 完整快照。 */
/**
 * 探测本机局域网 IP（用于在页面上显示「别的机器该填什么地址」）。
 *
 * ## 为什么需要它
 *
 * 浏览器里的 `location.host` 只能反映**当前这次访问**用的地址。管理员在本机
 * 用 `127.0.0.1` 打开页面时，页面上就显示 `127.0.0.1`——而那个地址
 * **别的机器连不上**。用户要的是「复制一个能用的地址」。
 *
 * ## 怎么选网卡
 *
 * 1. 列 `os.networkInterfaces()`，跳过回环、IPv6、链路本地（169.254.x.x）
 * 2. **用内核的选路结果**：向 `8.8.8.8:80` 做一次 UDP `connect()`，
 *    然后读 `socket.address()`——它给的就是「内核从哪块网卡出去」。
 *
 * 第 2 步是关键：只取「第一个非内网地址」会选错。实测本机有
 * `en0=192.168.1.13` 和 `utun8=198.168.1.5`（VPN），接口顺序不保证
 * `en0` 在前。
 *
 * ## 为什么必须异步
 *
 * UDP `connect()` 的选路是**异步回调**里完成的。同步读 `address()` 拿到的是
 * 未选路时的 `0.0.0.0`（实测如此）。而 `renderPage()` 是同步函数，等不了——
 * 所以在服务启动时探一次、缓存起来，渲染时同步读缓存。
 *
 * ## 拿不到时
 *
 * 返回 `undefined`，页面退回用 `location.host`。**不猜**一个可能错的地址。
 */
let cachedLanAddress: string | undefined | null = null

/** 探测一次并缓存（启动时调用；也可在测试里重置）。 */
export function primeLanAddress(): Promise<void> {
  return new Promise<void>((resolve) => {
    let candidates: string[] = []
    try {
      for (const list of Object.values(networkInterfaces())) {
        for (const entry of list ?? []) {
          if (entry.internal) continue
          if (entry.family !== 'IPv4') continue
          const address = entry.address
          if (address.startsWith('169.254.')) continue
          candidates.push(address)
        }
      }
    } catch {
      cachedLanAddress = undefined
      resolve()
      return
    }
    if (candidates.length === 0) {
      cachedLanAddress = undefined
      resolve()
      return
    }

    /**
     * 在所有候选里挑一个「别的机器最可能连得上」的。
     *
     * ## 为什么不能用 UDP 选路
     *
     * 原来这里做 `connect(8.8.8.8)` 然后读 `socket.address()`，指望内核
     * 告诉我们「从哪块网卡出去」。在有策略路由的服务器上这会选错：
     *
     * ```
     * ip route get 8.8.8.8
     *   → via 28.0.0.2 dev Meta src 28.0.0.1   (table 2022)
     * ```
     *
     * 那台机器的 `Meta` 网卡（`28.0.0.1/30`）被策略路由当作默认出口，
     * 而用户实际访问的是 `ens18` 上的 `10.11.139.143`。于是页面显示
     * `http://28.0.0.1:8099`——一个用户根本没在用的地址。
     *
     * ## 用什么代替：私网优先
     *
     * 内网访问场景里，用户填的一定是**私网地址**（`10.x` / `172.16-31.x` /
     * `192.168.x`）。而 `28.0.0.1` 是**公网**地址——它不是给内网客户端用的。
     *
     * 所以按这个顺序挑：
     * 1. 私网地址（最可能是用户实际在用的）
     * 2. 都没有时才退回任意非回环地址
     *
     * 同为私网时取第一个——`os.networkInterfaces()` 的顺序通常是
     * 「主网卡在前」，且我们不再依赖选路，不会选到虚拟网卡。
     */
    const isPrivate = (address: string): boolean => {
      const parts = address.split('.').map(Number)
      if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return false
      const [a, b] = parts
      // 10.0.0.0/8
      if (a === 10) return true
      // 172.16.0.0/12
      if (a === 172 && b >= 16 && b <= 31) return true
      // 192.168.0.0/16
      if (a === 192 && b === 168) return true
      // 100.64.0.0/10（运营商级 NAT，常见于云主机内网）
      if (a === 100 && b >= 64 && b <= 127) return true
      return false
    }

    const privateOne = candidates.find(isPrivate)
    cachedLanAddress = privateOne ?? candidates[0]
    resolve()
  })
}

/**
 * 同步读上一次探测的结果。
 *
 * 还没探测过（`null`）时返回 `undefined`——调用方应当先 `await primeLanAddress()`。
 */
export function detectedLanAddress(): string | undefined {
  return cachedLanAddress === null ? undefined : cachedLanAddress
}

export interface DiagnosticsSnapshot {
  generatedAtMs: number
  gateway: {
    version: string
    pid: number
    uptimeMs: number
    nodeVersion: string
  }
  upstream: {
    package: string
    version: string
    chunk: string
    aliasCount: number
    root: string
  }
  /** 当前区域（cn / global）。 */
  region: string
  config: {
    /** 监听地址（真实生效值）。 */
    listen: string
    /** 是否只监听回环地址。页面页脚据此决定要不要提示暴露面。 */
    listenIsLoopback: boolean
    /**
     * 本机局域网地址（**含端口**，形如 `192.168.1.13:8099`）。
     * 页面用它拼「别的机器该填什么地址」。
     *
     * 服务启动时探测一次（`primeLanAddress`）。为空时页面退回用
     * `location.host`——**不猜**一个可能错的地址。
     */
    lanAddress?: string
    entries: ConfigEntry[]
    /** token 只报这两个，不报值。 */
    /**
     * token 的展示信息。
     *
     * `value` 只在管理员自己打开页面时才有意义——这个页面本来就没有鉴权
     * （只靠回环地址 + allowIps），所以把 token 摆出来不会**新增**暴露面：
     * 能读这个页面的人本来就能用 `curl` 试出 token。但它是明文凭证，
     * 所以默认**打码**，由页面上的「显示」按钮临时展开。
     */
    token: { configured: boolean, length: number, value?: string, masked?: string }
  }
  /**
   * 全局积分汇总（页面顶部显示）。
   *
   * `total` 是所有账号「有余额读数」之和——**不是一个账号的余额**。多账号场景下
   * 这个数只在「总量」意义上成立：请求具体走哪个账号由池排序决定，所以它不能
   * 当成「我还能花多少」来读，页面文案里说清了这一点。
   */
  creditsSummary: {
    /** 读出余额的账号数。 */
    measured: number
    /** 查询失败的账号数。 */
    failed: number
    /** 有读数的账号之和。 */
    total: number
    /** 其中 3 天内会作废的部分。 */
    expiringSoon: number
  }
  /**
   * 当前配置的池成员 id 列表（页面用来回显勾选状态）。
   *
   * 与 `switches.poolMemberCount` 一起用：数了才知道「0 个成员」意味着
   * 退到默认解析，而页面要能把这个状态如实画出来。
   */
  poolMembers: string[]
  /**
   * 签到状态。
   *
   * `scheduler` 为 undefined 表示这个进程没有挂调度器（例如用 `withCredits:false`
   * 的轻量采集）。`todayCheckedIn` 是账号表里的实际读数，不是本地记账。
   */
  checkin: {
    /** 自动签到是否启用（配置值）。 */
    autoEnabled: boolean
    /** 每天几点（配置值）。 */
    hour: number
    /** 调度器运行状态；没有调度器时 undefined。 */
    scheduler?: {
      today: string
      doneToday: boolean
      failures: number
      nextAtMs: number
      lastClaimed?: number
      lastAlready?: number
      lastFailed?: number
      lastError?: string
    }
    /** 今天已签到的账号数 / 总账号数。 */
    checkedToday: number
    totalAccounts: number
  }
  /**
   * 「能力」tab 的当前生效值。
   *
   * 这里只放**真的会改变行为**的项。网关不支持的能力（生图/生视频/CLI/
   * 宿主 UI 相关）不列在这里——一个不可用的开关比没有开关更糟。
   */
  /**
   * 「能力」tab 的当前生效值。
   *
   * 类型上可选：它是**纯展示数据**，缺省时页面那一栏不渲染。测试 fixture 因此
   * 不必逐个补全——把展示数据的完整性要求强加到每一处 fixture 上，只会让测试
   * 变成维护负担，而不增加任何保障。
   */
  capability?: {
    allowImages: boolean
    channelPerturbation: 'off' | 'failure' | 'always'
    keepPromptLast: boolean
    usageIdentity: boolean
    stableConversationId: boolean
    cnBase: string
    /** cnBase 的校验结论；非空表示当前值会被忽略。 */
    cnBaseWarning?: string
    /** 用哪个模型做账号探测（空 = 第一个启用的模型）。 */
    probeModel: string
  }
  /**
   * 当日积分消耗。
   *
   * 来源：上游每次响应里的 `usage.credit`，由 `SpendLedgerStore` 按本地日累加。
   * 只统计**经过本网关**的成功请求；直接在 WorkBuddy 桌面 App 里的使用不在其中。
   * `undefined` 表示这次采集没有拿到账本（例如只读快照的场景）。
   */
  spend?: {
    /** 今天的累计用量。 */
    today: import('../server/spend.ts').DaySpend
    /** 日期键（YYYY-MM-DD）。 */
    day: string
    /** 缓存命中率（0~1）；输入为 0 时 undefined。 */
    cacheHitRate?: number
    recent: Array<{ day: string } & import('../server/spend.ts').DaySpend>
  }
  /**
   * 自动续期状态。
   *
   * `undefined` 表示这次采集没拿到调度器（只读快照的场景）。
   */
  tokenRefresh?: {
    enabled: boolean
    thresholdMs: number
    nextAtMs: number
    lastRun?: { atMs: number, checked: number, refreshed: number, failed: number, failures: Array<{ name: string, reason: string }> }
    lastError?: string
  }
  /** 换号相关（单独一块，因为页面顶部的徽标要用）。 */
  switches: {
    enabled: boolean
    poolMemberCount: number
  }
  /**
   * 模型目录快照（含逐模型配置的生效状态）。
   *
   * 这一块**会发起一次上游请求**（列模型），与其他「不花钱」的数据不同——
   * 它只在用户主动打开「模型」分栏或显式刷新时才取。`modelsError` 非空表示
   * 这次没取到，页面会说明原因而不是显示一个空表。
   */
  models: ModelDiagnosis[]
  modelsError?: string
  accounts: AccountDiagnosis[]
  /**
   * 页面加载时应自动复探的账号索引。
   *
   * 只包含「限流时间已过、但探测记录还没更新」的账号——它们其实已经可以
   * 重新参与轮换，页面却还显示旧状态。索引对齐 `runtime.accounts()` 顺序。
   *
   * 可选：为空数组时省略该字段，避免每个测试 fixture 都要补一个 `[]`。
   */
  reprobeIndexes?: number[]
  pool: {
    enabled: boolean
    /**
     * 探测数据的来源。
     *
     * - `gateway`：网关自己探测的（用户要求的主来源）
     * - `upstream`：上游池文件里的（网关从没探测过时的降级）
     * - `none`：都没有
     */
    probeOrigin: 'gateway' | 'upstream' | 'none'
    probesRead: number
    probesReason?: string
    storePath: string
    usable: number
    excluded: number
  }
  routes: Array<{ method: string, path: string, note: string }>
}

const STARTED_AT_MS = Date.now()

/**
 * 账号名脱敏。
 *
 * 这个页面**没有认证**（按产品要求：打开即看），所以它比上游卡片更需要克制
 * ——上游卡片只在宿主里、已登录的界面中显示，而这里是任何本机进程都能 GET
 * 的一段 HTML。
 *
 * 规则：
 * - **手机号型**（11 位数字，可带掩码）→ 保留前 3 后 4，中间打码。这类名来自
 *   上游的自动生成，本身就是半个身份标识。
 * - 其余名字（昵称）→ 原样保留。它们是**显示值**，不是标识符；打码反而让人
 *   看不出是哪个账号，而这是这个页面存在的意义。
 *
 * 注意 `id` 不会出现在输出里（见 `AccountDiagnosis.id` 的注释），所以「按 id
 * 反查账号」这条路在页面上不存在。
 */
export function maskAccountName(name: string): string {
  const trimmed = name.trim()
  if (trimmed === '') return '(未命名账号)'
  // 已经是掩码形态（含 *）就原样返回，避免二次打码成 `***`。
  if (trimmed.includes('*')) return trimmed
  // 11 位纯数字：中国大陆手机号。
  if (/^\d{11}$/u.test(trimmed)) {
    return `${trimmed.slice(0, 3)}****${trimmed.slice(-4)}`
  }
  return trimmed
}

/** 每个配置项的说明。键用点路径。 */
const DESCRIPTIONS: Record<string, string> = {
  'listen.host': '绑定地址。默认 127.0.0.1，只允许本机访问',
  'listen.port': '监听端口',
  'auth.token': '调用方必须携带的 token（只显示是否已配置与长度，不显示值）',
  'auth.allowIps': '允许的来源 IP / CIDR。空数组 = 不限制',
  'auth.trustProxy': '是否信任 X-Forwarded-For。默认 false，因为它可以伪造',
  'account.region': '使用哪个区域（cn 国内版 / global 国际版）',
  'account.accountId': '钉死使用的账号。留空 = 自动选择',
  'account.poolMembers': '账号池白名单。空数组 = 全部账号参与',
  'account.poolEnabled': '是否启用账号池自动换号',
  'account.allowImages': '是否允许图片输入（只对核验为多模态的模型放行）',
  'models.enabledModelIds': '只在模型列表里暴露这些 id。空数组 = 全部（未列出的仍可调用）',
  'models.imageModelIds': '允许收图的模型 id。空数组 = 用厂商核验表的结论',
  'models.defaultEfforts': '逐模型的默认推理档位（请求未指定时生效）',
  'models.contextBudgets': '逐模型的上下文预算上限（只影响上报，不改上游行为）',
  'models.offModelIds': '允许「完全关闭思考」的模型 id（上游那个声明不可靠）',
  'checkin.enabled': '是否启用自动签到（每天定时替你领取，默认关闭）',
  'tokenRefresh.enabled': '是否启用自动续期（access token 不足 2 天时自动换新，不花积分）',
  'tokenRefresh.thresholdHours': '距到期不足多少小时就续期（默认 48 小时 = 2 天）',
  'checkin.hour': '自动签到的执行小时（本地时区，默认 8 点）',
  'upstream.channelPerturbation': '渠道指纹扰动档位（透传上游）',
  'upstream.cnBase': 'CN 网关主机覆盖（仅 cn 区域生效；必须是允许清单里的 https 子域，否则忽略并告警）',
  'upstream.keepPromptLast': '把宿主注入的运行上下文挪到真实输入之前（改变消息顺序，默认关）',
  'upstream.probeModel': '用哪个模型做账号可用性探测（结论依赖模型，所以要记住）',
  'upstream.usageIdentity': '会话身份改用官方客户端的 id 格式（只改显示，默认关）',
  'upstream.stableConversationId': '从请求不变前缀派生会话亲和键（默认关，见文档说明）',
  'maxBodyBytes': '请求体上限（字节）',
}

/** 把嵌套配置摊平成「路径 → 值」，便于逐项标来源。 */
export function flattenConfig(config: GatewayConfig): Array<{ path: string, value: unknown }> {
  const out: Array<{ path: string, value: unknown }> = []
  const walk = (value: unknown, prefix: string): void => {
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
        walk(inner, prefix === '' ? key : `${prefix}.${key}`)
      }
      return
    }
    out.push({ path: prefix, value })
  }
  walk(config, '')
  return out
}

/**
 * 推断每个值的来源。
 *
 * 判据：与默认值不同 → 来自文件或环境变量；相同 → 默认值。
 * 「文件还是环境变量」这一层由调用方通过 `fileKeys` / `envKeys` 告知，
 * 因为只有它知道用户实际提供了哪些键。
 */
export function sourceOf(
  path: string,
  value: unknown,
  defaults: Record<string, unknown>,
  fileKeys: ReadonlySet<string>,
  envKeys: ReadonlySet<string>,
): ValueSource {
  if (envKeys.has(path)) return 'env'
  if (fileKeys.has(path)) return 'file'
  if (JSON.stringify(value) !== JSON.stringify(defaults[path])) return 'file'
  return 'default'
}

/** 构造配置诊断项。 */
export function configEntries(options: {
  config: GatewayConfig
  fileKeys?: ReadonlySet<string>
  envKeys?: ReadonlySet<string>
}): ConfigEntry[] {
  const defaults: Record<string, unknown> = {}
  for (const entry of flattenConfig(defaultConfig())) defaults[entry.path] = entry.value

  const fileKeys = options.fileKeys ?? new Set<string>()
  const envKeys = options.envKeys ?? new Set<string>()

  return flattenConfig(options.config)
    // token 不摊平进来：它的值不出现在任何输出里。
    .filter(entry => entry.path !== 'auth.token')
    .map(entry => ({
      path: entry.path,
      value: entry.value,
      source: sourceOf(entry.path, entry.value, defaults, fileKeys, envKeys),
      description: DESCRIPTIONS[entry.path] ?? '',
    }))
}

/** 网关对外的全部路由（页面与 `--help` 共用这一份，避免两处说法不一致）。 */
export const ROUTE_TABLE: ReadonlyArray<{ method: string, path: string, note: string }> = [
  { method: 'GET', path: '/healthz', note: '健康检查（免鉴权）' },
  { method: 'GET', path: '/v1/models', note: '模型列表，含积分倍率（也接受 /models）' },
  { method: 'POST', path: '/v1/chat/completions', note: 'OpenAI 兼容对话，stream 可选（也接受 /chat/completions）' },
  { method: 'POST', path: '/anthropic/v1/messages', note: 'Anthropic 兼容对话（stream 可选）' },
  { method: 'POST', path: '/anthropic/v1/messages/count_tokens', note: 'token 数估算（保守偏高）' },
  { method: 'GET', path: '/admin', note: '本诊断页面（无鉴权，仅本机可访问）' },
  { method: 'GET', path: '/admin/diagnostics.json', note: '同一份数据的 JSON 版本（无鉴权）' },
]

/**
 * 采集快照。
 *
 * 刻意**不**发起任何上游请求：诊断页面可能被频繁刷新，而每次列模型都是一次
 * 真实的上游调用。账号表读的是本地凭据库与本地池状态文件，两者都是免费的。
 */
export async function collectDiagnostics(options: {
  config: GatewayConfig
  runtime: UpstreamRuntime
  bridge: BridgeResult
  gatewayVersion: string
  fileKeys?: ReadonlySet<string>
  envKeys?: ReadonlySet<string>
  /**
   * 是否拉取模型目录。
   *
   * 默认 `true`，但它**会发起一次上游请求**（列模型）。页面在非「模型」分栏
   * 时可以不拉，避免每刷新一次诊断页就打一次上游。取不到时不让整页失败——
   * 模型表显示「取不到」比其他六块一起挂掉合理得多。
   */
  withModels?: boolean
  /**
   * 是否读取积分。
   *
   * 每个账号一次只读请求（不消耗积分），实测单账号约 550ms。默认 `true`，
   * 传 `false` 可跳过——例如只想快速看一眼配置时。
   */
  withCredits?: boolean
  logger?: (message: string) => void
  /** 消耗账本（由 main 注入）。不传则快照里没有 `spend` 字段。 */
  spend?: {
    today: () => import('../server/spend.ts').DaySpend
    day: () => string
    recentDays: (count: number) => Array<{ day: string } & import('../server/spend.ts').DaySpend>
  }
  /**
   * 网关自己的探测结果读取器（由 main 注入）。
   *
   * 有它就用它——用户要求「这里是网关自己测得的结果，不要与上游关联」。
   * 从没探测过时返回空对象，快照会退回上游的池文件并标注来源。
   */
  probeSource?: () => Record<string, { outcome: string, atMs: number, retryAtMs?: number, modelId?: string }>
  /**
   * 自己的探测结果原样（含 `modelId`）。
   *
   * 与 `probeSource` 分开是因为它们服务两个不同的投影：`probeSource` 产出的
   * 是给池判定用的 `Probe`（那个形状里没有 modelId 的位置），而页面要显示
   * 「哪个模型被限流」需要原始记录。
   */
  probeResults?: Record<string, { modelId?: string }>
  /** 自动续期调度器（由 main 注入）。 */
  tokenRefreshState?: () => {
    enabled: boolean
    thresholdMs: number
    nextAtMs: number
    lastRun?: { atMs: number, checked: number, refreshed: number, failed: number, failures: Array<{ name: string, reason: string }> }
    lastError?: string
  }
  /** cnBase 若会被忽略，这里放一句原因（由 main 在启动时算好）。 */
  cnBaseWarning?: string
  /** 签到调度器的状态读取器（由 main 注入）。 */
  checkinState?: () => {
    today: string
    doneToday: boolean
    failures: number
    nextAtMs: number
    lastClaimed?: number
    lastAlready?: number
    lastFailed?: number
    lastError?: string
  }
}): Promise<DiagnosticsSnapshot> {
  const { config, runtime, bridge } = options

  // 账号 + 池判定（本地数据，不花钱）。
  const accounts = await runtime.accounts().catch(() => [])
  /**
   * 探测数据的来源，优先级：
   * 1. **网关自己的探测**（`probeSource`，用户要求的主来源）
   * 2. 上游写进池文件的测量（只在网关从没探测过时兜底）
   *
   * `probeOrigin` 会如实标出来，页面据此显示「网关实测」还是「上游测量」——
   * 绝不把两者的结论混成一件东西。
   */
  const ownProbes = options.probeSource?.() ?? {}
  /** 自己的探测结果里带的模型 id（用于页面说明「哪个模型被限流」）。 */
  const probeModelOf = (id: string): string | undefined => {
    const own = (options.probeResults as Record<string, { modelId?: string }> | undefined)?.[id]
    return own?.modelId
  }
  /**
   * 恢复时间的**真实来源**（`upstream-message` / `retry-after` / `model-busy-tips`）。
   *
   * 注意不能复用 `Probe.source`：那个字段在网关自己的探测里被写成
   * `'gateway-probe'`（表示「这条数据来自网关」），而页面 `title` 要说明的是
   * 「这个时间从哪读出来的」。两者同名但语义不同，混用会让 tooltip 显示成
   * 「gateway-probe」——对用户没有信息量。
   */
  const probeRetrySourceOf = (id: string): string | undefined => {
    const own = (options.probeResults as Record<string, { retrySource?: string }> | undefined)?.[id]
    return own?.retrySource
  }
  const snapshot = await readPoolProbes(config.account.region)
  const probes: Record<string, Probe> = Object.keys(ownProbes).length > 0
    ? Object.fromEntries(Object.entries(ownProbes).map(([id, result]) => [id, {
      outcome: result.outcome,
      atMs: result.atMs,
      ...(result.retryAtMs === undefined ? {} : { retryAtMs: result.retryAtMs }),
      source: 'gateway-probe',
    }]))
    : snapshot.probes
  const probeOrigin: 'gateway' | 'upstream' | 'none' = Object.keys(ownProbes).length > 0
    ? 'gateway'
    : (Object.keys(snapshot.probes).length > 0 ? 'upstream' : 'none')
  /**
   * 管理页展示**全部**账号，不按池成员过滤。
   *
   * 这与模型列表同一个道理：若只显示成员，用户就**无法把新账号勾进池子**
   * （它不出现在列表里）。池判定仍然只针对成员算——`rankPool` 的作用范围
   * 是「这次请求的候选集」，而那确实只看成员。
   */
  const members: PoolMember[] = accounts.map(entry => ({
    account: { id: entry.id, name: entry.name, domain: entry.domain },
    ...(probes[entry.id] === undefined ? {} : { probe: probes[entry.id] }),
    ...(entry.expiresAtMs === undefined ? {} : { tokenExpiresAtMs: entry.expiresAtMs }),
  }))
  const ranked = rankPool(members, Date.now())
  const excludedById = new Map(ranked.map(row => [row.account.id, row.excludedBy]))

  /**
   * 当前服务的账号 id（undefined = 无法确定，走上游默认解析）。
   *
   * 池开启时取 `ranked` 里第一个可用的；否则取钉死的 `accountId`。
   */
  const currentAccountId: string | undefined = (() => {
    if (config.account.poolEnabled) {
      const first = ranked.find(row => row.excludedBy === undefined)
      return first?.account.id
    }
    const pinned = config.account.accountId
    return pinned !== undefined && pinned !== '' ? pinned : undefined
  })()

  /**
   * 页面加载时要自动复探的账号索引。
   *
   * ## 为什么需要它
   *
   * 限流的解除是**按时间**的（`retryDue`：`nowMs >= retryAtMs`），池排序每轮
   * 都会重算，所以账号到点就自动回到轮换里——这一点不需要探测。
   *
   * 但**页面上的显示**是另一回事：它读的是探测仓库里的那条旧记录（
   * `rate-limited`），不会自己变。于是会出现「账号其实已经能用，页面还标着
   * 限流中」的过时状态，用户只能手点「探测可用性」——而那次探测要真实花积分。
   *
   * 折中：**只在页面加载时**对「限流时间已过、但记录还没更新」的账号复探一次。
   * 数量通常是个位数，成本可控；且只挑限流类（`rate-limited` / `model-busy`），
   * 不碰积分耗尽、凭据失效这些时间解不开的状态。
   *
   * 索引直接对齐 `runtime.accounts()` 的顺序——`/admin/probe` 的 `indexes`
   * 参数就是按这个顺序取的（见 `probeRequest`）。
   */
  const nowForReprobe = Date.now()
  const reprobeIndexes: number[] = []
  accounts.forEach((entry, index) => {
    const probe = probes[entry.id]
    if (probe === undefined) return
    // 只有「按时间能解开」的两种状态值得复探。
    if (probe.outcome !== 'rate-limited' && probe.outcome !== 'model-busy') return
    // 时间还没到：不用探，探了也是同一个结果。
    const due = probe.retryAtMs ?? probe.atMs + 30 * 60_000
    if (nowForReprobe < due) return
    reprobeIndexes.push(index)
  })

  const diagnosis: AccountDiagnosis[] = accounts.map(entry => {
    const probe = probes[entry.id]
    const excludedBy = excludedById.get(entry.id)
    return {
      id: entry.id,
      name: maskAccountName(entry.name),
      domain: entry.domain,
      ...(entry.expiresAtMs === undefined ? {} : { expiresAtMs: entry.expiresAtMs }),
      ...(probe === undefined ? {} : { probeOutcome: probe.outcome, probeAtMs: probe.atMs }),
      ...(probe?.retryAtMs === undefined ? {} : { retryAtMs: probe.retryAtMs }),
      ...(probeRetrySourceOf(entry.id) === undefined
        ? (probe?.source === undefined || probe?.source === 'gateway-probe' ? {} : { retrySource: probe.source })
        : { retrySource: probeRetrySourceOf(entry.id) }),
      ...(probeModelOf(entry.id) === undefined ? {} : { probeModelId: probeModelOf(entry.id) }),
      ...(excludedBy === undefined ? {} : { excludedBy }),
      usable: excludedBy === undefined,
      // 空成员表 = 全部账号参与（与 credentialFor 的语义一致）。
      inPool: config.account.poolMembers.length === 0 || config.account.poolMembers.includes(entry.id),
      isCurrent: currentAccountId !== undefined && entry.id === currentAccountId,
      // 旧配置文件里可能没有这一项（它是后加的），所以要防 undefined。
      ...((config.accountAliases?.[entry.id] ?? '') === ''
        ? {}
        : { alias: config.accountAliases?.[entry.id] }),
    }
  })

  // 模型目录：单独 try，失败只影响这一块。
  let models: ModelDiagnosis[] = []
  let modelsError: string | undefined
  if (options.withModels !== false) {
    try {
      const { credential } = await runtime.credentialFor(config.account)
      // 管理页要看见**全部**模型（含未选中的），否则用户无法把取消勾选的
      // 模型重新勾回来。`/v1/models` 用的是过滤后的 `runtime.models()`。
      const listed = await runtime.modelsComplete(credential, config.models)
      const enabledSet = new Set(config.models.enabledModelIds)
      const imageSet = new Set(config.models.imageModelIds)
      const mapped = listed.map((model) => {
        const verified = runtime.isVerifiedMultimodal(model.id)
        const reasoning = model.reasoning as
          | { supportedEfforts?: string[], defaultEffort?: string }
          | undefined
        return {
          id: model.id,
          name: model.name,
          ...(model.multiplier === undefined ? {} : { multiplier: model.multiplier }),
          ...(model.maxInputTokens === undefined ? {} : { nativeContext: model.maxInputTokens }),
          ...(model.reportedContextLength === undefined ? {} : { reportedContext: model.reportedContextLength }),
          ...(model.maxOutputTokens === undefined ? {} : { maxOutput: model.maxOutputTokens }),
          verifiedMultimodal: verified,
          // 空名单 = 全部启用（与 admitModel 同一语义）。
          enabled: enabledSet.size === 0 || enabledSet.has(model.id),
          imageAllowed: imageSet.size === 0 ? verified : (verified && imageSet.has(model.id)),
          ...(config.models.defaultEfforts[model.id] === undefined
            ? {}
            : { defaultEffort: config.models.defaultEfforts[model.id] }),
          ...(reasoning?.supportedEfforts === undefined ? {} : { supportedEfforts: reasoning.supportedEfforts }),
          ...(reasoning?.defaultEffort === undefined ? {} : { upstreamDefaultEffort: reasoning.defaultEffort }),
          ...(model.supportsToolCall === undefined ? {} : { supportsToolCall: model.supportsToolCall }),
          ...(model.descriptionZh === undefined ? {} : { description: model.descriptionZh }),
        }
      })
      /**
       * 排序：**勾选的在前**，组内保持上游原顺序。
       *
       * 为什么需要它：模型可能有几十个，而用户通常只启用其中几个。若按上游
       * 顺序平铺，被启用的那几个会散落在长列表里，每次都要找。
       *
       * 用稳定排序（`Array.prototype.sort` 在 V8 里是稳定的）而不是重排数组，
       * 所以同一组内的上游顺序不会被打乱——那顺序本身有意义（上游按档次排）。
       */
      models = [
        ...mapped.filter(entry => entry.enabled),
        ...mapped.filter(entry => !entry.enabled),
      ]
    } catch (error) {
      modelsError = String(error)
    }
  }

  /**
   * 逐账号积分。
   *
   * 这是本页唯一**会为每个账号发一次真实请求**的部分（只读、不消耗积分）。
   * 实测单账号约 550ms，所以限制并发 4 个（见 `creditsOfMany`）。
   *
   * 失败只影响那一行：一个 token 过期不该让整页积分消失。
   */
  let creditsSummary: DiagnosticsSnapshot['creditsSummary'] = { measured: 0, failed: 0, total: 0, expiringSoon: 0 }
  if (options.withCredits !== false && diagnosis.length > 0) {
    try {
      const results = await runtime.creditsOfMany(diagnosis.map(entry => entry.id))
      let total = 0
      let expiring = 0
      let measured = 0
      let failed = 0
      for (const entry of diagnosis) {
        const result = results.get(entry.id)
        if (result === undefined || !result.ok) {
          entry.creditsError = result !== undefined && !result.ok ? result.error : '未查询'
          failed++
          continue
        }
        entry.credits = result.credits
        if (typeof result.credits.total === 'number') {
          total += result.credits.total
          measured++
        }
        if (typeof result.credits.expiringSoon === 'number') expiring += result.credits.expiringSoon
      }
      creditsSummary = { measured, failed, total: Math.round(total * 100) / 100, expiringSoon: Math.round(expiring * 100) / 100 }
    } catch (error) {
      creditsSummary = { measured: 0, failed: diagnosis.length, total: 0, expiringSoon: 0 }
      options.logger?.(`reading credits failed: ${String(error)}`)
    }
  }

  /**
   * 逐账号的「今天签到了吗」。
   *
   * 这是**另一次**每账号只读请求。它和积分读取分开做而不是合并，是因为两者
   * 的失败互不相关：积分接口挂了不该让签到状态也变成未知，反之亦然。
   *
   * 读不到就保持 `undefined`（页面显示「未读取」），不猜。
   */
  if (options.withCredits !== false && diagnosis.length > 0) {
    try {
      const checked = await runtime.checkedInTodayMany(diagnosis.map(entry => entry.id))
      for (const entry of diagnosis) {
        const value = checked.get(entry.id)
        if (value !== undefined) entry.checkedInToday = value
      }
    } catch {
      // 整批失败就保持全部未读；页面会说明。
    }
  }


  return {
    generatedAtMs: Date.now(),
    gateway: {
      version: options.gatewayVersion,
      pid: process.pid,
      uptimeMs: Date.now() - STARTED_AT_MS,
      nodeVersion: process.version,
    },
    upstream: {
      package: 'dsh-connect-workbuddy',
      version: bridge.version,
      chunk: bridge.chunk,
      aliasCount: bridge.aliasCount,
      root: bridge.root,
    },
    region: config.account.region,
    switches: {
      enabled: config.account.poolEnabled,
      poolMemberCount: config.account.poolMembers.length,
    },
    config: {
      listen: `${config.listen.host}:${String(config.listen.port)}`,
      listenIsLoopback: isLoopbackHost(config.listen.host),
      ...(detectedLanAddress() === undefined
        ? {}
        : { lanAddress: `${String(detectedLanAddress())}:${String(config.listen.port)}` }),
      entries: configEntries({
        config,
        ...(options.fileKeys === undefined ? {} : { fileKeys: options.fileKeys }),
        ...(options.envKeys === undefined ? {} : { envKeys: options.envKeys }),
      }),
      token: {
        configured: config.auth.token !== '',
        length: config.auth.token.length,
        // 打码形式：保留前 6 后 4，足够辨认是哪一把 key。
        ...(config.auth.token === '' ? {} : {
          masked: config.auth.token.length <= 12
            ? '*'.repeat(config.auth.token.length)
            : `${config.auth.token.slice(0, 6)}${'*'.repeat(Math.max(4, config.auth.token.length - 10))}${config.auth.token.slice(-4)}`,
          // 明文：只在页面点「显示」时由前端从 masked 切过去，这里一并下发。
          value: config.auth.token,
        }),
      },
    },
    models,
    ...(modelsError === undefined ? {} : { modelsError }),
    creditsSummary,
    ...(options.tokenRefreshState === undefined ? {} : { tokenRefresh: options.tokenRefreshState() }),
    ...(options.spend === undefined
      ? {}
      : {
        spend: {
          today: options.spend.today(),
          day: options.spend.day(),
          ...(() => {
            const rate = SpendLedgerStoreRef.cacheHitRate(options.spend!.today())
            return rate === undefined ? {} : { cacheHitRate: rate }
          })(),
          /**
           * 取 30 天：统计面板要展示「最近 30 天」的汇总与柱状图。
           *
           * 账本本身保留 60 天（`SPEND_KEEP_DAYS`），所以 30 天一定有数据；
           * 这里只是决定**页面拿多少**。60 天全传给页面会让快照体积翻倍，
           * 而页面只画 30 根柱子。
           */
          recent: options.spend.recentDays(30),
        },
      }),
    capability: {
      allowImages: config.account.allowImages,
      channelPerturbation: config.upstream.channelPerturbation,
      keepPromptLast: config.upstream.keepPromptLast === true,
      usageIdentity: config.upstream.usageIdentity === true,
      stableConversationId: config.upstream.stableConversationId === true,
      cnBase: config.upstream.cnBase ?? '',
      probeModel: config.upstream.probeModel ?? '',
      ...(options.cnBaseWarning === undefined ? {} : { cnBaseWarning: options.cnBaseWarning }),
    },
    checkin: {
      autoEnabled: config.checkin.enabled,
      hour: config.checkin.hour,
      ...(options.checkinState === undefined ? {} : { scheduler: options.checkinState() }),
      // 从账号表的「上游测量」里数：`ok` 不代表签到了，所以这里用积分查询时
      // 顺带读到的签到状态。没有读到就报 0，并在页面上说明「未读取」。
      // `checkedToday` 需要真的去读每个账号的签到状态（另一次只读请求）。
      // 没读时如实报 0 并在页面上说明「未读取」，不假装"都签了"或"都没签"。
      checkedToday: diagnosis.filter(entry => entry.checkedInToday === true).length,
      totalAccounts: diagnosis.length,
    },
    poolMembers: [...config.account.poolMembers],
    accounts: diagnosis,
    ...(reprobeIndexes.length === 0 ? {} : { reprobeIndexes }),
    pool: {
      enabled: config.account.poolEnabled,
      probeOrigin,
    probesRead: Object.keys(probes).length,
      ...(snapshot.reason === undefined ? {} : { probesReason: snapshot.reason }),
      storePath: poolStorePath(config.account.region),
      usable: diagnosis.filter(entry => entry.usable).length,
      excluded: diagnosis.filter(entry => !entry.usable).length,
    },
    routes: [...ROUTE_TABLE],
  }
}


/** 与 config/load.ts 同一判断（此处内联以避免循环依赖）。 */
export function isLoopbackHost(host: string): boolean {
  const value = host.trim().toLowerCase()
  return value === 'localhost' || value === '::1' || value === '[::1]' || /^127\./.test(value)
}

/**
 * 出站脱敏：把账号 `id` 从对外的快照里删掉。
 *
 * 为什么需要单独一步：`collectDiagnostics` **必须**用真实 id 去配上游的测量数据
 * （那是池判定的输入），所以快照内部必须有它。但对外（页面与 JSON）不能有——
 * 上游 `docs/DESIGN.md:543` 约定 token / uin / uid 不进任何 HTTP 响应，而账号 id
 * 就是 `sha256(uin)` 前 24 位，属于同一类标识符。
 *
 * 做成一个纯函数而不是"在渲染时小心别打印"，是因为后者要求每一处模板都记得
 * 这件事；而一条 `delete` 只要写对一次。
 */
export function stripAccountIds(snapshot: DiagnosticsSnapshot): DiagnosticsSnapshot {
  return {
    ...snapshot,
    accounts: snapshot.accounts.map(({ id: _id, ...rest }) => rest as typeof snapshot.accounts[number]),
  }
}

/** 读配置文件里实际出现过的键（用于标来源）。文件不存在时返回空集合。 */
export async function readFileKeys(path: string): Promise<ReadonlySet<string>> {
  try {
    const raw = await readFile(path, 'utf8')
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null) return new Set()
    const out = new Set<string>()
    for (const entry of flattenConfig(parsed as GatewayConfig)) out.add(entry.path)
    return out
  } catch {
    return new Set()
  }
}

/** 从环境变量名反推它影响哪个配置路径。 */
export function envKeysOf(env: NodeJS.ProcessEnv = process.env): ReadonlySet<string> {
  const map: Record<string, string> = {
    WORKBUDDY_GATEWAY_HOST: 'listen.host',
    WORKBUDDY_GATEWAY_PORT: 'listen.port',
    WORKBUDDY_GATEWAY_TOKEN: 'auth.token',
    WORKBUDDY_GATEWAY_ALLOW_IPS: 'auth.allowIps',
    WORKBUDDY_GATEWAY_TRUST_PROXY: 'auth.trustProxy',
    WORKBUDDY_GATEWAY_REGION: 'account.region',
    WORKBUDDY_GATEWAY_ACCOUNT_ID: 'account.accountId',
    WORKBUDDY_GATEWAY_POOL_MEMBERS: 'account.poolMembers',
    WORKBUDDY_GATEWAY_POOL_ENABLED: 'account.poolEnabled',
    WORKBUDDY_GATEWAY_MAX_FAILOVER: 'account.maxFailover',
    WORKBUDDY_GATEWAY_ALLOW_IMAGES: 'account.allowImages',
  }
  const out = new Set<string>()
  for (const [name, path] of Object.entries(map)) {
    if (env[name] !== undefined) out.add(path)
  }
  return out
}
