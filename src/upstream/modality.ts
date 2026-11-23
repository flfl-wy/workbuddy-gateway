/**
 * 图片输入：该模型能不能真的看图。
 *
 * ## 为什么不能信上游目录里的 `supportsImages`
 *
 * 上游 `docs/DESIGN.md` 记录了实测：那个字段是**平台侧声明**，对几乎整份名册
 * 都报 `true`（CN 16 个 CLI 模型里 15 个为 true，国际 23 个全 true），包括
 * `glm-5.1`、`glm-5.3`、`deepseek-v4-pro`、`hy3` 这些纯文本模型。
 *
 * 拿它当能力答案，用户粘一张图就会得到上游的 400，而错误信息不会说"这个模型
 * 不支持图片"。所以真正的判据是**厂商核验表**：
 *
 * - `text` → 明确读不了图；
 * - `multimodal` → 明确能读（附厂商文档或上游目录自述）；
 * - `unknown` → **没有资料，不猜**。
 *
 * 网关直接复用上游那张表（`nativeModalityOf`，已从共享 chunk 桥接得到），
 * 不自己维护第二份——两份表一定会分叉，而分叉的后果是"同一个模型在插件里能
 * 看图、在网关里不能"。
 *
 * @module workbuddy-agent-gateway/upstream/modality
 */

import type { UpstreamModules } from './bridge.ts'

/** 一个模型的图片能力。 */
export type ImageCapability = 'supported' | 'unsupported' | 'unknown'

/** 判定结果，带原因（原因要能展示给调用方）。 */
export interface ModalityVerdict {
  capability: ImageCapability
  /** 一句话说明为什么，用于错误信息与 `/v1/models`。 */
  reason: string
}

/**
 * 判定某个模型能否接收图片。
 *
 * 三条规则：
 *
 * 1. 核验表说 `multimodal` → 支持。
 * 2. 核验表说 `text` → 拒绝（**这是唯一能明确拒绝的一档**）。
 * 3. `unknown` → 也拒绝，但理由不同：不是"它不行"，而是"我没有资料，不替你赌"。
 *    上游对 unknown 的处置一致（刷新时不预勾选）。
 *
 * 另外平台显式 `false` 保留**一票否决**：即使核验表说是多模态，平台明确拒绝
 * 也不能违逆（上游 `imageDefaultFor` 同规则）。
 */
export function imageCapabilityOf(
  modules: UpstreamModules,
  modelId: string,
  platformSupportsImages?: boolean,
): ModalityVerdict {
  const modalityOf = (modules as unknown as { nativeModalityOf?: (id: string) => string }).nativeModalityOf
  const native = typeof modalityOf === 'function' ? modalityOf(modelId) : 'unknown'

  // 平台显式拒绝优先于一切：核验表说能读，也不能违逆平台的明确拒绝。
  if (platformSupportsImages === false && native !== 'multimodal') {
    return { capability: 'unsupported', reason: '上游目录明确声明该模型不支持图片输入' }
  }

  switch (native) {
    case 'multimodal':
      if (platformSupportsImages === false) {
        return { capability: 'unsupported', reason: '厂商核验为多模态，但上游平台明确拒绝图片输入，以平台为准' }
      }
      return { capability: 'supported', reason: '厂商核验表收录为原生多模态' }
    case 'text':
      return { capability: 'unsupported', reason: '厂商核验表收录为纯文本模型，读不了图' }
    case 'router':
      // `auto` / `default-model` 这类路由模型没有固定能力：它会转发到别的模型，
      // 所以"能不能看图"取决于它最终选了谁——网关无法在发请求前知道。
      return { capability: 'unknown', reason: '这是路由模型，实际能力取决于它转发到的模型' }
    default:
      return { capability: 'unknown', reason: '核验表没有收录该模型，不猜测它的图片能力' }
  }
}

/**
 * 判断一份消息内容里有没有图片。
 *
 * 两种协议各有自己的表示方式，这里都要认，否则"拒绝不支持的图片"会漏掉一半：
 * - OpenAI：`content` 数组里的 `{type:'image_url'}`
 * - Anthropic：`{type:'image'}`（在 request.ts 里已转成 image_url，但为了对
 *   `/v1/chat/completions` 的原始请求也有效，这里两种都查）
 */
export function hasImageContent(messages: unknown): boolean {
  if (!Array.isArray(messages)) return false
  for (const message of messages) {
    if (typeof message !== 'object' || message === null) continue
    const content = (message as Record<string, unknown>).content
    if (!Array.isArray(content)) continue
    for (const part of content) {
      if (typeof part !== 'object' || part === null) continue
      const type = (part as Record<string, unknown>).type
      if (type === 'image_url' || type === 'image') return true
    }
  }
  return false
}

/**
 * 检查这次请求用到的模型能否收图；不能时返回一句可直接显示给用户的话。
 *
 * 返回 `undefined` 表示可以继续。
 */
export function rejectUnsupportedImages(
  modules: UpstreamModules,
  options: {
    modelId: string
    messages: unknown
    platformSupportsImages?: boolean
  },
): string | undefined {
  if (!hasImageContent(options.messages)) return undefined
  const verdict = imageCapabilityOf(modules, options.modelId, options.platformSupportsImages)
  if (verdict.capability === 'supported') return undefined
  return `模型 ${options.modelId} 不能接收图片：${verdict.reason}。请改用支持图片的模型，或去掉图片后重试。`
}
