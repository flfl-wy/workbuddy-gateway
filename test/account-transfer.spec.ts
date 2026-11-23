/**
 * 账号凭据导出 / 导入的测试。
 *
 * ## 这块的核心风险
 *
 * 1. **`expiresAt` 的单位**：传输格式是毫秒，vault 文档是秒。换算错了会让
 *    账号看起来「已过期」或「几千年后过期」。
 * 2. **`uin` 只存在于 `auth_raw`**：丢了它，导入后会按 uid 派生出另一个账号 id，
 *    同一账号变成两条。
 * 3. **加密 token**：桌面 App 的 token 是 `{$wbEncrypted:1,envelope}` 对象。
 *    直接读文件会拿到一个对象而不是字符串——必须走 credentialFor。
 *
 * @module workbuddy-agent-gateway/test/account-transfer
 */

import { describe, expect, it } from 'vitest'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  aliasOfRecord, credentialOfRecord, exportAccounts, importAccounts,
  parseTransferFile, previewTransferFile, toMillis,
} from '../src/admin/account-transfer.ts'
import type { UpstreamRuntime } from '../src/upstream/runtime.ts'

describe('toMillis：秒与毫秒的换算（实测两种来源混在同一目录）', () => {
  it('10 位秒级换成年月正确', () => {
    // 实测 vault 原值：1796969686（2026-12-11 前后）
    expect(toMillis(1796969686)).toBe(1796969686000)
  })

  it('13 位毫秒级原样保留', () => {
    // 实测桌面 App 原值：1796979897785
    expect(toMillis(1796979897785)).toBe(1796979897785)
  })

  it('0 / undefined / 负数 / 非数字都当未知', () => {
    expect(toMillis(0)).toBeUndefined()
    expect(toMillis(undefined)).toBeUndefined()
    expect(toMillis(-5)).toBeUndefined()
    expect(toMillis('abc')).toBeUndefined()
    expect(toMillis(Number.NaN)).toBeUndefined()
  })
})

describe('parseTransferFile：接受四种包装，错误说清形状', () => {
  it('顶层数组', () => {
    expect(parseTransferFile('[{"access_token":"a"}]')).toHaveLength(1)
  })

  it('接受 accounts / data / records 三种包装', () => {
    for (const key of ['accounts', 'data', 'records']) {
      const text = JSON.stringify({ [key]: [{ access_token: 'a' }] })
      expect(parseTransferFile(text), `${key} 包装应被接受`).toHaveLength(1)
    }
  })

  it('空文本报错', () => {
    expect(() => parseTransferFile('   ')).toThrow('空的')
  })

  it('非 JSON 报错', () => {
    expect(() => parseTransferFile('not json')).toThrow('不是合法的 JSON')
  })

  it('说明实际看到的是什么形状（不是只说"格式不对"）', () => {
    try {
      parseTransferFile('{"foo":1,"bar":2}')
      throw new Error('应当抛错')
    } catch (error) {
      const message = String(error)
      expect(message).toContain('顶层键')
      expect(message).toContain('foo')
    }
  })

  it('数组里混了非对象时报出位置', () => {
    expect(() => parseTransferFile('[{"access_token":"a"}, 42]')).toThrow('第 2 项')
  })
})

describe('previewTransferFile：预览不回显 token', () => {
  it('只给 hasToken 布尔量，不给 token 本身', () => {
    const preview = previewTransferFile(JSON.stringify([
      { access_token: 'SECRET_TOKEN_VALUE', uid: 'u1', nickname: '账号A', domain: 'd' },
      { uid: 'u2', nickname: '账号B' },
    ]))
    expect(preview.total).toBe(2)
    expect(preview.entries[0].hasToken).toBe(true)
    expect(preview.entries[1].hasToken).toBe(false)
    expect(preview.entries[1].skipReason).toContain('跳过')
    // 关键：预览对象里不能出现 token。
    expect(JSON.stringify(preview)).not.toContain('SECRET_TOKEN_VALUE')
  })
})

