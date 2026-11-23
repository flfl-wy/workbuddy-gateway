/**
 * 模板字符串语法检查：用 TypeScript 自己的解析器判断。
 *
 * ## 这个坑在本项目踩过多次
 *
 * 在 `page.ts` 的 HTML 模板或 `styles.ts` 的 CSS 模板里写了一个多余的反引号
 * → 提前闭合模板字符串 → 后面的内容被当成 JS 代码 → `tsc` 抛一堆莫名其妙的
 * `',' expected`，定位要花时间。
 *
 * 踩过的具体形态：JS 注释里写 `fn(a, b)` 这种带反引号的代码引用、
 * CSS 注释里写带反引号的属性、文档字符串里同样的问题。
 *
 * ## 为什么用 TypeScript 编译器而不是数反引号
 *
 * 我前两版都试过数反引号，两版都是错的：
 *
 * 1. **数奇偶** — 反引号成对出现时（注释里写两个）总数仍是偶数，测试照样绿，
 *    但模板字符串已经在第一个反引号处闭合了。
 * 2. **断言模板正文里没有反引号** — 这个更错：合法的嵌套模板
 *    （`${cond ? \`...\` : ''}`）本来就在正文里出现反引号，而且用得很多。
 *    那一版把几十行正常代码判成错误。
 *
 * **数反引号这个思路从一开始就不成立**——反引号在模板正文里的合法性取决于
 * 它是否在一个 `${}` 表达式内部，这是**语法结构**问题，纯文本数不出来。
 *
 * 所以直接用 `ts.createSourceFile` 拿 `parseDiagnostics`：它就是 `tsc` 用的
 * 那个解析器，结论权威且不需要维护一套自己写的规则。
 *
 * ## 为什么放独立文件
 *
 * 不 import 任何业务模块。这样即使 `page.ts` 语法坏了，这个文件照样能跑并
 * 给出准确结论。（如果写在 `admin.spec.ts` 里，那些 `renderPage` 的 import
 * 会先崩，整个文件变成 `Tests no tests`，检查根本没机会运行。）
 *
 * @module workbuddy-agent-gateway/test/template-quotes
 */

import { describe, expect, it } from 'vitest'
import { readFile } from 'node:fs/promises'
import ts from 'typescript'

const FILES = [
  ['page.ts', new URL('../src/admin/page.ts', import.meta.url)],
  ['styles.ts', new URL('../src/admin/styles.ts', import.meta.url)],
  /**
   * `client-script.ts` 是从 `page.ts` 拆出来的 1384 行模板字符串
   * （内联客户端脚本）。它是**最**需要这道检查的文件——正文里一个反引号
   * 就会截断整个脚本，而报错会落在别处。
   */
  ['client-script.ts', new URL('../src/admin/client-script.ts', import.meta.url)],
] as const

describe('模板字符串所在的文件语法必须合法', () => {
  for (const [name, url] of FILES) {
    it(`${name} 能被 TypeScript 解析器无错解析`, async () => {
      const source = await readFile(url, 'utf8')
      const file = ts.createSourceFile(name, source, ts.ScriptTarget.ESNext, true)
      // `parseDiagnostics` 不在 SourceFile 的公开类型里，但运行时存在且正是
      // tsc 用的那份。用鸭子类型取它，并显式标注元素形状。
      const diagnostics = ((file as unknown as { parseDiagnostics?: ts.Diagnostic[] }).parseDiagnostics) ?? []
      const message = diagnostics.slice(0, 3).map((diagnostic: ts.Diagnostic) => {
        const position = file.getLineAndCharacterOfPosition(diagnostic.start ?? 0)
        return `  第 ${String(position.line + 1)} 行：${ts.flattenDiagnosticMessageText(diagnostic.messageText, ' ')}`
      }).join('\n')
      expect(
        diagnostics.length,
        `${name} 有 ${String(diagnostics.length)} 个语法错误——`
        + '最常见的原因是模板字符串里的注释出现了一个多余的反引号，把它提前闭合了。\n'
        + message,
      ).toBe(0)
    })
  }
})

describe('渲染出的页面内联脚本必须能被解析', () => {
  /**
   * 这一条的层次不同：上面的检查针对**源码**（TS 模板字符串本身），
   * 这条针对**产物**（模板渲染之后拼出来的那段纯 JS）。
   *
   * 两者会分别出错：源码里的反引号会让 TS 解析失败；而渲染之后的脚本可能
   * 因为某个变量插进了不该有的字符（例如值里带换行）而语法错误——那种
   * 源码层面完全合法，只有产物才看得见。
   */
  it('renderPage 产出的 <script> 可解析', async () => {
    const { renderPage } = await import('../src/admin/page.ts')
    const html = renderPage({
      checkin: { autoEnabled: false, hour: 8, checkedToday: 0, totalAccounts: 0 },
      capability: {
        allowImages: true, channelPerturbation: 'failure', keepPromptLast: false,
        usageIdentity: false, stableConversationId: false, cnBase: '', probeModel: ''
      },
      generatedAtMs: 1_800_000_000_000,
      gateway: { version: '0.1.0', pid: 1, uptimeMs: 1, nodeVersion: 'v24' },
      upstream: { package: 'p', version: '1', chunk: 'c', aliasCount: 1, root: '/x' },
      region: 'cn',
      switches: { enabled: false, poolMemberCount: 0 },
      poolMembers: [],
      creditsSummary: { measured: 1, failed: 0, total: 100, expiringSoon: 0 },
      config: {
        listen: '127.0.0.1:8099', listenIsLoopback: true, entries: [],
        token: { configured: true, length: 48 },
      },
      models: [],
      accounts: [{ id: 'a', name: '账号A', domain: 'd', usable: true, inPool: true, isCurrent: false }],
      pool: { enabled: false, probeOrigin: 'none', probesRead: 0, storePath: '/p', usable: 1, excluded: 0 },
      routes: [],
    })
    const match = /<script>([\s\S]*)<\/script>/.exec(html)
    expect(match, '页面里应当有内联脚本').not.toBeNull()
    const script = (match as RegExpExecArray)[1]
    expect(() => new Function(script), '渲染后的脚本必须是合法 JS').not.toThrow()
  })
})
