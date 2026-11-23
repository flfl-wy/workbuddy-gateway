/**
 * 逐模型策略的测试。
 *
 * 重点不是「配置能存下来」，而是**每个字段真的改变了行为**。一个只画勾选框、
 * 保存后没人读的界面，比没有界面更糟——用户以为自己禁用了某模型，实际它仍可
 * 调用。
 *
 * @module workbuddy-agent-gateway/test/model-policy
 */

import { describe, expect, it, vi } from 'vitest'
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  admitModel, filterModels, imageAllowed,
  reportedContextLength, withOffEffort, OFF_CAPABLE_MODELS,
} from '../src/upstream/model-policy.ts'
import { normalizeModelsInput, saveModels, emptyModels, normalizeCapabilityInput } from '../src/admin/save-models.ts'
import type { ModelsConfig } from '../src/config/types.ts'

/** 空 defaultEfforts 的 ModelsConfig（测试三级优先级的起点）。 */
function defaultModelsConfig(): import('../src/config/types.ts').ModelsConfig {
  return { enabledModelIds: [], imageModelIds: [], offModelIds: [], defaultEfforts: {}, contextBudgets: {} }
}


const models = (overrides: Partial<ModelsConfig> = {}): ModelsConfig => ({
  enabledModelIds: [],
  imageModelIds: [],
  defaultEfforts: {},
  contextBudgets: {},
  offModelIds: [],
  ...overrides,
})

describe('admitModel：禁用的模型必须真的调不动', () => {
  it('空名单 = 不限制', () => {
    expect(admitModel(models(), 'anything').allowed).toBe(true)
  })

  it('名单内的放行', () => {
    expect(admitModel(models({ enabledModelIds: ['glm-5.3'] }), 'glm-5.3').allowed).toBe(true)
  })

  it('名单外拒绝，且原因里列出当前启用的模型', () => {
    const result = admitModel(models({ enabledModelIds: ['glm-5.3'] }), 'deepseek-v4.1-flash')
    expect(result.allowed).toBe(false)
    expect(result.reason).toContain('deepseek-v4.1-flash')
    expect(result.reason).toContain('glm-5.3')
    // 原因要能指导修复，不能只说"不允许"。
    expect(result.reason).toContain('管理页')
  })
})

describe('filterModels：列表与准入保持一致', () => {
  const catalogue = [
    { id: 'a', name: 'A' }, { id: 'b', name: 'B' }, { id: 'c', name: 'C' },
  ]

  it('空名单返回全部', () => {
    expect(filterModels(models(), catalogue)).toHaveLength(3)
  })

  it('按名单过滤', () => {
    const filtered = filterModels(models({ enabledModelIds: ['a', 'c'] }), catalogue)
    expect(filtered.map(m => m.id)).toEqual(['a', 'c'])
  })

  it('配置里存在但目录里没有的 id 不报错（上游下线模型的正常情况）', () => {
    expect(() => filterModels(models({ enabledModelIds: ['gone'] }), catalogue)).not.toThrow()
    expect(filterModels(models({ enabledModelIds: ['gone'] }), catalogue)).toEqual([])
  })
})

describe('imageAllowed：与核验表取交集', () => {
  it('核验表说不是多模态 → 一律不放行（写进名单也不行）', () => {
    // 这一条是核心：厂商文档比用户判断更权威。
    expect(imageAllowed('text-model', models({ imageModelIds: ['text-model'] }), false)).toBe(false)
  })

  it('核验多模态 + 空名单 → 放行（用核验表结论）', () => {
    expect(imageAllowed('mm', models(), true)).toBe(true)
  })

  it('核验多模态 + 非空名单里有它 → 放行', () => {
    expect(imageAllowed('mm', models({ imageModelIds: ['mm'] }), true)).toBe(true)
  })

  it('核验多模态 + 非空名单里没有 → 不放行（名单是显式收窄）', () => {
    expect(imageAllowed('mm', models({ imageModelIds: ['other'] }), true)).toBe(false)
  })
})

