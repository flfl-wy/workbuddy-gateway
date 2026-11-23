/**
 * 账号池：可用性判定与排序。
 *
 * ## 为什么这里是"移植"而不是"调用"
 *
 * 上游 `src/account-pool.ts` 的 `exclusionOf` / `retryDue` / `rankPool` 是纯函数，
 * 但它们**没有出现在上游的共享 chunk 里**——tsdown 把它们内联进了 `lib/index.js`
 * （因为 index.ts 直接引用了它们），而 `index.js` 顶层依赖宿主包，独立进程加载
 * 不了。实测：
 *
 * ```
 * 共享 chunk 含 rankPool: false
 * index.js   含 rankPool: true   ← 但 index.js 无法独立 import
 * ```
 *
 * 所以这里按上游实现**逐行移植**，函数体与上游 `lib/index.js` 里的版本保持一致，
 * 包括排序键的顺序（那个顺序每一条都有 issue 编号支撑，见上游 `rankPool` 的长注释）。
 *
 * 与上游的差异只有一处、且是刻意的：**不复制上游那段解释性长注释**，
 * 改为在这里指向上游的 issue 编号——复制注释会让两份开始分叉。
 *
 * 移植一致性由 `test/pool.spec.ts` 钉住：那些用例的数字取自上游注释里记录的
 * 真实病例（196.4 分当天作废的那个账号）。
 *
 * @module workbuddy-agent-gateway/upstream/pool
 */

/** 上游的失败判定结果。与 `WorkBuddyPoolExclusion` 同值。 */
export type Exclusion =
  | 'credential-rejected'
  | 'account-restricted'
  | 'not-found'
  | 'unavailable'
  | 'failed'
  | 'rate-limited'
  | 'model-busy'
  | 'out-of-credit'
  | 'unusable'

/** 一条测量（来自上游的 `.workbuddy-pool.<region>.json`）。 */
export interface Probe {
  outcome: string
  atMs: number
  retryAtMs?: number
  source?: string
  message?: string
  accountName?: string
  modelId?: string
}

/** 积分状态（上游的 `WorkBuddyPoolCredits`）。 */
export interface PoolCredits {
  total?: number
  expiringSoon?: number
  nearestExpiryMs?: number
}

/** 一个池成员。 */
export interface PoolMember {
  account: { id: string, name?: string, domain?: string }
  probe?: Probe
  credits?: PoolCredits
  tokenExpiresAtMs?: number
}

/** 排序结果。 */
export interface Ranked {
  account: PoolMember['account']
  score: number
  excludedBy?: Exclusion
}

/**
 * 账号不可用的兜底冷却：30 分钟。
 *
 * 与上游 `POOL_UNKNOWN_COOLDOWN_MS` 同值。它是"没有明确恢复时间"时的保守值，
 * 不是测量结果。
 */
export const POOL_UNKNOWN_COOLDOWN_MS = 30 * 60_000

/** 模型级限流的独立短钟：2 分钟（上游 `MODEL_BUSY_COOLDOWN_MS`，issue #56）。 */
export const MODEL_BUSY_COOLDOWN_MS = 2 * 60_000

/**
 * 冷却是否已过。
 *
 * `fallbackMs` 让某一种结果可以带一个**更短**的时钟：模型忙（14003）是上游
 * 自己说"约一分钟"，用 30 分钟的账号兜底去处理它正是 issue #56。
 */
export function retryDue(probe: Probe, nowMs: number, fallbackMs = POOL_UNKNOWN_COOLDOWN_MS): boolean {
  return nowMs >= (probe.retryAtMs ?? probe.atMs + fallbackMs)
}

/**
 * 一条测量让账号出池了吗。
 *
 * 返回 `undefined` = 仍是候选。这张表是上游最有价值的判断，逐条理由如下
 * （每条都对应上游的一个 issue）：
 *
 * - `policy-rejected` / `channel-rejected` 返回 `undefined`：拒的是**这次请求**，
 *   不是账号。同一账号换一条消息就能答（#127 / #98）。
 * - `model-busy` 有独立的 2 分钟钟：它是模型的事实，用 30 分钟会变成全池停摆（#56）。
 * - `out-of-credit` 时间不能解除，只能等一次正余额读数。
 * - `credential-rejected` / `account-restricted` / `not-found` 无冷却：等待修不好。
 */
export function exclusionOf(probe: Probe | undefined, nowMs: number): Exclusion | undefined {
  if (probe === undefined) return undefined
  switch (probe.outcome) {
    case 'ok': return undefined
    case 'credential-rejected': return 'credential-rejected'
    case 'account-restricted': return 'account-restricted'
    case 'not-found': return 'not-found'
    case 'unavailable': return retryDue(probe, nowMs) ? undefined : 'unavailable'
    case 'failed': return retryDue(probe, nowMs) ? undefined : 'failed'
    case 'rate-limited': return retryDue(probe, nowMs) ? undefined : 'rate-limited'
    case 'model-busy': return retryDue(probe, nowMs, MODEL_BUSY_COOLDOWN_MS) ? undefined : 'model-busy'
    case 'out-of-credit': return 'out-of-credit'
    case 'policy-rejected': return undefined
    case 'channel-rejected': return undefined
    // 读不懂的状态按"不可用"处理：比让它带着未知状态去计费安全。
    default: return 'unusable'
  }
}

