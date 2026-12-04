/**
 * 备份仓库名派生：界面要提前告诉用户「会建成什么名字」，
 * 所以这份实现必须和主进程实际推送用的完全一致（同一个 shared 模块）。
 */

import { describe, expect, it } from 'vitest'

import { isOpaqueRepoName, repoNameFor, sanitizeRepoName } from '@shared/repo-name'

describe('仓库名派生', () => {
  it('英文项目名直接加 -backup 后缀', () => {
    expect(repoNameFor('web-app', '/a/web-app')).toBe('web-app-backup')
    expect(sanitizeRepoName('web-app')).toBe('web-app')
  })

  it('混合中文名：中文被折成连字符，仍能看出英文部分', () => {
    // 「小马过河Ai-ToolBox」→ 只剩 Ai-ToolBox
    expect(repoNameFor('小马过河Ai-ToolBox', 'D:/x')).toBe('Ai-ToolBox-backup')
  })

  it('全中文名折成稳定哈希，并判定为「看不出是哪个项目」', () => {
    const first = repoNameFor('我的工具', 'D:/tools/mytool')
    const second = repoNameFor('我的工具', 'D:/tools/mytool')
    expect(first).toBe(second)
    expect(first).toMatch(/^project-[0-9a-f]{8}-backup$/)
    expect(isOpaqueRepoName(first)).toBe(true)
    // 种子不同 → 名字不同（两个同名的中文项目不会互相覆盖）
    expect(repoNameFor('我的工具', 'D:/other/mytool')).not.toBe(first)
  })

  it('可读名字不会被误判成哈希名', () => {
    expect(isOpaqueRepoName('web-app-backup')).toBe(false)
    expect(isOpaqueRepoName('Ai-ToolBox-backup')).toBe(false)
    // 长得像但不是 8 位十六进制，也不算
    expect(isOpaqueRepoName('project-xyz-backup')).toBe(false)
  })

  it('超长名截断后仍带后缀，且不超过 GitHub 的 100 字符上限', () => {
    const long = 'a'.repeat(200)
    const repo = repoNameFor(long, 'seed')
    expect(repo.endsWith('-backup')).toBe(true)
    expect(repo.length).toBeLessThanOrEqual(100)
  })

  it('非法字符与首尾符号被清理，不会产生非法仓库名', () => {
    expect(sanitizeRepoName('  --hello world!!--  ')).toBe('hello-world')
    expect(repoNameFor('a/b\\c', 'seed')).toBe('a-b-c-backup')
  })
})