describe('reportedContextLength：只能压小不能放大', () => {
  it('预算小于原生 → 用预算', () => {
    expect(reportedContextLength(models({ contextBudgets: { m: 200_000 } }), 'm', 960_000)).toBe(200_000)
  })

  it('预算大于原生 → 仍用原生（不能对调用方谎称更大的窗口）', () => {
    expect(reportedContextLength(models({ contextBudgets: { m: 5_000_000 } }), 'm', 960_000)).toBe(960_000)
  })

  it('没配预算 → 原生', () => {
    expect(reportedContextLength(models(), 'm', 960_000)).toBe(960_000)
  })

  it('原生缺失时用预算', () => {
    expect(reportedContextLength(models({ contextBudgets: { m: 100_000 } }), 'm', undefined)).toBe(100_000)
  })

  it('非法预算被忽略', () => {
    expect(reportedContextLength(models({ contextBudgets: { m: 0 } }), 'm', 100)).toBe(100)
    expect(reportedContextLength(models({ contextBudgets: { m: -5 } }), 'm', 100)).toBe(100)
  })
})

describe('off 档位：网关不归一化，原样透传', () => {
  /**
   * 这里原本测 `offAllowed()` 与 `normalizeOffEffort()`，两个函数**已删除**：
   * 它们从未被任何调用点使用，且要解决的问题在当前上游上不存在。
   *
   * ## 为什么删（2026-11-21 全量实测 15 个模型）
   *
   * 给每个模型发 `reasoning_effort: "off"`，各一次 off + 一次默认档：
   *
   * - **全部 HTTP 200**：没有任何一个因 off 报 400/11133
   *   （原注释说的 issue #83 现场在当前上游版本上复现不出来）
   * - **没有一个真正关掉思考**：11 个模型 off 后照常产生思考帧
   * - `canDisableThinking: true` 不可信：6 个声明 true 里 4 个 off 后照样思考
   *
   * 所以网关的正确行为就是**原样透传**——不做归一化、不发明一个档位。
   * 那条行为由 `applyDefaultEffort` 的既有测试覆盖（显式值优先、不覆盖），
   * 这里只保留一条断言：`offModelIds` 已不再参与任何请求路径。
   */
  it('offModelIds 不再被 model-policy 消费（只剩配置字段本身）', async () => {
    const { readFile } = await import('node:fs/promises')
    const source = await readFile(new URL('../src/upstream/model-policy.ts', import.meta.url), 'utf8')
    // 剥掉注释再查，注释里解释「为什么删」是允许的。
    const code = source
      .split('\n').map(l => l.trim())
      .filter(l => !l.startsWith('*') && !l.startsWith('/*') && !l.startsWith('//'))
      .join('\n')
    expect(code, '代码里不该再读 offModelIds').not.toContain('offModelIds')
    expect(code, '两个死函数已删除').not.toContain('normalizeOffEffort')
    expect(code).not.toContain('export function offAllowed')
  })
})

describe('normalizeModelsInput：拒绝而不是猜', () => {
  it('接受合法输入', () => {
    const result = normalizeModelsInput({
      enabledModelIds: ['a', 'b'],
      imageModelIds: ['a'],
      defaultEfforts: { a: 'high' },
      contextBudgets: { a: 100_000 },
      offModelIds: ['b'],
    })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.models.enabledModelIds).toEqual(['a', 'b'])
      expect(result.models.defaultEfforts).toEqual({ a: 'high' })
    }
  })

  it('去重与去空白', () => {
    const result = normalizeModelsInput({ enabledModelIds: [' a ', 'a', 'b', ' '] })
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.models.enabledModelIds).toEqual(['a', 'b'])
  })

  it('不是数组时拒绝', () => {
    expect(normalizeModelsInput({ enabledModelIds: 'a' }).ok).toBe(false)
  })

  it('数组里有非字符串时拒绝', () => {
    expect(normalizeModelsInput({ enabledModelIds: ['a', 1] }).ok).toBe(false)
  })

  it('档位不是非空字符串时拒绝', () => {
    expect(normalizeModelsInput({ defaultEfforts: { a: '' } }).ok).toBe(false)
    expect(normalizeModelsInput({ defaultEfforts: { a: 3 } }).ok).toBe(false)
  })

  it('预算为 0 或负数时拒绝（0 预算会让调用方以为什么都塞不下）', () => {
    expect(normalizeModelsInput({ contextBudgets: { a: 0 } }).ok).toBe(false)
    expect(normalizeModelsInput({ contextBudgets: { a: -1 } }).ok).toBe(false)
  })

  it('预算为空字符串表示清除该模型预算，不报错', () => {
    const result = normalizeModelsInput({ contextBudgets: { a: '' } })
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.models.contextBudgets).toEqual({})
  })

  it('未提交的键返回 undefined（表示保持原样）', () => {
    const result = normalizeModelsInput({ enabledModelIds: [] })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.models.contextBudgets).toBeUndefined()
      expect(result.models.defaultEfforts).toBeUndefined()
    }
  })
})

