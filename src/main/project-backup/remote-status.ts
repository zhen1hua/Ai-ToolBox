/**
 * 只读检查「项目在 GitHub 上有没有比我更新的提交」。
 *
 * 明确不做 `git fetch`：
 * - fetch 会写 `.git/FETCH_HEAD`、`refs/remotes/*`，属于对用户仓库的写操作；
 * - 需要机器上装了系统 git 才能复用已有凭据。
 * 只想知道「落后几个提交」，走 GitHub API 一次 compare 就够，且零副作用。
 *
 * 全部只读：本地只读 `.git`（HEAD / 分支 / config），远端只发 GET。
 *
 * 一个项目可能挂多个远端（origin 指原作者、backup 指自己的备份仓），
 * 所以会按「origin 优先」逐个试，谁有当前分支就用谁——只看 origin 会在
 * fork/上游场景下得出「远端没有这个分支」的错误结论。
 */

import fs from 'node:fs'
import path from 'node:path'

import git from 'isomorphic-git'

import {
  GithubError,
  compareCommits,
  getBranchHead,
  getDefaultBranch,
  type CompareResult,
  type GithubFetch,
  type GithubCommitInfo
} from './github'
import { readGitRemotes, type GitRemote } from './project-git'

export type RemoteStatusReason =
  | 'no-git'
  | 'no-remote'
  | 'not-github'
  | 'empty-repo'
  | 'no-branch'
  | 'need-token'
  | 'error'

export interface RemoteStatus {
  /** 项目路径（回传给渲染层对应到行）。 */
  path: string
  /** 是否真的查到了结果（false 时看 reason/message）。 */
  checked: boolean
  /** 没查成的原因分类。 */
  reason?: RemoteStatusReason
  /** 人话说明，可直接显示。 */
  message?: string
  /** 实际查询用的 remote 名（origin / backup）。 */
  remoteName?: string
  /** 该 remote 的 `owner/repo`。 */
  remote?: string
  /** 本地当前分支（detached 时为空）。 */
  branch?: string
  /** 实际比较的远端分支名。 */
  remoteBranch?: string
  /** 本地 HEAD 的 commit id。 */
  localSha?: string
  /** 远端分支最新 commit id。 */
  remoteSha?: string
  /** 我需要推上去的提交数；算不出来为 null。 */
  aheadBy?: number | null
  /** 远端有、我本地没有的提交数（需要拉下来）；算不出来为 null。 */
  behindBy?: number | null
  /** 本地与远端指向同一个提交。 */
  upToDate?: boolean
  /** 远端最新提交摘要，用来判断这波更新值不值得拉。 */
  latestCommit?: GithubCommitInfo
  /** 检查时间（毫秒时间戳）。 */
  checkedAt: number
}

/** 读本地 HEAD：当前分支名与 commit id。空仓库/损坏返回 null。 */
async function readLocalHead(dir: string): Promise<{ branch: string; sha: string } | null> {
  try {
    const branch = (await git.currentBranch({ fs, dir, fullname: false })) ?? ''
    const sha = await git.resolveRef({ fs, dir, ref: 'HEAD' })
    return sha ? { branch, sha } : null
  } catch {
    return null
  }
}

export interface CheckRemoteStatusOptions {
  dir: string
  /** GitHub Token；为空则匿名请求（只能读公开仓库）。 */
  token?: string
  fetchImpl?: GithubFetch
  /** 供测试覆盖「现在几点」。 */
  now?: () => number
}

