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

  it('引用的短提交号都真实存在', async () => {
    const text = await changelog()
    // 形如 `51c0a70` 的 7 位短号（反引号包裹）
    const cited = [...text.matchAll(/`([0-9a-f]{7})`/g)].map(m => m[1])
    expect(cited.length, '应当引用若干提交').toBeGreaterThan(3)

    const { stdout } = await run('git', ['log', '--format=%h', '--all'])
    const known = new Set(stdout.split('\n').map(l => l.trim()).filter(Boolean))
    const missing = cited.filter(sha => !known.has(sha))
    expect(missing, `这些提交号不存在：${missing.join(', ')}`).toEqual([])
  })
})
