/**
 * 备份前预检：能不能认出「同一个项目的旧备份仓」。
 *
 * 核心场景是改名：AI-Gist → Ai-ToolBox 之后，`ai-gist-backup` 和新要建的
 * `Ai-ToolBox-backup` 在字符上毫无关系，只能靠内容（包名 + 根目录重合度）认。
 */

import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { isNameRelated, precheckProject, scoreRepoSimilarity } from '@main/project-backup/precheck'
import { parseGithubRemote } from '@main/project-backup/project-git'

let tmp: string
let projA: string

interface RemoteRepo {
  entries: string[]
  packageName?: string
  sizeKb?: number
  updatedAt?: string
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status })
}

/** 一个够用的假 GitHub：列表、单仓库概要、contents 目录与 package.json。 */
function fakeGithub(remote: Record<string, RemoteRepo>) {
  const calls: string[] = []
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input))
    const pathname = decodeURIComponent(url.pathname)
    calls.push(pathname)

    if (pathname === '/user/repos') {
      return json(
        Object.entries(remote).map(([fullName, repo]) => ({
          full_name: fullName,
          name: fullName.split('/')[1],
          size: repo.sizeKb ?? 12,
          updated_at: repo.updatedAt ?? '2026-12-01T00:00:00Z',
          private: true as const
        }))
      )
    }

    const match = pathname.match(/^\/repos\/([^/]+\/[^/]+)(\/contents(?:\/(.*))?)?$/)
    if (match) {
      const fullName = match[1]
      const repo = remote[fullName]
      if (!repo) return json({ message: 'Not Found' }, 404)
      const summary = {
        full_name: fullName,
        name: fullName.split('/')[1],
        size: repo.sizeKb ?? 12,
        updated_at: repo.updatedAt ?? '2026-12-01T00:00:00Z',
        private: true as const
      }
      if (!match[2]) return json(summary)
      const file = match[3]
      if (!file) return json(repo.entries.map((name) => ({ name, type: 'file' })))
      if (file === 'package.json' && repo.packageName) {
        return json({
          content: Buffer.from(JSON.stringify({ name: repo.packageName })).toString('base64'),
          encoding: 'base64'
        })
      }
      return json({ message: 'Not Found' }, 404)
    }

    return json({ message: 'unexpected ' + pathname }, 500)
  }) as unknown as typeof fetch
  return { fetchImpl, calls }
}

beforeAll(async () => {
  tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'pgit-precheck-'))
  projA = path.join(tmp, 'Ai-ToolBox')
  await fsp.mkdir(path.join(projA, 'src'), { recursive: true })
  await fsp.mkdir(path.join(projA, 'test'), { recursive: true })
  await fsp.mkdir(path.join(projA, 'docs'), { recursive: true })
  await fsp.mkdir(path.join(projA, '.git'), { recursive: true })
  await fsp.writeFile(
    path.join(projA, 'package.json'),
    JSON.stringify({ name: 'ai-toolbox', version: '3.2.3' }),
    'utf8'
  )
  await fsp.writeFile(path.join(projA, 'README.md'), '# toolbox\n', 'utf8')
  await fsp.writeFile(path.join(projA, 'tsconfig.json'), '{}', 'utf8')
  await fsp.writeFile(
    path.join(projA, '.git', 'config'),
    '[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = git@github.com:zhen1hua/Ai-ToolBox.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n',
    'utf8'
  )
  await fsp.writeFile(path.join(projA, '.git', 'HEAD'), 'ref: refs/heads/feature/backup-file-sync\n', 'utf8')
})

afterAll(async () => {
  await fsp.rm(tmp, { recursive: true, force: true })
})

describe('remote 地址解析', () => {
  it('认得 https / ssh / 带用户名三种写法', () => {
    expect(parseGithubRemote('https://github.com/zhen1hua/Ai-ToolBox.git')).toBe('zhen1hua/Ai-ToolBox')
    expect(parseGithubRemote('https://github.com/zhen1hua/Ai-ToolBox')).toBe('zhen1hua/Ai-ToolBox')
    expect(parseGithubRemote('git@github.com:zhen1hua/Ai-ToolBox.git')).toBe('zhen1hua/Ai-ToolBox')
    expect(parseGithubRemote('ssh://git@github.com/zhen1hua/Ai-ToolBox.git')).toBe('zhen1hua/Ai-ToolBox')
  })

  it('非 GitHub 地址返回 null，不会误判', () => {
    expect(parseGithubRemote('https://gitee.com/foo/bar.git')).toBeNull()
    expect(parseGithubRemote('')).toBeNull()
  })
})

describe('名字相关性', () => {
  it('去掉 -backup 后互相包含才算相关', () => {
    expect(isNameRelated('ai-toolbox-backup', 'Ai-ToolBox-backup')).toBe(true)
    expect(isNameRelated('ai-toolbox-backup-old', 'Ai-ToolBox-backup')).toBe(true)
    // 改名场景：字符上没关系，只能靠内容认
    expect(isNameRelated('ai-gist-backup', 'Ai-ToolBox-backup')).toBe(false)
  })
})

