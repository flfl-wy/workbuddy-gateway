/**
 * 日志：把「发生过什么」落到磁盘，并能在页面上读回去。
 *
 * ## 为什么不直接用现有的 `Logger`
 *
 * 现有的 `Logger`（`server/logger.ts`）只管往 stderr 打一行字：进程一退出就
 * 没了，也没法按类型筛选。而用户要的是「能事后查到：谁加的账号、什么时候删的、
 * 签到成功了几个、上游报了什么错」——这需要**持久化 + 结构化**。
 *
 * 所以这里是一个独立的环形日志：内存里留最近 N 条供页面即时读取，同时追加到
 * 磁盘文件供长期追溯。
 *
 * ## 四条设计约束
 *
 * 1. **日志里绝不能出现凭据。** 账号只有名字，没有 token、没有 id。
 *    `redact()` 在写入前统一过一遍，把看起来像 token 的串打码。
 * 2. **写入永不阻塞主流程。** 追加文件失败（磁盘满、权限）只吞掉并计数，
 *    绝不让「记日志失败」变成「请求失败」。
 * 3. **有上限。** 内存环形 + 磁盘按份滚动，避免一个长期运行的进程把磁盘写满。
 * 4. **页面只读。** 没有「清空日志」的写接口——一个能改日志的界面，其日志
 *    在追查问题时不可信。
 *
 * @module workbuddy-agent-gateway/server/journal
 */

import { appendFile, mkdir, readFile, rename, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'

/** 日志条目类型。页面按它筛选。 */
export type JournalKind =
  /** 网关启动 / 停止 / 重启 */
  | 'lifecycle'
  /** 账号新增 / 删除 / 导入 / 导出 */
  | 'account'
  /** 签到 */
  | 'checkin'
  /** 请求上游出现异常（换号、限流、错误） */
  | 'upstream'
  /** 配置保存 */
  | 'config'
  /** 其它 */
  | 'system'

/** 一条日志。 */
export interface JournalEntry {
  /** 写入时刻（epoch 毫秒）。 */
  atMs: number
  kind: JournalKind
  /** 一句话摘要（页面主列）。 */
  message: string
  /** 补充细节（可选，页面展开显示）。 */
  detail?: string
  /** 级别。`warn` / `error` 在页面上会有颜色。 */
  level: 'info' | 'warn' | 'error'
}

/** 内存里保留多少条。 */
export const JOURNAL_MEMORY_LIMIT = 500

/** 单个日志文件的上限字节数；超过就滚动成 `.1`（只保留一份历史）。 */
export const JOURNAL_FILE_LIMIT_BYTES = 2 * 1024 * 1024

/**
 * 把可能像凭据的东西打码。
 *
 * 判据刻意保守：**长于 40 字符且不含空格的连续串**都当作可能是 token。
 * 这会误伤一些正常值（例如很长的 URL path），但日志里出现一串打码文本
 * 远好于出现一把真实的 key。
 */
export function redact(text: string): string {
  return text
    // JWT（三段 base64url）
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '<token>')
    // 其它长串
    .replace(/\b[A-Za-z0-9_-]{40,}\b/g, '<redacted>')
}

/** 日志器。 */
export class Journal {
  private readonly memory: JournalEntry[] = []
  private writeQueue: Promise<void> = Promise.resolve()
  private writeFailures = 0

  constructor(private readonly filePath: string) {}

  /** 最近 N 条（新的在后）。 */
  recent(limit = 100, kinds?: readonly JournalKind[]): JournalEntry[] {
    const filtered = kinds === undefined || kinds.length === 0
      ? this.memory
      : this.memory.filter(entry => kinds.includes(entry.kind))
    return filtered.slice(-limit)
  }

  /** 写入失败的次数（页面据此提示「日志可能不完整」）。 */
  failures(): number {
    return this.writeFailures
  }

  /**
   * 记一条。
   *
   * 同步进内存（页面立即可见），异步落盘（不阻塞）。落盘刻意串行化：
   * 并发的 `appendFile` 会让行交错，日志就不可读了。
   */
  write(kind: JournalKind, level: JournalEntry['level'], message: string, detail?: string): void {
    const entry: JournalEntry = {
      atMs: Date.now(),
      kind,
      level,
      message: redact(message),
      ...(detail === undefined ? {} : { detail: redact(detail) }),
    }
    this.memory.push(entry)
    if (this.memory.length > JOURNAL_MEMORY_LIMIT) {
      this.memory.splice(0, this.memory.length - JOURNAL_MEMORY_LIMIT)
    }

    const line = `${JSON.stringify(entry)}\n`
    this.writeQueue = this.writeQueue
      .then(async () => {
        await this.rollIfNeeded()
        await mkdir(dirname(this.filePath), { recursive: true })
        await appendFile(this.filePath, line, 'utf8')
      })
      .catch(() => {
        // 记日志失败不该影响任何业务动作。
        this.writeFailures++
      })
  }

  /** 便捷方法。 */
  info(kind: JournalKind, message: string, detail?: string): void { this.write(kind, 'info', message, detail) }
  warn(kind: JournalKind, message: string, detail?: string): void { this.write(kind, 'warn', message, detail) }
  error(kind: JournalKind, message: string, detail?: string): void { this.write(kind, 'error', message, detail) }

  /** 文件超过上限就滚成 `.1`（覆盖旧的那份）。 */
  private async rollIfNeeded(): Promise<void> {
    try {
      const info = await stat(this.filePath)
      if (info.size < JOURNAL_FILE_LIMIT_BYTES) return
      await rename(this.filePath, `${this.filePath}.1`)
    } catch {
      // 文件不存在（第一次写）或无法 stat：都不是错误。
    }
  }

  /** 等待所有挂起的写入落盘（重启前调用，避免最后几条丢失）。 */
  async flush(): Promise<void> {
    await this.writeQueue.catch(() => undefined)
  }

  /**
   * 从磁盘读回历史（跨进程重启之后仍能看到）。
   *
   * ## 为什么这里也要支持 `kinds`
   *
   * 这是用户报的「类型下拉框没有实际效果」的根因之一：内存里只留最近 500 条，
   * 而一个运行了一段时间的网关，**内存里可能只剩启动那条 lifecycle**；
   * 磁盘上却有几十上百条。默认走磁盘之后，如果磁盘路径不认 `kinds`，
   * 下拉框仍然是「点了没反应」。
   *
   * @param limit 取多少条（尾部）
   * @param kinds 只要这些类型；空/未传表示全部
   */
  async readFromDisk(limit = 200, kinds?: readonly JournalKind[]): Promise<JournalEntry[]> {
    const entries: JournalEntry[] = []
    for (const path of [`${this.filePath}.1`, this.filePath]) {
      let text = ''
      try {
        text = await readFile(path, 'utf8')
      } catch {
        continue
      }
      for (const line of text.split('\n')) {
        if (line.trim() === '') continue
        try {
          const parsed: unknown = JSON.parse(line)
          if (typeof parsed === 'object' && parsed !== null) entries.push(parsed as JournalEntry)
        } catch {
          // 一行坏了就跳过它，不让整个日志不可读。
        }
      }
    }
    const filtered = kinds === undefined || kinds.length === 0
      ? entries
      : entries.filter(entry => kinds.includes(entry.kind))
    // 磁盘上的顺序是写入顺序；取尾部。
    return filtered.slice(-limit)
  }
}

/** 默认日志文件位置。 */
export function defaultJournalPath(dshHome: string): string {
  return join(dshHome, 'journal.ndjson')
}
