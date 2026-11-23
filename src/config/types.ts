/**
 * 网关的全部配置面。
 *
 * 设计原则与上游一致：**每一个开关都要能解释它为什么存在**，默认值必须是
 * 最安全的那个（默认关闭 / 默认最小权限）。
 *
 * @module workbuddy-agent-gateway/config
 */

/** 区域：国内版 / 国际版。与上游的 `WorkBuddyRegion` 同值。 */
export type Region = 'cn' | 'global'

/** 监听在哪。 */
export interface ListenConfig {
  /**
   * 绑定地址。
   *
   * 默认 `127.0.0.1`：绝大多数用法是「本机 Agent 调用本机网关」，而绑
   * `0.0.0.0` 会把你的积分对整网开放。要局域网访问必须显式改成具体地址，
   * 并且**必须同时配置 token 与（建议）IP 白名单**。
   */
  host: string
  /** 端口。默认 8099。 */
  port: number
}

/** 鉴权配置。 */
export interface AuthConfig {
  /**
   * 调用方必须携带的 token。
   *
   * **不允许为空**：网关花的是你的真实积分，一个无鉴权的对外 HTTP 端口
   * 等于把账号交给同机任何进程。启动时会校验，空值直接拒绝启动。
   */
  token: string
  /**
   * 允许的来源 IP / CIDR。空数组 = 不限制（仅建议在 host 为回环时使用）。
   *
   * 只对**直连**生效。用反向代理时，真实来源在 `X-Forwarded-For` 里，而
   * 那个头可以伪造——所以只有当 `trustProxy: true` 时才读它。
   */
  allowIps: string[]
  /**
   * 是否信任反向代理的 `X-Forwarded-For` / `X-Real-IP`。
   *
   * **默认 false**。打开它意味着任何能直连网关的客户端都可以伪造来源 IP，
   * 所以只在网关确实被一个你自己控制的反向代理挡在前面时才打开。
   */
  trustProxy: boolean
}

/** 账号选择策略。 */
export interface AccountConfig {
  /**
   * 使用哪个区域。
   *
   * 两个区域的凭据、目录、积分池彼此独立，一个网关实例服务一个区域
   * （与上游的双 provider 设计一致）。
   */
  region: Region
  /**
   * 固定使用哪个账号（上游的 accountId，即 `sha256(uin)[:24]`）。
   *
   * 留空 = 自动：优先用已签到的账号池成员（见 `poolMembers`），没有池成员时
   * 退到上游的默认解析（跟随桌面 App 当前登录）。
   */
  accountId?: string
  /**
   * 自动轮换时只用这些账号。空数组 = 用 store 里的全部账号。
   *
   * 这是「不要动我不想花积分的账号」的表达方式，与上游账号池的成员勾选同一个意思。
   */
  poolMembers: string[]
  /**
   * 是否启用账号池自动换号。
   *
   * 开启后：每次请求由 `rankPool` 的排序决定用谁（可用优先 → 快过期先花 →
   * 积分高 → 凭据新），请求失败时自动换下一个可用账号重试。
   *
   * **默认 `false`**，与上游一致：不替你决定花哪个账号的钱。且它是**运行时覆盖**，
   * 不写回你配置里的 `accountId`——关掉就立刻回到你钉死的那个账号。
   */
  poolEnabled: boolean
  // 换号上限这个概念已经去掉：池内所有账号都会参与轮换。
  //
  // 终止条件由 `tried` 数组保证（每个账号只试一次），所以不会死循环。
  // 代价是「池里全部账号都被限流」时，一条请求会真实计费 N 次——这是
  // 「让全部账号参与轮换」这个选择本身带来的，不是缺陷。
  /**
   * 是否允许发送图片。
   *
   * 默认 `true`，但**只对核验为多模态的模型放行**（见 upstream/modality.ts）。
   * 关掉它会拒绝任何带图片的请求，即使模型支持——用于「我知道这模型能看图，
   * 但我不想让它在这条链路上收图」的场合。
   */
  allowImages: boolean
}

/**
 * 逐模型的配置。
 *
 * ## 为什么需要这一层
 *
 * 上游的模型行有五个可配置项（启用/禁用、图片、可关闭思考、默认推理档位、
 * 上下文预算），而网关之前一个都没有——`/v1/models` 把上游给的全部模型照单
 * 全收，Agent 侧无法收窄。
 *
 * ## 三条不变量
 *
 * 1. **不存在的 id 不报错，只是不生效**。上游随时会下线模型，配置里留着一个
 *    已消失的 id 是正常现象；为此让整个网关起不来是本末倒置。这与上游
 *    `enabledModelIds` 的语义一致。
 * 2. **空数组 = 不限制**，不是「全部禁用」。一个空的启用列表让网关什么都不提供，
 *    是那种「一升级就全挂」的默认值。
 * 3. **每个字段都独立**。只配 `enabledModelIds` 时，图片/档位/预算一律走上游
 *    声明，不因为「没提到」而被清空。
 */
