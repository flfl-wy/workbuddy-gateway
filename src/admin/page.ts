/**
 * 管理页面渲染。
 *
 * ## 结构参照上游卡片
 *
 * 参考：`dsh-connect-workbuddy` 的 `src/client/WorkBuddyCard.tsx`（MIT，
 *   Copyright (c) 2026 LaoDing）——**分区 tab 栏 + 每个分区一块内容**的组织
 *   方式、tab 的 `role="tablist"/"tab"/"tabpanel"` 无障碍语义、以及
 *   「账号 / 模型 / 能力 / 诊断」这套分区命名，均对齐该项目。
 * 改动：分区改为网关自身的四个面（概览 / 账号 / 配置 / 接入）；交互从 React
 *   `useState` 换成 40 行原生 JS（这是独立进程的静态页，没有构建链）；每个
 *   分区的数据来源是本进程的真实状态，不是宿主的槽位。
 *
 * ## 转义是这一层的核心职责
 *
 * 页面显示的外部数据有两处：账号名（来自 WorkBuddy 上游）与配置值（用户可写）。
 * 不转义就是存储型 XSS。而**这个页面没有认证**，所以一旦被注入，任何能访问
 * 本机 8099 的上下文都会执行它。
 *
 * @module workbuddy-agent-gateway/admin/page
 */

import type { DiagnosticsSnapshot } from './snapshot.ts'
import { SCRIPT } from './client-script.ts'
import { ADMIN_CSS } from './styles.ts'

/**
 * HTML 转义。
 *
 * `&` 必须**第一个**替换，否则后面产生的 `&amp;` 会被再转一次变成
 * `&amp;amp;`，页面显示成字面的 `&amp;`。
 */
export function escapeHtml(value: unknown): string {
  const text = value === null || value === undefined ? '' : String(value)
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/** 毫秒时长说成人话。 */
export function humanDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '—'
  const seconds = Math.floor(ms / 1000)
  if (seconds < 60) return `${String(seconds)} 秒`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${String(minutes)} 分 ${String(seconds % 60)} 秒`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${String(hours)} 小时 ${String(minutes % 60)} 分`
  return `${String(Math.floor(hours / 24))} 天 ${String(hours % 24)} 小时`
}

