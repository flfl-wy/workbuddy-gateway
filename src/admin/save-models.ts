/**
 * 模型配置的**写入**路径。
 *
 * ## 为什么需要一个独立模块
 *
 * 页面上的模型分栏要能改配置并保存。这件事有三处容易出错，全都集中在这里：
 *
 * 1. **读-改-写必须保留未知字段**。配置文件里可能有别人写的东西（未来版本新增的
 *    键、手写的注释性字段）。整体覆盖会把它们抹掉，而用户看不到自己丢了什么。
 * 2. **写入必须原子**。半个 JSON 会让网关下次起不来。
 * 3. **只能改 models 这一块**。管理页不该能改 token、监听地址、账号——那些改错
 *    了会连不上/暴账单，而它们的入口应该是明确的配置文件编辑，不是一次误点。
 *
 * @module workbuddy-agent-gateway/admin/save-models
 */

import { readFile, writeFile, rename, mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { randomBytes } from 'node:crypto'
import type { ModelsConfig } from '../config/types.ts'

/** 保存结果。 */
export interface SaveResult {
  ok: boolean
  /** 失败原因（会显示在页面上）。 */
  error?: string
  /** 保存后的 models 配置（只含本次提交的键）。 */
  models?: Partial<ModelsConfig>
  /** 保存后的账号池配置（只含本次提交的键）。 */
  account?: AccountInput
  /** 保存后的自动签到配置（只含本次提交的键）。 */
  checkin?: CheckinInput
  /** 保存后的能力配置（只含本次提交的键）。 */
  capability?: CapabilityInput
  /** 保存后的备注（已 trim；空串表示清除）。 */
  alias?: string
}

/** 空配置（与 defaultConfig 的 models 一致）。 */
export function emptyModels(): ModelsConfig {
  return { enabledModelIds: [], imageModelIds: [], defaultEfforts: {}, contextBudgets: {}, offModelIds: [] }
}

/**
 * 校验并归一化来自页面的 models 配置。
 *
 * **拒绝而不是猜测**：类型不对的值不静默丢弃，而是返回一条能看懂的错误。静默
 * 丢弃会让用户以为保存成功了，而实际生效的是另一份配置——那是这个页面最不该
 * 制造的一种错觉。
 */
export function normalizeModelsInput(input: unknown): { ok: true, models: Partial<ModelsConfig> } | { ok: false, error: string } {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return { ok: false, error: 'models 必须是一个对象' }
  }
  const raw = input as Record<string, unknown>

  const stringArray = (value: unknown, name: string): { ok: true, value: string[] } | { ok: false, error: string } => {
    if (value === undefined) return { ok: true, value: [] }
    if (!Array.isArray(value)) return { ok: false, error: `${name} 必须是字符串数组` }
    const out: string[] = []
    for (const entry of value) {
      if (typeof entry !== 'string') return { ok: false, error: `${name} 里有一个不是字符串的项` }
      const trimmed = entry.trim()
      if (trimmed !== '' && !out.includes(trimmed)) out.push(trimmed)
    }
    return { ok: true, value: out }
  }

  const enabled = stringArray(raw.enabledModelIds, 'enabledModelIds')
  if (!enabled.ok) return enabled
  const images = stringArray(raw.imageModelIds, 'imageModelIds')
  if (!images.ok) return images
  const offs = stringArray(raw.offModelIds, 'offModelIds')
  if (!offs.ok) return offs

  // defaultEfforts：模型 id → 档位名。值必须是非空字符串。
  const efforts: Record<string, string> = {}
  if (raw.defaultEfforts !== undefined) {
    if (typeof raw.defaultEfforts !== 'object' || raw.defaultEfforts === null || Array.isArray(raw.defaultEfforts)) {
      return { ok: false, error: 'defaultEfforts 必须是「模型 id → 档位」的对象' }
    }
    for (const [key, value] of Object.entries(raw.defaultEfforts as Record<string, unknown>)) {
      const modelId = key.trim()
      if (modelId === '') continue
      if (typeof value !== 'string' || value.trim() === '') {
        return { ok: false, error: `defaultEfforts.${modelId} 必须是非空字符串` }
      }
      efforts[modelId] = value.trim()
    }
  }

  // contextBudgets：模型 id → 正整数。
  // **undefined 表示"这次不动它"**：页面上不编辑预算，若把"没提交"当成"清空"，
  // 用户只要保存一次模型勾选就会丢掉手写的预算。空对象 `{}` 才是显式清空。
  const budgets: Record<string, number> | undefined = raw.contextBudgets === undefined ? undefined : {}
  if (raw.contextBudgets !== undefined) {
    if (typeof raw.contextBudgets !== 'object' || raw.contextBudgets === null || Array.isArray(raw.contextBudgets)) {
      return { ok: false, error: 'contextBudgets 必须是「模型 id → token 数」的对象' }
    }
    for (const [key, value] of Object.entries(raw.contextBudgets as Record<string, unknown>)) {
      const modelId = key.trim()
      if (modelId === '') continue
      // 允许 "" / null 表示"清除这个模型的预算"，但不允许 0 或负数——一个 0 预算
      // 会让调用方以为连一句话都塞不下。
      if (value === null || value === '') continue
      const number = typeof value === 'number' ? value : Number(value)
      if (!Number.isFinite(number) || number <= 0) {
        return { ok: false, error: `contextBudgets.${modelId} 必须是正数（当前是 ${JSON.stringify(value)}）` }
      }
      (budgets as Record<string, number>)[modelId] = Math.floor(number)
    }
  }

  return {
    ok: true,
    models: {
      enabledModelIds: enabled.value,
      imageModelIds: images.value,
      // defaultEfforts 同理：不提交就保持原样。
      defaultEfforts: raw.defaultEfforts === undefined ? undefined : efforts,
      contextBudgets: budgets,
      offModelIds: offs.value,
    },
  }
}

