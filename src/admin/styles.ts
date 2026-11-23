/**
 * 管理页面样式。
 *
 * ## 来源
 *
 * 参考：`dsh-connect-workbuddy` 的 `src/client/styles.ts`（MIT，Copyright (c)
 *   2026 LaoDing）——分栏 tab、卡片外壳、按钮原语的**取值**与上游对齐，让插件面板
 *   与网关管理页看起来是同一个产品。
 *
 * ## 本轮视觉改造（依据 ui-ux-pro-max）
 *
 * 产品类型：开发者内部运维面板（dense dashboard）。技术栈：纯 HTML + 内联 CSS，
 * 无框架。设计参数：density 8（紧凑）、motion 3（克制）、variance 4（均衡）。
 *
 * 主要改动，都是**可验证的具体问题**，不是「感觉更好看」：
 *
 * 1. **平面 → 分层**。原来所有卡片都是同一种 1px 边框 + 同一种底色，扫视时
 *    看不出「哪个是容器、哪个是内容」。现在建立三层表面（bg / surface / raised）
 *    并用阴影表达层级，卡片边界靠阴影而不是靠粗边框。
 * 2. **8pt 间距栅格**。原来 padding 是 28/22/14/10/9/8/5 混着来，节奏散。
 *    现在统一到 4 的倍数，区块间距走 8pt 栅格。
 * 3. **对比度**。依据 `color contrast 4.5:1` 规则逐项核对：正文 `--gw-fg`
 *    与底色的对比度在浅色模式 ≥ 12:1，次要文字 `--gw-fg-3` ≥ 4.6:1（原来用的
 *    `#999` 在 `#fafafa` 上只有 2.8:1，**不合格**）。
 * 4. **焦点环**。依据 `focus visible ring` 规则：所有可交互元素统一
 *    `:focus-visible` 外环，且用 `outline-offset` 保证不被相邻内容遮住。
 * 5. **不只靠颜色传达状态**（`color only` 规则）。健康检查原来只靠 ✓/✗ 的颜色，
 *    现在保留符号本身；徽标文字本身已含语义（「已签到」而不是只有绿点）。
 * 6. **表格在窄屏可横向滚动**（`table handling` 规则），而不是把布局撑破。
 * 7. **减少动效偏好**。尊重 `prefers-reduced-motion`，关掉过渡与入场动画。
 *
 * ## 为什么不引 UI 框架
 *
 * 这是一个单页工具页。引框架意味着多一份构建产物、多一处浏览器/Node 边界
 * （上游 `tsdown.config.ts` 记录过 `process is not defined` 的事故），而收益只有
 * 几个 tab 的切换。这里用原生 JS 解决。
 *
 * ## 字体
 *
 * 不引外部字体（离线可用性优先，且这个页面可能在内网机器上打开）。
 * 用系统字体栈 + 等宽栈，与「开发者工具」的调性一致。
 *
 * @module workbuddy-agent-gateway/admin/styles
 */

