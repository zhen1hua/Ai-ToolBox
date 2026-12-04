import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import git from 'isomorphic-git'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import {
  diffFileLines,
  diffSingleFile,
  diffVersions,
  listTreeFiles,
  readBlobText,
  type DiffLineRow
} from '@main/project-backup/diff'

let tmp: string
let dir: string
let gitdir: string
let commit1 = ''
let commit2 = ''

async function write(rel: string, content: string): Promise<void> {
  const full = path.join(dir, rel)
  await fsp.mkdir(path.dirname(full), { recursive: true })
  await fsp.writeFile(full, content)
}

async function commitAll(message: string): Promise<string> {
  const matrix = (await git.statusMatrix({ fs, dir, gitdir })) as [string, number, number, number][]
  for (const [filepath, head, workdir, stage] of matrix) {
    if (workdir === 0) {
      if (head === 1) await git.remove({ fs, dir, gitdir, filepath })
    } else if (!(head === 1 && workdir === 1 && stage === 1)) {
      await git.add({ fs, dir, gitdir, filepath })
    }
  }
  return git.commit({ fs, dir, gitdir, message, author: { name: 't', email: 't@t' } })
}

beforeAll(async () => {
  tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'pgit-diff-'))
  dir = path.join(tmp, 'proj')
  gitdir = path.join(tmp, 'backup.git')
  await fsp.mkdir(dir, { recursive: true })
  await git.init({ fs, dir, gitdir, bare: true, defaultBranch: 'main' })

  await write('a.txt', 'line1\nline2\nline3\n')
  await write('src/b.py', 'print(1)\nprint(2)\n')
  commit1 = await commitAll('v1')

  await write('a.txt', 'line1\nline2-changed\nline3\nline4\n') // 修改 + 追加
  await write('new.txt', 'hello\nworld\n') // 新增
  await fsp.unlink(path.join(dir, 'src', 'b.py')) // 删除
  commit2 = await commitAll('v2')
})

afterAll(async () => {
  await fsp.rm(tmp, { recursive: true, force: true })
})

describe('diffFileLines', () => {
  it('相同文本全部是 context', () => {
    const rows = diffFileLines('a\nb\n', 'a\nb\n')
    expect(rows.every((r) => r.type === 'context')).toBe(true)
    expect(rows.map((r) => r.text)).toEqual(['a', 'b'])
  })

  it('识别修改、追加与删除', () => {
    const rows = diffFileLines('a\nb\nc\nd\n', 'a\nX\nc\nd\ne\n')
    const adds = rows.filter((r) => r.type === 'add').map((r) => r.text)
    const dels = rows.filter((r) => r.type === 'del').map((r) => r.text)
    expect(adds).toEqual(['X', 'e'])
    expect(dels).toEqual(['b'])
    // 顺序保持原文本走向：a 在最前
    expect(rows[0]).toMatchObject({ type: 'context', text: 'a' })
  })

  it('空文本与全删', () => {
    expect(diffFileLines('', 'x\n')).toEqual([{ type: 'add', text: 'x' }])
    expect(diffFileLines('x\n', '')).toEqual([{ type: 'del', text: 'x' }])
    expect(diffFileLines('', '')).toEqual([])
  })

  it('超过行数上限时退化为整删整增', () => {
    const big = Array.from({ length: 9000 }, (_, i) => `old-${i}`).join('\n')
    const rows = diffFileLines(big, big.replace('old-0', 'new-0'))
    expect(rows.every((r) => r.type !== 'context')).toBe(true)
    expect(rows.filter((r) => r.type === 'del').length).toBe(9000)
  })
})

describe('diffVersions · 真实 git 仓库', () => {
  it('文件清单与状态正确，删除文件有删除行数', async () => {
    const result = await diffVersions({ fs, gitdir, fromCommit: commit1, toCommit: commit2 })
    const byPath = new Map(result.files.map((f) => [f.path, f]))

    const a = byPath.get('a.txt')
    expect(a?.status).toBe('modified')
    expect(a?.additions).toBe(2) // line2-changed + line4
    expect(a?.deletions).toBe(1) // line2

    const b = byPath.get('src/b.py')
    expect(b?.status).toBe('deleted')
    expect(b?.deletions).toBe(2)

    const n = byPath.get('new.txt')
    expect(n?.status).toBe('added')
    expect(n?.additions).toBe(2)

    expect(result.files.length).toBe(3)
  })

  it('树展开覆盖子目录', async () => {
    const tree = await listTreeFiles({ fs, gitdir, oid: commit1 })
    expect([...tree.keys()].sort()).toEqual(['a.txt', 'src/b.py'])
  })

  it('单文件行级 diff 内容正确', async () => {
    const { rows, tooLarge } = await diffSingleFile({
      fs, gitdir, fromCommit: commit1, toCommit: commit2, filepath: 'a.txt'
    })
    expect(tooLarge).toBe(false)
    const adds = rows.filter((r: DiffLineRow) => r.type === 'add').map((r) => r.text)
    expect(adds).toContain('line2-changed')
    expect(adds).toContain('line4')
  })

  it('超过字节上限的文件标记 tooLarge', async () => {
    const result = await diffVersions({
      fs, gitdir, fromCommit: commit1, toCommit: commit2, maxBytes: 4
    })
    expect(result.files.every((f) => f.tooLarge)).toBe(true)
    const blob = await readBlobText({
      fs, gitdir, oid: (await listTreeFiles({ fs, gitdir, oid: commit2 })).get('a.txt')!, maxBytes: 4
    })
    expect(blob).toBeNull()
  })
})
