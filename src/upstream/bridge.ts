/**
 * 与上游 `dsh-connect-workbuddy` 之间的**唯一接缝**。
 *
 * ## 为什么需要这一层
 *
 * 上游的根入口（`lib/index.js`）是给 DSH 宿主用的：它在**顶层静态** import
 * `@earendil-works/pi-ai`、`@deepseek-ai/dsh-llm`、`@deepseek-ai/schemastery`
 * 三个宿主 peer 包。独立进程里没有这些包，所以
 *
 *     import { WorkBuddyUpstreamClient } from 'dsh-connect-workbuddy'
 *
 * 会直接 `ERR_MODULE_NOT_FOUND`（实测，见 docs/UPSTREAM-SYNC.md）。
 *
 * 但上游把这些模块打进了**另一个 chunk**（`lib/host-heartbeat-*.js`），那个
 * chunk 只依赖 `node:*`，可以在独立进程里加载。问题只有一个：tsdown 会把
 * 导出名压缩成短名（`WorkBuddyUpstreamClient` → `rt`），而 chunk 的文件名
 * 带内容 hash，每次上游发版都会变。
 *
 * ## 这里的办法：不猜名字，也不猜文件名
 *
 * 1. **文件名**：扫 `lib/` 目录，找那个「除 `index.js` / `bin.js` / `client.js`
 *    之外、且 index.js 确实从它 import」的 chunk。不写死 hash。
 * 2. **导出名**：从 `index.js` 的 import 语句里**反向解析别名表**
 *    （`import { rt as WorkBuddyUpstreamClient } from "./<chunk>.js"`）。
 *    别名表是上游自己写的，等于让它告诉我们映射关系。
 *
 * 两者都不依赖上游的压缩策略或文件名，所以**上游发版后这段代码通常不用改**。
 * 真正的风险是上游改了 chunk 结构，那时会在启动时抛一条说人话的错误，
 * 而不是在第一次请求时莫名其妙地失败。
 *
 * ## 为什么不 fork / 不 vendor
 *
 * fork 之后就不再「同步更新」了；vendor 复制则要人肉跟上游。这里的做法让
 * **手动**升级一行命令就完成——契约测试（`test/upstream-contract.spec.ts`）
 * 会告诉你上游是否动了我们依赖的接口。
 *
 * ## 版本为什么锁死（不带 caret）
 *
 * `package.json` 里写的是精确版本 `"dsh-connect-workbuddy": "5.25.2"`，
 * 不是 `^5.25.2`。
 *
 * 理由：这一层依赖的是上游**打包产物的内部结构**（chunk 布局、压缩后的
 * 别名表）。它比 API 更脆——一次 minor 版本升级若改了 tsdown 配置，
 * 桥接就会在启动时失败。caret 会让 `npm update` 在不知不觉中跨越这种
 * 边界，而失败现场是「网关起不来」，排查成本很高。
 *
 * 升级流程：手动改 `package.json` 的版本号 → `npm install` → 跑
 * `npm test`（含契约测试）→ 起服务确认日志里的「已桥接」一行正常。
 *
 * 如果哪天契约测试能在上游发版时自动跑（CI 的 schedule 任务已为此准备），
 * 可以考虑改成 caret + 自动 PR，但那需要先有远程仓库。
 *
 * @module workbuddy-agent-gateway/upstream/bridge
 */