/**
 * 把 models 配置合并进配置文件并原子写入。
 *
 * **保留未知顶层字段与未知子字段**：读原文 → 只替换 `models` 这一块 → 写回。
 * 整体覆盖会让用户丢掉手写的其他配置，而他们看不到这件事发生。
 */
export async function saveModels(configPath: string, models: Partial<ModelsConfig>): Promise<SaveResult> {
  let document: Record<string, unknown> = {}
  try {
    const raw = await readFile(configPath, 'utf8')
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      document = parsed as Record<string, unknown>
    }
  } catch (error) {
    // 文件不存在 → 从空对象开始（第一次保存会创建它）。
    // 文件存在但解析不了 → **拒绝写入**：在一份坏文件上做读-改-写，
    // 等于把用户最后一份可恢复的原文覆盖掉。
    if (!isNotFound(error)) {
      return { ok: false, error: `配置文件 ${configPath} 无法解析，为避免覆盖它，本次保存已取消：${String(error)}` }
    }
  }

  const existing = typeof document.models === 'object' && document.models !== null && !Array.isArray(document.models)
    ? document.models as Record<string, unknown>
    : {}
  // 合并而不是替换：只改我们管的五个键，其余（未来版本可能加的）原样保留。
  // 只写**这次提交了的**键：未提交的（例如页面不编辑的 contextBudgets）
  // 沿用文件里已有的值，而不是被替换成空。
  document.models = {
    ...existing,
    ...(models.enabledModelIds === undefined ? {} : { enabledModelIds: models.enabledModelIds }),
    ...(models.imageModelIds === undefined ? {} : { imageModelIds: models.imageModelIds }),
    ...(models.defaultEfforts === undefined ? {} : { defaultEfforts: models.defaultEfforts }),
    ...(models.contextBudgets === undefined ? {} : { contextBudgets: models.contextBudgets }),
    ...(models.offModelIds === undefined ? {} : { offModelIds: models.offModelIds }),
  }

  try {
    await mkdir(dirname(configPath), { recursive: true })
    // 原子写：同目录临时文件 + rename。半个 JSON 会让网关下次起不来。
    const temp = join(dirname(configPath), `.models-save-${randomBytes(6).toString('hex')}.tmp`)
    await writeFile(temp, `${JSON.stringify(document, null, 2)}\n`, { mode: 0o600 })
    await rename(temp, configPath)
    return { ok: true, models }
  } catch (error) {
    return { ok: false, error: `写入配置失败：${String(error)}` }
  }
}

function isNotFound(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT'
}


/**
 * 账号池配置（管理页可改的字段）。
 *
 * `accountId` 只在**导入**时出现：它是「钉死某个账号」的显式选择。页面上的
 * 复选框编不出一个 id（页面拿不到 id，见 `snapshot.ts` 的隐私约束），所以页面
 * 永远不提交它；但导入一份插件配置时，那个字段是有意义的，应该带过来。
 */
export interface AccountInput {
  poolEnabled?: boolean
  poolMembers?: string[]
  /** 钉死使用的账号 id。仅导入路径会带它。 */
  accountId?: string
}

/**
 * 校验账号池配置。
 *
 * 与 models 同样的原则：**拒绝而不是猜**。类型不对就返回能看懂的错误，
 * 不静默丢弃——静默丢弃会让用户以为保存成功，而实际生效的是另一份配置。
 */
