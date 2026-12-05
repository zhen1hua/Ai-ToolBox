import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { ProjectBackupConfigStore } from '@main/project-backup/config'
import { ProjectBackupService } from '@main/project-backup/service'

let tmp: string
let projA: string
let projB: string
let service: ProjectBackupService

async function write(base: string, rel: string, content: string): Promise<void> {
  const full = path.join(base, rel)
  await fsp.mkdir(path.dirname(full), { recursive: true })
  await fsp.writeFile(full, content)
}

/** 加入备份并立刻确认备份名（首次备份前必须起名）。 */
async function addNamed(svc: ProjectBackupService, projectPath: string): Promise<void> {
  await svc.addProject(projectPath)
  await svc.renameProject(projectPath, path.basename(projectPath))
}

beforeAll(async () => {
  tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'pgit-svc-'))
  projA = path.join(tmp, 'a', 'projA')
  projB = path.join(tmp, 'b', 'other', 'projA') // 与 projA 同名，测改名消歧
  await fsp.mkdir(projA, { recursive: true })
  await fsp.mkdir(projB, { recursive: true })
  await write(projA, 'a.txt', 'hello\n')
  await write(projB, 'a.txt', 'world\n')
  await fsp.writeFile(path.join(tmp, 'config.json'), '{}')
  service = new ProjectBackupService(
    new ProjectBackupConfigStore({ configPath: path.join(tmp, 'config.json') }),
    undefined,
    { internalRoot: path.join(tmp, 'internal'), pushRetryBaseDelayMs: 1 }
  )
  await service.setBackupRoot(path.join(tmp, 'backup'))
  await addNamed(service, projA)
  await addNamed(service, projB)
})

afterAll(async () => {
  await fsp.rm(tmp, { recursive: true, force: true })
})

describe('ProjectBackupService · 配置', () => {
  it('addProject 去重；同名项目分配不同仓库名', async () => {
    await addNamed(service, projA) // 重复添加应被忽略
    const config = await service.getConfig()
    expect(config.projects).toHaveLength(2)
    const a = config.projects.find((p) => p.path === projA)!
    const b = config.projects.find((p) => p.path === projB)!
    // 同名不同路径 → 带哈希后缀消歧
    // @ts-expect-error 私有方法测试
    expect(service.repoNameFor(config.projects, a)).not.toBe(
      // @ts-expect-error 私有方法测试
      service.repoNameFor(config.projects, b)
    )
    // @ts-expect-error 私有方法测试
    expect(service.repoNameFor(config.projects, b)).toMatch(/^projA-/)
  })

  it('setCustomRules 经 save/load 持久化', async () => {
    await service.setCustomRules(projA, '*.log\n!keep.log\n')
    const config = await service.getConfig()
    expect(config.projects.find((p) => p.path === projA)?.customRulesText).toBe('*.log\n!keep.log\n')
  })
})

describe('ProjectBackupService · 备份与版本', () => {
  it('backupNow 提交并可从 overview 读出', async () => {
    const outcome = await service.backupNow(projA)
    expect(outcome.status).toBe('committed')
    expect(outcome.addedCount).toBe(1)
    const overview = await service.getOverview()
    const itemA = overview.projects.find((p) => p.path === projA)!
    expect(itemA.versionCount).toBe(1)
    expect(itemA.lastBackupAt).not.toBeNull()
    expect(itemA.lastMessage).toContain('自动备份')
    expect(itemA.customRulesText).toBe('*.log\n!keep.log\n')
  })

  it('listVersions 与 diffVersions / diffFile', async () => {
    await fsp.writeFile(path.join(projA, 'a.txt'), 'hello2\nmore\n')
    await write(projA, 'b.txt', 'new file\n')
    const outcome = await service.backupNow(projA)
    expect(outcome.status).toBe('committed')

    const versions = await service.listVersions(projA)
    expect(versions).toHaveLength(2)

    const diff = await service.diffVersions(projA, versions[1].commitId, versions[0].commitId)
    const byPath = new Map(diff.files.map((f) => [f.path, f]))
    expect(byPath.get('a.txt')?.status).toBe('modified')
    expect(byPath.get('b.txt')?.status).toBe('added')

    const fileDiff = await service.diffFile(projA, versions[1].commitId, versions[0].commitId, 'b.txt')
    expect(fileDiff.tooLarge).toBe(false)
    expect(fileDiff.rows.map((r) => r.text)).toEqual(['new file'])
  })

  it('自定义排除规则在备份时生效', async () => {
    await write(projA, 'junk.log', 'noise\n')
    await fsp.writeFile(path.join(projA, 'a.txt'), 'hello3\n')
    const outcome = await service.backupNow(projA)
    expect(outcome.status).toBe('committed')
    // junk.log 被 *.log 规则排除，只统计 a.txt 的修改
    expect(outcome.addedCount).toBe(0)
    expect(outcome.modifiedCount).toBe(1)
  })

  it('backupNow 对未添加的项目报错', async () => {
    await expect(service.backupNow(path.join(tmp, 'nope'))).rejects.toThrow()
  })

  it('removeProject 后 overview 里不再出现', async () => {
    await service.removeProject(projB)
    const overview = await service.getOverview()
    expect(overview.projects.find((p) => p.path === projB)).toBeUndefined()
  })
})