export interface ModelsConfig {
  /**
   * 只在 `/v1/models` 里暴露这些模型 id。
   *
   * 空数组 = 暴露全部（默认）。设置后，未列出的模型不会出现在模型列表里，
   * 且请求它们时会被 400 拒绝——**这是唯一的强制点**：只把模型从列表里藏起来、
   * 却仍允许调用，等于「看不见但能用」，Agent 会以为列表是权威。
   */
  enabledModelIds: string[]
  /**
   * 允许接收图片的模型 id。
   *
   * **与核验表的关系**：两者都必须通过。核验表说 `text` 的模型，写进这里也不会
   * 放行（厂商文档比用户判断更权威）；核验表说 `multimodal` 但没写进这里的，
   * 默认也不放行——这样「这个网关允许哪些模型看图」是一次显式决定。
   *
   * 空数组 = 用核验表的结论（`multimodal` 才放行）。
   */
  imageModelIds: string[]
  /**
   * 逐模型的默认推理档位。键是模型 id，值是档位名（如 `low` / `high`）。
   *
   * 请求里**没有** `reasoning_effort` 时用这里的值；请求显式指定时以请求为准
   * （不覆盖调用方的选择）。
   */
  defaultEfforts: Record<string, string>
  /**
   * 逐模型的上下文预算上限（token 数）。键是模型 id。
   *
   * 用途是把「上游宣称 96 万上下文」压到一个 Agent 实际能安全使用的值。设置后
   * 它只影响 `/v1/models` 里上报的 `context_length` 与 `count_tokens` 的参考值，
   * **不改变上游行为**——上游该拒还是会拒。
   */
  contextBudgets: Record<string, number>
  /**
   * 允许「完全关闭思考」的模型 id。
   *
   * 上游的 `canDisableThinking` 并不可靠（它说可以，实测有些模型对 `off`
   * 返回 400/11133）。名单内才把 `off` 当作可选项；不在名单里时请求 `off`
   * 会被改成正数档位，而不是发出去换一个 400。
   */
  offModelIds: string[]
}

/**
 * 自动签到配置。
 *
 * ## 为什么默认关闭
 *
 * 签到是一次**真实写入**，会在用户账号上领取奖励。一个默认替你领奖的插件，
 * 等于替它的主人做了属于主人的决定。上游为此专门写了长注释（issue #191）：
 * 漏签一天会把连签清零（那位报告者已经在 32 天），所以「用户可能决定让它做」
 * 是成立的——但那是**用户**的决定，落在这个开关上。
 */
/**
 * 自动续期配置。
 *
 * 默认**开启**：access token 过期后账号会变成「凭据被拒」被踢出池，
 * 而续期不花钱、只是发一次 OAuth 请求。默认关会让用户莫名其妙丢号。
 */
export interface TokenRefreshConfig {
  /** 是否启用。 */
  enabled: boolean
  /**
   * 距到期不足多少小时就续。不填用默认 48（2 天）。
   *
   * 用户要求「不足 2 天自动续期」。上游默认是 5 分钟——在网关场景下太薄，
   * 因为实测 access 与 refresh 只差 48 小时，错过那个窗口就没救了。
   */
  thresholdHours?: number
}

export interface CheckinConfig {
  /** 是否启用自动签到。默认关闭。 */
  enabled: boolean
  /** 每天几点执行（本地时区，0-23）。默认 8。 */
  hour: number
  /** 时区。留空用本机时区。 */
  timeZone?: string
}