export async function checkRemoteStatus(options: CheckRemoteStatusOptions): Promise<RemoteStatus> {
  const now = options.now ?? (() => Date.now())
  const checkedAt = now()
  const dir = options.dir
  const token = options.token ?? ''
  const fetchImpl = options.fetchImpl ?? fetch
  const base: RemoteStatus = { path: dir, checked: false, checkedAt }

  if (!fs.existsSync(path.join(dir, '.git'))) {
    return { ...base, reason: 'no-git', message: '不是 git 仓库，无法检查远端更新' }
  }

  const remotes = readGitRemotes(dir)
  if (remotes.length === 0) {
    return { ...base, reason: 'no-remote', message: '没有配置 git 远端，无法检查更新' }
  }
  const githubRemotes = remotes.filter((remote): remote is GitRemote & { fullName: string } =>
    Boolean(remote.fullName)
  )
  if (githubRemotes.length === 0) {
    return {
      ...base,
      reason: 'not-github',
      message: `远端不是 GitHub（${remotes[0].url}），暂时只能检查 GitHub 仓库`
    }
  }

  const local = await readLocalHead(dir)
  if (!local?.sha) {
    return {
      ...base,
      remote: githubRemotes[0].fullName,
      reason: 'empty-repo',
      message: '本地还没有任何提交，无从比较'
    }
  }

  // origin 优先，其余保持配置文件里的顺序。
  const ordered = [...githubRemotes].sort(
    (a, b) => Number(b.name === 'origin') - Number(a.name === 'origin')
  )

  /** 所有远端都没有当前分支时，用第一个（通常是 origin）给出诊断。 */
  const primary = ordered[0]
  const primaryContext: RemoteStatus = {
    ...base,
    remoteName: primary.name,
    remote: primary.fullName,
    branch: local.branch || undefined,
    localSha: local.sha
  }

  let hardError: unknown = null

  for (const remote of ordered) {
    const context: RemoteStatus = {
      ...primaryContext,
      remoteName: remote.name,
      remote: remote.fullName
    }
    let branch = local.branch
    let head: GithubCommitInfo | null = null

    try {
      if (branch) {
        head = await getBranchHead(token, remote.fullName, branch, fetchImpl)
      } else {
        // detached HEAD：没有分支名可比，退回到远端的默认分支。
        const fallback = await getDefaultBranch(token, remote.fullName, fetchImpl)
        if (fallback) {
          branch = fallback
          head = await getBranchHead(token, remote.fullName, fallback, fetchImpl)
        }
      }
    } catch (error) {
      // 这个远端没权限/连不上，换下一个试；全都失败时用第一个的错误说明原因。
      if (!hardError) hardError = error
      continue
    }

    if (!head) continue // 这个远端没有这个分支，继续找下一个。

    return await buildComparableResult(context, branch, head, local.sha, token, fetchImpl)
  }

  // ── 所有远端都没查到 ────────────────────────────────────────────────
  if (hardError) {
    if (hardError instanceof GithubError) {
      const needToken = (hardError.status === 401 || hardError.status === 403) && !token
      return {
        ...primaryContext,
        reason: needToken ? 'need-token' : 'error',
        message: needToken
          ? '这是私有仓库，需要先在设置里填 GitHub Token 才能检查更新'
          : hardError.message
      }
    }
    const detail = hardError instanceof Error ? hardError.message : String(hardError)
    return { ...primaryContext, reason: 'error', message: `检查更新失败：${detail.slice(0, 160)}` }
  }

  // 分支名对不上：说明远端有哪些分支，比一句「检查失败」有用。
  try {
    const fallback = await getDefaultBranch(token, primary.fullName, fetchImpl)
    if (!fallback) {
      return {
        ...primaryContext,
        reason: 'error',
        message: `找不到远端仓库 ${primary.fullName}，可能已被删除，或 Token 没有访问权限`
      }
    }
    const head = await getBranchHead(token, primary.fullName, fallback, fetchImpl)
    if (!head) {
      return {
        ...primaryContext,
        reason: 'no-branch',
        message: `远端仓库还是空的（没有 ${fallback} 分支的提交）`
      }
    }
    const where = ordered.length > 1 ? `${ordered.length} 个远端都没有` : '远端没有'
    return {
      ...primaryContext,
      remoteBranch: fallback,
      remoteSha: head.sha,
      latestCommit: head,
      reason: 'no-branch',
      message: `${where} ${local.branch || '(detached)'} 分支，只有 ${fallback}；两边分支名不一致，需要先手动对齐`
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    return { ...primaryContext, reason: 'error', message: `检查更新失败：${detail.slice(0, 160)}` }
  }
}

/** 拿到了远端分支头，算出前后差值。compare 失败时降级为「有差异但算不出几个」。 */
async function buildComparableResult(
  context: RemoteStatus,
  branch: string,
  head: GithubCommitInfo,
  localSha: string,
  token: string,
  fetchImpl: GithubFetch
): Promise<RemoteStatus> {
  const result: RemoteStatus = {
    ...context,
    remoteBranch: branch,
    remoteSha: head.sha,
    latestCommit: head
  }

  if (head.sha === localSha) {
    return { ...result, checked: true, upToDate: true, aheadBy: 0, behindBy: 0 }
  }

  // base = 我，head = 远端：
  // ahead_by  = 远端比我多的 → 我需要拉（behindBy）
  // behind_by = 我比远端多的 → 我需要推（aheadBy）
  let compare: CompareResult | null = null
  try {
    compare = await compareCommits(token, context.remote ?? '', localSha, head.sha, fetchImpl)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    return {
      ...result,
      checked: true,
      upToDate: false,
      aheadBy: null,
      behindBy: null,
      reason: 'error',
      message: `读取提交差异失败：${detail.slice(0, 160)}`
    }
  }
  if (!compare) {
    return {
      ...result,
      checked: true,
      upToDate: false,
      aheadBy: null,
      behindBy: null,
      message: '远端有本地没有的提交，但算不出相差几个（可能两边历史没有共同的起点）'
    }
  }

  return {
    ...result,
    checked: true,
    upToDate: compare.aheadBy === 0 && compare.behindBy === 0,
    behindBy: compare.aheadBy,
    aheadBy: compare.behindBy
  }
}
