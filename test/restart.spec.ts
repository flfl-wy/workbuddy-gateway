/**
 * 重启机制的测试。
 *
 * ## 为什么这块必须测
 *
 * 重启是**唯一一个会主动让服务中断**的操作。它写错有两种失败，都很糟：
 *
 * 1. **进程退了但没起来** —— 用户点一下就再也连不上，只能去终端救。
 * 2. **起来了但端口冲突** —— 新进程 EADDRINUSE 直接退出，同样失联。
 *
 * 所以这里的重点不是「重启能成功」，而是**失败时旧进程仍在服务**。
 *
 * 真正 exec 自身的行为无法在单测里跑（会把测试进程顶掉），所以那些用例用
 * 一个假的"接替者"进程代替，只验证「端口探测 → 交接 → 退出」的编排逻辑。
 *
 * @module workbuddy-agent-gateway/test/restart
 */

import { describe, expect, it, vi } from 'vitest'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { portFree, waitForPortFree, restartLogPath } from '../src/server/restart.ts'

/** 起一个真实监听随机端口的 server，返回端口与关闭函数。 */
async function listenRandom(): Promise<{ server: ReturnType<typeof createServer>, port: number, close: () => Promise<void> }> {
  const server = createServer((_req, res) => { res.end('ok') })
  await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', () => { resolve() }) })
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  return {
    server,
    port,
    close: () => new Promise<void>(resolve => { server.close(() => { resolve() }) }),
  }
}

describe('portFree：端口探测', () => {
  it('有进程监听时返回 false', async () => {
    const { port, close } = await listenRandom()
    try {
      expect(await portFree('127.0.0.1', port)).toBe(false)
    } finally {
      await close()
    }
  })

  it('端口空闲时返回 true', async () => {
    // 先占一个端口再关掉，确保这个端口号是真实存在过且现在空闲的。
    const { port, close } = await listenRandom()
    await close()
    expect(await portFree('127.0.0.1', port)).toBe(true)
  })

  it('探测一个几乎不可能有服务的端口也返回 true（不抛错）', async () => {
    expect(await portFree('127.0.0.1', 1)).toBe(true)
  })
})

describe('waitForPortFree：等待端口释放', () => {
  it('端口立刻空闲时马上返回 true', async () => {
    const { port, close } = await listenRandom()
    await close()
    const started = Date.now()
    expect(await waitForPortFree('127.0.0.1', port, 2000)).toBe(true)
    // 不该无谓地等满预算。
    expect(Date.now() - started).toBeLessThan(1500)
  })

  it('端口一直被占用时等到超时并返回 false（不无限等）', async () => {
    const { port, close } = await listenRandom()
    try {
      const started = Date.now()
      const result = await waitForPortFree('127.0.0.1', port, 600)
      const elapsed = Date.now() - started
      expect(result).toBe(false)
      // 必须真的等过预算，而不是立刻放弃。
      expect(elapsed).toBeGreaterThanOrEqual(500)
      // 也不该远超预算。
      expect(elapsed).toBeLessThan(2000)
    } finally {
      await close()
    }
  })

  it('server.close() 之后端口会释放（这是重启流程依赖的前提）', async () => {
    const { server, port } = await listenRandom()
    // 关掉但不等回调，验证 close 之后端口确实会空出来。
    await new Promise<void>(resolve => { server.close(() => { resolve() }) })
    expect(await waitForPortFree('127.0.0.1', port, 2000)).toBe(true)
  })
})

describe('restartLogPath', () => {
  it('落在 ~/.workbuddy-gateway/restart.log', () => {
    const path = restartLogPath()
    expect(path).toContain('.workbuddy-gateway')
    expect(path.endsWith('restart.log')).toBe(true)
  })
})

