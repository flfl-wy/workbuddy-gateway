#!/usr/bin/env node
/**
 * 上游同步检查。
 *
 * 这个脚本回答一个问题：**「上游发新版了，我需要改代码吗？」**
 *
 * 它做三件事，都不花钱、不碰网络（除非你加 --update）：
 *
 * 1. 报告当前装的上游版本与桥接状态；
 * 2. 检查 `REQUIRED_EXPORTS` 是否仍然全部可解析、类型是否仍然正确；
 * 3. `--update` 时先 `pnpm update dsh-connect-workbuddy` 再重跑 1-2。
 *
 * 退出码非 0 就说明需要人工介入，且错误信息直接指出是哪一条契约破了。
 *
 * 用法：
 *   node scripts/sync-upstream.mjs            # 只检查
 *   node scripts/sync-upstream.mjs --update   # 升级依赖后再检查
 */

import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

const args = process.argv.slice(2)
const shouldUpdate = args.includes('--update')

const require = createRequire(import.meta.url)

function upstreamRoot() {
  return dirname(require.resolve('dsh-connect-workbuddy/package.json'))
}

function upstreamVersion(root) {
  return JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version
}

function findSharedChunk(root) {
  const libDir = join(root, 'lib')
  const indexSource = readFileSync(join(libDir, 'index.js'), 'utf8')
  const candidates = require('node:fs')
    .readdirSync(libDir)
    .filter(name => name.endsWith('.js')
      && name !== 'index.js'
      && name !== 'bin.js'
      && name !== 'client.js'
      && indexSource.includes(`from "./${name}"`))
  if (candidates.length === 0) throw new Error('lib/ 里找不到被 index.js import 的共享 chunk')
  return { chunk: candidates.sort()[0], indexSource, libDir }
}

function aliasTable(indexSource, chunk) {
  const line = indexSource.split('\n').find(entry => entry.includes(`from "./${chunk}"`))
  if (line === undefined) throw new Error(`index.js 没有 import "./${chunk}"`)
  const braces = /\{([^}]*)\}/.exec(line)
  if (braces === null) throw new Error('读不到 import 列表')
  const table = new Map()
  const pair = /\b(\w+)\s+as\s+(\w+)\b/g
  let match
  while ((match = pair.exec(braces[1])) !== null) table.set(match[2], match[1])
  return table
}

// 与 src/upstream/bridge.ts 的 REQUIRED_EXPORTS 保持一致。
const REQUIRED = [
  'WorkBuddyCredentialStore',
  'WorkBuddyUpstreamClient',
  'WorkBuddyCatalog',
  'prepareChatBody',
  'classifyUpstreamError',
  'parseUpstreamModel',
  'workbuddyAccountId',
  'regionOf',
]

async function check() {
  const root = upstreamRoot()
  const version = upstreamVersion(root)
  const { chunk, indexSource, libDir } = findSharedChunk(root)
  const aliases = aliasTable(indexSource, chunk)

  console.log(`上游版本      : ${version}`)
  console.log(`共享 chunk    : ${chunk}`)
  console.log(`别名条数      : ${aliases.size}`)

  const mod = await import(`file://${join(libDir, chunk)}`)
  const problems = []
  for (const name of REQUIRED) {
    const short = aliases.get(name)
    if (short === undefined) { problems.push(`${name}: index.js 里没有它的别名`); continue }
    const value = mod[short]
    if (value === undefined) { problems.push(`${name}: chunk 没有导出别名 ${short}`); continue }
    if (typeof value !== 'function') { problems.push(`${name}: 期望可调用，实际是 ${typeof value}`); continue }
    console.log(`  ✓ ${name.padEnd(28)} → ${short}`)
  }

  // chunk 的宿主依赖：这是独立进程能否加载它的前提。
  const source = readFileSync(join(libDir, chunk), 'utf8')
  const bareImports = [...source.matchAll(/\bfrom\s+"([^"./][^"]*)"/g)]
    .map(match => match[1])
    .filter(specifier => !specifier.startsWith('node:') && !specifier.includes(' '))
  if (bareImports.length > 0) {
    problems.push(`共享 chunk import 了宿主包：${bareImports.join(', ')}（独立进程会加载失败）`)
  } else {
    console.log('  ✓ 共享 chunk 只依赖 node: 内置模块')
  }

  if (problems.length > 0) {
    console.error('\n✗ 上游契约破了，需要人工介入：')
    for (const problem of problems) console.error(`  - ${problem}`)
    console.error('\n修复方法见 docs/UPSTREAM-SYNC.md。')
    process.exitCode = 1
    return
  }
  console.log('\n✓ 上游契约完好，网关无需改动即可使用该版本。')
}

if (shouldUpdate) {
  console.log('正在升级 dsh-connect-workbuddy …\n')
  try {
    execFileSync('npm', ['install', 'dsh-connect-workbuddy@latest'], { stdio: 'inherit' })
  } catch {
    console.error('升级失败')
    process.exit(1)
  }
  console.log('')
}

await check()
