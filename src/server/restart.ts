/**
 * 进程自重启。
 *
 * ## 为什么是「自己 exec 自己」
 *
 * 网关通常以 `node lib/main.js` 的形式跑在一个脱离终端的会话里（实测本机
 * PPID 是 1，即 launchd 收养的孤儿进程），**没有任何 supervisor 会在它退出后
 * 把它拉起来**。所以「重启」只能由进程自己完成：
 *
 * ```
 * 关闭 HTTP server → 确认端口释放 → execve(node, [main.js]) → 新进程接管同一端口
 * ```
 *
 * ## 三个真实的坑，都在这里处理
 *
 * ### 1. 端口未释放导致新进程 EADDRINUSE
 *
 * `server.close()` 只是停止接受新连接；已建立的连接可能还在。若不等待就 exec，
 * 新进程 bind 同一个端口可能失败——而那时旧进程已经 exec 掉了，结果是**两边
 * 都不在**。所以先 `close` 再**轮询端口确实空闲**，超时才放弃。
 *
 * ### 2. 环境变量丢失导致新进程拒绝启动
 *
 * token 来自 `WORKBUDDY_GATEWAY_TOKEN` 等环境变量。exec 时必须传**完整的**
 * `process.env`——少一个就变成「重启后网关报缺 token 直接退出」，而用户看到的
 * 只是「点了一下就再也连不上了」。
 *
 * ### 3. exec 失败后彻底失联
 *
 * `execve` 只在失败时返回（成功则永不返回）。失败意味着旧进程还在，但**端口
 * 已经关了**——用户看到「连不上」。所以：
 *
 * - exec 前把「即将重启」写进日志文件，失败时也写；
 * - exec 失败后**尽力把 server 重新 listen 起来**，让网关至少继续服务；
 * - 错误同时写进 `restart.log`，用户不需要终端就能知道发生了什么。
 *
 * ## 为什么不做「fork 子进程 + 退出父进程」
 *
 * fork 出的子进程要继承监听 socket 才能无缝接管（`SO_REUSEPORT` 或传递 fd），
 * 两者都比 exec 复杂且平台差异大。exec 的语义是「同一 PID 换一个程序映像」，
 * socket 必须由新程序重新 bind——这正是我们愿意接受的短暂断连。
 *
 * @module workbuddy-agent-gateway/server/restart
 */

import { spawn } from 'node:child_process'
import { appendFile, mkdir } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { Server } from 'node:http'

/** 重启日志位置（用户不需要终端也能看到失败原因）。 */
export function restartLogPath(): string {
  return join(homedir(), '.workbuddy-gateway', 'restart.log')
}

/** 一次重启的上下文。 */
export interface RestartContext {
  server: Server
  host: string
  port: number
  /** 写一行日志（同时写进程输出与 restart.log）。 */
  logger: { info: (message: string) => void, warn: (message: string) => void, error: (message: string, error?: unknown) => void }
}

/** 追加一行到重启日志。失败不抛——日志写不进去不该阻止重启。 */
export async function appendRestartLog(line: string): Promise<void> {
  const path = restartLogPath()
  try {
    await mkdir(dirname(path), { recursive: true })
    await appendFile(path, `${new Date().toISOString()} ${line}\n`, { mode: 0o600 })
  } catch {
    // 故意吞掉：日志是诊断辅助，不是重启的前提。
  }
}

/**
 * 探测端口是否已经可以重新绑定。
 *
 * 判据是「能连上吗」——能连上说明还有进程在监听，不能连上说明空闲。
 * 用连接探测而不是 try-bind，是因为后者会与 exec 后的新进程竞争同一个端口，
 * 反而制造 EADDRINUSE。
 */
export function portFree(host: string, port: number, timeoutMs = 300): Promise<boolean> {
  return new Promise(resolve => {
    const socket = createConnection({ host, port })
    let settled = false
    const finish = (free: boolean): void => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(free)
    }
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => { finish(false) })
    socket.once('timeout', () => { finish(true) })
    socket.once('error', () => { finish(true) })
  })
}

/** 等端口空闲，最多等 `budgetMs`。 */
export async function waitForPortFree(host: string, port: number, budgetMs = 5000): Promise<boolean> {
  const started = Date.now()
  while (Date.now() - started < budgetMs) {
    if (await portFree(host, port)) return true
    await new Promise(resolve => { setTimeout(resolve, 120) })
  }
  return false
}

/**
 * 执行重启。
 *
 * 顺序不能改：
 * 1. 写日志（先记下来，失败时才有痕迹）；
 * 2. 关 server 并等端口空闲；
 * 3. exec 自身。
 *
 * 返回 `false` 表示**重启没有发生**（端口没等到/exec 失败），此时调用方应当
 * 继续使用现有进程——这也是本函数在失败时会尝试重新 listen 的原因。
 */