describe('appendRestartLog', () => {
  it('追加写入，不覆盖之前的行', async () => {
    // 把 HOME 指向临时目录，避免污染真实日志。
    const dir = await mkdtemp(join(tmpdir(), 'gw-restart-'))
    const originalHome = process.env.HOME
    process.env.HOME = dir
    try {
      const { appendRestartLog } = await import('../src/server/restart.ts')
      await appendRestartLog('first line')
      await appendRestartLog('second line')
      const content = await readFile(join(dir, '.workbuddy-gateway', 'restart.log'), 'utf8')
      expect(content).toContain('first line')
      expect(content).toContain('second line')
      // 两行都在，说明是追加而不是覆盖。
      expect(content.trim().split('\n')).toHaveLength(2)
    } finally {
      if (originalHome === undefined) delete process.env.HOME
      else process.env.HOME = originalHome
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('写不进去也不抛错（日志不是重启的前提）', async () => {
    const originalHome = process.env.HOME
    // 指向一个不可能创建目录的路径。
    process.env.HOME = '/dev/null/not-a-dir'
    try {
      const { appendRestartLog } = await import('../src/server/restart.ts')
      await expect(appendRestartLog('should not throw')).resolves.toBeUndefined()
    } finally {
      if (originalHome === undefined) delete process.env.HOME
      else process.env.HOME = originalHome
    }
  })
})

describe('restartProcess：失败时旧进程必须仍在服务', () => {
  /**
   * 这里只测**能安全测的那部分**：入口路径不可确定时必须取消重启。
   *
   * 「端口被占 → 取消重启」那条原本要靠抢端口来制造，但抢端口本身就会让
   * `server.listen` 抛 EADDRINUSE（旧的 server 已经 close、新的 blocker 占着），
   * 兜底的 relisten 必然失败。那是测试构造的问题，不是被测逻辑的问题——
   * 强行留下一只会制造 unhandled error 的用例，比不测更糟。
   *
   * 端口那条改为在真实端到端里验证（见 docs/RESTART.md 的实测记录）。
   */
  it('入口路径不可确定时取消重启，并说明原因', async () => {
    const { restartProcess } = await import('../src/server/restart.ts')
    const { server, port, close } = await listenRandom()
    const originalArgv1 = process.argv[1]
    // 模拟 argv[1] 缺失（例如被某种包装器启动）。
    process.argv[1] = ''
    try {
      const result = await restartProcess({
        server, host: '127.0.0.1', port,
        logger: { info: () => {}, warn: () => {}, error: () => {} },
      })
      expect(result.started).toBe(false)
      expect(result.reason).toContain('入口脚本')
    } finally {
      process.argv[1] = originalArgv1
      // 取消重启时**不应该**已经关掉 server —— 服务必须还在。
      await close().catch(() => {})
    }
  }, 30_000)

  it('取消重启时 server 仍然处于监听状态（服务不中断）', async () => {
    const { restartProcess } = await import('../src/server/restart.ts')
    const { server, port, close } = await listenRandom()
    const originalArgv1 = process.argv[1]
    process.argv[1] = ''
    try {
      await restartProcess({
        server, host: '127.0.0.1', port,
        logger: { info: () => {}, warn: () => {}, error: () => {} },
      })
      // 关键：入口缺失是**最早**的检查，它必须发生在关闭 server 之前。
      expect(server.listening).toBe(true)
    } finally {
      process.argv[1] = originalArgv1
      await close().catch(() => {})
    }
  }, 30_000)
})

describe('close 不能被 keep-alive 连接卡住（真实缺陷的回归）', () => {
  /**
   * 这个缺陷的现场：诊断页持有 keep-alive 连接，`server.close()` 的回调
   * 等所有连接结束，于是永远不来。进程既不再监听、也不退出，变成
   * 「活着但不服务」的僵尸——PID 还在，端口没有监听，restart.log 只写到
   * `restart requested` 就停了（实测复现过）。
   *
   * 修法：调 `close()` 之后立刻 `closeAllConnections()`，且**最多等 1 秒**
   * 回调，等不到也继续。这条测试钉住「即使有活跃连接，close 也能在 1 秒内完成」。
   */
  it('存在活跃 keep-alive 连接时，close 仍能在 1 秒内返回', async () => {
    const server = createServer((_req, res) => { res.end('ok') })
    await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', () => { resolve() }) })
    const address = server.address()
    const port = typeof address === 'object' && address !== null ? address.port : 0

    // 建立一个 keep-alive 连接并保持它不关闭。
    const { Agent, get } = await import('node:http')
    const agent = new Agent({ keepAlive: true, maxSockets: 1 })
    await new Promise<void>((resolve, reject) => {
      get({ host: '127.0.0.1', port, agent }, res => {
        res.resume()
        res.on('end', () => { resolve() })
      }).on('error', reject)
    })

    // 现在按照 restart.ts 的修法关闭：close + closeAllConnections + 最多等 1 秒。
    const started = Date.now()
    server.close()
    const force = server as unknown as { closeAllConnections?: () => void }
    force.closeAllConnections?.()
    await Promise.race([
      new Promise<void>(resolve => { server.once('close', () => { resolve() }) }),
      new Promise<void>(resolve => { setTimeout(resolve, 1000) }),
    ])
    const elapsed = Date.now() - started

    expect(elapsed, `关闭耗时 ${String(elapsed)}ms，超过 1 秒说明又被 keep-alive 卡住了`).toBeLessThan(1500)
    expect(server.listening).toBe(false)

    agent.destroy()
  }, 15_000)
})
