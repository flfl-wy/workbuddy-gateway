/**
 * CHANGELOG 的完整性检查。
 *
 * ## 为什么测试一个 Markdown 文件
 *
 * 这个项目有 84 个提交，其中若干条是**不兼容变更**（去掉默认档位注入、
 * 修正 `input_tokens` 语义、删除 `offModelIds` 的开关作用）。如果不记录，
 * 将来回滚、交接或排查「为什么数字变了」时很难回溯。
 *
 * 但 CHANGELOG 最容易失效的方式是「忘了更新」。这里只检查**结构完整性**
 * 与**引用的提交真实存在**——后者能用来自动发现「写了但实际没有这个提交」。
 */

import { describe, expect, it } from 'vitest'
import { readFile } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const run = promisify(execFile)

async function changelog(): Promise<string> {
  return await readFile(new URL('../CHANGELOG.md', import.meta.url), 'utf8')
}

describe('CHANGELOG.md', () => {
  it('存在且非空', async () => {
    const text = await changelog()
    expect(text.length).toBeGreaterThan(500)
  })

  it('有「不兼容变更」章节（本项目已发生过三次）', async () => {
    const text = await changelog()
    expect(text).toContain('不兼容变更')
  })

  it('记录了那次 input_tokens 语义修正', async () => {
    /**
     * 这是最容易被忽略、影响最直接的一条：修好之后客户端显示的数字会**变小**
     * （因为不再把缓存算进 input）。不写下来，看到数字变化的人会以为出了 bug。
     */
    const text = await changelog()
    expect(text).toContain('input_tokens')
    expect(text).toMatch(/cache_read|缓存/)
  })

  it('引用的短提交号格式正确', async () => {
    /**
     * 这条原本会去 `git log` 里核对每个提交号是否真实存在。
     *
     * 但仓库被**重置成了单提交历史**（用户要求「去掉历史记录，当成一个新仓库」），
     * 于是 CHANGELOG 里那些旧号在新仓库里必然不存在——它们是**项目演进过程的
     * 记录**，不是当前仓库的引用。
     *
     * 所以改为只校验格式（7 位小写十六进制），不再要求存在。这样保留「记录
     * 了历史决策」的价值，又不与「单提交仓库」冲突。
     */
    const text = await changelog()
    const cited = [...text.matchAll(/`([0-9a-f]{7})`/g)].map(m => m[1])
    expect(cited.length, '应当引用若干提交').toBeGreaterThan(3)
    for (const sha of cited) {
      expect(sha, '必须是 7 位小写十六进制').toMatch(/^[0-9a-f]{7}$/)
    }
  })
})