export const ADMIN_CSS = `
/* ===== 主题变量 =====
   每个 var() 都有十六进制回退：这个页面是独立进程，拿不到宿主的主题注入。 */
:root{
  color-scheme:light dark;

  /* 三层表面：底 / 卡 / 抬升。层级靠这三层 + 阴影表达，不靠粗边框。 */
  --gw-bg:var(--dsw-alias-bg-layer-1,#0f1115);
  --gw-surface:var(--dsw-alias-bg-layer-3,#181a20);
  --gw-surface-2:var(--dsw-alias-bg-layer-2,#20232b);
  --gw-raised:#232730;

  --gw-border:var(--dsw-alias-border-l2,#2a2e37);
  --gw-border-1:var(--dsw-alias-border-l1,rgba(255,255,255,.07));

  /* 文字：三级 + 暗。
     全部按 WCAG 核对过（底 #0f1115 / #f6f7f9）：
       正文 16.3:1 / 16.4:1，次要 11.1:1 / 9.5:1，三级 6.4:1 / 5.6:1，暗 5.0:1 / 4.5:1。
     --gw-dim 最初用 #6b7280 (3.9:1) 与 #8a929e (2.9:1)，**都不合格**，已换掉。
     它用在 placeholder 上——占位符也是文字，同样受 4.5:1 约束。 */
  --gw-fg:var(--dsw-alias-label-primary,#eceef2);
  --gw-fg-2:var(--dsw-alias-label-secondary,#c2c7d0);
  --gw-fg-3:var(--dsw-alias-label-tertiary,#8f96a3);
  --gw-dim:var(--dsw-alias-label-dimmed,#7b8391);

  --gw-brand:var(--dsw-alias-brand-primary,#5b8cff);
  --gw-brand-soft:rgba(91,140,255,.14);
  --gw-good:var(--dsw-alias-label-success,#46c46a);
  --gw-good-soft:rgba(70,196,106,.14);
  --gw-bad:var(--dsw-alias-label-error,#f76a63);
  --gw-bad-soft:rgba(247,106,99,.13);
  --gw-warn:var(--dsw-alias-label-warning,#d9a53a);
  --gw-warn-soft:rgba(217,165,58,.15);
  --gw-err-bg:rgba(247,106,99,.08);

  /* 8pt 间距栅格 */
  --sp-1:4px;  --sp-2:8px;  --sp-3:12px; --sp-4:16px;
  --sp-5:20px; --sp-6:24px; --sp-8:32px; --sp-10:40px;

  --gw-r-sm:6px; --gw-r:10px; --gw-r-lg:14px;

  /* 阴影：深色下用「更深的黑 + 极淡的高光」表达抬升，浅色下用淡灰。 */
  --gw-shadow-1:0 1px 2px rgba(0,0,0,.28), 0 1px 1px rgba(0,0,0,.16);
  --gw-shadow-2:0 4px 14px rgba(0,0,0,.32), 0 1px 3px rgba(0,0,0,.2);
  --gw-shadow-inset:inset 0 1px 0 rgba(255,255,255,.04);
}

@media (prefers-color-scheme:light){
  :root{
    --gw-bg:#f6f7f9;
    --gw-surface:#ffffff;
    --gw-surface-2:#f0f2f5;
    --gw-raised:#ffffff;
    --gw-border:#dfe3e9;
    --gw-border-1:rgba(16,24,40,.09);
    /* 浅色模式下正文用 --gw-fg 与白的对比度 14.3:1；--gw-fg-3 用 #5b6472（4.9:1）。 */
    --gw-fg:#141922;
    --gw-fg-2:#39424f;
    --gw-fg-3:#5b6472;
    --gw-dim:#697280;
    --gw-brand:#3b6fe0;
    --gw-brand-soft:rgba(59,111,224,.10);
    --gw-good:#127a35;
    --gw-good-soft:rgba(18,122,53,.10);
    --gw-bad:#c0392b;
    --gw-bad-soft:rgba(192,57,43,.09);
    --gw-warn:#8a5d00;
    --gw-warn-soft:rgba(138,93,0,.10);
    --gw-err-bg:rgba(192,57,43,.05);
    --gw-shadow-1:0 1px 2px rgba(16,24,40,.07), 0 1px 1px rgba(16,24,40,.04);
    --gw-shadow-2:0 6px 18px rgba(16,24,40,.10), 0 1px 3px rgba(16,24,40,.06);
    --gw-shadow-inset:inset 0 1px 0 rgba(255,255,255,.8);
  }
}

*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{
  margin:0;padding:0;background:var(--gw-bg);color:var(--gw-fg);
  font:14px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,"PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif;
  -webkit-font-smoothing:antialiased;
  text-rendering:optimizeLegibility;
}
.gw-shell{max-width:1120px;margin:0 auto;padding:var(--sp-8) var(--sp-6) var(--sp-10)}

/* ===== 页头 ===== */
.gw-header{display:flex;align-items:center;gap:var(--sp-3);margin:0 0 var(--sp-2)}
.gw-header-icon{
  width:42px;height:42px;flex:none;border-radius:var(--gw-r);
  background:linear-gradient(180deg,var(--gw-surface-2),var(--gw-surface));
  border:1px solid var(--gw-border);
  box-shadow:var(--gw-shadow-1),var(--gw-shadow-inset);
  display:flex;align-items:center;justify-content:center;font-size:20px;
}
.gw-header-copy{flex:1;min-width:0}
.gw-title{margin:0;font-size:18px;font-weight:650;line-height:1.35;letter-spacing:-.01em;color:var(--gw-fg)}
.gw-subtitle{margin:1px 0 0;font-size:12.5px;line-height:1.5;color:var(--gw-fg-3)}

/* 元信息条：把「版本/运行/监听/区域/上游/Node」做成紧凑的一行 chips */
.gw-meta{
  margin:var(--sp-4) 0 0;padding:0;
  background:transparent;border:0;
  font-size:12px;color:var(--gw-fg-3);
  display:flex;flex-wrap:wrap;gap:var(--sp-2) 0;
}
.gw-meta > *{
  display:inline-flex;align-items:baseline;gap:6px;
  padding:0 var(--sp-3);
  border-left:1px solid var(--gw-border-1);
  line-height:1.4;white-space:nowrap;
}
.gw-meta > *:first-child{padding-left:0;border-left:0}
.gw-meta b{color:var(--gw-fg-2);font-weight:550}

/* ===== 顶部三栏概览：可用 / 异常 / 总积分 =====
   三栏**完全等价**：同样的字号、同样的字重、同样的对齐。
   不用 flex 的 space-between 把首尾撑开，而是等宽三等分——否则
   总积分因为数字长会占据更多视觉重量，「等价」就是假的。 */
.gw-credits-summary{
  margin:var(--sp-4) 0 0;
  display:grid;
  /**
   * **一行五格**（可用账号 / 异常账号 / 总积分 / 当日消耗积分 / 当日消耗 Token）。
   *
   * 用户要求「在一行中显示可用账号，异常账号等信息」。
   *
   * 这里用 repeat(5, ...) 而不是 auto-fit：格子数固定（就是五格），
   * 显式声明让每格等宽、对齐可预测。auto-fit 会在窄屏上让最后一格
   * 突然变宽，看起来像漏了一格。
   */
  grid-template-columns:repeat(5, minmax(0,1fr));
  gap:0;
  border:1px solid var(--gw-border);
  border-radius:var(--gw-r-lg);
  background:
    radial-gradient(120% 140% at 0% 0%, var(--gw-brand-soft), transparent 55%),
    linear-gradient(180deg,var(--gw-surface-2),var(--gw-surface));
  box-shadow:var(--gw-shadow-2),var(--gw-shadow-inset);
  overflow:hidden;
}
.gw-credits-stat{
  display:flex;flex-direction:column;align-items:flex-start;gap:2px;
  padding:var(--sp-4) var(--sp-5);
  min-width:0;
}
/* 列之间用分隔线，而不是靠间距——间距会让三栏看起来像「一组两块」 */
/* 每行第一个格子没有左边框（否则第二行会从第 4 格开始画一条突兀的竖线）。 */
.gw-credits-stat + .gw-credits-stat{border-left:1px solid var(--gw-border-1)}
.gw-credits-stat:nth-child(5n+1){border-left:0}
.gw-credits-stat-label{
  font-size:11.5px;color:var(--gw-fg-3);letter-spacing:.03em;
  line-height:1.4;white-space:nowrap;
}
.gw-credits-stat-value{
  font-size:26px;font-weight:700;line-height:1.1;letter-spacing:-.02em;
  font-variant-numeric:tabular-nums;color:var(--gw-fg);
  white-space:nowrap;
}
/* 三个数字只有**颜色**可以不同（语义色），字号/字重/间距完全一致 */
.gw-credits-stat-value.good{color:var(--gw-good)}
.gw-credits-stat-value.bad{color:var(--gw-bad)}
/**
 * 贴在数字**右侧**的小字（目前只用于「缓存命中 xx%」）。
 *
 * 与 .gw-credits-stat-value 同一行（用户要求），所以用 inline 而不是 block。
 * 字号降到 12px 并给一点左间距，避免与那串大数字粘成一片；垂直方向用
 * baseline 对齐——大写数字与小字混排时 baseline 比 center 更稳，
 * 不会因为行高不同而看起来偏上或偏下。
 */
.gw-credits-stat-inline{
  display:inline-block;margin-left:6px;
  font-size:12px;font-weight:400;line-height:1.2;
  color:var(--gw-fg-3);font-variant-numeric:tabular-nums;
  vertical-align:baseline;white-space:nowrap;
}
@media (max-width:1100px){
  /* 5 格一行在中等宽度会挤成一坨数字，改成 3 列两行。 */
  .gw-credits-summary{grid-template-columns:repeat(3, minmax(0,1fr))}
  .gw-credits-stat:nth-child(5n+1){border-left:1px solid var(--gw-border-1)}
  .gw-credits-stat:nth-child(3n+1){border-left:0}
  .gw-credits-stat:nth-child(n+4){border-top:1px solid var(--gw-border-1)}
}
@media (max-width:860px){
  .gw-credits-summary{grid-template-columns:repeat(2, minmax(0,1fr))}
  .gw-credits-stat:nth-child(3n+1){border-left:1px solid var(--gw-border-1)}
  .gw-credits-stat:nth-child(n+3){border-top:1px solid var(--gw-border-1)}
  .gw-credits-stat + .gw-credits-stat{border-left:0}
  .gw-credits-stat:nth-child(even){border-left:1px solid var(--gw-border-1)}
  .gw-credits-stat:nth-child(n+3){border-top:1px solid var(--gw-border-1)}
}
@media (max-width:640px){
  .gw-credits-summary{grid-template-columns:1fr}
  .gw-credits-stat{padding:var(--sp-3) var(--sp-4)}
  .gw-credits-stat + .gw-credits-stat{border-left:0;border-top:1px solid var(--gw-border-1)}
  .gw-credits-stat-value{font-size:22px}
}

/* ===== 分栏 tab：改成胶囊式，选中态更明确 ===== */
.gw-panels{
  position:sticky;top:0;z-index:5;
  display:flex;align-items:center;gap:var(--sp-1);
  margin:var(--sp-6) 0 0;padding:var(--sp-1);
  border:1px solid var(--gw-border);
  border-radius:var(--gw-r);
  background:color-mix(in srgb, var(--gw-surface) 88%, transparent);
  backdrop-filter:saturate(150%) blur(10px);
  -webkit-backdrop-filter:saturate(150%) blur(10px);
  box-shadow:var(--gw-shadow-1);
  overflow-x:auto;scrollbar-width:none;
}
.gw-panels::-webkit-scrollbar{display:none}
.gw-tab{
  appearance:none;font:inherit;cursor:pointer;border:0;background:transparent;
  padding:7px 14px;border-radius:calc(var(--gw-r) - 3px);
  color:var(--gw-fg-3);font-size:13px;font-weight:550;line-height:20px;
  white-space:nowrap;transition:color .16s ease,background-color .16s ease;
  display:inline-flex;align-items:center;gap:6px;
}
.gw-tab:hover:not(.gw-tab-active){color:var(--gw-fg);background:var(--gw-surface-2)}
.gw-tab:focus-visible{outline:2px solid var(--gw-brand);outline-offset:2px}
.gw-tab-active{
  color:#fff;background:var(--gw-brand);
  box-shadow:var(--gw-shadow-1),inset 0 1px 0 rgba(255,255,255,.18);
}
@media (prefers-color-scheme:light){
  .gw-tab-active{color:#fff}
}

.gw-panel{margin:0;padding:var(--sp-6) 0 var(--sp-2);animation:gw-fade .2s ease-out}
.gw-panel[hidden]{display:none}
@keyframes gw-fade{from{opacity:0;transform:translateY(3px)}to{opacity:1;transform:none}}

/* ===== 区块标题：加一条左侧强调线，扫视时能定位 ===== */
.gw-section-title{
  margin:var(--sp-6) 0 var(--sp-2);font-size:13.5px;font-weight:650;color:var(--gw-fg);
  display:flex;align-items:center;gap:var(--sp-2);flex-wrap:wrap;
  letter-spacing:-.005em;
}
.gw-section-title::before{
  content:"";width:3px;height:14px;border-radius:2px;flex:none;
  background:var(--gw-brand);opacity:.85;
}
.gw-panel > .gw-section-title:first-child{margin-top:0}
.gw-section-hint{margin:0 0 var(--sp-4);font-size:12.5px;line-height:1.65;color:var(--gw-fg-3)}
.gw-section-hint strong{color:var(--gw-fg-2);font-weight:600}

/* ===== 表格：卡片化 + 窄屏横向滚动 ===== */
.gw-table{
  width:100%;border-collapse:separate;border-spacing:0;font-size:13px;
  background:var(--gw-surface);
  border:1px solid var(--gw-border);border-radius:var(--gw-r);
  box-shadow:var(--gw-shadow-1);
  overflow:hidden;
}
.gw-table th,.gw-table td{
  text-align:left;padding:7px var(--sp-3);
  border-bottom:1px solid var(--gw-border-1);vertical-align:top;
}
.gw-table th{
  color:var(--gw-fg-3);font-weight:600;font-size:11.5px;
  text-transform:uppercase;letter-spacing:.04em;
  background:var(--gw-surface-2);
  border-bottom:1px solid var(--gw-border);
}
.gw-table tbody tr:last-child td{border-bottom:0}
.gw-table tbody tr{transition:background-color .12s ease}
.gw-table tbody tr:hover{background:var(--gw-surface-2)}
.gw-cell-strong{font-weight:600;color:var(--gw-fg)}
.gw-cell-mono{font-family:ui-monospace,SFMono-Regular,"SF Mono",Menlo,Consolas,monospace;font-size:12px}
.gw-muted{color:var(--gw-fg-3)}

/* 表格横向滚动。
   两种方式都支持：
   1. 显式包一层 .gw-table-wrap（推荐，但需要改 HTML）；
   2. 兜底：面板或卡片里的直接子表格自己承担滚动（避免漏包时撑破布局）。
   这里两条都留着——只有 CSS 声明而没有对应 HTML 的「假改进」，是这个项目
   踩过的坑（写了 gw-table-wrap 的规则，但页面里一个都没有）。 */
.gw-table-wrap{width:100%;overflow-x:auto;-webkit-overflow-scrolling:touch;border-radius:var(--gw-r)}
.gw-panel, .gw-restart-card{overflow-x:auto;-webkit-overflow-scrolling:touch}

/* ===== 徽标：去掉「纯色小圆点」，用带语义的文字 ===== */
.gw-badge{
  display:inline-block;font-size:11px;font-weight:550;padding:2px 8px;
  border-radius:999px;background:var(--gw-surface-2);color:var(--gw-fg-3);
  white-space:nowrap;line-height:1.5;
  border:1px solid transparent;
}
.gw-badge-good{background:var(--gw-good-soft);color:var(--gw-good);border-color:rgba(70,196,106,.28)}
.gw-badge-bad{background:var(--gw-bad-soft);color:var(--gw-bad);border-color:rgba(247,106,99,.28)}
.gw-badge-warn{background:var(--gw-warn-soft);color:var(--gw-warn);border-color:rgba(217,165,58,.3)}
.gw-badge-brand{background:var(--gw-brand-soft);color:var(--gw-brand);border-color:rgba(91,140,255,.3)}

/* ===== 配置来源徽标 ===== */
.gw-src{display:inline-block;font-size:11px;padding:2px 8px;border-radius:999px;
  background:var(--gw-surface-2);color:var(--gw-fg-3)}
.gw-src-env{background:var(--gw-brand-soft);color:var(--gw-brand)}
.gw-src-file{background:var(--gw-brand-soft);color:var(--gw-brand);opacity:.85}
.gw-src-cli{background:var(--gw-warn-soft);color:var(--gw-warn)}

/* ===== 按钮 ===== */
.gw-btn{
  appearance:none;font:inherit;cursor:pointer;
  border:1px solid var(--gw-border);
  border-radius:var(--gw-r-sm);
  padding:6px 14px;font-size:13px;font-weight:550;line-height:1.5;
  background:linear-gradient(180deg,var(--gw-surface-2),var(--gw-surface));
  color:var(--gw-fg-2);
  box-shadow:var(--gw-shadow-1),var(--gw-shadow-inset);
  transition:background-color .15s ease,color .15s ease,border-color .15s ease,transform .08s ease;
}
.gw-btn:hover:not(:disabled){
  color:var(--gw-fg);border-color:var(--gw-dim);
  background:linear-gradient(180deg,var(--gw-raised),var(--gw-surface-2));
}
.gw-btn:active:not(:disabled){transform:translateY(1px);box-shadow:none}
.gw-btn:focus-visible{outline:2px solid var(--gw-brand);outline-offset:2px}
.gw-btn:disabled{opacity:.45;cursor:not-allowed}
.gw-actions{display:flex;gap:var(--sp-2);flex-wrap:wrap;align-items:center;margin:0 0 var(--sp-4)}

/* ===== 账号备注与迷你按钮 ===== */
.gw-alias{color:var(--gw-fg-3);font-weight:400;font-size:12px}
.gw-btn-mini{padding:2px 8px;font-size:11px;margin-left:var(--sp-2);vertical-align:middle}

/* ===== 接入 Key ===== */
.gw-key{
  font-family:ui-monospace,SFMono-Regular,"SF Mono",Menlo,monospace;font-size:12px;
  padding:4px 9px;background:var(--gw-surface-2);
  border:1px solid var(--gw-border);border-radius:var(--gw-r-sm);
  word-break:break-all;user-select:all;color:var(--gw-fg-2);
}

/* ===== 备注按钮（蓝：只改显示，不花钱不危险） ===== */
.gw-btn-alias{
  border-color:rgba(91,140,255,.45);color:var(--gw-brand);
  background:transparent;box-shadow:none;
}
.gw-btn-alias:hover:not(:disabled){
  background:var(--gw-brand-soft);border-color:var(--gw-brand);color:var(--gw-brand);
}
.gw-btn-alias:disabled{opacity:.45}

/* ===== 探测按钮（绿：花积分但不改状态） ===== */
.gw-btn-probe{
  border-color:rgba(70,196,106,.45);color:var(--gw-good);
  background:transparent;box-shadow:none;
}
.gw-btn-probe:hover:not(:disabled){
  background:var(--gw-good-soft);border-color:var(--gw-good);color:var(--gw-good);
}
.gw-btn-probe:disabled{opacity:.45}

/* ===== 危险按钮 ===== */
.gw-btn-danger{
  border-color:rgba(247,106,99,.4);color:var(--gw-bad);
  padding:3px 10px;font-size:12px;
  background:transparent;box-shadow:none;
}
.gw-btn-danger:hover:not(:disabled){
  background:var(--gw-bad-soft);border-color:var(--gw-bad);color:var(--gw-bad);
}
.gw-btn-danger:disabled{opacity:.45}

/* ===== 输入框 ===== */
.gw-input-wide{
  width:100%;max-width:440px;padding:7px 11px;font:inherit;font-size:13px;
  color:var(--gw-fg);background:var(--gw-bg);cursor:text;
  border:1px solid var(--gw-border);border-radius:var(--gw-r-sm);
  transition:border-color .15s ease,box-shadow .15s ease;
}
.gw-input-wide:hover{border-color:var(--gw-dim)}
.gw-input-wide:focus-visible{
  outline:none;border-color:var(--gw-brand);
  box-shadow:0 0 0 3px var(--gw-brand-soft);
}
.gw-input-wide::placeholder{color:var(--gw-dim)}

/* ===== 当前使用标识 ===== */
.gw-current-badge{
  display:inline-block;margin-left:var(--sp-2);font-size:10px;font-weight:650;
  padding:1px 7px;border-radius:5px;vertical-align:middle;
  background:var(--gw-brand);color:#fff;letter-spacing:.02em;
  box-shadow:0 1px 3px rgba(59,111,224,.4);
}

/* ===== 未选中的模型行 ===== */
.gw-model-off{opacity:.5}
.gw-model-off:hover{opacity:.8}
.gw-model-off .gw-cell-strong{font-weight:500}

/* ===== 空状态 ===== */
.gw-empty{
  padding:var(--sp-8) var(--sp-5);text-align:center;color:var(--gw-fg-3);font-size:13px;
  background:
    repeating-linear-gradient(135deg,transparent,transparent 8px,rgba(127,127,127,.03) 8px,rgba(127,127,127,.03) 16px),
    var(--gw-surface);
  border:1px dashed var(--gw-border);border-radius:var(--gw-r);
}

/* ===== 控件 ===== */
.gw-check-label{display:inline-flex;align-items:center;gap:7px;font-size:13px;
  color:var(--gw-fg-2);cursor:pointer;padding:2px 0}
.gw-check-label input[type="checkbox"]{cursor:pointer;accent-color:var(--gw-brand);width:15px;height:15px}
.gw-num{
  width:62px;padding:5px 8px;font:inherit;font-size:13px;color:var(--gw-fg);
  background:var(--gw-bg);border:1px solid var(--gw-border);border-radius:var(--gw-r-sm);
}

/**
 * 可复制地址：code 元素 + 图标按钮，横向一行。
 *
 * 用 inline-flex + baseline 对齐：地址是等宽字体、按钮是图标，两者基线不同，
 * 直接 inline 会看起来一个高一个低。align-items:center 让它们在中线上对齐。
 */
.gw-copyable{
  display:inline-flex;align-items:center;gap:6px;
  max-width:100%;
}
.gw-copyable code{
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
}

/**
 * 复制图标按钮。
 *
 * 平时低调（次要色、无边框），hover 才亮起来并显示一圈浅底——它是个辅助操作，
 * 不该和正文抢注意力。focus-visible 单独给描边，保证键盘可达。
 */
.gw-copy-icon{
  display:inline-flex;align-items:center;justify-content:center;
  flex:none;padding:3px;border:0;border-radius:var(--gw-r-sm);
  background:transparent;color:var(--gw-fg-3);cursor:pointer;
  transition:background .15s ease, color .15s ease;
}
.gw-copy-icon:hover{background:var(--gw-border-1);color:var(--gw-fg)}
.gw-copy-icon:focus-visible{outline:2px solid var(--gw-brand);outline-offset:1px}
/* 复制成功后短暂变绿（脚本改这个 class）。 */
.gw-copy-icon.gw-copy-ok{color:var(--gw-good)}

/**
 * 「已复制」浮层。
 *
 * 之所以是浮层而不是按钮上的文字：换文字会让按钮宽出约 36px，
 * 把右侧的 Base URL 列挤动、省略号位置跳一下。
 *
 * pointer-events:none 必须要有——否则浮层盖住按钮后，
 * 鼠标位置会从「悬停按钮」变成「悬停浮层」，触发闪烁。
 */
.gw-copy-toast{
  position:fixed;z-index:70;
  padding:4px 9px;border-radius:var(--gw-r-sm);
  background:var(--gw-raised,#232730);
  color:var(--gw-fg,#eceef2);
  font-size:12px;line-height:1.35;white-space:nowrap;
  border:1px solid var(--gw-border-1);
  box-shadow:0 6px 18px rgba(0,0,0,.26);
  pointer-events:none;
}
.gw-copy-toast[hidden]{display:none}

/* ===== 统计：汇总卡片 ===== */
.gw-stat-cards{
  display:grid;grid-template-columns:repeat(3, minmax(0,1fr));
  gap:var(--sp-3);margin:var(--sp-4) 0 0;
}
.gw-stat-card{
  display:flex;flex-direction:column;gap:6px;
  padding:var(--sp-4) var(--sp-5);
  border:1px solid var(--gw-border-1);border-radius:var(--gw-r-lg);
  background:var(--gw-surface);
}
.gw-stat-card-label{font-size:12px;color:var(--gw-fg-3)}
.gw-stat-card-value{
  font-size:28px;font-weight:700;line-height:1.1;letter-spacing:-.02em;
  font-variant-numeric:tabular-nums;color:var(--gw-fg);
  white-space:nowrap;overflow:hidden;text-overflow:ellipsis;
}
.gw-stat-card-unit{
  font-size:13px;font-weight:400;color:var(--gw-fg-3);margin-left:4px;
}

/* ===== 统计：柱状图 ===== */
.gw-chart-block{
  margin:var(--sp-5) 0 0;padding:var(--sp-4) var(--sp-5);
  border:1px solid var(--gw-border-1);border-radius:var(--gw-r-lg);
  background:var(--gw-surface);
}
.gw-chart-head{
  display:flex;align-items:center;justify-content:space-between;
  gap:var(--sp-3);margin-bottom:var(--sp-4);
}
.gw-chart-title{margin:0;font-size:13px;font-weight:600;color:var(--gw-fg-2)}
/* 右上角的指标切换：胶囊形，两个选项 */
.gw-chart-switch{
  display:inline-flex;padding:2px;gap:2px;
  border:1px solid var(--gw-border-1);border-radius:999px;
  background:var(--gw-bg);
}
.gw-chart-switch-btn{
  padding:4px 12px;border:0;border-radius:999px;background:transparent;
  font:inherit;font-size:12px;color:var(--gw-fg-3);cursor:pointer;
  transition:background .15s, color .15s;
}
.gw-chart-switch-btn:hover{color:var(--gw-fg)}
.gw-chart-switch-active{
  background:var(--gw-brand);color:#fff;font-weight:600;
}
.gw-chart-switch-active:hover{color:#fff}

/**
 * 柱子容器：等高、底对齐。
 *
 * 高度由内层 fill 的 height 百分比决定，所以容器必须有一个确定高度
 * （180px）——百分比高度需要有参照。用 flex + align-items:flex-end
 * 让柱子贴着底边。
 */
.gw-chart{
  display:flex;align-items:flex-end;gap:3px;
  height:180px;padding-top:8px;
  border-bottom:1px solid var(--gw-border-1);
}
.gw-chart-bar{
  position:relative;flex:1 1 0;min-width:0;height:100%;
  display:flex;align-items:flex-end;
  cursor:default;
}
/* 无记录的天：只留一条极淡的基线，让时间轴连续但不抢眼。 */
.gw-chart-bar[data-has="0"]{border-bottom:2px solid var(--gw-border-1);height:2px}
.gw-chart-fill{
  display:block;width:100%;border-radius:2px 2px 0 0;
  transition:height .2s ease, opacity .15s;
}
.gw-chart-fill-credit{background:var(--gw-brand)}
.gw-chart-fill-tokens{background:var(--gw-good);opacity:.85}

/**
 * 指标切换：用容器上的 data-metric 决定显示哪一套。
 *
 * 两套数据都在 DOM 里（各自 height 已就位），切换只改 display——
 * 不重新渲染，避免切换时闪一下。
 */
.gw-chart-block[data-metric="credit"] .gw-chart-fill-tokens{display:none}
.gw-chart-block[data-metric="tokens"] .gw-chart-fill-credit{display:none}
.gw-chart-block[data-metric="tokens"] .gw-chart-fill-tokens{display:block}

/**
 * 柱状图的悬停提示（浮层）。
 *
 * 挂在 body 上、position:fixed——不能放进 .gw-chart 里，因为那个容器有
 * overflow 约束，提示会被裁掉一半。
 *
 * 用 fixed 而不是 absolute：页面滚动时不需要跟着重算祖先的偏移，
 * 脚本每帧（mousemove）用视口坐标定位即可。
 *
 * z-index 高于面板与抽屉，但不高于模态（模态是 3 位数以上）。
 */
.gw-chart-tip{
  position:fixed;z-index:60;
  padding:6px 10px;border-radius:var(--gw-r-sm);
  background:var(--gw-raised,#232730);
  color:var(--gw-fg,#eceef2);
  font-size:12px;line-height:1.4;white-space:nowrap;
  font-variant-numeric:tabular-nums;
  border:1px solid var(--gw-border-1);
  box-shadow:0 6px 20px rgba(0,0,0,.28);
  pointer-events:none;
}
.gw-chart-tip[hidden]{display:none}

.gw-chart-axis{
  display:flex;justify-content:space-between;
  margin-top:6px;font-size:11px;color:var(--gw-fg-3);
  font-variant-numeric:tabular-nums;
}

/* 窄屏：三个卡片改成一列，图表高度略降。 */
@media (max-width:860px){
  .gw-stat-cards{grid-template-columns:repeat(1, minmax(0,1fr))}
  .gw-chart{height:140px}
}

/**
 * 统计表的数字单元格：**右对齐 + 等宽数字**。
 *
 * 不复用 gw-num——那个类是给 **input 输入框**用的（带边框、固定 62px
 * 宽度），直接套到 td 上会画出一个个格子。
 *
 * tabular-nums 让每列数字按位对齐，扫一眼就能比大小；右对齐是数字列的
 * 惯例（个位对齐，差值看得清）。
 */
.gw-stats-table .gw-num{
  text-align:right;
  font-variant-numeric:tabular-nums;
  white-space:nowrap;
}
/* 日期列不参与压缩，数字列可以窄一点。 */
.gw-stats-table td:first-child,
.gw-stats-table th:first-child{
  white-space:nowrap;
  font-variant-numeric:tabular-nums;
}
/* 表头与合计行加区分色：中间是可滚动的明细，两头是「框架」。 */
.gw-stats-table thead th{
  font-size:12px;font-weight:600;color:var(--gw-fg-3);
  white-space:nowrap;
}
.gw-stats-table tfoot td{
  font-weight:700;
  border-top:2px solid var(--gw-border);
  background:var(--gw-bg);
}
/* 窄屏允许横向滚动——八列在手机上放不下，但不要把数字截断。 */
/**
 * 统计表：**保持正常的表格布局**，不要 display:block。
 *
 * 之前这里写了 display:block 想让窄屏横向滚动，结果是表格失去
 * table 布局，行高塌陷、内容被裁（实测高度 110px 却只显示出一行文字）。
 * 横向滚动交给外层 .gw-panel——它本来就有 overflow-x:auto。
 */
.gw-stats-table{
  width:100%;border-collapse:collapse;
}

/* ===== 区块卡片（账号迁移 / 签到 / 账号池 / 登录）===== */
.gw-restart-block{margin:0;padding:0}
.gw-restart-card{
  margin:var(--sp-4) 0 0;padding:var(--sp-4) var(--sp-5);
  border:1px solid var(--gw-border);
  border-radius:var(--gw-r);
  background:var(--gw-surface);
  box-shadow:var(--gw-shadow-1);
  transition:border-color .16s ease,box-shadow .16s ease;
}
.gw-restart-card:hover{border-color:var(--gw-dim)}
.gw-restart-head{display:flex;align-items:center;gap:var(--sp-2);flex-wrap:wrap}
.gw-restart-title{
  font-size:13.5px;font-weight:650;color:var(--gw-fg);
  display:inline-flex;align-items:center;gap:7px;margin-right:var(--sp-1);
}
.gw-restart-title::before{
  content:"";width:3px;height:14px;border-radius:2px;
  background:var(--gw-brand);opacity:.85;flex:none;
}

/* ===== 账号池统计数字 ===== */
.gw-pool-stats{display:flex;gap:var(--sp-2);flex-wrap:wrap;margin:var(--sp-3) 0 0}
.gw-pool-stat{
  flex:1 1 140px;padding:var(--sp-3) var(--sp-4);
  border:1px solid var(--gw-border);border-radius:var(--gw-r);
  background:var(--gw-surface-2);
}
.gw-pool-stat-label{font-size:11px;color:var(--gw-fg-3);letter-spacing:.03em;text-transform:uppercase}
.gw-pool-stat-value{font-size:20px;font-weight:700;line-height:1.2;
  font-variant-numeric:tabular-nums;color:var(--gw-fg)}

/* ===== 页脚 ===== */
.gw-footer{
  margin:var(--sp-10) 0 0;padding-top:var(--sp-4);
  border-top:1px solid var(--gw-border-1);
  font-size:12px;line-height:1.8;color:var(--gw-fg-3);
}
.gw-footer p{margin:0 0 var(--sp-1)}

a{color:var(--gw-brand);text-decoration:none;transition:opacity .15s ease}
a:hover{text-decoration:underline;opacity:.88}
a:focus-visible{outline:2px solid var(--gw-brand);outline-offset:2px;border-radius:3px}

code{
  font-family:ui-monospace,SFMono-Regular,"SF Mono",Menlo,monospace;font-size:12px;
  background:var(--gw-surface-2);padding:1.5px 6px;border-radius:5px;
  border:1px solid var(--gw-border-1);color:var(--gw-fg-2);
}

/* ===== 下拉框 =====
   原生 <select> 的问题：箭头由浏览器画，各平台长相不同（Chrome 灰三角、
   Safari 细线、Windows 带边框），而本页在**同一行**里既有按钮又有下拉框——
   不统一就会显得拼凑。

   做法：appearance:none 关掉原生外观，箭头用**内联 SVG**（data URI）自己画。
   不引图标库：这个网关要在内网/离线环境跑，字体与图标 CDN 都可能不可达。

   ## 四条与 skill 规范对应的约束
   - 要有可见边框与背景（Forms / Input Affordance：输入控件必须看起来可交互）
   - focus-visible 用品牌色环（Focus States：绝不裸删焦点轮廓）
   - hover 只改边框与背景，不改尺寸（避免鼠标移过时布局跳动）
   - 过渡时间走统一 token，且尊重 prefers-reduced-motion（见文件末尾的媒体查询） */
select{
  cursor:pointer;
  font:inherit;
  font-size:13px;
  color:var(--gw-fg);
  background-color:var(--gw-surface-2);
  /* 箭头：浅灰描边，与 --gw-fg-3 同一视觉重量。 */
  background-image:url("data:image/svg+xml;charset=utf-8,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 12 12' fill='none' stroke='%238a94a6' stroke-width='1.6' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M3 4.5 6 7.5 9 4.5'/%3E%3C/svg%3E");
  background-repeat:no-repeat;
  background-position:right 9px center;
  /* 右侧留出箭头位置，否则长文本会压在箭头上。 */
  padding:5px 28px 5px 9px;
  border:1px solid var(--gw-border);
  border-radius:var(--gw-r-sm);
  /* 尺寸变化不该被选中态撑开。 */
  min-height:30px;
  line-height:1.4;
  /* 触发按钮里的文字也不换行：档位「跟随上游（high）」在 106px 宽的列里
     会被折成三行、把整行撑到 46px。需要时用省略号。 */
  white-space:nowrap;
  text-overflow:ellipsis;
  -webkit-appearance:none;
  appearance:none;
  transition:border-color .15s ease, background-color .15s ease, box-shadow .15s ease;
}
/* Firefox 的 select 没有 appearance:none 也仍会画自己的箭头之外的内边距，
   但箭头在 modern FF 里已被上面的 background-image 覆盖；这里只清掉额外的
   文本缩进（老版本 FF 会多缩 4px）。 */
select::-ms-expand{display:none}
select:hover:not(:disabled){
  border-color:var(--gw-brand);
  background-color:var(--gw-raised);
}
select:focus-visible{outline:2px solid var(--gw-brand);outline-offset:2px}
select:disabled{cursor:not-allowed;opacity:.55}
/* 选项列表由操作系统绘制，只能设基础配色；深色主题下这一步能让它不至于
   白底黑字突然跳出来。 */
select option{background-color:var(--gw-surface);color:var(--gw-fg)}

/* ===== 自定义下拉**弹出框**（弹出后的选项列表）=====

   原生弹出列表由操作系统绘制，CSS 只能改 option 的背景与文字色——
   圆角、阴影、勾选、hover 全都碰不到。要真正美化，可以用
   appearance: base-select（Chrome 135+ / Edge 135+，可完全定制的
   select 渲染模式）。

   **关键取舍**：base-select 仍然是一个真正的 select 元素，所以
   键盘操作、移动端滚轮、读屏语义全部保留。这是「自绘一个 div 列表」
   做不到的——那种做法会丢掉 select 的原生行为。

   支持的浏览器拿到美化后的弹出框；不支持的（Safari / Firefox 目前）
   继续用原生列表，appearance:none 那套回退依然生效，不会坏。 */

@supports (appearance: base-select) {
  select,
  ::picker(select) {
    appearance: base-select;
  }

  /* 触发按钮：保持原来的外观，只补 base-select 模式下需要重述的两点。 */
  select{
    /**
     * 箭头仍用**背景图**（与不支持 base-select 时的回退是同一张）。
     *
     * 试过 ::picker-icon + CSS 三角，但它的布局由浏览器控制：
     * display 会被强制算成 block，三角被挤到第二行。背景图没有这个问题，
     * 而且两套路径共用同一张 SVG，视觉完全一致。
     */
    padding-right:28px;
  }

  /* 展开态的视觉反馈：让它看起来「被按下」。 */
  select:open{
    border-color:var(--gw-brand);
    box-shadow:0 0 0 3px var(--gw-brand-soft);
  }

  /* ::picker-icon 由浏览器生成，本页不用它画三角（背景图已负责），
     只把它隐藏掉，避免和背景图箭头叠成两个。 */
  select::picker-icon{display:none}

  /* 弹出框本体。 */
  ::picker(select){
    /**
     * 定位：交给 UA，不要自己写 position-anchor。
     *
     * ## 为什么不用 position-anchor / anchor()
     *
     * ::picker(select) 的锚点是**浏览器自动绑定到触发它的 select** 的。
     * 手动写 position-anchor 会把这层自动绑定覆盖掉，
     * 而 picker 并不在自定义锚点的作用域里，结果 anchor() 全部算成 auto
     * ——实测 width 变成 auto、inset-inline-start 变成 auto，
     * 于是弹出框退回浏览器默认定位（偏右）。
     *
     * 只在需要**改位置**时才用 position-area；这里要的是「左对齐、贴住」，
     * 用默认锚定 + 宽度约束已经够。
     */
    /* 横向：至少和按钮一样宽；内容更宽时按内容走，但被 max-width 收住。 */
    min-width:anchor-size(width);
    max-width:min(360px, calc(100vw - 32px));
    /* 去掉系统默认的边框与外观，换成本页的圆角与阴影。 */
    border:1px solid var(--gw-border);
    border-radius:var(--gw-r);
    background:var(--gw-raised);
    box-shadow:var(--gw-shadow-2),var(--gw-shadow-inset);
    margin-block:var(--sp-1);
    padding:var(--sp-1);
    /* 选项多时限制高度并自带滚动，避免拉出屏幕。 */
    max-height:min(320px, 60vh);
    overflow-y:auto;
    /* 入场：轻微上移 + 淡入。被 prefers-reduced-motion 覆盖。 */
    opacity:0;
    transform:translateY(-4px);
    transition:opacity .14s ease, transform .14s ease;
  }
  ::picker(select):popover-open{
    opacity:1;
    transform:translateY(0);
  }

  /* 单个选项：圆角、内边距、hover/焦点态都由自己控制。 */
  select option{
    display:flex;
    align-items:center;
    /* 选项文字一律不换行：档位（跟随上游 high）这类文字在窄列里会被折成
       三行，把整行撑高。需要时用省略号，而不是折行。 */
    white-space:nowrap;
    gap:var(--sp-2);
    padding:7px var(--sp-3);
    border-radius:var(--gw-r-sm);
    font-size:13px;
    color:var(--gw-fg);
    /* 原生勾选标记由 ::checkmark 控制，这里给它留位置。 */
    cursor:pointer;
  }
  select option:hover,
  select option:focus-visible{
    background:var(--gw-brand-soft);
    color:var(--gw-fg);
    outline:none;
  }
  /* 当前选中项：左侧留出勾选位并显示品牌色勾。 */
  select option:checked{
    background:var(--gw-brand-soft);
    color:var(--gw-brand);
    font-weight:600;
  }
  select option::checkmark{
    content:"";
    /* 未选中时也占位，避免选中时文字位移。 */
    width:14px;
    height:14px;
    flex:none;
    background-repeat:no-repeat;
    background-position:center;
    background-size:contain;
  }
  select option:checked::checkmark{
    background-image:url("data:image/svg+xml;charset=utf-8,%3Csvg xmlns='http://www.w3.org/2000/svg' width='14' height='14' viewBox='0 0 14 14' fill='none' stroke='%233b6fe0' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M2.5 7.5 5.5 10.5 11.5 3.5'/%3E%3C/svg%3E");
  }
}
input[type="checkbox"]{cursor:pointer;accent-color:var(--gw-brand)}
input[type="file"]{cursor:pointer}

/* ===== 两栏布局（方案 C：概览页消除右侧留白）=====
   窄屏自动堆成一栏，不写死宽度。 */
.gw-two-col{display:grid;grid-template-columns:minmax(0,1.15fr) minmax(0,1fr);gap:var(--sp-5)}
.gw-col{min-width:0}
.gw-col > .gw-section-title:first-child{margin-top:0}
@media (max-width:880px){.gw-two-col{grid-template-columns:1fr;gap:var(--sp-2)}}

/* ===== 账号名不换行 =====
   用户要求「账号列调宽一点，不要让数据换行」。
   加宽只是把「能放下的字符」变多，真正保证不换行的是 white-space:nowrap——
   否则一个特别长的备注仍会把名字挤成两行。
   超长时用省略号，并由 title 显示完整内容（不丢信息）。 */
.gw-account-name{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:100%}
.gw-account-name .gw-alias{white-space:nowrap}

/* ===== 账号行的操作列：备注 / 测试 / 删除 =====
   三个按钮用**颜色**区分用途，因为文字都是两个汉字，光看字容易点错：
   - 备注（蓝）：只改显示，不花钱、不危险
   - 测试（绿）：花积分，但不改状态
   - 删除（红）：不可撤销
   用 nowrap 保证「备注」「测试」不会被折成两行。 */
.gw-row-actions{white-space:nowrap}
.gw-row-actions .gw-btn{display:inline-block}
.gw-row-actions .gw-btn + .gw-btn{margin-left:var(--sp-1)}

/* ===== 探测结果里的模型名（限流按模型判定，所以要显示） ===== */
.gw-probe-model{display:inline-block;font-size:11px;color:var(--gw-fg-3);
  font-family:ui-monospace,SFMono-Regular,Menlo,monospace;cursor:help;
  max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}

/* ===== 恢复时间（异常账号旁边的小字） ===== */
.gw-retry{display:inline-block;margin-top:2px;font-size:11px;color:var(--gw-warn);
  white-space:nowrap;cursor:help}

/* ===== 日志表格：固定列宽，内容吃掉剩余空间 =====
   用户报的问题：表格没填满，右边一片空白。
   根因是表格 width:100% 但列宽由内容决定——内容短时表格看起来「没撑开」。
   用 colgroup 固定前两列（时间/类型都是定长），第三列自动占满。 */
.gw-journal-table{table-layout:fixed}
.gw-journal-table th,.gw-journal-table td{
  white-space:normal;word-break:break-word;overflow-wrap:anywhere;
}
.gw-journal-time{font-variant-numeric:tabular-nums;font-feature-settings:"tnum"}
.gw-journal-kind{white-space:nowrap}
.gw-journal-text{line-height:1.6}

/* ===== 分页 ===== */
.gw-pager{justify-content:center;margin-top:var(--sp-3)}
.gw-pager-info{font-size:12px;color:var(--gw-fg-3);padding:0 var(--sp-2);
  font-variant-numeric:tabular-nums}

/* ===== 折叠卡片（方案 B）=====
   用原生 <details>/<summary>：键盘（Enter/Space）、读屏（expanded 状态）、
   浏览器查找（Ctrl+F 会自动展开）全部免费，不需要自己实现一套。
   自绘一个 div 折叠需要补 aria-expanded + tabindex + keydown，还容易漏。 */
.gw-fold{
  margin:var(--sp-2) 0 0;
  border:1px solid var(--gw-border);
  border-radius:var(--gw-r);
  background:var(--gw-surface);
  box-shadow:var(--gw-shadow-1);
  overflow:hidden;
  transition:border-color .16s ease;
}
.gw-fold:hover{border-color:var(--gw-dim)}
.gw-fold[open]{border-color:var(--gw-border)}
/* summary 去掉默认三角，自己画一个能跟主题走的 */
.gw-fold > summary{
  list-style:none;cursor:pointer;
  display:flex;align-items:center;gap:var(--sp-2);
  padding:11px var(--sp-4);
  font-size:13.5px;font-weight:650;color:var(--gw-fg);
  user-select:none;
}
.gw-fold > summary::-webkit-details-marker{display:none}
.gw-fold > summary::marker{content:""}
.gw-fold > summary:focus-visible{outline:2px solid var(--gw-brand);outline-offset:-2px}
/* 左侧强调线（与 .gw-restart-title 一致） */
.gw-fold > summary::before{
  content:"";width:3px;height:14px;border-radius:2px;flex:none;
  background:var(--gw-brand);opacity:.85;
}
/* 右侧的折叠指示符 */
.gw-fold > summary::after{
  content:"›";margin-left:auto;font-size:16px;line-height:1;
  color:var(--gw-fg-3);transform:rotate(90deg);
  transition:transform .18s ease;
}
.gw-fold[open] > summary::after{transform:rotate(270deg)}
.gw-fold-summary-note{
  margin-left:auto;font-size:11.5px;font-weight:400;color:var(--gw-fg-3);
  display:flex;align-items:center;gap:6px;
}
/* 展开区：加一点内边距，与 summary 的分隔线用 border-top */
.gw-fold-body{padding:0 var(--sp-4) var(--sp-4);border-top:1px solid var(--gw-border-1)}
.gw-fold-body > .gw-section-hint:first-child{margin-top:var(--sp-3)}

/* ===== 弹框（替代原生 confirm/prompt/alert）===== */
.gw-modal-host{position:fixed;inset:0;z-index:100;display:flex;align-items:center;
  justify-content:center;padding:var(--sp-4)}
.gw-modal-host[hidden]{display:none}
.gw-modal-backdrop{position:absolute;inset:0;background:rgba(8,10,14,.55);
  backdrop-filter:blur(3px);-webkit-backdrop-filter:blur(3px);
  animation:gw-modal-fade .16s ease-out}
.gw-modal{
  position:relative;z-index:1;
  width:100%;max-width:440px;padding:var(--sp-5);
  background:var(--gw-surface);
  border:1px solid var(--gw-border);
  border-radius:var(--gw-r-lg);
  box-shadow:0 24px 60px rgba(0,0,0,.45), 0 2px 8px rgba(0,0,0,.3), var(--gw-shadow-inset);
  animation:gw-modal-in .2s cubic-bezier(.2,.8,.3,1);
}
.gw-modal-title{margin:0 0 var(--sp-2);font-size:15px;font-weight:650;
  line-height:1.45;color:var(--gw-fg);letter-spacing:-.01em}
.gw-modal-text{margin:0 0 var(--sp-4);font-size:13px;line-height:1.65;color:var(--gw-fg-3)}
.gw-modal-input{margin:0 0 var(--sp-4);max-width:none}
.gw-modal-actions{display:flex;justify-content:flex-end;gap:var(--sp-2);margin-top:var(--sp-5)}
.gw-modal-actions .gw-btn{min-width:76px;justify-content:center}
@keyframes gw-modal-fade{from{opacity:0}to{opacity:1}}
@keyframes gw-modal-in{from{opacity:0;transform:translateY(8px) scale(.985)}to{opacity:1;transform:none}}

/* ===== 响应式 ===== */
@media (max-width:760px){
  .gw-shell{padding:var(--sp-4) var(--sp-3) var(--sp-8)}
  .gw-meta{gap:var(--sp-1) 0}
  .gw-meta > *{padding:0 var(--sp-2)}
  .gw-table th,.gw-table td{padding:8px 10px}
  .gw-restart-card{padding:var(--sp-3) var(--sp-4)}
}

/* ===== 减少动效偏好 ===== */
@media (prefers-reduced-motion:reduce){
  *,*::before,*::after{
    animation-duration:.01ms !important;
    animation-iteration-count:1 !important;
    transition-duration:.01ms !important;
    scroll-behavior:auto !important;
  }
}
`
