/**
 * 删除账号的测试。
 *
 * ## 这是整页唯一不可逆的操作
 *
 * 它删掉凭据库里那个账号的文件，并写入「已删除」名单（上游 `removeAccount`
 * 的语义）。所以三道护栏都要被钉住：
 *
 * 1. **必须 `confirm:true`** —— 一个空 POST 不该删掉任何东西。
 * 2. **名字必须对得上** —— 只靠序号，一次过早的点击就可能删掉另一个账号
 *    （两次采集之间账号表可能变动）。
 * 3. **不能删最后一个** —— 删光之后网关就没凭据了。
 *
 * @module workbuddy-agent-gateway/test/account-remove
 */

import { describe, expect, it } from 'vitest'
import { readFile } from 'node:fs/promises'
import { readAdminSource } from './helpers/page-source.ts'

/** 读源码做结构断言（这个接口没有可独立调用的纯函数）。 */
async function routeSource(): Promise<string> {
  return await readFile(new URL('../src/admin/routes.ts', import.meta.url), 'utf8')
}

describe('删除账号：三道护栏都在源码里', () => {
  it('要求 confirm:true', async () => {
    const source = await routeSource()
    expect(source).toContain("payload.confirm !== true")
    expect(source).toContain('删除不可撤销')
  })

  it('核对名字（不只是序号）', async () => {
    const source = await routeSource()
    // 关键：expectName 与目标账号名不符时返回 409 并说明表已变化。
    expect(source).toContain('expectName')
    expect(source).toContain('target.name !== expectName')
    expect(source).toContain('账号表已变化')
  })

  it('不允许删掉最后一个账号', async () => {
    const source = await routeSource()
    expect(source).toContain('accounts.length <= 1')
    expect(source).toContain('这是最后一个账号')
  })

  it('只接受 POST', async () => {
    const source = await routeSource()
    // `indexOf` 会命中路径**注册**那一处（isAdminPath 里的 ||），
    // 处理器在后面，所以取最后一次出现。
    const block = source.slice(source.lastIndexOf("path === '/admin/account/remove'"))
    expect(block.slice(0, 500)).toContain("req.method !== 'POST'")
  })

  it('走来源白名单（与其余写接口一致）', async () => {
    const source = await routeSource()
    const block = source.slice(source.lastIndexOf("path === '/admin/account/remove'"))
    expect(block.slice(0, 700)).toContain('sourceAllowed')
  })

  it('用上游的 removeAccount（它会写「已删除」名单，防重新扫描又冒出来）', async () => {
    const source = await routeSource()
    expect(source).toContain('store.removeAccount(target.id)')
  })

  it('响应里只回名字，不回 id（本页隐私约定）', async () => {
    const source = await routeSource()
    const block = source.slice(source.indexOf('async function removeAccountRequest'))
    const responseBlock = block.slice(block.indexOf('removedName'))
    expect(responseBlock.slice(0, 200)).not.toContain('id:')
  })
})

describe('删除按钮：用序号提交，不用 id', () => {
  it('页面上的删除按钮带的是序号与名字，不带 id', async () => {
    const page = await readAdminSource()
    expect(page).toContain('data-remove-index')
    expect(page).toContain('data-remove-name')
    // 绝不能把 entry.id 写进按钮属性（那是隐私约定禁止的东西）。
    expect(page).not.toContain('data-remove-id')
    expect(page).not.toContain('data-remove-index="${escapeHtml(entry.id)}"')
  })

  it('删除前有二次确认，且确认框里带着账号名', async () => {
    const page = await readAdminSource()
    /**
     * 已从原生 `window.confirm` 换成自定义弹框（`gwConfirm`）：
     * 原生弹框是浏览器 UI，不受页面样式控制，在做了视觉的页面上最突兀，
     * 而且会阻塞整个页面。
     */
    expect(page).toContain('gwConfirm(')
    expect(page).toContain("删除账号「")
    // 危险操作要标成 danger，让主按钮是红色。
    expect(page).toMatch(/gwConfirm\([\s\S]{0,200}true/)
  })
})
