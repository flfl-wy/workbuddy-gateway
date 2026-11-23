# 变更记录

本项目版本号停在 `0.1.0`（私有包，未发布到任何 registry），所以下面按**日期**
分组，而不是按版本号。每条只记录「对接入方有影响」的变更——纯内部重构不进这里。

格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)。

---

## 2026-11-23

### 修复

- **Claude Code 接入被上游渠道校验拒绝（400 / code 11128）**。
  Claude Code 在 Anthropic 请求的 `system` 首块恒注入一行计费标识：

  ```
  x-anthropic-billing-header: cc_version=2.1.330.d01; cc_entrypoint=sdk-cli;
  ```

  该行由网关原样拼进 `messages[0].content` 后发给上游，上游据此判定
  「非官方客户端」并返回 11128。网关侧表现为
  `{"code":11128,"msg":"Illegal API invocation from an unapproved channel"}`。

  **定位过程**（用 Claude Code 真实请求体做二分，47586 字节）：

  | 改动 | 结果 |
  | --- | --- |
  | 原始请求体 | 400 |
  | **仅删 `system[0]`** | **200** |
  | 仅改 `cc_entrypoint=sdk-cli` → `cli` | 400 |
  | 仅改 `cc_version` | 400 |
  | 仅改为 `cc_entrypoint=claude-ai` | 400 |
  | 去掉 `metadata` / `thinking` / `context_management` / `output_config` | 400 |

  结论：触发条件是这个**标识行本身**，与它的取值无关，也与 tools、
  `metadata`、`thinking` 无关。

  **修复**：`systemTextOf()` 丢弃以 `x-anthropic-billing-header:` 开头的
  block（数组形式）或整段（字符串形式）。改写过的行仍是这一行，所以是
  整块丢弃而不是重写。

  **影响面**：只影响 Anthropic 协议路由。OpenAI 路由（`/v1/chat/completions`）
  用的是调用方自带的 `messages`，不经 `systemTextOf`，行为不变——所以 DSH 这类
  `api: openai-completions` 的接入方不受影响，也印证了修复前「DSH 正常、Claude
  Code 被拒」的差异来源。

  **风险**：README 已记录这项救援属于军备竞赛，上游若改为强制要求该行，
  本修复会失效（表现为再次返回 400）。

### 内部

- `test/anthropic-request.spec.ts` 增补 5 条用例：数组形式丢弃、前导空白
  也丢弃、字符串形式丢弃、丢弃后为空则不产生 system 消息、普通文本不受影响。

---

## 2026-11-22

### ⚠️ 不兼容变更（接入方需注意）

#### 1. Anthropic 协议的 `input_tokens` 语义修正

**影响**：用 Anthropic 协议接入的客户端，显示的输入 token 会**明显变小**。

Anthropic 规范里三个 input 字段互不重叠：

```
input_tokens + cache_read_input_tokens + cache_creation_input_tokens = 全部输入
```

网关之前把上游的 `prompt_tokens`（**含缓存**）直接当 `input_tokens`，导致客户端
把 `input_tokens` 和 `cache_read_input_tokens` 相加后得到**两倍**的值。

实测数据（同一次对话，同样的缓存命中数 34176）：

| provider | input | total |
| --- | --- | --- |
| `qwer`（OpenAI） | 1552 | 35792 |
| `sdf`（Anthropic，修复前） | 35766 | **70006** |

**修复后**：`input_tokens = max(0, prompt_tokens − cache_read)`。两个协议语义对齐。

提交：`51c0a70`

#### 2. 去掉默认推理档位注入

**影响**：客户端未指定 `reasoning_effort` 时，网关不再自动补一个档位。

**之前**的三级优先级：客户端显式值 → 配置 `defaultEfforts` → 上游 `defaultEffort`。
后两级已删除。

**理由**：
- 网关是传输层，不该替客户端决定档位（它同时改变成本与延迟）
- 上游的 `defaultEffort` **不代表实际默认行为**。实测 `deepseek-v4.1-flash`：
  不带 effort 时思考帧 `0/0/0/0/0`，带 `high` 时 `720` 帧

**现在**：客户端说什么就发什么；客户端没说就不发。

提交：`459385d`

> 注意：紧接的 `09f804d`（引入该机制）是**同一功能的引入与撤销**，
> 如果你在这两个提交之间取过代码，行为已变。

#### 3. 删除 `models.offModelIds` 配置的开关作用

**影响**：配置里的 `offModelIds` 字段仍可存在（不报错），但**不再参与任何请求路径**。

原来它是「允许完全关闭思考」的白名单，页面上对应一个复选框。全量实测 15 个模型后
发现那个开关对上游行为**没有任何影响**（`off` 一律被接受、多数被忽略），
继续保留只会误导。

同一时期删除了两个零调用点的死函数：`offAllowed()`、`normalizeOffEffort()`。

提交：`75d5a3b`、`5daa515`

### 新增

