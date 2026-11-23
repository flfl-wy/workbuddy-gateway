/**
 * 账号凭据的导出 / 导入（跨服务器迁移）。
 *
 * # 这个文件处理的是**凭据明文**
 *
 * 导出文件里含 `access_token` / `refresh_token`——拿到它就能花这个账号的积分。
 * 所以本模块的每条设计都围绕「让误用变难」：
 *
 * - 导出**只能 POST**，且要显式声明包含哪些账号（不是「悄悄全导」）；
 * - 页面**不会**把它渲染进 HTML，而是发一个 POST 拿文件内容再触发下载；
 * - 导入**默认不覆盖**同名账号（覆盖是同 uid 的语义，见下），且逐条报告结果。
 *
 * # 与上游 `dsh-connect-workbuddy` 的格式保持一致
 *
 * 顶层 snake_case 的 JSON 数组，这是与同上游的兄弟工具**互通**的约定
 * （上游 `src/transfer.ts` 的注释写明「文件是一个 JSON 数组，每项为一条凭据
 * 记录」）。字段：
 *
 * ```
 * access_token, refresh_token, uid, nickname, domain,
 * expiresAt (epoch MS), refreshExpiresAt, auth_raw
 * ```
 *
 * ## 三个最容易错的点（都来自实测，不是推测）
 *
 * 1. **`expiresAt` 的单位是毫秒，而 vault 文档里是秒。**
 *    实测：vault 的 `auth.expiresAt = 1796969686`（10 位，秒），
 *    桌面 App 的 `auth.expiresAt = 1796979897785`（13 位，毫秒）。
 *    换算只在导出/导入边界发生。判据用数量级（> 1e11 视为毫秒），
 *    因为两种来源都在同一个 vault 目录里混着。
 *
 * 2. **`auth_raw` 要原样带上本机的原始文档。**
 *    它是「高保真副本」：用来还原 `uin`（账号 id 的种子）。没有它，
 *    导入后会按 `uid` 派生出**另一个** id，于是同一个账号在目标机器上
 *    变成两条记录。
 *
 * 3. **`uin` 不在契约字段里**，它只存在于 `auth_raw.account.uin`。
 *    所以导入时必须从 `auth_raw` 里挖出来——见 `uinOfRaw`。
 *
 * @module workbuddy-agent-gateway/admin/account-transfer
 */

import { readFile } from 'node:fs/promises'
import type { Region } from '../config/types.ts'
import type { UpstreamRuntime } from '../upstream/runtime.ts'

/** 一条传输记录。字段名是**契约**（snake_case），不能改。 */
export interface TransferRecord {
  access_token: string
  refresh_token?: string
  uid?: string
  nickname?: string
  email?: string
  domain?: string
  /** access token 的过期时刻，**epoch 毫秒**。 */
  expiresAt?: number
  refreshExpiresAt?: number
  /** 本机的原始认证文档，逐字带上。 */
  auth_raw?: unknown
  /**
   * 用户给这个账号记的备注（「这是谁的号」）。
   *
   * ## 为什么用 `alias` 这个字段名
   *
   * 它是**契约之外**的附加字段：与上游/兄弟工具互通的契约是前面那些
   * snake_case 字段，`alias` 不在其中。选这个名字是因为它不会与任何既有字段
   * 冲突——别的工具读这个文件时会忽略不认识的键，而本网关读回来时能用它
   * 还原备注。
   *
   * 备注**不参与任何判定**：它不是账号 id 的种子，也不影响去重
   * （去重仍按 `uin ?? uid ?? nickname`）。导到另一台机器上之后，那个账号
   * 会显示同一条备注。
   */
  alias?: string
}

/** 导出结果。 */
export interface TransferExport {
  region: Region
  exportedAtMs: number
  /** 导出文件的内容（JSON 文本，就是用户下载到的东西）。 */
  text: string
  /** 导出条数。 */
  count: number
}

/** 导入预览里的一条（**不含** token，可以安全显示在页面上）。 */
export interface TransferPreviewEntry {
  index: number
  uid?: string
  nickname?: string
  domain?: string
  /** 是否带可用 token。 */
  hasToken: boolean
  /** 会被跳过的原因（例如没 token）。 */
  skipReason?: string
}

/** 解析 + 预览。 */
export interface TransferPreview {
  total: number
  entries: TransferPreviewEntry[]
}

/** 导入一条的结果。 */
export interface TransferImportEntry {
  index: number
  nickname?: string
  status: 'imported' | 'refreshed' | 'skipped'
  reason?: string
}

/** 导入结果。 */
export interface TransferImportResult {
  imported: number
  refreshed: number
  skipped: number
  entries: TransferImportEntry[]
  /**
   * 导入过程中带进来的备注：账号 id → 备注。
   *
   * 单独回给调用方，由它写进配置的 `accountAliases`——这个模块不碰配置文件，
   * 它只处理凭据。这样职责清晰：凭据进 vault，备注进配置。
   */
  aliases: Record<string, string>
}

