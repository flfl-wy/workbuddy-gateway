/**
 * Anthropic 协议的 `GET /v1/models`。
 *
 * ## 这条来自一个真实的接入故障
 *
 * 用户报：用 Anthropic 协议接入时
 * `http://127.0.0.1:8099/anthropic/v1/models?limit=1000` 返回 **404**。
 *
 * 网关当时只注册了 `POST /v1/messages` 与 `count_tokens` —— Anthropic 官方
 * SDK 与不少客户端启动时会先拉模型列表，于是「接入即失败」，而真正能用的
 * 对话接口一直是好的。
 *
 * ## 响应形状与 OpenAI 侧不同，不能复用
 *
 * | 字段 | Anthropic | OpenAI |
 * | --- | --- | --- |
 * | 类型标记 | `type: "model"` | `object: "model"` |
 * | 展示名 | `display_name` | 无 |
 * | 创建时间 | `created_at`（ISO 8601） | `created`（秒） |
 * | 分页 | `has_more` / `first_id` / `last_id` | 无 |
 */

import { describe, expect, it } from 'vitest'
import { readFile } from 'node:fs/promises'

describe('Anthropic 的 /v1/models 路由已注册', () => {
  it('http.ts 在 anthropic 分支里注册了 GET /v1/models', async () => {
    const source = await readFile(new URL('../src/server/http.ts', import.meta.url), 'utf8')
    const code = source
      .split('\n').map(l => l.trim())
      .filter(l => !l.startsWith('*') && !l.startsWith('/*') && !l.startsWith('//'))
      .join('\n')
    // 必须在 anthropic 分支内。
    const branch = code.slice(code.indexOf('if (anthropic) {'))
    expect(branch.slice(0, 900), '必须有 GET /v1/models 的分发').toMatch(/req\.method === 'GET'[\s\S]{0,120}\/v1\/models/)
    expect(branch).toContain('handleModelsList')
  })

  it('handler 用 Anthropic 的响应形状', async () => {
    const source = await readFile(new URL('../src/anthropic/routes.ts', import.meta.url), 'utf8')
    const at = source.indexOf('export async function handleModelsList')
    expect(at, '应当有 handleModelsList').toBeGreaterThan(-1)
    /**
     * 边界要取到**函数真正结束**（下一个顶层 export 之前），而不是固定长度。
     * 用 `at + 3000` 会越界读到后面的函数，那里有别的 `Date.now()`，
     * 断言就会假红——我第一次就踩了这个。
     */
    const nextTop = source.indexOf('\nexport ', at + 10)
    const fn = source.slice(at, nextTop === -1 ? source.length : nextTop)
    // Anthropic 用 type/display_name/created_at，不是 object/created。
    expect(fn).toContain("type: 'model'")
    expect(fn).toContain('display_name')
    expect(fn).toContain('created_at')
    expect(fn, '不该用 OpenAI 的 object 标记').not.toContain("object: 'model'")
    // 分页字段。
    expect(fn).toContain('has_more')
    expect(fn).toContain('first_id')
    expect(fn).toContain('last_id')
  })

  it('created_at 是固定值，不是 Date.now()', async () => {
    const source = await readFile(new URL('../src/anthropic/routes.ts', import.meta.url), 'utf8')
    const at = source.indexOf('export async function handleModelsList')
    /**
     * 边界要取到**函数真正结束**（下一个顶层 export 之前），而不是固定长度。
     * 用 `at + 3000` 会越界读到后面的函数，那里有别的 `Date.now()`，
     * 断言就会假红——我第一次就踩了这个。
     */
    const nextTop = source.indexOf('\nexport ', at + 10)
    const fn = source.slice(at, nextTop === -1 ? source.length : nextTop)
    /**
     * 用 Date.now() 会让每次请求都是「刚刚创建」，客户端缓存永远失效。
     * 网关也不知道模型何时上线，所以用一个固定值并如实说明。
     *
     * 断言前剥掉注释——注释里解释「为什么不用 Date.now()」是允许的。
     */
    const code = fn
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n').map(l => l.trim())
      .filter(l => !l.startsWith('//'))
      .join('\n')
    expect(code, '不该用 Date.now() 当创建时间').not.toContain('Date.now()')
    expect(fn).toMatch(/CREATED_AT\s*=\s*'\d{4}-/)
  })

  it('limit 有上下界：默认 20，最大 1000，非法值回退', async () => {
    const source = await readFile(new URL('../src/anthropic/routes.ts', import.meta.url), 'utf8')
    const at = source.indexOf('export async function handleModelsList')
    /**
     * 边界要取到**函数真正结束**（下一个顶层 export 之前），而不是固定长度。
     * 用 `at + 3000` 会越界读到后面的函数，那里有别的 `Date.now()`，
     * 断言就会假红——我第一次就踩了这个。
     */
    const nextTop = source.indexOf('\nexport ', at + 10)
    const fn = source.slice(at, nextTop === -1 ? source.length : nextTop)
    expect(fn).toMatch(/Math\.min\(1000,/)
    expect(fn, '非法 limit 要回退到默认 20').toMatch(/\?\s*Math\.min[\s\S]{0,80}:\s*20/)
  })
})
