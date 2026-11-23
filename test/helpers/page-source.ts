/**
 * 读「管理页源码」——现在它由**两个文件**组成。
 *
 * ## 为什么需要这个辅助
 *
 * `page.ts` 原本 2310 行，其中 1384 行是内联客户端脚本（`SCRIPT` 常量）。
 * 拆分后脚本移到 `client-script.ts`，但测试里大量断言是「脚本里必须有 X」
 * 或「脚本里不能有 Y」——它们并不关心 X 在哪个文件。
 *
 * 如果让每个测试自己决定读哪个文件，拆分本身就会变成一次大范围测试改写，
 * 而且将来再拆一次又要重来。这里合并读取，**保持「页面源码」这个语义**。
 *
 * ## 什么时候该单独读
 *
 * 断言只可能出现在脚本里（比如 `var tab`、`addEventListener`）时，
 * 用 `readClientScript()` 更精确，能避免「模板里恰好也有这个词」的误判。
 *
 * @module workbuddy-agent-gateway/test/helpers/page-source
 */

import { readFile } from 'node:fs/promises'

const pageUrl = new URL('../../src/admin/page.ts', import.meta.url)
const scriptUrl = new URL('../../src/admin/client-script.ts', import.meta.url)

/** 服务端模板（`renderPage` 及其渲染函数）。 */
export async function readPageSource(): Promise<string> {
  return await readFile(pageUrl, 'utf8')
}

/** 内联客户端脚本（原 `page.ts` 里的 `SCRIPT` 常量）。 */
export async function readClientScript(): Promise<string> {
  return await readFile(scriptUrl, 'utf8')
}

/**
 * 两者合并——用于「这个能力在管理页里存在」这类断言。
 *
 * 中间加一个分隔标记，避免两个文件的内容在边界处意外拼成一个关键字。
 */
export async function readAdminSource(): Promise<string> {
  return `${await readPageSource()}\n/* ===== client-script.ts ===== */\n${await readClientScript()}`
}
