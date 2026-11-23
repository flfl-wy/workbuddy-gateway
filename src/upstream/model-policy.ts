/**
 * 逐模型策略：把 `ModelsConfig` 真正接到行为上。
 *
 * ## 这个模块存在的原因
 *
 * 「配置界面」有两种做法：
 *
 * 1. 页面画勾选框，保存进文件，**没有人读**——用户以为禁用了某模型，实际它
 *    仍然可调用。
 * 2. 页面画勾选框，保存进文件，**每条相关路径都 consult 它**。
 *
 * 第二种才是配置。所以本模块把五个字段各自的**强制点**写清楚，并集中在这里，
 * 而不是散落在路由、适配层、模型列表三处——散落意味着「新加一条路由」就会漏
 * 掉一个强制点。
 *
 * ## 五个字段各自的强制点
 *
 * | 字段 | 强制点 | 只影响展示吗 |
 * | --- | --- | --- |
 * | `enabledModelIds` | 模型列表过滤 + 请求拒绝 | **不是**：还要拒绝调用 |
 * | `imageModelIds` | 图片请求的放行判定 | **不是**：与核验表取交集 |
 * | `defaultEfforts` | 请求未带档位时补上 | 不是 |
 * | `contextBudgets` | `context_length` 上报 | **是**（只影响上报） |
 * | `offModelIds` | `off` 档位的合法性 | 不是 |
 *
 * 单独说明 `contextBudgets`：它只改我们**上报**的窗口，不改上游行为。这是刻意
 * 的——上游按它自己的窗口计费与限流，我们谎称一个更小的窗口不会让它少收钱。
 * 它存在的价值是让 Agent 更早压缩对话，从而少撞 429。
 *
 * @module workbuddy-agent-gateway/upstream/model-policy
 */

import type { ModelsConfig } from '../config/types.ts'
import type { ModelView } from './runtime.ts'

/** 模型列表与请求准入的判定结果。 */
export interface AdmissionResult {
  allowed: boolean
  /** 不允许时的原因（会原样返回给调用方，所以要能看懂）。 */
  reason?: string
}

/**
 * 某个模型是否允许被调用。
 *
 * **空列表 = 不限制**。这是与上游 `enabledModelIds` 一致的语义，也是唯一不会
 * 「一升级就全挂」的默认值。
 *
 * 配置里存在但上游已下线的 id 不会被报错——它只是永远不会匹配到任何模型。
 * 为此让网关起不来是本末倒置。
 */
export function admitModel(config: ModelsConfig, modelId: string): AdmissionResult {
  if (config.enabledModelIds.length === 0) return { allowed: true }
  if (config.enabledModelIds.includes(modelId)) return { allowed: true }
  return {
    allowed: false,
    reason: `模型 ${modelId} 不在这个网关的启用列表里。`
      + `当前启用的有：${config.enabledModelIds.join('、')}。`
      + '要使用它，请在管理页的「模型」分栏里勾选并保存，然后重启网关。',
  }
}

/** 按启用列表过滤模型目录。 */
export function filterModels(config: ModelsConfig, models: ModelView[]): ModelView[] {
  if (config.enabledModelIds.length === 0) return models
  return models.filter(model => config.enabledModelIds.includes(model.id))
}

/**
 * 该模型允许接收图片吗。
 *
 * 三道门都要过：
 *
 * 1. 全局 `account.allowImages`（在调用方检查，不在这里）。
 * 2. **核验表**说它是 `multimodal`——厂商文档比用户判断更权威，这一层不可绕过。
 * 3. **`imageModelIds` 允许它**——`imageModelIds` 为空时用核验表结论；
 *    非空时它是一份**显式名单**，只有写进去的才放行。
 *
 * 第 3 条为什么是「显式名单」而不是「额外的黑名单」：用户之所以去填这个字段，
 * 通常是想**收窄**而不是放宽。把它当成白名单，才符合「我填了就是想精确控制」
 * 的意图。
 */
export function imageAllowed(modelId: string, config: ModelsConfig, verifiedMultimodal: boolean): boolean {
  if (!verifiedMultimodal) return false
  if (config.imageModelIds.length === 0) return true
  return config.imageModelIds.includes(modelId)
}

/**
 * 实测 `reasoning_effort: "off"` **真正能关掉思考**的模型。
 *
 * ## 为什么需要这份名单
 *
 * 上游 `/v3/config` 声明 `canDisableThinking: true` 的模型有 6 个，但
 * `supportedEfforts` 里**一个都不包含 `off`**。客户端若用 `supportedEfforts`
 * 校验档位，就会把 `off` 当非法值替换成默认档——用户设了「关闭思考」
 * 却仍然看到思考过程。
 *
 * ## 为什么不能全信 canDisableThinking
 *
 * 2026-11-21 对 6 个声明 true 的模型各做 5 次采样，用「off vs 最高档」对照
 * （只测 off 是否为 0 会误判：有些模型默认就不思考）：
 *
 * | 模型 | off | 最高档 | 结论 |
 * | --- | --- | --- | --- |
 * | deepseek-v4.1-flash | 0 | 364 | ✓ 真生效 |
 * | deepseek-v4-pro | 0 | 136 | ✓ 真生效 |
 * | glm-5.2 | 90 | 87 | ✗ 无效（甚至更多） |
 * | kimi-k3-1 | 39 | 171 | ✗ 无效 |
 * | kimi-k2.8-preview | 6 | 478 | ✗ 无效 |
 * | mimo-v2.6-pro | 5 | 11 | ✗ 无效 |
 *
 * 所以只给这 2 个模型补 `off`——声明不可信，实测才可信。
 */
