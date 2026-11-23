/**
 * 两个协议面共用的**换号**与**图片检测**。
 *
 * ## 为什么抽出来
 *
 * 第一版把 `chatWithFailover` 与图片检测在 `openai/routes.ts` 和
 * `anthropic/routes.ts` 里各写了一遍。那段代码里有三条容易写错的判断
 * （哪些失败值得换号、换号上限、取不到凭据时怎么办），复制一份等于让两套
 * 协议有机会对同一件事给出不同答案——而用户看到的是「OpenAI 接口会自动换号，
 * Anthropic 接口不会」这种无法解释的差异。
 *
 * 现在这是唯一一份实现，两条路由都调它。协议差异只留在「错误体形状」与
 * 「请求/响应转换」里，那才是真正不同的地方。
 *
 * @module workbuddy-agent-gateway/server/failover
 */

import type { AccountConfig, GatewayConfig } from '../config/types.ts'
import type { ChatOutcome, Credential, UpstreamRuntime } from '../upstream/runtime.ts'
import type { ProbeOutcome, ProbeResult } from './probe-model.ts'
import type { Logger } from './logger.ts'

/**
 * 这次失败值得换号吗。
 *
 * 与上游 `isFailoverWorthy` 的语义一致，只保留 kind 层面的判断（上游还额外
 * 检查 aborted 状态，那由调用方的 signal 负责）：
 *
 * - **不换**：`client` —— 同一份请求体换谁都 400，重试只是让用户多等几轮
 *   才看到同一个错误。
 * - **不换**：`model_busy` / `model_queue` —— 模型级事实，下一个账号拿到的
 *   是同一个队位/同一次繁忙，换号只是每个账号白烧一次真实请求。
 * - **不换**：`channel_reject` —— 网关扫的是提示内容，每个账号发同一份。
 * - **换**：其余（限流、额度、凭据失效、账号被限制、服务端/传输）——这些是
 *   **账号**的状态。
 */
/**
 * 这次失败该不该记到账号头上。
 *
 * 只有**账号级**的失败才记：
 * - `soft_rate` / `hard_credit` / `account_restricted` / `session_dead` → 是账号的状态
 * - `model_busy` / `model_queue` → 是**模型**的负载，换个账号一样忙，记了会误伤
 * - `policy_reject` / `channel_reject` / `client` → 是**请求**的问题，与账号无关
 * - `server` / `unavailable` → 上游整体故障，不该怪某个账号
 */
/**
 * 把一个失败的 chat 结果转成要记进探测仓库的记录。
 *
 * 与「手动探测」写的是**同一份仓库**，所以池排序会立刻看到它——
 * 不需要用户再点一次「测试」。
 */
export function failureToProbeRecord(outcome: ChatOutcome, nowMs = Date.now()): ProbeResult {
  const kindToOutcome: Record<string, ProbeOutcome> = {
    soft_rate: 'rate-limited',
    hard_credit: 'out-of-credit',
    account_restricted: 'account-restricted',
    session_dead: 'credential-rejected',
    model_busy: 'model-busy',
    policy_reject: 'policy-rejected',
    channel_reject: 'channel-rejected',
  }
  const mapped = kindToOutcome[outcome.ok ? '' : outcome.kind] ?? 'failed'
  return {
    outcome: mapped,
    atMs: nowMs,
    ...(outcome.ok || outcome.retryAtMs === undefined ? {} : { retryAtMs: outcome.retryAtMs }),
    ...(outcome.ok || outcome.retrySource === undefined ? {} : { retrySource: outcome.retrySource }),
    ...(outcome.ok || outcome.message === '' ? {} : { message: outcome.message.slice(0, 300) }),
  }
}

export function shouldRemember(kind: string): boolean {
  return kind === 'soft_rate'
    || kind === 'hard_credit'
    || kind === 'account_restricted'
    || kind === 'session_dead'
}

export function shouldFailover(kind: string): boolean {
  return kind !== 'client'
    && kind !== 'model_busy'
    && kind !== 'model_queue'
    && kind !== 'channel_reject'
}

/** 换号结果：最终结果 + 试过几个账号（用于错误信息与日志）。 */
export interface FailoverResult {
  outcome: ChatOutcome
  attempts: number
}

/**
 * 带换号的 chat。
 *
 * 三条约束：
 *
 * 1. **只有 `poolEnabled` 时换号**。关掉它，用户钉死的账号是唯一答案。
 * 2. **上限是 `maxFailover`**。没有上限时，一个全部被限流的池子会让一条请求
 *    把整个池子烧一遍——每次尝试都是一次真实计费。
 * 3. **取不到凭据立刻停**。那是配置/登录问题，换号救不了，继续试只会把
 *    同一句错误重复 N 次。
 */
