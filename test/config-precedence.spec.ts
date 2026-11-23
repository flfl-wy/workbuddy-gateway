/**
 * 配置优先级：`checkin.enabled` 的特殊规则。
 *
 * ## 这条规则的来源是一个用户实测报告
 *
 * 「关闭自动签到之后，重启网关刷新界面，自动签到又会打开。」
 *
 * 根因：一般约定是「环境变量 > 配置文件」，而用户的环境里还留着
 * `WORKBUDDY_GATEWAY_AUTO_CHECKIN=1`（试过功能后写进了 shell profile，
 * 或者某次启动脚本里带着）。页面写的是**配置文件**，重启时环境变量把它改回
 * `true`，于是开关自己弹回来。
 *
 * 这不是优先级问题，是**同一个开关有两个真源**。页面上能操作的开关必须以
 * 页面写入的那份为准，否则它就不是一个可用开关。
 *
 * @module workbuddy-agent-gateway/test/config-precedence
 */

import { describe, expect, it } from 'vitest'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadConfig } from '../src/config/load.ts'

const TOKEN = 'x'.repeat(40)

async function withFile(content: Record<string, unknown>, run: (path: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'gw-prec-'))
  try {
    const path = join(dir, 'config.json')
    await writeFile(path, JSON.stringify(content))
    await run(path)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

describe('checkin.enabled：配置文件里显式写了就赢', () => {
  it('文件写 false + 环境变量 1 → **保持 false**（用户报告的缺陷）', async () => {
    await withFile({ auth: { token: TOKEN }, checkin: { enabled: false } }, async (path) => {
      const { config } = await loadConfig({
        path,
        env: { WORKBUDDY_GATEWAY_TOKEN: TOKEN, WORKBUDDY_GATEWAY_AUTO_CHECKIN: '1' },
      })
      expect(
        config.checkin.enabled,
        '用户从页面上关掉之后重启，开关不能自己弹回来',
      ).toBe(false)
    })
  })

  it('文件写 true + 环境变量 0 → 保持 true（对称：文件同样是权威）', async () => {
    await withFile({ auth: { token: TOKEN }, checkin: { enabled: true } }, async (path) => {
      const { config } = await loadConfig({
        path,
        env: { WORKBUDDY_GATEWAY_TOKEN: TOKEN, WORKBUDDY_GATEWAY_AUTO_CHECKIN: '0' },
      })
      expect(config.checkin.enabled).toBe(true)
    })
  })

  it('文件里**没有**这一项 + 环境变量 1 → 用环境变量（首次部署/纯环境部署）', async () => {
    await withFile({ auth: { token: TOKEN } }, async (path) => {
      const { config } = await loadConfig({
        path,
        env: { WORKBUDDY_GATEWAY_TOKEN: TOKEN, WORKBUDDY_GATEWAY_AUTO_CHECKIN: '1' },
      })
      expect(config.checkin.enabled, '文件没提这一项时，环境变量应该生效').toBe(true)
    })
  })

  it('都没有 → 默认关闭', async () => {
    await withFile({ auth: { token: TOKEN } }, async (path) => {
      const { config } = await loadConfig({ path, env: { WORKBUDDY_GATEWAY_TOKEN: TOKEN } })
      expect(config.checkin.enabled).toBe(false)
    })
  })

  it('文件显式写 false 与「没写」被区分开（缺省值不构成决定）', async () => {
    // 两条路径都应该得到 false，但**理由不同**：前者是用户决定，后者是缺省。
    // 正是这个区分让「环境变量能否覆盖」有据可依。
    await withFile({ auth: { token: TOKEN }, checkin: { enabled: false } }, async (explicit) => {
      const a = await loadConfig({ path: explicit, env: { WORKBUDDY_GATEWAY_TOKEN: TOKEN, WORKBUDDY_GATEWAY_AUTO_CHECKIN: '1' } })
      expect(a.config.checkin.enabled).toBe(false) // 显式 → 环境变量不能改
    })
    await withFile({ auth: { token: TOKEN } }, async (absent) => {
      const b = await loadConfig({ path: absent, env: { WORKBUDDY_GATEWAY_TOKEN: TOKEN, WORKBUDDY_GATEWAY_AUTO_CHECKIN: '1' } })
      expect(b.config.checkin.enabled).toBe(true) // 缺省 → 环境变量可以定
    })
  })

  it('hour 仍受环境变量控制（它没有页面开关）', async () => {
    await withFile({ auth: { token: TOKEN }, checkin: { enabled: false, hour: 8 } }, async (path) => {
      const { config } = await loadConfig({
        path,
        env: {
          WORKBUDDY_GATEWAY_TOKEN: TOKEN,
          WORKBUDDY_GATEWAY_AUTO_CHECKIN: '1',
          WORKBUDDY_GATEWAY_CHECKIN_HOUR: '10',
        },
      })
      expect(config.checkin.enabled).toBe(false) // 文件赢
      expect(config.checkin.hour, 'hour 没有页面开关，环境变量仍可覆盖').toBe(10)
    })
  })
})