/**
 * 一个出池的账号何时恢复（用于"谁先恢复谁排前面"）。
 *
 * 时间型结果给出具体时刻；无冷却的永久类返回 `Infinity`（永远排在后面）。
 */
export function recoversAtOf(probe: Probe | undefined, excludedBy: Exclusion | undefined): number {
  if (probe === undefined || excludedBy === undefined) return Number.POSITIVE_INFINITY
  switch (excludedBy) {
    case 'rate-limited':
    case 'unavailable':
    case 'failed': return probe.retryAtMs ?? probe.atMs + POOL_UNKNOWN_COOLDOWN_MS
    case 'model-busy': return probe.retryAtMs ?? probe.atMs + MODEL_BUSY_COOLDOWN_MS
    // 积分耗尽没有"到期时刻"：要等一次正余额读数，所以不参与"谁先恢复"。
    case 'out-of-credit':
    case 'credential-rejected':
    case 'account-restricted':
    case 'not-found':
    case 'unusable':
    default: return Number.POSITIVE_INFINITY
  }
}

/** 积分分数：只用总额，缺失按 0（不崩）。 */
function scoreOf(member: PoolMember): number {
  const total = member.credits?.total
  return typeof total === 'number' && Number.isFinite(total) ? total : 0
}

/**
 * 排序：决定"这一次请求用谁"。
 *
 * 键的顺序**不能改**，每一条都有代价记录在上游（issue #70 是第 3 条被第 2 条
 * 遮蔽的真实病例）：
 *
 * 1. 可用优先；
 * 2. 都不可用时，先恢复的在前；
 * 3. **快过期的积分先花**（临期 1 分的账号排到余额 5 万的账号前面，这是刻意的：
 *    不花那 1 分它确定会损失，而 5 万下一轮还在）；
 * 4. 临期的先到期优先；
 * 5. 临期积分多的优先；
 * 6. 积分总量高的优先；
 * 7. 凭据更晚过期的优先；
 * 8. 账号 id 收尾，保证**全序**、可复现（不因账号表顺序抖动）。
 *
 * ## 曾经的第 4 条：用户手写顺序
 *
 * 那个机制（`orderAccountIds` 参数）已经删除。它从来没有被任何调用方传入——
 * 页面上没有这个 UI、配置里也没有这个字段，等于一段死代码。留着一个
 * **看起来能用实际不生效**的排序键，比没有更糟：读代码的人会以为可以靠它
 * 控制顺序，而实际上怎么填都不影响结果。
 */
export function rankPool(
  members: PoolMember[],
  nowMs: number,
): Ranked[] {
  const rows = members.map((member) => {
    const excludedBy = exclusionOf(member.probe, nowMs)
    return {
      account: member.account,
      score: scoreOf(member),
      ...(excludedBy === undefined ? {} : { excludedBy }),
      _usable: excludedBy === undefined,
      _atRisk: (member.credits?.expiringSoon ?? 0) > 0,
      _expiringAmount: member.credits?.expiringSoon ?? 0,
      _expiring: member.credits?.nearestExpiryMs ?? Number.POSITIVE_INFINITY,
      _tokenExpiresAtMs: member.tokenExpiresAtMs ?? 0,
      _recoversAt: excludedBy === undefined
        ? Number.POSITIVE_INFINITY
        : recoversAtOf(member.probe, excludedBy),
    }
  })

  rows.sort((left, right) => {
    if (left._usable !== right._usable) return left._usable ? -1 : 1
    if (!left._usable && !right._usable && left._recoversAt !== right._recoversAt) {
      return left._recoversAt - right._recoversAt
    }
    if (left._atRisk !== right._atRisk) return left._atRisk ? -1 : 1
    if (left._atRisk && right._atRisk && left._expiring !== right._expiring) {
      return left._expiring - right._expiring
    }
    if (left._expiringAmount !== right._expiringAmount) {
      return right._expiringAmount - left._expiringAmount
    }
    if (left.score !== right.score) return right.score - left.score
    if (left._tokenExpiresAtMs !== right._tokenExpiresAtMs) {
      return right._tokenExpiresAtMs - left._tokenExpiresAtMs
    }
    return left.account.id < right.account.id ? -1 : left.account.id > right.account.id ? 1 : 0
  })

  return rows.map(({ account, score, excludedBy }) => ({
    account,
    score,
    ...(excludedBy === undefined ? {} : { excludedBy }),
  }))
}

/**
 * 挑出这一次请求该用的账号。
 *
 * `tried` 是本次请求已经试过的账号 id（换号时逐个累积）。它同时是唯一的刹车：
 * 上游的注释记载过一个没有它就会"同一个账号收到同一份请求、无限循环"的缺陷。
 */
export function pickAccount(
  members: PoolMember[],
  nowMs: number,
  options?: { tried?: readonly string[] },
): Ranked | undefined {
  const tried = new Set(options?.tried ?? [])
  for (const row of rankPool(members, nowMs)) {
    if (row.excludedBy !== undefined) continue
    if (tried.has(row.account.id)) continue
    return row
  }
  return undefined
}
