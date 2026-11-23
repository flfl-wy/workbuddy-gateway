/**
 * 配置解析：环境变量 + 配置文件。
 *
 * 优先级：命令行参数 > 环境变量 > 配置文件 > 内置默认。
 *
 * 「空 token 拒绝启动」这条检查放在这里而不是校验层：它是这个网关唯一一处
 * **宁可不启动也不能带病运行**的地方——一个无鉴权的对外 HTTP 端口会让任何人
 * 花光你的积分，而那种故障没有事后补救。
 *
 * @module workbuddy-agent-gateway/config/load
 */

import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { defaultConfig, type AliasConfig, type GatewayConfig, type Region } from './types.ts'

/** 配置文件默认位置。 */
export function defaultConfigPath(): string {
  return join(homedir(), '.workbuddy-gateway', 'config.json')
}

/**
 * 解析环境变量。
 *
 * `checkin` 特意用独立的窄类型：它只需要携带**环境里显式出现的项**，
 * 而不是一份完整的 `CheckinConfig`。这样「配置文件赢了就丢掉环境那一项」的
 * 逻辑才能表达——一个完整的对象无法表达"这一项没被环境设置"。
 */
/** 环境变量解析结果：`checkin` 允许只带显式出现的项。 */
export type EnvConfig = Omit<Partial<GatewayConfig>, 'checkin'> & {
  checkin?: Partial<GatewayConfig['checkin']>
  accountAliases?: AliasConfig
}

export function configFromEnv(env: NodeJS.ProcessEnv = process.env): EnvConfig {
  const out: EnvConfig = {}

  const host = env.WORKBUDDY_GATEWAY_HOST
  const port = env.WORKBUDDY_GATEWAY_PORT
  if (host !== undefined || port !== undefined) {
    out.listen = {
      host: host ?? defaultConfig().listen.host,
      port: port === undefined ? defaultConfig().listen.port : Number(port),
    }
  }

  const token = env.WORKBUDDY_GATEWAY_TOKEN
  const allowIps = env.WORKBUDDY_GATEWAY_ALLOW_IPS
  const trustProxy = env.WORKBUDDY_GATEWAY_TRUST_PROXY
  if (token !== undefined || allowIps !== undefined || trustProxy !== undefined) {
    out.auth = {
      token: token ?? '',
      allowIps: allowIps === undefined ? [] : allowIps.split(',').map(entry => entry.trim()).filter(entry => entry !== ''),
      trustProxy: trustProxy === '1' || trustProxy === 'true',
    }
  }

  const region = env.WORKBUDDY_GATEWAY_REGION
  const accountId = env.WORKBUDDY_GATEWAY_ACCOUNT_ID
  const poolMembers = env.WORKBUDDY_GATEWAY_POOL_MEMBERS
  const poolEnabled = env.WORKBUDDY_GATEWAY_POOL_ENABLED
  const allowImages = env.WORKBUDDY_GATEWAY_ALLOW_IMAGES
  if (region !== undefined || accountId !== undefined || poolMembers !== undefined
    || poolEnabled !== undefined || allowImages !== undefined) {
    const fallback = defaultConfig().account
    out.account = {
      region: region === 'global' ? 'global' : (region === 'cn' ? 'cn' : fallback.region),
      ...(accountId === undefined || accountId === '' ? {} : { accountId }),
      poolMembers: poolMembers === undefined
        ? []
        : poolMembers.split(',').map(entry => entry.trim()).filter(entry => entry !== ''),
      poolEnabled: poolEnabled === '1' || poolEnabled === 'true',
      // 与其它布尔开关相反：图片默认**开**，所以只有显式写 0/false 才关。
      allowImages: !(allowImages === '0' || allowImages === 'false'),
    }
  }

  const probeModel = env.WORKBUDDY_GATEWAY_PROBE_MODEL

  const checkinEnabled = env.WORKBUDDY_GATEWAY_AUTO_CHECKIN
  const checkinHour = env.WORKBUDDY_GATEWAY_CHECKIN_HOUR
  if (checkinEnabled !== undefined || checkinHour !== undefined) {
    out.checkin = {
      ...(checkinEnabled === undefined
        ? {}
        : { enabled: checkinEnabled === '1' || checkinEnabled === 'true' }),
      ...(checkinHour === undefined || Number.isNaN(Number(checkinHour))
        ? {}
        : { hour: Number(checkinHour) }),
    }
  }

  if (probeModel !== undefined) {
    out.upstream = { ...(out.upstream as Record<string, unknown> | undefined ?? {}), probeModel } as EnvConfig['upstream']
  }

  return out
}

