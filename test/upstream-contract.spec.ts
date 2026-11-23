/**
 * 上游契约测试。
 *
 * **这是「上游更新后项目能同步」的机制本身**，不是附带的保险。
 *
 * 网关通过 `src/upstream/bridge.ts` 从上游构建产物里取符号，这个做法依赖三件
 * 上游的事实：
 *
 * 1. `lib/index.js` 静态 import 了某个共享 chunk；
 * 2. 那个 chunk 里仍有我们需要的那 8 个具名导出；
 * 3. 它们在 `index.js` 的 import 语句里仍以 `X as Name` 的形状出现。
 *
 * 任何一条被上游改动，这里就变红——**在升级依赖的当下**，而不是等到某条线上
 * 请求返回 500。运行 `pnpm test` 即可，无需真实凭据、不花钱。
 *
 * @module workbuddy-agent-gateway/test/upstream-contract
 */

import { describe, expect, it } from 'vitest'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  aliasTableFromIndex,
  findSharedChunk,
  loadUpstream,
  REQUIRED_EXPORTS,
  upstreamPackageRoot,
  upstreamVersion,
} from '../src/upstream/bridge.ts'

describe('上游桥接契约', () => {
  it('能定位上游包与版本', async () => {
    const root = upstreamPackageRoot()
    expect(root).toContain('dsh-connect-workbuddy')
    const version = await upstreamVersion(root)
    // 版本号只需形如 x.y.z；具体值由 package.json 决定，不在这里钉死
    // （钉死会让每次升级都要改测试，而升级本身正是这个机制要支持的）。
    expect(version).toMatch(/^\d+\.\d+\.\d+/)
  })

  it('能自动找到共享 chunk（不写死 hash）', async () => {
    const root = upstreamPackageRoot()
    const chunk = await findSharedChunk(root)
    expect(chunk).toMatch(/\.js$/)
    expect(chunk).not.toBe('index.js')
    expect(chunk).not.toBe('bin.js')
    // 上游当前的文件名形如 host-heartbeat-<hash>.js；这里只断言它确实是
    // index.js import 的那个文件，不锁死前缀。
    const source = await readFile(join(root, 'lib', 'index.js'), 'utf8')
    expect(source).toContain(`from "./${chunk}"`)
  })

  it('能从那行 import 里解析出别名表', async () => {
    const root = upstreamPackageRoot()
    const chunk = await findSharedChunk(root)
    const source = await readFile(join(root, 'lib', 'index.js'), 'utf8')
    const aliases = aliasTableFromIndex(source, chunk)
    // 上游 5.25.2 实测 127 条。不钉死数量（会随上游增减），但要求它足够大，
    // 说明解析没有退化成「只匹配到一两条」。
    expect(aliases.size).toBeGreaterThan(50)
  })

  it('必须的 8 个导出全部能解析到真实的运行时值', async () => {
    const { modules } = await loadUpstream()
    for (const name of REQUIRED_EXPORTS) {
      const value = (modules as unknown as Record<string, unknown>)[name]
      expect(value, `上游导出 ${name} 必须存在`).toBeDefined()
      // 全部是类或函数；任何一个退化成 undefined/常量都说明上游改了形状。
      expect(typeof value, `上游导出 ${name} 必须是可调用的`).toBe('function')
    }
  })

  it('nativeModalityOf 能被调用，且对已知模型给出真实判定', async () => {
    // 这条测试的存在理由是一个真实缺陷：`nativeModalityOf` 一度不在
    // REQUIRED_EXPORTS 里，于是桥接不解析它，图片判定永远走 `unknown` 分支
    // ——症状是「连 glm-5.2 这种纯文本模型都报『未收录』」，而且**不报错**。
    // 上游核验表里 glm-5.2 明确是 text，所以用它当探针。
    const { modules } = await loadUpstream()
    expect(typeof modules.nativeModalityOf).toBe('function')
    expect(modules.nativeModalityOf('glm-5.2')).toBe('text')
    expect(modules.nativeModalityOf('glm-5.3-flash')).toBe('multimodal')
    // 未收录的 id 必须是 unknown（不猜），而不是被当成 text 或 multimodal。
    expect(modules.nativeModalityOf('no-such-model-id')).toBe('unknown')
  })

  it('chunk 自身不依赖任何宿主 peer 包（这是独立进程能跑的前提）', async () => {
    const root = upstreamPackageRoot()
    const chunk = await findSharedChunk(root)
    const source = await readFile(join(root, 'lib', chunk), 'utf8')
    // 只允许 node: 内置模块的裸 import。若上游把某个宿主包拖进这个 chunk，
    // 桥接会在独立进程里 ERR_MODULE_NOT_FOUND——那正是我们要提前拦下的。
    const bare = [...source.matchAll(/\bfrom\s+"([^"./][^"]*)"/g)]
      .map(match => match[1])
      .filter(specifier => specifier.startsWith('node:'))
    const nonNode = [...source.matchAll(/\bfrom\s+"([^"./][^"]*)"/g)]
      .map(match => match[1])
      .filter(specifier => !specifier.startsWith('node:') && !specifier.includes(' '))
    expect(nonNode, `共享 chunk 不应 import 任何宿主包，实际发现：${nonNode.join(', ')}`).toEqual([])
    expect(bare.length).toBeGreaterThan(0)
  })
})