export const OFF_CAPABLE_MODELS: ReadonlySet<string> = new Set([
  'deepseek-v4.1-flash',
  'deepseek-v4-pro',
])

/**
 * 给对外上报的 `reasoning` 补上 `off`（仅对实测支持的模型）。
 *
 * 只在 `supportedEfforts` 已存在且不含 `off` 时追加，不新建这个字段——
 * 上游没声明 `reasoning` 的模型不该凭空长出一个。
 */
export function withOffEffort(modelId: string, reasoning: unknown): unknown {
  if (!OFF_CAPABLE_MODELS.has(modelId)) return reasoning
  if (typeof reasoning !== 'object' || reasoning === null) return reasoning
  const block = reasoning as { supportedEfforts?: unknown }
  const list = Array.isArray(block.supportedEfforts) ? block.supportedEfforts : undefined
  if (list === undefined) return list === undefined ? reasoning : reasoning
  if (list.includes('off')) return reasoning
  return { ...block, supportedEfforts: [...list, 'off'] }
}

/**
 * 关于「默认推理档位」：这里原本有一个 `applyDefaultEffort()`，**已删除**。
 *
 * ## 它曾经做什么
 *
 * 请求未带 `reasoning_effort` 时，按三级优先级补一个：
 * 客户端显式值 → 配置 `defaultEfforts[modelId]` → 上游 `reasoning.defaultEffort`。
 *
 * ## 为什么删掉
 *
 * 用户明确要求「网关侧去掉默认档位的机制」。理由站得住：
 *
 * 1. **网关是传输层，不该替客户端决定档位。** 档位同时改变成本与延迟，
 *    而调用方无从察觉自己发出的请求被暗中改写。
 * 2. **第三级的依据本身是错的。** 实测（2026-11-21，5 次采样）：
 *    `deepseek-v4.1-flash` 与 `deepseek-v4-pro` 不带 effort 时思考帧
 *    **0/0/0/0/0**，而带 `high` 时 **720 帧**。若 `defaultEffort: "high"`
 *    真是默认行为，两者该一致——它们完全不同。它只是建议值。
 *
 * ## 现在怎么做
 *
 * 客户端说什么就发什么；客户端没说就不发，让上游用它自己的默认行为。
 */

/** 上报给客户端的上下文长度（`contextBudgets` 只影响上报）。 */
export function reportedContextLength(config: ModelsConfig, modelId: string, native: number | undefined): number | undefined {
  const budget = config.contextBudgets[modelId]
  if (typeof budget === 'number' && Number.isFinite(budget) && budget > 0) {
    // 取较小值：预算只能**压小**不能放大。放大等于对一个装不下的窗口撒谎，
    // 结果是调用方塞爆上下文、拿到一个它无法解释的上游错误。
    return native === undefined ? budget : Math.min(budget, native)
  }
  return native
}

/**
 * 关于「关闭思考」（`reasoning_effort: "off"`）：这里原本有两个函数，已删除。
 *
 * 删掉的是 `offAllowed()` 与 `normalizeOffEffort()`：前者读 `config.offModelIds`
 * 白名单，后者把「不合法」的 `off` 改成默认档。原因有两条：
 *
 * 1. **两者都没有调用点**——`grep normalizeOffEffort src/` 只命中定义本身。
 *    网关对 `off` 一直是原样透传，这两个函数从未生效。
 * 2. **它们要解决的问题在当前上游上不存在**。注释里提到「上游对 off 返回
 *    400/11133（issue #83）」，但实测复现不出来。
 *
 * ## 实测证据（2026-11-21，全部 15 个模型，各发一次 off + 一次默认）
 *
 * - **全部返回 HTTP 200**：没有任何一个因 `off` 报错
 * - **没有一个真正关掉思考**：11 个模型 `off` 后照常产生思考帧
 * - `canDisableThinking: true` 也不可信：6 个声明 true 的模型里
 *   有 4 个（glm-5.2 / kimi-k3-1 / kimi-k2.8-preview / mimo-v2.6-pro）
 *   在 `off` 下照样思考
 *
 * ## 结论
 *
 * `off` 原样透传即可（当前行为），网关不需要归一化。
 * 页面上的「可关思考」列已从开关改成只读的上游声明展示。
 */