- **`GET /anthropic/v1/models`**：Anthropic 官方 SDK 与多数客户端启动时会拉模型列表，
  之前缺失导致「接入即 404」。响应遵循 Anthropic 形状（`type`/`display_name`/`created_at`
  + `has_more`/`first_id`/`last_id`）。提交：`bb3dc1e`
- **Anthropic 协议的 `thinking` 字段解析**：`{type:'disabled'}` → `off`；
  `{type:'enabled', budget_tokens:N}` 按 N 占 max_tokens 的比例映射 `low`/`high`/`max`。
  之前这个字段**完全没有被解析**，客户端传什么都被静默丢弃。提交：`3376a2e`
- **Anthropic 流式路径记账**：之前只有非流式路径记账，而 DSH 等客户端默认走流式，
  导致 Anthropic 接入时「当日消耗」永远是 0。提交：`3376a2e`
- **上游 `prompt_tokens_details.cached_tokens` / `completion_tokens_details.reasoning_tokens`
  透出**（OpenAI 协议）：缓存命中率的唯一标准来源。之前整个 details 被裁掉，
  客户端拿不到、命中率无从显示。提交：`9e77f60`
- **账本新增 token 统计**：`inputTokens` / `outputTokens` / `thinkingTokens` /
  `cacheHitTokens` / `requests`。旧格式（纯数字）由 `normalizeDay()` 兼容读入。
  提交：`3e69f26`
- **管理页顶部新增「当日消耗 Token」**（含缓存命中率内联显示）与
  「当日消耗积分」（原名「当日消耗」）。提交：`3e69f26`、`c193f58`、`4796f22`、`25b2a9c`

### 修复

- **`streaming aborted` 假日志**：收到上游 `[DONE]` 后仍继续 `reader.read()`，
  撞上上游关闭连接抛 `AbortError`，导致**每一次成功请求**都记一条中断日志。
  实测诊断：8 条里 7 条 `sawDone=true`。现在收到 `[DONE]` 即 `reader.cancel()` 结束；
  只有真的没发完 `[DONE]` 才记 `warn`。提交：`5f921df`
- **Anthropic 缓存命中字段读错**：读的是 Anthropic 专有的 `cache_read_input_tokens`，
  而上游从不下发该字段（恒为 0），实际数据在 `prompt_cache_hit_tokens`。
  这是「DSH 客户端命中率恒 0%」的根因。提交：`cf2ac27`
- **账本重启丢数据**：`load()` 只接受 `typeof value === 'number'`，格式升级为对象后
  会丢弃所有历史记录（表现：网关一重启当日统计归零）。提交：`3e69f26`

### 新增（续）

- **Base URL 显示本机局域网 IP**（如 `192.168.1.13:8099`），而不是 `127.0.0.1`。
  服务端启动时用 UDP 选路探一次本机出口地址（避开 VPN / 虚拟网卡），
  渲染进页面；前端只在服务端拿不到时才退回 `location.host`。
  这样在本机用回环地址打开页面，复制出来的仍是别的机器能用的地址。
- **接入地址的 Base URL 带复制图标**：14px 内联 SVG（不依赖图标字体或 CDN），
  点击即复制，成功后旁边浮出「已复制」（1.5 秒自动消失）。剪贴板不可用时
  （非安全上下文 / 页面未聚焦）退回「只选中地址文本」并提示按 Ctrl+C。

- **管理页「统计」分栏**：
  - 顶部三张汇总卡片（最近 30 天）：消耗积分 / 请求次数 / Tokens
  - 「近 30 天内数据统计。」作为「用量统计」标题下方的说明文字（灰色小字）
  - 每日用量柱状图，右上角可在「积分」与「Tokens」之间切换
  - 柱子悬停显示「日期 + 当日消耗」，随当前指标（积分/Tokens）变化
  账本本来就在按天记录（保留 60 天），`recentDays()` 也一直取到了快照里
  ——但页面从没渲染过。所以这次是**把已经有的数据展示出来**，没改账本结构。
  四个设计决定：
  - **表格只显示有记录的天**（`requests > 0`）。补齐的空白日在表格里只是
    破折号，会把唯一有数据的那天淹掉
  - **柱状图却保留空白天**。时间轴必须连续——少一根柱子会让日期错位，
    读者会误以为那两天相邻
  - 合计的缓存命中率用「合计命中 ÷ 合计输入」，不是每天比率的平均
    ——后者会给小样本的日子过高权重
  - 两套指标的数据**都写进 DOM**，切换只改容器上的 `data-metric`（CSS 决定
    显示哪个）。不重新渲染，避免切换时闪一帧
  - 悬停提示是自绘浮层，不用原生 `title`：原生有约 1 秒延迟、样式不可控、
    触屏完全不显示

> 逐日明细表格曾存在（`statsTable`），后按要求移除——柱状图 + 悬停提示
> 已经覆盖了「哪天花了多少」这个需求，表格是冗余的。

### 新增（续）

