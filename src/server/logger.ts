/**
 * 最小日志接口。
 *
 * 单独成模块的理由是打破一个循环依赖：`openai/routes.ts` 定义了这个类型，
 * 它又要 import `server/failover.ts`，而 failover 需要这个类型时就会形成
 * 环。类型断开后两条路由都能安全地共用 failover。
 *
 * @module workbuddy-agent-gateway/server/logger
 */

/** 一个最简的 logger。 */
export interface Logger {
  info(message: string): void
  warn(message: string): void
  error(message: string, error?: unknown): void
  /**
   * 可选的结构化日志钩子。
   *
   * 有它的理由：`warn` / `error` 的调用点散在几十处（换号、上游异常、
   * 流中断…），逐个改成显式写 journal 既啰嗦又容易漏。让 logger 自己带上
   * 一个 journal 之后，**所有已有的 warn/error 自动进入结构化日志**，
   * 而调用点一行都不用改。
   *
   * 可选（`?`）：测试里的假 logger 不需要实现它。
   */
  journal?(kind: string, level: 'info' | 'warn' | 'error', message: string, detail?: string): void
}
