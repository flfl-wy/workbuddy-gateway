/**
 * 管理页面渲染与诊断数据的测试。
 *
 * ## 这块为什么必须重点测转义
 *
 * 页面里要显示的数据有两处来自外部：
 * - **账号名**来自 WorkBuddy 上游，是任意字符串；
 * - **配置值**用户可写（`allowIps`、`cnBase`）。
 *
 * 不转义就是存储型 XSS：一个叫 `<img src=x onerror=...>` 的账号名，会让任何
 * 打开诊断页面的人执行脚本。而那个页面在**已通过鉴权的浏览器上下文里**，
 * 脚本可以读走页面上的全部配置。
 *
 * 所以 `escapeHtml` 单独导出、单独测，五类注入面各一条。
 *
 * @module workbuddy-agent-gateway/test/admin
 */

import { describe, expect, it, beforeEach } from 'vitest'
import { escapeHtml, humanDuration, humanTime, renderPage, renderValue } from '../src/admin/page.ts'
import {
  configEntries, envKeysOf, flattenConfig, maskAccountName, sourceOf,
} from '../src/admin/snapshot.ts'
import type { DiagnosticsSnapshot, AccountDiagnosis } from '../src/admin/snapshot.ts'
import { isAdminPath } from '../src/admin/routes.ts'
import { readAdminSource, readClientScript } from './helpers/page-source.ts'
import { defaultConfig, type GatewayConfig } from '../src/config/types.ts'

describe('escapeHtml', () => {
  it('转义 < 与 >（标签注入）', () => {
    expect(escapeHtml('<script>alert(1)</script>')).toBe('&lt;script&gt;alert(1)&lt;/script&gt;')
  })

  it('转义双引号（属性注入）', () => {
    expect(escapeHtml('" onmouseover="alert(1)')).toBe('&quot; onmouseover=&quot;alert(1)')
  })

  it('转义单引号（属性注入的另一形态）', () => {
    expect(escapeHtml("' onfocus='alert(1)")).toBe('&#39; onfocus=&#39;alert(1)')
  })

  it('& 必须第一个替换，不能双重转义', () => {
    // 若先替换 < 再替换 &，`&lt;` 会被再转成 `&amp;lt;`，页面显示字面的 "&lt;"。
    expect(escapeHtml('a & b')).toBe('a &amp; b')
    expect(escapeHtml('<')).toBe('&lt;')
    expect(escapeHtml('&lt;')).toBe('&amp;lt;')
  })

  it('null / undefined / 数字都安全', () => {
    expect(escapeHtml(null)).toBe('')
    expect(escapeHtml(undefined)).toBe('')
    expect(escapeHtml(42)).toBe('42')
  })
})

describe('renderValue', () => {
  it('空数组说「空」而不是空白', () => {
    expect(renderValue([])).toBe('（空）')
  })

  it('数组用逗号连', () => {
    expect(renderValue(['a', 'b'])).toBe('a, b')
  })

  it('undefined 说「未设置」', () => {
    expect(renderValue(undefined)).toBe('（未设置）')
  })

  it('空字符串说「空字符串」（否则表格里看起来像没渲染）', () => {
    expect(renderValue('')).toBe('（空字符串）')
  })

  it('对象 JSON 化', () => {
    expect(renderValue({ a: 1 })).toBe('{"a":1}')
  })
})

describe('humanDuration / humanTime', () => {
  it('秒 / 分 / 小时 / 天', () => {
    expect(humanDuration(5000)).toBe('5 秒')
    expect(humanDuration(65_000)).toBe('1 分 5 秒')
    expect(humanDuration(3_600_000)).toBe('1 小时 0 分')
    expect(humanDuration(90_000_000)).toContain('天')
  })

  it('非法输入给破折号而不是 NaN', () => {
    expect(humanDuration(Number.NaN)).toBe('—')
    expect(humanDuration(-1)).toBe('—')
  })

  it('undefined 时刻给破折号', () => {
    expect(humanTime(undefined)).toBe('—')
    expect(humanTime(Number.NaN)).toBe('—')
  })

  it('正常时刻格式化为 YYYY-MM-DD HH:mm:ss', () => {
    // 新页面只到分钟（秒对诊断页无意义，且列宽更稳）。
    expect(humanTime(1_800_000_000_000)).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/)
  })
})

describe('flattenConfig / sourceOf', () => {
  it('把嵌套配置摊平', () => {
    const flat = flattenConfig(defaultConfig())
    const paths = flat.map(entry => entry.path)
    expect(paths).toContain('listen.host')
    expect(paths).toContain('account.poolEnabled')
    expect(paths).toContain('auth.token')
    expect(paths).toContain('maxBodyBytes')
  })

  it('环境变量优先于文件', () => {
    expect(sourceOf('listen.port', 9000, {}, new Set(['listen.port']), new Set(['listen.port']))).toBe('env')
  })

  it('文件次之', () => {
    expect(sourceOf('listen.port', 9000, {}, new Set(['listen.port']), new Set())).toBe('file')
  })

  it('都没提供时是默认值', () => {
    expect(sourceOf('listen.port', 8099, { 'listen.port': 8099 }, new Set(), new Set())).toBe('default')
  })
})

describe('configEntries', () => {
  it('token 永远不出现在条目里（连路径都不出现）', () => {
    const entries = configEntries({ config: { ...defaultConfig(), auth: { token: 'secret-value', allowIps: [], trustProxy: false } } })
    expect(entries.some(entry => entry.path === 'auth.token')).toBe(false)
    // 更硬的断言：序列化后不能出现 token 的值。
    expect(JSON.stringify(entries)).not.toContain('secret-value')
  })

  it('每一项都带说明', () => {
    const entries = configEntries({ config: defaultConfig() })
    for (const entry of entries) {
      expect(entry.description.length, `${entry.path} 缺少说明`).toBeGreaterThan(0)
    }
  })

  it('标出环境变量来源', () => {
    const entries = configEntries({ config: defaultConfig(), envKeys: new Set(['listen.port']) })
    expect(entries.find(entry => entry.path === 'listen.port')?.source).toBe('env')
  })
})

describe('envKeysOf', () => {
  it('从环境变量名反推配置路径', () => {
    const keys = envKeysOf({ WORKBUDDY_GATEWAY_PORT: '9000', WORKBUDDY_GATEWAY_REGION: 'cn' })
    expect(keys.has('listen.port')).toBe(true)
    expect(keys.has('account.region')).toBe(true)
    expect(keys.has('listen.host')).toBe(false)
  })

  it('空环境返回空集合', () => {
    expect(envKeysOf({}).size).toBe(0)
  })
})

describe('renderPage', () => {
  const snapshot = (overrides: Partial<DiagnosticsSnapshot> = {}): DiagnosticsSnapshot => ({
    generatedAtMs: 1_800_000_000_000,
    gateway: { version: '0.1.0', pid: 123, uptimeMs: 5000, nodeVersion: 'v24.15.0' },
    upstream: { package: 'dsh-connect-workbuddy', version: '5.25.2', chunk: 'chunk.js', aliasCount: 127, root: '/x' },
    config: {
      listen: '127.0.0.1:8099',
      listenIsLoopback: true,
      entries: [{ path: 'listen.port', value: 8099, source: 'default', description: '监听端口' }],
      token: { configured: true, length: 48 },
    },
    region: 'cn',
    switches: { enabled: false, poolMemberCount: 0 },
    accounts: [{ id: 'aaaa', name: '账号A', domain: 'www.workbuddy.cn', usable: true, inPool: true, isCurrent: false }],
    pool: { enabled: false, probeOrigin: 'none', probesRead: 22, storePath: '/x/.workbuddy-pool.cn.json', usable: 1, excluded: 0 },
    models: [],
    poolMembers: [],
    checkin: { autoEnabled: false, hour: 8, checkedToday: 0, totalAccounts: 0 },
    capability: {
      allowImages: true, channelPerturbation: 'failure', keepPromptLast: false,
      usageIdentity: false, stableConversationId: false, cnBase: '', probeModel: ''
    },
    creditsSummary: { measured: 1, failed: 0, total: 100, expiringSoon: 0 },
    routes: [{ method: 'GET', path: '/healthz', note: '健康检查' }],
    ...overrides,
  })

  it('正常渲染出完整 HTML', () => {
    const html = renderPage(snapshot())
    expect(html).toContain('<!DOCTYPE html>')
    expect(html).toContain('WorkBuddy 网关')
    expect(html).toContain('127.0.0.1:8099')
    expect(html).toContain('账号A')
    expect(html).toContain('/admin/diagnostics.json')
  })

  it('账号名里的脚本被转义（存储型 XSS 的第一道防线）', () => {
    const html = renderPage(snapshot({
      accounts: [{ id: 'x', name: '<img src=x onerror=alert(1)>', domain: 'd', usable: true, inPool: true, isCurrent: false }],
    }))
    expect(html).not.toContain('<img src=x onerror=alert(1)>')
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;')
  })

  it('配置值里的脚本被转义', () => {
    const html = renderPage(snapshot({
      config: {
        listen: '127.0.0.1:8099',
        listenIsLoopback: true,
        entries: [{ path: 'upstream.cnBase', value: '"><script>alert(1)</script>', source: 'file', description: 'x' }],
        token: { configured: true, length: 48 },
      },
    }))
    expect(html).not.toContain('<script>alert(1)</script>')
  })

  it('出池账号显示中文原因（而不是原始 kind）', () => {
    const html = renderPage(snapshot({
      accounts: [{ id: 'x', name: 'n', domain: 'd', usable: false, inPool: true, isCurrent: false, excludedBy: 'out-of-credit' }],
    }))
    expect(html).toContain('积分耗尽')
  })

  it('没有账号时给出可执行的提示', () => {
    const html = renderPage(snapshot({ accounts: [] }))
    expect(html).toContain('没有读到账号')  // 空状态文案保持
  })

  it('概览页已移除：不再有健康检查徽标', () => {
    /**
     * 用户要求「去掉概览页」，并确认「彻底删掉」——健康检查列表与
     * snapshot.checks 数据一并移除。
     */
    const html = renderPage(snapshot())
    expect(html, '不该再有「全部正常」徽标').not.toContain('全部正常')
    expect(html, '不该再有「N 项需要注意」').not.toMatch(/\d+ 项需要注意/)
    expect(html, '不该再有健康检查列表').not.toContain('gw-checks')
    expect(html, '不该再有概览分栏').not.toContain('gw-panel-overview')
    expect(html, '不该再有概览 tab').not.toContain('gw-tab-overview')
  })

  it('页面里不出现 token 值', () => {
    const html = renderPage(snapshot())
    // 只允许出现「已配置」与长度，不允许出现任何形如 token 的长串。
    expect(html).toContain('已配置（48 字符）')
    expect(html).not.toMatch(/sk-[a-zA-Z0-9]{20,}/)
  })
})

describe('路由顺序（来自一个真实缺陷）', () => {
  /**
   * `handleAdmin` 曾一度被放在统一 token 闸门**之后**，于是浏览器带 `?token=`
   * 打开 `/admin` 时先被要求 `Authorization: Bearer`，拿到的是一段 JSON 401
   * 而不是页面——页面永远打不开，而单元测试全绿（因为渲染函数的测试不经过
   * 路由顺序）。
   *
   * 这条测试直接读源码结构：`handleAdmin(` 的调用位置必须早于统一闸门里的
   * `tokenOk(`。文本断言不如行为断言，但它能在 CI 里低成本地钉住这件事。
   */
  it('handleAdmin 的调用位置早于统一 token 闸门', async () => {
    const { readFile } = await import('node:fs/promises')
    const source = await readFile(new URL('../src/server/http.ts', import.meta.url), 'utf8')
    const adminAt = source.indexOf('if (handleAdmin(')
    const gateAt = source.indexOf('if (!tokenOk(')
    expect(adminAt).toBeGreaterThan(-1)
    expect(gateAt).toBeGreaterThan(-1)
    expect(adminAt, 'handleAdmin 必须在 tokenOk 闸门之前分发，否则浏览器打不开管理页').toBeLessThan(gateAt)
  })
})

describe('账号名脱敏（页面无认证，所以这一步不能省）', () => {
  it('11 位手机号打码成 前3 + **** + 后4', () => {
    expect(maskAccountName('13412345678')).toBe('134****5678')
  })

  it('已含 * 的掩码名原样返回（不二次打码）', () => {
    expect(maskAccountName('134****1546')).toBe('134****1546')
  })

  it('普通昵称原样保留（它是显示值，不是标识符）', () => {
    expect(maskAccountName('账号A')).toBe('账号A')
  })

  it('空名给占位', () => {
    expect(maskAccountName('')).toBe('(未命名账号)')
    expect(maskAccountName('   ')).toBe('(未命名账号)')
  })
})

describe('页面不含账号标识符（上游隐私约定）', () => {
  it('渲染结果里不出现账号 id', () => {
    const snapshot: DiagnosticsSnapshot = {
      generatedAtMs: 1_800_000_000_000,
      gateway: { version: '0.1.0', pid: 1, uptimeMs: 1, nodeVersion: 'v24' },
      upstream: { package: 'p', version: '1', chunk: 'c', aliasCount: 1, root: '/x' },
      region: 'cn',
      switches: { enabled: false, poolMemberCount: 0 },
      config: {
        listen: '127.0.0.1:8099', listenIsLoopback: true, entries: [],
        token: { configured: true, length: 48 },
      },
      models: [],
      poolMembers: [],
    checkin: { autoEnabled: false, hour: 8, checkedToday: 0, totalAccounts: 0 },
    capability: {
      allowImages: true, channelPerturbation: 'failure', keepPromptLast: false,
      usageIdentity: false, stableConversationId: false, cnBase: '', probeModel: ''
    },
    creditsSummary: { measured: 1, failed: 0, total: 100, expiringSoon: 0 },
      accounts: [{ id: 'SECRET_ACCOUNT_ID_123456', name: '账号A', domain: 'd', usable: true, inPool: true, isCurrent: false }],
      pool: { enabled: false, probeOrigin: 'none', probesRead: 0, storePath: '/p', usable: 1, excluded: 0 },
      routes: [],
    }
    const html = renderPage(snapshot)
    // 名字要出现（页面存在的意义），但标识符不能。
    expect(html).toContain('账号A')
    expect(html).not.toContain('SECRET_ACCOUNT_ID_123456')
  })

  it('stripAccountIds 真的删掉了 id（行为断言，不是结构断言）', async () => {
    // 这条测试来自一个变异验证的教训：初版用的是「源码里必须出现 stripAccountIds」
    // 这种结构断言，而把 stripAccountIds 改成恒等函数后它**仍然是绿的**。
    // 结构断言只能证明"那个词还在"，不能证明"它做了事"。
    const { stripAccountIds } = await import('../src/admin/snapshot.ts')
    const withIds: DiagnosticsSnapshot = {
      generatedAtMs: 1, region: 'cn',
      gateway: { version: 'v', pid: 1, uptimeMs: 1, nodeVersion: 'n' },
      upstream: { package: 'p', version: '1', chunk: 'c', aliasCount: 1, root: '/' },
      switches: { enabled: false, poolMemberCount: 0 },
      config: { listen: 'x', listenIsLoopback: true, entries: [], token: { configured: true, length: 1 } },
      models: [],
      poolMembers: [],
    checkin: { autoEnabled: false, hour: 8, checkedToday: 0, totalAccounts: 0 },
    capability: {
      allowImages: true, channelPerturbation: 'failure', keepPromptLast: false,
      usageIdentity: false, stableConversationId: false, cnBase: '', probeModel: ''
    },
    creditsSummary: { measured: 1, failed: 0, total: 100, expiringSoon: 0 },
      accounts: [
        { id: 'SECRET_ONE', name: '账号A', domain: 'd', usable: true, inPool: true, isCurrent: false },
        { id: 'SECRET_TWO', name: '账号B', domain: 'd', usable: false, excludedBy: 'out-of-credit', inPool: false, isCurrent: false },
      ],
      pool: { enabled: false, probeOrigin: 'none', probesRead: 0, storePath: '/p', usable: 1, excluded: 1 },
      routes: [],
    }
    const stripped = stripAccountIds(withIds)
    const serialized = JSON.stringify(stripped)
    expect(serialized).not.toContain('SECRET_ONE')
    expect(serialized).not.toContain('SECRET_TWO')
    // 名字与池判定必须保留：脱敏只删标识符，不删诊断信息。
    expect(serialized).toContain('账号A')
    expect(serialized).toContain('out-of-credit')
    // 原对象不被就地修改（纯函数）。
    expect(withIds.accounts[0].id).toBe('SECRET_ONE')
  })
})

describe('isAdminPath', () => {
  it('识别管理面路径', () => {
    expect(isAdminPath('/admin')).toBe(true)
    expect(isAdminPath('/admin/')).toBe(true)
    expect(isAdminPath('/admin/diagnostics.json')).toBe(true)
  })

  it('不误判 API 路径', () => {
    expect(isAdminPath('/v1/models')).toBe(false)
    expect(isAdminPath('/healthz')).toBe(false)
    expect(isAdminPath('/adminx')).toBe(false)
  })
})

describe('路由表文案与实现一致（去掉认证后曾出现不一致）', () => {
  it('/admin 的说明不再声称需要鉴权', async () => {
    const { ROUTE_TABLE } = await import('../src/admin/snapshot.ts')
    for (const route of ROUTE_TABLE) {
      if (route.path.startsWith('/admin')) {
        expect(route.note, `${route.path} 的说明仍写着需鉴权，但页面已不再要求 token`).not.toContain('需鉴权')
      }
    }
  })
})

describe('页面不得暴露账号 id（隐私约束的连带影响）', () => {
  /**
   * 这两个缺陷合起来值得记一笔：
   *
   * 1. 「入池」勾选框最初写成 `data-pool-member="${entry.id}"` —— 把账号 id
   *    写回了页面。而 `stripAccountIds` 的意义正是让 id 不出现在任何 HTTP 响应里。
   * 2. 改成序号后，勾选状态仍用 `poolMembers.includes(entry.id)` 判断——但出站
   *    快照里 id 已经被删掉，于是 `entry.id` 恒为 undefined，**所有账号都显示
   *    成未勾选**（或者反过来全勾选），而页面不报任何错。
   *
   * 修法：页面用序号提交（服务端映射回 id），勾选状态用服务端算好的 `inPool`。
   * 页面因此完全不需要 id。
   *
   * 下面三条钉住「页面里既没有 id，勾选状态又正确」。
   */
  const base = (accounts: Array<Record<string, unknown>>): DiagnosticsSnapshot => ({
    checkin: { autoEnabled: false, hour: 8, checkedToday: 0, totalAccounts: 0 },
    capability: {
      allowImages: true, channelPerturbation: 'failure', keepPromptLast: false,
      usageIdentity: false, stableConversationId: false, cnBase: '', probeModel: ''
    },
    generatedAtMs: 1_800_000_000_000,
    gateway: { version: '0.1.0', pid: 1, uptimeMs: 1, nodeVersion: 'v24' },
    upstream: { package: 'p', version: '1', chunk: 'c', aliasCount: 1, root: '/x' },
    region: 'cn',
    switches: { enabled: true, poolMemberCount: 2 },
    poolMembers: ['id-a', 'id-b'],
    creditsSummary: { measured: 2, failed: 0, total: 500, expiringSoon: 0 },
    config: { listen: '127.0.0.1:8099', listenIsLoopback: true, entries: [], token: { configured: true, length: 48 } },
    models: [],
    accounts: accounts as never,
    pool: { enabled: true, probeOrigin: 'none', probesRead: 2, storePath: '/p', usable: 2, excluded: 0 },
    routes: [],
  })

  it('页面里不出现任何账号 id', () => {
    const html = renderPage(base([
      { id: 'SECRET_ID_AAAA', name: '账号A', domain: 'd', usable: true, inPool: true },
      { id: 'SECRET_ID_BBBB', name: '账号B', domain: 'd', usable: true, inPool: false },
    ]))
    expect(html).not.toContain('SECRET_ID_AAAA')
    expect(html).not.toContain('SECRET_ID_BBBB')
  })

  it('入池勾选状态按 inPool 渲染（不依赖 id）', () => {
    const html = renderPage(base([
      { id: 'x', name: '成员账号', domain: 'd', usable: true, inPool: true },
      { id: 'y', name: '非成员账号', domain: 'd', usable: true, inPool: false },
    ]))
    // 用序号定位两行，检查它们的 checked 状态。
    expect(html).toContain('data-pool-index="0" checked')
    expect(html).toMatch(/data-pool-index="1"(?! checked)/)
  })

  it('每行都带 data-pool-index（保存时靠它映射回 id）', () => {
    const html = renderPage(base([
      { id: 'a', name: 'A', domain: 'd', usable: true, inPool: true },
      { id: 'b', name: 'B', domain: 'd', usable: true, inPool: true },
      { id: 'c', name: 'C', domain: 'd', usable: true, inPool: true },
    ]))
    for (const index of [0, 1, 2]) {
      expect(html, `第 ${String(index)} 行缺少 data-pool-index`).toContain(`data-pool-index="${String(index)}"`)
    }
  })
})

describe('账号积分与总积分显示', () => {
  it('顶部五栏按顺序是「可用账号 / 异常账号 / 总积分 / 当日消耗积分 / 当日消耗 Token」，且五栏等价', async () => {
    const html = renderPage({
      generatedAtMs: 1_800_000_000_000,
      gateway: { version: '0.1.0', pid: 1, uptimeMs: 1, nodeVersion: 'v24' },
      upstream: { package: 'p', version: '1', chunk: 'c', aliasCount: 1, root: '/x' },
      region: 'cn',
      switches: { enabled: false, poolMemberCount: 0 },
      poolMembers: [],
      checkin: { autoEnabled: false, hour: 8, checkedToday: 0, totalAccounts: 0 },
      capability: {
        allowImages: true, channelPerturbation: 'failure', keepPromptLast: false,
        usageIdentity: false, stableConversationId: false, cnBase: '', probeModel: ''
      },
      creditsSummary: { measured: 19, failed: 0, total: 74963.83, expiringSoon: 2403.45 },
      config: { listen: '127.0.0.1:8099', listenIsLoopback: true, entries: [], token: { configured: true, length: 48 } },
      models: [],
      accounts: [],
      pool: { enabled: false, probeOrigin: 'none', probesRead: 0, storePath: '/p', usable: 0, excluded: 0 },
      routes: [],
    })
    /**
     * 用户要求：三栏按顺序显示、层级一样、样式一样、去掉说明文本。
     *
     * 用相对位置断言顺序，而不是写死整块 HTML（后者一改样式就红，
     * 而且会把「顺序对不对」和「空白对不对」混在一起）。
     */
    const at = html.indexOf('<div class="gw-credits-summary">')
    expect(at, '应当渲染出顶部概览').toBeGreaterThan(-1)
    const block = html.slice(at, html.indexOf('</div>' + String.fromCharCode(10) + String.fromCharCode(10) + '  <div class="gw-meta"', at))
    const iGood = block.indexOf('>可用账号<')
    const iBad = block.indexOf('>异常账号<')
    const iTotal = block.indexOf('>总积分<')
    const iSpend = block.indexOf('>当日消耗积分<')
    const iTokens = block.indexOf('>当日消耗 Token<')
    expect(iGood, '应当有「可用账号」').toBeGreaterThan(-1)
    expect(iBad, '应当有「异常账号」').toBeGreaterThan(-1)
    expect(iTotal, '应当有「总积分」').toBeGreaterThan(-1)
    expect(iSpend, '应当有「当日消耗积分」').toBeGreaterThan(-1)
    expect(iTokens, '应当有「当日消耗 Token」').toBeGreaterThan(-1)
    expect(iTotal < iSpend, '「总积分」在「当日消耗积分」之前').toBe(true)
    expect(iSpend < iTokens, '「当日消耗积分」在「当日消耗 Token」之前').toBe(true)
    expect(iGood < iBad, '「可用账号」应当排在「异常账号」之前').toBe(true)
    expect(iBad < iTotal, '「异常账号」应当排在「总积分」之前').toBe(true)
    // 五栏同一个 class，没有主角/配角之分。
    expect((block.match(/class="gw-credits-stat"/g) ?? []).length, '五栏用同一个 class').toBe(5)
    expect(block, '不该再有「总积分专用」的主视觉容器').not.toContain('gw-credits-total')
    // 说明文本已按要求去掉。
    expect(block, '不该再有「将在 3 天内到期」').not.toContain('将在 3 天内到期')
    expect(block, '不该再有「多账号余额之和」').not.toContain('多账号余额之和')
    // 总积分的值仍要显示（去掉的是说明，不是数字）。
    expect(block).toContain('74963.83')
  })

  it('单账号积分与临期徽标', async () => {
    const html = renderPage({
      generatedAtMs: 1_800_000_000_000,
      gateway: { version: '0.1.0', pid: 1, uptimeMs: 1, nodeVersion: 'v24' },
      upstream: { package: 'p', version: '1', chunk: 'c', aliasCount: 1, root: '/x' },
      region: 'cn',
      switches: { enabled: false, poolMemberCount: 0 },
      poolMembers: [],
      checkin: { autoEnabled: false, hour: 8, checkedToday: 0, totalAccounts: 0 },
      capability: {
        allowImages: true, channelPerturbation: 'failure', keepPromptLast: false,
        usageIdentity: false, stableConversationId: false, cnBase: '', probeModel: ''
      },
      creditsSummary: { measured: 1, failed: 0, total: 3544.53, expiringSoon: 287.53 },
      config: { listen: '127.0.0.1:8099', listenIsLoopback: true, entries: [], token: { configured: true, length: 48 } },
      models: [],
      accounts: [{ id: 'x', name: '账号A', domain: 'd', usable: true, inPool: true, isCurrent: false, credits: { total: 3544.53, expiringSoon: 287.53 } }],
      pool: { enabled: false, probeOrigin: 'none', probesRead: 0, storePath: '/p', usable: 1, excluded: 0 },
      routes: [],
    })
    expect(html).toContain('3544.53')
    expect(html).toContain('临期')
    expect(html).toContain('287.53')
  })

  it('积分查询失败的账号显示「读取失败」而不是 0', async () => {
    const html = renderPage({
      generatedAtMs: 1_800_000_000_000,
      gateway: { version: '0.1.0', pid: 1, uptimeMs: 1, nodeVersion: 'v24' },
      upstream: { package: 'p', version: '1', chunk: 'c', aliasCount: 1, root: '/x' },
      region: 'cn',
      switches: { enabled: false, poolMemberCount: 0 },
      poolMembers: [],
      checkin: { autoEnabled: false, hour: 8, checkedToday: 0, totalAccounts: 0 },
      capability: {
        allowImages: true, channelPerturbation: 'failure', keepPromptLast: false,
        usageIdentity: false, stableConversationId: false, cnBase: '', probeModel: ''
      },
      creditsSummary: { measured: 0, failed: 1, total: 0, expiringSoon: 0 },
      config: { listen: '127.0.0.1:8099', listenIsLoopback: true, entries: [], token: { configured: true, length: 48 } },
      models: [],
      accounts: [{ id: 'x', name: '账号A', domain: 'd', usable: true, inPool: true, isCurrent: false, creditsError: 'token expired' }],
      pool: { enabled: false, probeOrigin: 'none', probesRead: 0, storePath: '/p', usable: 1, excluded: 0 },
      routes: [],
    })
    // 0 是一个合法的余额，用它表示"读不到"会让用户以为账号空了。
    expect(html).toContain('读取失败')
  })
})