/**
 * 把任意 JSON 文本解析成记录数组。
 *
 * 接受三种包装（与上游一致）：顶层数组、`{accounts:[...]}`、`{data:[...]}`、
 * `{records:[...]}`。错误信息里**说出实际看到的是什么形状**——一份来自别家
 * 工具的文件，用户需要知道他是"格式不对"还是"根本不是这种文件"。
 */
export function parseTransferFile(text: string): TransferRecord[] {
  if (text.trim() === '') throw new Error('导入文件是空的')
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new Error(`导入文件不是合法的 JSON：${error instanceof Error ? error.message : String(error)}`)
  }

  const records = recordsOf(parsed)
  if (records === undefined) {
    throw new Error(
      '导入文件必须是一个账号记录数组；这个文件是 ' + describeShape(parsed) + '。'
      + '也接受 {"accounts":[...]} / {"data":[...]} / {"records":[...]} 三种包装。',
    )
  }
  for (const [index, item] of records.entries()) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      throw new Error(`导入文件第 ${String(index + 1)} 项不是一个账号对象`)
    }
  }
  return records as TransferRecord[]
}

/** 从可能的包装里取出记录数组。 */
function recordsOf(value: unknown): unknown[] | undefined {
  if (Array.isArray(value)) return value
  if (typeof value !== 'object' || value === null) return undefined
  const root = value as Record<string, unknown>
  for (const key of ['accounts', 'data', 'records']) {
    const inner = root[key]
    if (Array.isArray(inner)) return inner
  }
  return undefined
}

/** 描述一个值的形状（用于错误信息，不泄露内容）。 */
function describeShape(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return `一个数组（${String(value.length)} 项）`
  if (typeof value === 'object') {
    const keys = Object.keys(value as Record<string, unknown>)
    return `一个对象（顶层键：${keys.slice(0, 6).join(', ')}${keys.length > 6 ? '…' : ''}）`
  }
  return `一个 ${typeof value}`
}

/**
 * 预览一份导入文件（**不回显 token**）。
 *
 * 页面用它让用户在真正导入前看一眼「会导入哪几个账号」。这是本功能唯一的
 * 防误操作机会：导入是覆盖写，点错了就是拿旧 token 盖掉新的。
 */
export function previewTransferFile(text: string): TransferPreview {
  const records = parseTransferFile(text)
  const entries: TransferPreviewEntry[] = records.map((record, index) => {
    const accessToken = record['access_token']
    const hasToken = typeof accessToken === 'string' && accessToken !== ''
    return {
      index,
      ...(typeof record['uid'] === 'string' && record['uid'] !== '' ? { uid: record['uid'] } : {}),
      ...(typeof record['nickname'] === 'string' ? { nickname: record['nickname'] } : {}),
      ...(typeof record['domain'] === 'string' ? { domain: record['domain'] } : {}),
      hasToken,
      ...(hasToken ? {} : { skipReason: '没有 access_token，导入时会跳过' }),
    }
  })
  return { total: entries.length, entries }
}

/** 把秒或毫秒统一成毫秒。判据用数量级（实测两种来源混在同一个目录里）。 */
export function toMillis(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined
  // 1e11 毫秒 ≈ 1973 年；秒级时间戳要到 5138 年才会超过它。
  return value > 100_000_000_000 ? value : value * 1000
}

/**
 * 从一条记录里取出备注（如果有）。
 *
 * 只在 `alias` 是非空字符串时返回——空串视同没有，避免导入一批空备注。
 */
export function aliasOfRecord(record: TransferRecord): string | undefined {
  const value = record['alias']
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

/** 从 `auth_raw` 里挖出 `uin`（账号 id 的种子，不在契约字段里）。 */
function uinOfRaw(raw: unknown): string | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const root = raw as Record<string, unknown>
  const account = typeof root['account'] === 'object' && root['account'] !== null
    ? root['account'] as Record<string, unknown>
    : root
  const uin = account['uin']
  return typeof uin === 'string' && uin !== '' ? uin : undefined
}

