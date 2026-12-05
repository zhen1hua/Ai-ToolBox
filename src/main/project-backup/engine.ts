/**
 * 项目 git 备份引擎（isomorphic-git 双目录模式）。
 *
 * dir  = 源项目（只读，只用来读文件内容）
 * gitdir = 备份目录里的裸仓库（对象与提交历史全部写在这里）
 *
 * 源项目有没有自己的 .git 都无所谓：所有 git 数据只落在 gitdir。
 * 每次备份 = statusMatrix 找变更 → add/remove → commit；无变更直接跳过，
 * 保持提交历史干净。版本管理（时间线 / diff）从同一个 gitdir 读。
 */

import path from 'node:path'

import git from 'isomorphic-git'
import nodeHttp from 'isomorphic-git/http/node'

import { compareCommits, getBranchHead } from './github'
import { loadGitignoreRules, shouldExclude, type IgnoreRule } from './ignore'
import type { BackupOutcome, BackupVersionEntry } from './types'

/** 单文件大小上限：超过则跳过并记录，避免备份仓库被大文件撑爆。 */
export const MAX_FILE_BYTES = 100 * 1024 * 1024

export type BackupErrorCode = 'SOURCE_MISSING' | 'BACKUP_ROOT_MISSING' | 'BUSY' | 'GIT_ERROR'

export class ProjectBackupError extends Error {
  code: BackupErrorCode
  constructor(code: BackupErrorCode, message: string) {
    super(message)
    this.code = code
    this.name = 'ProjectBackupError'
  }
}

/** 同一项目的裸仓库同时只允许一个备份在跑。 */
const inFlight = new Set<string>()

export interface BackupProjectOptions {
  fs: typeof import('node:fs')
  /** 源项目根目录。 */
  dir: string
  /** 备份裸仓库路径（形如 `<备份根>/<项目名>.git`）。 */
  gitdir: string
  /** 提交说明；不传时按变更统计自动生成。 */
  message?: string
  author?: { name: string; email: string }
  /** 额外排除规则（.gitignore 语法），叠加在源项目 .gitignore 之上。 */
  customRules?: IgnoreRule[]
  maxFileBytes?: number
  branch?: string
  /** 可选：提交成功后推送到远端（HTTPS）。推送失败不影响本地提交。 */
  remote?: { url: string; username?: string; token?: string }
  /** 注入 http client（测试用）；默认 isomorphic-git 内置 node http。 */
  http?: typeof nodeHttp
  /** 推送重试基准间隔（毫秒），透传 pushBackupToRemote；测试可注入更小值。 */
  retryBaseDelayMs?: number
  /** 系统代理 agent（HttpsProxyAgent），透传 pushBackupToRemote。 */
  proxyAgent?: unknown
}

interface MatrixRow {
  filepath: string
  head: number
  workdir: number
  stage: number
}

function isUnchanged(row: MatrixRow): boolean {
  return row.head === 1 && row.workdir === 1 && row.stage === 1
}

