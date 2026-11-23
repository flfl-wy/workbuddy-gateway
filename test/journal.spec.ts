/**
 * 日志的测试。
 *
 * 核心风险：**日志里不能出现凭据**。一条日志可能包含上游返回的错误文本，
 * 而错误文本里有时会带 token。所以 `redact()` 必须真的有效。
 *
 * @module workbuddy-agent-gateway/test/journal
 */

import { describe, expect, it } from 'vitest'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { JOURNAL_MEMORY_LIMIT, Journal, redact } from '../src/server/journal.ts'

describe('redact：日志里不能出现凭据', () => {
  it('JWT 被打码', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyLTEifQ.abcdefghijklmnop'
    expect(redact(`token is ${jwt}`)).toBe('token is <token>')
  })

  it('其它 40+ 字符的长串被打码', () => {
    const secret = 'a'.repeat(64)
    expect(redact(`value=${secret}`)).toBe('value=<redacted>')
  })

  it('正常短文本不被误伤', () => {
    expect(redact('账号 134****1546 签到成功')).toBe('账号 134****1546 签到成功')
  })

  it('40 字符以下不误伤', () => {
    const short = 'a'.repeat(39)
    expect(redact(short)).toBe(short)
  })
})

describe('Journal：内存 + 磁盘', () => {
  it('写入后能从内存读回', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gw-journal-'))
    try {
      const journal = new Journal(join(dir, 'j.ndjson'))
      journal.info('account', '新增账号「A」')
      journal.warn('upstream', '换号', '限流')
      const recent = journal.recent()
      expect(recent).toHaveLength(2)
      expect(recent[0].kind).toBe('account')
      expect(recent[1].level).toBe('warn')
      await journal.flush()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('按类型筛选', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gw-journal-'))
    try {
      const journal = new Journal(join(dir, 'j.ndjson'))
      journal.info('account', 'a')
      journal.info('checkin', 'c')
      journal.info('upstream', 'u')
      expect(journal.recent(100, ['checkin']).map(e => e.message)).toEqual(['c'])
      await journal.flush()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('落盘后能从磁盘读回（跨进程重启仍可见）', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gw-journal-'))
    try {
      const path = join(dir, 'j.ndjson')
      const journal = new Journal(path)
      journal.info('lifecycle', '网关启动')
      await journal.flush()
      const fresh = new Journal(path)
      const fromDisk = await fresh.readFromDisk()
      expect(fromDisk.some(e => e.message === '网关启动')).toBe(true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('写进文件的内容里不含凭据（redact 生效到落盘）', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gw-journal-'))
    try {
      const path = join(dir, 'j.ndjson')
      const journal = new Journal(path)
      const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyLTEifQ.abcdefghijklmnop'
      journal.error('upstream', '上游错误', `token=${jwt}`)
      await journal.flush()
      const text = await readFile(path, 'utf8')
      expect(text).not.toContain('eyJhbGciOiJIUzI1NiJ9')
      expect(text).toContain('<token>')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('内存有上限（不会无限增长）', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gw-journal-'))
    try {
      const journal = new Journal(join(dir, 'j.ndjson'))
      for (let i = 0; i < JOURNAL_MEMORY_LIMIT + 50; i++) journal.info('system', `第 ${String(i)} 条`)
      expect(journal.recent(10_000).length).toBe(JOURNAL_MEMORY_LIMIT)
      // 保留的是最新的那些。
      expect(journal.recent(1)[0].message).toContain(String(JOURNAL_MEMORY_LIMIT + 49))
      await journal.flush()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('写盘失败不影响写入方（只累计 failures）', async () => {
    // 指向一个不可能创建的路径（父级是文件而非目录）。
    const dir = await mkdtemp(join(tmpdir(), 'gw-journal-'))
    try {
      const blocker = join(dir, 'blocker')
      const { writeFile } = await import('node:fs/promises')
      await writeFile(blocker, 'x')
      const journal = new Journal(join(blocker, 'sub', 'j.ndjson'))
      // 不该抛错。
      expect(() => { journal.info('system', '写入会失败') }).not.toThrow()
      await journal.flush()
      expect(journal.failures()).toBeGreaterThan(0)
      // 内存里仍有这条（页面能看到）。
      expect(journal.recent().some(e => e.message === '写入会失败')).toBe(true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('readFromDisk 也支持类型过滤（下拉框生效的前提）', () => {
  /**
   * 这是「类型下拉框没有实际效果」的根因之一：
   * 内存只留最近 500 条，跑久了的网关内存里可能只剩启动那条 lifecycle；
   * 磁盘上却有几十上百条。默认改走磁盘之后，如果磁盘路径不认 kinds，
   * 下拉框仍然是「点了没反应」。
   */
  it('只返回指定类型的条目', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gw-jf-'))
    try {
      const path = join(dir, 'j.ndjson')
      const journal = new Journal(path)
      journal.info('lifecycle', '启动')
      journal.info('account', '加账号')
      journal.info('config', '保存配置')
      journal.info('account', '删账号')
      await journal.flush()

      const all = await journal.readFromDisk(100)
      expect(all).toHaveLength(4)

      const accounts = await journal.readFromDisk(100, ['account'])
      expect(accounts.map(e => e.message)).toEqual(['加账号', '删账号'])

      const none = await journal.readFromDisk(100, ['checkin'])
      expect(none).toEqual([])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('多个类型取并集', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gw-jf-'))
    try {
      const path = join(dir, 'j.ndjson')
      const journal = new Journal(path)
      journal.info('account', 'a')
      journal.info('config', 'c')
      journal.info('lifecycle', 'l')
      await journal.flush()
      const both = await journal.readFromDisk(100, ['account', 'config'])
      expect(both.map(e => e.kind).sort()).toEqual(['account', 'config'])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