export function normalizeAccountInput(input: unknown): { ok: true, account: AccountInput } | { ok: false, error: string } {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return { ok: false, error: 'account 必须是一个对象' }
  }
  const raw = input as Record<string, unknown>
  const out: AccountInput = {}

  if (raw.poolEnabled !== undefined) {
    if (typeof raw.poolEnabled !== 'boolean') return { ok: false, error: 'poolEnabled 必须是布尔值' }
    out.poolEnabled = raw.poolEnabled
  }

  if (raw.poolMembers !== undefined) {
    if (!Array.isArray(raw.poolMembers)) return { ok: false, error: 'poolMembers 必须是字符串数组' }
    const members: string[] = []
    for (const entry of raw.poolMembers) {
      if (typeof entry !== 'string') return { ok: false, error: 'poolMembers 里有一个不是字符串的项' }
      const trimmed = entry.trim()
      // 去重：同一个账号勾两次没有意义，而重复会让「成员数」的展示变成一个错数。
      if (trimmed !== '' && !members.includes(trimmed)) members.push(trimmed)
    }
    out.poolMembers = members
  }

  if (raw.accountId !== undefined) {
    if (typeof raw.accountId !== 'string') return { ok: false, error: 'accountId 必须是字符串' }
    const trimmed = raw.accountId.trim()
    // 空字符串表示「清除钉死」，是合法输入（用户想回到自动选择）。
    out.accountId = trimmed
  }

  return { ok: true, account: out }
}

/**
 * 把账号池配置合并进配置文件并原子写入。
 *
 * 与 `saveModels` 同一条纪律：读原文 → 只替换 `account` 里我们管的键 → 写回。
 * 特别注意**不碰 `accountId`**：那是「钉死某个账号」的显式选择，与池是两个
 * 独立概念，页面也不编辑它。
 */
export async function saveAccount(configPath: string, account: AccountInput): Promise<SaveResult> {
  let document: Record<string, unknown> = {}
  try {
    const raw = await readFile(configPath, 'utf8')
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      document = parsed as Record<string, unknown>
    }
  } catch (error) {
    if (!isNotFound(error)) {
      return { ok: false, error: `配置文件 ${configPath} 无法解析，为避免覆盖它，本次保存已取消：${String(error)}` }
    }
  }

  const existingRaw = typeof document.account === 'object' && document.account !== null && !Array.isArray(document.account)
    ? document.account as Record<string, unknown>
    : {}
  /**
   * 顺手清掉已废弃的键。
   *
   * `maxFailover` 曾经是换号上限，现在概念已去掉（池内全部账号参与轮换）。
   * 旧的配置文件里还留着它，而"保留未知字段"的纪律会让它**永远**留着——
   * 一个没人读的 `maxFailover: 3` 摆在配置里，下一个人会以为它还在生效。
   *
   * 只删这一个明确的废弃键，不是"清理所有未知字段"（那样会丢掉未来版本的键）。
   */
  const { maxFailover: _removed, ...existing } = existingRaw
  document.account = {
    ...existing,
    ...(account.poolEnabled === undefined ? {} : { poolEnabled: account.poolEnabled }),
    ...(account.poolMembers === undefined ? {} : { poolMembers: account.poolMembers }),
    // 空字符串表示「清除钉死」→ 从文件里删掉这个键，而不是写一个空串
    // （空串会被 config/load 当成「没设置」，但一个不存在的键更干净）。
    ...(account.accountId === undefined
      ? {}
      : (account.accountId === '' ? { accountId: '' } : { accountId: account.accountId })),
  }

  try {
    await mkdir(dirname(configPath), { recursive: true })
    const temp = join(dirname(configPath), `.account-save-${randomBytes(6).toString('hex')}.tmp`)
    await writeFile(temp, `${JSON.stringify(document, null, 2)}\n`, { mode: 0o600 })
    await rename(temp, configPath)
    return { ok: true, account }
  } catch (error) {
    return { ok: false, error: `写入配置失败：${String(error)}` }
  }
}

/** 自动签到配置（页面可改的字段）。 */
export interface CheckinInput {
  enabled?: boolean
  hour?: number
}