/** 上游行为开关。 */
export interface UpstreamConfig {
  /**
   * 透传给上游的 `channelPerturbation` / `keepPromptLast` 之类。
   *
   * 网关不重复发明这些开关：它们的行为与上游完全一致，这里只是让运维者
   * 能在不装 DSH 的情况下也用上。
   */
  channelPerturbation: 'off' | 'failure' | 'always'
  /**
   * 上游 CN 网关覆盖。仅 `region: cn` 生效。
   *
   * 值必须通过上游的允许清单（copilot.tencent.com / tencentbuddy.com /
   * workbuddy.cn / codebuddy.cn 的子域 + https），否则网关**忽略它并告警**——
   * 这个值会被拼在每条带 Bearer 的请求前，允许任意 URL 等于允许把 token
   * 转发到任意主机。
   */
  cnBase?: string
  /**
   * 把宿主注入的运行上下文挪到真实输入之前（透传上游 `keepPromptLast`）。
   *
   * 用途：上游用量页的「请求」列取自 body 里**最后一条** user 消息，而 DSH
   * 把时间采样、运行时上下文这些追加在用户真实输入**之后**，那一列于是记的是
   * 注入块。开启后把它们搬到真实输入之前，并剥掉被记录那条的 `<acp>` 前缀。
   *
   * **默认关闭**：它改变的是消息顺序，属于上游会数到的东西。
   */
  keepPromptLast: boolean
  /**
   * 用哪个模型做账号可用性探测。
   *
   * ## 为什么它必须是配置项
   *
   * 探测的结论**依赖模型**：不同模型的限流阈值、忙闲状态都不同，同一个账号
   * 用 flash 探测可能 `ok`，用 pro 就可能 `model-busy`。所以「用哪个模型探」
   * 是一个需要记住的决定，不能每次打开页面都回到默认值。
   *
   * 留空表示「用第一个启用的模型」。
   */
  probeModel: string
  /**
   * 会话身份三件套改用官方客户端的 id 格式（32 位十六进制 UUIDv7 + X-Request-ID）。
   *
   * 只影响**id 的格式**：让上游用量页把这笔记成官方客户端那样的形状。
   * `User-Agent` 与请求正文在两种取值下都不变。
   *
   * **默认关**：证据来自报告者账号级的实测，本网关未在真机复现；而一个纯显示
   * 对齐不该成为某个账号开始失败的理由。（上游同样默认关，理由相同。）
   */
  usageIdentity: boolean
  /**
   * 从请求体的不变前缀派生 `X-Conversation-ID`（上游的请求前缀亲和键）。
   *
   * 上游 5.24.15 起默认开（#275 的冻结单变量实验）。网关**默认关**，这是刻意的
   * 差异：那条实验测的是「同一账号、同一模型、同一提示前缀」下的缓存命中，
   * 而网关前面坐着任意多个外部 Agent，请求前缀通常各不相同。照搬默认值等于
   * 让所有用户承担一个在这个拓扑下没被验证过的形状变化。
   */
  stableConversationId: boolean
}

/**
 * 账号别名（只影响显示）。
 *
 * 键是**账号 id**（不是名字）：名字会被脱敏、也可能重名，id 是稳定的。
 * 但 id 不能出现在页面上（隐私约定），所以页面用「行序号」读写，
 * 由服务端翻译。
 *
 * 值的用途是**给人看**：「这是谁的号」。它只影响显示，不参与任何判定——
 * 不参与池排序、不影响可用性、不进导出文件。
 */
export interface AliasConfig {
  [accountId: string]: string
}

/** 网关总配置。 */
export interface GatewayConfig {
  listen: ListenConfig
  auth: AuthConfig
  account: AccountConfig
  models: ModelsConfig
  checkin: CheckinConfig
  /**
   * 自动续期。
   *
   * 后台定期检查 access token，不足 2 天就续。**不花积分**（走 OAuth 刷新，
   * 不产生推理请求）。
   *
   * 与「一键续期」按钮是同一个 `runtime.refreshAccount()`，区别只是触发方式：
   * 按钮由人点，这个由定时器。
   */
  tokenRefresh: TokenRefreshConfig
  /** 账号别名（只影响显示）。 */
  accountAliases: AliasConfig
  upstream: UpstreamConfig
  /**
   * 请求体上限（字节）。默认 32 MB，与上游 shim 的量级一致。
   */
  maxBodyBytes: number
}

/** 默认配置。 */
export function defaultConfig(): GatewayConfig {
  return {
    listen: { host: '127.0.0.1', port: 8099 },
    // token 没有默认值：必须由使用者提供，否则拒绝启动。
    auth: { token: '', allowIps: [], trustProxy: false },
    account: { region: 'cn', poolMembers: [], poolEnabled: false, allowImages: true },
    models: { enabledModelIds: [], imageModelIds: [], defaultEfforts: {}, contextBudgets: {}, offModelIds: [] },
    checkin: { enabled: false, hour: 8 },
    tokenRefresh: { enabled: true },
    accountAliases: {},
    upstream: { channelPerturbation: 'failure', keepPromptLast: false, usageIdentity: false, stableConversationId: false, probeModel: '' },
    maxBodyBytes: 32 * 1024 * 1024,
  }
}
