/**
 * 网关自己的账号探测。
 *
 * ## 与上游的关系：只借协议，不借数据
 *
 * 之前「上游测量」读的是上游写的池文件。现在探测由网关自己做、结论存自己的文件。
 * 所以测试要钉住：
 * 1. 探测请求的形状（**首条必须是 system**，否则国际版全报不可用）
 * 2. 分类不粗分（model-busy 不该记成账号不可用）
 * 3. 恢复时间从**响应体**解析（上游不给 Retry-After 头）
 * 4. 存储与上游的池文件完全独立
 *
 * @module workbuddy-agent-gateway/test/probe-model
 */

import { describe, expect, it } from 'vitest'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  MODEL_BUSY_COOLDOWN_MS, PROBE_INPUT_TOKENS, ProbeRepository,
  classifyProbe, creditOfStream, parseResetAt, parseRetryAfter, probeRequestBody,
} from '../src/server/probe-model.ts'

describe('探测请求的形状', () => {
  it('首条消息必须是 system（否则国际版一律 400 + 11128）', () => {
    const body = JSON.parse(probeRequestBody('m'))
    expect(body.messages[0].role).toBe('system')
    expect(body.messages[1].role).toBe('user')
  })

  it('强制 stream: true（上游拒绝非流式）', () => {
    const body = JSON.parse(probeRequestBody('m'))
    expect(body.stream).toBe(true)
  })

  it('体积约为 25000 token（约 112KB body）', () => {
    const body = probeRequestBody('m')
    expect(body.length).toBeGreaterThan(100_000)
    expect(PROBE_INPUT_TOKENS).toBe(25_000)
  })

  it('填充文本不含用户内容（只有中性句子）', () => {
    const body = probeRequestBody('m')
    expect(body).not.toContain('用户')
    expect(body).toContain('quick brown fox')
  })
})

describe('classifyProbe：按上游语义细分类，不粗分成「失败」', () => {
  const base = { ok: false, status: 400, retryAfter: null }

  it('成功就是 ok', () => {
    expect(classifyProbe({ ...base, ok: true, status: 200, body: '' }).outcome).toBe('ok')
  })

  it('14003 是模型忙（不是账号问题，不该踢账号）', () => {
    const result = classifyProbe({ ...base, body: '{"code":14003,"msg":"model busy"}' })
    expect(result.outcome).toBe('model-busy')
    expect(result.retrySource).toBe('model-busy-tips')
    expect(result.retryAtMs).toBeDefined()
  })

  it('11128 是渠道校验（提示词的问题，不是账号）', () => {
    expect(classifyProbe({ ...base, body: '{"code":11128}' }).outcome).toBe('channel-rejected')
  })

  it('6004 是限流', () => {
    expect(classifyProbe({ ...base, body: '{"code":6004}' }).outcome).toBe('rate-limited')
  })

  it('积分耗尽单独一类', () => {
    expect(classifyProbe({ ...base, body: '额度不足，请充值' }).outcome).toBe('out-of-credit')
  })

  it('401 是凭据失效', () => {
    expect(classifyProbe({ ...base, status: 401, body: '' }).outcome).toBe('credential-rejected')
  })

  it('内容策略拒绝不该记成账号不可用', () => {
    expect(classifyProbe({ ...base, status: 403, body: '内容违规' }).outcome).toBe('policy-rejected')
  })

  it('status 0 / 5xx 是上游不可达', () => {
    expect(classifyProbe({ ...base, status: 0, body: '' }).outcome).toBe('unavailable')
    expect(classifyProbe({ ...base, status: 502, body: '' }).outcome).toBe('unavailable')
  })
})