/** epoch 毫秒格式化（本机时区）。 */
export function humanTime(ms: number | undefined): string {
  if (ms === undefined) return '—'
  const date = new Date(ms)
  if (Number.isNaN(date.getTime())) return '—'
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${String(date.getFullYear())}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
    + `${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** 相对时间（「3 分钟前」/「3 分钟后」）。 */
export function relativeTime(ms: number | undefined, nowMs: number): string {
  if (ms === undefined) return '—'
  const delta = ms - nowMs
  const abs = Math.abs(delta)
  const units: Array<[number, string]> = [
    [86_400_000, '天'], [3_600_000, '小时'], [60_000, '分'], [1000, '秒'],
  ]
  for (const [size, label] of units) {
    if (abs >= size) {
      const value = Math.floor(abs / size)
      return delta >= 0 ? `${String(value)} ${label}后` : `${String(value)} ${label}前`
    }
  }
  return '刚刚'
}

/** 配置值展示。 */
export function renderValue(value: unknown): string {
  if (Array.isArray(value)) {
    return value.length === 0 ? '（空）' : value.map(entry => String(entry)).join(', ')
  }
  if (value === undefined) return '（未设置）'
  if (value === '') return '（空字符串）'
  if (typeof value === 'boolean') return value ? 'true（开）' : 'false（关）'
  if (typeof value === 'object' && value !== null) return JSON.stringify(value)
  return String(value)
}

const SOURCE_LABELS: Record<string, string> = {
  default: '默认值',
  file: '配置文件',
  env: '环境变量',
  cli: '命令行',
}

/**
 * 恢复时间的来源（上游 `probe.ts` 的 `cooldownOf` 分四种，外加网关的实测）。
 *
 * 显示来源是为了让用户判断这个时间有多可信：`Retry-After` 头最准，
 * `upstream-message` 是从错误正文里读出来的一句话，`upstream-tips` 是固定
 * 冷却（模型忙时 30 分钟），`quota-refresh` 是本月额度刷新时刻。
 */
const RETRY_SOURCE_LABELS: Record<string, string> = {
  'retry-after': '来自响应头 Retry-After',
  'upstream-message': '来自上游错误正文',
  'quota-refresh': '本月额度刷新时刻',
  'upstream-tips': '上游固定冷却',
  'live-request': '实测请求得出',
}

/**
 * 恢复时间说成人话：「约 87 分钟后」/「已可重试」。
 *
 * 刻意不用精确到秒——那会暗示这个时间很精确，而它其实是上游的一个估计。
 * 已经过去的时间点显示「已可重试」，因为在池判定里它下次就会被重新尝试。
 */
export function retryLabel(retryAtMs: number | undefined, nowMs: number): string {
  if (retryAtMs === undefined) return ''
  const deltaMs = retryAtMs - nowMs
  if (deltaMs <= 0) return '已可重试'
  const minutes = Math.round(deltaMs / 60_000)
  if (minutes < 60) return `约 ${String(minutes)} 分钟后`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `约 ${String(hours)} 小时后`
  const days = Math.round(hours / 24)
  return `约 ${String(days)} 天后`
}

/**
 * 「当日消耗 Token」那一格的主数字：**输入 + 输出的总数**。
 *
 * 用户要求「不用分输入和输出，显示总 tokens」——一个数比 `57 / 411` 更容易
 * 一眼读懂。
 *
 * 用千分位缩写（12.3k）而不是原样：token 数动辄上万，顶部一行宽度有限。
 */
export function tokenLabel(snapshot: DiagnosticsSnapshot): string {
  if (snapshot.spend === undefined) return '—'
  const { inputTokens, outputTokens } = snapshot.spend.today
  const total = inputTokens + outputTokens
  if (total === 0) return '0'
  return abbreviateCount(total)
}

/**
 * 「当日消耗 Token」右侧的内联小字：**缓存命中率**（命中数 ÷ 输入数）。
 *
 * 它不再单独占一行副标题，而是与总 token 显示在同一行（用户要求）。
 *
 * ## 为什么要把这个数显出来
 *
 * 主数字是「输入 + 输出」的总量，而输入里可能**大部分是缓存命中**。
 * 上游的计费口径是「缓存几乎免费」——实测便宜 **97%**：
 *
 * ```
 * 第 1 次（无缓存）prompt=2407 cached=0     → credit=0.08
 * 第 2 次（有缓存）prompt=2407 cached=2176  → credit=0.01
 * ```
 *
 * 所以「总量」和「实际花钱的量」差别很大。不标出来，用户会以为
 * 1.25M token 花了 1.25M 的钱，而其中八成是缓存。
 *
 * ## 什么时候不显示
 *
 * 没有缓存命中时返回空串——一个「缓存命中 0.0%」的小字只增加噪音。
 * 这正是用户之前「去掉详情」与现在「显示缓存」两个要求之间的平衡点：
 * 只在**真的有缓存**时才占那一行。
 */
export function tokenCacheNote(snapshot: DiagnosticsSnapshot): string {
  if (snapshot.spend === undefined) return ''
  const { cacheHitTokens, inputTokens } = snapshot.spend.today
  if (cacheHitTokens <= 0) return ''
  /**
   * 显示**命中率**而不是绝对值。
   *
   * ## 为什么比率比绝对数更有用
   *
   * 用户看到「其中缓存 832.8k」时，还得自己心算「这算多还是少」。而
   * 「缓存命中 68.4%」直接回答了这个比例问题——它才是能横向比较的指标
   * （跨天、跨模型、跨协议）。
   *
   * ## 分母是输入而不是总量
   *
   * 缓存只作用于**输入**（`prompt_tokens`），输出从来不走缓存。所以
   * 分母必须用 `inputTokens`，用 `input + output` 会稀释掉真实命中率。
   *
   * ## 兜底
   *
   * `cacheHitRate` 由快照算好（`SpendLedgerStore.cacheHitRate`，含封顶 1）。
   * 若它缺席（旧快照 / 输入为 0），就地用两个计数算一次，避免显示空白。
   */
  const rate = snapshot.spend.cacheHitRate
    ?? (inputTokens > 0 ? Math.min(1, cacheHitTokens / inputTokens) : undefined)
  if (rate === undefined) return ''
  /**
   * 内联形态：与总 token **同一行**（用户要求），不是下一行的副标题。
   * 用独立 class 而不是复用小号字，因为这里要贴在大数字右侧、
   * 垂直居中对齐，与小标题那一行不是一套规则。
   */
  return `<span class="gw-credits-stat-inline">缓存命中 ${escapeHtml((rate * 100).toFixed(1))}%</span>`
}

/** 把大数字缩写成 12.3k / 1.2M，保留一位小数（够看，不啰嗦）。 */
export function abbreviateCount(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0'
  if (value < 10_000) return String(Math.round(value))
  if (value < 1_000_000) return `${(value / 1_000).toFixed(1)}k`
  return `${(value / 1_000_000).toFixed(1)}M`
}

/** 账号表「探测结果」列要显示什么。单独成函数以免模板里嵌太多三元。 */
export interface ProbeCellEntry {
  probeOutcome?: string
  probeAtMs?: number
  retryAtMs?: number
  retrySource?: string
  /** 用哪个模型探测的（限流按模型判定，所以要显示出来）。 */
  probeModelId?: string
}

/**
 * 渲染「探测结果」这一格。
 *
 * 内容分四行（有就显示，没有就省）：
 * 1. 结论徽标（ok / rate-limited / …）
 * 2. **哪个模型**探测的——限流是按模型判定的，不写模型「限流」就没有前提
 * 3. 探测时间（多久以前）
 * 4. 恢复时间：**具体时刻** + **约多久**。只给相对时间看不出什么时候回来处理，
 *    只给绝对时间又要自己减一遍，两个都给才不用心算。
 */

/**
 * 一段可复制的地址 + 复制图标。地址由**前端**用当前访问的 host 拼出来。
 *
 * ## 为什么不在服务端拼好
 *
 * 监听 `0.0.0.0` 时 `config.listen` 就是 `0.0.0.0:8099`——那**不是能用的地址**，
 * 客户端填进去连不上。而在服务端也无法知道用户是通过哪个地址访问的
 *（可能走局域网 IP、可能走域名、可能走反向代理）。
 *
 * 只有在浏览器里拿到的 `location.host` 一定是对的：它正是用户此刻
 * 能连通的地址。
 *
 * 所以服务端只渲染一个占位 `data-base-url` 容器，脚本读 `location.host`
 * 填进去；同时把复制用的值也设成同一个串。
 *
 * @param suffix 协议路径后缀（Anthropic 需要 `/anthropic`）
 */
export function copyableUrl(suffix: string, lanAddress?: string): string {
  /**
   * 服务端渲染一个**不含 host** 的占位：
   * - `data-path-suffix` 告诉我们该拼什么后缀
   * - 脚本用 `location.host` 填 code 文本与 data-copy
   *
   * 初始文本放 `http://…<suffix>` 作为无 JS 时的降级显示。
   */
  return `<span class="gw-copyable" data-path-suffix="${escapeHtml(suffix)}" data-served-host="${escapeHtml(lanAddress ?? '')}">
    <code data-base-url>${lanAddress === undefined ? 'http://…' : `http://${escapeHtml(lanAddress)}`}${escapeHtml(suffix)}</code>
    <button type="button" class="gw-copy-icon" data-copy="" data-copy-from="sibling-code"
      title="复制" aria-label="复制">
      <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false">
        <path fill="currentColor" d="M6 2a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2h4a2 2 0 0 0 2-2V4a2 2 0 0 0-2-2H6Zm0 1.5h4a.5.5 0 0 1 .5.5v6a.5.5 0 0 1-.5.5H6a.5.5 0 0 1-.5-.5V4a.5.5 0 0 1 .5-.5Z"/>
        <path fill="currentColor" d="M3.5 5.5a.75.75 0 0 0-1.5 0v6A3 3 0 0 0 5 14.5h4a.75.75 0 0 0 0-1.5H5a1.5 1.5 0 0 1-1.5-1.5v-6Z"/>
      </svg>
    </button>
  </span>`
}

export function probeCell(entry: ProbeCellEntry, nowMs: number): string {
  if (entry.probeOutcome === undefined) return '<span class="gw-badge">未测试</span>'
  const ok = entry.probeOutcome === 'ok'
  const parts: string[] = [
    `<span class="gw-badge ${ok ? 'gw-badge-good' : 'gw-badge-bad'}">${escapeHtml(entry.probeOutcome)}</span>`,
  ]
  /**
   * 模型与探测时间合并成一行，用 `·` 分隔。
   *
   * 原来它们各占一行，加上结论徽标与恢复时间就是 4 行——把整行撑到 82px，
   * 而账号名其实早就够宽了。合并后是 2~3 行，行高回到 60px 左右。
   * 两者都是「次要信息」，放一行不影响可读性。
   */
  if (entry.probeModelId !== undefined && entry.probeModelId !== '') {
    const when = entry.probeAtMs === undefined ? '' : ` · ${relativeTime(entry.probeAtMs, nowMs)}`
    parts.push(`<span class="gw-probe-model" title="限流是按模型判定的：同一个账号换一个模型探测可能可用">${escapeHtml(entry.probeModelId)}${escapeHtml(when)}</span>`)
  } else if (entry.probeAtMs !== undefined) {
    parts.push(`<span class="gw-muted">${escapeHtml(relativeTime(entry.probeAtMs, nowMs))}</span>`)
  }
  if (entry.retryAtMs !== undefined) {
    const source = RETRY_SOURCE_LABELS[entry.retrySource ?? ''] ?? entry.retrySource ?? '上游给出'
    parts.push(
      `<span class="gw-retry" title="${escapeHtml(source)}">${escapeHtml(humanTime(entry.retryAtMs))} · ${escapeHtml(retryLabel(entry.retryAtMs, nowMs))}</span>`,
    )
  }
  return parts.join('<br>')
}

function sourceBadge(source: string): string {
  return `<span class="gw-src gw-src-${escapeHtml(source)}">${escapeHtml(SOURCE_LABELS[source] ?? source)}</span>`
}

/**
 * 「统计」分栏顶部的三个汇总卡片：30 天内的积分 / 请求次数 / token 总量。
 *
 * ## 为什么单独成卡片而不是放表格里
 *
 * 表格回答「哪天花了多少」，卡片回答「这一个月总共多少」。后者是打开页面
 * 第一眼要看的数，不该让人去表格底部找合计行。
 */
export function statsSummary(snapshot: DiagnosticsSnapshot): string {
  if (snapshot.spend === undefined) return ''
  const sum = sumRecent(snapshot)
  const card = (label: string, value: string, unit: string): string =>
    `<div class="gw-stat-card">
      <span class="gw-stat-card-label">${escapeHtml(label)}</span>
      <span class="gw-stat-card-value">${escapeHtml(value)}<span class="gw-stat-card-unit">${escapeHtml(unit)}</span></span>
    </div>`
  /**
   * 只输出三张卡片。
   *
   * 原来这里还有一行说明「最近 30 天内有记录的 N 天。数据来自上游响应里的
   * usage，只统计成功请求。」——按用户要求去掉了。整段的说明统一放在
   * 「用量统计」标题下方（见 `renderPage` 的统计面板），一句话讲清，
   * 不在卡片和图表两处重复。
   */
  return `<div class="gw-stat-cards">
    ${card('消耗积分', formatCredits(sum.credit), '')}
    ${card('请求次数', String(sum.requests), '次')}
    ${card('Tokens', formatTokens(sum.inputTokens + sum.outputTokens), '')}
  </div>`
}

/** 把 `spend.recent` 逐字段求和。统计面板的卡片与柱状图都用它。 */
function sumRecent(snapshot: DiagnosticsSnapshot): {
  credit: number
  inputTokens: number
  outputTokens: number
  thinkingTokens: number
  cacheHitTokens: number
  requests: number
} {
  const sum = { credit: 0, inputTokens: 0, outputTokens: 0, thinkingTokens: 0, cacheHitTokens: 0, requests: 0 }
  for (const row of snapshot.spend?.recent ?? []) {
    sum.credit += row.credit
    sum.inputTokens += row.inputTokens
    sum.outputTokens += row.outputTokens
    sum.thinkingTokens += row.thinkingTokens
    sum.cacheHitTokens += row.cacheHitTokens
    sum.requests += row.requests
  }
  return sum
}

/** 柱状图可选的两种指标。 */
export type StatsMetric = 'credit' | 'tokens'

/**
 * 「统计」分栏的柱状图：最近 30 天逐日用量。
 *
 * ## 为什么用纯 CSS/SVG 而不引图表库
 *
 * 本项目的前提是**内网 / 离线可用**，不能依赖 CDN。而这里只需要「按天的
 * 竖条」——用 flex + `height` 百分比就够，不需要坐标系、缩放、tooltip 库。
 * 引入 ECharts/Chart.js（几百 KB）只为画 30 个矩形不划算。
 *
 * ## 两种指标用同一个 DOM 结构
 *
 * 切换只改变柱高与标题，不重建结构——客户端脚本只需交换 `style.height`
 * 与 `data-*`，避免整块重新渲染（那会闪一下）。所以两套数据都写进 DOM，
 * 由 CSS 类决定显示哪套。
 *
 * ## 没有记录的天保留占位
 *
 * 与表格不同：表格过滤空白天（否则破折号淹没数据），但柱状图**必须**保留
 * ——时间轴要连续，缺一天就少一根柱子会让日期错位，读者会误以为那两天
 * 相邻。
 */
export function statsChart(snapshot: DiagnosticsSnapshot): string {
  if (snapshot.spend === undefined) return ''
  const rows = snapshot.spend.recent
  if (rows.length === 0) return ''

  const ordered = [...rows].sort((a, b) => (a.day < b.day ? -1 : (a.day > b.day ? 1 : 0)))
  const maxCredit = Math.max(...ordered.map(r => r.credit), 0)
  const maxTokens = Math.max(...ordered.map(r => r.inputTokens + r.outputTokens), 0)

  const bars = ordered.map(row => {
    const tokens = row.inputTokens + row.outputTokens
    const creditPct = maxCredit > 0 ? (row.credit / maxCredit) * 100 : 0
    const tokenPct = maxTokens > 0 ? (tokens / maxTokens) * 100 : 0
    /**
     * 柱高：**按指标本身是否有值决定**，不看 `requests`。
     *
     * ## 曾经按 requests 判断，导致历史数据画不出来
     *
     * 用户报「柱状图上没有显示 11-21」——那天的账本记录是 format 升级前
     * 写下的，只有 `credit: 54.67`，`requests` 补成 0。
     * 于是 `active=false` → 柱高 0，同时 `data-has="0"` 又把容器压成 2px
     * 基线，两个条件叠加，柱子彻底看不见。
     *
     * 但那天**确实花了 54.67 积分**，柱状图不画它就是漏数据。
     *
     * 现在改成：`pct > 0` 就画，并给一个最小可见高度（否则 0.5% 的柱子
     * 不到一像素，看起来仍像没数据）。
     */
    const floor = (pct: number): string =>
      pct > 0 ? `${Math.max(pct, 1.2).toFixed(2)}%` : '0'
    /**
     * 悬停提示的数据**写进 data 属性**，由客户端脚本渲染成一个浮层。
     *
     * 为什么不用原生 `title`：
     * - 原生 tooltip 有约 1 秒延迟，且不同浏览器的延迟不一致
     * - 样式完全不可控（不能跟随主题、不能多行排版）
     * - 触屏设备上根本不显示
     *
     * 这里把「日期 + 当日消耗」两行必需信息拆成两个属性，脚本按当前指标
     * 挑一个显示——所以切换指标时提示也跟着变，不需要重新渲染 DOM。
     */
    return `<div class="gw-chart-bar"
      data-day="${escapeHtml(row.day)}"
      data-credit-label="${escapeHtml(`${formatCredits(row.credit)} 积分`)}"
      data-tokens-label="${escapeHtml(`${formatTokens(tokens)} token`)}"
      data-requests="${String(row.requests)}"
      data-credit="${creditPct.toFixed(2)}" data-tokens="${tokenPct.toFixed(2)}"
      data-has="${row.credit > 0 || tokens > 0 ? '1' : '0'}">
      <span class="gw-chart-fill gw-chart-fill-credit" style="height:${floor(creditPct)}"></span>
      <span class="gw-chart-fill gw-chart-fill-tokens" style="height:${floor(tokenPct)}"></span>
    </div>`
  }).join('\n      ')

  /** 只标首、中、尾三个日期，避免 30 个标签挤成一团。 */
  const mid = ordered[Math.floor(ordered.length / 2)]
  const fmt = (d: string): string => d.slice(5)   // YYYY-MM-DD → MM-DD
  const axis = `<div class="gw-chart-axis">
    <span>${escapeHtml(fmt(ordered[0]?.day ?? ''))}</span>
    <span>${escapeHtml(fmt(mid?.day ?? ''))}</span>
    <span>${escapeHtml(fmt(ordered[ordered.length - 1]?.day ?? ''))}</span>
  </div>`

  /**
   * 图表本身不再带分组标题与说明文字。
   *
   * 「近 30 天内数据统计」这句话按用户要求放在**「用量统计」标题下方**
   * 作为整段的说明（见 `renderPage` 的统计面板），而不是图表的独立标题——
   * 那样会让页面看起来有两层「标题」，层级反而更乱。
   *
   * 卡片自己的小标题 `gw-chart-title`（每日用量）保留：它说明这张图画的是
   * 什么，与整段说明职责不同。
   */
  return `<div class="gw-chart-block" id="gw-chart-block" data-metric="credit">
    <div class="gw-chart-head">
      <h3 class="gw-chart-title">每日用量</h3>
      <div class="gw-chart-switch" role="group" aria-label="切换图表指标">
        <button type="button" class="gw-chart-switch-btn gw-chart-switch-active" data-metric="credit" aria-pressed="true">积分</button>
        <button type="button" class="gw-chart-switch-btn" data-metric="tokens" aria-pressed="false">Tokens</button>
      </div>
    </div>
    <div class="gw-chart" role="img" aria-label="最近 30 天每日用量柱状图">
      ${bars}
    </div>
    ${axis}
  </div>`
}

/** 渲染整页。 */
export function renderPage(snapshot: DiagnosticsSnapshot): string {

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>WorkBuddy 网关</title>
<style>${ADMIN_CSS}</style>
</head>
<body>
<div class="gw-shell">

  <header class="gw-header">
    <div class="gw-header-icon">🤖</div>
    <div class="gw-header-copy">
      <h1 class="gw-title">WorkBuddy 网关</h1>
      <p class="gw-subtitle">把本机登录的 WorkBuddy 积分暴露成 OpenAI / Anthropic 兼容 API</p>
    </div>
  </header>

  <!--
    顶部概览：三栏等价（可用 / 异常 / 总积分），按此顺序。
    三栏同权——同样的字号/字重/列宽，只有语义色不同（可用=绿、异常=红）。
    说明文本（3 天内到期、多账号之和口径）已按要求去掉：
      到期金额在「账号」分栏的积分列里按账号显示，口径说明在 docs 里。
  -->
  <div class="gw-credits-summary">
    <div class="gw-credits-stat" title="当前可正常参与请求的账号数">
      <span class="gw-credits-stat-label">可用账号</span>
      <span class="gw-credits-stat-value good">${String(snapshot.pool.usable)}</span>
    </div>
    <div class="gw-credits-stat" title="被池判定为出池的账号（限流 / 积分耗尽 / 凭据过期等）">
      <span class="gw-credits-stat-label">异常账号</span>
      <span class="gw-credits-stat-value ${snapshot.pool.excluded > 0 ? 'bad' : ''}">${String(snapshot.pool.excluded)}</span>
    </div>
    <div class="gw-credits-stat" title="所有账号的有余额读数之和。请求具体走哪个账号由池排序决定，所以它不是「我还能花多少」。">
      <span class="gw-credits-stat-label">总积分</span>
      <span class="gw-credits-stat-value">${formatCredits(snapshot.creditsSummary.total)}</span>
    </div>
    <div class="gw-credits-stat" title="今天经过本网关的请求一共消耗了多少积分。数据来自上游响应里的扣费读数，只统计成功请求；直接在桌面 App 里的使用不在其中。">
      <span class="gw-credits-stat-label">当日消耗积分</span>
      <span class="gw-credits-stat-value">${snapshot.spend === undefined ? '—' : formatCredits(snapshot.spend.today.credit)}</span>
    </div>
    <div class="gw-credits-stat" title="今天经过本网关的请求一共用了多少 token（输入 + 输出的总数，输出含思考 token）。数据来自上游响应里的 usage，只统计成功请求；直接在桌面 App 里的使用不在其中。">
      <span class="gw-credits-stat-label">当日消耗 Token</span>
      <span class="gw-credits-stat-value">${tokenLabel(snapshot)}${tokenCacheNote(snapshot)}</span>
    </div>
  </div>


  <div class="gw-panels" role="tablist" aria-label="网关分区">
    ${tab('accounts', '账号')}
    ${tab('models', '模型')}
    ${tab('capability', '能力')}
    ${tab('config', '配置')}
    ${tab('access', '接入')}
    ${tab('stats', '统计')}
    ${tab('journal', '日志')}
  </div>

  <!-- 概览 -->
  <!-- 账号 -->
  <section class="gw-panel" id="gw-panel-accounts" role="tabpanel" aria-labelledby="gw-tab-accounts" hidden>
    <details class="gw-fold">
      <summary>添加账号</summary>
      <div class="gw-fold-body">
      <div class="gw-actions" style="margin:var(--sp-3) 0 var(--sp-2)">
        <button type="button" class="gw-btn" id="gw-login-start">扫码登录</button>
        <span class="gw-badge" id="gw-login-status">未开始</span>
      </div>
      <p class="gw-section-hint">
        扫码后凭据直接写进本机凭据库，<strong>不需要 DSH 插件在场</strong>——
        这是网关能独立使用的前提。桌面 App 的登录不受影响。
      </p>
      <div id="gw-login-box" hidden>
        <p class="gw-section-hint" style="margin:10px 0 6px">
          点「打开登录页」在浏览器完成授权（<span id="gw-login-countdown">10:00</span> 内有效）：
        </p>
        <p><a id="gw-login-url" href="#" target="_blank" rel="noreferrer" class="gw-cell-mono"></a></p>
        <div class="gw-actions">
          <button type="button" class="gw-btn" id="gw-login-open">打开登录页</button>
          <button type="button" class="gw-btn" id="gw-login-copy">复制链接</button>
          <button type="button" class="gw-btn" id="gw-login-cancel">取消</button>
        </div>
      </div>
      <div id="gw-login-result"></div>
      </div>
    </details>

    <details class="gw-fold">
      <summary>账号迁移</summary>
      <div class="gw-fold-body">
      <div class="gw-actions" style="margin:var(--sp-3) 0 var(--sp-2)">
        <button type="button" class="gw-btn" id="gw-acct-export-open" data-accounts="${escapeHtml(JSON.stringify(snapshot.accounts.map((entry, index) => ({ index, name: entry.name, ...(entry.alias === undefined ? {} : { alias: entry.alias }) }))))}">导出账号…</button>
        <label class="gw-btn" style="cursor:pointer">
          导入文件
          <input type="file" id="gw-acct-file" accept=".json,application/json" style="display:none">
        </label>
        <span class="gw-badge" id="gw-acct-status">未开始</span>
      </div>
      <p class="gw-section-hint">
        导出的文件里含 <strong>access_token 明文</strong>——拿到它就能花这些账号的积分。
        请只放在可信位置，导入完成后及时删除。
        <br>格式与 <code>dsh-connect-workbuddy</code> 互通（顶层 snake_case 的 JSON 数组），
        可以直接从插件那边导过来，也可以导到另一台部署了本网关的机器上。
      </p>
      <div id="gw-acct-preview"></div>
      </div>
    </details>

    <details class="gw-fold">
      <summary>每日签到
        <span class="gw-fold-summary-note">
          <span class="gw-badge ${snapshot.checkin.autoEnabled ? 'gw-badge-good' : ''}" id="gw-checkin-status">${snapshot.checkin.autoEnabled ? '自动签到已开启' : '自动签到未开启'}</span>
          <span class="gw-muted">今天 ${String(snapshot.checkin.checkedToday)}/${String(snapshot.checkin.totalAccounts)} 已签</span>
        </span>
      </summary>
      <div class="gw-fold-body">
      <div class="gw-actions" style="margin:var(--sp-3) 0 var(--sp-2)">
        <button type="button" class="gw-btn" id="gw-checkin-all">一键签到所有账号</button>
        <label class="gw-check-label">
          <input type="checkbox" id="gw-checkin-auto"${snapshot.checkin.autoEnabled ? ' checked' : ''}>
          每天早上 ${String(snapshot.checkin.hour)}:00 自动签到
        </label>
        <button type="button" class="gw-btn" id="gw-checkin-save">保存自动签到</button>
      </div>
      <p class="gw-section-hint">
        签到是<strong>真实领取</strong>：会在你勾选进池的账号上领取当日奖励（企业 / 教育版账号会自动跳过）。
        签到前会先读状态，<strong>已签到的不重复领取</strong>。
        ${snapshot.checkin.scheduler === undefined || !snapshot.checkin.autoEnabled
          ? ''
          : `<br>今天（${escapeHtml(snapshot.checkin.scheduler.today)}）${snapshot.checkin.scheduler.doneToday ? '✅ 已自动执行' : '⏳ 尚未执行'}`
            + (snapshot.checkin.scheduler.failures > 0 ? `，连续失败 ${String(snapshot.checkin.scheduler.failures)} 次` : '')
            // `nextAtMs` 为 0 表示**从未安排**（未启用或刚启动）。把它渲染成
            // 1970-01-01 是一个真实缺陷：它看起来像一个有效但荒谬的时间，而
            // 真相是「没有下一次」。所以这种情况下不显示时间。
            + (snapshot.checkin.scheduler.nextAtMs > 0
              ? `，下次自动执行 ${escapeHtml(humanTime(snapshot.checkin.scheduler.nextAtMs))}`
              : '')}
      </p>
      <div id="gw-checkin-result"></div>
      </div>
    </details>

    <details class="gw-fold" open>
      <summary>账号池
        <span class="gw-fold-summary-note">
          <span class="gw-badge ${snapshot.pool.enabled ? 'gw-badge-good' : ''}" id="gw-pool-status">${snapshot.pool.enabled ? '已开启' : '未开启'}</span>
          <span class="gw-muted">${String(snapshot.accounts.length)} 个账号 · ${String(snapshot.pool.usable)} 可用</span>
        </span>
      </summary>
      <div class="gw-fold-body">
      <div class="gw-actions" style="margin:var(--sp-3) 0 var(--sp-2)">
        <label class="gw-check-label">
          <input type="checkbox" id="gw-pool-enabled"${snapshot.pool.enabled ? ' checked' : ''}>
          启用自动换号
        </label>
        <button type="button" class="gw-btn" id="gw-pool-save">保存账号池配置</button>
        <button type="button" class="gw-btn" id="gw-refresh-all"
          title="给所有账号换新的 access / refresh token。不花积分，但每个账号会发一次上游 OAuth 请求">一键续期</button>
        <button type="button" class="gw-btn" id="gw-probe-all"
          data-reprobe="${escapeHtml((snapshot.reprobeIndexes ?? []).join(','))}"
          title="用网关自己发一次真实请求，测出每个账号能不能用。会消耗积分（每账号约 25k token）">探测可用性</button>
        <select id="gw-probe-model" title="用哪个模型来探测。结论依赖模型——不同模型的限流阈值与忙闲状态不同，同一个账号用 flash 探测可能 ok，用 pro 可能 model-busy。选好会记住。">
          ${/*
            列出**全部**模型（不只是已启用的），并带上倍率：
            倍率直接决定探测花多少钱，是选模型时最该看的信息。
            未启用的模型**不标出来**：选择器里所有模型都是可选的，
            标一个「未启用」只会让人以为它不能用。探测走的是上游的探测通道，
            不经过网关的模型白名单，任何模型都能拿去探。
          */''}
          ${(() => {
            /** 配置里记住的探测模型（空 = 用第一个模型）。 */
            const savedProbeModel = snapshot.capability === undefined ? '' : snapshot.capability.probeModel;
            const fallbackProbeModel = savedProbeModel !== '' ? savedProbeModel : (snapshot.models[0]?.id ?? '');
            return snapshot.models.map(model =>
            `<option value="${escapeHtml(model.id)}"${model.id === fallbackProbeModel ? ' selected' : ''}>${escapeHtml(model.id)}（×${String(model.multiplier)}）</option>`).join('');
          })()}
        </select>
        <span class="gw-badge" id="gw-probe-status">${snapshot.pool.probeOrigin === 'gateway'
          ? `网关实测 ${String(snapshot.pool.probesRead)} 条`
          : (snapshot.pool.probeOrigin === 'upstream' ? '未探测（显示的是上游数据）' : '未探测')}</span>
      </div>
      <p class="gw-section-hint">
        勾选哪些账号可以参与轮换——<strong>被勾选的全部账号都会参与</strong>，没有次数上限。
        <strong>未勾选任何账号时</strong>，池会退到「上游默认解析」
        （跟随桌面 App 当前登录），而不是在池内排序——这是最容易误解的一点，所以单独说明。
        保存后网关会自动重启一次使其生效。
      </p>
    ${snapshot.accounts.length === 0
      ? '<div class="gw-empty">没有读到账号。请先在 WorkBuddy 桌面 App 登录</div>'
      : `<table class="gw-table">
      <thead><tr>
        <th style="width:56px;white-space:nowrap" title="勾选＝允许它参与轮换并花它的积分">入池</th>
        <th style="width:210px">账号</th>
        <th style="width:132px">积分</th>
        <th style="width:90px">今日签到</th>
        <th style="width:136px">凭据到期</th>
        <th style="width:136px">探测结果</th>
        <th style="width:150px">操作</th>
      </tr></thead>
      <tbody>
      ${snapshot.accounts.map((entry, index) => `<tr>
        <td><input type="checkbox" data-pool-index="${String(index)}"${entry.inPool ? ' checked' : ''}></td>
        <td class="gw-cell-strong"><span class="gw-account-name" title="${escapeHtml(entry.name + (entry.alias === undefined ? '' : '（' + entry.alias + '）'))}">${escapeHtml(entry.name)}${entry.alias === undefined
          ? ''
          : `<span class="gw-alias" title="你给这个账号记的备注">（${escapeHtml(entry.alias)}）</span>`}</span>${entry.isCurrent ? '<span class="gw-current-badge" title="此刻正在服务请求的账号">当前使用</span>' : ''}</td>
        <td>${entry.credits === undefined
          ? `<span class="gw-badge gw-badge-bad" title="${escapeHtml(entry.creditsError ?? '未查询')}">读取失败</span>`
          : `<span class="gw-cell-mono">${formatCredits(entry.credits.total)}</span>`
            + (entry.credits.expiringSoon !== undefined && entry.credits.expiringSoon > 0
              ? `<br><span class="gw-badge gw-badge-warn">临期 ${formatCredits(entry.credits.expiringSoon)}</span>`
              : '')}</td>
        <td>${entry.checkedInToday === undefined
          ? '<span class="gw-badge" title="没有读到签到状态">未读取</span>'
          : entry.checkedInToday
            ? '<span class="gw-badge gw-badge-good">已签到</span>'
            : '<span class="gw-badge gw-badge-warn">未签到</span>'}</td>
        <td class="gw-muted">${escapeHtml(humanTime(entry.expiresAtMs))}<br><span class="gw-badge">${escapeHtml(relativeTime(entry.expiresAtMs, snapshot.generatedAtMs))}</span></td>
        <td id="gw-probe-cell-${String(index)}" class="gw-probe-cell">${probeCell(entry, snapshot.generatedAtMs)}</td>
        <td class="gw-row-actions">
          <button type="button" class="gw-btn gw-btn-alias gw-btn-mini" data-alias-index="${String(index)}" data-alias-value="${escapeHtml(entry.alias ?? '')}" title="给这个账号记一个备注，方便辨认是谁的">备注</button>
          <button type="button" class="gw-btn gw-btn-probe gw-btn-mini" data-probe-index="${String(index)}"
            title="用真实请求测这个账号现在能不能用（会消耗积分：约 25k token）">测试</button>
          <button type="button" class="gw-btn gw-btn-danger gw-btn-mini" data-remove-index="${String(index)}" data-remove-name="${escapeHtml(entry.name)}" title="从本机凭据库删除这个账号">删除</button>
        </td>
      </tr>`).join('\n      ')}
      </tbody></table>`}
      </div>
    </details>
  </section>

  <!-- 模型（可配置，页面上可写） -->
  <section class="gw-panel" id="gw-panel-models" role="tabpanel" aria-labelledby="gw-tab-models" hidden>
    <h2 class="gw-section-title">模型
      <span class="gw-badge">${String(snapshot.models.length)} 个</span>
      <span class="gw-badge gw-badge-good">${String(snapshot.models.filter(m => m.enabled).length)} 启用</span>
      <span class="gw-badge">${String(snapshot.models.filter(m => m.imageAllowed).length)} 可收图</span>
    </h2>
    <p class="gw-section-hint">
      勾选后点「保存」写入配置文件。<strong>保存后网关会自动重启一次</strong>，让你马上就用上新配置，
      不需要手动重启。
      页面上显示的是<strong>当前正在生效</strong>的配置，不是草稿。
      已勾选的模型排在前面；未勾选的也一并列出（灰显），方便随时勾回来。
    </p>
    ${snapshot.modelsError === undefined ? '' : `<div class="gw-empty" style="border-color:var(--gw-bad);color:var(--gw-bad)">
      读取模型目录失败：${escapeHtml(snapshot.modelsError)}<br>
      <span class="gw-muted">账号表与健康检查不受影响。可检查账号是否可用，或稍后刷新。</span>
    </div>`}
    ${snapshot.models.length === 0 && snapshot.modelsError === undefined
      ? '<div class="gw-empty">没有读到模型。先确认账号可用，然后点下面的「从 WorkBuddy 刷新」。</div>'
      : `<div class="gw-actions" id="gw-model-actions">
        <button type="button" class="gw-btn" id="gw-model-save">保存模型配置</button>
        <button type="button" class="gw-btn" id="gw-model-reset">放弃修改</button>
        <button type="button" class="gw-btn" id="gw-model-refresh" title="重新从上游读取模型目录（会发起一次真实请求，不消耗积分）">从 WorkBuddy 刷新</button>
        <button type="button" class="gw-btn" id="gw-model-selectall">全选</button>
        <button type="button" class="gw-btn" id="gw-model-selectnone">全不选</button>
        <span class="gw-badge" id="gw-model-status">未修改</span>
      </div>
      <p class="gw-section-hint" id="gw-model-counts">
        共 ${String(snapshot.models.length)} 个模型 · 已勾选 <span id="gw-count-on">${String(snapshot.models.filter(m => m.enabled).length)}</span> 个
        · 未勾选的模型也列在下方（灰显），方便随时勾回来
      </p>
      <table class="gw-table" id="gw-model-table">
        <thead><tr>
          <th style="width:56px"><input type="checkbox" id="gw-model-all" title="全选 / 全不选"></th>
          <th>模型</th>
          <th style="width:78px">倍率</th>
          <th style="width:150px">上下文</th>
          <th style="width:70px">图片</th>
          <th style="width:130px">默认档位</th>
        </tr></thead>
        <tbody>
        ${snapshot.models.map(model => modelRow(model)).join('\n        ')}
        </tbody>
      </table>`}
    <p class="gw-section-hint" style="margin-top:12px">
      <strong>上下文</strong>一列：灰色是上游原生窗口，蓝色是当前上报给客户端的值（由 <code>contextBudgets</code> 压低）。
      预算只能压小、不能放大——对调用方谎称一个更大的窗口，只会让它塞爆上下文后拿到一个无法解释的上游错误。
    </p>
  </section>

  <!-- 能力（只放真的会改变行为的项） -->
  <section class="gw-panel" id="gw-panel-capability" role="tabpanel" aria-labelledby="gw-tab-capability" hidden>
    ${snapshot.capability === undefined ? '<div class="gw-empty">能力配置不可用</div>' : `
    <h2 class="gw-section-title">能力开关</h2>
    <p class="gw-section-hint">
      这里<strong>只列真的会改变网关行为的项</strong>。网关不支持的能力（生图、生视频、
      调用本机 CodeBuddy CLI、宿主输入框读数、侧边栏、用量页身份等）没有放进来——
      一个不可用的开关比没有开关更糟。<strong>自动签到的开关只在「账号」分栏</strong>
      （它和签到的结果表、成员勾选放在一起才讲得清）。
      其余能力不在此列的理由见
      <a href="https://github.com/dingminhua/dsh-connect-workbuddy" target="_blank" rel="noreferrer">上游能力页</a>
      与 docs/UPSTREAM-CAPABILITIES.md。
      <br>改动保存后<strong>网关会自动重启一次</strong>使其生效。
    </p>

    <div class="gw-actions">
      <button type="button" class="gw-btn" id="gw-cap-save">保存能力配置</button>
      <span class="gw-badge" id="gw-cap-status">未修改</span>
    </div>

    <table class="gw-table">
      <thead><tr><th style="width:60px">开关</th><th style="width:230px">能力</th><th>说明</th></tr></thead>
      <tbody>
        <tr>
          <td><input type="checkbox" data-cap="allowImages"${snapshot.capability.allowImages ? ' checked' : ''}></td>
          <td class="gw-cell-strong">允许图片输入</td>
          <td class="gw-muted">关掉后任何带图片的请求都会被拒（400），即使模型支持。
            逐模型的图片白名单在「模型」分栏里配。</td>
        </tr>
        <tr>
          <td><input type="checkbox" data-cap="keepPromptLast"${snapshot.capability.keepPromptLast ? ' checked' : ''}></td>
          <td class="gw-cell-strong">记录真实输入</td>
          <td class="gw-muted">把宿主注入的运行上下文挪到真实输入之前，上游用量页的「请求」列才记的是你真正说的话。
            <strong>会改变消息顺序</strong>（上游会数到的东西），所以默认关。</td>
        </tr>
        <tr>
          <td><input type="checkbox" data-cap="usageIdentity"${snapshot.capability.usageIdentity ? ' checked' : ''}></td>
          <td class="gw-cell-strong">用量页记成官方客户端</td>
          <td class="gw-muted">会话身份改用 32 位十六进制 UUIDv7 并补 <code>X-Request-ID</code>，让用量页的「使用端」不再空白。
            只改 id 格式，<code>User-Agent</code> 与正文不变。默认关。</td>
        </tr>
        <tr>
          <td><input type="checkbox" data-cap="stableConversationId"${snapshot.capability.stableConversationId ? ' checked' : ''}></td>
          <td class="gw-cell-strong">会话亲和键</td>
          <td class="gw-muted">从请求体的不变前缀派生 <code>X-Conversation-ID</code>。
            上游在自己的插件里默认开，但那个实验是在「同一账号、同一提示前缀」下做的；
            网关前面坐着多个外部 Agent、前缀通常各异，所以这里<strong>默认关</strong>。</td>
        </tr>
        <tr>
          <td></td>
          <td class="gw-cell-strong">渠道指纹扰动</td>
          <td>
            <select id="gw-cap-perturbation" class="gw-cell-mono">
              <option value="off"${snapshot.capability.channelPerturbation === 'off' ? ' selected' : ''}>off — 不做任何扰动</option>
              <option value="failure"${snapshot.capability.channelPerturbation === 'failure' ? ' selected' : ''}>failure — 被拒后才扰动（默认）</option>
              <option value="always"${snapshot.capability.channelPerturbation === 'always' ? ' selected' : ''}>always — 每个请求都扰动</option>
            </select>
            <br><span class="gw-muted">上游 400 + code 11128（渠道校验）时的救援档位。
              <code>always</code> 会改变每个请求的字节，只在网关确实必被拒时用。</span>
          </td>
        </tr>
        <tr>
          <td></td>
          <td class="gw-cell-strong">CN 网关主机</td>
          <td>
            <input type="text" id="gw-cap-cnbase" class="gw-input-wide" placeholder="留空 = 内置 copilot.tencent.com"
              value="${escapeHtml(snapshot.capability.cnBase)}">
            ${snapshot.capability.cnBaseWarning === undefined
              ? ''
              : `<br><span class="gw-badge gw-badge-bad">当前值会被忽略：${escapeHtml(snapshot.capability.cnBaseWarning)}</span>`}
            <br><span class="gw-muted">只在网络按 TLS SNI 重置 <code>copilot.tencent.com</code> 时才需要填。
              必须 https，且主机须是 copilot.tencent.com / tencentbuddy.com / workbuddy.cn / codebuddy.cn 的子域——
              这个值会拼在每条带 Bearer 的请求前。国际区不受影响。</span>
          </td>
        </tr>
      </tbody>
    </table>
    `}
  </section>

  <!-- 日志 -->
  <!-- 统计 -->
  <section class="gw-panel" id="gw-panel-stats" role="tabpanel" aria-labelledby="gw-tab-stats" hidden>
    <h2 class="gw-section-title">用量统计</h2>
    <p class="gw-section-hint">
      近 30 天内数据统计。
    </p>
    ${statsSummary(snapshot)}
    ${statsChart(snapshot)}
  </section>

  <section class="gw-panel" id="gw-panel-journal" role="tabpanel" aria-labelledby="gw-tab-journal" hidden>
    <h2 class="gw-section-title">日志</h2>
    <p class="gw-section-hint">
      记录账号变更、签到、配置保存，以及请求上游时的异常（换号、限流、错误）。
      凭据与 token 在写入前统一打码。日志<strong>只读</strong>——一个能改日志的界面，
      它的日志在追查问题时不可信。
      <br><strong>默认读磁盘历史</strong>，所以重启前的记录也能看到。
      落盘位置 <code>~/.dsh/journal.ndjson</code>（超过 2MB 滚动成 <code>.1</code>）。
    </p>
    <div class="gw-actions">
      <select id="gw-journal-kind" class="gw-cell-mono">
        <option value="">全部类型</option>
        <option value="account">账号</option>
        <option value="checkin">签到</option>
        <option value="upstream">上游异常</option>
        <option value="config">配置</option>
        <option value="lifecycle">启动/停止</option>
        <option value="system">其它</option>
      </select>
      <select id="gw-journal-pagesize" class="gw-cell-mono">
        <option value="25" selected>每页 25 条</option>
        <option value="50">每页 50 条</option>
        <option value="100">每页 100 条</option>
      </select>
      <button type="button" class="gw-btn" id="gw-journal-refresh">刷新</button>
      <span class="gw-badge" id="gw-journal-status">未加载</span>
    </div>
    <div id="gw-journal-list"></div>
  </section>

  <!-- 配置 -->
  <section class="gw-panel" id="gw-panel-config" role="tabpanel" aria-labelledby="gw-tab-config" hidden>
    <h2 class="gw-section-title">配置
      <span class="gw-badge ${snapshot.config.token.configured ? 'gw-badge-good' : 'gw-badge-bad'}">
        API token ${snapshot.config.token.configured ? `已配置（${String(snapshot.config.token.length)} 字符）` : '未配置'}
      </span>
    </h2>
    <p class="gw-section-hint">
      <strong>来源</strong>这一列是本页的重点：同一个值可能来自默认值 / 配置文件 / 环境变量，
      而「我改了为什么没生效」几乎总是改错了层。token 的值永不显示，只报是否配置与长度。
    </p>
    <table class="gw-table">
      <thead><tr><th style="width:210px">项</th><th style="width:220px">当前值</th><th style="width:90px">来源</th><th>说明</th></tr></thead>
      <tbody>
      ${snapshot.config.entries.map(entry => `<tr>
        <td><code>${escapeHtml(entry.path)}</code></td>
        <td class="gw-cell-mono">${escapeHtml(renderValue(entry.value))}</td>
        <td>${sourceBadge(entry.source)}</td>
        <td class="gw-muted">${escapeHtml(entry.description)}</td>
      </tr>`).join('\n      ')}
      </tbody>
    </table>

    <p class="gw-section-hint" style="margin-top:12px">
      改配置保存后网关会自动重启一次；也可以用环境变量覆盖（那样需要你自己重启）。<a href="/admin/diagnostics.json" target="_blank">查看 JSON</a>
    </p>
  </section>

  <!-- 接入 -->
  <section class="gw-panel" id="gw-panel-access" role="tabpanel" aria-labelledby="gw-tab-access" hidden>
    <h2 class="gw-section-title">接入地址</h2>
    <p class="gw-section-hint">两套协议各有独立 base URL。下面的地址可以直接复制到客户端的「Base URL」设置里。</p>
    <table class="gw-table">
      <thead><tr><th style="width:110px">协议</th><th style="width:330px">Base URL</th><th>环境变量</th></tr></thead>
      <tbody>
        <tr>
          <td class="gw-cell-strong">OpenAI</td>
          <td>${copyableUrl('', snapshot.config.lanAddress)}</td>
          <td class="gw-cell-mono gw-muted">OPENAI_BASE_URL</td>
        </tr>
        <tr>
          <td class="gw-cell-strong">Anthropic</td>
          <td>${copyableUrl('/anthropic', snapshot.config.lanAddress)}</td>
          <td class="gw-cell-mono gw-muted">ANTHROPIC_BASE_URL</td>
        </tr>
      </tbody>
    </table>
    <h2 class="gw-section-title" style="margin-top:26px">接入 Key</h2>
    <p class="gw-section-hint">
      客户端里填这个 key。OpenAI 协议走 <code>Authorization: Bearer</code>，
      Anthropic 协议走 <code>x-api-key</code>，两种都接受。
    </p>
    <table class="gw-table">
      <tbody>
        <tr>
          <th style="width:160px">API Key</th>
          <td>
            ${snapshot.config.token.configured
              ? `<code id="gw-access-key" class="gw-key" data-value="${escapeHtml(snapshot.config.token.value ?? '')}" data-masked="${escapeHtml(snapshot.config.token.masked ?? '')}">${escapeHtml(snapshot.config.token.masked ?? '')}</code>
                 <button type="button" class="gw-btn" id="gw-access-key-toggle" style="margin-left:8px">显示</button>
                 <button type="button" class="gw-btn" id="gw-access-key-copy" style="margin-left:4px">复制</button>`
              : '<span class="gw-badge gw-badge-bad">未配置</span>'}
            <br><span class="gw-muted">对应配置项 <code>auth.token</code>（环境变量 <code>WORKBUDDY_GATEWAY_TOKEN</code>）${
              snapshot.config.token.configured ? `，共 ${String(snapshot.config.token.length)} 个字符` : ''}。
              这个页面没有鉴权，任何能访问 <code>${escapeHtml(snapshot.config.listen)}</code> 的程序都能读到它——
              ${snapshot.config.listenIsLoopback
                ? '当前只监听回环地址，所以暴露面限于本机。'
                : '<strong>当前监听的不是回环地址，网络上的任何机器都能读到它，也能改配置、删账号。</strong>'}</span>
          </td>
        </tr>
      </tbody>
    </table>

    <h2 class="gw-section-title" style="margin-top:26px">路由</h2>
    <table class="gw-table">
      <thead><tr><th style="width:70px">方法</th><th style="width:300px">路径</th><th>说明</th></tr></thead>
      <tbody>
      ${snapshot.routes.map(route => `<tr>
        <td><span class="gw-badge">${escapeHtml(route.method)}</span></td>
        <td><code>${escapeHtml(route.path)}</code></td>
        <td class="gw-muted">${escapeHtml(route.note)}</td>
      </tr>`).join('\n      ')}
      </tbody>
    </table>

    <h2 class="gw-section-title" style="margin-top:26px">上游桥接</h2>
    <p class="gw-section-hint">网关以 npm 依赖方式复用上游，从它的共享 chunk 取模块；升级上游不需要改本仓库代码。</p>
    <table class="gw-table">
      <tbody>
        <tr><th style="width:160px">包</th><td><code>${escapeHtml(snapshot.upstream.package)}@${escapeHtml(snapshot.upstream.version)}</code></td></tr>
        <tr><th>共享 chunk</th><td><code>${escapeHtml(snapshot.upstream.chunk)}</code></td></tr>
        <tr><th>导出别名</th><td>${String(snapshot.upstream.aliasCount)} 条</td></tr>
        <tr><th>安装位置</th><td class="gw-muted"><code>${escapeHtml(snapshot.upstream.root)}</code></td></tr>
      </tbody>
    </table>
  </section>

  <section class="gw-restart-block" id="gw-restart-block">
    <div class="gw-restart-card">
      <div class="gw-restart-head">
        <strong class="gw-restart-title">重启网关</strong>
        <button type="button" class="gw-btn" id="gw-restart">重启网关</button>
        <span class="gw-badge" id="gw-restart-status">就绪</span>
      </div>
      <p class="gw-section-hint" style="margin:10px 0 0">
        <strong>模型 / 账号池 / 能力 / 自动签到的配置，保存后会自动重启网关使其生效</strong>，
        不需要手动点这里。重启会断开所有在途的 Agent 调用（约几十毫秒），页面随后会自动重连。
        <br>下面的按钮只在你想让配置重新读入、或服务卡住时手动用一次。
        <br><strong>这一步没有鉴权</strong>：任何能访问 <code>${escapeHtml(snapshot.config.listen)}</code>
        的进程都可以调用它。它只中断服务，不修改任何配置。
        ${snapshot.config.listenIsLoopback
          ? '当前只监听回环地址，因此暴露面限于本机。'
          : '<strong>当前监听非回环地址</strong>：网络上的任何机器都能重启它。'}
      </p>
    </div>
  </section>

  <footer class="gw-footer">
    <p>本页只读：不修改任何配置，也不发起任何上游请求（账号表读本地凭据库与池状态文件，两者都不收费）。</p>
    <p><strong>本页没有鉴权</strong>——任何能访问 <code>${escapeHtml(snapshot.config.listen)}</code> 的进程都能读取它。
      ${snapshot.config.listenIsLoopback
        ? '当前只监听回环地址，因此暴露面限于本机。'
        : '<strong>当前监听非回环地址</strong>，建议配置 <code>auth.allowIps</code> 限制来源。'}</p>
    <p>刷新时间 ${escapeHtml(humanTime(snapshot.generatedAtMs))} · <a href="/admin">刷新</a> · <a href="/admin/diagnostics.json" target="_blank">JSON</a></p>
  </footer>

</div>
<script>${SCRIPT}</script>
</body>
</html>
`
}