describe('credentialOfRecord：从 auth_raw 还原 uin', () => {
  it('没有 access_token 返回 undefined（跳过规则）', () => {
    expect(credentialOfRecord({ access_token: '' })).toBeUndefined()
    expect(credentialOfRecord({} as never)).toBeUndefined()
  })

  it('从 auth_raw.account.uin 挖出 uin', () => {
    const cred = credentialOfRecord({
      access_token: 't',
      uid: 'u1',
      auth_raw: { auth: { accessToken: 't' }, account: { uin: 'UIN123', uid: 'u1' } },
    })
    expect(cred?.uin, 'uin 决定账号 id，丢了会变成新账号').toBe('UIN123')
  })

  it('auth_raw 是扁平描述文件时也能挖出 uin', () => {
    const cred = credentialOfRecord({
      access_token: 't',
      auth_raw: { uin: 'UIN_FLAT', uid: 'u1' },
    })
    expect(cred?.uin).toBe('UIN_FLAT')
  })

  it('expiresAt 毫秒原样进,秒级也会被换算', () => {
    expect(credentialOfRecord({ access_token: 't', expiresAt: 1796979897785 })?.expiresAtMs).toBe(1796979897785)
    expect(credentialOfRecord({ access_token: 't', expiresAt: 1796969686 })?.expiresAtMs).toBe(1796969686000)
  })

  it('没有过期时间时给 0（"未知"，不是瞎编一个）', () => {
    expect(credentialOfRecord({ access_token: 't' })?.expiresAtMs).toBe(0)
  })
})

