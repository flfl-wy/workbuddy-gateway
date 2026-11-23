/**
 * 图片能力判定与池状态文件读取的测试。
 *
 * 图片这块的核心风险是「信错了上游字段」：上游目录的 `supportsImages` 对
 * 几乎整份名册都报 true（含纯文本模型），把它当能力答案就会让用户粘一张图
 * 拿到一个说不清原因的 400。所以这里的用例大部分是**否定式**的。
 *
 * @module workbuddy-agent-gateway/test/modality
 */

import { describe, expect, it } from 'vitest'
import { mkdtemp, writeFile, rm, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { hasImageContent, imageCapabilityOf, rejectUnsupportedImages } from '../src/upstream/modality.ts'
import { readPoolProbes, poolStorePath, dshHome, POOL_STORE_VERSION } from '../src/upstream/pool-store.ts'
import type { UpstreamModules } from '../src/upstream/bridge.ts'

/** 造一个只带 nativeModalityOf 的假 modules（表内容取自上游实测）。 */
function fakeModules(table: Record<string, string>): UpstreamModules {
  return {
    nativeModalityOf: (id: string) => table[id] ?? 'unknown',
  } as unknown as UpstreamModules
}

describe('imageCapabilityOf', () => {
  const modules = fakeModules({
    'glm-5.3-flash': 'multimodal',
    'deepseek-v4.1-flash': 'multimodal',
    'glm-5.3': 'text',
    'deepseek-v4-pro': 'text',
    'hy3': 'text',
    'auto': 'router',
  })

  it('核验为多模态 → supported', () => {
    expect(imageCapabilityOf(modules, 'glm-5.3-flash').capability).toBe('supported')
  })

  it('核验为纯文本 → unsupported，且理由是「纯文本」', () => {
    const verdict = imageCapabilityOf(modules, 'glm-5.3')
    expect(verdict.capability).toBe('unsupported')
    expect(verdict.reason).toContain('纯文本')
  })

  it('未收录 → unknown，且理由说明「不猜」', () => {
    const verdict = imageCapabilityOf(modules, 'some-new-model')
    expect(verdict.capability).toBe('unknown')
    expect(verdict.reason).toContain('不猜')
  })

  it('路由模型 → unknown（能力取决于它转发到谁）', () => {
    expect(imageCapabilityOf(modules, 'auto').capability).toBe('unknown')
  })

  it('平台显式 false 保留一票否决（即使核验为多模态）', () => {
    const verdict = imageCapabilityOf(modules, 'glm-5.3-flash', false)
    expect(verdict.capability).toBe('unsupported')
    expect(verdict.reason).toContain('平台')
  })

  it('平台报 true 不能把纯文本模型变成可用（上游那个字段不可信）', () => {
    // 这正是上游文档记录的坑：supportsImages 对 glm-5.3 这类纯文本模型也报 true。
    const verdict = imageCapabilityOf(modules, 'glm-5.3', true)
    expect(verdict.capability).toBe('unsupported')
  })
})

describe('hasImageContent', () => {
  it('识别 OpenAI 的 image_url', () => {
    expect(hasImageContent([{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'u' } }] }])).toBe(true)
  })

  it('识别 Anthropic 的 image', () => {
    expect(hasImageContent([{ role: 'user', content: [{ type: 'image', source: {} }] }])).toBe(true)
  })

  it('纯文本返回 false', () => {
    expect(hasImageContent([{ role: 'user', content: 'hi' }])).toBe(false)
    expect(hasImageContent([{ role: 'user', content: [{ type: 'text', text: 'hi' }] }])).toBe(false)
  })

  it('畸形输入不崩', () => {
    expect(hasImageContent(undefined)).toBe(false)
    expect(hasImageContent('x')).toBe(false)
    expect(hasImageContent([null, 1, {}])).toBe(false)
  })
})

