/**
 * 项目扫描器：把用户指定的父目录走一遍，找出里面的代码项目。
 *
 * 识别靠「标志文件」：package.json、pyproject.toml、.git 等（见 MARKERS）。
 * 一个目录一旦被认定为项目就不再往深处走 —— 避免把 monorepo 里的
 * 子包也单独列一遍；用户需要子项目时可以把它加进 watchDirs 单独扫。
 */

import fsp from 'node:fs/promises'
import path from 'node:path'

import type { DiscoveredProject } from './types'

/** 命中任意一个即认定为项目。 */
export const PROJECT_MARKERS = [
  'package.json',
  'pyproject.toml',
  'setup.py',
  'requirements.txt',
  'Cargo.toml',
  'go.mod',
  'pom.xml',
  'build.gradle',
  'composer.json',
  'Gemfile',
  'pubspec.yaml',
  'CMakeLists.txt',
  'mix.exs',
  '.gitignore'
]

/** 是 git 仓库的标志（目录）。 */
const GIT_DIR = '.git'

/** 走目录树时跳过的目录名（纯噪音，里面不会有独立项目）。 */
const SKIP_DIR_NAMES = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  'out',
  'target',
  '.venv',
  'venv',
  '__pycache__',
  '.cache',
  'coverage',
  '$RECYCLE.BIN',
  'System Volume Information'
])

/** 单次扫描的上限，防止扫到磁盘根时跑飞。 */
const MAX_RESULTS = 200
const MAX_DEPTH = 3

export interface ScanOptions {
  maxDepth?: number
  maxResults?: number
}

export interface ScanProgress {
  scannedDirs: number
  found: DiscoveredProject[]
}

async function dirExists(p: string): Promise<boolean> {
  try {
    const stat = await fsp.stat(p)
    return stat.isDirectory()
  } catch {
    return false
  }
}

/**
 * 扫描多个父目录，返回发现的项目列表（路径去重）。
 * 父目录本身如果是项目，也会作为一条结果返回。
 */
export async function scanProjects(rootDirs: string[], options: ScanOptions = {}): Promise<DiscoveredProject[]> {
  const maxDepth = options.maxDepth ?? MAX_DEPTH
  const maxResults = options.maxResults ?? MAX_RESULTS
  const seen = new Set<string>()
  const found: DiscoveredProject[] = []

  async function walk(dir: string, depth: number): Promise<void> {
    if (found.length >= maxResults) return

    // 标志检测：.git 单独判（是目录），其余按文件判。
    const markers: string[] = []
    let hasGit = false

    for (const marker of [...PROJECT_MARKERS, GIT_DIR]) {
      let hit = false
      try {
        const stat = await fsp.stat(path.join(dir, marker))
        hit = marker === GIT_DIR ? stat.isDirectory() : stat.isFile()
      } catch {
        hit = false
      }
      if (hit) {
        if (marker === GIT_DIR) hasGit = true
        else markers.push(marker)
      }
    }

    const isProject = markers.length > 0 || hasGit
    if (isProject) {
      const normalized = path.resolve(dir)
      if (!seen.has(normalized.toLowerCase())) {
        seen.add(normalized.toLowerCase())
        found.push({
          path: normalized,
          name: path.basename(normalized),
          markers: hasGit ? [...markers, GIT_DIR] : markers,
          hasGit
        })
      }
      return // 项目内部不再往下扫
    }

    if (depth >= maxDepth) return

    // 只在需要继续下钻时才读目录列表。
    let entries: import('node:fs').Dirent[]
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (found.length >= maxResults) return
      if (!entry.isDirectory()) continue
      if (entry.name.startsWith('.') || SKIP_DIR_NAMES.has(entry.name)) continue
      const child = path.join(dir, entry.name)
      if (await dirExists(child)) {
        await walk(child, depth + 1)
      }
    }
  }

  for (const root of rootDirs) {
    if (found.length >= maxResults) break
    if (!(await dirExists(root))) continue
    await walk(path.resolve(root), 0)
  }

  return found
}