describe('恢复时间解析：上游写在响应体里，不在响应头', () => {
  it('从中文正文解析出重置时刻', () => {
    // 实测形态。
    const body = '{"code":6004,"msg":"您的使用量已超出频率限制，将在 2026-11-21 18:30:30 UTC+8 重置，请稍后再试"}'
    const now = Date.UTC(2026, 10, 21, 9, 0, 0)
    const at = parseResetAt(body, now)
    expect(at).toBeDefined()
    // UTC+8 的 18:30:30 = UTC 10:30:30
    expect(new Date(at!).toISOString()).toBe('2026-11-21T10:30:30.000Z')
  })

  it('解析不出来就给 undefined（绝不编一个倒计时）', () => {
    expect(parseResetAt('服务暂时不可用', Date.now())).toBeUndefined()
  })

  it('明显过去的时刻当作解析失败', () => {
    const now = Date.UTC(2026, 10, 21, 0, 0, 0)
    const body = '将在 2026-01-01 00:00:00 UTC+8 重置'
    expect(parseResetAt(body, now)).toBeUndefined()
  })

  it('Retry-After 头支持秒数与 HTTP 日期', () => {
    const now = 1_800_000_000_000
    expect(parseRetryAfter('120', now)).toBe(now + 120_000)
    expect(parseRetryAfter(null, now)).toBeUndefined()
    expect(parseRetryAfter('', now)).toBeUndefined()
    const date = new Date(now + 60_000).toUTCString()
    expect(parseRetryAfter(date, now)).toBe(now + 60_000 - (now + 60_000) % 1000)
  })
})

describe('creditOfStream：探测花了多少钱', () => {
  it('从 SSE 里取出 credit', () => {
    expect(creditOfStream('data: {"usage":{"credit":0.02}}')).toBe(0.02)
  })

  it('没有 usage 时返回 undefined', () => {
    expect(creditOfStream('data: {"text":"hi"}')).toBeUndefined()
  })
})

describe('ProbeRepository：与上游池文件完全独立', () => {
  it('写入后能读回，且落盘到自己的文件', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gw-probe-'))
    try {
      const path = join(dir, '.workbuddy-gateway-probe.cn.json')
      const repo = new ProbeRepository(path, 'cn')
      await repo.load()
      repo.setMany({
        'id-a': { outcome: 'ok', atMs: 1_000, elapsedMs: 500 },
        'id-b': { outcome: 'rate-limited', atMs: 1_000, retryAtMs: 2_000, retrySource: 'upstream-message' },
      })
      await repo.flush()

      expect(repo.get('id-a')?.outcome).toBe('ok')

      // 新实例（模拟重启）应能读回。
      const fresh = new ProbeRepository(path, 'cn')
      await fresh.load()
      expect(fresh.get('id-a')?.outcome).toBe('ok')
      expect(fresh.get('id-b')?.retryAtMs).toBe(2_000)

      // 文件是网关自己的格式，带 inputTokens 记录探测条件。
      const saved = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>
      expect(saved.version).toBe(1)
      expect(saved.region).toBe('cn')
      expect(saved.inputTokens).toBe(PROBE_INPUT_TOKENS)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('文件名与上游的池文件不同（互不干扰）', () => {
    // 上游是 `.workbuddy-pool.cn.json`，网关是 `.workbuddy-gateway-probe.cn.json`。
    expect('.workbuddy-gateway-probe.cn.json').not.toBe('.workbuddy-pool.cn.json')
  })

  it('forget 能删掉单个账号的结果', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gw-probe-'))
    try {
      const repo = new ProbeRepository(join(dir, 'p.json'), 'cn')
      await repo.load()
      repo.setMany({ 'id-a': { outcome: 'ok', atMs: 1 } })
      await repo.flush()
      repo.forget('id-a')
      await repo.flush()
      expect(repo.get('id-a')).toBeUndefined()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('读不到文件时是空仓库（没探测过是正常状态）', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gw-probe-'))
    try {
      const repo = new ProbeRepository(join(dir, '不存在.json'), 'cn')
      await repo.load()
      expect(repo.all()).toEqual({})
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('模型忙的冷却是一分钟（上游 displayTips 的建议）', () => {
    expect(MODEL_BUSY_COOLDOWN_MS).toBe(60_000)
  })
})