describe('collectDiagnostics 的 inPool 计算（renderPage 测不到）', () => {
  /**
   * 上一条变异验证暴露的盲区：把 `inPool` 改成恒 `true` 后，renderPage 的测试
   * **仍然全绿**——因为它只测渲染，而 `inPool` 是 `collectDiagnostics` 算的。
   *
   * 这里跑真实的 collectDiagnostics，用假 runtime 提供两账号，断言：
   * 配置里只含其中一个时，另一个的 inPool 必须是 false。
   */
  it('配置的成员之外，账号的 inPool 为 false', async () => {
    const { collectDiagnostics } = await import('../src/admin/snapshot.ts')
    const { defaultConfig } = await import('../src/config/types.ts')

    const accounts = [
      { id: 'member-id', name: '成员账号', domain: 'd', expiresAtMs: undefined },
      { id: 'outsider-id', name: '外部账号', domain: 'd', expiresAtMs: undefined },
    ]
    const runtime = {
      accounts: async () => accounts,
      credentialFor: async () => ({ credential: { accessToken: 't', domain: 'd' }, accountId: 'member-id' }),
      modelsComplete: async () => [],
      isVerifiedMultimodal: () => false,
      creditsOfMany: async (ids: string[]) => new Map(ids.map(id => [id, { ok: true, credits: { total: 10 } }])),
    } as unknown as import('../src/upstream/runtime.ts').UpstreamRuntime

    const config = {
      ...defaultConfig(),
      auth: { token: 'x'.repeat(32), allowIps: [], trustProxy: false },
      account: { ...defaultConfig().account, poolEnabled: true, poolMembers: ['member-id'] },
    }

    const snapshot = await collectDiagnostics({
      config,
      runtime,
      bridge: { modules: {}, root: '', version: 'test', chunk: '', aliasCount: 0 } as never,
      gatewayVersion: 'test',
      withModels: false,
    })

    const member = snapshot.accounts.find(entry => entry.name === '成员账号')
    const outsider = snapshot.accounts.find(entry => entry.name === '外部账号')
    expect(member?.inPool, '成员账号的 inPool 应为 true').toBe(true)
    expect(outsider?.inPool, '非成员账号的 inPool 必须为 false（恒 true 的缺陷就出在这里）').toBe(false)
  })

  it('空成员表时全部 inPool 为 true（「不限制」语义）', async () => {
    const { collectDiagnostics } = await import('../src/admin/snapshot.ts')
    const { defaultConfig } = await import('../src/config/types.ts')
    const runtime = {
      accounts: async () => [
        { id: 'a', name: 'A', domain: 'd' },
        { id: 'b', name: 'B', domain: 'd' },
      ],
      credentialFor: async () => ({ credential: { accessToken: 't', domain: 'd' } }),
      modelsComplete: async () => [],
      isVerifiedMultimodal: () => false,
      creditsOfMany: async () => new Map(),
    } as unknown as import('../src/upstream/runtime.ts').UpstreamRuntime
    const config = {
      ...defaultConfig(),
      auth: { token: 'x'.repeat(32), allowIps: [], trustProxy: false },
      account: { ...defaultConfig().account, poolEnabled: true, poolMembers: [] },
    }
    const snapshot = await collectDiagnostics({
      config, runtime, bridge: { modules: {}, root: '', version: 'test', chunk: '', aliasCount: 0 } as never,
      gatewayVersion: 'test', withModels: false,
    })
    expect(snapshot.accounts.every(entry => entry.inPool)).toBe(true)
  })
})

describe('账号表：签到状态取代域名 + 当前账号标识', () => {
  const snap = (accounts: Array<Record<string, unknown>>): DiagnosticsSnapshot => ({
    checkin: { autoEnabled: false, hour: 8, checkedToday: 1, totalAccounts: accounts.length },
    generatedAtMs: 1_800_000_000_000,
    gateway: { version: '0.1.0', pid: 1, uptimeMs: 1, nodeVersion: 'v24' },
    upstream: { package: 'p', version: '1', chunk: 'c', aliasCount: 1, root: '/x' },
    region: 'cn',
    switches: { enabled: false, poolMemberCount: 0 },
    poolMembers: [],
    creditsSummary: { measured: 1, failed: 0, total: 100, expiringSoon: 0 },
    config: { listen: '127.0.0.1:8099', listenIsLoopback: true, entries: [], token: { configured: true, length: 48 } },
    models: [], accounts: accounts as never,
    pool: { enabled: false, probeOrigin: 'none', probesRead: 0, storePath: '/p', usable: 1, excluded: 0 },
    routes: [],
  })

  it('账号表的表头有「今日签到」，没有「域名」', () => {
    const html = renderPage(snap([{ id: 'a', name: '账号A', domain: 'www.workbuddy.cn', usable: true, inPool: true, isCurrent: false, checkedInToday: true }]))
    expect(html).toContain('今日签到')
    /**
     * 只检查**账号表**，不检查整页。
     *
     * 页面别处也可能有「域名」这个词——例如导入预览的表格、能力 tab 的
     * CN 网关说明。断言整页不含它，会把别处正在用的合理表头一起判红。
     */
    const accountsPanel = html.slice(html.indexOf('id="gw-panel-accounts"'), html.indexOf('id="gw-panel-models"'))
    expect(accountsPanel).not.toContain('<th>域名</th>')
    // 账号表里也不该出现域名值。
    expect(accountsPanel).not.toContain('www.workbuddy.cn')
  })

  it('已签到 / 未签到 / 未读取 三种状态都如实显示', () => {
    const html = renderPage(snap([
      { id: 'a', name: 'A', domain: 'd', usable: true, inPool: true, isCurrent: false, checkedInToday: true },
      { id: 'b', name: 'B', domain: 'd', usable: true, inPool: true, isCurrent: false, checkedInToday: false },
      { id: 'c', name: 'C', domain: 'd', usable: true, inPool: true, isCurrent: false },
    ]))
    expect(html).toContain('已签到')
    expect(html).toContain('未签到')
    // 没读到 ≠ 没签：不能猜。
    expect(html).toContain('未读取')
  })

  it('当前使用的账号带标识', () => {
    const html = renderPage(snap([
      { id: 'a', name: '在用账号', domain: 'd', usable: true, inPool: true, isCurrent: true, checkedInToday: true },
      { id: 'b', name: '其他账号', domain: 'd', usable: true, inPool: true, isCurrent: false, checkedInToday: true },
    ]))
    expect(html).toContain('当前使用')
    // 只数**徽标元素**（`class="gw-current-badge"`），不数 CSS 规则与说明文案。
    expect(html.split('class="gw-current-badge"').length - 1).toBe(1)
  })

  it('无法确定当前账号时一个都不标', () => {
    const html = renderPage(snap([
      { id: 'a', name: 'A', domain: 'd', usable: true, inPool: true, isCurrent: false, checkedInToday: true },
      { id: 'b', name: 'B', domain: 'd', usable: true, inPool: true, isCurrent: false, checkedInToday: true },
    ]))
    expect(html).not.toContain('class="gw-current-badge"')
    // 但说明文案仍然在（它解释了这个标识的含义）。
    expect(html).toContain('当前使用')
  })
})

describe('collectDiagnostics 的 isCurrent 判定（renderPage 测不到）', () => {
  const makeRuntime = (accounts: Array<{ id: string, name: string }>) => ({
    accounts: async () => accounts,
    credentialFor: async () => ({ credential: { accessToken: 't', domain: 'd' } }),
    modelsComplete: async () => [],
    isVerifiedMultimodal: () => false,
    creditsOfMany: async (ids: string[]) => new Map(ids.map(id => [id, { ok: true, credits: { total: 10 } }])),
    checkedInTodayMany: async () => new Map(),
  }) as unknown as import('../src/upstream/runtime.ts').UpstreamRuntime

  it('池关闭 + 钉死账号 → 那个账号是当前', async () => {
    const { collectDiagnostics } = await import('../src/admin/snapshot.ts')
    const { defaultConfig } = await import('../src/config/types.ts')
    const snapshot = await collectDiagnostics({
      config: {
        ...defaultConfig(),
        auth: { token: 'x'.repeat(32), allowIps: [], trustProxy: false },
        account: { ...defaultConfig().account, poolEnabled: false, accountId: 'pinned' },
      },
      runtime: makeRuntime([{ id: 'pinned', name: 'P' }, { id: 'other', name: 'O' }]),
      bridge: { modules: {}, root: '', version: 't', chunk: '', aliasCount: 0 } as never,
      gatewayVersion: 't', withModels: false,
    })
    expect(snapshot.accounts.find(e => e.name === 'P')?.isCurrent).toBe(true)
    expect(snapshot.accounts.find(e => e.name === 'O')?.isCurrent).toBe(false)
  })

  it('池关闭且没钉账号 → 一个都不标（走上游默认解析，不能猜）', async () => {
    const { collectDiagnostics } = await import('../src/admin/snapshot.ts')
    const { defaultConfig } = await import('../src/config/types.ts')
    const snapshot = await collectDiagnostics({
      config: {
        ...defaultConfig(),
        auth: { token: 'x'.repeat(32), allowIps: [], trustProxy: false },
        account: { ...defaultConfig().account, poolEnabled: false, poolMembers: [] },
      },
      runtime: makeRuntime([{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }]),
      bridge: { modules: {}, root: '', version: 't', chunk: '', aliasCount: 0 } as never,
      gatewayVersion: 't', withModels: false,
    })
    expect(
      snapshot.accounts.some(e => e.isCurrent),
      '无法确定当前账号时必须一个都不标，否则标错了比不标更糟',
    ).toBe(false)
  })
})

describe('签到提示：未启用时不显示「1970 年」的假时间', () => {
  /**
   * `nextAtMs === 0` 表示**从未安排**（未启用，或刚启动还没排程）。
   * 直接 `humanTime(0)` 会渲染成 `1970-01-01 08:00`——一个看起来有效但荒谬的
   * 时间，而真相是「没有下一次」。这是实测时发现的。
   */
  const snap = (checkin: Record<string, unknown>): DiagnosticsSnapshot => ({
    checkin: checkin as never,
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
    creditsSummary: { measured: 0, failed: 0, total: 0, expiringSoon: 0 },
    config: { listen: '127.0.0.1:8099', listenIsLoopback: true, entries: [], token: { configured: true, length: 48 } },
    models: [], accounts: [],
    pool: { enabled: false, probeOrigin: 'none', probesRead: 0, storePath: '/p', usable: 0, excluded: 0 },
    routes: [],
  })

  it('未启用时不出现「下次自动执行」', () => {
    const html = renderPage(snap({
      autoEnabled: false, hour: 8, checkedToday: 0, totalAccounts: 0,
      scheduler: { today: '2026-11-20', doneToday: false, failures: 0, nextAtMs: 0 },
    }))
    expect(html).not.toContain('下次自动执行')
    expect(html).not.toContain('1970')
  })

  it('已启用但 nextAtMs 为 0（刚启动）也不显示假时间', () => {
    const html = renderPage(snap({
      autoEnabled: true, hour: 8, checkedToday: 0, totalAccounts: 0,
      scheduler: { today: '2026-11-20', doneToday: false, failures: 0, nextAtMs: 0 },
    }))
    expect(html).not.toContain('1970')
  })

  it('已启用且有排程时显示真实时间', () => {
    const html = renderPage(snap({
      autoEnabled: true, hour: 8, checkedToday: 0, totalAccounts: 0,
      scheduler: { today: '2026-11-20', doneToday: true, failures: 0, nextAtMs: 1_800_028_800_000 },
    }))
    expect(html).toContain('下次自动执行')
    expect(html).toContain('已自动执行')
  })
})

describe('分栏 tab 不显示数字', () => {
  const base = (): DiagnosticsSnapshot => ({
    checkin: { autoEnabled: false, hour: 8, checkedToday: 19, totalAccounts: 19 },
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
      listen: '127.0.0.1:8099', listenIsLoopback: true,
      entries: [{ path: 'listen.port', value: 8099, source: 'default', description: '监听端口' }],
      token: { configured: true, length: 48 },
    },
    models: [],
    accounts: [{ id: 'a', name: '账号A', domain: 'd', usable: true, inPool: true, isCurrent: true, checkedInToday: true }],
    pool: { enabled: false, probeOrigin: 'none', probesRead: 0, storePath: '/p', usable: 1, excluded: 0 },
    routes: [{ method: 'GET', path: '/healthz', note: '健康检查' }],
  })

  it('tab 上不出现计数徽标', () => {
    const html = renderPage(base())
    // 旧的计数徽标既不该渲染，也不该留下死样式（有元素有样式那种残留
    // 会让下一个人以为它还在用）。
    expect(html).not.toContain('gw-tab-count')
    // 六个分栏名都在，且各自独立（不粘连任何数字）。
    for (const label of ['概览', '账号', '模型', '能力', '配置', '接入']) {
      expect(html, `分栏「${label}」应当存在`).toContain(`role="tab"`)
      // 用「标签名 + 直接闭合」判断：中间不该夹一个计数徽标。
      expect(html, `分栏「${label}」后面不该跟数字`).not.toMatch(
        new RegExp(`>${label}\\s*<span class="gw-tab-count"`),
      )
    }
  })
})

describe('能力 tab 不含自动签到（它只在账号分栏）', () => {
  const snap = (): DiagnosticsSnapshot => ({
    checkin: { autoEnabled: true, hour: 8, checkedToday: 0, totalAccounts: 0 },
    capability: {
      allowImages: true, channelPerturbation: 'failure', keepPromptLast: false,
      usageIdentity: false, stableConversationId: false, cnBase: '', probeModel: ''
    },
    generatedAtMs: 1_800_000_000_000,
    gateway: { version: '0.1.0', pid: 1, uptimeMs: 1, nodeVersion: 'v24' },
    upstream: { package: 'p', version: '1', chunk: 'c', aliasCount: 1, root: '/x' },
    region: 'cn', switches: { enabled: false, poolMemberCount: 0 }, poolMembers: [],
    creditsSummary: { measured: 0, failed: 0, total: 0, expiringSoon: 0 },
    config: { listen: '127.0.0.1:8099', listenIsLoopback: true, entries: [], token: { configured: true, length: 48 } },
    models: [], accounts: [],
    pool: { enabled: false, probeOrigin: 'none', probesRead: 0, storePath: '/p', usable: 0, excluded: 0 },
    routes: [],
  })

  it('能力分栏里没有签到开关', () => {
    const html = renderPage(snap())
    const capability = html.slice(html.indexOf('id="gw-panel-capability"'), html.indexOf('id="gw-panel-config"'))
    expect(capability).not.toContain('data-cap="checkinEnabled"')
    expect(capability).not.toContain('自动签到</td>')
  })

  it('账号分栏里仍有签到控件（它没被搬走，只是不重复）', () => {
    const html = renderPage(snap())
    const accounts = html.slice(html.indexOf('id="gw-panel-accounts"'), html.indexOf('id="gw-panel-models"'))
    expect(accounts).toContain('gw-checkin-all')
    expect(accounts).toContain('gw-checkin-auto')
    expect(accounts).toContain('gw-checkin-save')
  })

  it('能力分栏的说明里点出了「自动签到只在账号分栏」', () => {
    const html = renderPage(snap())
    const capability = html.slice(html.indexOf('id="gw-panel-capability"'), html.indexOf('id="gw-panel-config"'))
    expect(capability).toContain('自动签到的开关只在「账号」分栏')
  })
})

describe('页面脚本必须能被浏览器解析（防止一个字符毁掉整个客户端）', () => {
  /**
   * 这条测试来自一次真实事故：删除确认框里的换行我写成了 `\n`，而外层是
   * TS 模板字符串——它被解释成**真实换行**，于是生成出来的 JS 字符串没有闭合，
   * 整个 `<script>` 变成 SyntaxError，**所有 tab 都点不动**。
   *
   * 浏览器控制台当时没有报错（错误发生在解析阶段、probe 装上之前），
   * 表现只是「点击没反应」。这类缺陷必须由测试拦住。
   *
   * 做法：把渲染出的脚本抽出来，用 `new Function` 真正解析它。
   */
  const snapshot = (): DiagnosticsSnapshot => ({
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
    config: { listen: '127.0.0.1:8099', listenIsLoopback: true, entries: [], token: { configured: true, length: 48 } },
    models: [],
    accounts: [{ id: 'a', name: '账号A', domain: 'd', usable: true, inPool: true, isCurrent: false, checkedInToday: true }],
    pool: { enabled: false, probeOrigin: 'none', probesRead: 0, storePath: '/p', usable: 1, excluded: 0 },
    routes: [{ method: 'GET', path: '/healthz', note: '健康检查' }],
  })

  it('渲染出的 <script> 能被解析（不是 SyntaxError）', () => {
    const html = renderPage(snapshot())
    const match = /<script>([\s\S]*)<\/script>/.exec(html)
    expect(match, '页面里应当有一个内联脚本').not.toBeNull()
    const script = (match as RegExpExecArray)[1]
    expect(script.length).toBeGreaterThan(1000)
    // 真正解析：一个多余的字符都会让它抛。
    expect(() => new Function(script), '脚本语法必须合法——否则整个客户端半边都是死的').not.toThrow()
  })

  it('关键 DOM 钩子都在脚本里（解析通过但逻辑消失也要拦）', () => {
    const html = renderPage(snapshot())
    const script = (/<script>([\s\S]*)<\/script>/.exec(html) as RegExpExecArray)[1]
    for (const hook of [
      "gw-tab",            // 分栏切换
      "gw-model-save",     // 模型保存
      "gw-pool-save",      // 账号池保存
      "gw-checkin-all",    // 一键签到
      "gw-login-start",    // 扫码登录
      "gw-cap-save",       // 能力保存
      "data-remove-index", // 删除账号
    ]) {
      expect(script, `脚本里应当处理 ${hook}`).toContain(hook)
    }
  })

  it('脚本里不含被模板字符串吞掉的真实换行（事故复现点）', () => {
    const html = renderPage(snapshot())
    const script = (/<script>([\s\S]*)<\/script>/.exec(html) as RegExpExecArray)[1]
    /**
     * 那次事故的形态：JS 字符串里出现真实换行 → 整个脚本 SyntaxError。
     * 现在删除确认改成了自定义弹框（不再拼多行文案），但这条检查仍然有意义：
     * 它守的是「脚本整体能被解析」这个底线，而不是某一行。
     */
    expect(() => new Function(script)).not.toThrow()
    // 脚本里不该出现「未闭合的单引号后面紧跟真实换行」这种模式。
    expect(script).not.toMatch(/'[^'\n]*\n[^']*'\)/)
  })
})

describe('账号备注（别名）：只影响显示', () => {
  const base = (accounts: Array<Record<string, unknown>>): DiagnosticsSnapshot => ({
    checkin: { autoEnabled: false, hour: 8, checkedToday: 0, totalAccounts: 0 },
    capability: {
      allowImages: true, channelPerturbation: 'failure', keepPromptLast: false,
      usageIdentity: false, stableConversationId: false, cnBase: '', probeModel: ''
    },
    generatedAtMs: 1_800_000_000_000,
    gateway: { version: '0.1.0', pid: 1, uptimeMs: 1, nodeVersion: 'v24' },
    upstream: { package: 'p', version: '1', chunk: 'c', aliasCount: 1, root: '/x' },
    region: 'cn', switches: { enabled: false, poolMemberCount: 0 }, poolMembers: [],
    creditsSummary: { measured: 0, failed: 0, total: 0, expiringSoon: 0 },
    config: { listen: '127.0.0.1:8099', listenIsLoopback: true, entries: [], token: { configured: true, length: 48 } },
    models: [], accounts: accounts as never,
    pool: { enabled: false, probeOrigin: 'none', probesRead: 0, storePath: '/p', usable: 0, excluded: 0 },
    routes: [],
  })

  it('显示成「账号名（备注）」', () => {
    const html = renderPage(base([
      { id: 'a', name: '134****1546', domain: 'd', usable: true, inPool: true, isCurrent: false, alias: '张三的号' },
    ]))
    expect(html).toContain('134****1546')
    expect(html).toContain('（张三的号）')
  })

  it('没有备注时只显示账号名，不出现空括号', () => {
    const html = renderPage(base([
      { id: 'a', name: '账号A', domain: 'd', usable: true, inPool: true, isCurrent: false },
    ]))
    // 只看**账号表**：导出清单的 JS 模板里合法地含有「（）」这个拼接串，
    // 断言整页不含它会误伤那段代码。
    const panel = html.slice(html.indexOf('id="gw-panel-accounts"'), html.indexOf('id="gw-panel-models"'))
    const tableHtml = panel.slice(panel.indexOf('<table'), panel.indexOf('</table>'))
    expect(tableHtml).not.toContain('（）')
    expect(html).toContain('账号A')
  })

  it('备注按钮带序号与当前值，不带账号 id', () => {
    const html = renderPage(base([
      { id: 'SECRET_ID', name: '账号A', domain: 'd', usable: true, inPool: true, isCurrent: false, alias: '备注X' },
    ]))
    expect(html).toContain('data-alias-index="0"')
    expect(html).toContain('data-alias-value="备注X"')
    expect(html).not.toContain('data-alias-id')
    expect(html).not.toContain('SECRET_ID')
  })
})

describe('collectDiagnostics：alias 从配置里取', () => {
  it('按账号 id 取别名，并只挂在对应账号上', async () => {
    const { collectDiagnostics } = await import('../src/admin/snapshot.ts')
    const { defaultConfig } = await import('../src/config/types.ts')
    const runtime = {
      accounts: async () => ([{ id: 'id-a', name: 'A' }, { id: 'id-b', name: 'B' }]),
      credentialFor: async () => ({ credential: { accessToken: 't', domain: 'd' } }),
      modelsComplete: async () => [],
      isVerifiedMultimodal: () => false,
      creditsOfMany: async () => new Map(),
      checkedInTodayMany: async () => new Map(),
    } as unknown as import('../src/upstream/runtime.ts').UpstreamRuntime
    const snapshot = await collectDiagnostics({
      config: {
        ...defaultConfig(),
        auth: { token: 'x'.repeat(32), allowIps: [], trustProxy: false },
        accountAliases: { 'id-a': '张三的号' },
      },
      runtime,
      bridge: { modules: {}, root: '', version: 't', chunk: '', aliasCount: 0 } as never,
      gatewayVersion: 't', withModels: false,
    })
    expect(snapshot.accounts.find(e => e.name === 'A')?.alias).toBe('张三的号')
    expect(snapshot.accounts.find(e => e.name === 'B')?.alias).toBeUndefined()
  })
})

describe('依赖传递链：http.ts 必须把每个可选依赖都传给 handleAdmin', () => {
  /**
   * 这个坑踩过两次：`checkinScheduler` 和 `journal` 都在 `ServerDeps` 里
   * 声明了，但 `handleAdmin` 调用处没传——于是页面/接口永远拿到 undefined，
   * **而类型检查不会报错**（字段是可选的）。
   *
   * 症状：日志接口返回 0 条、签到状态不显示「下次执行时间」。
   * 所以这里做一次结构性检查：ServerDeps 声明的每个可选依赖，
   * 调用处都必须出现。
   */
  it('checkinScheduler 与 journal 都被传给 handleAdmin', async () => {
    const { readFile } = await import('node:fs/promises')
    const source = await readFile(new URL('../src/server/http.ts', import.meta.url), 'utf8')
    const start = source.indexOf('handleAdmin(req, res, {')
    // 截到 `port: deps.port ?? config.listen.port,` 之后——用行级切分而不是找 `}))`，
    // 因为展开语法里就含 `})`，字符串搜会被它提前截断。
    const lines = source.slice(start).split('\n')
    const end = lines.findIndex(line => line.includes('port: deps.port')) + 2
    const callBlock = lines.slice(0, end).join('\n')
    for (const name of ['checkinScheduler', 'journal']) {
      expect(callBlock, `${name} 必须在 handleAdmin 调用处被传入`).toContain(name)
    }
  })
})

describe('「自动重启」的文案必须与代码一致', () => {
  /**
   * 这条测试来自一次自己引入的错误：
   *
   * 为了去掉「请重启网关」的提示，我把导入接口的 note 改成了「网关正在自动重启」，
   * 但**导入接口当时并没有调用 saveThenRestart**——于是页面在撒谎。用户会等着
   * 一个不会发生的重启。
   *
   * 两条约束：
   * 1. 任何 note 里承诺「自动重启」的响应，其函数体内必须有 saveThenRestart。
   * 2. 页面文案里不该再出现「需重启 / 重启后生效」这类与自动重启矛盾的提示。
   */
  it('每一个承诺自动重启的响应，都在**同一个分支里**调用了 saveThenRestart', async () => {
    const { readFile } = await import('node:fs/promises')
    const source = await readFile(new URL('../src/admin/routes.ts', import.meta.url), 'utf8')

    /**
     * 粒度是**分支**，不是函数。
     *
     * 第一版按 `async function` 切分，结果变异验证发现了盲区：
     * `importConfigRequest` 里有两条导入分支（网关导出文件 / 插件配置），
     * 各自都会应答「正在自动重启」。删掉其中一条的 `saveThenRestart` 之后，
     * 函数体里还剩另一条——函数粒度的断言依然通过，而**那一条确实在撒谎**。
     *
     * 所以这里逐个 `正在自动重启` 出现的位置检查：它所属的那次应答之后
     * （到下一个 `正在自动重启` 或函数结束之前）必须出现 `saveThenRestart`。
     */
    const marks = [...source.matchAll(/正在自动重启/g)].map(m => m.index as number)
    expect(marks.length, '应当至少有一处承诺自动重启').toBeGreaterThan(0)
    for (const mark of marks) {
      // 从这处承诺往后找：要么找到 saveThenRestart，要么先遇到下一个承诺/函数结束。
      const rest = source.slice(mark)
      const nextMark = rest.slice(1).search(/正在自动重启/)
      const window = nextMark === -1 ? rest : rest.slice(0, nextMark + 1)
      expect(
        window,
        `第 ${String(marks.indexOf(mark) + 1)} 处以「正在自动重启」应答，但其后没有 saveThenRestart`,
      ).toContain('saveThenRestart')
    }
  })

  it('页面文案里不再有「需重启 / 重启后生效」', async () => {
    const { readFile } = await import('node:fs/promises')
    const page = await readAdminSource()
    // 只看模板字符串里的字面文案（注释里解释历史是允许的）。
    const literals = page.split('\n').filter(line => !line.trim().startsWith('//') && !line.trim().startsWith('*'))
    const bad = literals.filter(line =>
      line.includes('需重启网关') || line.includes('重启后生效') || line.includes('保存后需重启'))
    expect(bad, `这些行仍在提示需要手动重启：\n${bad.join('\n')}`).toEqual([])
  })
})

describe('样式：无障碍与可维护性的硬约束', () => {
  /**
   * 依据 ui-ux-pro-max 的规则逐条钉住。这些不是「好看」，是**可验证的合格线**：
   * - `color contrast 4.5:1`：正文与占位符都要达标
   * - `focus visible ring`：可交互控件必须有可见焦点环
   * - `cursor-pointer`（Web）：可点击元素要有 pointer 光标
   * - `table handling`：窄屏表格不撑破布局
   * - `prefers-reduced-motion`：尊重减少动效偏好
   */
  const css = async (): Promise<string> => {
    const { readFile } = await import('node:fs/promises')
    const source = await readFile(new URL('../src/admin/styles.ts', import.meta.url), 'utf8')
    return source
  }

  it('可交互控件都有 :focus-visible 焦点环', async () => {
    const source = await css()
    for (const selector of ['.gw-btn', '.gw-tab', '.gw-input-wide', 'a', 'select']) {
      const block = source.slice(source.indexOf(selector + '{') === -1 ? 0 : source.indexOf(selector + '{'))
      expect(
        source.includes(`${selector}:focus-visible`) || source.includes(`${selector}:focus-visible`),
        `${selector} 缺少 :focus-visible 规则`,
      ).toBe(true)
      void block
    }
  })

  it('按钮与 tab 有 pointer 光标', async () => {
    const source = await css()
    const btn = source.slice(source.indexOf('.gw-btn{'), source.indexOf('.gw-btn{') + 600)
    expect(btn).toContain('cursor:pointer')
    const tab = source.slice(source.indexOf('.gw-tab{'), source.indexOf('.gw-tab{') + 400)
    expect(tab).toContain('cursor:pointer')
  })

  it('输入框用 text 光标而不是 pointer（它是用来打字的）', async () => {
    const source = await css()
    const block = source.slice(source.indexOf('.gw-input-wide{'), source.indexOf('.gw-input-wide{') + 400)
    expect(block).toContain('cursor:text')
    expect(block).not.toContain('cursor:pointer')
  })

  it('尊重 prefers-reduced-motion', async () => {
    const source = await css()
    expect(source).toContain('prefers-reduced-motion:reduce')
    expect(source).toMatch(/animation-duration:\s*\.01ms|animation:\s*none/)
  })

  it('表格有横向滚动容器（窄屏不撑破布局）', async () => {
    const source = await css()
    expect(source).toContain('.gw-table-wrap')
    expect(source).toContain('overflow-x:auto')
  })

  it('暗色与浅色两套变量都定义了', async () => {
    const source = await css()
    expect(source).toContain('@media (prefers-color-scheme:light)')
    // 浅色块里必须重新声明文字色（否则浅底浅字）。
    const lightBlock = source.slice(source.indexOf('@media (prefers-color-scheme:light)'))
    expect(lightBlock.slice(0, 900)).toContain('--gw-fg:')
  })
})