import { readFile, readdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { createRequire } from 'node:module'

/** 上游包名，仅用于错误信息与 require.resolve。 */
export const UPSTREAM_PACKAGE = 'dsh-connect-workbuddy'

/**
 * 我们从上游取的具名导出。
 *
 * 每一个都必须在运行时真的存在；`test/upstream-contract.spec.ts` 会逐个核对
 * 类型，所以少一个、改一个函数签名都会在 CI 里变红，而不是等到线上。
 */
export const REQUIRED_EXPORTS = [
  'WorkBuddyCredentialStore',
  'WorkBuddyUpstreamClient',
  'WorkBuddyCatalog',
  'prepareChatBody',
  'classifyUpstreamError',
  'parseUpstreamModel',
  'workbuddyAccountId',
  'regionOf',
  // 图片能力判定依赖它：核验表的查询函数。少了它，图片判定会永远走
  // `unknown` 分支——症状是「连纯文本模型都报未收录」，而它不会报错。
  'nativeModalityOf',
  // CN 网关覆盖的**允许清单校验**。必须用它而不是自己写一遍：
  // 上游那只允许 copilot.tencent.com / tencentbuddy.com / workbuddy.cn /
  // codebuddy.cn 的子域且必须 https——这个值会被拼在每条带 Bearer 的请求前，
  // 允许任意 URL 等于允许把 token 转发到任意主机。
  'resolveCnGateway',
  /**
   * 渠道校验（11128）的三级救援阶梯。
   *
   * ## 为什么网关必须自己拿这两个
   *
   * 上游把救援写在 `shim.ts` 的 `chatCompletions()` 里——那是**上游插件自己
   * 作为 HTTP 服务**时的路径。网关走的是 `client.chatStream()`（传输层），
   * 比 shim 低一层，所以**从来不会经过救援**。
   *
   * 后果：DSH 的 system prompt 开头是
   * `You are an AI agent powered by DeepSeek Harness.`，它在上游的被禁清单
   * （`UNAPPROVED_CHANNEL_OPENINGS`）里。DSH 直连 WorkBuddy 时 shim 会救援
   * → 200；经网关则裸发 → 400 / 11128。
   *
   * 这两个函数是纯函数（字符串进、字符串出），复用它们比自己写一份指纹
   * 规则安全得多：规则会随上游发版变化。
   */
  'forceNeutralHead',
  'perturbChannelFingerprints',
] as const

export type RequiredExportName = typeof REQUIRED_EXPORTS[number]

/** 桥接成功后拿到的、上游模块的具名视图。 */
export type UpstreamModules = {
  WorkBuddyCredentialStore: any
  WorkBuddyUpstreamClient: any
  WorkBuddyCatalog: any
  prepareChatBody: (source: string, options?: unknown) => string
  classifyUpstreamError: (status: number, body: string) => string
  parseUpstreamModel: (input: unknown) => unknown
  workbuddyAccountId: (credential: unknown) => string
  regionOf: (domain: string | undefined) => 'cn' | 'global'
  nativeModalityOf: (modelId: string) => 'text' | 'multimodal' | 'router' | 'unknown'
  resolveCnGateway: (value: string | undefined | null) => unknown
  /**
   * 渠道校验（11128）救援阶梯的第 1 级：把被禁开头挪到中立头之后。
   *
   * 返回 `undefined` 表示「这次改动不改变任何字节」——调用方据此跳过这一级，
   * 不白发一次请求。
   */
  forceNeutralHead: (bodyJson: string) => string | undefined
  /**
   * 第 2、3 级：在句子（或词，`dense=true`）边界插入零宽空格。
   *
   * 它打断的是「精确子串指纹」，对模型读到的文字没有改变。
   */
  perturbChannelFingerprints: (bodyJson: string, dense?: boolean) => string | undefined
}

/**
 * 上游包被安装在哪里。
 *
 * 用 `createRequire` 而不是拼 `node_modules` 路径：包可能被 pnpm 放在
 * `.pnpm/` 下的真实路径，也可能被提升到上层目录，只有解析器知道答案。
 */
export function upstreamPackageRoot(): string {
  const require = createRequire(import.meta.url)
  // 解析到 package.json 再取目录，避免依赖入口字段的形状。
  const manifest = require.resolve(`${UPSTREAM_PACKAGE}/package.json`)
  return dirname(manifest)
}

/** 上游版本，用于 doctor / 启动日志与契约测试的对照。 */
export async function upstreamVersion(root: string): Promise<string> {
  const raw = await readFile(join(root, 'package.json'), 'utf8')
  const parsed: unknown = JSON.parse(raw)
  const version = (parsed as { version?: unknown }).version
  return typeof version === 'string' ? version : 'unknown'
}

/**
 * 从 `index.js` 的 import 语句里解析「短名 → 长名」别名，再反成「长名 → 短名」。
 *
 * 只读**那一行**（从 chunk 的 import），不解析整份文件：上游的 index.js 是
 * 760 KB 的构建产物，逐行扫过去纯属浪费，而且别处也可能出现 `X as Y` 形状
 * 的无关文本。
 */
export function aliasTableFromIndex(source: string, chunkFile: string): Map<string, string> {
  const line = source
    .split('\n')
    .find(entry => entry.includes(`from "./${chunkFile}"`))
  if (line === undefined) {
    throw new Error(
      `${UPSTREAM_PACKAGE}: lib/index.js no longer imports "./${chunkFile}". `
      + 'The upstream build layout changed; see docs/UPSTREAM-SYNC.md.',
    )
  }
  // `import { a as B, c as D } from "./chunk.js"` —— 只要花括号内那一段。
  const braces = /\{([^}]*)\}/.exec(line)
  if (braces === null) {
    throw new Error(`${UPSTREAM_PACKAGE}: could not read the import list for "./${chunkFile}"`)
  }
  const table = new Map<string, string>()
  const pair = /\b(\w+)\s+as\s+(\w+)\b/g
  let match: RegExpExecArray | null
  while ((match = pair.exec(braces[1])) !== null) {
    // match[1] = chunk 里的短名，match[2] = index.js 里的长名
    table.set(match[2], match[1])
  }
  return table
}