export async function chatWithFailover(options: {
  runtime: UpstreamRuntime
  config: GatewayConfig
  body: string
  signal: AbortSignal
  logger: Logger
  label: string
  /**
   * 记录一个账号刚被上游拒绝（含恢复时间）。
   *
   * 换号成功后要把它写进探测仓库，否则**下一条请求还会优先挑它**——
   * 池排序读的是那份数据，而它不知道这个账号刚被限流。
   *
   * 这是用户报的问题：「被限流的账号目前不会被记住，希望在自动换号的过程中
   * 会记住被限流的账号，根据限流时间的限制来决定是否加入自动切换中」。
   */
  recordFailure?: (accountId: string, outcome: ChatOutcome) => void
  /**
   * 某个账号**成功**答完一次请求时回调。
   *
   * 用途：把「限流已到期、实际能用了」这件事立刻写回探测仓库，不用等
   * 用户手点「探测可用性」。这与 `recordFailure` 是一对——一个记坏消息，
   * 一个记好消息。
   *
   * 只在**换号确实发生过**时才会传入（单账号模式下没意义：没有池，
   * 也就没有需要更新的状态）。
   */
  recordSuccess?: (accountId: string) => void
}): Promise<FailoverResult> {
  const { runtime, config, body, signal, logger, label } = options
  const account: AccountConfig = config.account
  /**
   * 池内**全部**账号都会参与轮换，没有次数上限。
   *
   * 终止条件因此只剩三个，每一个都由别的东西保证，不需要一个计数器：
   *
   * 1. **成功** —— 直接返回；
   * 2. **不该换号的失败**（`shouldFailover` 为 false）—— break；
   * 3. **池里没有没试过的账号** —— `credentialFor` 用 `tried` 跳过已试的，
   *    全试过时抛错，被下面的 catch 转成失败结果。
   *
   * 第三个条件是关键：`tried` 每个账号只会加入一次，所以循环严格单调收敛，
   * **不可能死循环**（上游的换号循环用同一套刹车，见 `pool.ts` 里
   * `pickAccount` 的注释）。
   */
  const tried: string[] = []
  let last: ChatOutcome | undefined
  let attempts = 0

  while (true) {
    if (signal.aborted) break

    let credential: Credential
    /** 这一次试的是哪个账号（失败时要记住它）。 */
    let selected_accountId: string | undefined
    try {
      const selected = await runtime.credentialFor(account, tried)
      credential = selected.credential
      selected_accountId = selected.accountId
      if (selected.accountId !== undefined) tried.push(selected.accountId)
    } catch (error) {
      /**
       * 取不到下一个账号有两种原因，**必须分开报**：
       *
       * 1. **已经试过至少一个账号** → 这是「池里没有未试过的账号了」，
       *    真实原因是上一次失败（`last`）。把它报成凭据问题会让用户去查登录，
       *    而真正的问题是上游全都不通。所以保留 `last`。
       * 2. **一个都没试过** → 确实取不到凭据（没有账号 / 配置的账号不存在），
       *    报 `session_dead` 并附上原始错误。
       */
      if (last !== undefined) return { outcome: last, attempts }
      return {
        outcome: {
          ok: false,
          status: 401,
          kind: 'session_dead',
          message: `无法取得 WorkBuddy 凭据：${String(error)}`,
        },
        attempts,
      }
    }

    attempts++
    last = await runtime.chat(credential, body, signal)
    if (last.ok) {
      /**
       * 成功即「这个账号现在是好的」——把探测仓库里的坏状态清掉。
       *
       * 典型场景：账号 A 因限流被记成 `rate-limited`（retryAtMs = 30 分钟后）。
       * 30 分钟过去，池排序把它收回可用集，请求打到 A 上并且成功了。
       * 如果不更新，页面上它仍然显示「限流中」——直到用户手点探测。
       * 而那次探测要真实花积分（约 25k token），完全没必要。
       *
       * 只记**账号级**的成功：写 `outcome: 'ok'` 会让 `exclusionOf` 直接
       * 返回 undefined（可用）。
       */
      if (selected_accountId !== undefined) {
        options.recordSuccess?.(selected_accountId)
      }
      return { outcome: last, attempts }
    }

    /**
     * **记住这次失败**（只有换号时才有意义）。
     *
     * 放在 `shouldFailover` 判断之前：即使这次不换号（例如模型忙），
     * 把这个结论记下来也是有益的——下次选号能避开它。
     * 但只记**账号级**的失败：`model_busy` 是模型的错、`policy_reject` 是
     * 请求的错，把账号标成不可用会误伤。
     */
    if (selected_accountId !== undefined && shouldRemember(last.kind)) {
      options.recordFailure?.(selected_accountId, last)
    }

    if (!account.poolEnabled) break
    if (!shouldFailover(last.kind)) break
    logger.warn(`${label} failover: ${last.kind}（http ${String(last.status)}），改用池内下一个账号`)
  }

  return {
    outcome: last ?? { ok: false, status: 502, kind: 'server', message: '没有可用的账号' },
    attempts,
  }
}

/**
 * 消息里是否含图片。
 *
 * 检查的是**转换后**的 OpenAI 形状（`{type:'image_url'}`）。两条路由都在
 * 转换之后调用它，所以 Anthropic 的 `{type:'image'}` 到这里已经是 `image_url`
 * ——这个顺序不能反，反了就会漏掉 Anthropic 的图片。
 */
export function hasImagePart(messages: unknown): boolean {
  if (!Array.isArray(messages)) return false
  for (const message of messages) {
    if (typeof message !== 'object' || message === null) continue
    const content = (message as Record<string, unknown>).content
    if (!Array.isArray(content)) continue
    for (const part of content) {
      if (typeof part !== 'object' || part === null) continue
      if ((part as Record<string, unknown>).type === 'image_url') return true
    }
  }
  return false
}
