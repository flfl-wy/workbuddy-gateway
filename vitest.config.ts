import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // 纯 Node 环境：网关没有浏览器半边，也不需要 jsdom。
    environment: 'node',
    include: ['test/**/*.spec.ts'],
    // 契约测试要读 node_modules 里的上游产物，给足时间。
    testTimeout: 30_000,
  },
})