/** 读配置文件；不存在时返回空对象（配置文件是可选的）。 */
export async function configFromFile(path: string): Promise<Partial<GatewayConfig>> {
  try {
    const raw = await readFile(path, 'utf8')
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('配置文件必须是一个 JSON 对象')
    }
    return parsed as Partial<GatewayConfig>
  } catch (error) {
    if (isNotFound(error)) return {}
    throw new Error(`读取配置文件 ${path} 失败：${String(error)}`)
  }
}

/**
 * 深合并：只对对象逐层合并，数组整体替换（与大多数配置系统的约定一致）。
 *
 * ## `checkin.enabled` 是这条规则的一个显式例外
 *
 * 一般约定是「环境变量 > 配置文件」，因为运维用环境变量临时覆盖是常态。
 * 但自动签到开关不能这样：**它可以从页面上点开/关掉，而页面写的是配置文件**。
 * 于是出现一个自相矛盾的现场（用户实测报告）：
 *
 * 1. 页面上关掉自动签到 → 写进 `config.json` 的 `checkin.enabled = false`；
 * 2. 但启动时环境里还留着 `WORKBUDDY_GATEWAY_AUTO_CHECKIN=1`（之前试过功能，
 *    或者写进了 shell profile / launchd / systemd）；
 * 3. 重启 → 环境变量把它改回 `true` → **用户关掉的开关自己弹回来了**。
 *
 * 这不是"优先级"的问题，是「同一个开关有两个真源」的问题。页面上能看到并操作
 * 的开关，必须以页面写入的那份为准，否则它就不是一个可用的开关。
 *
 * 所以：**只要配置文件里显式写了 `checkin.enabled`，环境变量就不覆盖它。**
 * 环境变量只在配置文件没提这一项时生效（首次部署、纯环境变量部署）。
 */
export function mergeConfig(
  base: GatewayConfig,
  ...layers: Array<EnvConfig | undefined>
): GatewayConfig {
  let result = base
  for (const layer of layers) {
    if (layer === undefined) continue
    result = {
      listen: { ...result.listen, ...layer.listen },
      auth: { ...result.auth, ...layer.auth },
      account: { ...result.account, ...layer.account },
      models: { ...result.models, ...layer.models },
      checkin: { ...result.checkin, ...layer.checkin },
      tokenRefresh: { ...result.tokenRefresh, ...layer.tokenRefresh },
      accountAliases: { ...result.accountAliases, ...layer.accountAliases },
      upstream: { ...result.upstream, ...layer.upstream },
      maxBodyBytes: layer.maxBodyBytes ?? result.maxBodyBytes,
    }
  }
  return result
}

/**
 * 加载并校验配置。
 *
 * 校验失败抛出**可执行**的错误信息——运维者需要知道改哪个字段、改成什么。
 */