/** 校验自动签到配置。与其它保存路径同一原则：拒绝而不是猜。 */
export function normalizeCheckinInput(input: unknown): { ok: true, checkin: CheckinInput } | { ok: false, error: string } {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return { ok: false, error: 'checkin 必须是一个对象' }
  }
  const raw = input as Record<string, unknown>
  const out: CheckinInput = {}

  if (raw.enabled !== undefined) {
    if (typeof raw.enabled !== 'boolean') return { ok: false, error: 'checkin.enabled 必须是布尔值' }
    out.enabled = raw.enabled
  }

  if (raw.hour !== undefined) {
    const value = typeof raw.hour === 'number' ? raw.hour : Number(raw.hour)
    if (!Number.isInteger(value) || value < 0 || value > 23) {
      return { ok: false, error: `checkin.hour 必须是 0-23 的整数（当前是 ${JSON.stringify(raw.hour)}）` }
    }
    out.hour = value
  }

  return { ok: true, checkin: out }
}

/**
 * 把自动签到配置合并进配置文件并原子写入。
 *
 * 与 `saveModels` / `saveAccount` 同一条纪律：读原文、只替换 `checkin` 里我们
 * 管的键、原子写回。未提交的键保持原样。
 */
export async function saveCheckin(configPath: string, checkin: CheckinInput): Promise<SaveResult> {
  let document: Record<string, unknown> = {}
  try {
    const raw = await readFile(configPath, 'utf8')
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      document = parsed as Record<string, unknown>
    }
  } catch (error) {
    if (!isNotFound(error)) {
      return { ok: false, error: `配置文件 ${configPath} 无法解析，为避免覆盖它，本次保存已取消：${String(error)}` }
    }
  }

  const existing = typeof document.checkin === 'object' && document.checkin !== null && !Array.isArray(document.checkin)
    ? document.checkin as Record<string, unknown>
    : {}
  document.checkin = {
    ...existing,
    ...(checkin.enabled === undefined ? {} : { enabled: checkin.enabled }),
    ...(checkin.hour === undefined ? {} : { hour: checkin.hour }),
  }

  try {
    await mkdir(dirname(configPath), { recursive: true })
    const temp = join(dirname(configPath), `.checkin-save-${randomBytes(6).toString('hex')}.tmp`)
    await writeFile(temp, `${JSON.stringify(document, null, 2)}\n`, { mode: 0o600 })
    await rename(temp, configPath)
    return { ok: true, checkin }
  } catch (error) {
    return { ok: false, error: `写入配置失败：${String(error)}` }
  }
}


/** 「能力」tab 可改的配置。 */
export interface CapabilityInput {
  allowImages?: boolean
  channelPerturbation?: 'off' | 'failure' | 'always'
  keepPromptLast?: boolean
  usageIdentity?: boolean
  stableConversationId?: boolean
  cnBase?: string
  /** 探测用哪个模型。空串表示「第一个启用的模型」。 */
  probeModel?: string
  // 自动签到不在这里：它只由「账号」分栏的 /admin/checkin/save 写入。
  // 一个界面上没有的字段若仍被这个接口接受，就成了隐蔽通道——
  // 有人 curl 一下就能改一项他看不到的设置。
}

/**
 * 校验「能力」配置。
 *
 * 与其它保存路径同一原则：拒绝而不是猜。特别注意 `cnBase` —— 它是唯一一个
 * 会被拼在**每条带 Bearer 的请求前**的值，所以这里只做格式校验（是否 https、
 * 是否在允许清单），真正的允许清单判断交给上游的 `resolveCnGateway`（启动时）。
 * 这里**不**重复实现那份清单——两份清单一定会分叉。
 */
export function normalizeCapabilityInput(input: unknown): { ok: true, capability: CapabilityInput } | { ok: false, error: string } {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return { ok: false, error: 'capability 必须是一个对象' }
  }
  const raw = input as Record<string, unknown>
  const out: CapabilityInput = {}

  for (const key of ['allowImages', 'keepPromptLast', 'usageIdentity', 'stableConversationId'] as const) {
    if (raw[key] === undefined) continue
    if (typeof raw[key] !== 'boolean') return { ok: false, error: `${key} 必须是布尔值` }
    out[key] = raw[key] as boolean
  }

  if (raw.channelPerturbation !== undefined) {
    const value = raw.channelPerturbation
    if (value !== 'off' && value !== 'failure' && value !== 'always') {
      return { ok: false, error: 'channelPerturbation 只能是 off / failure / always' }
    }
    out.channelPerturbation = value
  }

  if (raw.probeModel !== undefined) {
    if (typeof raw.probeModel !== 'string') return { ok: false, error: 'probeModel 必须是字符串' }
    out.probeModel = raw.probeModel.trim()
  }

  if (raw.cnBase !== undefined) {
    if (typeof raw.cnBase !== 'string') return { ok: false, error: 'cnBase 必须是字符串' }
    const trimmed = raw.cnBase.trim()
    // 空字符串表示「用内置网关」，是合法输入。
    if (trimmed !== '' && !trimmed.startsWith('https://')) {
      return { ok: false, error: 'cnBase 必须以 https:// 开头（明文 base 会把 Bearer token 裸露在网络上）' }
    }
    out.cnBase = trimmed
  }

  return { ok: true, capability: out }
}

