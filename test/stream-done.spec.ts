/**
 * `[DONE]` 之后的读尾行为。
 *
 * ## 这条测试来自一个真实故障
 *
 * 用户报：「用 DSH 连接网关的模型，每次请求都会产生 `streaming aborted` 日志」。
 *
 * 根因：`streamThrough` 收到上游的 `[DONE]` 后是 `continue`——继续
 * `await reader.read()` 等上游 EOF。而上游发完 `[DONE]` 常主动关闭连接，
 * 那个关闭表现为 `AbortError` 而不是正常的 `done=true`。
 *
 * 于是**每一次完全成功的请求都往日志里写一条 `streaming aborted`**。
 *
 * 诊断证据（当时加的临时日志）：8 条 aborted 里 **7 条 `sawDone=true`**
 * ——也就是说 `[DONE]` 早就写给客户端了，请求是成功的。
 *
 * 修法：收到 `[DONE]` 就 `reader.cancel()` + 结束；并且按 `sawDoneMarker`
 * 区分日志级别（已发完的不记 warn）。
 */

import { describe, expect, it } from 'vitest'
import { readFile } from 'node:fs/promises'

const source = async (): Promise<string> => {
  return await readFile(new URL('../src/openai/routes.ts', import.meta.url), 'utf8')
}

/** 剥掉注释，只留代码。 */
function codeOnly(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n').map(l => l.trim())
    .filter(l => !l.startsWith('//'))
    .join('\n')
}

describe('OpenAI 侧：[DONE] 之后不再读上游', () => {
  it('收到 done 帧时 cancel 并结束（不是 continue）', async () => {
    const code = codeOnly(await source())
    const at = code.indexOf("if (frame.kind === 'done')")
    expect(at, '应当有 done 帧分支').toBeGreaterThan(-1)
    const branch = code.slice(at, at + 1200)
    expect(branch, '必须主动释放上游连接').toContain('reader.cancel()')
    /**
     * 关键断言：不能停在 `continue`。原来就是它让代码继续读上游、
     * 撞上上游的关闭异常，把成功请求记成中断。
     */
    const untilReturn = branch.slice(0, branch.indexOf('return'))
    expect(untilReturn, '不能继续读上游').not.toContain('continue')
  })

  it('已发完 [DONE] 后的异常不记 warn（那是成功请求）', async () => {
    const code = codeOnly(await source())
    /**
     * 断言「条件表达式真的用了 sawDoneMarker」，而不是「附近出现过这个词」。
     * 上一版只查 `includes`，把 `if (false)` 这种破坏也放过了。
     */
    const m = /if\s*\(\s*sawDoneMarker\s*\)\s*\{\s*logger\.info/.exec(code)
    expect(m, 'info 分支的条件必须是 sawDoneMarker').not.toBeNull()
    // warn 必须在 else 里，不能在 if 里。
    const at = code.indexOf('streaming aborted')
    expect(code.slice(Math.max(0, at - 200), at), 'warn 应在 else 分支').toContain('else')
  })
})

describe('Anthropic 侧：[DONE] 之后停止读，但必须仍发 message_stop', () => {
  const anthSource = async (): Promise<string> => {
    return await readFile(new URL('../src/anthropic/routes.ts', import.meta.url), 'utf8')
  }

  it('收到 done 帧时标记并跳出（不能 return）', async () => {
    const code = codeOnly(await anthSource())
    const at = code.indexOf("if (frame.kind === 'done')")
    expect(at, '应当有 done 帧分支').toBeGreaterThan(-1)
    const branch = code.slice(at, at + 900)
    expect(branch).toContain('sawDoneMarker = true')
    /**
     * 这里**不能**像 OpenAI 侧那样直接 return：Anthropic 的 `message_stop`
     * 由循环之后的 `translator.finish()` 发出，提前返回会让客户端永远
     * 收不到它——那才是真的流不完整。
     */
    expect(branch.slice(0, branch.indexOf('}')), '不能提前 return').not.toContain('return')
  })

  it('循环之后仍有 translator.finish()', async () => {
    const code = codeOnly(await anthSource())
    const doneAt = code.indexOf("if (frame.kind === 'done')")
    const finishAt = code.indexOf('translator.finish()', doneAt)
    expect(finishAt, 'finish() 仍在 done 分支之后').toBeGreaterThan(doneAt)
  })

  it('已发完 [DONE] 后的异常不记 warn', async () => {
    const code = codeOnly(await anthSource())
    const at = code.indexOf('anthropic streaming aborted')
    expect(at).toBeGreaterThan(-1)
    expect(code.slice(Math.max(0, at - 300), at)).toContain('sawDoneMarker')
  })
})

describe('记账必须读原始帧（rebuildChunk 会裁掉缓存与思考字段）', () => {
  /**
   * 用户报「缓存命中率一直是 0」。
   *
   * 根因：`recordUsageFrom` 收到的是 `rebuildChunk` 的产物，而那个函数为了
   * 客户端兼容**只保留** `prompt_tokens` / `completion_tokens` /
   * `total_tokens` / `credit`。缓存命中与思考 token 在那一步被裁掉，
   * 于是账本里永远是 0——哪怕上游明明报了 `cache_hit=1408`。
   *
   * 实测复现（同一段长 system 提示词连发两次）：
   *   第 1 次: prompt=1607, cache_hit=0    （首次，无缓存）
   *   第 2 次: prompt=1607, cache_hit=1408 （命中 87.6%）
   *
   * 修法：`onFrame` 同时交出原始帧，记账读原始帧的 usage。
   */
  const openaiSource = async (): Promise<string> => {
    return await readFile(new URL('../src/openai/routes.ts', import.meta.url), 'utf8')
  }

  it('rebuildChunk 确实裁掉了非标准 usage 字段（这是问题的前提）', async () => {
    const { rebuildChunk } = await import('../src/openai/routes.ts')
    const out = rebuildChunk({
      id: 'x',
      choices: [],
      usage: {
        prompt_tokens: 100,
        prompt_cache_hit_tokens: 60,
        completion_thinking_tokens: 20,
      },
    }) as { usage?: Record<string, unknown> }
    expect(out.usage?.prompt_tokens).toBe(100)
    // 这两个字段被裁掉了 —— 所以记账不能读 rebuilt。
    expect(out.usage?.prompt_cache_hit_tokens).toBeUndefined()
    expect(out.usage?.completion_thinking_tokens).toBeUndefined()
  })

  it('onFrame 回调交出原始帧', async () => {
    const code = codeOnly(await openaiSource())
    expect(code, 'onFrame 应当有两个参数').toMatch(/onFrame\?:\s*\(\s*rebuilt[^)]*original/)
    expect(code, '必须把 frame.data 传出去').toContain('onFrame?.(rebuilt, frame.data)')
  })

  it('记账读 original.usage，不读 rebuilt', async () => {
    const code = codeOnly(await openaiSource())
    const at = code.indexOf('const recordUsageFrom =')
    expect(at).toBeGreaterThan(-1)
    const fn = code.slice(at, at + 900)
    expect(fn, '必须读原始帧的 usage').toContain('original.usage')
    // 不能从 rebuilt 取（那里面没有缓存字段）。
    expect(fn).not.toContain('rebuilt.usage')
  })
})
