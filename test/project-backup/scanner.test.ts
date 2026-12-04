import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { scanProjects } from '@main/project-backup/scanner'

let root: string

beforeAll(async () => {
  root = await fsp.mkdtemp(path.join(os.tmpdir(), 'pgit-scan-'))
  // projA：package.json 标志
  await fsp.mkdir(path.join(root, 'projA', 'src'), { recursive: true })
  await fsp.writeFile(path.join(root, 'projA', 'package.json'), '{}')
  await fsp.writeFile(path.join(root, 'projA', 'src', 'main.ts'), '')
  // projB：.git 目录 + pyproject.toml
  await fsp.mkdir(path.join(root, 'projB', '.git'), { recursive: true })
  await fsp.writeFile(path.join(root, 'projB', 'pyproject.toml'), '')
  // node_modules 里塞一个假 package.json，不应被发现
  await fsp.mkdir(path.join(root, 'projA', 'node_modules', 'fake'), { recursive: true })
  await fsp.writeFile(path.join(root, 'projA', 'node_modules', 'fake', 'package.json'), '{}')
  // 超出深度的项目（root/a/b/c/pkg）
  await fsp.mkdir(path.join(root, 'a', 'b', 'c', 'pkg'), { recursive: true })
  await fsp.writeFile(path.join(root, 'a', 'b', 'c', 'pkg', 'go.mod'), '')
  // 深度刚好在限制内的项目（root/a/b/pkg2）
  await fsp.mkdir(path.join(root, 'a', 'b', 'pkg2'), { recursive: true })
  await fsp.writeFile(path.join(root, 'a', 'b', 'pkg2', 'go.mod'), '')
})

afterAll(async () => {
  await fsp.rm(root, { recursive: true, force: true })
})

describe('scanProjects', () => {
  it('发现标志文件项目并带出 markers', async () => {
    const found = await scanProjects([root])
    const names = found.map((p) => p.name)
    expect(names).toContain('projA')
    expect(names).toContain('projB')
    const projA = found.find((p) => p.name === 'projA')!
    expect(projA.markers).toContain('package.json')
    expect(projA.hasGit).toBe(false)
    const projB = found.find((p) => p.name === 'projB')!
    expect(projB.hasGit).toBe(true)
    expect(projB.markers).toContain('.git')
  })

  it('不进 node_modules，也不进项目内部', async () => {
    const found = await scanProjects([root])
    expect(found.find((p) => p.name === 'fake')).toBeUndefined()
    // projA/src 里没有更深的重复条目
    expect(found.filter((p) => p.path.includes('projA')).length).toBe(1)
  })

  it('默认深度 3 以内的项目可见，更深的不扫', async () => {
    const found = await scanProjects([root])
    expect(found.find((p) => p.name === 'pkg2')).toBeDefined()
    expect(found.find((p) => p.name === 'pkg')).toBeUndefined()
  })

  it('不存在的目录安全跳过；路径去重', async () => {
    const found = await scanProjects([root, root, path.join(root, 'no-such-dir')])
    const names = found.map((p) => p.name)
    expect(names.filter((n) => n === 'projA').length).toBe(1)
  })

  it('父目录本身是项目时作为一条结果返回', async () => {
    const found = await scanProjects([path.join(root, 'projA')])
    expect(found).toHaveLength(1)
    expect(found[0].name).toBe('projA')
  })
})