describe('exportAccounts：token 必须来自 credentialFor，不是读文件', () => {
  const makeRuntime = (options: {
    /** 文件里 accessToken 是什么。用它模拟桌面 App 的加密对象。 */
    fileAccessToken: unknown
    credentialToken: string
    filePath: string | undefined
  }) => {
    const runtime = {
      region: 'cn',
      accounts: async () => ([{
        id: 'acc-1',
        name: '账号A',
        domain: 'd',
        ...(options.filePath === undefined ? {} : { filePath: options.filePath }),
      }]),
      store: {
        credentialFor: async () => ({
          accessToken: options.credentialToken,
          refreshToken: 'rt',
          expiresAtMs: 1796969686000,
          domain: 'www.workbuddy.cn',
          uid: 'u1',
          nickname: '账号A',
        }),
      },
    } as unknown as UpstreamRuntime
    return runtime
  }

  it('文件里的 token 是加密对象时，仍能导出明文（关键场景）', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gw-tr-'))
    try {
      const filePath = join(dir, 'a.json')
      // 实测的桌面 App 形状：accessToken 是对象，不是字符串。
      await writeFile(filePath, JSON.stringify({
        auth: { accessToken: { $wbEncrypted: 1, envelope: 'BASE64...' }, expiresAt: 1796979897785 },
        account: { uin: 'UIN1', uid: 'u1', nickname: '账号A' },
      }))
      const runtime = makeRuntime({ fileAccessToken: {}, credentialToken: 'PLAIN_JWT_TOKEN', filePath })
      const result = await exportAccounts({ runtime })
      const records = JSON.parse(result.text) as Array<Record<string, unknown>>
      expect(records[0].access_token, '必须用 credentialFor 的解密结果').toBe('PLAIN_JWT_TOKEN')
      // auth_raw 仍然原样带上（里面有 uin）。
      expect(records[0].auth_raw).toBeDefined()
      expect((records[0].auth_raw as any).account.uin).toBe('UIN1')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('expiresAt 被换算成毫秒（传输格式的契约）', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gw-tr-'))
    try {
      const filePath = join(dir, 'b.json')
      await writeFile(filePath, JSON.stringify({ auth: { expiresAt: 1796969686 }, account: { uin: 'U2' } }))
      const runtime = makeRuntime({ fileAccessToken: {}, credentialToken: 't', filePath })
      const records = JSON.parse((await exportAccounts({ runtime })).text) as Array<Record<string, unknown>>
      expect(String(records[0].expiresAt).length).toBe(13)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('读不到文件时仍导出 token（auth_raw 是可选的高保真副本）', async () => {
    const runtime = makeRuntime({ fileAccessToken: {}, credentialToken: 'TOKEN_OK', filePath: '/nonexistent/x.json' })
    const records = JSON.parse((await exportAccounts({ runtime })).text) as Array<Record<string, unknown>>
    expect(records[0].access_token).toBe('TOKEN_OK')
    expect(records[0].auth_raw, '读不到文件就不带 auth_raw，但导出照样成功').toBeUndefined()
  })

  it('取不到凭据时明确报出账号名', async () => {
    const runtime = {
      region: 'cn',
      accounts: async () => ([{ id: 'x', name: '坏账号', domain: 'd' }]),
      store: { credentialFor: async () => { throw new Error('vault 损坏') } },
    } as unknown as UpstreamRuntime
    await expect(exportAccounts({ runtime })).rejects.toThrow('没有可导出的账号')
  })
})

describe('备注跟着导出文件走', () => {
  const makeRuntime = (filePath: string) => ({
    region: 'cn',
    accounts: async () => ([{ id: 'acc-1', name: '账号A', domain: 'd', filePath }]),
    store: {
      credentialFor: async () => ({
        accessToken: 'TOKEN', refreshToken: 'rt', expiresAtMs: 1796969686000,
        domain: 'd', uid: 'u1', nickname: '账号A',
      }),
    },
  }) as unknown as UpstreamRuntime

  it('传了 aliases 时导出文件带 alias 字段', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gw-al-'))
    try {
      const filePath = join(dir, 'a.json')
      await writeFile(filePath, JSON.stringify({ auth: { accessToken: 'x' }, account: { uin: 'U1' } }))
      const result = await exportAccounts({
        runtime: makeRuntime(filePath),
        aliases: { 'acc-1': '张三的号' },
      })
      const records = JSON.parse(result.text) as Array<Record<string, unknown>>
      expect(records[0].alias).toBe('张三的号')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('没传 aliases 时文件里没有 alias 字段（保持与插件互通的原格式）', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gw-al-'))
    try {
      const filePath = join(dir, 'a.json')
      await writeFile(filePath, JSON.stringify({ auth: { accessToken: 'x' }, account: { uin: 'U1' } }))
      const result = await exportAccounts({ runtime: makeRuntime(filePath) })
      const records = JSON.parse(result.text) as Array<Record<string, unknown>>
      expect(records[0]).not.toHaveProperty('alias')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('空串备注视同没有（导出文件里不写空 alias）', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gw-al-'))
    try {
      const filePath = join(dir, 'a.json')
      await writeFile(filePath, JSON.stringify({ auth: { accessToken: 'x' }, account: { uin: 'U1' } }))
      const result = await exportAccounts({ runtime: makeRuntime(filePath), aliases: { 'acc-1': '' } })
      const records = JSON.parse(result.text) as Array<Record<string, unknown>>
      expect(records[0]).not.toHaveProperty('alias')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('aliasOfRecord 只接受非空字符串', () => {
    expect(aliasOfRecord({ access_token: 't', alias: '张三' })).toBe('张三')
    expect(aliasOfRecord({ access_token: 't', alias: '   ' })).toBeUndefined()
    expect(aliasOfRecord({ access_token: 't', alias: 123 as never })).toBeUndefined()
    expect(aliasOfRecord({ access_token: 't' })).toBeUndefined()
  })

  it('备注不参与去重（去重仍按 uin/uid）', async () => {
    const runtime = {
      accounts: async () => [],
      store: {
        addOAuthAccount: async () => 'acc-1',
      },
    } as unknown as UpstreamRuntime
    const text = JSON.stringify([
      { access_token: 't1', uid: 'u1', alias: '第一' },
      { access_token: 't2', uid: 'u1', alias: '第二' },
    ])
    const result = await importAccounts({ runtime, text })
    // 两条同 uid 的记录 → 都落到同一个 id。
    expect(result.aliases['acc-1']).toBe('第二')
    expect(Object.keys(result.aliases)).toHaveLength(1)
  })
})