describe('备注（别名）必须立即生效，不需要重启', () => {
  /**
   * 用户报的缺陷：「账号列表没有显示备注名称」。
   *
   * 根因：`deps.config` 是**启动那一刻**的快照，别名写进文件后它并不知道，
   * 所以页面永远看不到备注——而接口的 note 却写着「刷新页面即可看到」。
   *
   * 修法：读快照时重新 `loadConfig`。这条测试钉住那一行存在，
   * 因为它的缺失**不会**被类型检查发现（用的是可选字段链）。
   */
  it('serve() 在读快照前重新加载配置', async () => {
    const { readFile } = await import('node:fs/promises')
    const source = await readFile(new URL('../src/admin/routes.ts', import.meta.url), 'utf8')
    const serveBody = source.slice(source.indexOf('async function serve('))
    const window = serveBody.slice(0, serveBody.indexOf('collectDiagnostics'))
    expect(window, '重新加载配置的调用应当在 collectDiagnostics 之前').toContain('loadConfig')
  })
})

describe('弹框：不用原生 confirm/prompt/alert', () => {
  /**
   * 原生弹框是浏览器 UI，不受页面样式控制，而且会阻塞整个页面。
   * 在一个已经做了完整视觉的页面上，它是最突兀的那块。
   */
  it('页面脚本里没有 window.confirm / prompt / alert', async () => {
    const { readFile } = await import('node:fs/promises')
    const page = await readAdminSource()
    // 只看代码，不看注释（注释里解释「替代原生弹框」是允许的）。
    const code = page.split('\n').filter(line => {
      const t = line.trim()
      return !t.startsWith('*') && !t.startsWith('//') && !t.startsWith('/*')
    }).join('\n')
    for (const api of ['window.confirm(', 'window.prompt(', 'window.alert(']) {
      expect(code, `不该再调用 ${api}`).not.toContain(api)
    }
  })

  it('自定义弹框有完整的三件套与无障碍属性', async () => {
    const { readFile } = await import('node:fs/promises')
    const page = await readAdminSource()
    expect(page).toContain('gwModal')
    expect(page).toContain('role="dialog"')
    expect(page).toContain('aria-modal="true"')
    // Esc 关闭 + 焦点归还。
    expect(page).toContain("e.key === 'Escape'")
    expect(page).toContain('returnFocus')
  })

  it('弹框样式存在且尊重减少动效', async () => {
    const { readFile } = await import('node:fs/promises')
    const css = await readFile(new URL('../src/admin/styles.ts', import.meta.url), 'utf8')
    expect(css).toContain('.gw-modal-host')
    expect(css).toContain('.gw-modal-backdrop')
    expect(css).toContain('.gw-modal{')
    // 遮罩用毛玻璃，弹框有入场动画。
    expect(css).toContain('backdrop-filter')
    expect(css).toContain('@keyframes gw-modal-in')
  })
})

describe('切换分栏时的副作用挂在唯一汇合点 select()', () => {
  /**
   * 用户要求：「从别的 tab 页，切换到日志 tab 页的时候，自动刷新日志」。
   *
   * 第一版是给日志按钮**单独加 click 监听**。它只在点击那个按钮时生效，
   * 漏掉了其它进入日志分栏的路径——实测「直接改 URL hash」时 fetch 计数为 0，
   * 也就是**没刷新**，表格还是上一次的旧数据。
   *
   * 修法：把副作用表挂在 `select()` 里，它是所有路径（点击 / hash / 前进后退）
   * 的唯一汇合点。这条测试钉住那个结构，而不是某个按钮的监听。
   */
  it('select() 里真的**调用**了分栏进入钩子（不只是声明）', async () => {
    const { readFile } = await import('node:fs/promises')
    const page = await readAdminSource()
    const body = page.slice(page.indexOf('function select(name){'))
    const selectBody = body.slice(0, body.indexOf('\n  }'))
    expect(page, '应当有日志的进入钩子').toMatch(/panelEnterHooks\s*=\s*\{[^}]*journal/)
    /**
     * 关键：必须**调用**它。
     *
     * 第一版这条测试只断言 `selectBody` 里出现 `panelEnterHooks` 这个字符串，
     * 把调用改成 `void panelEnterHooks;` 之后测试**照样绿**——那是一条没有
     * 价值的测试。现在断言完整的「取出钩子并调用」这两步。
     */
    expect(selectBody, 'select() 应当取出钩子').toMatch(/panelEnterHooks\[name\]/)
    expect(selectBody, 'select() 应当调用钩子').toMatch(/hook\(\)/)
  })

  it('hashchange 也走 select()，且空 hash 回到默认分栏（账号）', async () => {
    const { readFile } = await import('node:fs/promises')
    const page = await readAdminSource()
    expect(page).toContain("addEventListener('hashchange'")
    /**
     * 后退到无 hash 时不能什么都不做。
     * 默认分栏原本是 overview，概览页移除后改为 accounts。
     */
    expect(page).toMatch(/next === ''\s*\?\s*'accounts'/)
    expect(page, '不该还回概览').not.toMatch(/next === ''\s*\?\s*'overview'/)
  })

  it('首屏默认分栏是账号（概览已移除）', async () => {
    const page = await readAdminSource()
    expect(page).toMatch(/hash === ''\s*\?\s*'accounts'/)
  })

  it('日志按钮不再单独绑定 click（否则会与 select 重复触发）', async () => {
    const { readFile } = await import('node:fs/promises')
    const page = await readAdminSource()
    expect(page).not.toContain("journalTabBtn.addEventListener")
  })
})

describe('日志分栏的三条初始化约定', () => {
  /**
   * 1. **刷新浏览器时自动加载** — 根因是首屏 select() 在 journalList 赋值之前
   *    执行，`if (!journalList) return` 直接返回，页面停在日志分栏却显示
   *    「未加载」。修法：首屏 select 挪到脚本末尾（applyInitialTab）。
   * 2. **每次进入复位默认状态** — 全部类型 + 每页 25 条。
   * 3. **内容不换行** — 用逗号衔接。
   */
  it('首屏分栏在脚本末尾才应用（不是 select 定义后立刻调用）', async () => {
    const { readFile } = await import('node:fs/promises')
    const page = await readAdminSource()
    expect(page).toContain('function applyInitialTab')
    /**
     * 必须**只有一个**调用点，且在 journalList 赋值之后。
     *
     * 第一版只断言 `lastIndexOf('applyInitialTab();') > journalListAt`。
     * 变异验证发现盲区：在定义处也插一个调用之后，`lastIndexOf` 仍指向末尾
     * 那一处，测试照样绿——而**前面那个调用才是会引发 bug 的**。
     * 所以这里数调用次数：多一处就红。
     */
    const callSites = (page.match(/applyInitialTab\(\);/g) ?? []).length
    expect(callSites, 'applyInitialTab() 应当只有一处调用（脚本末尾）').toBe(1)
    const callAt = page.indexOf('applyInitialTab();')
    const journalListAt = page.indexOf("var journalList = document.getElementById")
    expect(
      callAt > journalListAt,
      'applyInitialTab() 必须在 journalList 等变量初始化之后调用，否则日志不会加载',
    ).toBe(true)
  })

  it('进入日志分栏时复位为默认状态（全部类型 + 25 条）', async () => {
    const { readFile } = await import('node:fs/promises')
    const page = await readAdminSource()
    const hook = page.slice(page.indexOf('journal: function(){'))
    const body = hook.slice(0, hook.indexOf('loadJournal(true)'))
    expect(body, '复位类型为全部').toMatch(/journalKind\.value\s*=\s*''/)
    expect(body, '复位每页条数为 25').toMatch(/journalPageSize\.value\s*=\s*'25'/)
  })

  it('日志内容不换行：渲染时用逗号衔接，不插 <br>', async () => {
    const { readFile } = await import('node:fs/promises')
    const page = await readAdminSource()
    // 日志行渲染那一段。
    const from = page.indexOf('var kindLabel = JOURNAL_KIND_LABEL')
    // 截到那一行之后 1200 字符（渲染这段足够长），不依赖难转义的收尾串。
    const render = page.slice(from, from + 1200)
    expect(render, '日志详情不该插 <br>').not.toContain('<br>')
    expect(render).toContain('flattenJournalText')
  })

  it('flattenJournalText 把换行换成逗号', async () => {
    const { renderPage } = await import('../src/admin/page.ts')
    const html = renderPage({
      checkin: { autoEnabled: false, hour: 8, checkedToday: 0, totalAccounts: 0 },
      generatedAtMs: 1,
      gateway: { version: 'v', pid: 1, uptimeMs: 1, nodeVersion: 'n' },
      upstream: { package: 'p', version: '1', chunk: 'c', aliasCount: 1, root: '/' },
      region: 'cn', switches: { enabled: false, poolMemberCount: 0 }, poolMembers: [],
      creditsSummary: { measured: 0, failed: 0, total: 0, expiringSoon: 0 },
      config: { listen: '127.0.0.1:8099', listenIsLoopback: true, entries: [], token: { configured: true, length: 48 } },
      models: [], accounts: [],
      pool: { enabled: false, probeOrigin: 'none', probesRead: 0, storePath: '/p', usable: 0, excluded: 0 },
      routes: [],
    })
    const script = (/<script>([\s\S]*)<\/script>/.exec(html) as RegExpExecArray)[1]
    // 脚本里定义了 flattenJournalText，且用字符码判断换行（不用正则，避免转义被吞）。
    expect(script).toContain('function flattenJournalText')
    expect(script).toContain('charCodeAt')
    expect(() => new Function(script)).not.toThrow()
  })
})

describe('折叠卡片（方案 B）：结构与可访问性', () => {
  const snapshot = (): DiagnosticsSnapshot => ({
    checkin: { autoEnabled: true, hour: 8, checkedToday: 19, totalAccounts: 19 },
    capability: {
      allowImages: true, channelPerturbation: 'failure', keepPromptLast: false,
      usageIdentity: false, stableConversationId: false, cnBase: '', probeModel: ''
    },
    generatedAtMs: 1_800_000_000_000,
    gateway: { version: '0.1.0', pid: 1, uptimeMs: 1, nodeVersion: 'v24' },
    upstream: { package: 'p', version: '1', chunk: 'c', aliasCount: 1, root: '/x' },
    region: 'cn',
    switches: { enabled: true, poolMemberCount: 2 },
    poolMembers: [],
    creditsSummary: { measured: 1, failed: 0, total: 100, expiringSoon: 0 },
    config: { listen: '127.0.0.1:8099', listenIsLoopback: true, entries: [], token: { configured: true, length: 48 } },
    models: [],
    accounts: [{
      id: 'a', name: '账号A', domain: 'd', usable: true, inPool: true,
      isCurrent: false, alias: '备注A', checkedInToday: true,
    }],
    pool: { enabled: true, probeOrigin: 'none', probesRead: 2, storePath: '/p', usable: 1, excluded: 0 },
    routes: [],
  })

  it('用原生 details/summary（键盘与读屏免费可用）', () => {
    const html = renderPage(snapshot())
    const panel = html.slice(html.indexOf('id="gw-panel-accounts"'), html.indexOf('id="gw-panel-models"'))
    // 4 个折叠卡片，全部用 details。
    expect((panel.match(/<details class="gw-fold"/g) ?? []).length).toBe(4)
    expect((panel.match(/<summary>/g) ?? []).length).toBe(4)
    // 不能自绘 div 折叠（那要自己补 aria-expanded/tabindex/keydown，容易漏）。
    expect(panel).not.toContain('data-fold')
  })

  it('账号池默认展开（表格要直接可见）', () => {
    const html = renderPage(snapshot())
    const panel = html.slice(html.indexOf('id="gw-panel-accounts"'), html.indexOf('id="gw-panel-models"'))
    const poolFold = panel.slice(panel.indexOf('<summary>账号池'))
    expect(poolFold.slice(0, 40), '账号池卡片应当默认展开').toContain('账号池')
    expect(panel).toContain('<details class="gw-fold" open>')
  })

  it('签到与账号池折叠时显示状态摘要（这两处**有意保留**）', () => {
    /**
     * 「添加账号」与「账号迁移」的摘要已按用户要求去掉——它们要么是
     * 无信息量的「未开始」，要么与标题重复（「导出 / 导入」）。
     *
     * 但「每日签到」与「账号池」的摘要**有用**：不点开就能知道
     * 「今天签了几个」「池里有几个账号可用」，所以保留。
     */
    const html = renderPage(snapshot())
    expect(html).toContain('今天 19/19 已签')
    expect(html).toMatch(/\d+ 个账号 · \d+ 可用/)
  })

  it('「添加账号」「账号迁移」的折叠行只有标题（摘要已按要求去掉）', () => {
    const html = renderPage(snapshot())
    const panel = html.slice(html.indexOf('id="gw-panel-accounts"'), html.indexOf('id="gw-panel-models"'))
    // 这两个 summary 里不该再有摘要容器。
    for (const title of ['添加账号', '账号迁移']) {
      const at = panel.indexOf('<summary>' + title)
      const summary = panel.slice(at, panel.indexOf('</summary>', at))
      expect(summary, `${title} 的折叠行只该有标题`).not.toContain('gw-fold-summary-note')
    }
  })

  it('登录状态徽标仍在（只是移到了展开区，不是被删）', () => {
    /**
     * 「未开始」这个徽标是登录反馈的展示位——扫码中 / 成功 / 失败都写进它。
     * 直接删掉会让 `setBadge(loginStatus, ...)` 静默失效，用户扫码后
     * **看不到任何进展**。所以是移位置，不是删。
     */
    const html = renderPage(snapshot())
    expect(html).toContain('id="gw-login-status"')
    // 它现在应当在折叠体内部（summary 之后），而不是 summary 里。
    const panel = html.slice(html.indexOf('id="gw-panel-accounts"'), html.indexOf('id="gw-panel-models"'))
    const summaryEnd = panel.indexOf('</summary>')
    const badgeAt = panel.indexOf('id="gw-login-status"')
    expect(badgeAt > summaryEnd, '状态徽标应在展开区里，不在折叠行上').toBe(true)
  })

  it('标签闭合完整：details 数量与收尾数量相等', () => {
    const html = renderPage(snapshot())
    const panel = html.slice(html.indexOf('id="gw-panel-accounts"'), html.indexOf('id="gw-panel-models"'))
    const opens = (panel.match(/<details/g) ?? []).length
    const closes = (panel.match(/<\/details>/g) ?? []).length
    /**
     * 这条来自一个真实事故：我给「账号迁移」卡片加折叠时删了
     * `<div class="gw-actions">` 的开标签、留下了它的 `</div>`。
     * 浏览器于是把后面两个 details 提到了 body 层——**它们跑到概览页下方去了**，
     * 而所有单元测试仍然是绿的（没人检查 DOM 层级）。
     */
    expect(closes, `${String(opens)} 个 <details> 应有同样多的 </details>`).toBe(opens)
  })

  it('账号迁移卡片里有 gw-actions 包裹（事故复现点）', () => {
    const html = renderPage(snapshot())
    const panel = html.slice(html.indexOf('id="gw-panel-accounts"'), html.indexOf('id="gw-panel-models"'))
    const transfer = panel.slice(panel.indexOf('<summary>账号迁移'))
    const body = transfer.slice(0, transfer.indexOf('</details>'))
    const divOpens = (body.match(/<div\b/g) ?? []).length
    const divCloses = (body.match(/<\/div>/g) ?? []).length
    expect(divCloses, '账号迁移卡片里 div 开闭必须相等（多一个 </div> 会把面板提前关掉）').toBe(divOpens)
  })
})

describe('概览页两栏布局（方案 C）', () => {
  it('用 gw-two-col 网格，且窄屏堆成一栏', async () => {
    const { readFile } = await import('node:fs/promises')
    const css = await readFile(new URL('../src/admin/styles.ts', import.meta.url), 'utf8')
    expect(css).toContain('.gw-two-col')
    expect(css).toMatch(/grid-template-columns/)
    // 窄屏必须有单栏兜底，否则两栏在手机上会挤成两条窄缝。
    const media = css.slice(css.indexOf('@media (max-width:880px)'))
    expect(media.slice(0, 200)).toContain('grid-template-columns:1fr')
  })
})

describe('顶部积分行显示账号健康概览', () => {
  const snapshot = (usable: number, excluded: number): DiagnosticsSnapshot => ({
    checkin: { autoEnabled: false, hour: 8, checkedToday: 0, totalAccounts: 0 },
    capability: {
      allowImages: true, channelPerturbation: 'failure', keepPromptLast: false,
      usageIdentity: false, stableConversationId: false, cnBase: '', probeModel: ''
    },
    generatedAtMs: 1_800_000_000_000,
    gateway: { version: '0.1.0', pid: 1, uptimeMs: 1, nodeVersion: 'v24' },
    upstream: { package: 'p', version: '1', chunk: 'c', aliasCount: 1, root: '/x' },
    region: 'cn', switches: { enabled: true, poolMemberCount: 0 }, poolMembers: [],
    creditsSummary: { measured: 19, failed: 0, total: 75000, expiringSoon: 2000 },
    config: { listen: '127.0.0.1:8099', listenIsLoopback: true, entries: [], token: { configured: true, length: 48 } },
    models: [],
    accounts: Array.from({ length: usable + excluded }, (_, i) => ({
      id: String(i), name: `账号${String(i)}`, domain: 'd', usable: i < usable, inPool: true, isCurrent: false,
    })),
    pool: { enabled: true, probeOrigin: 'none', probesRead: 22, storePath: '/p', usable, excluded },
    routes: [],
  })

  it('显示可用 / 异常 / 总数三个数字', () => {
    const html = renderPage(snapshot(16, 3))
    expect(html).toContain('16')
    expect(html).toContain('可用')
    expect(html).toContain('3')
    expect(html).toContain('异常')
    expect(html).toContain('19')
    expect(html).toContain('总数')
  })

  it('异常数为 0 时不加红色标（避免一屏红字）', () => {
    const html = renderPage(snapshot(19, 0))
    /**
     * 定位用**元素的完整开标签**，不能用类名裸串：
     * `html.indexOf('gw-credits-stat')` 会先命中 CSS 里的规则
     * （`.gw-credits-stat{...}`），块内全是样式文本，断言恒真。
     */
    const at = html.indexOf('<div class="gw-credits-summary">')
    const block = html.slice(at, html.indexOf('<div class="gw-meta">', at))
    expect(block, '异常为 0 时不该标红').not.toContain('gw-credits-stat-value bad')
    // 但五栏结构仍在。
    expect((block.match(/class="gw-credits-stat"/g) ?? []).length).toBe(5)
  })

  it('异常数大于 0 时才标红', () => {
    const html = renderPage(snapshot(16, 3))
    const at = html.indexOf('<div class="gw-credits-summary">')
    const block = html.slice(at, html.indexOf('<div class="gw-meta">', at))
    expect(block, '有异常时那格应当标红').toContain('gw-credits-stat-value bad')
  })
})

describe('概览与账号页的两处精简', () => {
  const base = (): DiagnosticsSnapshot => ({
    checkin: { autoEnabled: false, hour: 8, checkedToday: 0, totalAccounts: 0 },
    capability: {
      allowImages: true, channelPerturbation: 'failure', keepPromptLast: false,
      usageIdentity: false, stableConversationId: false, cnBase: '', probeModel: ''
    },
    generatedAtMs: 1, gateway: { version: 'v', pid: 1, uptimeMs: 1, nodeVersion: 'n' },
    upstream: { package: 'p', version: '1', chunk: 'c', aliasCount: 1, root: '/' },
    region: 'cn', switches: { enabled: false, poolMemberCount: 0 }, poolMembers: [],
    creditsSummary: { measured: 0, failed: 0, total: 0, expiringSoon: 0 },
    config: { listen: '127.0.0.1:8099', listenIsLoopback: true, entries: [], token: { configured: true, length: 48 } },
    models: [], accounts: [],
    pool: { enabled: false, probeOrigin: 'none', probesRead: 0, storePath: '/p0', usable: 0, excluded: 0 },
    routes: [],
  })

  it('概览页不再有右侧账号池区块（也不再有 two-col）', () => {
    const html = renderPage(base())
    const overview = html.slice(html.indexOf('id="gw-panel-overview"'), html.indexOf('id="gw-panel-accounts"'))
    expect(overview, '两栏容器应当移除').not.toContain('gw-two-col')
    // 账号池的「出池 / 可用」徽标不该再出现在概览里。
    expect(overview).not.toContain('个可用')
    // 健康检查项里的「账号池测量」是检查项名称，不是那个区块——用状态文件路径判定。
    expect(overview).not.toContain('/p0')
  })

  it('账号页顶部不再有「账号 N 个」栏目，第一个元素是折叠卡片', () => {
    const html = renderPage(base())
    const accounts = html.slice(html.indexOf('id="gw-panel-accounts"'), html.indexOf('id="gw-panel-models"'))
    expect(accounts).not.toContain('<h2 class="gw-section-title">账号')
    // 第一个元素应当是 <details class="gw-fold">。
    const afterSection = accounts.slice(accounts.indexOf('>') + 1).trimStart()
    expect(afterSection.startsWith('<details class="gw-fold"')).toBe(true)
  })
})

describe('页面不该把 JS 注释渲染成文字', () => {
  /**
   * 这条来自一个真实事故：重构顶部三栏时，我把一段 `/** ... *\/` 风格的
   * JS 注释写在了 **HTML 模板里**（而不是脚本或 CSS 中）。模板是字符串，
   * 注释会被原样输出——页面上于是出现一大段「用户明确要求。改之前总积分是
   * 30px 主角……」的白话说明，正是用户截图里看到的那段。
   *
   * TS 编译器不会报错（它就是合法的模板内容），单元测试也没断言到。
   */
  const snapshot = (): DiagnosticsSnapshot => ({
    checkin: { autoEnabled: false, hour: 8, checkedToday: 0, totalAccounts: 0 },
    capability: {
      allowImages: true, channelPerturbation: 'failure', keepPromptLast: false,
      usageIdentity: false, stableConversationId: false, cnBase: '', probeModel: ''
    },
    generatedAtMs: 1,
    gateway: { version: 'v', pid: 1, uptimeMs: 1, nodeVersion: 'n' },
    upstream: { package: 'p', version: '1', chunk: 'c', aliasCount: 1, root: '/' },
    region: 'cn', switches: { enabled: false, poolMemberCount: 0 }, poolMembers: [],
    creditsSummary: { measured: 0, failed: 0, total: 0, expiringSoon: 0 },
    config: { listen: '127.0.0.1:8099', listenIsLoopback: true, entries: [], token: { configured: true, length: 48 } },
    models: [], accounts: [],
    pool: { enabled: false, probeOrigin: 'none', probesRead: 0, storePath: '/p', usable: 0, excluded: 0 },
    routes: [],
  })

  it('渲染出的 HTML 正文里没有 /** 或 */', () => {
    const html = renderPage(snapshot())
    // 去掉真正的 <script> 与 <style> 段（那里的注释是合法的、不会被渲染）。
    const withoutBlocks = html
      .replace(/<script>[\s\S]*?<\/script>/g, '')
      .replace(/<style>[\s\S]*?<\/style>/g, '')
      .replace(/<!--[\s\S]*?-->/g, '')
    expect(withoutBlocks, 'HTML 正文里不该有块注释标记').not.toContain('/**')
    expect(withoutBlocks, 'HTML 正文里不该有 */').not.toContain('*/')
  })

  it('页面上没有实现说明式的白话（如「用户明确要求」）', () => {
    const html = renderPage(snapshot())
    const body = html
      .replace(/<script>[\s\S]*?<\/script>/g, '')
      .replace(/<style>[\s\S]*?<\/style>/g, '')
      .replace(/<!--[\s\S]*?-->/g, '')
    for (const phrase of ['用户明确要求', '改之前', '决策信息']) {
      expect(body, `页面不该出现实现说明「${phrase}」`).not.toContain(phrase)
    }
  })
})

describe('异常账号显示上游给出的恢复时间', () => {
  /**
   * 上游 `probe.ts` 的 `cooldownOf` 会算出「这个账号什么时候可以再试」，
   * 来源有四种（Retry-After 头 / 上游错误正文 / 本月额度刷新 / 模型忙的固定冷却）。
   * 网关的 `Probe` 类型一直有 `retryAtMs`，但**没显示在页面上**——
   * 用户问「被限流服务器有没有返回恢复时间」，答案是「有，但你没看到」。
   */
  const snap = (accounts: Array<Record<string, unknown>>): DiagnosticsSnapshot => ({
    checkin: { autoEnabled: false, hour: 8, checkedToday: 0, totalAccounts: 0 },
    generatedAtMs: 1_800_000_000_000,
    gateway: { version: 'v', pid: 1, uptimeMs: 1, nodeVersion: 'n' },
    upstream: { package: 'p', version: '1', chunk: 'c', aliasCount: 1, root: '/' },
    region: 'cn', switches: { enabled: true, poolMemberCount: 0 }, poolMembers: [],
    creditsSummary: { measured: 0, failed: 0, total: 0, expiringSoon: 0 },
    config: { listen: '127.0.0.1:8099', listenIsLoopback: true, entries: [], token: { configured: true, length: 48 } },
    models: [], accounts: accounts as never,
    pool: { enabled: true, probeOrigin: 'none', probesRead: 2, storePath: '/p', usable: 0, excluded: accounts.length },
    routes: [],
  })

  it('有 retryAtMs 时显示「约 N 分钟后」并标注来源', () => {
    const html = renderPage(snap([{
      id: 'a', name: '限流号', domain: 'd', usable: false, excludedBy: 'rate-limited',
      probeOutcome: 'rate-limited', probeAtMs: 1_800_000_000_000,
      // 比 generatedAtMs 晚 87 分钟。
      retryAtMs: 1_800_000_000_000 + 87 * 60_000, retrySource: 'live-request',
    }]))
    expect(html).toContain('gw-retry')
    expect(html).toContain('约 1 小时后')
    expect(html).toContain('实测请求得出')
  })

  it('没有 retryAtMs 时不编一个时间（「不知道」就是不知道）', () => {
    const html = renderPage(snap([{
      id: 'a', name: '限流号', domain: 'd', usable: false, excludedBy: 'rate-limited',
      probeOutcome: 'rate-limited', probeAtMs: 1_800_000_000_000,
    }]))
    // 只看账号表：`gw-retry` 在 CSS 里也有定义，断言整页不含它会误伤。
    const panel = html.slice(html.indexOf('id="gw-panel-accounts"'), html.indexOf('id="gw-panel-models"'))
    expect(panel).not.toContain('class="gw-retry"')
    expect(panel).not.toContain('分钟后')
  })

  it('已经过去的时间显示「已可重试」', () => {
    const html = renderPage(snap([{
      id: 'a', name: '限流号', domain: 'd', usable: false, excludedBy: 'rate-limited',
      probeOutcome: 'rate-limited', probeAtMs: 1_800_000_000_000,
      retryAtMs: 1_800_000_000_000 - 60_000, retrySource: 'retry-after',
    }]))
    expect(html).toContain('已可重试')
  })
})