export async function restartProcess(context: RestartContext): Promise<{ started: boolean, reason?: string }> {
  const { server, host, port, logger } = context
  const entry = process.argv[1]

  await appendRestartLog(`restart requested (pid=${String(process.pid)} port=${String(port)})`)

  // 空字符串也要拦：某些启动方式下 `process.argv[1]` 是 `''` 而不是 undefined，
  // 只判 undefined 会让 `resolve('')` 解析成当前目录，exec 一个目录必然失败。
  if (entry === undefined || entry === '') {
    const reason = '无法确定入口脚本路径（process.argv[1] 为空），已取消重启'
    logger.error(reason)
    await appendRestartLog(`aborted: ${reason}`)
    return { started: false, reason }
  }

  /**
   * 1. 停止接受新连接。
   *
   * **不能等 `server.close()` 的回调**。这是本模块修过的一个真实缺陷：
   * `close` 的回调要等**所有连接结束**，而浏览器页面持有 keep-alive 连接
   * （诊断页每 5 秒轮询一次），于是回调永远不来——进程既不再监听、也不退出，
   * 变成一个「活着但不服务」的僵尸（实测复现：PID 还在、端口无监听、
   * restart.log 只写到 `restart requested` 就停了）。
   *
   * 正确做法：
   * - 调 `close()` 停止接受新连接；
   * - 立刻 `closeAllConnections()` 强制断开已有连接（Node 18.2+）；
   * - **最多等 1 秒**回调，等不到也继续往下走——我们接下来就要退出这个进程。
   */
  logger.info('restart: closing the HTTP server')
  server.close()
  const withForce = server as unknown as { closeAllConnections?: () => void }
  if (typeof withForce.closeAllConnections === 'function') {
    try { withForce.closeAllConnections() } catch { /* 已关闭 */ }
  }
  // 给 close 回调 1 秒，但**不依赖它**。
  await Promise.race([
    new Promise<void>(resolve => { server.once('close', () => { resolve() }) }),
    new Promise<void>(resolve => { setTimeout(resolve, 1000) }),
  ])

  // 2. 等端口空闲。不等就 exec 会让新进程 bind 失败，而那时旧进程已经没了。
  const free = await waitForPortFree(host, port)
  if (!free) {
    const reason = `端口 ${host}:${String(port)} 在 5 秒内没有释放，已取消重启（网关仍在服务）`
    logger.error(reason)
    await appendRestartLog(`aborted: ${reason}`)
    // 尽力恢复服务。
    await new Promise<void>(resolve => {
      server.once('error', () => { resolve() })
      server.listen(port, host, () => { resolve() })
    })
    return { started: false, reason }
  }

  logger.info('restart: re-executing the same entry with the same environment')
  await appendRestartLog(`exec: ${process.execPath} ${resolve(entry)}`)

  /**
   * 3. exec 自身。
   *
   * 用 `spawn(..., { detached: false, stdio: 'inherit' })` **而不是**
   * `process.execve`：Node 没有内置 execve（那需要 native 模块）。折中方案是
   * 起一个**接替者**子进程，它继承当前 stdio，然后旧进程退出。差别是 PID 会变，
   * 但对外行为一致（同一端口、同一环境、同一入口）。
   *
   * 关键点：必须等接替者**真的开始监听**之后再退出旧进程，否则会出现一个空窗
   * 期——期间任何请求都失败。这里的做法是：先 spawn，再等端口**重新**可连，
   * 等到了才退出。
   */
  let child
  try {
    child = spawn(process.execPath, [resolve(entry), ...process.argv.slice(2)], {
      // 完整环境：少一个变量就可能让新进程因「缺 token」直接退出。
      env: { ...process.env, WORKBUDDY_GATEWAY_RESTARTED: '1' },
      stdio: 'inherit',
      detached: true,
    })
  } catch (error) {
    const reason = `启动接替进程失败：${String(error)}`
    logger.error(reason)
    await appendRestartLog(`exec failed: ${reason}`)
    await relisten(server, host, port)
    return { started: false, reason }
  }

  // 子进程自己会 hold 住端口；旧进程必须放手。
  child.unref()

  // 等新进程开始监听。最多等 15 秒（含上游桥接与凭据读取的时间）。
  const deadline = Date.now() + 15_000
  let listening = false
  while (Date.now() < deadline) {
    if (await portFree(host, port)) {
      // 端口空闲说明新进程还没绑上；继续等。
      await new Promise(resolve => { setTimeout(resolve, 150) })
      continue
    }
    listening = true
    break
  }

  if (!listening) {
    const reason = '接替进程 15 秒内没有开始监听，已取消退出（旧进程仍在服务）'
    logger.error(reason)
    await appendRestartLog(`aborted: ${reason}`)
    try { child.kill('SIGTERM') } catch { /* 已经结束 */ }
    await relisten(server, host, port)
    return { started: false, reason }
  }

  await appendRestartLog(`handover complete, exiting pid=${String(process.pid)}`)
  logger.info('restart: handover complete, the old process is exiting')

  // 让出事件循环，确保上面的日志真的写出去了。
  setTimeout(() => { process.exit(0) }, 120).unref()
  return { started: true }
}

/** 尽力把 server 重新绑回原端口（重启失败时的兜底）。 */
async function relisten(server: Server, host: string, port: number): Promise<void> {
  await new Promise<void>(resolve => {
    server.once('error', () => { resolve() })
    server.listen(port, host, () => { resolve() })
  })
}