export async function loadConfig(options?: {
  path?: string
  env?: NodeJS.ProcessEnv
  overrides?: Partial<GatewayConfig>
}): Promise<{ config: GatewayConfig, source: string }> {
  const path = resolve(options?.path ?? defaultConfigPath())
  const fromFile = await configFromFile(path)
  const fromEnv = configFromEnv(options?.env)

  /**
   * `checkin.enabled` 的特殊优先级：**配置文件里显式写了就赢**。
   *
   * 理由见 `mergeConfig` 的注释：这个开关可以从页面上点，而页面写的是文件。
   * 若环境变量总是覆盖它，用户"关掉 → 重启 → 又打开"就会反复发生（实测报告）。
   *
   * 判定标准是「文件里**显式出现**这一项」，不是「值与默认值不同」——
   * 用户明确写 `enabled: false` 与"没写、取默认 false"必须区分：前者是决定，
   * 后者只是缺省。
   */
  if (fromFile.checkin !== undefined && Object.hasOwn(fromFile.checkin, 'enabled')) {
    if (fromEnv.checkin !== undefined) {
      // 只让 hour 继续受环境变量影响（它没有页面开关，纯环境变量覆盖是合理的）。
      const { enabled: _ignored, ...rest } = fromEnv.checkin
      fromEnv.checkin = rest
    }
  }

  const config = mergeConfig(defaultConfig(), fromFile, fromEnv, options?.overrides)
  validate(config)
  return { config, source: path }
}

/** 校验；抛出的错误必须能直接指导修复。 */
export function validate(config: GatewayConfig): void {
  if (config.auth.token === '') {
    throw new Error(
      '缺少 API token，网关拒绝启动。\n'
      + '  一个无鉴权的对外端口会让同机任何程序花光你的 WorkBuddy 积分。\n'
      + '  设一个足够长的随机串，例如：\n'
      + '    export WORKBUDDY_GATEWAY_TOKEN="sk-$(openssl rand -hex 24)"\n'
      + '  或在配置文件里写 {"auth": {"token": "..."}}。',
    )
  }
  if (config.auth.token.length < 16) {
    throw new Error(
      `API token 太短（${String(config.auth.token.length)} 字符）。`
      + '请至少用 16 个字符的随机值，例如 `openssl rand -hex 24`。',
    )
  }
  if (!Number.isInteger(config.listen.port) || config.listen.port < 1 || config.listen.port > 65535) {
    throw new Error(`listen.port 必须是 1-65535 的整数，当前是 ${String(config.listen.port)}`)
  }
  if (config.account.region !== 'cn' && config.account.region !== 'global') {
    throw new Error(`account.region 只能是 "cn" 或 "global"，当前是 ${String(config.account.region)}`)
  }
  if (!Number.isInteger(config.checkin.hour) || config.checkin.hour < 0 || config.checkin.hour > 23) {
    throw new Error(
      `checkin.hour 必须是 0-23 的整数，当前是 ${String(config.checkin.hour)}。`
      + '它是自动签到的执行小时（本地时区）。',
    )
  }
  if (!Number.isFinite(config.maxBodyBytes) || config.maxBodyBytes <= 0) {
    throw new Error(`maxBodyBytes 必须是正数，当前是 ${String(config.maxBodyBytes)}`)
  }
  if (config.account.poolEnabled && config.account.poolMembers.length === 0 && (config.account.accountId ?? '') === '') {
    process.stderr.write(
      '[gateway] 警告：已开启账号池，但 poolMembers 与 accountId 都是空的。'
      + '此时会退到「上游默认解析」（跟随桌面 App 当前登录），而不是在池内排序。\n',
    )
  }
  // 绑定到非回环地址却没有任何来源限制时，明确警告（不阻止）。
  // 阻止会挡住合法用法（例如用户自己知道是内网且已用防火墙），但沉默更糟。
  if (!isLoopbackHost(config.listen.host) && config.auth.allowIps.length === 0) {
    process.stderr.write(
      `[gateway] 警告：监听在 ${config.listen.host}（非回环）且 allowIps 为空，`
      + '任何能访问该地址的主机只要拿到 token 就能花你的积分。建议配置 auth.allowIps。\n',
    )
  }
}

/** 是否是回环地址。 */
export function isLoopbackHost(host: string): boolean {
  const value = host.trim().toLowerCase()
  return value === 'localhost' || value === '::1' || value === '[::1]' || /^127\./.test(value)
}

/** 区域归一化（供 CLI 参数用）。 */
export function parseRegion(value: string | undefined): Region | undefined {
  if (value === 'cn' || value === 'global') return value
  return undefined
}

function isNotFound(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT'
}