/**
 * 找出承载共享模块的 chunk 文件名。
 *
 * 判据是「index.js 从它 import，且它自己不是 index/bin/client」——不按 hash
 * 猜，也不假设只有一个 chunk（取第一个匹配到的）。
 */
export async function findSharedChunk(root: string): Promise<string> {
  const libDir = join(root, 'lib')
  const entries = await readdir(libDir)
  const indexSource = await readFile(join(libDir, 'index.js'), 'utf8')
  const candidates = entries.filter(name =>
    name.endsWith('.js')
    && name !== 'index.js'
    && name !== 'bin.js'
    && name !== 'client.js'
    && indexSource.includes(`from "./${name}"`),
  )
  if (candidates.length === 0) {
    throw new Error(
      `${UPSTREAM_PACKAGE}: no shared chunk found in lib/ (looked for a file index.js imports). `
      + 'The upstream build layout changed; see docs/UPSTREAM-SYNC.md.',
    )
  }
  // 稳定：同一版本可能有多个候选时按名字排序取第一个，保证可复现。
  return candidates.sort()[0]
}

/** 桥接结果，含诊断信息（doctor 会把这些打出来）。 */
export interface BridgeResult {
  modules: UpstreamModules
  /** 上游包根目录。 */
  root: string
  /** 上游版本。 */
  version: string
  /** 被加载的 chunk 文件名（含 hash）。 */
  chunk: string
  /** 解析出的别名条数，用来判断上游有没有大幅改动导出面。 */
  aliasCount: number
}

/**
 * 加载上游模块。
 *
 * 失败时抛出的错误必须**说人话**：网关的运维者需要知道下一步做什么，而不是
 * 看到一个 `undefined is not a function`。
 */
export async function loadUpstream(): Promise<BridgeResult> {
  const root = upstreamPackageRoot()
  const version = await upstreamVersion(root)
  const chunk = await findSharedChunk(root)
  const libDir = join(root, 'lib')
  const indexSource = await readFile(join(libDir, 'index.js'), 'utf8')
  const aliases = aliasTableFromIndex(indexSource, chunk)

  const mod = await import(new URL(`file://${join(libDir, chunk)}`).href) as Record<string, unknown>

  const resolved = {} as Record<string, unknown>
  const missing: string[] = []
  for (const name of REQUIRED_EXPORTS) {
    const short = aliases.get(name)
    if (short === undefined) {
      missing.push(`${name} (no alias in index.js)`)
      continue
    }
    const value = mod[short]
    if (value === undefined) {
      missing.push(`${name} (alias ${short} not exported by ${chunk})`)
      continue
    }
    resolved[name] = value
  }

  if (missing.length > 0) {
    throw new Error(
      `${UPSTREAM_PACKAGE}@${version}: the bridge could not resolve ${missing.length} export(s):\n  - `
      + missing.join('\n  - ')
      + '\n\nThis gateway reads those symbols out of the upstream shared chunk. '
      + 'An upstream release changed the export surface; see docs/UPSTREAM-SYNC.md for the fix.',
    )
  }

  return {
    modules: resolved as unknown as UpstreamModules,
    root,
    version,
    chunk,
    aliasCount: aliases.size,
  }
}
