/**
 * 读上游持久化的账号池测量。
 *
 * ## 为什么要读文件而不是"让上游告诉我"
 *
 * 上游把测量写进 `$DSH_HOME/.workbuddy-pool.<region>.json`（实测存在，
 * 2026-11-20 本机 `cn` 文件 4905 字节 / 19 条记录）。这是**同一个用户、同一台
 * 机器**上的事实，网关读它就是复用上游已经付过费得来的结论——而不是自己
 * 再花一遍真实请求去重新测试。
 *
 * ## 三个必须处理好的地方
 *
 * 1. **文件可能不存在**（没开过账号池）：这是正常状态，不是错误，按"无测量"处理
 *    ——上游的语义正是"从没测试过的账号按默认可用参与"。
 * 2. **格式版本**：上游写入 `{"version":1,"probes":{...}}`，且**读端会拒绝
 *    未知版本**。网关照做：版本不认识就当没有测量，而不是硬读字段。
 * 3. **写竞争**：上游随时可能覆盖这个文件。读的时候容忍"文件正在被替换"
 *    （读失败就当无测量），绝不因此让一条请求失败——测量只是优化，不是前提。
 *
 * @module workbuddy-agent-gateway/upstream/pool-store
 */

import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Probe } from './pool.ts'

/** 上游读取端接受的格式版本。 */
export const POOL_STORE_VERSION = 1

/** 上游的文件名前缀（`POOL_STORE_PREFIX`）。 */
export const POOL_STORE_PREFIX = '.workbuddy-pool'

/** `$DSH_HOME`：与上游一致地用 `resolveDshHome` 的规则（环境变量优先）。 */
export function dshHome(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.DSH_HOME
  if (configured !== undefined && configured.trim() !== '') return configured.trim()
  return join(homedir(), '.dsh')
}

/** 某个区域的池状态文件路径。 */
export function poolStorePath(region: 'cn' | 'global', env: NodeJS.ProcessEnv = process.env): string {
  return join(dshHome(env), `${POOL_STORE_PREFIX}.${region}.json`)
}

/** 读取结果：`probes` 为空表示"没有可用测量"，不是错误。 */
export interface PoolStoreSnapshot {
  probes: Record<string, Probe>
  /** 读不到文件时的原因，仅用于诊断输出。 */
  reason?: string
}

/**
 * 读一个区域的池测量。
 *
 * **永不抛错**：任何一种失败都退化成"没有测量"。理由是这条数据只用来优化
 * 选号，让它有能力让一条 chat 请求失败是本末倒置。
 */
export async function readPoolProbes(
  region: 'cn' | 'global',
  env: NodeJS.ProcessEnv = process.env,
): Promise<PoolStoreSnapshot> {
  const path = poolStorePath(region, env)
  let raw: string
  try {
    raw = await readFile(path, 'utf8')
  } catch (error) {
    return { probes: {}, reason: isNotFound(error) ? 'no pool file' : `read failed: ${String(error)}` }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    // 上游正在原子替换这个文件时可能读到半个 JSON；这是瞬时的，不是损坏。
    return { probes: {}, reason: 'unparsable (being replaced?)' }
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { probes: {}, reason: 'unexpected shape' }
  }
  const document = parsed as Record<string, unknown>
  if (document.version !== POOL_STORE_VERSION) {
    // 与上游读端一样：不认识的版本一律当作没有数据，而不是猜字段。
    return { probes: {}, reason: `unsupported version ${String(document.version)}` }
  }
  const probes = document.probes
  if (typeof probes !== 'object' || probes === null || Array.isArray(probes)) {
    return { probes: {}, reason: 'missing probes map' }
  }

  const out: Record<string, Probe> = {}
  for (const [accountId, value] of Object.entries(probes as Record<string, unknown>)) {
    if (typeof value !== 'object' || value === null) continue
    const entry = value as Record<string, unknown>
    if (typeof entry.outcome !== 'string' || typeof entry.atMs !== 'number') continue
    out[accountId] = {
      outcome: entry.outcome,
      atMs: entry.atMs,
      ...(typeof entry.retryAtMs === 'number' ? { retryAtMs: entry.retryAtMs } : {}),
      ...(typeof entry.source === 'string' ? { source: entry.source } : {}),
      ...(typeof entry.message === 'string' ? { message: entry.message } : {}),
      ...(typeof entry.accountName === 'string' ? { accountName: entry.accountName } : {}),
      ...(typeof entry.modelId === 'string' ? { modelId: entry.modelId } : {}),
    }
  }
  return { probes: out }
}

function isNotFound(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT'
}