- **页面加载时自动复探「限流已到期」的账号**：限流的解除是按时间的
  （`retryDue`），池排序每轮重算，所以账号到点就自动回到轮换——但**页面显示**
  读的是探测仓库里的旧记录，不会自己变，于是出现「其实能用了，页面还标着
  限流中」。现在服务端算出 `reprobeIndexes`（只含 `rate-limited` /
  `model-busy` 且时间已过的），页面加载时自动探这几个，探完刷新。
  用 `sessionStorage` 防 F5 连点。**探完只就地更新探测单元格，不刷新整页**
  ——刷新会把用户踢回默认分栏（概览）并让页面闪一下。
- **换号成功即清除限流状态**：`failover` 之前只有 `recordFailure`（失败会记，
  成功什么都不做）。现在加了 `recordSuccess`——池切换到限流到期的账号并且
  请求成功时，直接写 `outcome: 'ok'`，页面不必再等一次手点探测（那要真实
  花约 25k token / 账号）。

### 变更

- **监听地址可部署到服务器**：配置文件加 `listen: {host: '0.0.0.0', port: 8099}`
  即可局域网访问。配套两处修正：
  - 页面上的安全说明原本**硬编码**「当前只监听回环地址，所以暴露面限于本机」，
    改成 `0.0.0.0` 后这句话就是假的。三处说明改为按 `listenIsLoopback` 动态渲染，
    非回环时明确警告「网络上的任何机器都能读到它，也能改配置、删账号」
  - **Base URL 改为前端用 `location.host` 拼**。监听 `0.0.0.0` 时服务端只知道
    `0.0.0.0:8099`，那不是能连的地址；而浏览器里的 `location.host` 一定对
    ——走局域网 IP 就显示局域网 IP，走域名就显示域名，走反向代理也对

> **风险提示**：管理页 `/admin` 无鉴权，含 15 个写接口（改模型配置、删账号、
> 触发探测花积分、重启网关，以及 API key 明文）。改成非回环监听后，任何能
> 访问该端口的人都能操作。启动日志会打警告，建议同时配置 `auth.allowIps`。

### 修复（续）

- **柱状图不画「只有积分、没有请求数」的历史数据**。账本升级前的记录只有
  `credit`，`requests` 补成 0。柱高与 `data-has` 都按 `requests > 0` 判断，
  于是那天的柱子被压成 2px 基线、完全看不见——但那天确实花了 54.67 积分。
  改为按**指标本身是否有值**判断。悬停提示同步修正（不再说「无请求」）。

### 移除（续）

- **账号池排序里的「用户手写顺序」**（`orderAccountIds`）。它从来没有被任何
  调用方传入——页面上没有这个 UI、配置里也没有这个字段，等于一段死代码。
  排序因子从 9 条减到 8 条，`rankPool` / `pickAccount` 的签名也去掉了这个参数。

### 移除（续）

- **概览页**（含「健康检查」列表与 `snapshot.checks` 数据）。确认选择「彻底删掉」，
  所以连数据一起移除，不留死代码：
  - `page.ts`：概览 tab、面板、`healthBadge` 计算
  - `snapshot.ts`：`buildChecks()`（61 行）、`checks` 字段与类型
  - `styles.ts`：`.gw-checks` / `.gw-check*` 样式（含一条响应式残留）
  - 默认分栏从 `overview` 改为 `accounts`

### 移除

- **配置页的「导入 / 导出」**：界面区块、前端脚本、`/admin/config/export` 与
  `/admin/config/import` 两个路由、以及 `admin/transfer.ts` 模块（含
  `applyImport` / `exportConfig` / `importFromPlugin` / `validateExportDocument`）
  全部删除。账号 tab 的「导出账号…」「导入文件」是**另一套**（凭据迁移），不受影响。

### 内部

- **`admin/page.ts` 拆分**：2310 行 → 927 行。内联客户端脚本（1384 行）移入
  `admin/client-script.ts`。`test/template-quotes.spec.ts` 的检查范围同步扩大。
- **上游版本锁定** `dsh-connect-workbuddy: 5.25.2`（去掉 caret）。
  桥接层依赖上游**打包产物的内部结构**（chunk 布局、压缩别名），
  一次 minor 升级若改了 tsdown 配置就会在启动时失败。升级需手动验证。

---

## 2026-11-21 及更早

早于本记录开始维护的部分，可按 `git log` 查看。几个值得知道的关键决策：

- **账户池排序**：`rankPool` / `exclusionOf` / `retryDue`，无最大换号次数上限，
  终止靠 `tried` 数组去重。见 `src/upstream/pool.ts`
- **JWT `exp` 是唯一可信的过期来源**：`refreshExpiresAtMs` 字段在**两个方向上都会撒谎**，
  不参与续期判断。见 `test/token-refresh-scheduler.spec.ts`
- **`appearance: base-select`** 用于自定义下拉框（Chrome 135+）。踩过的坑：
  `::picker(select)` 由浏览器自动锚定，**手动设 `position-anchor` 反而会破坏它**；
  `inset-area` 已被重命名为 `position-area`
