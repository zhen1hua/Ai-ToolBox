import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import {
  ProjectBackupError,
  backupProject,
  gitdirForProject,
  listVersions
} from '@main/project-backup/engine'

let tmp: string
let proj: string
let backupRoot: string
let gitdir: string

async function write(rel: string, content: string): Promise<void> {
  const full = path.join(proj, rel)
  await fsp.mkdir(path.dirname(full), { recursive: true })
  await fsp.writeFile(full, content)
}

beforeAll(async () => {
  tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'pgit-engine-'))
  proj = path.join(tmp, 'proj')
  backupRoot = path.join(tmp, 'backup')
  gitdir = gitdirForProject(backupRoot, 'proj')
  await fsp.mkdir(proj, { recursive: true })
  await fsp.mkdir(backupRoot, { recursive: true })
  await write('a.txt', 'hello\n')
  await write('src/b.py', 'print(1)\n')
})

afterAll(async () => {
  await fsp.rm(tmp, { recursive: true, force: true })
})

describe('backupProject · 基本流转', () => {
  it('首次备份提交全部文件', async () => {
    const outcome = await backupProject({ fs, dir: proj, gitdir })
    expect(outcome.status).toBe('committed')
    expect(outcome.commitId).toBeTruthy()
    expect(outcome.addedCount).toBe(2)
    expect(outcome.modifiedCount).toBe(0)
    expect(outcome.deletedCount).toBe(0)
    expect(outcome.message).toContain('自动备份')
  })

  it('无变更时跳过，不产生新提交', async () => {
    const before = await listVersions({ fs, gitdir })
    const outcome = await backupProject({ fs, dir: proj, gitdir })
    expect(outcome.status).toBe('skipped')
    const after = await listVersions({ fs, gitdir })
    expect(after.length).toBe(before.length)
  })

  it('修改/新增/删除混合变更统计正确', async () => {
    await fsp.writeFile(path.join(proj, 'a.txt'), 'hello2\n') // 修改
    await write('c.txt', 'new file\n') // 新增
    await fsp.unlink(path.join(proj, 'src', 'b.py')) // 删除
    const outcome = await backupProject({ fs, dir: proj, gitdir })
    expect(outcome.status).toBe('committed')
    expect(outcome.modifiedCount).toBe(1)
    expect(outcome.addedCount).toBe(1)
    expect(outcome.deletedCount).toBe(1)
    expect(outcome.message).toContain('新增 1')
  })

  it('版本时间线按新在前排列', async () => {
    const versions = await listVersions({ fs, gitdir })
    expect(versions).toHaveLength(2)
    expect(versions[0].timestamp).toBeGreaterThanOrEqual(versions[1].timestamp)
    expect(versions[0].message).toContain('新增 1')
    expect(versions[0].commitId).toBeTruthy()
  })

  it('自定义提交说明生效', async () => {
    await fsp.writeFile(path.join(proj, 'a.txt'), 'hello3\n')
    const outcome = await backupProject({ fs, dir: proj, gitdir, message: '手动说明' })
    expect(outcome.message).toBe('手动说明')
    const versions = await listVersions({ fs, gitdir })
    expect(versions[0].message).toBe('手动说明')
  })
})

describe('backupProject · 排除与大文件', () => {
  it('node_modules 与 .gitignore 命中的文件不进备份', async () => {
    await write('node_modules/junk.js', 'junk\n')
    await fsp.writeFile(path.join(proj, '.gitignore'), 'secret.txt\n')
    await write('secret.txt', 'key\n')
    await fsp.writeFile(path.join(proj, 'a.txt'), 'hello4\n') // 触发一次提交
    const outcome = await backupProject({ fs, dir: proj, gitdir })
    expect(outcome.status).toBe('committed')
    // a.txt 的修改计入；secret.txt 与 node_modules 被排除；
    // 新写入的 .gitignore 本身是项目文件，会作为新增进入备份。
    expect(outcome.modifiedCount).toBe(1)
    expect(outcome.addedCount).toBe(1)
    expect(outcome.skippedFiles).toEqual([])
  })

  it('超过单文件上限的文件被跳过并记录', async () => {
    await write('big.bin', 'x'.repeat(64))
    const outcome = await backupProject({ fs, dir: proj, gitdir, maxFileBytes: 16 })
    // 本轮唯一的变更就是 big.bin，被跳过后无东西可提交 → skipped，但要记录原因
    expect(outcome.status).toBe('skipped')
    expect(outcome.skippedFiles).toContain('big.bin')
    // 之后在普通文件上有变更时提交正常，big.bin 不进备份
    await fsp.writeFile(path.join(proj, 'a.txt'), 'hello4b\n')
    const committed = await backupProject({ fs, dir: proj, gitdir, maxFileBytes: 16 })
    expect(committed.status).toBe('committed')
    expect(committed.addedCount).toBe(0)
    expect(committed.skippedFiles).toContain('big.bin')
    // 后续备份里 big.bin 仍未提交，会持续被报告为跳过（不产生新提交）
    const again = await backupProject({ fs, dir: proj, gitdir, maxFileBytes: 16 })
    expect(again.status).toBe('skipped')
    expect(again.skippedFiles).toContain('big.bin')
  })
})

describe('backupProject · 错误与并发', () => {
  it('源项目不存在时抛 SOURCE_MISSING', async () => {
    await expect(
      backupProject({ fs, dir: path.join(tmp, 'no-such'), gitdir })
    ).rejects.toMatchObject({ code: 'SOURCE_MISSING' })
  })

  it('备份根目录不存在时抛 BACKUP_ROOT_MISSING', async () => {
    await expect(
      backupProject({ fs, dir: proj, gitdir: path.join(tmp, 'no-root', 'x.git') })
    ).rejects.toMatchObject({ code: 'BACKUP_ROOT_MISSING' })
  })

  it('同一项目并发备份第二个直接报 BUSY', async () => {
    await fsp.writeFile(path.join(proj, 'a.txt'), 'hello5\n')
    const first = backupProject({ fs, dir: proj, gitdir })
    await expect(backupProject({ fs, dir: proj, gitdir })).rejects.toMatchObject({ code: 'BUSY' })
    const outcome = await first
    expect(outcome.status).toBe('committed')
  })

  it('备份完成后锁释放，可以再次备份', async () => {
    await fsp.writeFile(path.join(proj, 'a.txt'), 'hello6\n')
    const outcome = await backupProject({ fs, dir: proj, gitdir })
    expect(outcome.status).toBe('committed')
  })

  it('错误类型是 ProjectBackupError', () => {
    const err = new ProjectBackupError('SOURCE_MISSING', 'x')
    expect(err).toBeInstanceOf(Error)
    expect(err.code).toBe('SOURCE_MISSING')
  })
})