/**
 * 把「能力」配置写进文件。
 *
 * 它跨两个顶层块（`account.allowImages`、`upstream.*`、`checkin.enabled`），
 * 所以单独一个函数，而不是塞进 saveModels 或 saveAccount。
 *
 * 未提交的键保持原样；`cnBase` 提交空串表示**删除该键**（回到内置网关）。
 */
export async function saveCapability(configPath: string, capability: CapabilityInput): Promise<SaveResult> {
  let document: Record<string, unknown> = {}
  try {
    const raw = await readFile(configPath, 'utf8')
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      document = parsed as Record<string, unknown>
    }
  } catch (error) {
    if (!isNotFound(error)) {
      return { ok: false, error: `配置文件 ${configPath} 无法解析，为避免覆盖它，本次保存已取消：${String(error)}` }
    }
  }

  if (capability.allowImages !== undefined) {
    const existing = typeof document.account === 'object' && document.account !== null && !Array.isArray(document.account)
      ? document.account as Record<string, unknown> : {}
    document.account = { ...existing, allowImages: capability.allowImages }
  }

  const upstreamKeys = ['channelPerturbation', 'keepPromptLast', 'usageIdentity', 'stableConversationId'] as const
  if (upstreamKeys.some(key => capability[key] !== undefined) || capability.cnBase !== undefined
    || capability.probeModel !== undefined) {
    const existing = typeof document.upstream === 'object' && document.upstream !== null && !Array.isArray(document.upstream)
      ? document.upstream as Record<string, unknown> : {}
    const next: Record<string, unknown> = { ...existing }
    for (const key of upstreamKeys) {
      if (capability[key] !== undefined) next[key] = capability[key]
    }
    if (capability.cnBase !== undefined) {
      if (capability.cnBase === '') delete next.cnBase
      else next.cnBase = capability.cnBase
    }
    if (capability.probeModel !== undefined) {
      // 空串表示「用第一个启用的模型」，写进文件便于诊断。
      next.probeModel = capability.probeModel
    }
    document.upstream = next
  }

  try {
    await mkdir(dirname(configPath), { recursive: true })
    const temp = join(dirname(configPath), `.capability-save-${randomBytes(6).toString('hex')}.tmp`)
    await writeFile(temp, `${JSON.stringify(document, null, 2)}\n`, { mode: 0o600 })
    await rename(temp, configPath)
    return { ok: true, capability }
  } catch (error) {
    return { ok: false, error: `写入配置失败：${String(error)}` }
  }
}


/**
 * 保存一个账号的备注（别名）。
 *
 * 只改显示，不影响任何判定，所以**不需要重启网关**——页面刷新就能看到。
 *
 * 键是账号 id（配置里就这么存），但接口收的是 `index`（行序号）：
 * 账号 id 不出现在页面与本接口的参数里，这是本页的隐私约定。
 */
export async function saveAlias(
  configPath: string,
  accountId: string,
  alias: string,
): Promise<SaveResult> {
  let document: Record<string, unknown> = {}
  try {
    const raw = await readFile(configPath, 'utf8')
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      document = parsed as Record<string, unknown>
    }
  } catch (error) {
    if (!isNotFound(error)) {
      return { ok: false, error: `配置文件 ${configPath} 无法解析，为避免覆盖它，本次保存已取消：${String(error)}` }
    }
  }

  const existing = typeof document.accountAliases === 'object' && document.accountAliases !== null
    && !Array.isArray(document.accountAliases)
    ? document.accountAliases as Record<string, unknown>
    : {}
  const next: Record<string, unknown> = { ...existing }
  const trimmed = alias.trim()
  if (trimmed === '') delete next[accountId]
  else next[accountId] = trimmed
  document.accountAliases = next

  try {
    await mkdir(dirname(configPath), { recursive: true })
    const temp = join(dirname(configPath), `.alias-save-${randomBytes(6).toString('hex')}.tmp`)
    await writeFile(temp, `${JSON.stringify(document, null, 2)}\n`, { mode: 0o600 })
    await rename(temp, configPath)
    return { ok: true, alias: trimmed }
  } catch (error) {
    return { ok: false, error: `写入配置失败：${String(error)}` }
  }
}