function stringOf(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/**
 * 导出一个或多个账号。
 *
 * ## token 必须从 `credentialFor()` 取，**不能**直接读文件
 *
 * 这是实测踩到的关键点：桌面 App 从 5.6.0 起把 token **加密存储**：
 *
 * ```json
 * { "accessToken": { "$wbEncrypted": 1, "envelope": "<base64…>" } }
 * ```
 *
 * 直接读文件拿到的 `accessToken` 是一个**对象**，不是字符串。而
 * `store.credentialFor(id)` 会把它解开，返回明文 JWT（实测长度 1563、三段式）。
 *
 * 所以导出分两步：
 * 1. `credentialFor(id)` 拿**明文 token**（唯一可靠的来源）；
 * 2. 按 `filePath` 读原始文档，**只作为 `auth_raw` 的高保真副本**
 *    （`uin` 在里面，导入端据此收敛到同一个账号 id）。
 *
 * 如果只读文件，加密账号会导出成空 token；如果只用 `credentialFor`，
 * 就没有 `uin`，导入后会变成一条新记录。两步都要。
 */
export async function exportAccounts(options: {
  runtime: UpstreamRuntime
  /** 要导出的账号 id；空数组表示全部。 */
  accountIds?: readonly string[]
  nowMs?: number
  /**
   * 账号 id → 备注。备注跟着文件走，导入端据此还原显示。
   * 不传则导出文件里没有 `alias` 字段（行为与之前完全一致）。
   */
  aliases?: Readonly<Record<string, string>>
}): Promise<TransferExport> {
  const nowMs = options.nowMs ?? Date.now()
  const accounts = await options.runtime.accounts()
  const wanted = options.accountIds === undefined || options.accountIds.length === 0
    ? accounts
    : accounts.filter(entry => options.accountIds!.includes(entry.id))

  const records: TransferRecord[] = []
  const failures: string[] = []

  /** 取一条非空备注；空串视同没有。 */
  const aliasOf = (id: string): string | undefined => {
    const value = options.aliases?.[id]
    return typeof value === 'string' && value !== '' ? value : undefined
  }

  for (const entry of wanted) {
    /**
     * 第 1 步：拿明文 token。
     *
     * 必须走 `credentialFor`：桌面 App 的 token 是加密的
     * （`{$wbEncrypted:1, envelope}`），直接读文件拿到的是对象不是字符串。
     */
    let credential: { accessToken?: unknown, refreshToken?: unknown, expiresAtMs?: unknown, refreshExpiresAtMs?: unknown, domain?: unknown, uid?: unknown, nickname?: unknown }
    try {
      credential = await options.runtime.store.credentialFor(entry.id) as never
    } catch (error) {
      failures.push(`${entry.name}：取不到凭据（${String(error).slice(0, 120)}）`)
      continue
    }
    if (credential === undefined || credential === null) {
      failures.push(`${entry.name}：本机凭据库里没有这个账号`)
      continue
    }

    const accessToken = typeof credential.accessToken === 'string' ? credential.accessToken : ''
    if (accessToken === '') {
      failures.push(`${entry.name}：取到的凭据里没有 accessToken`)
      continue
    }

    /**
     * 第 2 步：原始文档只作 `auth_raw`。
     *
     * 读不到不算失败——token 已经拿到了，导出仍可用；只是失去了 `uin` 的
     * 高保真还原（导入端会退回用 uid 派生 id）。
     */
    let document: unknown
    if (entry.filePath !== undefined && entry.filePath !== '') {
      try {
        document = JSON.parse(await readFile(entry.filePath, 'utf8'))
      } catch {
        // 忽略：auth_raw 是可选的高保真副本。
      }
    }
    const auth = typeof document === 'object' && document !== null
      ? ((document as Record<string, unknown>)['auth'] ?? {}) as Record<string, unknown>
      : {}
    const account = typeof document === 'object' && document !== null
      ? ((document as Record<string, unknown>)['account'] ?? {}) as Record<string, unknown>
      : {}

    // 过期时刻优先用 credential 的（已归一化成毫秒），退回文档里的。
    const expiresAt = toMillis(credential.expiresAtMs) ?? toMillis(auth['expiresAt'])
    const refreshExpiresAt = toMillis(credential.refreshExpiresAtMs) ?? toMillis(auth['refreshExpiresAt'])
    const uid = stringOf(credential.uid) || stringOf(account['uid']) || stringOf(auth['uid'])
    const nickname = typeof credential.nickname === 'string'
      ? credential.nickname
      : (typeof account['nickname'] === 'string' ? account['nickname'] : undefined)
    const domain = stringOf(credential.domain) || stringOf(auth['domain']) || stringOf(account['domain'])
    const refreshToken = typeof credential.refreshToken === 'string' ? credential.refreshToken : ''

    records.push({
      access_token: accessToken,
      ...refreshToken === '' ? {} : { refresh_token: refreshToken },
      ...uid === '' ? {} : { uid },
      ...nickname === undefined ? {} : { nickname },
      ...domain === '' ? {} : { domain },
      ...expiresAt === undefined ? {} : { expiresAt },
      ...refreshExpiresAt === undefined ? {} : { refreshExpiresAt },
      // 原样带上，导入端据此还原 uin（否则同一账号会以另一个 id 新建一条）。
      ...(document === undefined ? {} : { auth_raw: document }),
      // 备注跟着走：迁移到另一台机器后，那个账号仍显示同一条备注。
      ...(aliasOf(entry.id) === undefined ? {} : { alias: aliasOf(entry.id) }),
    })
  }

  if (records.length === 0) {
    throw new Error(
      '没有可导出的账号'
      + (failures.length > 0 ? `：\n${failures.slice(0, 5).join('\n')}` : ''),
    )
  }

  return {
    region: options.runtime.region,
    exportedAtMs: nowMs,
    text: JSON.stringify(records, null, 2),
    count: records.length,
  }
}

/**
 * 把一条记录转成可以写进 vault 的 credential。
 *
 * `expiresAt` 在这里从**毫秒**回到 vault 用的**毫秒**
 * （上游 `WorkBuddyCredential.expiresAtMs` 也是毫秒，所以不需要再换算；
 * 唯一需要注意的是别把秒当毫秒用）。
 */
export function credentialOfRecord(record: TransferRecord): {
  accessToken: string
  refreshToken: string
  expiresAtMs: number
  refreshExpiresAtMs?: number
  domain: string
  uid: string
  nickname?: string
  uin?: string
} | undefined {
  const accessToken = record['access_token']
  if (typeof accessToken !== 'string' || accessToken === '') return undefined
  const expiresAtMs = toMillis(record['expiresAt'])
  const refreshExpiresAtMs = toMillis(record['refreshExpiresAt'])
  const uin = uinOfRaw(record['auth_raw'])
  const nickname = record['nickname']
  return {
    accessToken,
    refreshToken: typeof record['refresh_token'] === 'string' ? record['refresh_token'] : '',
    expiresAtMs: expiresAtMs ?? 0,
    ...(refreshExpiresAtMs === undefined ? {} : { refreshExpiresAtMs }),
    domain: typeof record['domain'] === 'string' ? record['domain'] : '',
    uid: stringOf(record['uid']),
    ...(typeof nickname === 'string' ? { nickname } : {}),
    ...(uin === undefined ? {} : { uin }),
  }
}

/**
 * 导入记录到本机凭据库。
 *
 * ## 去重语义（与上游一致）
 *
 * 按**账号 id**（`uin ?? uid ?? nickname`）判断：同一个 id 的记录会**覆盖**
 * 已存的那条（重新登录之后导入必须能刷新 token）；没 token 的记录跳过。
 *
 * 覆盖是刻意的：导入一份旧文件可能把新 token 盖掉。所以页面必须先预览、
 * 再确认——这也是 `previewTransferFile` 存在的原因。
 */
export async function importAccounts(options: {
  runtime: UpstreamRuntime
  text: string
  /** 只导入这些下标（页面勾选的）；空表示全部。 */
  indexes?: readonly number[]
}): Promise<TransferImportResult> {
  const records = parseTransferFile(options.text)
  const wanted = options.indexes === undefined || options.indexes.length === 0
    ? records.map((_, index) => index)
    : [...options.indexes]

  const entries: TransferImportEntry[] = []
  /** 本次导入带进来的备注，由调用方写进配置。 */
  const aliases: Record<string, string> = {}
  let imported = 0
  let refreshed = 0
  let skipped = 0

  // 现存账号 id，用于区分「新增」与「覆盖」。
  const existing = new Set((await options.runtime.accounts()).map(entry => entry.id))

  for (const index of wanted) {
    const record = records[index]
    if (record === undefined) {
      entries.push({ index, status: 'skipped', reason: `第 ${String(index + 1)} 项不存在` })
      skipped++
      continue
    }
    const nickname = typeof record['nickname'] === 'string' ? record['nickname'] : undefined
    const credential = credentialOfRecord(record)
    if (credential === undefined) {
      entries.push({
        index,
        ...(nickname === undefined ? {} : { nickname }),
        status: 'skipped',
        reason: '没有 access_token',
      })
      skipped++
      continue
    }

    try {
      const id = await options.runtime.store.addOAuthAccount({
        ...credential,
        // addOAuthAccount 只要求写库需要的字段；其余由它自己补。
      } as never)
      const wasKnown = existing.has(id)
      if (wasKnown) refreshed++
      else { imported++; existing.add(id) }
      // 备注跟着账号走：记录里带了就一并返回，由调用方落进配置。
      const alias = aliasOfRecord(record)
      if (alias !== undefined) aliases[id] = alias
      entries.push({
        index,
        ...(nickname === undefined ? {} : { nickname }),
        status: wasKnown ? 'refreshed' : 'imported',
      })
    } catch (error) {
      entries.push({
        index,
        ...(nickname === undefined ? {} : { nickname }),
        status: 'skipped',
        reason: String(error).slice(0, 200),
      })
      skipped++
    }
  }

  return { imported, refreshed, skipped, entries, aliases }
}