describe('内容相似度', () => {
  it('包名相同 + 根目录高度重合 → 接近满分', () => {
    const { score, reasons } = scoreRepoSimilarity(
      { entries: ['package.json', 'src', 'test', 'docs', 'README.md'], packageName: 'ai-toolbox' },
      { entries: ['package.json', 'src', 'test', 'docs', 'README.md'], packageName: 'ai-toolbox' }
    )
    expect(score).toBeGreaterThanOrEqual(90)
    expect(reasons.join()).toContain('ai-toolbox')
  })

  it('只有一两个通用目录重合不算像', () => {
    const { score } = scoreRepoSimilarity(
      { entries: ['package.json', 'src', 'test', 'docs'], packageName: 'ai-toolbox' },
      { entries: ['src', 'test', 'lib', 'bin'], packageName: 'other-thing' }
    )
    expect(score).toBeLessThan(45)
  })
})

describe('预检整体', () => {
  it('改名前的旧备份仓：名字毫无关系，靠包名与目录认出来', async () => {
    const { fetchImpl } = fakeGithub({
      'alice/ai-gist-backup': {
        entries: ['package.json', 'src', 'test', 'docs', 'README.md', 'tsconfig.json'],
        packageName: 'ai-toolbox',
        updatedAt: '2026-11-20T10:00:00Z'
      },
      'alice/unrelated-tool-backup': {
        entries: ['index.js', 'lib'],
        packageName: 'unrelated-tool'
      }
    })

    const result = await precheckProject({
      dir: projA,
      name: 'Ai-ToolBox',
      token: 'fake',
      owner: 'alice',
      fetchImpl
    })

    expect(result.repoName).toBe('Ai-ToolBox-backup')
    expect(result.exists).toBe(false)
    // 项目自身的 origin 被读出来，界面可以告诉用户「源码仓库在这里」
    expect(result.git.originFullName).toBe('zhen1hua/Ai-ToolBox')
    expect(result.git.branch).toBe('feature/backup-file-sync')

    const hit = result.candidates.find((c) => c.fullName === 'alice/ai-gist-backup')
    expect(hit).toBeTruthy()
    expect(hit!.similarity).toBeGreaterThanOrEqual(60)
    expect(hit!.reasons.join()).toContain('ai-toolbox')

    // 内容完全不相关的备份仓不该混进候选
    expect(result.candidates.some((c) => c.fullName === 'alice/unrelated-tool-backup')).toBe(false)
  })

  it('目标仓名已存在时带回更新时间与大小', async () => {
    const { fetchImpl } = fakeGithub({
      'alice/Ai-ToolBox-backup': {
        entries: ['package.json', 'src'],
        packageName: 'ai-toolbox',
        sizeKb: 4321,
        updatedAt: '2026-12-03T18:20:00Z'
      }
    })
    const result = await precheckProject({
      dir: projA,
      name: 'Ai-ToolBox',
      token: 'fake',
      owner: 'alice',
      fetchImpl
    })
    expect(result.exists).toBe(true)
    expect(result.existing?.fullName).toBe('alice/Ai-ToolBox-backup')
    expect(result.existing?.sizeKb).toBe(4321)
    expect(result.existing?.updatedAt).toBe('2026-12-03T18:20:00Z')
  })

  it('名字相近但内容不像：仍列出来，但分数低、标成名字提示', async () => {
    const { fetchImpl } = fakeGithub({
      'alice/ai-toolbox-backup-old': {
        entries: ['main.py', 'requirements.txt'],
        packageName: undefined
      }
    })
    const result = await precheckProject({
      dir: projA,
      name: 'Ai-ToolBox',
      token: 'fake',
      owner: 'alice',
      fetchImpl
    })
    const hit = result.candidates.find((c) => c.fullName === 'alice/ai-toolbox-backup-old')
    expect(hit).toBeTruthy()
    expect(hit!.nameHint).toBe(true)
    expect(hit!.similarity).toBeLessThan(45)
  })

  it('没有 origin 的项目也能正常预检（originFullName 为 null）', async () => {
    const plain = path.join(tmp, 'plain-project')
    await fsp.mkdir(plain, { recursive: true })
    await fsp.writeFile(path.join(plain, 'main.py'), 'print(1)\n', 'utf8')

    const { fetchImpl } = fakeGithub({})
    const result = await precheckProject({
      dir: plain,
      name: 'plain-project',
      token: 'fake',
      owner: 'alice',
      fetchImpl
    })
    expect(result.git.isRepo).toBe(false)
    expect(result.git.originFullName).toBeNull()
    expect(result.repoName).toBe('plain-project-backup')
    expect(result.candidates).toHaveLength(0)
  })
})