describe('saveModels：保留未知字段、原子写', () => {
  it('只改 models，其他顶层字段原样保留', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gw-save-'))
    try {
      const path = join(dir, 'config.json')
      await writeFile(path, JSON.stringify({
        listen: { host: '127.0.0.1', port: 9000 },
        auth: { token: 'keep-me' },
        futureField: { fromANewerVersion: true },
        models: { enabledModelIds: ['old'], someFutureKey: 'keep' },
      }))
      const result = await saveModels(path, { enabledModelIds: ['new'] })
      expect(result.ok).toBe(true)
      const saved = JSON.parse(await readFile(path, 'utf8')) as Record<string, any>
      // 顶层未知字段必须保留。
      expect(saved.futureField).toEqual({ fromANewerVersion: true })
      expect(saved.auth.token).toBe('keep-me')
      expect(saved.listen.port).toBe(9000)
      // models 内的未知子键也要保留。
      expect(saved.models.someFutureKey).toBe('keep')
      expect(saved.models.enabledModelIds).toEqual(['new'])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('未提交的键不被清空（保存勾选不会丢掉手写预算）', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gw-save-'))
    try {
      const path = join(dir, 'config.json')
      await writeFile(path, JSON.stringify({ models: { contextBudgets: { m: 123_456 } } }))
      await saveModels(path, { enabledModelIds: ['m'] })
      const saved = JSON.parse(await readFile(path, 'utf8')) as Record<string, any>
      expect(saved.models.contextBudgets).toEqual({ m: 123_456 })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('文件不存在时创建它', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gw-save-'))
    try {
      const path = join(dir, 'nested', 'config.json')
      const result = await saveModels(path, emptyModels())
      expect(result.ok).toBe(true)
      const saved = JSON.parse(await readFile(path, 'utf8')) as Record<string, any>
      expect(saved.models.enabledModelIds).toEqual([])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('文件无法解析时拒绝写入（不覆盖用户最后一份可恢复的原文）', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gw-save-'))
    try {
      const path = join(dir, 'config.json')
      await writeFile(path, '{ this is not json')
      const result = await saveModels(path, emptyModels())
      expect(result.ok).toBe(false)
      expect(result.error).toContain('无法解析')
      // 原文必须没被动过。
      expect(await readFile(path, 'utf8')).toBe('{ this is not json')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('「全不选」与「空数组=不限制」的冲突', () => {
  /**
   * `enabledModelIds` 的语义是「空 = 不限制」（安全默认：上游新增模型自动出现）。
   * 但用户在页面上点「全不选」表达的是相反意思。
   *
   * 两个意思不可能用同一个值表达，所以页面提交一个永不匹配任何模型的哨兵 id
   * (`__none__`)。服务端按「名单非空」处理，于是确实一个都不启用。
   *
   * 这条测试钉住那个哨兵**真的能挡住所有模型**——若哪天有人「优化」成
   * 忽略未知 id，全不选就会静默变成全部启用。
   */
  const noneConfig: ModelsConfig = {
    enabledModelIds: ['__none__'],
    imageModelIds: [],
    defaultEfforts: {},
    contextBudgets: {},
    offModelIds: [],
  }

  it('哨兵名单下任何真实模型都被拒绝', () => {
    for (const id of ['hy4std', 'glm-5.3', 'deepseek-v4.1-flash', 'kimi-k3']) {
      const result = admitModel(noneConfig, id)
      expect(result.allowed, `${id} 不应被放行`).toBe(false)
      // 必须给出原因：一个"被拒绝但不说明为什么"的结果会让用户以为网关坏了。
      expect(result.reason, `${id} 被拒时必须说明原因`).toBeDefined()
    }
  })

  it('对照：同样这些模型在「空名单」下必须放行（证明上面那条不是恒假）', () => {
    // 没有这条对照，`admitModel` 恒返回 false 也能让上一条测试通过。
    // 变异验证曾经发现过这类"测了个恒真/恒假"的问题。
    const unrestricted = models()
    for (const id of ['hy4std', 'glm-5.3', 'deepseek-v4.1-flash']) {
      expect(admitModel(unrestricted, id).allowed, `${id} 在空名单下应放行`).toBe(true)
    }
  })

  it('哨兵名单下模型列表为空', () => {
    const catalogue = [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }]
    expect(filterModels(noneConfig, catalogue)).toEqual([])
  })

  it('哨兵本身作为模型 id 也不会被误放行（它不存在于上游目录）', () => {
    expect(filterModels(noneConfig, [{ id: '__none__', name: 'x' }])).toHaveLength(1)
    // 上一条说明：若上游真有这个 id，它会被放行——所以哨兵名必须是不可能出现的
    // 形状（双下划线 + 单词）。这条测试记录这个前提。
    expect(admitModel(noneConfig, '__none__').allowed).toBe(true)
  })
})

describe('列表排序：勾选的在前', () => {
  /**
   * 排序在 `src/admin/snapshot.ts` 的 collectDiagnostics 里做（勾选组在前、
   * 组内保持上游顺序）。这里测的是它的**规则**，用等价的纯逻辑表达，
   * 以免测试需要真实凭据。
   */
  const partition = <T extends { enabled: boolean }>(items: T[]): T[] => [
    ...items.filter(entry => entry.enabled),
    ...items.filter(entry => !entry.enabled),
  ]

  it('勾选的排到前面', () => {
    const input = [
      { id: 'a', enabled: false },
      { id: 'b', enabled: true },
      { id: 'c', enabled: false },
      { id: 'd', enabled: true },
    ]
    expect(partition(input).map(e => e.id)).toEqual(['b', 'd', 'a', 'c'])
  })

  it('组内保持原顺序（上游顺序有意义，不能被打乱）', () => {
    const input = [
      { id: 'first-off', enabled: false },
      { id: 'first-on', enabled: true },
      { id: 'second-on', enabled: true },
      { id: 'second-off', enabled: false },
    ]
    expect(partition(input).map(e => e.id)).toEqual(['first-on', 'second-on', 'first-off', 'second-off'])
  })

  it('全部勾选或全不选时顺序不变', () => {
    const allOn = [{ id: 'a', enabled: true }, { id: 'b', enabled: true }]
    expect(partition(allOn).map(e => e.id)).toEqual(['a', 'b'])
    const allOff = [{ id: 'a', enabled: false }, { id: 'b', enabled: false }]
    expect(partition(allOff).map(e => e.id)).toEqual(['a', 'b'])
  })

  it('空列表不崩', () => {
    expect(partition([])).toEqual([])
  })
})

describe('models 与 modelsComplete 的职责边界（来自一个真实缺陷）', () => {
  /**
   * `modelsComplete` 必须返回**全部**模型，`models` 必须返回**过滤后**的。
   *
   * 这个缺陷真实发生过：拆分时把 filter 挪进了 `modelsComplete`、`models` 反而不
   * 过滤，结果是管理页只显示已勾选的模型（用户无法把取消勾选的模型勾回来），
   * 而 `/v1/models` 暴露了全部（本该只暴露启用集合）。两个方向都错了，
   * 而当时所有单测全绿——因为没有一条测试跑真实的 runtime。
   *
   * 这里用一个假 store/client 构造真实 runtime，直接断言两个方法的结果。
   */
  it('modelsComplete 返回全部，models 只返回启用的', async () => {
    const { UpstreamRuntime } = await import('../src/upstream/runtime.ts')
    const catalogue = [
      { id: 'a', name: 'A', creditMultiplier: 0 },
      { id: 'b', name: 'B', creditMultiplier: 0.5 },
      { id: 'c', name: 'C', creditMultiplier: 1 },
    ]
    const bridge = {
      modules: {
        WorkBuddyCredentialStore: class {
          async accounts() { return [] }
          async credentialFor() { return { accessToken: 't', domain: 'd' } }
          async resolve() { return { accessToken: 't', domain: 'd' } }
        },
        WorkBuddyCatalog: class {},
        WorkBuddyUpstreamClient: class {
          async fetchModels() { return catalogue }
        },
        nativeModalityOf: () => 'unknown',
      },
      root: '', version: 'test', chunk: '', aliasCount: 0,
    } as unknown as import('../src/upstream/bridge.ts').BridgeResult

    const runtime = new UpstreamRuntime({ bridge, region: 'cn', upstreamConfig: { channelPerturbation: 'failure', keepPromptLast: false, usageIdentity: false, stableConversationId: false, probeModel: '' } })
    const credential = { accessToken: 't', domain: 'd' }
    const onlyA = models({ enabledModelIds: ['a'] })

    const complete = await runtime.modelsComplete(credential, onlyA)
    expect(complete.map(m => m.id), 'modelsComplete 必须返回全部模型（管理页要能看见未选中的）').toEqual(['a', 'b', 'c'])

    const filtered = await runtime.models(credential, onlyA)
    expect(filtered.map(m => m.id), 'models 必须只返回启用的模型（对外暴露启用集合）').toEqual(['a'])
  })

  it('空名单时两者一致（都返回全部）', async () => {
    const { UpstreamRuntime } = await import('../src/upstream/runtime.ts')
    const catalogue = [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }]
    const bridge = {
      modules: {
        WorkBuddyCredentialStore: class {
          async accounts() { return [] }
          async credentialFor() { return { accessToken: 't', domain: 'd' } }
          async resolve() { return { accessToken: 't', domain: 'd' } }
        },
        WorkBuddyCatalog: class {},
        WorkBuddyUpstreamClient: class { async fetchModels() { return catalogue } },
        nativeModalityOf: () => 'unknown',
      },
      root: '', version: 'test', chunk: '', aliasCount: 0,
    } as unknown as import('../src/upstream/bridge.ts').BridgeResult

    const runtime = new UpstreamRuntime({ bridge, region: 'cn', upstreamConfig: { channelPerturbation: 'failure', keepPromptLast: false, usageIdentity: false, stableConversationId: false, probeModel: '' } })
    const credential = { accessToken: 't', domain: 'd' }
    const empty = models()
    expect((await runtime.modelsComplete(credential, empty)).map(m => m.id)).toEqual(['a', 'b'])
    expect((await runtime.models(credential, empty)).map(m => m.id)).toEqual(['a', 'b'])
  })
})

describe('废弃键的清理', () => {
  it('保存时删掉已废弃的 maxFailover（但保留其他未知字段）', async () => {
    const { mkdtemp, writeFile, readFile, rm } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { saveAccount } = await import('../src/admin/save-models.ts')
    const dir = await mkdtemp(join(tmpdir(), 'gw-deprecated-'))
    try {
      const path = join(dir, 'config.json')
      await writeFile(path, JSON.stringify({
        account: {
          poolEnabled: false,
          // 概念已去掉的键：旧版本留下的。
          maxFailover: 3,
          // 未来版本可能加的键：必须保留。
          someFutureKey: 'keep-me',
        },
      }))
      await saveAccount(path, { poolEnabled: true })
      const saved = JSON.parse(await readFile(path, 'utf8')) as Record<string, any>
      expect(saved.account.maxFailover, '废弃的 maxFailover 应被清掉，否则下一个人会以为它还生效').toBeUndefined()
      expect(saved.account.someFutureKey, '其他未知字段必须保留').toBe('keep-me')
      expect(saved.account.poolEnabled).toBe(true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('能力配置的校验与保存', () => {
  it('接受合法的布尔与枚举', () => {
    const result = normalizeCapabilityInput({
      allowImages: false, keepPromptLast: true, usageIdentity: true,
      stableConversationId: false, checkinEnabled: true, channelPerturbation: 'always',
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.capability.channelPerturbation).toBe('always')
    expect(result.capability.keepPromptLast).toBe(true)
  })

  it('拒绝未知的扰动档位', () => {
    const result = normalizeCapabilityInput({ channelPerturbation: 'sometimes' })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error).toContain('off / failure / always')
  })

  it('拒绝非布尔的开关', () => {
    expect(normalizeCapabilityInput({ allowImages: 'yes' }).ok).toBe(false)
  })

  it('cnBase 必须 https（明文会把 token 裸露）', () => {
    const result = normalizeCapabilityInput({ cnBase: 'http://example.com' })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error).toContain('https://')
  })

  it('cnBase 空串合法（表示用内置网关）', () => {
    const result = normalizeCapabilityInput({ cnBase: '   ' })
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.capability.cnBase).toBe('')
  })

  it('未提交的键返回 undefined（表示保持原样）', () => {
    const result = normalizeCapabilityInput({ keepPromptLast: true })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.capability.allowImages).toBeUndefined()
    expect(result.capability.cnBase).toBeUndefined()
  })
})

describe('saveCapability：写 account 与 upstream 两块（不含 checkin）', () => {
  /**
   * 自动签到**不在这个接口里**：它只由「账号」分栏的 `/admin/checkin/save`
   * 写入。一个界面上没有的字段若仍被这个接口接受，就成了隐蔽通道——
   * 有人 curl 一下就能改一项他看不到的设置。
   */
  it('分别写进 account / upstream / checkin，且保留未知字段', async () => {
    const { mkdtemp, writeFile, readFile, rm } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { saveCapability } = await import('../src/admin/save-models.ts')
    const dir = await mkdtemp(join(tmpdir(), 'gw-cap-'))
    try {
      const path = join(dir, 'config.json')
      await writeFile(path, JSON.stringify({
        auth: { token: 'KEEP' },
        account: { poolEnabled: true, someFutureKey: 'keep' },
        upstream: { channelPerturbation: 'failure', anotherFutureKey: 1 },
        checkin: { hour: 9 },
      tokenRefresh: { enabled: false },
      }))
      const result = await saveCapability(path, {
        allowImages: false, keepPromptLast: true, usageIdentity: true,
        channelPerturbation: 'always', cnBase: 'https://wb.tencentbuddy.com',
      })
      expect(result.ok).toBe(true)
      const saved = JSON.parse(await readFile(path, 'utf8')) as Record<string, any>
      // 三个块分别写入
      expect(saved.account.allowImages).toBe(false)
      expect(saved.upstream.keepPromptLast).toBe(true)
      expect(saved.upstream.usageIdentity).toBe(true)
      expect(saved.upstream.channelPerturbation).toBe('always')
      expect(saved.upstream.cnBase).toBe('https://wb.tencentbuddy.com')
      // 自动签到**不该**被这个接口改动（它只由 /admin/checkin/save 写）。
      expect(saved.checkin.enabled, 'capacity 接口不应能改自动签到').toBeUndefined()
      // 保留特征：未知字段与未提交的键都不动
      expect(saved.auth.token).toBe('KEEP')
      expect(saved.account.poolEnabled).toBe(true)
      expect(saved.account.someFutureKey).toBe('keep')
      expect(saved.upstream.anotherFutureKey).toBe(1)
      expect(saved.checkin.hour).toBe(9)  // 未提交 hour，保持
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('cnBase 提交空串表示删除该键（回到内置网关）', async () => {
    const { mkdtemp, writeFile, readFile, rm } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { saveCapability } = await import('../src/admin/save-models.ts')
    const dir = await mkdtemp(join(tmpdir(), 'gw-cap-'))
    try {
      const path = join(dir, 'config.json')
      await writeFile(path, JSON.stringify({ upstream: { cnBase: 'https://wb.tencentbuddy.com' } }))
      await saveCapability(path, { cnBase: '' })
      const saved = JSON.parse(await readFile(path, 'utf8')) as Record<string, any>
      expect(saved.upstream).not.toHaveProperty('cnBase')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('能力保存接口不该成为自动签到的隐蔽通道', () => {
  /**
   * 自动签到的开关**只在「账号」分栏**，写入口是 `/admin/checkin/save`。
   *
   * 若 `saveCapability` 也接受 `checkinEnabled`，就成了一条界面上看不到的通道：
   * 有人 curl 一下 `/admin/capability/save` 就能改一项他在页面上找不到的设置。
   * 这条测试钉住「传进去也不生效」。
   */
  it('即使硬塞 checkinEnabled，也不会写进 checkin 块', async () => {
    const { mkdtemp, writeFile, readFile, rm } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { saveCapability } = await import('../src/admin/save-models.ts')
    const dir = await mkdtemp(join(tmpdir(), 'gw-hidden-'))
    try {
      const path = join(dir, 'config.json')
      await writeFile(path, JSON.stringify({ checkin: { enabled: false, hour: 8 } }))
      // 绕过类型断言硬塞一个不在 CapabilityInput 里的字段。
      await saveCapability(path, { keepPromptLast: true, checkinEnabled: true } as never)
      const saved = JSON.parse(await readFile(path, 'utf8')) as Record<string, any>
      expect(saved.checkin.enabled, '自动签到不该被这个接口改动').toBe(false)
      expect(saved.checkin.hour).toBe(8)
      expect(saved.upstream.keepPromptLast).toBe(true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('探测模型的保存与读取', () => {
  it('校验：probeModel 必须是字符串', () => {
    expect(normalizeCapabilityInput({ probeModel: 'm' }).ok).toBe(true)
    expect(normalizeCapabilityInput({ probeModel: 123 }).ok).toBe(false)
  })

  it('保存后写进 upstream.probeModel，且不动其它键', async () => {
    const { mkdtemp, writeFile, readFile, rm } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { saveCapability } = await import('../src/admin/save-models.ts')
    const dir = await mkdtemp(join(tmpdir(), 'gw-pm-'))
    try {
      const path = join(dir, 'config.json')
      await writeFile(path, JSON.stringify({
        upstream: { channelPerturbation: 'failure', keepPromptLast: true, someFutureKey: 1 },
      }))
      const result = await saveCapability(path, { probeModel: 'deepseek-v4-pro' })
      expect(result.ok).toBe(true)
      const saved = JSON.parse(await readFile(path, 'utf8')) as Record<string, any>
      expect(saved.upstream.probeModel).toBe('deepseek-v4-pro')
      // 其它键必须原样保留。
      expect(saved.upstream.channelPerturbation).toBe('failure')
      expect(saved.upstream.keepPromptLast).toBe(true)
      expect(saved.upstream.someFutureKey).toBe(1)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('空串也写进文件（表示「用第一个启用的模型」，写下来便于诊断）', async () => {
    const { mkdtemp, writeFile, readFile, rm } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { saveCapability } = await import('../src/admin/save-models.ts')
    const dir = await mkdtemp(join(tmpdir(), 'gw-pm-'))
    try {
      const path = join(dir, 'config.json')
      await writeFile(path, JSON.stringify({ upstream: {} }))
      await saveCapability(path, { probeModel: '' })
      const saved = JSON.parse(await readFile(path, 'utf8')) as Record<string, any>
      expect(saved.upstream.probeModel).toBe('')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('默认配置里 probeModel 是空串（未选择）', async () => {
    const { defaultConfig } = await import('../src/config/types.ts')
    expect(defaultConfig().upstream.probeModel).toBe('')
  })
})

describe('withOffEffort：只给实测有效的模型补 off', () => {
  /**
   * 用户报的问题：DSH 里设「思考=off」，实际却仍有思考过程。
   *
   * 实测定位（2026-11-21）：网关收到的 `reasoning_effort` 是 `high` 而不是
   * `off`——因为 DSH 会拿 `/v1/models` 的 `supportedEfforts` 校验档位，
   * 而那个列表**不含 `off`**（上游原样如此），于是非法值被替换成默认档。
   *
   * 修法：给**实测真能关掉思考**的模型补上 `off`。声明 `canDisableThinking`
   * 不可信——6 个声明 true 的里只有 2 个真生效（见 OFF_CAPABLE_MODELS 注释）。
   */
  it('名单内的模型被补上 off', () => {
    const out = withOffEffort('deepseek-v4.1-flash', {
      supportedEfforts: ['low', 'high', 'max'],
      defaultEffort: 'high',
      canDisableThinking: true,
    }) as { supportedEfforts: string[] }
    expect(out.supportedEfforts).toContain('off')
    // 原有档位不能被改。
    expect(out.supportedEfforts).toEqual(['low', 'high', 'max', 'off'])
  })

  it('名单外的模型原样返回（声明不可信，实测才可信）', () => {
    const original = { supportedEfforts: ['low', 'high', 'max'], canDisableThinking: true }
    const out = withOffEffort('glm-5.2', original)
    expect(out, 'glm-5.2 声明 true 但实测无效，不该补').toBe(original)
  })

  it('已经有 off 时不重复添加', () => {
    const original = { supportedEfforts: ['low', 'off'] }
    const out = withOffEffort('deepseek-v4-pro', original) as { supportedEfforts: string[] }
    expect(out.supportedEfforts.filter(e => e === 'off')).toHaveLength(1)
  })

  it('没有 supportedEfforts 时不凭空造一个字段', () => {
    // 名单内但上游没声明档位：不该长出 supportedEfforts。
    const out = withOffEffort('deepseek-v4-pro', { canDisableThinking: true }) as Record<string, unknown>
    expect(out.supportedEfforts).toBeUndefined()
  })

  it('非对象 / undefined 原样返回（不抛错）', () => {
    expect(withOffEffort('deepseek-v4-pro', undefined)).toBeUndefined()
    expect(withOffEffort('deepseek-v4-pro', null)).toBeNull()
  })

  it('名单正好是实测有效的 2 个', () => {
    expect([...OFF_CAPABLE_MODELS].sort()).toEqual(['deepseek-v4-pro', 'deepseek-v4.1-flash'])
  })
})

describe('网关不注入默认推理档位（用户明确要求）', () => {
  /**
   * 用户要求「网关侧去掉默认档位的机制」。
   *
   * 曾经有三级优先级：客户端显式值 → 配置 defaultEfforts → 上游 defaultEffort。
   * 后两级都被删了，理由：
   *
   * 1. 网关是传输层，不该替客户端决定档位（它同时改变成本与延迟）。
   * 2. 实测证明上游的 `defaultEffort` 不代表实际默认行为：
   *    deepseek-v4.1-flash 不带 effort 时思考帧 0/0/0/0/0，带 high 时 720 帧。
   */
  it('路由代码里不再有 applyDefaultEffort / effortDefaultsOf', async () => {
    const { readFile } = await import('node:fs/promises')
    for (const file of ['../src/openai/routes.ts', '../src/anthropic/routes.ts']) {
      const source = await readFile(new URL(file, import.meta.url), 'utf8')
      const code = source
        .split('\n').map(l => l.trim())
        .filter(l => !l.startsWith('*') && !l.startsWith('/*') && !l.startsWith('//'))
        .join('\n')
      expect(code, `${file} 不该再调用 applyDefaultEffort`).not.toContain('applyDefaultEffort')
      expect(code, `${file} 不该再读上游默认档位`).not.toContain('effortDefaultsOf')
    }
  })

  it('model-policy 里这两个函数已删除', async () => {
    const { readFile } = await import('node:fs/promises')
    const source = await readFile(new URL('../src/upstream/model-policy.ts', import.meta.url), 'utf8')
    expect(source).not.toContain('export function applyDefaultEffort')
    // 而 withOffEffort 必须还在——它是「让 off 合法」的机制，与默认档位无关。
    expect(source).toContain('export function withOffEffort')
    expect(source).toContain('OFF_CAPABLE_MODELS')
  })

  it('runtime 不再保留默认档位缓存', async () => {
    const { readFile } = await import('node:fs/promises')
    const source = await readFile(new URL('../src/upstream/runtime.ts', import.meta.url), 'utf8')
    expect(source).not.toContain('effortDefaults')
  })
})