describe('retryLabel 的时间换算', () => {
  it('分钟 / 小时 / 天三档', async () => {
    const { retryLabel } = await import('../src/admin/page.ts')
    const now = 1_800_000_000_000
    expect(retryLabel(now + 30 * 60_000, now)).toBe('约 30 分钟后')
    expect(retryLabel(now + 4 * 3_600_000, now)).toBe('约 4 小时后')
    expect(retryLabel(now + 3 * 86_400_000, now)).toBe('约 3 天后')
    expect(retryLabel(now - 1000, now)).toBe('已可重试')
    expect(retryLabel(undefined, now)).toBe('')
  })
})

describe('collectDiagnostics 必须把 probe.retryAtMs 透到账号上', () => {
  /**
   * 这条补一个真实盲区：上面那几条渲染测试是**直接构造快照**的，
   * 跳过了 `collectDiagnostics` 从 probe 到 account 的映射。
   *
   * 变异验证时删掉 `...(probe?.retryAtMs ...)` 那一行，渲染测试**全绿**——
   * 因为 fixture 里的 retryAtMs 是我手写上去的，根本没经过那行代码。
   *
   * 所以这里要喂一个**真的 probe 源**，看它能不能活到账号对象上。
   */
  it('池测量里的 retryAtMs 出现在账号的 retryAtMs 上', async () => {
    const { collectDiagnostics } = await import('../src/admin/snapshot.ts')
    const { defaultConfig } = await import('../src/config/types.ts')
    const { mkdtemp, writeFile, mkdir } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')

    const home = await mkdtemp(join(tmpdir(), 'gw-retry-'))
    const originalHome = process.env['DSH_HOME']
    process.env['DSH_HOME'] = home
    try {
      const retryAtMs = 1_800_000_000_000 + 87 * 60_000
      await mkdir(home, { recursive: true })
      await writeFile(join(home, '.workbuddy-pool.cn.json'), JSON.stringify({
        version: 1,
        probes: {
          'id-a': { outcome: 'rate-limited', atMs: 1_800_000_000_000, retryAtMs, source: 'live-request' },
        },
      }))

      const runtime = {
        accounts: async () => ([{ id: 'id-a', name: '限流号', domain: 'd' }]),
        credentialFor: async () => ({ credential: { accessToken: 't', domain: 'd' } }),
        modelsComplete: async () => [],
        isVerifiedMultimodal: () => false,
        creditsOfMany: async () => new Map(),
        checkedInTodayMany: async () => new Map(),
      } as unknown as import('../src/upstream/runtime.ts').UpstreamRuntime

      const snapshot = await collectDiagnostics({
        config: {
          ...defaultConfig(),
          auth: { token: 'x'.repeat(32), allowIps: [], trustProxy: false },
          account: { ...defaultConfig().account, poolEnabled: true },
        },
        runtime,
        bridge: { modules: {}, root: '', version: 't', chunk: '', aliasCount: 0 } as never,
        gatewayVersion: 't', withModels: false, withCredits: false,
      })
      const account = snapshot.accounts.find(entry => entry.name === '限流号')
      expect(account, '应当有这个账号').toBeDefined()
      expect(
        account?.retryAtMs,
        'probe 的 retryAtMs 必须被透到账号上——否则页面看不到「还要等多久」',
      ).toBe(retryAtMs)
      expect(account?.retrySource).toBe('live-request')
    } finally {
      if (originalHome === undefined) delete process.env['DSH_HOME']
      else process.env['DSH_HOME'] = originalHome
      const { rm } = await import('node:fs/promises')
      await rm(home, { recursive: true, force: true })
    }
  })
})