describe('GitHub 查不动时的降级', () => {
  it('Token 失效：仍然返回本机结论，并说明没查成', async () => {
    const broken = (async () => json({ message: 'Bad credentials' }, 401)) as unknown as typeof fetch
    const result = await precheckProject({
      dir: projA,
      name: 'alpha',
      token: 'bad',
      owner: 'alice',
      fetchImpl: broken
    })

    // 本机结论照样有：仓名、根目录、包名都是本地读的
    expect(result.repoName).toBe('alpha-backup')
    expect(result.localEntries.length).toBeGreaterThan(0)
    expect(result.localPackageName).toBeTruthy()
    // GitHub 侧明确标成「没查成」，而不是「确实没有」
    expect(result.githubError).toMatch(/Token/)
    expect(result.candidates).toHaveLength(0)
    expect(result.exists).toBe(false)
    expect(result.scanned).toBe(0)
    // 整段失败时不叠加次级提示，避免信息打架
    expect(result.warning).toBeNull()
  })

  it('断网：降级原因带上「连不上」', async () => {
    const offline = (async () => {
      throw new Error('fetch failed')
    }) as unknown as typeof fetch
    const result = await precheckProject({
      dir: projA,
      name: 'alpha',
      token: 'whatever',
      owner: 'alice',
      fetchImpl: offline
    })
    expect(result.githubError).toMatch(/连不上 GitHub/)
    expect(result.repoName).toBe('alpha-backup')
  })
})

/**
 * 真机数据暴露的问题：本地目录是「脏」的（构建日志、临时目录、调试脚本），
 * 而远端仓库是干净的历史快照，包名又因为改名而对不上。
 * 老算法在这种情况下只给 20 分，改名 + 仓名无关的旧备份仓会被直接漏掉。
 */
describe('脏目录 + 改名：内容比对仍要认得出', () => {
  let dirty: string

  beforeAll(async () => {
    dirty = path.join(tmp, 'dirty-project')
    for (const dir of [
      'src',
      'test',
      'docs',
      'config',
      'resources',
      'scripts',
      'dist',
      'tmp',
      'tmp2',
      '_shots',
      'build-esbuild-test',
      'build-esbuild-cli-test',
      'build-esbuild-cmd-test',
      'build-esbuild-detached',
      'build-esbuild-exec-test',
      'build-esbuild-subset'
    ]) {
      await fsp.mkdir(path.join(dirty, dir), { recursive: true })
    }
    for (const file of [
      'package.json',
      'README.md',
      'LICENSE',
      'tsconfig.json',
      'yarn.lock',
      '.gitignore',
      '.github',
      '.nvmrc',
      'build.log',
      'pack.log',
      'tmp-cdp.js',
      '.patch_bridge.py',
      '.patch_main.py',
      'node_modules.stale-bak'
    ]) {
      await fsp.writeFile(path.join(dirty, file), 'x\n', 'utf8')
    }
    await fsp.writeFile(path.join(dirty, 'package.json'), JSON.stringify({ name: 'xiaoma-guohe' }), 'utf8')
  })

  it('远端还是旧包名、仓名完全无关，也能靠根目录重合认出来', async () => {
    const { fetchImpl } = fakeGithub({
      // 仓名既不带 -backup 后缀，也和目标仓名毫无关系
      'alice/legacy-snapshot-2024': {
        entries: [
          'package.json',
          'README.md',
          'LICENSE',
          'tsconfig.json',
          'yarn.lock',
          '.gitignore',
          '.github',
          '.nvmrc',
          'src',
          'test',
          'docs',
          'config',
          'resources',
          'scripts'
        ],
        packageName: 'ai-gist', // 改名前的旧包名
        updatedAt: '2026-10-01T00:00:00Z'
      },
      // 同账号下另一个小工具：结构像但条目很少，不该被当成同一个项目
      'alice/probe-script': {
        entries: ['README.md', 'package.json', 'src', 'scripts'],
        packageName: 'probe-script',
        updatedAt: '2026-10-06T00:00:00Z'
      }
    })

    const result = await precheckProject({
      dir: dirty,
      name: 'Ai-ToolBox',
      token: 'fake',
      owner: 'alice',
      fetchImpl
    })

    const hit = result.candidates.find((c) => c.fullName === 'alice/legacy-snapshot-2024')
    expect(hit).toBeTruthy()
    expect(hit!.similarity).toBeGreaterThanOrEqual(45)
    expect(hit!.nameHint).toBe(false)
    expect(hit!.reasons.join()).toMatch(/重合/)

    // 不相关的同名结构小仓库不能被混进来
    expect(result.candidates.some((c) => c.fullName === 'alice/probe-script')).toBe(false)
  })

  it('本地噪音条目不参与比对（点文件要保留，构建产物要排除）', async () => {
    const result = await precheckProject({
      dir: dirty,
      name: 'Ai-ToolBox',
      token: 'fake',
      owner: 'alice',
      fetchImpl: fakeGithub({}).fetchImpl
    })
    expect(result.localEntries).toContain('.gitignore')
    expect(result.localEntries).not.toContain('build.log')
    expect(result.localEntries).not.toContain('pack.log')
    expect(result.localEntries).not.toContain('dist')
  })
})