export function defaultCommitMessage(counts: { added: number; modified: number; deleted: number }): string {
  const now = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`
  const parts: string[] = []
  if (counts.added) parts.push(`新增 ${counts.added}`)
  if (counts.modified) parts.push(`修改 ${counts.modified}`)
  if (counts.deleted) parts.push(`删除 ${counts.deleted}`)
  const detail = parts.length > 0 ? parts.join('，') : '无变更'
  return `自动备份 ${stamp}：${detail}`
}

/** 备份裸仓库不存在时初始化一个。 */
async function ensureBareRepo(fs: typeof import('node:fs'), gitdir: string, branch: string): Promise<void> {
  try {
    await git.init({ fs, dir: gitdir, gitdir, bare: true, defaultBranch: branch })
  } catch (err) {
    // 已初始化的仓库会抛「Cannot init」类错误，忽略；其它错误才向上抛。
    const msg = err instanceof Error ? err.message : String(err)
    if (!/exists/i.test(msg)) {
      throw new ProjectBackupError('GIT_ERROR', `初始化备份仓库失败：${msg}`)
    }
  }
}

/** 预览一次备份会产生哪些变更（只读，不写任何 git 数据）。 */
export interface PreviewChangesResult {
  added: string[]
  modified: string[]
  deleted: string[]
  skippedFiles: string[]
}

export async function previewBackupChanges(options: {
  fs: typeof import('node:fs')
  dir: string
  gitdir: string
  customRules?: IgnoreRule[]
  maxFileBytes?: number
  branch?: string
}): Promise<PreviewChangesResult> {
  const { fs, dir, gitdir } = options
  const branch = options.branch ?? 'main'
  const maxFileBytes = options.maxFileBytes ?? MAX_FILE_BYTES

  const result: PreviewChangesResult = { added: [], modified: [], deleted: [], skippedFiles: [] }
  try {
    const stat = await fs.promises.stat(dir)
    if (!stat.isDirectory()) return result
  } catch {
    return result
  }

  await ensureBareRepo(fs, gitdir, branch)
  const gitignoreRules = await loadGitignoreRules(fs.promises, dir)
  const allRules = [...gitignoreRules, ...(options.customRules ?? [])]
  const filter = (filepath: string) => !shouldExclude(filepath, false, { gitignoreRules: allRules })
  const matrix = (await git.statusMatrix({ fs, dir, gitdir, filter })) as [string, number, number, number][]

  for (const [filepath, head, workdir] of matrix) {
    if (head === 1 && workdir === 1) continue
    if (workdir === 0) {
      result.deleted.push(filepath)
      continue
    }
    try {
      const stat = await fs.promises.stat(path.join(dir, filepath))
      if (stat.size > maxFileBytes) {
        result.skippedFiles.push(filepath)
        continue
      }
    } catch {
      // stat 失败按正常新增/修改处理。
    }
    if (head === 0) result.added.push(filepath)
    else result.modified.push(filepath)
  }
  return result
}

/**
 * 对一个项目做一次备份。
 *
 * @returns BackupOutcome：status=committed（含 commitId）或 skipped（无变更）。
 */
export async function backupProject(options: BackupProjectOptions): Promise<BackupOutcome> {
  const { fs, dir, gitdir } = options
  const branch = options.branch ?? 'main'
  const maxFileBytes = options.maxFileBytes ?? MAX_FILE_BYTES

  if (inFlight.has(gitdir)) {
    throw new ProjectBackupError('BUSY', '该项目正在备份中，请稍后再试')
  }
  inFlight.add(gitdir)
  try {
    // 前置检查：源项目必须存在，备份根目录必须已存在（由上层负责创建）。
    try {
      const stat = await fs.promises.stat(dir)
      if (!stat.isDirectory()) {
        throw new ProjectBackupError('SOURCE_MISSING', `源项目路径不是目录：${dir}`)
      }
    } catch (err) {
      if (err instanceof ProjectBackupError) throw err
      throw new ProjectBackupError('SOURCE_MISSING', `源项目不存在：${dir}`)
    }
    try {
      const stat = await fs.promises.stat(path.dirname(gitdir))
      if (!stat.isDirectory()) {
        throw new ProjectBackupError('BACKUP_ROOT_MISSING', `备份根目录不存在：${path.dirname(gitdir)}`)
      }
    } catch (err) {
      if (err instanceof ProjectBackupError) throw err
      throw new ProjectBackupError('BACKUP_ROOT_MISSING', `备份根目录不存在：${path.dirname(gitdir)}`)
    }

    await ensureBareRepo(fs, gitdir, branch)

    // 排除规则 = 源项目 .gitignore + 用户自定义。
    const gitignoreRules = await loadGitignoreRules(fs.promises, dir)
    const allRules = [...gitignoreRules, ...(options.customRules ?? [])]
    const filter = (filepath: string) => !shouldExclude(filepath, false, { gitignoreRules: allRules })

    // statusMatrix：[head, workdir, stage]；[1,1,1] 表示与上次提交一致。
    const matrix = (await git.statusMatrix({ fs, dir, gitdir, filter })) as [
      string,
      number,
      number,
      number
    ][]
    const rows: MatrixRow[] = matrix.map(([filepath, head, workdir, stage]) => ({
      filepath,
      head,
      workdir,
      stage
    }))

    const changed = rows.filter((row) => !isUnchanged(row))
    const toAdd: string[] = []
    const toRemove: string[] = []
    const skippedFiles: string[] = []

    for (const row of changed) {
      if (row.workdir === 0) {
        // 文件已从源项目删除。
        toRemove.push(row.filepath)
        continue
      }
      // 大文件跳过。
      try {
        const stat = await fs.promises.stat(path.join(dir, row.filepath))
        if (stat.size > maxFileBytes) {
          skippedFiles.push(row.filepath)
          continue
        }
      } catch {
        // stat 失败按原样处理，交给 add 去暴露问题。
      }
      toAdd.push(row.filepath)
    }

    const counts = { added: 0, modified: 0, deleted: toRemove.length }
    for (const filepath of toAdd) {
      // 新文件（head=0）计新增，否则计修改。
      const row = changed.find((r) => r.filepath === filepath)
      if (row && row.head === 0) counts.added += 1
      else counts.modified += 1
    }

    if (toAdd.length === 0 && toRemove.length === 0) {
      return { status: 'skipped', addedCount: 0, modifiedCount: 0, deletedCount: 0, skippedFiles }
    }

    for (const filepath of toAdd) {
      await git.add({ fs, dir, gitdir, filepath })
    }
    for (const filepath of toRemove) {
      await git.remove({ fs, dir, gitdir, filepath })
    }

    const author = options.author ?? { name: '小马过河Ai-ToolBox', email: 'backup@xiaoma-guohe.local' }
    const message = options.message ?? defaultCommitMessage(counts)
    // 注意：这里不能给 commit 传 ref —— isomorphic-git 在裸仓库上带 ref 提交
    // 时不会写 refs/heads/<branch>，会让历史变成孤儿。让它走默认 HEAD。
    const commitId = await git.commit({ fs, dir, gitdir, message, author })

    // 可选：推送到远端。失败只记结果，不影响本次本地备份。
    const outcome: BackupOutcome = {
      status: 'committed',
      commitId,
      message,
      addedCount: counts.added,
      modifiedCount: counts.modified,
      deletedCount: counts.deleted,
      skippedFiles
    }
    if (options.remote && options.remote.url !== '') {
      outcome.pushResult = await pushBackupToRemote({
        fs,
        gitdir,
        url: options.remote.url,
        username: options.remote.username,
        token: options.remote.token,
        branch,
        http: options.http,
        retryBaseDelayMs: options.retryBaseDelayMs,
        proxyAgent: options.proxyAgent
      })
    }
    return outcome
  } finally {
    inFlight.delete(gitdir)
  }
}

/** 从备份裸仓库读版本时间线（新在前）。 */
export async function listVersions(options: {
  fs: typeof import('node:fs')
  gitdir: string
  depth?: number
}): Promise<BackupVersionEntry[]> {
  const { fs, gitdir, depth = 100 } = options
  const logs = await git.log({ fs, gitdir, depth })
  return logs.map((entry) => ({
    commitId: entry.oid,
    message: entry.commit.message.trim(),
    // 时间戳在 author/committer 身上，不在 commit 顶层。
    timestamp: (entry.commit.committer ?? entry.commit.author).timestamp * 1000,
    authorName: entry.commit.author.name
  }))
}

/** 推荐的裸仓库路径：`<备份根>/<项目名>.git`（重名时调用方自行处理）。 */
export function gitdirForProject(backupRoot: string, projectName: string): string {
  return path.join(backupRoot, `${projectName}.git`)
}

/**
 * 推送前的远端一致性检测结果。
 *
 * 备份推送是镜像强推（远端以本地为准）。单人单机永远安全，
 * 但两台机器共用同一个备份仓时，后推的一方会把先推的提交覆盖掉——
 * 这个检测就是为那种场景踩刹车：远端有本地没有的提交时报告冲突。
 */
export interface RemoteDivergence {
  /** 是否真的查了远端（非 GitHub、网络失败等算没查成）。 */
  checked: boolean
  /** true = 强推会覆盖远端提交，需要人决定。 */
  conflict: boolean
  /** 远端比本地多的提交数（会被覆盖掉的部分）。算不出时缺省。 */
  remoteAhead?: number
  /** 本地比远端多的提交数（推上去的部分）。算不出时缺省。 */
  localAhead?: number
  reason?:
    | 'not-github'
    | 'no-local-head'
    | 'no-remote-head'
    | 'same-head'
    | 'remote-ahead'
    | 'cannot-verify'
    | 'check-error'
    | 'fast-forward'
  /** 远端最新提交的说明与时间，用于让用户判断那是什么。 */
  remoteLatest?: { message: string; date: string }
}

/** 从远端地址解析 GitHub 仓库全名（owner/repo）；非 GitHub 返回 null。 */
function parseGithubRepo(url: string): string | null {
  const m = url.match(/github\.com[/:]([^/]+)\/([^/.]+?)(?:\.git)?\/?$/)
  return m ? `${m[1]}/${m[2]}` : null
}

/**
 * 远端 head 是否存在于本地备份裸仓的分支历史里（只读本地，不打网络）。
 * 在 → 远端是本地历史的旧点，本地领先，强推只是快进。
 */
async function remoteHeadInLocalHistory(
  fs: typeof import('node:fs'),
  gitdir: string,
  branch: string,
  remoteSha: string
): Promise<boolean> {
  try {
    // 备份裸仓是 bare：dir 与 gitdir 都指到它。备份提交数有限，全量遍历可接受。
    const commits = await git.log({ fs, dir: gitdir, gitdir, ref: branch })
    return commits.some((c) => c.oid === remoteSha)
  } catch {
    return false
  }
}

/**
 * 推送前查一次远端：本机的备份裸仓库和远端同名分支是否分叉。
 *
 * 判定规则（宁可误报也不漏报——误报只是多问一句，漏报是真丢数据）：
 * - 远端头 == 本地头：正常。
 * - 远端头是本地头的祖先（远端落后）：强推只补提交，不丢东西，放行。
 * - 远端有本地没有的提交：冲突。
 * - 本地提交在服务端查不到（本地有没推过的提交）没法验证祖先关系：按冲突处理。
 * - 空 repo（远端还没有分支）或本地还没做过首次备份：没有可覆盖的东西，放行。
 * - 检测本身失败（网络等）：不拦备份，让推送按原样走、失败时自然报错。
 */
export async function checkRemoteDivergence(options: {
  fs: typeof import('node:fs')
  gitdir: string
  url: string
  token?: string
  branch?: string
  fetchImpl?: typeof fetch
}): Promise<RemoteDivergence> {
  const { fs, gitdir, url, branch = 'main' } = options
  const fullName = parseGithubRepo(url)
  if (!fullName) return { checked: false, conflict: false, reason: 'not-github' }

  let localSha: string
  try {
    // 备份裸仓库是 bare：dir 与 gitdir 都指到它，对象和引用都在这层。
    localSha = await git.resolveRef({ fs, dir: gitdir, gitdir, ref: branch })
  } catch {
    // 本地还没有提交：首次备份，远端最多被建出来，不存在覆盖。
    return { checked: true, conflict: false, reason: 'no-local-head' }
  }

  const token = options.token ?? ''
  try {
    const head = await getBranchHead(token, fullName, branch, options.fetchImpl)
    if (!head) {
      // 远端还没有这个分支：空仓库，随便推。
      return { checked: true, conflict: false, reason: 'no-remote-head' }
    }
    if (head.sha === localSha) {
      return { checked: true, conflict: false, reason: 'same-head' }
    }
    // base=本地, head=远端：aheadBy = 远端比本地多的（强推会覆盖的），behindBy = 本地领先的。
    const compare = await compareCommits(token, fullName, localSha, head.sha, options.fetchImpl)
    if (!compare) {
      // 本地提交服务端不认识（本地有没推过的提交）时 compare API 比不了。
      // 反向验证：远端 head 若就在本地裸仓的历史里，说明远端是本地历史的旧点，
      // 本地领先 → 强推只是快进补提交，放行。这覆盖了最常见的「上次推送失败，
      // 之后每次备份本地都有未推提交」的场景——否则会永远误拦。
      // 只有远端 head 本地也没有（另一台机器推过）才是真分叉。
      const ancestor = await remoteHeadInLocalHistory(fs, gitdir, branch, head.sha)
      if (ancestor) {
        return {
          checked: true,
          conflict: false,
          reason: 'fast-forward',
          remoteLatest: { message: head.message, date: head.date }
        }
      }
      return {
        checked: true,
        conflict: true,
        reason: 'cannot-verify',
        remoteLatest: { message: head.message, date: head.date }
      }
    }
    if (compare.aheadBy > 0) {
      return {
        checked: true,
        conflict: true,
        reason: 'remote-ahead',
        remoteAhead: compare.aheadBy,
        localAhead: compare.behindBy,
        remoteLatest: { message: head.message, date: head.date }
      }
    }
    // 远端是本地祖先：强推只补上本地的新提交，不丢东西。
    return { checked: true, conflict: false, reason: 'fast-forward', localAhead: compare.behindBy }
  } catch {
    // 检测自身失败（网络断、Token 失效等）：不拦备份，推送时自然报真实错误。
    return { checked: false, conflict: false, reason: 'check-error' }
  }
}

/**
 * 把备份裸仓库的分支强推到远端（镜像语义：远端以本地为准）。
 * 网络类失败自动退避重试（共 3 次尝试，间隔 1s/2s）；重试耗尽才报失败。
 * 推送失败只报结果，不抛异常——本地备份永远优先。
 */
const PUSH_RETRYABLE = /timed out|timeout|econnreset|econnrefused|etimedout|esockettimedout|socket hang up|network|fetch failed|enotfound|eai_again|econnaborted/i

/**
 * 给某一次推送尝试生成 http client：有代理时前几次尝试注入 agent 走系统代理，
 * 最后一次重试回直连——代理进程挂掉时还有兜底，不至于彻底推不上去。
 */
function httpForAttempt(
  base: typeof nodeHttp,
  proxyAgent: unknown,
  attempt: number
): typeof nodeHttp {
  if (!proxyAgent || attempt >= 2) return base
  return {
    request: (req: Parameters<typeof base.request>[0]) =>
      base.request({ ...req, agent: proxyAgent } as typeof req)
  }
}

export async function pushBackupToRemote(options: {
  fs: typeof import('node:fs')
  gitdir: string
  url: string
  username?: string
  token?: string
  branch?: string
  http?: typeof nodeHttp
  /** 重试基准间隔（毫秒），默认 1000；第 n 次重试等待 n × 该值。测试可注入更小值。 */
  retryBaseDelayMs?: number
  /** 系统代理 agent（HttpsProxyAgent）；前两次尝试走代理，最后一次直连兜底。 */
  proxyAgent?: unknown
}): Promise<{ ok: boolean; error?: string }> {
  const { fs, gitdir, url } = options
  const branch = options.branch ?? 'main'
  const baseDelay = options.retryBaseDelayMs ?? 1000
  const baseHttp = options.http ?? nodeHttp
  let lastError = ''
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, attempt * baseDelay))
    try {
      await git.push({
        fs,
        http: httpForAttempt(baseHttp, options.proxyAgent, attempt),
        gitdir,
        url,
        ref: branch,
        remoteRef: branch,
        force: true,
        // HTTPS 凭据：GitHub/Gitee 等用 token 当密码；username 缺省按平台惯例给任意值。
        onAuth: () => ({ username: options.username ?? 'backup', password: options.token ?? '' })
      })
      return { ok: true }
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err)
      // 只有网络类错误才值得重试；认证失败、协议错误重试也是白试。
      if (!PUSH_RETRYABLE.test(lastError)) return { ok: false, error: lastError }
    }
  }
  return {
    ok: false,
    error: `${lastError}（到远端的网络不稳定，已自动重试 2 次仍未成功）`
  }
}