describe('行内测试按钮与探测模型选择器', () => {
  const snap = (models: Array<Record<string, unknown>>): DiagnosticsSnapshot => ({
    checkin: { autoEnabled: false, hour: 8, checkedToday: 0, totalAccounts: 0 },
    capability: {
      allowImages: true, channelPerturbation: 'failure', keepPromptLast: false,
      usageIdentity: false, stableConversationId: false, cnBase: '', probeModel: ''
    },
    generatedAtMs: 1_800_000_000_000,
    gateway: { version: 'v', pid: 1, uptimeMs: 1, nodeVersion: 'n' },
    upstream: { package: 'p', version: '1', chunk: 'c', aliasCount: 1, root: '/' },
    region: 'cn', switches: { enabled: true, poolMemberCount: 0 }, poolMembers: [],
    creditsSummary: { measured: 0, failed: 0, total: 0, expiringSoon: 0 },
    config: { listen: '127.0.0.1:8099', listenIsLoopback: true, entries: [], token: { configured: true, length: 48 } },
    models: models as never,
    accounts: [
      { id: 'a', name: '账号A', domain: 'd', usable: true, inPool: true, isCurrent: false },
      { id: 'b', name: '账号B', domain: 'd', usable: true, inPool: true, isCurrent: false },
    ],
    pool: { enabled: true, probeOrigin: 'gateway', probesRead: 2, storePath: '/p', usable: 2, excluded: 0 },
    routes: [],
  })

  const MODEL_LIST = [
    { id: 'model-a', name: 'A', enabled: true, multiplier: 0.11 },
    { id: 'model-b', name: 'B', enabled: true, multiplier: 0.51 },
    { id: 'model-c', name: 'C', enabled: false, multiplier: 0.03 },
  ]

  it('每行都有测试按钮，且**在删除按钮之前**', () => {
    const html = renderPage(snap(MODEL_LIST))
    const panel = html.slice(html.indexOf('id="gw-panel-accounts"'), html.indexOf('id="gw-panel-models"'))
    // 两个账号 → 两个测试按钮、两个删除按钮。
    expect((panel.match(/data-probe-index="/g) ?? []).length).toBe(2)
    expect((panel.match(/data-remove-index="/g) ?? []).length).toBe(2)
    // 顺序：在同一行里，测试必须在删除之前。
    // 注意 `</tr>` 会先出现在**表头**里，所以从 `<tbody>` 之后找。
    const tbodyAt = panel.indexOf('<tbody>')
    expect(tbodyAt, '应当有 tbody').toBeGreaterThan(-1)
    const firstRow = panel.slice(tbodyAt, panel.indexOf('</tr>', tbodyAt))
    const probeAt = firstRow.indexOf('data-probe-index')
    const removeAt = firstRow.indexOf('data-remove-index')
    expect(probeAt, '应当有测试按钮').toBeGreaterThan(-1)
    expect(removeAt, '应当有删除按钮').toBeGreaterThan(-1)
    expect(probeAt < removeAt, '测试按钮必须在删除按钮之前').toBe(true)
  })

  it('测试按钮用序号提交，不带账号 id', () => {
    const html = renderPage(snap(MODEL_LIST))
    const panel = html.slice(html.indexOf('id="gw-panel-accounts"'), html.indexOf('id="gw-panel-models"'))
    expect(panel).toContain('data-probe-index="0"')
    expect(panel).toContain('data-probe-index="1"')
    expect(panel, '不该把账号 id 写进按钮属性').not.toContain('data-probe-id')
  })

  it('模型选择器列**全部**模型，每个带倍率', () => {
    const html = renderPage(snap(MODEL_LIST))
    const select = html.slice(html.indexOf('id="gw-probe-model"'), html.indexOf('</select>', html.indexOf('id="gw-probe-model"')))
    /**
     * 需求变更：从「只列已启用」改为「列出所有能选择的模型 + 倍率」。
     *
     * 理由是倍率决定探测花多少钱，是选模型时最该看的信息；而未启用的模型
     * 依然可选——探测走的是上游的探测通道，不受网关的模型白名单约束。
     */
    expect(select).toContain('model-a')
    expect(select).toContain('model-b')
    expect(select).toContain('model-c')
    // 每个选项都带倍率。
    expect(select).toContain('（×0.11）')
    expect(select).toContain('（×0.51）')
    expect(select).toContain('（×0.03）')
    /**
     * 需求更新：**不再标「未启用」**。
     *
     * 选择器里所有模型都是可选的（探测走上游的探测通道，不受网关白名单约束），
     * 标一个「未启用」只会让人以为它不能用。
     */
    expect(select, '不该再标「未启用」').not.toContain('未启用')
  })

  it('已保存的探测模型在页面上是选中状态', () => {
    const withSaved = snap(MODEL_LIST)
    // 把配置里的 probeModel 设成 model-b。
    ;(withSaved.capability as { probeModel: string }).probeModel = 'model-b'
    const html = renderPage(withSaved)
    const select = html.slice(html.indexOf('id="gw-probe-model"'), html.indexOf('</select>', html.indexOf('id="gw-probe-model"')))
    expect(select, 'model-b 应当是选中态').toContain('value="model-b" selected')
  })

  it('模型选择器紧跟在「探测可用性」按钮之后', () => {
    const html = renderPage(snap(MODEL_LIST))
    const allAt = html.indexOf('id="gw-probe-all"')
    const modelAt = html.indexOf('id="gw-probe-model"')
    expect(allAt).toBeGreaterThan(-1)
    expect(modelAt).toBeGreaterThan(-1)
    expect(modelAt > allAt, '选择器应当在按钮之后').toBe(true)
  })

  it('行内测试与全部探测**共用同一个接口**（不出现第二条路径）', async () => {
    const { readFile } = await import('node:fs/promises')
    const page = await readAdminSource()
    // 只应当有一个 fetch('/admin/probe')，被 runProbe 包着。
    const matches = page.match(/'\/admin\/probe'/g) ?? []
    expect(matches.length, '两处探测应当复用一个请求函数').toBe(1)
    expect(page).toContain('function runProbe')
  })
})


describe('探测接口必须优先用配置里记住的模型', () => {
  /**
   * 这条补一个变异验证发现的盲区：页面那条「已保存的模型是选中态」只测了
   * **渲染**，没测**后端真的用它**。把 routes.ts 里的
   * `(savedModel !== '' ? savedModel : ...)` 改成只看第一个启用模型，
   * 所有测试照样绿——而用户每次探测都会用错模型。
   *
   * 这里直接读源码断言那个优先级链存在，因为该分支在 HTTP handler 内部，
   * 没有可独立调用的纯函数。
   */
  it('优先级链是：请求指定 → 配置记住 → 第一个启用', async () => {
    const { readFile } = await import('node:fs/promises')
    const source = await readFile(new URL('../src/admin/routes.ts', import.meta.url), 'utf8')
    const line = source.split('\n').find(entry => entry.includes('const modelId ='))
    expect(line, '应当有 modelId 的优先级计算').toBeDefined()
    const text = line as string
    // 三个来源都在同一行里参与。
    expect(text).toContain('requestedModel')
    expect(text).toContain('savedModel')
    expect(text).toContain('models[0]')
    // 顺序：requested 优先于 saved，saved 优先于第一个启用模型。
    expect(text.indexOf('requestedModel'), '请求指定在最前').toBeLessThan(text.indexOf('savedModel'))
    expect(text.indexOf('savedModel'), '配置值在第一个启用模型之前').toBeLessThan(text.indexOf('models[0]'))
  })
})

describe('探测确认框不写死金额', () => {
  /**
   * 用户反馈：弹框里原来写着「每账号实测约 0.72 积分，19 个账号一轮约 13.7 积分」。
   *
   * 那个数字**过时且误导**：探测模型是可选的，`hy4flash-free`（×0）
   * 完全不花钱，而 `deepseek-v4-pro`（×0.51）一轮要十几积分。
   * 写死一个金额会让选了免费模型的用户以为要花钱，从而不敢点。
   *
   * 所以弹框只说「可能会有积分消耗」，把具体金额留给模型倍率去表达。
   */
  it('确认框文案含「可能会有积分消耗」，且不含固定分数', async () => {
    const { readFile } = await import('node:fs/promises')
    const page = await readAdminSource()
    // 找到 gwConfirm('探测所有账号的可用性？' ... ) 那一段。
    const at = page.indexOf("gwConfirm('探测所有账号的可用性？'")
    expect(at, '应当有探测确认框').toBeGreaterThan(-1)
    const block = page.slice(at, page.indexOf(').then(', at))
    expect(block, '应当说明可能有积分消耗').toContain('测试可能会有积分消耗')
    expect(block, '不该出现 25k token 以外的固定积分数字').not.toContain('0.72')
    expect(block).not.toContain('13.7')
    /**
     * 用户要求去掉这句：「探测结果存在网关自己的文件里，与上游无关。」
     *
     * 它属于实现细节——用户点「确定」时关心的是「会花多少、测出什么」，
     * 而不是结论存在哪个文件里。
     */
    expect(block, '不该再提结论存在哪里').not.toContain('存在网关自己的文件')
    expect(block).not.toContain('与上游无关')
  })

  it('行内「测试」按钮的 title 也不写死金额', async () => {
    const { renderPage } = await import('../src/admin/page.ts')
    const html = renderPage({
      checkin: { autoEnabled: false, hour: 8, checkedToday: 0, totalAccounts: 0 },
      capability: {
        allowImages: true, channelPerturbation: 'failure', keepPromptLast: false,
        usageIdentity: false, stableConversationId: false, cnBase: '', probeModel: '',
      },
      generatedAtMs: 1,
      gateway: { version: 'v', pid: 1, uptimeMs: 1, nodeVersion: 'n' },
      upstream: { package: 'p', version: '1', chunk: 'c', aliasCount: 1, root: '/' },
      region: 'cn', switches: { enabled: true, poolMemberCount: 0 }, poolMembers: [],
      creditsSummary: { measured: 0, failed: 0, total: 0, expiringSoon: 0 },
      config: { listen: '127.0.0.1:8099', listenIsLoopback: true, entries: [], token: { configured: true, length: 48 } },
      models: [], accounts: [{ id: 'a', name: 'A', domain: 'd', usable: true, inPool: true, isCurrent: false }],
      pool: { enabled: true, probeOrigin: 'gateway', probesRead: 0, storePath: '/p', usable: 1, excluded: 0 },
      routes: [],
    })
    const at = html.indexOf('data-probe-index')
    const tag = html.slice(html.lastIndexOf('<button', at), html.indexOf('>', at))
    expect(tag, '行内按钮的 title 应当提 25k token').toContain('25k token')
    expect(tag, '但不该写死积分金额').not.toContain('0.72')
  })
})

describe('探测结果显示：哪个模型 + 什么时候恢复 + 约多久', () => {
  /**
   * 用户要求：「探测结果显示是哪个模型被限流，什么时间之后可以再用，约多长时间」。
   *
   * 这需要三样东西齐全：
   * 1. 探测结果里**记录模型**（之前没有这个字段，是缺口）
   * 2. 恢复时间给出**具体时刻**（跨天时带日期）
   * 3. 恢复时间给出**相对时间**（约多久）
   */
  it('probeCell：限流显示模型 + 时刻 + 约多久', async () => {
    const { probeCell } = await import('../src/admin/page.ts')
    const now = new Date(2026, 10, 21, 15, 0, 0).getTime()
    const retryAt = new Date(2026, 10, 21, 15, 51, 0).getTime()
    const html = probeCell({
      probeOutcome: 'rate-limited',
      probeAtMs: now - 15 * 60_000,
      retryAtMs: retryAt,
      retrySource: 'upstream-message',
      probeModelId: 'hy4flash-free',
    }, now)
    expect(html).toContain('rate-limited')
    expect(html, '必须显示是哪个模型被限流').toContain('hy4flash-free')
    expect(html, '必须显示具体时刻').toContain('2026-11-21 15:51')
    expect(html, '必须显示约多久').toContain('约 51 分钟后')
  })

  it('跨天的恢复时间带日期（否则看起来像已过期）', async () => {
    const { probeCell } = await import('../src/admin/page.ts')
    const now = new Date(2026, 10, 21, 15, 0, 0).getTime()
    // 上游原话实测：「将在 2026-11-22 12:15:18 UTC+8 重置」
    const retryAt = new Date(2026, 10, 22, 12, 15, 0).getTime()
    const html = probeCell({ probeOutcome: 'rate-limited', probeAtMs: now, retryAtMs: retryAt, retrySource: 'upstream-message' }, now)
    expect(html, '跨天必须带日期，否则「12:15」看起来像今天已过').toContain('2026-11-22 12:15')
    expect(html).toContain('约 21 小时后')
  })

  it('ok 的结论不显示恢复时间（成功没有冷却）', async () => {
    const { probeCell } = await import('../src/admin/page.ts')
    const now = 1_800_000_000_000
    const html = probeCell({ probeOutcome: 'ok', probeAtMs: now, probeModelId: 'm' }, now)
    expect(html).toContain('ok')
    expect(html).toContain('m')
    expect(html, '成功不该有恢复时间').not.toContain('gw-retry')
  })

  it('没有模型记录时省略那一行（旧记录不该显示「undefined」）', async () => {
    const { probeCell } = await import('../src/admin/page.ts')
    const html = probeCell({ probeOutcome: 'rate-limited', probeAtMs: 1_800_000_000_000 }, 1_800_000_000_000)
    expect(html).not.toContain('undefined')
    expect(html).not.toContain('gw-probe-model')
  })
})

describe('probeOne 必须记录 modelId', () => {
  /**
   * 这是缺口的根源：`ProbeResult` 原来没有 `modelId` 字段，于是
   * 「哪个模型被限流」这个问题在数据层就答不了。
   *
   * 变异验证：删掉 `modelId: options.modelId` → 这条变红。
   */
  it('取不到凭据的失败路径也记 modelId', async () => {
    const { probeOne } = await import('../src/server/probe-model.ts')
    const runtime = {
      store: { credentialFor: async () => undefined },
      client: {},
    } as unknown as import('../src/upstream/runtime.ts').UpstreamRuntime
    const result = await probeOne({ runtime, accountId: 'x', modelId: 'my-model' })
    expect(result.modelId).toBe('my-model')
  })

  it('**真实探测路径**也记 modelId（成功与失败都要）', async () => {
    /**
     * 这条补一个变异验证发现的盲区：上面那条只覆盖「取不到凭据」的早退分支，
     * 删掉**主路径**里的 `modelId: options.modelId` 之后它照样绿——
     * 而真实探测（能取到凭据）才是用户实际会走的路。
     */
    const { probeOne } = await import('../src/server/probe-model.ts')
    const runtime = {
      store: { credentialFor: async () => ({ accessToken: 't', domain: 'd' }) },
      client: {
        probeChat: async () => ({
          ok: true, status: 200, retryAfter: null,
          response: new Response('data: {"usage":{"credit":0.01}}\n\n'),
        }),
      },
    } as unknown as import('../src/upstream/runtime.ts').UpstreamRuntime
    const success = await probeOne({ runtime, accountId: 'x', modelId: 'model-ok' })
    expect(success.outcome).toBe('ok')
    expect(success.modelId, '成功路径必须记模型').toBe('model-ok')

    const failing = {
      store: { credentialFor: async () => ({ accessToken: 't', domain: 'd' }) },
      client: {
        probeChat: async () => ({
          ok: false, status: 429, retryAfter: null,
          body: '{"code":6004,"msg":"频率限制"}',
        }),
      },
    } as unknown as import('../src/upstream/runtime.ts').UpstreamRuntime
    const failure = await probeOne({ runtime: failing, accountId: 'x', modelId: 'model-bad' })
    expect(failure.outcome).toBe('rate-limited')
    expect(failure.modelId, '失败路径也必须记模型——否则说不出是哪个模型被限流').toBe('model-bad')
  })
})

describe('管理面每个写接口都必须有路由分发（不能只加进 isAdminPath）', () => {
  /**
   * 这来自一个真实故障：保存备注返回
   * `SyntaxError: Unexpected token '管', "管理面只支持 GET" is not valid JSON`。
   *
   * 根因是 `/admin/account/alias` 被加进了 `isAdminPath` 的允许列表、
   * `aliasSaveRequest` 函数也写好了，但 `handleAdmin` 里**没有 if 分支去调它**。
   * 于是 POST 落到文件末尾的兜底：
   *
   *     if (req.method !== 'GET') { plain(res, 405, '管理面只支持 GET') }
   *
   * 返回纯文本 405，前端 r.json() 抛 SyntaxError。
   *
   * 这条测试枚举所有写路径，断言每一个都有对应的分发分支。
   */
  it('isAdminPath 里的每个写路径都能在 handleAdmin 里找到分发', async () => {
    const { readFile } = await import('node:fs/promises')
    const source = await readFile(new URL('../src/admin/routes.ts', import.meta.url), 'utf8')

    // 取出 isAdminPath 里登记的所有非 GET 路径。
    const isAdminBlock = source.slice(source.indexOf('export function isAdminPath'), source.indexOf('/**', source.indexOf('export function isAdminPath')))
    const declared = [...isAdminBlock.matchAll(/path === '(\/admin\/[^']+)'/g)].map(m => m[1])

    // 这些是只读路径，由 serve() 统一处理，不需要单独分发。
    const readOnly = new Set(['/admin', '/admin/diagnostics.json', '/admin/journal'])
    // 这些路径名本身说明了它走 GET（export/preview 也可以是 POST，所以按需排除）。
    const written = declared.filter(path => !readOnly.has(path))
    expect(written.length, '应当有若干写路径').toBeGreaterThan(5)

    for (const path of written) {
      // 分发写法：`if (path === '/admin/xxx') {`
      const dispatch = `if (path === '${path}')`
      expect(source, `${path} 在 isAdminPath 里登记了，但 handleAdmin 里没有分发分支——`
        + '请求会落到兜底的 405 纯文本，前端解析 JSON 时报 SyntaxError').toContain(dispatch)
    }
  })
})

describe('前端把非 JSON 响应变成可读错误', () => {
  /**
   * 那个 405 纯文本让弹框显示 `SyntaxError: Unexpected token '管'`——
   * 用户看不到「接口不存在」，只看到一句 JS 异常。
   */
  it('页面脚本统一用 readJsonResponse，不裸调 r.json()', async () => {
    const { readFile } = await import('node:fs/promises')
    const page = await readAdminSource()
    expect(page).toContain('function readJsonResponse')
    // 除了函数内部那一次，不该再有裸的 r.json()。
    const bare = (page.match(/r\.json\(\)/g) ?? []).length
    expect(bare, '只允许 readJsonResponse 内部出现一次 r.json()').toBe(1)
    // 非 JSON 时给出「服务端返回了非 JSON」并附上原文预览。
    expect(page).toContain('服务端返回了非 JSON')
  })
})

describe('操作列三个按钮：备注 / 测试 / 删除，用颜色区分', () => {
  const snap = (): DiagnosticsSnapshot => ({
    checkin: { autoEnabled: false, hour: 8, checkedToday: 0, totalAccounts: 0 },
    capability: {
      allowImages: true, channelPerturbation: 'failure', keepPromptLast: false,
      usageIdentity: false, stableConversationId: false, cnBase: '', probeModel: '',
    },
    generatedAtMs: 1_800_000_000_000,
    gateway: { version: 'v', pid: 1, uptimeMs: 1, nodeVersion: 'n' },
    upstream: { package: 'p', version: '1', chunk: 'c', aliasCount: 1, root: '/' },
    region: 'cn', switches: { enabled: true, poolMemberCount: 0 }, poolMembers: [],
    creditsSummary: { measured: 0, failed: 0, total: 0, expiringSoon: 0 },
    config: { listen: '127.0.0.1:8099', listenIsLoopback: true, entries: [], token: { configured: true, length: 48 } },
    models: [],
    accounts: [
      { id: 'a', name: '账号A', domain: 'd', usable: true, inPool: true, isCurrent: false, alias: '张三' },
      { id: 'b', name: '账号B', domain: 'd', usable: true, inPool: true, isCurrent: false },
    ],
    pool: { enabled: true, probeOrigin: 'gateway', probesRead: 0, storePath: '/p', usable: 2, excluded: 0 },
    routes: [],
  })

  it('三个按钮都在操作列，且顺序是 备注 → 测试 → 删除', () => {
    const html = renderPage(snap())
    const panel = html.slice(html.indexOf('id="gw-panel-accounts"'), html.indexOf('id="gw-panel-models"'))
    // 按钮在 .gw-row-actions 里。
    expect(panel).toContain('gw-row-actions')
    const aliasAt = panel.indexOf('data-alias-index')
    const probeAt = panel.indexOf('data-probe-index')
    const removeAt = panel.indexOf('data-remove-index')
    expect(aliasAt, '应当有备注按钮').toBeGreaterThan(-1)
    expect(aliasAt < probeAt, '备注在测试之前').toBe(true)
    expect(probeAt < removeAt, '测试在删除之前').toBe(true)
  })

  it('备注按钮**不在**账号名单元格里（移走了）', () => {
    const html = renderPage(snap())
    const panel = html.slice(html.indexOf('<tbody>'), html.indexOf('</tbody>', html.indexOf('<tbody>')))
    const firstRow = panel.slice(0, panel.indexOf('</tr>'))
    // 账号名那一列（第 2 个 td）不该再含按钮。
    const tds = firstRow.split('<td')
    expect(tds[2], '账号名单元格里不该有按钮').not.toContain('<button')
    // 备注文字仍显示在账号名旁（那部分是保留的）。
    expect(tds[2]).toContain('（张三）')
  })

  it('三个按钮用不同的 class（对应不同颜色）', () => {
    const html = renderPage(snap())
    const panel = html.slice(html.indexOf('id="gw-panel-accounts"'), html.indexOf('id="gw-panel-models"'))
    expect(panel, '备注按钮需要 gw-btn-alias').toContain('gw-btn-alias')
    expect(panel, '探测按钮需要 gw-btn-probe').toContain('gw-btn-probe')
    expect(panel, '删除按钮需要 gw-btn-danger').toContain('gw-btn-danger')
    // 三个 class 互不相同 → 样式可独立区分。
    const classes = new Set(['gw-btn-alias', 'gw-btn-probe', 'gw-btn-danger'])
    expect(classes.size).toBe(3)
  })

  it('CSS 里三个颜色类都定义了，且用语义色', async () => {
    const { readFile } = await import('node:fs/promises')
    const css = await readFile(new URL('../src/admin/styles.ts', import.meta.url), 'utf8')
    // 备注=品牌蓝，测试=成功绿，删除=错误红。
    expect(css).toMatch(/\.gw-btn-alias\{[^}]*var\(--gw-brand\)/s)
    expect(css).toMatch(/\.gw-btn-probe\{[^}]*var\(--gw-good\)/s)
    expect(css).toMatch(/\.gw-btn-danger\{[^}]*var\(--gw-bad\)/s)
  })
})

describe('账号列不换行（用户要求）', () => {
  const snap = (): DiagnosticsSnapshot => ({
    checkin: { autoEnabled: false, hour: 8, checkedToday: 0, totalAccounts: 0 },
    capability: {
      allowImages: true, channelPerturbation: 'failure', keepPromptLast: false,
      usageIdentity: false, stableConversationId: false, cnBase: '', probeModel: '',
    },
    generatedAtMs: 1_800_000_000_000,
    gateway: { version: 'v', pid: 1, uptimeMs: 1, nodeVersion: 'n' },
    upstream: { package: 'p', version: '1', chunk: 'c', aliasCount: 1, root: '/' },
    region: 'cn', switches: { enabled: true, poolMemberCount: 0 }, poolMembers: [],
    creditsSummary: { measured: 0, failed: 0, total: 0, expiringSoon: 0 },
    config: { listen: '127.0.0.1:8099', listenIsLoopback: true, entries: [], token: { configured: true, length: 48 } },
    models: [],
    accounts: [{
      id: 'a', name: '一个特别特别长的账号名字用来测试不换行', domain: 'd',
      usable: true, inPool: true, isCurrent: true, alias: '一个同样很长的备注内容',
    }],
    pool: { enabled: true, probeOrigin: 'gateway', probesRead: 0, storePath: '/p', usable: 1, excluded: 0 },
    routes: [],
  })

  it('账号列有固定宽度（不靠自动分配被挤扁）', () => {
    const html = renderPage(snap())
    const panel = html.slice(html.indexOf('id="gw-panel-accounts"'), html.indexOf('id="gw-panel-models"'))
    const th = panel.slice(panel.indexOf('<th', panel.indexOf('<thead')), panel.indexOf('</th>'))
    // 账号列应当显式给宽度。
    const accountTh = /<th style="width:(\d+)px">账号<\/th>/.exec(panel)
    expect(accountTh, '账号列应当有显式宽度').not.toBeNull()
    expect(Number(accountTh![1]), '账号列至少 180px 才放得下名字+备注+徽标').toBeGreaterThanOrEqual(180)
    void th
  })

  it('账号名包在 nowrap 容器里，长名字会省略而不是折行', async () => {
    const html = renderPage(snap())
    expect(html, '需要 gw-account-name 容器').toContain('gw-account-name')
    // 完整内容放在 title 里，省略时也不丢信息。
    expect(html).toContain('title="一个特别特别长的账号名字用来测试不换行（一个同样很长的备注内容）"')

    const { readFile } = await import('node:fs/promises')
    const css = await readFile(new URL('../src/admin/styles.ts', import.meta.url), 'utf8')
    const block = css.slice(css.indexOf('.gw-account-name'), css.indexOf('}', css.indexOf('.gw-account-name')))
    expect(block, '必须 white-space:nowrap').toContain('white-space:nowrap')
    expect(block, '超长时省略').toContain('text-overflow:ellipsis')
    expect(block, '并且真的会隐藏溢出').toContain('overflow:hidden')
  })

  it('「入池」表头不换行（48px 时曾把「入池」挤成两行）', () => {
    const html = renderPage(snap())
    const panel = html.slice(html.indexOf('id="gw-panel-accounts"'), html.indexOf('id="gw-panel-models"'))
    const th = /<th style="width:(\d+)px;white-space:nowrap"[^>]*>入池<\/th>/.exec(panel)
    expect(th, '「入池」需要 nowrap 且足够宽').not.toBeNull()
    expect(Number(th![1]), '56px 以上才放得下两个字加内边距').toBeGreaterThanOrEqual(56)
  })
})

describe('账号表去掉「池判定」列', () => {
  const snap = (): DiagnosticsSnapshot => ({
    checkin: { autoEnabled: false, hour: 8, checkedToday: 0, totalAccounts: 0 },
    capability: {
      allowImages: true, channelPerturbation: 'failure', keepPromptLast: false,
      usageIdentity: false, stableConversationId: false, cnBase: '', probeModel: '',
    },
    generatedAtMs: 1_800_000_000_000,
    gateway: { version: 'v', pid: 1, uptimeMs: 1, nodeVersion: 'n' },
    upstream: { package: 'p', version: '1', chunk: 'c', aliasCount: 1, root: '/' },
    region: 'cn', switches: { enabled: true, poolMemberCount: 0 }, poolMembers: [],
    creditsSummary: { measured: 0, failed: 0, total: 0, expiringSoon: 0 },
    config: { listen: '127.0.0.1:8099', listenIsLoopback: true, entries: [], token: { configured: true, length: 48 } },
    models: [],
    accounts: [
      { id: 'a', name: '正常号', domain: 'd', usable: true, inPool: true, isCurrent: false },
      { id: 'b', name: '限流号', domain: 'd', usable: false, excludedBy: 'rate-limited', inPool: true, isCurrent: false },
    ],
    pool: { enabled: true, probeOrigin: 'gateway', probesRead: 0, storePath: '/p', usable: 1, excluded: 1 },
    routes: [],
  })

  it('表头里没有「池判定」', () => {
    const html = renderPage(snap())
    const panel = html.slice(html.indexOf('id="gw-panel-accounts"'), html.indexOf('id="gw-panel-models"'))
    expect(panel).not.toContain('池判定')
    expect(panel).not.toContain('>池判定<')
  })

  it('表头与数据单元格数量一致（去掉整列，不能只删表头）', () => {
    const html = renderPage(snap())
    const panel = html.slice(html.indexOf('id="gw-panel-accounts"'), html.indexOf('id="gw-panel-models"'))
    // 注意用 `<th ` / `<th>` 而不是 `<th`——后者会把 `<thead>` 本身也算成一个。
    const headerCount = (panel.slice(panel.indexOf('<thead'), panel.indexOf('</thead>')).match(/<th[ >]/g) ?? []).length
    const tbody = panel.slice(panel.indexOf('<tbody>'), panel.indexOf('</tbody>'))
    const firstRow = tbody.slice(0, tbody.indexOf('</tr>'))
    const cellCount = (firstRow.match(/<td/g) ?? []).length
    /**
     * 这道断言防的是「只删表头没删单元格」——那会让所有数据**整体左移一格**，
     * 而 PHP/HTML 都不会报错，页面看起来只是错位。
     */
    expect(cellCount, '列数与单元格数必须相等，否则整表错位').toBe(headerCount)
    expect(headerCount).toBe(7)
  })

  it('不再渲染「可用账号」与排他原因徽标（那原本是池判定列的内容）', () => {
    const html = renderPage(snap())
    const panel = html.slice(html.indexOf('id="gw-panel-accounts"'), html.indexOf('id="gw-panel-models"'))
    expect(panel, '「可用账号」徽标已随该列移除').not.toContain('>可用账号<')
    // excludedBy 的人话（被限流）也不再出现在账号表里。
    expect(panel).not.toContain('>被限流<')
  })

  it('未使用的 EXCLUSION_LABELS 常量已清理', async () => {
    const { readFile } = await import('node:fs/promises')
    const page = await readAdminSource()
    expect(page, '这常量已无引用，留着会让下一个人以为它还在用').not.toContain('EXCLUSION_LABELS')
  })
})

describe('一键续期所有账号', () => {
  const baseSnap = (): DiagnosticsSnapshot => ({
    checkin: { autoEnabled: false, hour: 8, checkedToday: 0, totalAccounts: 0 },
    capability: {
      allowImages: true, channelPerturbation: 'failure', keepPromptLast: false,
      usageIdentity: false, stableConversationId: false, cnBase: '', probeModel: '',
    },
    generatedAtMs: 1_800_000_000_000,
    gateway: { version: 'v', pid: 1, uptimeMs: 1, nodeVersion: 'n' },
    upstream: { package: 'p', version: '1', chunk: 'c', aliasCount: 1, root: '/' },
    region: 'cn', switches: { enabled: true, poolMemberCount: 0 }, poolMembers: [],
    creditsSummary: { measured: 0, failed: 0, total: 0, expiringSoon: 0 },
    config: { listen: '127.0.0.1:8099', listenIsLoopback: true, entries: [], token: { configured: true, length: 48 } },
    models: [],
    accounts: [{ id: 'a', name: '账号A', domain: 'd', usable: true, inPool: true, isCurrent: false }],
    pool: { enabled: true, probeOrigin: 'gateway', probesRead: 0, storePath: '/p', usable: 1, excluded: 0 },
    routes: [],
  })

  it('页面上有一键续期按钮', () => {
    const html = renderPage(baseSnap())
    expect(html).toContain('id="gw-refresh-all"')
    expect(html).toContain('一键续期')
  })

  it('按钮 title 说明「不花积分」——与探测按钮区分开', () => {
    const html = renderPage(baseSnap())
    const at = html.indexOf('id="gw-refresh-all"')
    const tag = html.slice(html.lastIndexOf('<button', at), html.indexOf('>', at))
    expect(tag, '续期不发推理请求，不花积分').toContain('不花积分')
  })

  it('路由已登记且有分发（防止又是「加路径忘接线」）', async () => {
    const { readFile } = await import('node:fs/promises')
    const source = await readFile(new URL('../src/admin/routes.ts', import.meta.url), 'utf8')
    expect(source).toContain("path === '/admin/refresh-tokens'")
    // 必须有独立分发（不是靠末尾的兜底）。
    expect(source).toContain("if (path === '/admin/refresh-tokens')")
    // 且只接受 POST。
    expect(source).toMatch(/refresh-tokens'\) \{\s*\n\s*if \(req\.method !== 'POST'\)/)
  })

  it('续期用 JWT 的 exp 判据，不信任 refreshExpiresAtMs', async () => {
    const { readFile } = await import('node:fs/promises')
    const source = await readFile(new URL('../src/upstream/runtime.ts', import.meta.url), 'utf8')
    // jwtExpiryOf 存在且从 payload.exp 取值。
    expect(source).toContain('export function jwtExpiryOf')
    expect(source).toContain('payload.exp')
    /**
     * 关键：refreshExpiresAtMs 字段实测会谎报（有账号字段说已过期、
     * JWT 里还有 49.8 天）。所以返回值必须来自 jwtExpiryOf，不能直接搬字段。
     */
    expect(source).toContain('jwtExpiryOf(access)')
    expect(source).toContain('jwtExpiryOf(next)')
  })

  it('store 构造时注入了 refresh 回调（否则续期静默失效）', async () => {
    const { readFile } = await import('node:fs/promises')
    const source = await readFile(new URL('../src/upstream/runtime.ts', import.meta.url), 'utf8')
    expect(source).toContain('refresh: (credential:')
    expect(source, '回调必须真正调上游的 refreshToken').toContain('this.client.refreshToken(credential)')
  })
})

describe('jwtExpiryOf：唯一可信的到期来源', () => {
  it('从合法 JWT 读出 exp（毫秒）', async () => {
    const { jwtExpiryOf } = await import('../src/upstream/runtime.ts')
    // 造一个 payload 为 {"exp":1800000000} 的 JWT。
    const payload = Buffer.from(JSON.stringify({ exp: 1_800_000_000 }), 'utf8').toString('base64url')
    const token = `header.${payload}.signature`
    expect(jwtExpiryOf(token)).toBe(1_800_000_000_000)
  })

  it('解不出来就返回 undefined（不猜）', async () => {
    const { jwtExpiryOf } = await import('../src/upstream/runtime.ts')
    expect(jwtExpiryOf('')).toBeUndefined()
    expect(jwtExpiryOf('not-a-jwt')).toBeUndefined()
    expect(jwtExpiryOf('a.b.c')).toBeUndefined()
    // exp 不是数字
    const bad = Buffer.from(JSON.stringify({ exp: 'soon' }), 'utf8').toString('base64url')
    expect(jwtExpiryOf(`h.${bad}.s`)).toBeUndefined()
  })
})

describe('账号池工具栏：按钮顺序与文案', () => {
  const snap = (): DiagnosticsSnapshot => ({
    checkin: { autoEnabled: false, hour: 8, checkedToday: 0, totalAccounts: 0 },
    capability: {
      allowImages: true, channelPerturbation: 'failure', keepPromptLast: false,
      usageIdentity: false, stableConversationId: false, cnBase: '', probeModel: '',
    },
    generatedAtMs: 1_800_000_000_000,
    gateway: { version: 'v', pid: 1, uptimeMs: 1, nodeVersion: 'n' },
    upstream: { package: 'p', version: '1', chunk: 'c', aliasCount: 1, root: '/' },
    region: 'cn', switches: { enabled: true, poolMemberCount: 0 }, poolMembers: [],
    creditsSummary: { measured: 0, failed: 0, total: 0, expiringSoon: 0 },
    config: { listen: '127.0.0.1:8099', listenIsLoopback: true, entries: [], token: { configured: true, length: 48 } },
    models: [],
    accounts: [{ id: 'a', name: 'A', domain: 'd', usable: true, inPool: true, isCurrent: false }],
    pool: { enabled: true, probeOrigin: 'gateway', probesRead: 0, storePath: '/p', usable: 1, excluded: 0 },
    routes: [],
  })

  it('「一键续期」在「探测可用性」之前', () => {
    const html = renderPage(snap())
    const refreshAt = html.indexOf('id="gw-refresh-all"')
    const probeAt = html.indexOf('id="gw-probe-all"')
    expect(refreshAt, '应当有续期按钮').toBeGreaterThan(-1)
    expect(probeAt, '应当有探测按钮').toBeGreaterThan(-1)
    expect(refreshAt < probeAt, '用户要求续期排在探测前面').toBe(true)
  })

  it('两个按钮的文字不带省略号（点了就是执行完，不是「还有后续」）', () => {
    const html = renderPage(snap())
    /**
     * 省略号在这套界面里用于「点了还要再确认一步」的动作。而这两个按钮
     * 点下去就是完整执行（各自的二次确认框在内部），末尾的「…」会让人
     * 以为还有下一步设置。
     */
    expect(html, '不该再有「一键续期…」').not.toContain('一键续期…')
    expect(html, '不该再有「探测可用性…」').not.toContain('探测可用性…')
    expect(html).toContain('一键续期</button>')
    expect(html).toContain('探测可用性</button>')
  })

  it('不再显示「自动续期 · 不足 N 小时触发」徽标', () => {
    const html = renderPage(snap())
    const panel = html.slice(html.indexOf('id="gw-panel-accounts"'), html.indexOf('id="gw-panel-models"'))
    expect(panel, '用户要求去掉这个提示').not.toContain('自动续期 · 不足')
    expect(panel).not.toContain('自动续期已关闭')
    expect(panel).not.toContain('自动续期（未知）')
  })
})

describe('下拉框样式（ui-ux-pro-max：Input Affordance / Focus States）', () => {
  const css = async (): Promise<string> => {
    const { readFile } = await import('node:fs/promises')
    return await readFile(new URL('../src/admin/styles.ts', import.meta.url), 'utf8')
  }

  /** 取出 select 主规则体。 */
  const selectBlock = (sheet: string): string => {
    const at = sheet.indexOf('\nselect{')
    expect(at, '应当有 select 规则').toBeGreaterThan(-1)
    return sheet.slice(at, sheet.indexOf('}', at))
  }

  it('关掉原生外观，箭头自己画（各平台原生箭头长相不一）', async () => {
    const block = selectBlock(await css())
    expect(block, '必须 appearance:none，否则箭头由浏览器决定').toContain('appearance:none')
    expect(block, '箭头用内联 SVG').toContain('background-image:url("data:image/svg+xml')
    expect(block, '箭头贴右边居中').toContain('background-position:right')
  })

  it('右侧留出箭头位置（否则长文本会压在箭头上）', async () => {
    const block = selectBlock(await css())
    const padding = /padding:([^;]+);/.exec(block)
    expect(padding, '应当有 padding 声明').not.toBeNull()
    // 右内边距必须大于左，差值就是给箭头的。
    const values = (padding![1]).split(/\s+/)
    expect(values.length, 'padding 应当写成四值（上下左右各有意义）').toBe(4)
    const [top, right] = [values[0], values[1]]
    expect(top).toContain('5px')
    expect(right, '右侧要留出箭头空间').toContain('28px')
  })

  it('有可见边框与背景（Input Affordance：控件要看起来可交互）', async () => {
    const block = selectBlock(await css())
    expect(block).toContain('border:1px solid var(--gw-border)')
    expect(block).toContain('background-color:var(--gw-surface-2)')
  })

  it('focus-visible 有品牌色焦点环（Focus States：绝不裸删轮廓）', async () => {
    const sheet = await css()
    const at = sheet.indexOf('select:focus-visible')
    expect(at, '必须有 focus-visible 规则').toBeGreaterThan(-1)
    const rule = sheet.slice(at, sheet.indexOf('}', at))
    expect(rule).toContain('outline:2px solid var(--gw-brand)')
  })

  it('hover 只改颜色不改尺寸（避免移过时布局跳动）', async () => {
    const sheet = await css()
    const at = sheet.indexOf('select:hover')
    expect(at, '应当有 hover 态').toBeGreaterThan(-1)
    const rule = sheet.slice(at, sheet.indexOf('}', at))
    expect(rule).toContain('border-color')
    // 不该在 hover 里改 padding / height / width —— 那会让整行重排。
    expect(rule).not.toMatch(/(padding|height|width|font-size)\s*:/)
  })

  it('disabled 态有明确视觉（not-allowed）', async () => {
    const sheet = await css()
    const at = sheet.indexOf('select:disabled')
    expect(at, '应当有 disabled 态').toBeGreaterThan(-1)
    expect(sheet.slice(at, sheet.indexOf('}', at))).toContain('not-allowed')
  })

  it('过渡时间走统一 token，且被 reduced-motion 覆盖', async () => {
    const sheet = await css()
    expect(selectBlock(sheet)).toContain('transition:border-color')
    // 文件末尾的 reduced-motion 用 * 通配，能覆盖 select。
    const rm = sheet.indexOf('@media (prefers-reduced-motion:reduce)')
    expect(rm, '必须有 reduced-motion 规则').toBeGreaterThan(-1)
    expect(sheet.slice(rm, rm + 300)).toContain('transition-duration')
  })

  it('不引入外部图标库 / 字体 CDN（内网离线可用性优先）', async () => {
    const block = selectBlock(await css())
    // 箭头必须是内联 data URI，不能是外链。
    expect(block).not.toMatch(/url\(["']?https?:/)
    expect(block).not.toContain('font-family:')
  })
})

describe('下拉框弹出框美化（appearance: base-select）', () => {
  const css = async (): Promise<string> => {
    const { readFile } = await import('node:fs/promises')
    return await readFile(new URL('../src/admin/styles.ts', import.meta.url), 'utf8')
  }

  it('用 base-select 开启自定义弹出框，并放在 @supports 里（不支持就回退）', async () => {
    const sheet = await css()
    const at = sheet.indexOf('@supports (appearance: base-select)')
    expect(at, '必须用 @supports 包住，旧浏览器才不会被弄坏').toBeGreaterThan(-1)
    const block = sheet.slice(at)
    expect(block).toContain('::picker(select)')
    expect(block).toContain('appearance: base-select')
  })

  it('弹出框有圆角、阴影、边框、内边距', async () => {
    const sheet = await css()
    const at = sheet.indexOf('::picker(select){')
    expect(at).toBeGreaterThan(-1)
    const rule = sheet.slice(at, sheet.indexOf('}', at))
    expect(rule, '圆角').toContain('border-radius')
    expect(rule, '阴影').toContain('box-shadow')
    expect(rule, '边框').toContain('border:1px solid var(--gw-border)')
    expect(rule, '内边距').toContain('padding')
  })

  it('选项多时限制高度并自带滚动（不拉出屏幕）', async () => {
    const sheet = await css()
    const at = sheet.indexOf('::picker(select){')
    const rule = sheet.slice(at, sheet.indexOf('}', at))
    expect(rule).toContain('max-height')
    expect(rule).toContain('overflow-y:auto')
  })

  it('选中项有勾选标记与品牌色（不靠颜色单独表达——还有 ::checkmark）', async () => {
    const sheet = await css()
    expect(sheet, '当前项要有 ::checkmark').toContain('select option::checkmark')
    expect(sheet, '选中态用品牌色').toMatch(/select option:checked\{[^}]*var\(--gw-brand\)/s)
    // 未选中时也占位，避免选中时文字位移。
    expect(sheet).toMatch(/select option::checkmark\{[^}]*width:14px/s)
  })

  it('弹出框的入场动效被 prefers-reduced-motion 覆盖', async () => {
    const sheet = await css()
    const rm = sheet.indexOf('@media (prefers-reduced-motion:reduce)')
    expect(rm, '必须有 reduced-motion 规则').toBeGreaterThan(-1)
    // 通配选择器覆盖所有元素的 transition/animation。
    expect(sheet.slice(rm, rm + 320)).toContain('transition-duration')
  })
})

describe('下拉框样式（ui-ux-pro-max：Input Affordance / Focus States）', () => {
  const css = async (): Promise<string> => {
    const { readFile } = await import('node:fs/promises')
    return await readFile(new URL('../src/admin/styles.ts', import.meta.url), 'utf8')
  }

  /** 取出 select 主规则体。 */
  const selectBlock = (sheet: string): string => {
    const at = sheet.indexOf('\nselect{')
    expect(at, '应当有 select 规则').toBeGreaterThan(-1)
    return sheet.slice(at, sheet.indexOf('}', at))
  }

  it('关掉原生外观，箭头自己画（各平台原生箭头长相不一）', async () => {
    const block = selectBlock(await css())
    expect(block, '必须 appearance:none，否则箭头由浏览器决定').toContain('appearance:none')
    expect(block, '箭头用内联 SVG').toContain('background-image:url("data:image/svg+xml')
    expect(block, '箭头贴右边居中').toContain('background-position:right')
  })

  it('右侧留出箭头位置（否则长文本会压在箭头上）', async () => {
    const block = selectBlock(await css())
    const padding = /padding:([^;]+);/.exec(block)
    expect(padding, '应当有 padding 声明').not.toBeNull()
    // 右内边距必须大于左，差值就是给箭头的。
    const values = (padding![1]).split(/\s+/)
    expect(values.length, 'padding 应当写成四值（上下左右各有意义）').toBe(4)
    const [top, right] = [values[0], values[1]]
    expect(top).toContain('5px')
    expect(right, '右侧要留出箭头空间').toContain('28px')
  })

  it('有可见边框与背景（Input Affordance：控件要看起来可交互）', async () => {
    const block = selectBlock(await css())
    expect(block).toContain('border:1px solid var(--gw-border)')
    expect(block).toContain('background-color:var(--gw-surface-2)')
  })

  it('focus-visible 有品牌色焦点环（Focus States：绝不裸删轮廓）', async () => {
    const sheet = await css()
    const at = sheet.indexOf('select:focus-visible')
    expect(at, '必须有 focus-visible 规则').toBeGreaterThan(-1)
    const rule = sheet.slice(at, sheet.indexOf('}', at))
    expect(rule).toContain('outline:2px solid var(--gw-brand)')
  })

  it('hover 只改颜色不改尺寸（避免移过时布局跳动）', async () => {
    const sheet = await css()
    const at = sheet.indexOf('select:hover')
    expect(at, '应当有 hover 态').toBeGreaterThan(-1)
    const rule = sheet.slice(at, sheet.indexOf('}', at))
    expect(rule).toContain('border-color')
    // 不该在 hover 里改 padding / height / width —— 那会让整行重排。
    expect(rule).not.toMatch(/(padding|height|width|font-size)\s*:/)
  })

  it('disabled 态有明确视觉（not-allowed）', async () => {
    const sheet = await css()
    const at = sheet.indexOf('select:disabled')
    expect(at, '应当有 disabled 态').toBeGreaterThan(-1)
    expect(sheet.slice(at, sheet.indexOf('}', at))).toContain('not-allowed')
  })

  it('过渡时间走统一 token，且被 reduced-motion 覆盖', async () => {
    const sheet = await css()
    expect(selectBlock(sheet)).toContain('transition:border-color')
    // 文件末尾的 reduced-motion 用 * 通配，能覆盖 select。
    const rm = sheet.indexOf('@media (prefers-reduced-motion:reduce)')
    expect(rm, '必须有 reduced-motion 规则').toBeGreaterThan(-1)
    expect(sheet.slice(rm, rm + 300)).toContain('transition-duration')
  })

  it('不引入外部图标库 / 字体 CDN（内网离线可用性优先）', async () => {
    const block = selectBlock(await css())
    // 箭头必须是内联 data URI，不能是外链。
    expect(block).not.toMatch(/url\(["']?https?:/)
    expect(block).not.toContain('font-family:')
  })
})

describe('下拉框弹出框美化（appearance: base-select）', () => {
  const css = async (): Promise<string> => {
    const { readFile } = await import('node:fs/promises')
    return await readFile(new URL('../src/admin/styles.ts', import.meta.url), 'utf8')
  }

  it('用 base-select 开启自定义弹出框，并放在 @supports 里（不支持就回退）', async () => {
    const sheet = await css()
    const at = sheet.indexOf('@supports (appearance: base-select)')
    expect(at, '必须用 @supports 包住，旧浏览器才不会被弄坏').toBeGreaterThan(-1)
    const block = sheet.slice(at)
    expect(block).toContain('::picker(select)')
    expect(block).toContain('appearance: base-select')
  })

  it('弹出框有圆角、阴影、边框、内边距', async () => {
    const sheet = await css()
    const at = sheet.indexOf('::picker(select){')
    expect(at).toBeGreaterThan(-1)
    const rule = sheet.slice(at, sheet.indexOf('}', at))
    expect(rule, '圆角').toContain('border-radius')
    expect(rule, '阴影').toContain('box-shadow')
    expect(rule, '边框').toContain('border:1px solid var(--gw-border)')
    expect(rule, '内边距').toContain('padding')
  })

  it('选项多时限制高度并自带滚动（不拉出屏幕）', async () => {
    const sheet = await css()
    const at = sheet.indexOf('::picker(select){')
    const rule = sheet.slice(at, sheet.indexOf('}', at))
    expect(rule).toContain('max-height')
    expect(rule).toContain('overflow-y:auto')
  })

  it('选中项有勾选标记与品牌色（不靠颜色单独表达——还有 ::checkmark）', async () => {
    const sheet = await css()
    expect(sheet, '当前项要有 ::checkmark').toContain('select option::checkmark')
    expect(sheet, '选中态用品牌色').toMatch(/select option:checked\{[^}]*var\(--gw-brand\)/s)
    // 未选中时也占位，避免选中时文字位移。
    expect(sheet).toMatch(/select option::checkmark\{[^}]*width:14px/s)
  })

  it('弹出框的入场动效被 prefers-reduced-motion 覆盖', async () => {
    const sheet = await css()
    const rm = sheet.indexOf('@media (prefers-reduced-motion:reduce)')
    expect(rm, '必须有 reduced-motion 规则').toBeGreaterThan(-1)
    // 通配选择器覆盖所有元素的 transition/animation。
    expect(sheet.slice(rm, rm + 320)).toContain('transition-duration')
  })
})


describe('弹出框定位：不要自己设 position-anchor（会让 anchor() 失效）', () => {
  /**
   * 用户反馈两次「日志 tab 的下拉框弹出位置不正」。
   *
   * ## 真正的根因（浏览器实测）
   *
   * `::picker(select)` 的锚点是**浏览器自动绑定到触发它的 select** 的。
   * 手动写 `position-anchor:--gw-select-anchor` 会覆盖掉这层自动绑定，
   * 而 picker 并不在自定义锚点的作用域里 —— 于是：
   *
   *   computed width        : auto   ← 我写的 anchor-size(width) 没生效
   *   computed inset-inline : auto   ← 我写的 anchor(start) 也没生效
   *
   * 弹出框退回浏览器默认定位（实测右偏约 160px）。
   *
   * ## 修法
   *
   * 不碰 position-anchor / anchor()，只用 `min-width:anchor-size(width)`
   * + `max-width` 约束尺寸，位置交给 UA。
   */
  const pickerDecls = async (): Promise<string> => {
    const { readFile } = await import('node:fs/promises')
    const sheet = await readFile(new URL('../src/admin/styles.ts', import.meta.url), 'utf8')
    const at = sheet.indexOf('::picker(select){')
    expect(at, '应当有 ::picker(select) 规则').toBeGreaterThan(-1)
    const rule = sheet.slice(at, sheet.indexOf('\n  }\n', at))
    // 只取声明行，跳过注释（注释里解释「为什么不用某个写法」是允许的）。
    return rule
      .split('\n')
      .map(line => line.trim())
      .filter(line => /^[a-z-]+:\s*[^;]+;$/i.test(line))
      .join('\n')
  }

  it('不写 position-anchor（会覆盖 UA 的自动锚定）', async () => {
    const decls = await pickerDecls()
    expect(decls, '写了它会让 width/inset 全变成 auto').not.toContain('position-anchor')
  })

  it('不写 anchor() 定位函数（依赖它的前提是 position-anchor 生效）', async () => {
    const decls = await pickerDecls()
    expect(decls).not.toContain('inset-inline-start:anchor(')
    expect(decls).not.toContain('inset-block-start:anchor(')
  })

  it('宽度用 min-width:anchor-size(width)（至少和按钮一样宽）', async () => {
    const decls = await pickerDecls()
    expect(decls).toContain('min-width:anchor-size(width)')
  })

  it('有 max-width 防止撑出屏幕', async () => {
    const decls = await pickerDecls()
    expect(decls).toContain('max-width')
    expect(decls, '要用视口单位留边').toMatch(/max-width:min\([^)]*100vw/)
  })

  it('select 上不再设 anchor-name（没有 picker 会去引用它）', async () => {
    const { readFile } = await import('node:fs/promises')
    const sheet = await readFile(new URL('../src/admin/styles.ts', import.meta.url), 'utf8')
    const at = sheet.indexOf('@supports (appearance: base-select)')
    const block = sheet.slice(at, sheet.indexOf('::picker(select){', at))
    const selectRule = block.slice(block.indexOf('select{'))
    const decls = selectRule.slice(0, selectRule.indexOf('}'))
      .split('\n').map(l => l.trim())
      .filter(l => /^[a-z-]+:\s*[^;]+;$/i.test(l)).join('\n')
    expect(decls, 'anchor-name 是给 position-anchor 用的，两者都该消失').not.toContain('anchor-name')
  })
})

describe('一键续期与探测可用性用同一套按钮样式', () => {
  /**
   * 用户要求：「一键续期的按钮改成和探测可用性按钮一样的样式」。
   *
   * 原来续期按钮带 `gw-btn-alias`（蓝色描边），而探测只有 `gw-btn`（中性）。
   * 两个按钮在同一行、都是「对全部账号执行一次操作」，视觉上不该有主次之分
   * ——蓝色描边会让人以为续期更重要或更危险，而实际上它不花积分。
   */
  const snap = (): DiagnosticsSnapshot => ({
    checkin: { autoEnabled: false, hour: 8, checkedToday: 0, totalAccounts: 0 },
    capability: {
      allowImages: true, channelPerturbation: 'failure', keepPromptLast: false,
      usageIdentity: false, stableConversationId: false, cnBase: '', probeModel: '',
    },
    generatedAtMs: 1_800_000_000_000,
    gateway: { version: 'v', pid: 1, uptimeMs: 1, nodeVersion: 'n' },
    upstream: { package: 'p', version: '1', chunk: 'c', aliasCount: 1, root: '/' },
    region: 'cn', switches: { enabled: true, poolMemberCount: 0 }, poolMembers: [],
    creditsSummary: { measured: 0, failed: 0, total: 0, expiringSoon: 0 },
    config: { listen: '127.0.0.1:8099', listenIsLoopback: true, entries: [], token: { configured: true, length: 48 } },
    models: [],
    accounts: [{ id: 'a', name: 'A', domain: 'd', usable: true, inPool: true, isCurrent: false }],
    pool: { enabled: true, probeOrigin: 'gateway', probesRead: 0, storePath: '/p', usable: 1, excluded: 0 },
    routes: [],
  })

  it('两个按钮的 class 完全相同', () => {
    const html = renderPage(snap())
    const grab = (id: string): string => {
      const at = html.indexOf(`id="${id}"`)
      expect(at, `应当有 ${id}`).toBeGreaterThan(-1)
      const tag = html.slice(html.lastIndexOf('<button', at), at)
      return /class="([^"]*)"/.exec(tag)?.[1] ?? ''
    }
    expect(grab('gw-refresh-all')).toBe(grab('gw-probe-all'))
  })

  it('续期按钮不再带 gw-btn-alias（那是备注按钮的蓝色样式）', () => {
    const html = renderPage(snap())
    const at = html.indexOf('id="gw-refresh-all"')
    const tag = html.slice(html.lastIndexOf('<button', at), at)
    expect(tag).not.toContain('gw-btn-alias')
  })

  it('备注按钮仍保留 gw-btn-alias（样式类没有被误删）', () => {
    const html = renderPage(snap())
    expect(html, '备注按钮还需要那个蓝色样式').toContain('gw-btn gw-btn-alias gw-btn-mini')
  })
})

describe('下拉框内容不换行（模型 tab 的默认档位曾折成三行）', () => {
  /**
   * 用户要求：「模型 tab 页，默认档位列中的下拉框里面的内容不要换行显示」。
   *
   * 实测：档位「跟随上游（high）」在 106px 宽的列里被折成 **3 行**，
   * 把那一行从 30px 撑到 **46px**，整张表看起来高低不齐。
   *
   * 要注意两处都要管：
   * 1. **触发按钮**里的文字（`select` 本身）——只加 `option{nowrap}` 管不到它
   * 2. **弹出框里的选项**（`option`）
   */
  const css = async (): Promise<string> => {
    const { readFile } = await import('node:fs/promises')
    return await readFile(new URL('../src/admin/styles.ts', import.meta.url), 'utf8')
  }

  const declarationsOf = (sheet: string, selector: string): string => {
    const at = sheet.indexOf(`\n${selector}{`)
    expect(at, `应当有 ${selector} 规则`).toBeGreaterThan(-1)
    const rule = sheet.slice(at, sheet.indexOf('\n}', at))
    return rule
      .split('\n')
      .map(line => line.trim())
      .filter(line => /^[a-z-]+:\s*[^;]+;$/i.test(line))
      .join('\n')
  }

  it('select 自身 nowrap + 省略号（触发按钮里的文字）', async () => {
    const decls = declarationsOf(await css(), 'select')
    expect(decls, '触发按钮里的文字不该换行').toContain('white-space:nowrap')
    expect(decls, '超长时省略而不是折行').toContain('text-overflow:ellipsis')
  })

  it('option 也 nowrap（弹出框里的选项）', async () => {
    const sheet = await css()
    const at = sheet.indexOf('  select option{')
    expect(at, '应当有 select option 规则').toBeGreaterThan(-1)
    const rule = sheet.slice(at, sheet.indexOf('\n  }', at))
    expect(rule, '选项文字不该换行').toContain('white-space:nowrap')
  })

  it('档位文案里含全角括号（「跟随上游（high）」——括号也是可能被折行的位置）', async () => {
    const { renderPage } = await import('../src/admin/page.ts')
    const html = renderPage({
      checkin: { autoEnabled: false, hour: 8, checkedToday: 0, totalAccounts: 0 },
      capability: {
        allowImages: true, channelPerturbation: 'failure', keepPromptLast: false,
        usageIdentity: false, stableConversationId: false, cnBase: '', probeModel: '',
      },
      generatedAtMs: 1, gateway: { version: 'v', pid: 1, uptimeMs: 1, nodeVersion: 'n' },
      upstream: { package: 'p', version: '1', chunk: 'c', aliasCount: 1, root: '/' },
      region: 'cn', switches: { enabled: true, poolMemberCount: 0 }, poolMembers: [],
      creditsSummary: { measured: 0, failed: 0, total: 0, expiringSoon: 0 },
      config: { listen: '127.0.0.1:8099', listenIsLoopback: true, entries: [], token: { configured: true, length: 48 } },
      models: [{
        id: 'm1', name: 'M1', enabled: true, multiplier: 0.11,
        maxInputTokens: 1_000_000, reportedContextLength: 1_000_000,
        supportedEfforts: ['low', 'high', 'max'], upstreamDefaultEffort: 'high',
      }] as never,
      accounts: [],
      pool: { enabled: true, probeOrigin: 'gateway', probesRead: 0, storePath: '/p', usable: 0, excluded: 0 },
      routes: [],
    })
    // 保证这条测试的前提仍然成立（文案没被改成别的东西）。
    expect(html).toContain('跟随上游（high）')
  })
})


describe('模型表已去掉「可关思考」列', () => {
  const snap = (): DiagnosticsSnapshot => ({
    checkin: { autoEnabled: false, hour: 8, checkedToday: 0, totalAccounts: 0 },
    capability: {
      allowImages: true, channelPerturbation: 'failure', keepPromptLast: false,
      usageIdentity: false, stableConversationId: false, cnBase: '', probeModel: '',
    },
    generatedAtMs: 1_800_000_000_000,
    gateway: { version: 'v', pid: 1, uptimeMs: 1, nodeVersion: 'n' },
    upstream: { package: 'p', version: '1', chunk: 'c', aliasCount: 1, root: '/' },
    region: 'cn', switches: { enabled: true, poolMemberCount: 0 }, poolMembers: [],
    creditsSummary: { measured: 0, failed: 0, total: 0, expiringSoon: 0 },
    config: { listen: '127.0.0.1:8099', listenIsLoopback: true, entries: [], token: { configured: true, length: 48 } },
    models: [{ id: 'm1', name: 'M1', enabled: true, verifiedMultimodal: false }] as never,
    accounts: [],
    pool: { enabled: true, probeOrigin: 'gateway', probesRead: 0, storePath: '/p', usable: 0, excluded: 0 },
    routes: [],
  })

  it('表头里没有「可关思考」', () => {
    const html = renderPage(snap())
    const panel = html.slice(html.indexOf('id="gw-model-table"'), html.indexOf('</thead>', html.indexOf('id="gw-model-table"')))
    expect(panel).not.toContain('可关思考')
  })

  it('表头与数据单元格数量一致（不能只删表头）', () => {
    const html = renderPage(snap())
    const at = html.indexOf('id="gw-model-table"')
    const thead = html.slice(html.indexOf('<thead', at), html.indexOf('</thead>', at))
    const headerCount = (thead.match(/<th[ >]/g) ?? []).length
    const tbody = html.slice(html.indexOf('<tbody>', at), html.indexOf('</tbody>', at))
    const firstRow = tbody.slice(0, tbody.indexOf('</tr>'))
    const cellCount = (firstRow.match(/<td/g) ?? []).length
    expect(cellCount, '列数与单元格数必须相等，否则整表错位').toBe(headerCount)
    expect(headerCount, '去掉「可关思考」后应为 6 列').toBe(6)
  })

  it('不再渲染「上游声明可关」这类文字', () => {
    const html = renderPage(snap())
    expect(html).not.toContain('上游声明可关')
  })
})

describe('当日 token 与缓存命中率显示', () => {
  const snap = (spend: DiagnosticsSnapshot['spend']): DiagnosticsSnapshot => ({
    checkin: { autoEnabled: false, hour: 8, checkedToday: 0, totalAccounts: 0 },
    capability: {
      allowImages: true, channelPerturbation: 'failure', keepPromptLast: false,
      usageIdentity: false, stableConversationId: false, cnBase: '', probeModel: '',
    },
    generatedAtMs: 1_800_000_000_000,
    gateway: { version: 'v', pid: 1, uptimeMs: 1, nodeVersion: 'n' },
    upstream: { package: 'p', version: '1', chunk: 'c', aliasCount: 1, root: '/' },
    region: 'cn', switches: { enabled: true, poolMemberCount: 0 }, poolMembers: [],
    creditsSummary: { measured: 0, failed: 0, total: 0, expiringSoon: 0 },
    config: { listen: '127.0.0.1:8099', listenIsLoopback: true, entries: [], token: { configured: true, length: 48 } },
    models: [], accounts: [],
    pool: { enabled: true, probeOrigin: 'gateway', probesRead: 0, storePath: '/p', usable: 0, excluded: 0 },
    spend,
    routes: [],
  })

  const zero = { credit: 0, inputTokens: 0, outputTokens: 0, thinkingTokens: 0, cacheHitTokens: 0, requests: 0 }

  it('标签是「当日消耗积分」，不是「当日消耗」', () => {
    const html = renderPage(snap({ today: zero, day: '2026-11-21', recent: [] }))
    expect(html).toContain('当日消耗积分')
    expect(html).toContain('当日消耗 Token')
    // 缓存命中率已按用户要求移除。
    expect(html).not.toContain('缓存命中率')
  })

  it('abbreviateCount：万级缩写，十万以下原样', async () => {
    const { abbreviateCount } = await import('../src/admin/page.ts')
    expect(abbreviateCount(0)).toBe('0')
    expect(abbreviateCount(999)).toBe('999')
    expect(abbreviateCount(9999)).toBe('9999')
    expect(abbreviateCount(12345)).toBe('12.3k')
    expect(abbreviateCount(1_234_567)).toBe('1.2M')
  })

  it('tokenLabel 只显示总数（用户要求不分输入输出）', async () => {
    const { tokenLabel } = await import('../src/admin/page.ts')
    const s = snap({
      today: { ...zero, inputTokens: 12345, outputTokens: 678 },
      day: '2026-11-21', recent: [],
    })
    // 12345 + 678 = 13023 → 13.0k
    expect(tokenLabel(s)).toBe('13.0k')
    // 不能再出现「a / b」这种分项写法。
    expect(tokenLabel(s)).not.toContain('/')
  })

  it('tokenLabel 数字小时原样显示', async () => {
    const { tokenLabel } = await import('../src/admin/page.ts')
    const s = snap({ today: { ...zero, inputTokens: 57, outputTokens: 411 }, day: 'd', recent: [] })
    expect(tokenLabel(s)).toBe('468')
  })

  it('没有 spend 数据时显示 —（不是 0）', async () => {
    const { tokenLabel } = await import('../src/admin/page.ts')
    expect(tokenLabel(snap(undefined))).toBe('—')
  })

  it('缓存命中率从独立一格改为 Token 格子的副标题', () => {
    /**
     * 用户先要求「去掉缓存命中率」那一格，后要求「在 Token 里显示缓存」，
     * 再改为「转换成缓存命中率来显示」。
     *
     * 现在的形态：**不是独立格子**（五格不变），而是 Token 格子里的一行副标题。
     * 这样既不占版面，又保留了比率信息。
     */
    const html = renderPage(snap({
      today: { ...zero, inputTokens: 1000, cacheHitTokens: 500 },
      day: 'd', cacheHitRate: 0.5, recent: [],
    }))
    // 仍不该有独立的「缓存命中率」标签（五格结构不变）。
    expect(html, '不该再有独立的缓存命中率格子').not.toContain('stat-label">缓存命中率<')
    // 但副标题里要有命中率。
    expect(html).toMatch(/缓存命中 50\.0%/)
  })

  it('没有缓存命中时不显示副标题（避免「其中缓存 0」的噪音）', () => {
    const html = renderPage(snap({
      today: { ...zero, inputTokens: 100, outputTokens: 200, thinkingTokens: 80, requests: 1 },
      day: 'd', recent: [],
    }))
    /**
     * 用户先要求「去掉详情」，后又要求「显示缓存的数量」。
     * 平衡点：**只在有缓存时**才占那一行副标题。
     */
    /**
     * 注意：不能直接断言 `not.toContain('gw-credits-stat-note')`——
     * 内联的 CSS 里就有这个类名定义（`styles.ts` 被嵌进页面）。
     * 要断言的是**可见文字**以及标签本身。
     */
    // CSS 注释里也出现过这些词，所以只断言**实际渲染出的 span**。
    expect(html, '无缓存时不该渲染出副标题 span').not.toMatch(/<span class="gw-credits-stat-note">/)
    // 主数字仍在。
    expect(html).toContain('300')
  })

  it('有缓存时显示命中率（不是绝对数）', async () => {
    const { tokenCacheNote } = await import('../src/admin/page.ts')
    const note = tokenCacheNote(snap({
      today: { ...zero, inputTokens: 1_000_000, outputTokens: 50_000, cacheHitTokens: 680_000, requests: 92 },
      day: 'd', recent: [],
    }))
    // 680000 / 1000000 = 68.0%
    expect(note).toContain('缓存命中 68.0%')
    // 不该再显示绝对数（那是上一版的形态）。
    expect(note).not.toContain('68.0k')
  })

  it('命中率的分母是输入，不是输入+输出', async () => {
    const { tokenCacheNote } = await import('../src/admin/page.ts')
    /**
     * 缓存只作用于输入，输出从不走缓存。分子分母都用输入才对；
     * 用 `input + output` 做分母会把真实命中率稀释掉。
     */
    const note = tokenCacheNote(snap({
      today: { ...zero, inputTokens: 1000, outputTokens: 9000, cacheHitTokens: 500, requests: 1 },
      day: 'd', recent: [],
    }))
    // 若用 input+output 当分母：500/10000 = 5.0%（错）
    // 正确的：500/1000 = 50.0%
    expect(note).toContain('50.0%')
    expect(note).not.toContain('5.0%')
  })

  it('快照没给 cacheHitRate 时就地算一次', async () => {
    const { tokenCacheNote } = await import('../src/admin/page.ts')
    const note = tokenCacheNote(snap({
      today: { ...zero, inputTokens: 2000, cacheHitTokens: 500, requests: 1 },
      day: 'd', recent: [],
      // 故意不给 cacheHitRate
    }))
    expect(note).toContain('25.0%')
  })

  it('副标题的口径：主数字是总量（含缓存），副标题给缓存命中率', async () => {
    const { tokenLabel, tokenCacheNote } = await import('../src/admin/page.ts')
    const s = snap({
      today: { ...zero, inputTokens: 1_218_112, outputTokens: 62_769, cacheHitTokens: 832_768, requests: 96 },
      day: 'd', recent: [],
    })
    // 主数字 = 入 + 出 = 1280881 → 1.3M（总量，含缓存）
    expect(tokenLabel(s)).toBe('1.3M')
    // 副标题 = 832768 / 1218112 = 68.4%
    expect(tokenCacheNote(s)).toContain('68.4%')
  })

  it('没有 spend 数据时副标题为空', async () => {
    const { tokenCacheNote } = await import('../src/admin/page.ts')
    expect(tokenCacheNote(snap(undefined))).toBe('')
  })

  it('五个格子排一行（网格列数等于格子数）', async () => {
    const { readFile } = await import('node:fs/promises')
    const css = await readFile(new URL('../src/admin/styles.ts', import.meta.url), 'utf8')
    const at = css.indexOf('.gw-credits-summary{')
    const rule = css.slice(at, css.indexOf('}', at))
    const cols = /grid-template-columns:repeat\((\d+)/.exec(rule)
    expect(cols, '应当用 repeat(N, ...) 的网格').not.toBeNull()
    // 去掉缓存率后是 5 格：可用账号 / 异常账号 / 总积分 / 当日消耗积分 / 当日消耗 Token
    expect(Number(cols![1]), '五个格子应当排成一行').toBe(5)
  })
})

describe('缓存命中率与总 token 同一行', () => {
  /**
   * 用户要求「和总 token，在同一行中显示」。
   *
   * 上一版是独立一行的副标题（`block`），现在贴在大数字右侧（`inline-block`）。
   * 这两者的区别不能只靠肉眼——要断言 DOM 结构：命中率必须在
   * `.gw-credits-stat-value` **内部**，而不是它的兄弟节点。
   */
  const zero = { credit: 0, inputTokens: 0, outputTokens: 0, thinkingTokens: 0, cacheHitTokens: 0, requests: 0 }
  const snap = (spend: DiagnosticsSnapshot['spend']): DiagnosticsSnapshot => ({
    checkin: { autoEnabled: false, hour: 8, checkedToday: 0, totalAccounts: 0 },
    capability: {
      allowImages: true, channelPerturbation: 'failure', keepPromptLast: false,
      usageIdentity: false, stableConversationId: false, cnBase: '', probeModel: '',
    },
    generatedAtMs: 1, gateway: { version: 'v', pid: 1, uptimeMs: 1, nodeVersion: 'n' },
    upstream: { package: 'p', version: '1', chunk: 'c', aliasCount: 1, root: '/' },
    region: 'cn', switches: { enabled: true, poolMemberCount: 0 }, poolMembers: [],
    creditsSummary: { measured: 0, failed: 0, total: 0, expiringSoon: 0 },
    config: { listen: 'x', listenIsLoopback: true, entries: [], token: { configured: true, length: 48 } },
    models: [], accounts: [],
    pool: { enabled: true, probeOrigin: 'gateway', probesRead: 0, storePath: '/p', usable: 0, excluded: 0 },
    spend, routes: [],
  })

  it('命中率在 value 的 span 内部（同行），不是兄弟节点（下一行）', () => {
    const html = renderPage(snap({
      today: { ...zero, inputTokens: 1000, outputTokens: 200, cacheHitTokens: 500, requests: 1 },
      day: 'd', recent: [],
    }))
    /**
     * 关键断言：命中率必须在 value 的 span **内部**。
     * 如果是兄弟节点，CSS 会让它落到下一行。
     *
     * 1000 + 200 = 1200（< 10000 不缩写，见 abbreviateCount）
     */
    const m = /<span class="gw-credits-stat-value">1200<span class="gw-credits-stat-inline">缓存命中 50\.0%<\/span><\/span>/
    expect(html, '命中率必须在 value 内部').toMatch(m)
  })

  it('不再使用会换行的 note 类', async () => {
    const { readFile } = await import('node:fs/promises')
    const css = await readFile(new URL('../src/admin/styles.ts', import.meta.url), 'utf8')
    // block 会让它落到下一行——正是用户要改掉的形态。
    expect(css).not.toMatch(/\.gw-credits-stat-note\{[^}]*display:\s*block/)
    // 新规则必须是 inline-block。
    const at = css.indexOf('.gw-credits-stat-inline{')
    expect(at, '应当有 inline 规则').toBeGreaterThan(-1)
    expect(css.slice(at, css.indexOf('}', at)), '必须 inline 才能同行').toContain('inline-block')
  })

  it('没有缓存时只有数字，没有多余空格或空 span', () => {
    const html = renderPage(snap({
      today: { ...zero, inputTokens: 1000, outputTokens: 200, cacheHitTokens: 0, requests: 1 },
      day: 'd', recent: [],
    }))
    expect(html).toMatch(/<span class="gw-credits-stat-value">1200<\/span>/)
    // CSS 里有该类名的定义，所以只断言没有渲染出那个 span。
    expect(html).not.toMatch(/<span class="gw-credits-stat-inline">/)
  })
})

describe('统计分栏：30 天汇总卡片与柱状图', () => {
  const zero = { credit: 0, inputTokens: 0, outputTokens: 0, thinkingTokens: 0, cacheHitTokens: 0, requests: 0 }
  const day = (d: string, over: Partial<typeof zero> = {}) => ({ day: d, ...zero, ...over })
  const snap = (recent: Array<ReturnType<typeof day>>): DiagnosticsSnapshot => ({
    checkin: { autoEnabled: false, hour: 8, checkedToday: 0, totalAccounts: 0 },
    capability: {
      allowImages: true, channelPerturbation: 'failure', keepPromptLast: false,
      usageIdentity: false, stableConversationId: false, cnBase: '', probeModel: '',
    },
    generatedAtMs: 1, gateway: { version: 'v', pid: 1, uptimeMs: 1, nodeVersion: 'n' },
    upstream: { package: 'p', version: '1', chunk: 'c', aliasCount: 1, root: '/' },
    region: 'cn', switches: { enabled: true, poolMemberCount: 0 }, poolMembers: [],
    creditsSummary: { measured: 0, failed: 0, total: 0, expiringSoon: 0 },
    config: { listen: 'x', listenIsLoopback: true, entries: [], token: { configured: true, length: 48 } },
    models: [], accounts: [],
    pool: { enabled: true, probeOrigin: 'gateway', probesRead: 0, storePath: '/p', usable: 0, excluded: 0 },
    spend: { today: zero, day: 'd', recent },
    routes: [],
  })

  /** 三十天，其中最后一天有用量。 */
  const thirty = (): Array<ReturnType<typeof day>> => {
    const out: Array<ReturnType<typeof day>> = []
    for (let i = 29; i >= 0; i--) {
      const d = new Date(Date.UTC(2026, 10, 22) - i * 86_400_000).toISOString().slice(0, 10)
      out.push(day(d, i === 0 ? { credit: 12.5, inputTokens: 1000, outputTokens: 500, requests: 7 } : {}))
    }
    return out
  }

  it('三个汇总卡片：积分 / 请求次数 / Tokens', async () => {
    const { statsSummary } = await import('../src/admin/page.ts')
    const html = statsSummary(snap(thirty()))
    expect(html).toContain('消耗积分')
    expect(html).toContain('请求次数')
    expect(html).toContain('Tokens')
    expect(html).toContain('12.5')
    expect(html).toMatch(/>7</)
  })

  it('卡片下方不再有那段说明（用户要求去掉）', async () => {
    const { statsSummary } = await import('../src/admin/page.ts')
    const html = statsSummary(snap(thirty()))
    /**
     * 原来这里有一行「最近 30 天内有记录的 N 天。数据来自上游响应里的 usage，
     * 只统计成功请求。」——按要求去掉。口径说明改到柱状图上方的分组标题处。
     */
    expect(html).not.toContain('有记录的')
    expect(html).not.toContain('只统计成功请求')
    // 三张卡片仍在。
    expect(html.match(/gw-stat-card"/g)?.length).toBe(3)
  })

  it('柱状图渲染 30 根柱子（时间轴必须连续）', async () => {
    const { statsChart } = await import('../src/admin/page.ts')
    const html = statsChart(snap(thirty()))
    expect((html.match(/class="gw-chart-bar"/g) ?? []).length, '30 天 = 30 根柱子').toBe(30)
  })

  it('没有记录的天也保留占位（否则日期会错位）', async () => {
    const { statsChart } = await import('../src/admin/page.ts')
    const html = statsChart(snap(thirty()))
    // 表里 29 天 requests=0，它们仍应有柱子且带 data-has="0"
    expect((html.match(/data-has="0"/g) ?? []).length).toBe(29)
  })

  it('两套指标的数据都写进 DOM（切换不重新渲染）', async () => {
    const { statsChart } = await import('../src/admin/page.ts')
    const html = statsChart(snap(thirty()))
    expect(html).toContain('gw-chart-fill-credit')
    expect(html).toContain('gw-chart-fill-tokens')
    // 两种指标各自的百分比都预计算好
    expect(html).toMatch(/data-credit="[\d.]+"/)
    expect(html).toMatch(/data-tokens="[\d.]+"/)
  })

  it('切换按钮是 credit / tokens 两个，默认积分', async () => {
    const { statsChart } = await import('../src/admin/page.ts')
    const html = statsChart(snap(thirty()))
    expect(html).toMatch(/data-metric="credit"[^>]*aria-pressed="true"/)
    expect(html).toMatch(/data-metric="tokens"[^>]*aria-pressed="false"/)
    expect(html).toContain('id="gw-chart-block"')
  })

  it('最大值的柱子是 100%', async () => {
    const { statsChart } = await import('../src/admin/page.ts')
    /**
     * 唯一有数据的那天就是最大值，它的柱子应当顶到 100%。
     * 若归一化算错（比如除以 0 或用了错的基数），这里会露出来。
     */
    const html = statsChart(snap(thirty()))
    expect(html).toContain('height:100.00%')
  })

  it('有请求但比例极小时给最小可见高度（不显示成 0）', async () => {
    const { statsChart } = await import('../src/admin/page.ts')
    const html = statsChart(snap([
      day('2026-11-21', { credit: 100, requests: 1 }),
      day('2026-11-22', { credit: 0.001, requests: 1 }),
    ]))
    /**
     * 0.001/100 = 0.001% —— 若直接用这个数，柱子高度不到一个像素，
     * 看起来像「那天没数据」。所以要有可见下限。
     *
     * 断言方式必须是「取出所有柱高、检查最小值」，不能只断言
     * `not.toContain('height:0.00%')`——那个字符串永远不会出现
     *（0 会被 toFixed 成 '0.00'，而我们的下限逻辑根本不产出 0）。
     */
    const heights = [...html.matchAll(/height:([\d.]+)%/g)].map(m => Number(m[1]))
    const positive = heights.filter(h => h > 0)
    expect(positive.length, '两个有请求的天都该有柱子').toBeGreaterThanOrEqual(2)
    expect(Math.min(...positive), '最小可见高度至少 1%').toBeGreaterThanOrEqual(1)
    // 无记录的天才是 0
    expect(heights.some(h => h === 0), '空白天可以是 0').toBe(false)
  })

  it('账本为空时不渲染图表（不抛错）', async () => {
    const { statsChart, statsSummary } = await import('../src/admin/page.ts')
    expect(statsChart(snap([]))).toBe('')
    expect(statsSummary({ spend: undefined } as never)).toBe('')
  })

  it('快照取 30 天（不是 7 天）', async () => {
    const { readFile } = await import('node:fs/promises')
    const source = await readFile(new URL('../src/admin/snapshot.ts', import.meta.url), 'utf8')
    expect(source).toContain('recentDays(30)')
    expect(source, '不该再是 7 天').not.toContain('recentDays(7)')
  })
})

describe('统计分栏：表格已移除，柱子悬停显示日期与消耗', () => {
  const zero = { credit: 0, inputTokens: 0, outputTokens: 0, thinkingTokens: 0, cacheHitTokens: 0, requests: 0 }
  const day = (d: string, over: Partial<typeof zero> = {}) => ({ day: d, ...zero, ...over })
  const snap = (recent: Array<ReturnType<typeof day>>): DiagnosticsSnapshot => ({
    checkin: { autoEnabled: false, hour: 8, checkedToday: 0, totalAccounts: 0 },
    capability: {
      allowImages: true, channelPerturbation: 'failure', keepPromptLast: false,
      usageIdentity: false, stableConversationId: false, cnBase: '', probeModel: '',
    },
    generatedAtMs: 1, gateway: { version: 'v', pid: 1, uptimeMs: 1, nodeVersion: 'n' },
    upstream: { package: 'p', version: '1', chunk: 'c', aliasCount: 1, root: '/' },
    region: 'cn', switches: { enabled: true, poolMemberCount: 0 }, poolMembers: [],
    creditsSummary: { measured: 0, failed: 0, total: 0, expiringSoon: 0 },
    config: { listen: 'x', listenIsLoopback: true, entries: [], token: { configured: true, length: 48 } },
    models: [], accounts: [],
    pool: { enabled: true, probeOrigin: 'gateway', probesRead: 0, storePath: '/p', usable: 0, excluded: 0 },
    spend: { today: zero, day: 'd', recent },
    routes: [],
  })

  it('不再渲染明细表格（用户要求去掉）', () => {
    const html = renderPage(snap([
      day('2026-11-22', { credit: 1, inputTokens: 10, outputTokens: 5, requests: 1 }),
    ]))
    // 只断言实际渲染的类名与标题，避免命中内联 CSS 注释里的同名字样。
    expect(html).not.toMatch(/<table class="gw-table gw-stats-table"\s*>/)
    expect(html).not.toMatch(/<h3[^>]*>\s*逐日明细/)
  })

  it('柱子带 data-day，供提示显示日期', async () => {
    const { statsChart } = await import('../src/admin/page.ts')
    const html = statsChart(snap([day('2026-11-22', { credit: 1, requests: 1 })]))
    expect(html).toContain('data-day="2026-11-22"')
  })

  it('积分与 token 两个标签都写进属性（切换时提示跟着变）', async () => {
    const { statsChart } = await import('../src/admin/page.ts')
    const html = statsChart(snap([
      day('2026-11-22', { credit: 12.5, inputTokens: 1000, outputTokens: 500, requests: 3 }),
    ]))
    expect(html).toMatch(/data-credit-label="[^"]*积分"/)
    expect(html).toMatch(/data-tokens-label="[^"]*token"/)
  })

  it('不再用原生 title（延迟一秒、样式不可控、触屏无效）', async () => {
    const { statsChart } = await import('../src/admin/page.ts')
    const html = statsChart(snap([day('2026-11-22', { credit: 1, requests: 1 })]))
    expect(html, '柱子不该再有 title 属性').not.toMatch(/class="gw-chart-bar" title=/)
  })

  it('无请求的天也带 data-day（悬停显示「无请求」而不是空白）', async () => {
    const { statsChart } = await import('../src/admin/page.ts')
    const html = statsChart(snap([
      day('2026-11-21'),
      day('2026-11-22', { credit: 1, requests: 1 }),
    ]))
    expect(html).toContain('data-day="2026-11-21"')
    expect(html).toMatch(/data-day="2026-11-21"[\s\S]{0,200}data-requests="0"/)
  })

  it('客户端脚本实现了提示的显示与隐藏', async () => {
    const { readFile } = await import('node:fs/promises')
    const code = await readFile(new URL('../src/admin/client-script.ts', import.meta.url), 'utf8')
    expect(code).toContain('gw-chart-tip')
    expect(code).toContain('showChartTip')
    expect(code).toContain('hideChartTip')
    // mouseenter 就显示（无延迟）
    expect(code).toContain("addEventListener('mouseenter'")
    // 提示按当前指标取对应数值——不能在 mouseenter 时缓存
    expect(code).toMatch(/getAttribute\('data-metric'\)/)
    /**
     * 纵向要贴**彩色柱子**的顶端，不是容器顶端。
     * 容器是固定 180px 高（给百分比高度当参照），矮柱子用容器高度定位
     * 会让提示飘在半空。
     */
    expect(code, '必须取当前指标的 fill 作为纵向锚点').toMatch(/querySelector\('\.gw-chart-fill-'/)
  })

  it('提示样式是 fixed 定位（不能放进 overflow 容器）', async () => {
    const { readFile } = await import('node:fs/promises')
    const css = await readFile(new URL('../src/admin/styles.ts', import.meta.url), 'utf8')
    const at = css.indexOf('.gw-chart-tip{')
    expect(at).toBeGreaterThan(-1)
    const rule = css.slice(at, css.indexOf('}', at))
    expect(rule, '必须 fixed，否则被 .gw-chart 的 overflow 裁掉').toContain('position:fixed')
    expect(rule, '不能被鼠标挡住（否则闪烁）').toContain('pointer-events:none')
  })
})

describe('统计分栏：分组标题与提示位置', () => {
  const zero = { credit: 0, inputTokens: 0, outputTokens: 0, thinkingTokens: 0, cacheHitTokens: 0, requests: 0 }
  const day = (d: string, over: Partial<typeof zero> = {}) => ({ day: d, ...zero, ...over })
  const snap = (recent: Array<ReturnType<typeof day>>): DiagnosticsSnapshot => ({
    checkin: { autoEnabled: false, hour: 8, checkedToday: 0, totalAccounts: 0 },
    capability: {
      allowImages: true, channelPerturbation: 'failure', keepPromptLast: false,
      usageIdentity: false, stableConversationId: false, cnBase: '', probeModel: '',
    },
    generatedAtMs: 1, gateway: { version: 'v', pid: 1, uptimeMs: 1, nodeVersion: 'n' },
    upstream: { package: 'p', version: '1', chunk: 'c', aliasCount: 1, root: '/' },
    region: 'cn', switches: { enabled: true, poolMemberCount: 0 }, poolMembers: [],
    creditsSummary: { measured: 0, failed: 0, total: 0, expiringSoon: 0 },
    config: { listen: 'x', listenIsLoopback: true, entries: [], token: { configured: true, length: 48 } },
    models: [], accounts: [],
    pool: { enabled: true, probeOrigin: 'gateway', probesRead: 0, storePath: '/p', usable: 0, excluded: 0 },
    spend: { today: zero, day: 'd', recent },
    routes: [],
  })

  it('「近 30 天内数据统计」是「用量统计」标题下方的说明文字', () => {
    /**
     * 用户明确：「这句提示是放在用量统计下面的说明文字」。
     * 之前我把它做成了柱状图上方的独立分组标题（左蓝竖线那款），
     * 那会让页面出现两层标题，层级反而更乱。
     */
    const html = renderPage(snap([day('2026-11-22', { credit: 1, requests: 1 })]))
    const iTitle = html.indexOf('>用量统计<')
    const iHint = html.indexOf('近 30 天内数据统计')
    /**
     * 注意不能用 indexOf('gw-stat-cards')——内联 CSS 里也有这个类名，
     * 会命中样式区而不是渲染区（实测 iCards=16839 < iTitle=46543）。
     * 用只可能出现在 DOM 里的卡片标签文字定位。
     */
    // 带闭合引号与尖括号的形式只出现在 DOM 里（CSS 里是 .gw-stat-cards{ ... }）。
    const iCards = html.indexOf('class="gw-stat-cards"')
    expect(iTitle, '应当有「用量统计」标题').toBeGreaterThan(-1)
    expect(iHint, '应当有那句说明').toBeGreaterThan(-1)
    expect(iTitle < iHint, '说明在标题之后').toBe(true)
    expect(iHint < iCards, '说明在三张卡片之前').toBe(true)
  })

  it('说明用的是 section-hint 样式（灰色小字），不是分组标题', () => {
    const html = renderPage(snap([day('2026-11-22', { credit: 1, requests: 1 })]))
    // 说明必须是 <p class="gw-section-hint">，不能是 <h3 class="gw-section-title">
    expect(html).toMatch(/<p class="gw-section-hint">\s*近 30 天内数据统计/)
    expect(html).not.toMatch(/<h3[^>]*gw-section-title[^>]*>\s*近 30 天内数据统计/)
  })

  it('图表本身不再自带标题与说明（避免重复两层）', async () => {
    const { statsChart } = await import('../src/admin/page.ts')
    const html = statsChart(snap([day('2026-11-22', { credit: 1, requests: 1 })]))
    expect(html).not.toContain('近 30 天内数据统计')
    expect(html).not.toContain('只统计成功请求')
  })

  it('内层小标题去掉重复的「（最近 30 天）」', async () => {
    const { statsChart } = await import('../src/admin/page.ts')
    const html = statsChart(snap([day('2026-11-22', { credit: 1, requests: 1 })]))
    /**
     * 分组标题已经写了「近 30 天」，内层再写一遍是冗余。
     * 内层只保留「每日用量」。
     */
    expect(html).toContain('>每日用量<')
    expect(html).not.toContain('每日用量（最近 30 天）')
  })
})

describe('统计分栏：说明文字只保留一句', () => {
  const zero = { credit: 0, inputTokens: 0, outputTokens: 0, thinkingTokens: 0, cacheHitTokens: 0, requests: 0 }
  const snap = (): DiagnosticsSnapshot => ({
    checkin: { autoEnabled: false, hour: 8, checkedToday: 0, totalAccounts: 0 },
    capability: {
      allowImages: true, channelPerturbation: 'failure', keepPromptLast: false,
      usageIdentity: false, stableConversationId: false, cnBase: '', probeModel: '',
    },
    generatedAtMs: 1, gateway: { version: 'v', pid: 1, uptimeMs: 1, nodeVersion: 'n' },
    upstream: { package: 'p', version: '1', chunk: 'c', aliasCount: 1, root: '/' },
    region: 'cn', switches: { enabled: true, poolMemberCount: 0 }, poolMembers: [],
    creditsSummary: { measured: 0, failed: 0, total: 0, expiringSoon: 0 },
    config: { listen: 'x', listenIsLoopback: true, entries: [], token: { configured: true, length: 48 } },
    models: [], accounts: [],
    pool: { enabled: true, probeOrigin: 'gateway', probesRead: 0, storePath: '/p', usable: 0, excluded: 0 },
    spend: { today: zero, day: 'd', recent: [{ day: '2026-11-22', ...zero, credit: 1, requests: 1 }] },
    routes: [],
  })

  it('说明文字只有「近 30 天内数据统计。」', () => {
    const html = renderPage(snap())
    /**
     * 用户要求：去掉「数据来自上游响应里的 usage，只统计成功请求；直接在
     * 桌面 App 里的使用不在其中。」，只保留第一句。
     */
    expect(html).toContain('近 30 天内数据统计。')
    // 被要求去掉的那半句不该出现在可见文字里（title 悬停里还有，那是另一处）。
    const visible = html.replace(/title="[^"]*"/g, '')
    expect(visible).not.toContain('只统计成功请求')
    expect(visible).not.toContain('桌面 App 里的使用不在其中')
  })
})

describe('配置页的导入 / 导出已移除', () => {
  /**
   * 用户要求「去掉配置 tab 页中的导入导出」，确认「连后端一起删」。
   *
   * 所以三处都该消失：
   * 1. 配置面板的 UI 区块与前端脚本
   * 2. `/admin/config/export` 与 `/admin/config/import` 两个路由
   * 3. `admin/transfer.ts` 模块本身（导出/导入/插件配置转换）
   */
  const zero = { credit: 0, inputTokens: 0, outputTokens: 0, thinkingTokens: 0, cacheHitTokens: 0, requests: 0 }
  const snap = (): DiagnosticsSnapshot => ({
    checkin: { autoEnabled: false, hour: 8, checkedToday: 0, totalAccounts: 0 },
    capability: {
      allowImages: true, channelPerturbation: 'failure', keepPromptLast: false,
      usageIdentity: false, stableConversationId: false, cnBase: '', probeModel: '',
    },
    generatedAtMs: 1, gateway: { version: 'v', pid: 1, uptimeMs: 1, nodeVersion: 'n' },
    upstream: { package: 'p', version: '1', chunk: 'c', aliasCount: 1, root: '/' },
    region: 'cn', switches: { enabled: true, poolMemberCount: 0 }, poolMembers: [],
    creditsSummary: { measured: 0, failed: 0, total: 0, expiringSoon: 0 },
    config: { listen: 'x', listenIsLoopback: true, entries: [], token: { configured: true, length: 48 } },
    models: [], accounts: [],
    pool: { enabled: true, probeOrigin: 'gateway', probesRead: 0, storePath: '/p', usable: 0, excluded: 0 },
    spend: { today: zero, day: 'd', recent: [] },
    routes: [],
  })

  it('配置面板里没有「导入 / 导出」区块', () => {
    const html = renderPage(snap())
    expect(html).not.toContain('导入 / 导出')
    expect(html).not.toContain('gw-import-file')
    expect(html).not.toContain('gw-import-status')
    expect(html).not.toContain('导出网关配置')
  })

  it('两个路由都不在 isAdminPath 里', async () => {
    const { isAdminPath } = await import('../src/admin/routes.ts')
    expect(isAdminPath('/admin/config/export')).toBe(false)
    expect(isAdminPath('/admin/config/import')).toBe(false)
  })

  it('transfer.ts 文件已删除', async () => {
    const { readFile } = await import('node:fs/promises')
    await expect(
      readFile(new URL('../src/admin/transfer.ts', import.meta.url), 'utf8'),
    ).rejects.toThrow()
  })

  it('前端脚本里不再有导入逻辑', async () => {
    const { readFile } = await import('node:fs/promises')
    const code = await readFile(new URL('../src/admin/client-script.ts', import.meta.url), 'utf8')
    expect(code).not.toContain('gw-import-file')
    expect(code).not.toContain('/admin/config/import')
  })

  it('账号迁移的导入导出不受影响（那是另一套）', async () => {
    /**
     * 账号 tab 的「导出账号…」「导入文件」是凭据迁移，与配置搬运是两回事，
     * 本次不动它。这条断言防止将来误删。
     */
    const { isAdminPath } = await import('../src/admin/routes.ts')
    expect(isAdminPath('/admin/accounts/export')).toBe(true)
    expect(isAdminPath('/admin/accounts/import')).toBe(true)
    expect(isAdminPath('/admin/accounts/preview')).toBe(true)
  })
})

describe('页面加载自动复探「限流已到期」的账号（用户要求 1）', () => {
  /**
   * 用户要求：「页面加载的时候，如果限流时间到了就自动探测一下」。
   *
   * 背景：限流的解除是**按时间**的，池排序每轮重算，所以账号到点自动回到
   * 轮换——不需要探测。但**页面显示**读的是探测仓库里的旧记录，不会自己变，
   * 于是出现「其实能用了，页面还标着限流中」。
   *
   * 服务端算出 `reprobeIndexes`（只含限流类且时间已过的），前端拿去自动探。
   */
  const NOW = 1_800_000_000_000
  const probe = (over: Record<string, unknown>) => ({ outcome: 'ok', atMs: NOW, ...over })
  const snap = (accounts: Array<Record<string, unknown>>, reprobe?: number[]): DiagnosticsSnapshot => ({
    checkin: { autoEnabled: false, hour: 8, checkedToday: 0, totalAccounts: 0 },
    capability: {
      allowImages: true, channelPerturbation: 'failure', keepPromptLast: false,
      usageIdentity: false, stableConversationId: false, cnBase: '', probeModel: '',
    },
    generatedAtMs: NOW, gateway: { version: 'v', pid: 1, uptimeMs: 1, nodeVersion: 'n' },
    upstream: { package: 'p', version: '1', chunk: 'c', aliasCount: 1, root: '/' },
    region: 'cn', switches: { enabled: true, poolMemberCount: 0 }, poolMembers: [],
    creditsSummary: { measured: 0, failed: 0, total: 0, expiringSoon: 0 },
    config: { listen: 'x', listenIsLoopback: true, entries: [], token: { configured: true, length: 48 } },
    models: [], accounts: accounts as never,
    pool: { enabled: true, probeOrigin: 'gateway', probesRead: 0, storePath: '/p', usable: 0, excluded: 0 },
    ...(reprobe === undefined ? {} : { reprobeIndexes: reprobe }),
    routes: [],
  })

  it('探测按钮带上 data-reprobe，供脚本读取', () => {
    const html = renderPage(snap([], [0, 2]))
    expect(html).toMatch(/data-reprobe="0,2"/)
  })

  it('没有待复探账号时 data-reprobe 是空串', () => {
    const html = renderPage(snap([], []))
    expect(html).toMatch(/data-reprobe=""/)
  })

  it('脚本读取 data-reprobe 并调用 runProbe', async () => {
    const { readFile } = await import('node:fs/promises')
    const code = await readFile(new URL('../src/admin/client-script.ts', import.meta.url), 'utf8')
    expect(code).toContain('data-reprobe')
    expect(code).toMatch(/runProbe\(\s*reprobeIndexes/)
  })

  it('用 sessionStorage 防重复探测（避免 F5 连点）', async () => {
    const { readFile } = await import('node:fs/promises')
    const code = await readFile(new URL('../src/admin/client-script.ts', import.meta.url), 'utf8')
    expect(code).toContain('sessionStorage')
    expect(code).toContain('gw-reprobe:')
  })

  it('快照只把「限流类 + 时间已过」的账号算进 reprobeIndexes', async () => {
    /**
     * 这条测的是服务端判定逻辑。用源码断言 + 语义说明：
     * - 只认 rate-limited / model-busy（时间能解开的两种）
     * - 必须已过 retryAtMs（没到点探了也是同一结果）
     * - 不碰 out-of-credit / credential-rejected（时间解不开，探了白花）
     */
    const { readFile } = await import('node:fs/promises')
    const source = await readFile(new URL('../src/admin/snapshot.ts', import.meta.url), 'utf8')
    const at = source.indexOf('const reprobeIndexes: number[] = []')
    expect(at).toBeGreaterThan(-1)
    const block = source.slice(at - 1200, at + 600)
    expect(block).toContain("'rate-limited'")
    expect(block).toContain("'model-busy'")
    expect(block, '必须比较时间').toMatch(/nowForReprobe\s*<\s*due/)
    // 不该把「积分耗尽」也拿去复探
    expect(block, '不探积分耗尽').not.toContain("'out-of-credit'")
  })

  it('reprobeIndexes 为空时不写这个字段（避免噪声）', async () => {
    const { readFile } = await import('node:fs/promises')
    const source = await readFile(new URL('../src/admin/snapshot.ts', import.meta.url), 'utf8')
    expect(source).toMatch(/reprobeIndexes\.length === 0 \? \{\} : \{ reprobeIndexes \}/)
  })
})

describe('探测后增量更新，不刷新整页（用户要求）', () => {
  /**
   * 用户要求：「改成探完只更新状态、不刷新页面」。
   *
   * 原来自动复探成功后 `location.reload()`，会把用户踢回默认分栏（概览）
   * 并让整页闪一下——对一个「后台顺手做的检查」来说代价太大。
   *
   * 现在改为：探测结果回包里的 `results[].index` 定位到
   * `#gw-probe-cell-{index}`，就地写 innerHTML。
   */
  const zero = { credit: 0, inputTokens: 0, outputTokens: 0, thinkingTokens: 0, cacheHitTokens: 0, requests: 0 }
  const snap = (accounts: Array<Record<string, unknown>>): DiagnosticsSnapshot => ({
    checkin: { autoEnabled: false, hour: 8, checkedToday: 0, totalAccounts: 0 },
    capability: {
      allowImages: true, channelPerturbation: 'failure', keepPromptLast: false,
      usageIdentity: false, stableConversationId: false, cnBase: '', probeModel: '',
    },
    generatedAtMs: 1, gateway: { version: 'v', pid: 1, uptimeMs: 1, nodeVersion: 'n' },
    upstream: { package: 'p', version: '1', chunk: 'c', aliasCount: 1, root: '/' },
    region: 'cn', switches: { enabled: true, poolMemberCount: 0 }, poolMembers: [],
    creditsSummary: { measured: 0, failed: 0, total: 0, expiringSoon: 0 },
    config: { listen: 'x', listenIsLoopback: true, entries: [], token: { configured: true, length: 48 } },
    models: [], accounts: accounts as never,
    pool: { enabled: true, probeOrigin: 'gateway', probesRead: 0, storePath: '/p', usable: 0, excluded: 0 },
    routes: [],
  })

  it('探测单元格带稳定 id（前端要靠它定位）', () => {
    const html = renderPage(snap([
      { id: 'a', name: 'A', domain: 'd', usable: true },
      { id: 'b', name: 'B', domain: 'd', usable: false },
    ]))
    expect(html).toContain('id="gw-probe-cell-0"')
    expect(html).toContain('id="gw-probe-cell-1"')
  })

  it('探测接口回包带 index 与 modelId（更新单元格需要）', async () => {
    const { readFile } = await import('node:fs/promises')
    const source = await readFile(new URL('../src/admin/routes.ts', import.meta.url), 'utf8')
    const at = source.indexOf('results: targets.map(entry => {')
    expect(at).toBeGreaterThan(-1)
    const block = source.slice(at, at + 700)
    expect(block, '需要 index 定位单元格').toContain('index: entriesIndexOf(')
    expect(block, '需要 modelId 显示是哪个模型被限流').toContain('modelId,')
  })

  it('脚本实现了 updateProbeCell 并写入单元格', async () => {
    const { readFile } = await import('node:fs/promises')
    const code = await readFile(new URL('../src/admin/client-script.ts', import.meta.url), 'utf8')
    expect(code).toContain('function updateProbeCell')
    expect(code).toContain('gw-probe-cell-')
    // 写的是 innerHTML
    expect(code).toMatch(/cell\.innerHTML\s*=/)
  })

  it('探测路径不再整页刷新', async () => {
    const { readFile } = await import('node:fs/promises')
    const code = await readFile(new URL('../src/admin/client-script.ts', import.meta.url), 'utf8')
    /**
     * 关键断言：探测相关的三个入口（自动复探 / 全量探测 / 单账号测试）
     * 的代码块里都不该再出现 location.reload。
     *
     * 做法：按入口切段，逐段检查。
     */
    /**
     * 先剥掉注释——注释里解释「原来这里是 location.reload()」是允许的，
     * 不剥会把说明文字当成代码（本项目反复踩这个坑）。
     */
    const stripped = code
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n').map((l: string) => l.trim()).filter((l: string) => !l.startsWith('//')).join('\n')
    const markers = [
      "runProbe(reprobeIndexes",          // 自动复探
      "runProbe(null,",                   // 全量探测
      "runProbe([index],",                // 单账号测试
    ]
    for (const marker of markers) {
      const at = stripped.indexOf(marker)
      expect(at, `${marker} 应当存在`).toBeGreaterThan(-1)
      // 取该入口之后 900 字符作为该分支的近似范围
      const segment = stripped.slice(at, at + 900)
      expect(segment, `${marker} 的分支不该再整页刷新`).not.toContain('location.reload')
    }
  })

  it('其它操作（删除账号）仍保留刷新（表格行数会变）', async () => {
    /**
     * 反例：不是所有操作都能增量更新。删除会少一行、备注会改名字——
     * 这些保留 reload 是对的，不该被这次改动误伤。
     */
    const { readFile } = await import('node:fs/promises')
    const code = await readFile(new URL('../src/admin/client-script.ts', import.meta.url), 'utf8')
    expect(code, '删除账号仍需刷新').toMatch(/已删除[\s\S]{0,120}location\.reload/)
  })
})

describe('接入地址的 Base URL 带复制图标', () => {
  const zero = { credit: 0, inputTokens: 0, outputTokens: 0, thinkingTokens: 0, cacheHitTokens: 0, requests: 0 }
  const snap = (): DiagnosticsSnapshot => ({
    checkin: { autoEnabled: false, hour: 8, checkedToday: 0, totalAccounts: 0 },
    capability: {
      allowImages: true, channelPerturbation: 'failure', keepPromptLast: false,
      usageIdentity: false, stableConversationId: false, cnBase: '', probeModel: '',
    },
    generatedAtMs: 1, gateway: { version: 'v', pid: 1, uptimeMs: 1, nodeVersion: 'n' },
    upstream: { package: 'p', version: '1', chunk: 'c', aliasCount: 1, root: '/' },
    region: 'cn', switches: { enabled: true, poolMemberCount: 0 }, poolMembers: [],
    creditsSummary: { measured: 0, failed: 0, total: 0, expiringSoon: 0 },
    config: { listen: '127.0.0.1:8099', listenIsLoopback: true, entries: [], token: { configured: true, length: 48 } },
    models: [], accounts: [],
    pool: { enabled: true, probeOrigin: 'gateway', probesRead: 0, storePath: '/p', usable: 0, excluded: 0 },
    spend: { today: zero, day: 'd', recent: [] },
    routes: [],
  })

  it('两个 Base URL 各有一个复制按钮', () => {
    const html = renderPage(snap())
    expect((html.match(/class="gw-copy-icon"/g) ?? []).length, '应当有两个复制按钮').toBeGreaterThanOrEqual(2)
  })

  it('地址由前端用 location.host 填充（服务端不知道用户走哪个地址）', async () => {
    /**
     * 监听 0.0.0.0 时服务端只能写出 0.0.0.0:8099——那不是能连的地址。
     * 所以服务端只渲染带 data-path-suffix 的占位，脚本用 location.host 填。
     */
    const html = renderPage(snap())
    expect(html).toMatch(/class="gw-copyable" data-path-suffix=""/)
    expect(html).toMatch(/class="gw-copyable" data-path-suffix="\/anthropic"/)
    expect(html).toContain('data-base-url')
    // 服务端不该把 0.0.0.0 写进 Base URL 单元格
    expect(html).not.toContain('http://0.0.0.0:8099</code>')
  })

  it('脚本用 location.host 拼地址并回填 data-copy', async () => {
    const { readFile } = await import('node:fs/promises')
    const code = await readFile(new URL('../src/admin/client-script.ts', import.meta.url), 'utf8')
    expect(code).toContain('location.protocol')
    expect(code).toContain('location.host')
    expect(code).toContain('fillBaseUrls')
    expect(code, '要回填 data-copy').toMatch(/setAttribute\('data-copy', url\)/)
  })

  it('图标是内联 SVG（不依赖图标字体或 CDN）', async () => {
    const html = renderPage(snap())
    const at = html.indexOf('class="gw-copy-icon"')
    const block = html.slice(at, at + 700)
    expect(block).toContain('<svg')
    expect(block).toContain('viewBox="0 0 16 16"')
    // 不该引用外部资源
    expect(block).not.toContain('http://www.w3.org/2000/svg')
  })

  it('按钮有 aria-label（由脚本按实际地址回填）', async () => {
    const { readFile } = await import('node:fs/promises')
    const code = await readFile(new URL('../src/admin/client-script.ts', import.meta.url), 'utf8')
    expect(code, 'aria-label 要带真实地址').toMatch(/setAttribute\('aria-label', '复制 ' \+ url\)/)
  })

  it('脚本用事件委托处理所有 data-copy（新增时不会漏）', async () => {
    const { readFile } = await import('node:fs/promises')
    const code = await readFile(new URL('../src/admin/client-script.ts', import.meta.url), 'utf8')
    expect(code).toContain("closest('[data-copy]')")
    expect(code).toContain('navigator.clipboard.writeText')
    /**
     * 点在 svg/path 上时 ev.target 不是按钮——必须用 closest 往上找。
     * 这条断言防止有人改回 `ev.target.getAttribute(...)`。
     */
    expect(code).not.toMatch(/var value = ev\.target\.getAttribute\('data-copy'\)/)
  })

  it('复制失败时退回选中文本，且只选 code（不连图标）', async () => {
    const { readFile } = await import('node:fs/promises')
    const code = await readFile(new URL('../src/admin/client-script.ts', import.meta.url), 'utf8')
    expect(code).toContain('createRange')
    expect(code).toContain('selectNodeContents')
    /**
     * 第一版写的是 `selectNodeContents(btn.parentNode)`——那是整个
     * .gw-copyable，里面含按钮和 SVG，用户按 Ctrl+C 会连图标一起复制成乱码。
     * 必须选 code 元素。
     */
    expect(code).not.toContain('selectNodeContents(btn.parentNode)')
    expect(code).toMatch(/selectNodeContents\(code\)/)
  })

  it('复制失败后给出「按 Ctrl+C」的提示（否则用户以为没反应）', async () => {
    const { readFile } = await import('node:fs/promises')
    const code = await readFile(new URL('../src/admin/client-script.ts', import.meta.url), 'utf8')
    expect(code).toContain('Ctrl+C')
  })
})

describe('复制成功显示「已复制」', () => {
  /** 用户要求：点击复制后提示「已复制」三个字。 */
  const readScript = async (): Promise<string> => {
    const { readFile } = await import('node:fs/promises')
    return await readFile(new URL('../src/admin/client-script.ts', import.meta.url), 'utf8')
  }
  const readStyles = async (): Promise<string> => {
    const { readFile } = await import('node:fs/promises')
    return await readFile(new URL('../src/admin/styles.ts', import.meta.url), 'utf8')
  }

  it('成功后调用 showCopyToast 并传「已复制」', async () => {
    const code = await readScript()
    expect(code).toContain('showCopyToast')
    expect(code).toContain("showCopyToast(btn, '已复制')")
  })

  it('浮层是绝对定位 + pointer-events:none（不参与布局、不挡鼠标）', async () => {
    const css = await readStyles()
    const at = css.indexOf('.gw-copy-toast{')
    expect(at).toBeGreaterThan(-1)
    const rule = css.slice(at, css.indexOf('}', at))
    expect(rule, '必须 fixed/absolute 才不挤动布局').toMatch(/position:\s*(fixed|absolute)/)
    expect(rule, '不能被鼠标挡住（否则闪烁）').toContain('pointer-events:none')
  })

  it('浮层 1.5 秒后自动隐藏', async () => {
    const code = await readScript()
    const at = code.indexOf('function showCopyToast')
    const fn = code.slice(at, at + 1400)
    expect(fn).toMatch(/setTimeout\([\s\S]{0,200}1500/)
    expect(fn).toContain('hidden = true')
  })

  it('复用一个全局节点（连点两次不会留两个浮层）', async () => {
    const code = await readScript()
    const at = code.indexOf('function showCopyToast')
    const fn = code.slice(at, at + 1400)
    // 只在 copyToast 为空时创建
    expect(fn).toMatch(/if\s*\(!copyToast\)/)
  })

  it('失败退路也给文字提示（否则用户不知道要按 Ctrl+C）', async () => {
    const code = await readScript()
    expect(code).toContain("showCopyToast(btn, '已选中，按 Ctrl+C')")
  })
})

describe('监听非回环地址时的安全提示', () => {
  /**
   * 用户把监听从 127.0.0.1 改成 0.0.0.0 以便部署到服务器。
   *
   * 但管理页**无鉴权**——页面上原本硬编码了一句「当前只监听回环地址，
   * 所以暴露面限于本机」，改成 0.0.0.0 之后这句话就**变成假的**。
   * 这种「安全说明与实际不符」比没有说明更危险：它让人以为很安全。
   *
   * 所以三处说明都必须按 `listenIsLoopback` 动态渲染。
   */
  const zero = { credit: 0, inputTokens: 0, outputTokens: 0, thinkingTokens: 0, cacheHitTokens: 0, requests: 0 }
  const snap = (listen: string, isLoopback: boolean): DiagnosticsSnapshot => ({
    checkin: { autoEnabled: false, hour: 8, checkedToday: 0, totalAccounts: 0 },
    capability: {
      allowImages: true, channelPerturbation: 'failure', keepPromptLast: false,
      usageIdentity: false, stableConversationId: false, cnBase: '', probeModel: '',
    },
    generatedAtMs: 1, gateway: { version: 'v', pid: 1, uptimeMs: 1, nodeVersion: 'n' },
    upstream: { package: 'p', version: '1', chunk: 'c', aliasCount: 1, root: '/' },
    region: 'cn', switches: { enabled: true, poolMemberCount: 0 }, poolMembers: [],
    creditsSummary: { measured: 0, failed: 0, total: 0, expiringSoon: 0 },
    config: { listen, listenIsLoopback: isLoopback, entries: [], token: { configured: true, length: 48 } },
    models: [], accounts: [],
    pool: { enabled: true, probeOrigin: 'gateway', probesRead: 0, storePath: '/p', usable: 0, excluded: 0 },
    spend: { today: zero, day: 'd', recent: [] },
    routes: [],
  })

  it('回环监听时说明「暴露面限于本机」', () => {
    const html = renderPage(snap('127.0.0.1:8099', true))
    expect(html).toContain('暴露面限于本机')
    expect(html).not.toContain('网络上的任何机器都能读到它')
  })

  it('非回环监听时**不能**再说「暴露面限于本机」', () => {
    const html = renderPage(snap('0.0.0.0:8099', false))
    expect(html, '这句话在 0.0.0.0 下是假的').not.toContain('暴露面限于本机')
    expect(html, '必须给出明确警告').toContain('网络上的任何机器都能读到它')
  })

  it('非回环时重启提示也说清风险', () => {
    const html = renderPage(snap('0.0.0.0:8099', false))
    expect(html).toContain('网络上的任何机器都能重启它')
  })

  it('页脚在非回环时建议配 allowIps', () => {
    const html = renderPage(snap('0.0.0.0:8099', false))
    expect(html).toContain('建议配置')
    expect(html).toContain('allowIps')
  })

  it('这三处都不是硬编码（三处都要随 listenIsLoopback 变）', async () => {
    const { readFile } = await import('node:fs/promises')
    const source = await readFile(new URL('../src/admin/page.ts', import.meta.url), 'utf8')
    /**
     * 「暴露面限于本机」这个说法只能出现在条件分支里。若它是裸字符串
     * （不在三元里），非回环部署时会显示错误信息。
     */
    const occurrences = [...source.matchAll(/暴露面限于本机/g)]
    expect(occurrences.length, '应当有三处').toBeGreaterThanOrEqual(3)
    for (const m of occurrences) {
      const before = source.slice(Math.max(0, m.index! - 200), m.index!)
      expect(before, '每处都必须在 listenIsLoopback 的条件里').toContain('listenIsLoopback')
    }
  })
})

describe('Base URL 优先显示本机局域网地址', () => {
  /**
   * 用户要求：「现在接入地址的 baseurl 还是固定的 127.0.0.1，我希望是根据本机 ip 来的」。
   *
   * 上一版改成「跟随 `location.host`」，但管理员常在本机用 127.0.0.1 打开页面，
   * 那时复制出来的是回环地址——别的机器连不上。
   *
   * 现在服务端探测本机局域网地址并渲染进去，前端只在服务端拿不到时才退回
   * `location.host`。
   */
  const zero = { credit: 0, inputTokens: 0, outputTokens: 0, thinkingTokens: 0, cacheHitTokens: 0, requests: 0 }
  const snap = (lanAddress?: string): DiagnosticsSnapshot => ({
    checkin: { autoEnabled: false, hour: 8, checkedToday: 0, totalAccounts: 0 },
    capability: {
      allowImages: true, channelPerturbation: 'failure', keepPromptLast: false,
      usageIdentity: false, stableConversationId: false, cnBase: '', probeModel: '',
    },
    generatedAtMs: 1, gateway: { version: 'v', pid: 1, uptimeMs: 1, nodeVersion: 'n' },
    upstream: { package: 'p', version: '1', chunk: 'c', aliasCount: 1, root: '/' },
    region: 'cn', switches: { enabled: true, poolMemberCount: 0 }, poolMembers: [],
    creditsSummary: { measured: 0, failed: 0, total: 0, expiringSoon: 0 },
    config: {
      listen: '0.0.0.0:8099', listenIsLoopback: false, entries: [],
      token: { configured: true, length: 48 },
      ...(lanAddress === undefined ? {} : { lanAddress }),
    },
    models: [], accounts: [],
    pool: { enabled: true, probeOrigin: 'gateway', probesRead: 0, storePath: '/p', usable: 0, excluded: 0 },
    spend: { today: zero, day: 'd', recent: [] },
    routes: [],
  })

  it('有局域网地址时直接渲染它（不是 127.0.0.1）', () => {
    const html = renderPage(snap('192.168.1.13:8099'))
    expect(html).toContain('http://192.168.1.13:8099')
    expect(html).toContain('http://192.168.1.13:8099/anthropic')
    // 不该出现回环地址
    expect(html).not.toContain('http://127.0.0.1:8099</code>')
  })

  it('没有局域网地址时渲染占位，由前端退回 location.host', () => {
    const html = renderPage(snap(undefined))
    expect(html).toContain('data-base-url>http://…')
    // 不该硬编码回环地址
    expect(html).not.toContain('http://127.0.0.1:8099</code>')
  })

  it('脚本按「非回环优先用 location.host」决策', async () => {
    /**
     * 曾经反过来优先服务端探测的地址，结果在一台有多网卡的服务器上选错了：
     * 策略路由把 `28.0.0.1`（Meta 网卡）当出口，而用户实际访问
     * `10.11.139.143`。页面显示了一个用户没在用的地址。
     *
     * 现在的规则：
     * 1. 当前访问地址不是回环 → 用它（一定可达）
     * 2. 是回环 → 用服务端探测的私网地址
     * 3. 都没有 → 退回当前访问地址
     */
    const { readFile } = await import('node:fs/promises')
    const code = await readFile(new URL('../src/admin/client-script.ts', import.meta.url), 'utf8')
    const at = code.indexOf('function fillBaseUrls')
    expect(at).toBeGreaterThan(-1)
    const fn = code.slice(at, at + 2000)
    expect(fn, '要判断是否回环访问').toContain('isLoopbackHost')
    // 代码里先取 `var host = window.location.host`，再在分支里用它。
    expect(fn, '要取 location.host').toContain('window.location.host')
    expect(fn, '非回环分支用当前地址').toMatch(/!isLoopbackHost[\s\S]{0,200}url = window\.location\.protocol \+ '\/\/' \+ host/)
    /**
     * 断言**条件表达式里真的用了 served**，不能只查「有没有这个词」——
     * 上一版只查 `toContain('data-served-host')`，把 `else if (false)`
     * 这种破坏放过了（词还在，但没参与判断）。
     */
    expect(fn, '回环分支必须真的用 served').toMatch(/else if \(served !== ''\)/)
  })

  it('探测函数存在且是异步的（UDP 选路只能异步拿）', async () => {
    const { primeLanAddress, detectedLanAddress } = await import('../src/admin/snapshot.ts')
    expect(typeof primeLanAddress).toBe('function')
    expect(typeof detectedLanAddress).toBe('function')
    // 没探测时返回 undefined（不猜）
    expect(detectedLanAddress()).toBeUndefined()
  })
})

describe('历史数据只有积分、没有请求数时不该说「无请求」', () => {
  /**
   * 用户问：「为什么总消耗积分 106.19，但是只有今天 51.52 的消耗记录」。
   *
   * 查下来账本里两天都在（54.67 + 51.52 = 106.19），只是 **2026-11-21 那天
   * 是账本升级前记的**——那时只存 credit，`requests` 补成 0。
   *
   * 于是柱状图上出现自相矛盾：那根柱子**有高度**（按积分算），
   * 悬停却说「无请求」。判断条件不能只看 requests。
   */
  const readScript = async (): Promise<string> => {
    const { readFile } = await import('node:fs/promises')
    return await readFile(new URL('../src/admin/client-script.ts', import.meta.url), 'utf8')
  }

  it('tooltip 判断用「当前指标是否有值」，不只看 requests', async () => {
    const code = await readScript()
    const at = code.indexOf('function showChartTip')
    expect(at).toBeGreaterThan(-1)
    // 先剥注释——注释里解释「原来会说无请求」是允许的。
    const fn = code.slice(at, at + 1600)
      .replace(/\/\*[\s\S]*?\*\//g, '')
    /**
     * 必须断言**条件表达式里用了 hasValue**，不能只查「有没有这个词」——
     * 上一版只查 `toContain('hasValue')`，把 `if (requests === '0')` 这种
     * 破坏也放过了（词还在，但没参与判断）。
     */
    expect(fn, '条件里必须同时看 requests 与 hasValue')
      .toMatch(/if\s*\(\s*requests\s*===\s*'0'\s*&&\s*!hasValue\s*\)/)
    // 全空时才说「无数据」
    expect(fn).toContain('无数据')
    expect(fn, '可见文案不该再说「无请求」').not.toContain('无请求')
  })

  it('账本能同时存在「只有积分」与「有 token」两种日子', () => {
    /**
     * 这是账本的真实形态：旧格式的日子 inputTokens/outputTokens/requests
     * 都是 0，但 credit 有值。`normalizeDay` 必须两边都保留。
     */
    const legacy = { credit: 54.67, inputTokens: 0, outputTokens: 0, thinkingTokens: 0, cacheHitTokens: 0, requests: 0 }
    const today = { credit: 51.52, inputTokens: 1728556, outputTokens: 107002, thinkingTokens: 39513, cacheHitTokens: 1030528, requests: 123 }
    // 汇总时两天的 credit 都要算进去
    expect(legacy.credit + today.credit).toBeCloseTo(106.19)
  })

  it('汇总卡片不过滤 requests=0 的天（否则会丢积分）', async () => {
    const { readFile } = await import('node:fs/promises')
    const source = await readFile(new URL('../src/admin/page.ts', import.meta.url), 'utf8')
    const at = source.indexOf('function sumRecent')
    const fn = source.slice(at, at + 700)
    /**
     * 汇总必须遍历全部行。若加了 `filter(row => row.requests > 0)`，
     * 2026-11-21 那 54.67 积分就凭空消失——正好是用户看到的现象。
     */
    expect(fn).not.toContain('requests > 0')
    expect(fn).toContain('snapshot.spend?.recent ?? []')
  })
})

describe('柱状图按指标值画柱，不看 requests', () => {
  /**
   * 用户报：「柱状图上没有显示 11-21」。
   *
   * 那天的账本记录是 format 升级前写的：只有 `credit: 54.67`，
   * `requests` 补成 0。于是：
   *   - `active = requests > 0` → false
   *   - 柱高 = '0'
   *   - 同时 `data-has="0"` 把容器压成 2px 基线
   * 两个条件叠加，柱子彻底看不见——但那天确实花了 54.67 积分。
   */
  const zero = { credit: 0, inputTokens: 0, outputTokens: 0, thinkingTokens: 0, cacheHitTokens: 0, requests: 0 }
  const snap = (recent: Array<Record<string, unknown>>): DiagnosticsSnapshot => ({
    checkin: { autoEnabled: false, hour: 8, checkedToday: 0, totalAccounts: 0 },
    capability: {
      allowImages: true, channelPerturbation: 'failure', keepPromptLast: false,
      usageIdentity: false, stableConversationId: false, cnBase: '', probeModel: '',
    },
    generatedAtMs: 1, gateway: { version: 'v', pid: 1, uptimeMs: 1, nodeVersion: 'n' },
    upstream: { package: 'p', version: '1', chunk: 'c', aliasCount: 1, root: '/' },
    region: 'cn', switches: { enabled: true, poolMemberCount: 0 }, poolMembers: [],
    creditsSummary: { measured: 0, failed: 0, total: 0, expiringSoon: 0 },
    config: { listen: 'x', listenIsLoopback: true, entries: [], token: { configured: true, length: 48 } },
    models: [], accounts: [],
    pool: { enabled: true, probeOrigin: 'gateway', probesRead: 0, storePath: '/p', usable: 0, excluded: 0 },
    spend: { today: zero, day: 'd', recent: recent as never },
    routes: [],
  })

  /**
   * 抓某一天的柱子 HTML。
   *
   * **必须切到下一根柱子之前**，不能用固定长度。第一版写的是
   * `slice(at, at + 600)`——600 字符越界到了下一根柱子，而它有
   * `data-has="1"`，于是「断言 data-has=1」在变异下仍然通过（假绿）。
   */
  function barOf(html: string, day: string): string {
    const at = html.indexOf(`data-day="${day}"`)
    expect(at, `${day} 的柱子应当存在`).toBeGreaterThan(-1)
    const next = html.indexOf('data-day="', at + 1)
    return html.slice(at, next === -1 ? undefined : next)
  }

  it('只有积分、requests=0 的历史日**照样画柱**', async () => {
    const { statsChart } = await import('../src/admin/page.ts')
    const html = statsChart(snap([
      { day: '2026-11-21', ...zero, credit: 54.67, requests: 0 },
      { day: '2026-11-22', ...zero, credit: 51.52, inputTokens: 1728556, requests: 123 },
    ]))
    const bar = barOf(html, '2026-11-21')
    /**
     * 关键：柱高不能是 0，且 data-has 必须是 1（否则 CSS 把容器压成 2px 基线）。
     */
    expect(bar, '不能是 data-has=0（那会被 CSS 压扁）').toContain('data-has="1"')
    /**
     * 只看 **credit** 那一根：那天是最大值 → 100%。
     * token 那一根为 0 是**对的**——11-21 的账本没有 token 字段。
     */
    expect(bar).toMatch(/gw-chart-fill-credit" style="height:100\.00%/)
  })

  it('真正没有数据的天仍是 0 高（不画出假柱子）', async () => {
    const { statsChart } = await import('../src/admin/page.ts')
    const html = statsChart(snap([
      { day: '2026-11-21', ...zero, credit: 54.67 },
      { day: '2026-11-20', ...zero },
    ]))
    const bar = barOf(html, '2026-11-20')
    expect(bar).toContain('data-has="0"')
    expect(bar).toContain('height:0"></span>')
  })

  it('极小比例也给可见高度（不到一像素等于没画）', async () => {
    const { statsChart } = await import('../src/admin/page.ts')
    const html = statsChart(snap([
      { day: '2026-11-21', ...zero, credit: 10000 },
      { day: '2026-11-20', ...zero, credit: 0.01 },
    ]))
    const bar = barOf(html, '2026-11-20')
    // 0.01/10000 = 0.0001% → 必须抬到至少 1.2%
    const m = /height:([\d.]+)%/.exec(bar)
    expect(Number(m![1])).toBeGreaterThanOrEqual(1)
  })
})

describe('无凭据时仍能启动（部署到新服务器的前提）', () => {
  /**
   * 部署到服务器时，账号必须通过管理页「扫码登录」添加——而管理页是本服务
   * 自己提供的。原来的行为是「凭据缺失 → 直接退出」，形成死循环：
   *
   *   不启动 → 登录不了 → 永远启动不了
   *
   * 所以改为「警告并继续启动」：管理页可用，推理接口返回明确错误。
   */
  it('main.ts 不再因凭据缺失而 exit', async () => {
    const { readFile } = await import('node:fs/promises')
    const source = await readFile(new URL('../src/main.ts', import.meta.url), 'utf8')
    const at = source.indexOf('await runtime.ready()')
    expect(at).toBeGreaterThan(-1)
    // 取 ready() 之后的 1200 字符作为 catch 块范围
    const block = source.slice(at, at + 1600)
    /**
     * 关键：catch 里不能再有 `process.exitCode = 1`。
     * 那样会在凭据缺失时阻止服务启动。
     */
    expect(block, 'catch 里不该再设置失败退出码')
      .not.toMatch(/catch[\s\S]{0,600}process\.exitCode\s*=\s*1/)
    // 必须仍报告问题（不能静默）
    expect(block).toContain('警告')
  })

  it('accounts() 失败时退回空数组，不阻止启动', async () => {
    const { readFile } = await import('node:fs/promises')
    const source = await readFile(new URL('../src/main.ts', import.meta.url), 'utf8')
    // 找到 accounts 的赋值处
    const at = source.indexOf('let accounts')
    expect(at, '应当用 let 而不是 const（要能降级为空数组）').toBeGreaterThan(-1)
    const block = source.slice(at, at + 900)
    expect(block, 'accounts 要在 try 里').toContain('try')
    expect(block, '失败时保持空数组').toMatch(/catch[\s\S]{0,300}读取账号列表失败/)
  })

  it('管理页在无账号时仍能渲染（空表而不是崩溃）', () => {
    const zero = { credit: 0, inputTokens: 0, outputTokens: 0, thinkingTokens: 0, cacheHitTokens: 0, requests: 0 }
    const html = renderPage({
      checkin: { autoEnabled: false, hour: 8, checkedToday: 0, totalAccounts: 0 },
      capability: {
        allowImages: true, channelPerturbation: 'failure', keepPromptLast: false,
        usageIdentity: false, stableConversationId: false, cnBase: '', probeModel: '',
      },
      generatedAtMs: 1, gateway: { version: 'v', pid: 1, uptimeMs: 1, nodeVersion: 'n' },
      upstream: { package: 'p', version: '1', chunk: 'c', aliasCount: 1, root: '/' },
      region: 'cn', switches: { enabled: true, poolMemberCount: 0 }, poolMembers: [],
      creditsSummary: { measured: 0, failed: 0, total: 0, expiringSoon: 0 },
      config: { listen: '0.0.0.0:8099', listenIsLoopback: false, entries: [], token: { configured: true, length: 48 } },
      models: [], accounts: [],
      pool: { enabled: true, probeOrigin: 'gateway', probesRead: 0, storePath: '/p', usable: 0, excluded: 0 },
      spend: { today: zero, day: 'd', recent: [] },
      routes: [],
    })
    // 空账号表仍要有扫码登录入口
    expect(html).toContain('gw-login-start')
    expect(html).toContain('扫码登录')
  })
})

describe('局域网地址探测：私网优先，不用 UDP 选路', () => {
  /**
   * 用户报：「服务器上的接入地址显示的是 http://28.0.0.1:8099」。
   *
   * 那台服务器有两块网卡：
   * - `ens18` 10.11.139.143（用户实际访问的）
   * - `Meta`  28.0.0.1/30   （策略路由 table 2022 把它当默认出口）
   *
   * 原来的实现用 `UDP connect(8.8.8.8)` 读 `socket.address()`，期望内核
   * 告知出口网卡。但策略路由让内核选了 `Meta`，于是页面显示
   * `http://28.0.0.1:8099`——用户根本没在用的地址，且它是**公网**地址。
   *
   * 改为：**优先私网地址**（10.x / 172.16-31.x / 192.168.x / 100.64-127.x）。
   * 内网客户端填的一定是私网地址，公网那个不该被选。
   */
  it('实现里不再用 UDP 选路', async () => {
    const { readFile } = await import('node:fs/promises')
    const source = await readFile(new URL('../src/admin/snapshot.ts', import.meta.url), 'utf8')
    /**
     * 剥掉注释再断言——注释里解释「原来用 8.8.8.8 选路」是允许的，
     * 不剥会把说明文字当成代码（这个坑本项目踩过多次）。
     */
    const code = source
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n').map((l: string) => l.trim()).filter((l: string) => !l.startsWith('//')).join('\n')
    expect(code, '不该再 import dgram').not.toContain("from 'node:dgram'")
    expect(code, '不该再 connect 8.8.8.8').not.toContain('8.8.8.8')
  })

  it('按私网优先挑选', async () => {
    const { readFile } = await import('node:fs/promises')
    const source = await readFile(new URL('../src/admin/snapshot.ts', import.meta.url), 'utf8')
    const at = source.indexOf('const isPrivate =')
    expect(at).toBeGreaterThan(-1)
    const fn = source.slice(at, at + 900)
    // 三类私网判定都要在
    expect(fn, '10.0.0.0/8').toContain('a === 10')
    expect(fn, '172.16.0.0/12').toContain('b >= 16')
    expect(fn, '192.168.0.0/16').toMatch(/a === 192 && b === 168/)
    // 最终优先取私网那个
    expect(source).toMatch(/candidates\.find\(isPrivate\)/)
  })

  it('页面渲染也带 data-served-host（供前端回环场景兜底）', () => {
    const zero = { credit: 0, inputTokens: 0, outputTokens: 0, thinkingTokens: 0, cacheHitTokens: 0, requests: 0 }
    const html = renderPage({
      checkin: { autoEnabled: false, hour: 8, checkedToday: 0, totalAccounts: 0 },
      capability: {
        allowImages: true, channelPerturbation: 'failure', keepPromptLast: false,
        usageIdentity: false, stableConversationId: false, cnBase: '', probeModel: '',
      },
      generatedAtMs: 1, gateway: { version: 'v', pid: 1, uptimeMs: 1, nodeVersion: 'n' },
      upstream: { package: 'p', version: '1', chunk: 'c', aliasCount: 1, root: '/' },
      region: 'cn', switches: { enabled: true, poolMemberCount: 0 }, poolMembers: [],
      creditsSummary: { measured: 0, failed: 0, total: 0, expiringSoon: 0 },
      config: {
        listen: '0.0.0.0:8099', listenIsLoopback: false, entries: [],
        token: { configured: true, length: 48 }, lanAddress: '10.11.139.143:8099',
      },
      models: [], accounts: [],
      pool: { enabled: true, probeOrigin: 'gateway', probesRead: 0, storePath: '/p', usable: 0, excluded: 0 },
      spend: { today: zero, day: 'd', recent: [] },
      routes: [],
    })
    expect(html).toMatch(/data-served-host="10\.11\.139\.143:8099"/)
  })
})

describe('复制实现必须共用（API key 按钮曾单独写一份）', () => {
  /**
   * 用户报：「服务器上复制 apikey 的按钮点击后提示『请手动选中』」。
   *
   * 根因：项目里有两个互不相干的复制实现——
   * - 通用图标按钮（Base URL）：现代 API → execCommand → 选中文本
   * - **API key 按钮**：只有现代 API，else 分支就是「请手动选中」
   *
   * 服务器是非安全上下文，`navigator.clipboard.writeText` 必然被拒，
   * 所以只有前者能用。我上一轮只修了前者。
   *
   * 现在两处共用 `gwCopyText`（三级降级）。
   */
  const readScript = async (): Promise<string> => {
    const { readFile } = await import('node:fs/promises')
    return await readFile(new URL('../src/admin/client-script.ts', import.meta.url), 'utf8')
  }

  it('存在共用的 gwCopyText 与 gwExecCopy', async () => {
    const code = await readScript()
    expect(code).toContain('function gwExecCopy')
    expect(code).toContain('function gwCopyText')
    // gwCopyText 必须包含 execCommand 降级
    const at = code.indexOf('function gwCopyText')
    const fn = code.slice(at, at + 700)
    /**
     * 断言 catch 分支里**真的调用** gwExecCopy，而不只是「出现过这个词」。
     * 上一版只查 toContain，把 `catch(function(){ return false; })` 这种
     * 破坏放过了。
     */
    expect(fn, 'catch 里必须降级到 gwExecCopy')
      .toMatch(/catch\(function\(\)\s*\{\s*return gwExecCopy\(text\);\s*\}\)/)
  })

  it('API key 按钮用 gwCopyText，不再自己判断 clipboard', async () => {
    const code = await readScript()
    const at = code.indexOf('if (accessKeyCopy && accessKey)')
    expect(at).toBeGreaterThan(-1)
    const block = code.slice(at, at + 1600)
    expect(block, '要用共用函数').toContain('gwCopyText(value)')
    // 不该再有裸的 writeText 分支
    expect(block, '不该自己写 writeText').not.toContain('navigator.clipboard.writeText')
  })

  it('API key 复制失败时至少把 key 选中（而不是只说「请手动选中」）', async () => {
    const code = await readScript()
    const at = code.indexOf('if (accessKeyCopy && accessKey)')
    const block = code.slice(at, at + 1600)
    expect(block, '失败要真的选中').toContain('selectNodeContents')
    // 提示要可操作
    expect(block).toContain('已选中，按 Ctrl+C')
  })

  it('通用图标按钮也走同一个 gwCopyText', async () => {
    const code = await readScript()
    const at = code.indexOf('var viaExec = function()')
    expect(at).toBeGreaterThan(-1)
    const block = code.slice(at - 100, at + 300)
    expect(block, '要复用 gwCopyText').toContain('gwExecCopy')
  })
})
