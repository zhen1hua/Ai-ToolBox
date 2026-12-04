import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

/**
 * 回归：备份前预检必须真的接在备份流程里。
 *
 * 事故背景：预检面板做得很全，但流程里没人调用它——用户点备份直接建仓，
 * 面板永远不出现（之前「项目备份入口漏在导航外」就是同一类问题）。
 * 这里同时盯三件事：面板元素在、流程入口在、IPC 在 preload 里注册了。
 */
const page = readFileSync(resolve(process.cwd(), 'src/renderer/pages/AgentProjectsPage.vue'), 'utf8')
const preload = readFileSync(resolve(process.cwd(), 'src/main/preload.ts'), 'utf8')

describe('备份前预检接线', () => {
  it('面板上有预检标题与两类动作', () => {
    expect(page).toContain('备份前预检')
    expect(page).toContain('新建仓库并备份')
    expect(page).toContain('用这个仓库')
    // 覆盖已有仓库必须二次确认
    expect(page).toMatch(/NPopconfirm[\s\S]{0,600}useExistingRepo/)
  })

  it('会告诉用户「不会动源码仓库」和「会覆盖已有历史」', () => {
    expect(page).toContain('不会改动它')
    expect(page).toContain('覆盖它的全部历史')
  })

  it('备份流程里真的调用了预检（起名前后两条路径）', () => {
    const calls = page.match(/await maybePrecheck\(/g) ?? []
    expect(calls.length).toBeGreaterThanOrEqual(2)
  })

  it('preload 暴露了 precheck 与 bindRepo', () => {
    expect(preload).toContain("project-backup:precheck")
    expect(preload).toContain("project-backup:bind-repo")
  })
})