describe('rejectUnsupportedImages', () => {
  const modules = fakeModules({ 'glm-5.3': 'text', 'glm-5.3-flash': 'multimodal' })
  const withImage = [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'u' } }] }]

  it('没有图片时永不拒绝（哪怕模型是纯文本）', () => {
    expect(rejectUnsupportedImages(modules, {
      modelId: 'glm-5.3',
      messages: [{ role: 'user', content: 'hi' }],
    })).toBeUndefined()
  })

  it('纯文本模型 + 图片 → 拒绝，且信息里有模型名与原因', () => {
    const message = rejectUnsupportedImages(modules, { modelId: 'glm-5.3', messages: withImage })
    expect(message).toBeDefined()
    expect(message).toContain('glm-5.3')
    expect(message).toContain('纯文本')
  })

  it('多模态模型 + 图片 → 放行', () => {
    expect(rejectUnsupportedImages(modules, { modelId: 'glm-5.3-flash', messages: withImage })).toBeUndefined()
  })

  it('未知模型 + 图片 → 拒绝（不替用户赌）', () => {
    expect(rejectUnsupportedImages(modules, { modelId: 'mystery', messages: withImage })).toBeDefined()
  })
})

describe('poolStorePath / dshHome', () => {
  it('DSH_HOME 优先', () => {
    expect(dshHome({ DSH_HOME: '/custom' })).toBe('/custom')
  })

  it('没有 DSH_HOME 时用 ~/.dsh', () => {
    expect(dshHome({})).toContain('.dsh')
  })

  it('文件名与上游一致（.workbuddy-pool.<region>.json）', () => {
    expect(poolStorePath('cn', { DSH_HOME: '/x' })).toBe('/x/.workbuddy-pool.cn.json')
    expect(poolStorePath('global', { DSH_HOME: '/x' })).toBe('/x/.workbuddy-pool.global.json')
  })
})

describe('readPoolProbes', () => {
  it('文件不存在 → 空测量，不是错误', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gw-pool-'))
    try {
      const snapshot = await readPoolProbes('cn', { DSH_HOME: dir })
      expect(snapshot.probes).toEqual({})
      expect(snapshot.reason).toContain('no pool file')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('正常文件被解析出来', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gw-pool-'))
    try {
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, '.workbuddy-pool.cn.json'), JSON.stringify({
        version: POOL_STORE_VERSION,
        probes: {
          aaaaaaaaaaaaaaaaaaaaaaaa: { outcome: 'ok', atMs: 1794451388656, source: 'test-batch', message: 'credit 0', accountName: '账号A', modelId: 'hy3' },
        },
      }))
      const snapshot = await readPoolProbes('cn', { DSH_HOME: dir })
      expect(Object.keys(snapshot.probes)).toHaveLength(1)
      const probe = snapshot.probes.aaaaaaaaaaaaaaaaaaaaaaaa
      expect(probe.outcome).toBe('ok')
      expect(probe.atMs).toBe(1794451388656)
      expect(probe.modelId).toBe('hy3')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('版本不认识 → 当没有数据（与上游读端一致）', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gw-pool-'))
    try {
      await writeFile(join(dir, '.workbuddy-pool.cn.json'), JSON.stringify({ version: 999, probes: { a: { outcome: 'ok', atMs: 1 } } }))
      const snapshot = await readPoolProbes('cn', { DSH_HOME: dir })
      expect(snapshot.probes).toEqual({})
      expect(snapshot.reason).toContain('unsupported version')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('半个 JSON（正在被替换）→ 当没有数据，不抛错', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gw-pool-'))
    try {
      await writeFile(join(dir, '.workbuddy-pool.cn.json'), '{"version":1,"prob')
      const snapshot = await readPoolProbes('cn', { DSH_HOME: dir })
      expect(snapshot.probes).toEqual({})
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('缺字段的条目被跳过，其余仍然可用', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gw-pool-'))
    try {
      await writeFile(join(dir, '.workbuddy-pool.cn.json'), JSON.stringify({
        version: POOL_STORE_VERSION,
        probes: {
          good: { outcome: 'ok', atMs: 1 },
          bad: { outcome: 'ok' },          // 缺 atMs
          alsoBad: 'not an object',
        },
      }))
      const snapshot = await readPoolProbes('cn', { DSH_HOME: dir })
      expect(Object.keys(snapshot.probes)).toEqual(['good'])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