/**
 * 渲染一个分栏 tab。
 *
 * 刻意**不显示数量**：tab 上那个数字（「账号 19」）看着像导航信息，实际是
 * 每次采集时的瞬时快照——它会在你切换分栏时悄悄变化，而且六个 tab 各带一个
 * 不同单位的数字（检查项 / 账号数 / 模型数 / 配置项数 / 路由数），读起来像
 * 六件不同的事。分栏名本身已经说清了那里有什么。
 */
function tab(id: string, label: string): string {
  const active = id === 'overview'
  return `<button type="button" role="tab" id="gw-tab-${id}"
    aria-controls="gw-panel-${id}" aria-selected="${active ? 'true' : 'false'}"
    class="gw-tab${active ? ' gw-tab-active' : ''}" data-tab="${id}">
    ${escapeHtml(label)}
  </button>`
}


/**
 * 渲染一个模型行。
 *
 * 每个可写控件都带 `data-model-id` 与 `data-field`，由页面脚本收集成一份
 * `models` 配置发给保存接口。**不依赖 DOM 结构推断**（比如"第 3 个 td 里的
 * 第一个 input"），因为那种写法一改列顺序就静默错位。
 */
export function modelRow(model: {
  id: string
  name: string
  multiplier?: number
  nativeContext?: number
  reportedContext?: number
  maxOutput?: number
  verifiedMultimodal: boolean
  enabled: boolean
  imageAllowed: boolean
  defaultEffort?: string
  supportedEfforts?: string[]
  upstreamDefaultEffort?: string
  supportsToolCall?: boolean
  description?: string
}): string {
  const mid = escapeHtml(model.id)
  const rate = model.multiplier === undefined
    ? '<span class="gw-muted">—</span>'
    : model.multiplier === 0
      ? '<span class="gw-badge gw-badge-good">免费</span>'
      : `<span class="gw-cell-mono">×${model.multiplier}</span>`

  const context = model.nativeContext === undefined
    ? '<span class="gw-muted">—</span>'
    : model.reportedContext === undefined || model.reportedContext === model.nativeContext
      ? `<span class="gw-cell-mono">${formatTokens(model.nativeContext)}</span>`
      : `<span class="gw-cell-mono">${formatTokens(model.reportedContext)}</span>`
        + ` <span class="gw-muted" style="text-decoration:line-through">${formatTokens(model.nativeContext)}</span>`

  // 档位选项：上游声明的档位。上游没声明时给常用几档，并标明「未声明」。
  const efforts = model.supportedEfforts ?? []
  const effortOptions = ['', ...efforts]
    .map(value => {
      const selected = (model.defaultEffort ?? '') === value
      const label = value === ''
        ? `未指定（上游默认 ${model.upstreamDefaultEffort === undefined ? '未知' : model.upstreamDefaultEffort}）`
        : value
      return `<option value="${escapeHtml(value)}"${selected ? ' selected' : ''}>${escapeHtml(label)}</option>`
    })
    .join('')

  return `<tr data-model-row="${mid}" data-enabled="${model.enabled ? '1' : '0'}"${model.enabled ? '' : ' class="gw-model-off"'}>
    <td><input type="checkbox" data-model-id="${mid}" data-field="enabled"${model.enabled ? ' checked' : ''}></td>
    <td>
      <span class="gw-cell-strong">${escapeHtml(model.name)}</span>
      <br><span class="gw-muted gw-cell-mono">${mid}</span>
      ${model.description === undefined ? '' : `<br><span class="gw-muted">${escapeHtml(model.description)}</span>`}
      ${model.supportsToolCall === false ? '<br><span class="gw-badge">不支持工具调用</span>' : ''}
    </td>
    <td>${rate}</td>
    <td>${context}</td>
    <td><input type="checkbox" data-model-id="${mid}" data-field="image"${model.imageAllowed ? ' checked' : ''}${model.verifiedMultimodal ? '' : ' disabled title="厂商核验表没有收录为多模态，勾选也不会放行"'}></td>
    <td><select data-model-id="${mid}" data-field="effort" class="gw-cell-mono">${effortOptions}</select></td>
  </tr>`
}

/**
 * 积分格式化。
 *
 * 上游的 total 是浮点（实测 3544.5299999999997），直接显示会带一串小数尾数。
 * 保留两位并去掉无意义的尾零：`3544.53`、`87.5`、`0`。
 */
export function formatCredits(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value)) return '—'
  const rounded = Math.round(value * 100) / 100
  return Number.isInteger(rounded) ? String(rounded) : String(rounded)
}

/** token 数说成人话：960000 → 960K。 */
export function formatTokens(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '—'
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(value % 1_000_000 === 0 ? 0 : 1)}M`
  if (value >= 1000) return `${Math.round(value / 1000)}K`
  return String(value)
}
