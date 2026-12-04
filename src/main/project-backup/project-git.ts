/**
 * 读取源项目自身的 git 信息与根目录特征。
 *
 * 全部是只读操作：只读 `.git/config` 与根目录条目，不碰工作区、不调用 git 命令。
 * 用途是备份前预检——判断「这个项目在 GitHub 上是不是已经有仓库了」。
 */

import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { isNoiseEntry } from './ignore'

export interface ProjectGitInfo {
  /** 是否为 git 仓库（存在 .git）。 */
  isRepo: boolean
  /** origin 的原始 URL（没有则为 null）。 */
  originUrl: string | null
  /** origin 解析出的 GitHub `owner/repo`（非 GitHub 或解析失败时为 null）。 */
  originFullName: string | null
  /** 当前分支名（detached 时为空串）。 */
  branch: string
}

/** 从各种写法的 remote URL 里解析出 GitHub `owner/repo`。 */
export function parseGithubRemote(url: string): string | null {
  const trimmed = url.trim()
  // https://github.com/owner/repo.git  /  http://...  /  https://user@github.com/owner/repo
  const https = trimmed.match(/^https?:\/\/(?:[^@/]+@)?github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/i)
  if (https) return `${https[1]}/${https[2]}`
  // git@github.com:owner/repo.git  /  ssh://git@github.com/owner/repo.git
  const ssh = trimmed.match(/^(?:ssh:\/\/)?git@github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?\/?$/i)
  if (ssh) return `${ssh[1]}/${ssh[2]}`
  return null
}

/**
 * 读 `.git/config` 里的 origin。
 *
 * 直接读文件而不是调 git：预检要在「用户还没决定要不要备份」的时候跑，
 * 这时候不该启动子进程，也不该依赖机器上装了 git。
 */
export function readGitOrigin(dir: string): { url: string | null; fullName: string | null } {
  const configPath = path.join(dir, '.git', 'config')
  let text = ''
  try {
    text = fs.readFileSync(configPath, 'utf8')
  } catch {
    return { url: null, fullName: null }
  }
  // 只取 [remote "origin"] 这一段
  const section = text.match(/\[remote\s+"origin"\]([\s\S]*?)(?=\n\s*\[|$)/)
  if (!section) return { url: null, fullName: null }
  const urlMatch = section[1].match(/^\s*url\s*=\s*(.+)$/m)
  if (!urlMatch) return { url: null, fullName: null }
  const url = urlMatch[1].trim()
  return { url, fullName: parseGithubRemote(url) }
}

/** 读当前分支（`.git/HEAD` 形如 `ref: refs/heads/main`）。 */
export function readCurrentBranch(dir: string): string {
  try {
    const head = fs.readFileSync(path.join(dir, '.git', 'HEAD'), 'utf8').trim()
    const match = head.match(/^ref:\s*refs\/heads\/(.+)$/)
    return match ? match[1].trim() : ''
  } catch {
    return ''
  }
}

export function readProjectGit(dir: string): ProjectGitInfo {
  const isRepo = fs.existsSync(path.join(dir, '.git'))
  const { url, fullName } = readGitOrigin(dir)
  return {
    isRepo,
    originUrl: url,
    originFullName: fullName,
    branch: isRepo ? readCurrentBranch(dir) : ''
  }
}

/**
 * 根目录条目名（目录与文件都算），已去掉噪音条目。
 *
 * 注意：**点开头的条目要保留**（`.github` / `.gitignore` / `.yarnrc.yml` 这类），
 * 它们也是项目长相的一部分，而远端仓库列表里同样带着它们。
 * 早期版本把所有点条目一律丢掉，导致本地和远端两边口径不一致，
 * 真的同一个仓库也只能算出很低的重合度。
 */
export async function readRootEntries(dir: string): Promise<string[]> {
  let entries: fs.Dirent[]
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true })
  } catch {
    return []
  }
  return entries
    .map((entry) => entry.name)
    .filter((name) => !isNoiseEntry(name))
    .sort()
}

/** 读本地 package.json 的 name（用于判断「是不是同一个项目」）。 */
export async function readPackageName(dir: string): Promise<string | null> {
  try {
    const raw = await fsp.readFile(path.join(dir, 'package.json'), 'utf8')
    const parsed = JSON.parse(raw) as { name?: unknown }
    return typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name.trim() : null
  } catch {
    return null
  }
}
