# 与上游 `dsh-connect-workbuddy` 的同步机制

> 本文回答一个问题：**上游发新版之后，这个项目要怎么跟上？**
> 答案是：多数情况什么都不用做；少数情况会在测试里变红，红在哪里就改哪里。

---

## 一、关系：不 fork、不 vendor、不复制

| 方案 | 上游更新后 | 代价 |
| --- | --- | --- |
| fork 一份源码 | 要手动 merge，通常越拖越难 | 双份维护，最终分叉 |
| vendor 复制几个文件 | 要人肉 diff | 复制那一刻就开始腐烂 |
| **npm 依赖 + 桥接**（本项目的做法） | `npm install dsh-connect-workbuddy@latest` | 依赖上游的**构建产物布局**（见下） |

本项目在 `package.json` 里把 `dsh-connect-workbuddy` 声明为普通依赖，升级即同步。

---

## 二、为什么不能直接 `import 'dsh-connect-workbuddy'`

2026-11-20 实测（Node 24.15.0，上游 5.25.2）：

```
$ node -e "import('dsh-connect-workbuddy')"
✗ ERR_MODULE_NOT_FOUND: Cannot find package '@earendil-works/pi-ai'
  imported from …/dsh-connect-workbuddy/lib/index.js
```

原因在上游的构建配置：`lib/index.js` 是**给 DSH 宿主用的**，它在**顶层静态**
import 三个宿主 peer 包 —— `@earendil-works/pi-ai`、`@deepseek-ai/dsh-llm`、
`@deepseek-ai/schemastery`。这三个包由 DSH 安装时提供，独立进程里没有。

即使你只想要 `WorkBuddyUpstreamClient`（它本身零宿主依赖），也会因为整包被
加载而失败。

### 但共享 chunk 是干净的

上游把 `auth` / `at-rest` / `upstream` / `host-peers` 这些模块打进了**另一个
chunk**（`lib/host-heartbeat-<hash>.js`）。实测它**只** import `node:*`：

```
$ grep -oE 'from "[^"./][^"]*"' lib/host-heartbeat-BDwQzVNn.js | sort -u
from "node:child_process"
from "node:crypto"
from "node:fs"
from "node:fs/promises"
from "node:os"
from "node:path"
from "node:url"
```

所以它能被独立进程加载。`src/upstream/bridge.ts` 就是从这里取符号。

### 两个必须自己解决的问题

1. **chunk 文件名带内容 hash**（`host-heartbeat-BDwQzVNn.js`），每次上游构建都变。
   → 解法：**扫 `lib/` 找那个被 `index.js` import 的 chunk**，不写死名字。
2. **导出名被压缩成短名**（`WorkBuddyUpstreamClient` → `rt`），且压缩策略可能变。
   → 解法：**从 `index.js` 的 import 语句反向解析别名表**。那行是上游自己写的
   `import { rt as WorkBuddyUpstreamClient } from "./chunk.js"`，等于让它告诉我们映射。

两者都不依赖压缩策略或文件名，所以**上游发版通常不需要改这段代码**。

---

## 三、上游更新后的标准流程

```bash
# 1. 升级并检查契约（不花钱、不联网请求上游服务）
node scripts/sync-upstream.mjs --update

# 2. 跑测试（含契约测试）
npm test

# 3. 手工过一条真实请求（升级了凭据/协议相关的东西时必做）
npm run build && npm start
curl -s localhost:8099/v1/models -H "Authorization: Bearer $WORKBUDDY_GATEWAY_TOKEN"
```

`scripts/sync-upstream.mjs` 的退出码就是结论：

- **退出码 0** → 上游契约完好，网关无需改动。
- **退出码非 0** → 打印出具体破了哪一条，按下表处理。

---

## 四、契约破了怎么修

`bridge.ts` 依赖上游的三件事实，对应三类失败：

| 失败信息 | 含义 | 修法 |
| --- | --- | --- |
| `lib/index.js no longer imports "./<chunk>"` | 上游改了 chunk 划分 | 看新的 `lib/` 目录，找出真正含那些符号的文件，改 `findSharedChunk` 的判据 |
| `<name> (no alias in index.js)` | 上游不再从根入口导出该符号 | 要么换一个等价符号，要么改 `index.js` 的解析方式；**这是接口变更，需要重新评估功能** |
| `<name> (alias X not exported by <chunk>)` | 别名解析对了但 chunk 里没有 | 多半是 tsdown 换了压缩方式，检查别名正则是否还适用 |
| `共享 chunk import 了宿主包` | 上游把某个宿主包拖进了这个 chunk | 该 chunk 不能再用；需要找别的方式（见下） |

### 最后那条失败意味着什么

如果上游把宿主依赖拖进共享 chunk，桥接方案就失效了。那时的正解是**给上游提
PR**：在它的 `package.json` 里加一个 headless 子入口，只 re-export 干净的模块：

```json
"exports": {
  ".": { "types": "./lib/index.d.ts", "default": "./lib/index.js" },
  "./headless": { "types": "./lib/headless.d.ts", "default": "./lib/headless.js" }
}
```

改动小于 50 行，对现有插件零风险。本项目一旦该入口可用，`bridge.ts` 可以整块
删掉，改成一行静态 import——那是最干净的状态。

---

## 五、为什么不改成 tsc 编译上游源码

试过，结论是**不采用**：

```bash
$ node -e "import('<上游>/src/upstream.ts')"
✗ ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX
  TypeScript parameter property is not supported in strip-only mode
  at src/upstream.ts:5078
```

Node 24 的类型剥离模式不支持 parameter properties，而全仓有 **216 处**。
`--experimental-transform-types` 能跑，但：

- 它加载的是上游 **git 仓库的 `src/`**，不是 npm 包（包的 `files` 白名单里没有 `src`）；
- 意味着要 clone 上游仓库、跟着它的提交走，那就不是「依赖升级」而是「跟踪源码」，
  回到了 vendor 的问题；
- 每个 `.ts` 都要现编译，启动慢，且把实验特性变成运行时前提。

相比之下，从构建产物取符号只依赖「上游确实构建过」这一件事，而这是 npm 包的定义。

---

## 六、本地已验证的实测记录

环境：macOS / Node v24.15.0 / 上游 5.25.2 / 2026-11-20

| 项目 | 结果 |
| --- | --- |
| 根入口静态 import | ✗ `ERR_MODULE_NOT_FOUND: @earendil-works/pi-ai` |
| 共享 chunk 独立加载 | ✓ 144 个导出 |
| 别名解析 | ✓ 127 条 |
| 8 个必需导出全部可解析 | ✓ 全部 `function` |
| 凭据读取（cn） | ✓ 19 个账号 |
| 模型目录 | ✓ 15 个模型 |
| 真实 chat（非流式聚合） | ✓ 2.3 s，正文正确 |
| 真实 chat（流式） | ✓ 帧已规范化 |
| 工具调用往返 | ✓ `finish_reason: tool_calls`，参数正确 |
| 三进程并发读 vault | ✓ 零文件改动、零 `.lock` 残留 |
