/**
 * 项目备份的服务层：配置、扫描、备份、版本与 diff 的统一入口。
 * IPC 层（electron/project-backup-ipc.ts）只做参数搬运，逻辑都在这里。
 *
 * 备份去向有两个（可分别勾选）：
 * - local：在备份根下留一份 git 仓库，版本时间线/diff 都基于它
 * - github：把同一份仓库推到 GitHub（推送前必须有本地提交，所以本地仓库总是会建）
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { ProjectBackupConfigStore } from './config'
import {
  backupProject,
  checkRemoteDivergence,
  gitdirForProject,
  listVersions,
  previewBackupChanges,
  pushBackupToRemote,
  type RemoteDivergence
} from './engine'
import { diffSingleFile, diffVersions } from './diff'
import { scanProjects } from './scanner'
import { parseIgnoreLines } from './ignore'
import { getPushProxyAgent } from './proxy'
import type { BackupOutcome, BackupVersionEntry, DiscoveredProject } from './types'
import type { PreviewChangesResult } from './engine'
import type { IgnoreRule } from './ignore'
import {
  ensureGithubRepo,
  getGithubLogin,
  GithubError,
  repoHttpsUrl,
  repoNameFor,
  type GithubFetch
} from './github'
import type { DiffLineRow, VersionDiffResult } from './diff'
import type { PrecheckResult } from './precheck'
import { precheckProject } from './precheck'
import type { RemoteStatus } from './remote-status'
import { checkRemoteStatus } from './remote-status'
import type { ProjectBackupConfig, ProjectBackupSchedule, ProjectBackupTargets } from './types'

/** 本地备份新鲜度：工作区相对本地备份仓库还有没有未备份的改动。 */
export interface LocalFreshness {
  /** 项目路径（回传给渲染层对应到行）。 */
  path: string
  /** 项目是否已启用备份（false 时后面几项都没有）。 */
  joined: boolean
  /** 本地备份仓库是否已存在（还没首次备份过为 false）。 */
  repoExists?: boolean
  /** 工作区与备份仓库是否一致（repoExists 时才有意义）。 */
  upToDate?: boolean
  /** 未备份的改动文件数（新增+修改+删除）。 */
  changedFiles?: number
}

export interface ProjectOverviewItem {
  path: string
  /** 备份目录里用的名字（首次备份时由用户确认）。 */
  name: string
  nameConfirmed: boolean
  enabled: boolean
  localEnabled: boolean
  githubEnabled: boolean
  /** 已建好的 GitHub 仓库全名（owner/repo）；未建过为 null。 */
  githubRepo: string | null
  /** 该项目在 GitHub 上的网页地址（未建仓为 null）。 */
  githubUrl: string | null
  /** 最近一次备份时间（毫秒时间戳）；从未备份为 null。 */
  lastBackupAt: number | null
  /** 备份仓库里的版本总数。 */
  versionCount: number
  /** 最近一条提交说明。 */
  lastMessage: string | null
  /** 自定义排除规则文本（编辑弹窗回显用）。 */
  customRulesText: string | null
  /** 旧版固定远端地址（保留展示，配置了就不再走自动建仓）。 */
  remoteUrl: string | null
  /** 本地备份仓库（裸仓库）所在目录；还没建过仓库为 null。 */
  localRepoDir: string | null
  /** 上次自动（定时）备份尝试时间。 */
  lastAutoBackupAt: number | null
}

export interface ProjectBackupOverview {
  backupRoot: string
  watchDirs: string[]
  projects: ProjectOverviewItem[]
  schedule: ProjectBackupSchedule
  aiMessageEnabled: boolean
  /** 是否已配置 GitHub 凭据（token 只回传有无，不回传内容）。 */
  githubConnected: boolean
  /** token 所属账号。 */
  githubLogin: string | null
}

/** 单个项目的备份结果（批量备份的每一项）。 */
export interface ProjectBackupResult {
  path: string
  name: string
  ok: boolean
  /** 本地提交结果；只推到 GitHub 也有本地提交。 */
  local?: BackupOutcome
  /** GitHub 推送结果；没勾 GitHub 时为 undefined。 */
  github?: { ok: boolean; repo?: string; error?: string }
  /** 整体失败原因（本地提交失败、未命名、未选去向等）。 */
  error?: string
}

/** 首次备份前必须先确认项目名。 */
export class ProjectNeedsNameError extends Error {
  constructor(readonly projectPath: string) {
    super('该项目还没有备份名称，请先给它起个名字')
    this.name = 'ProjectNeedsNameError'
  }
}

/** 远端分叉需要人来决定时抛出；带检测结果供界面拼提示。 */
export class RemoteConflictError extends Error {
  constructor(readonly divergence: RemoteDivergence) {
    const n = divergence.remoteAhead
    super(
      n !== undefined
        ? `远端有 ${n} 个本地没有的提交，强推会覆盖它们`
        : '远端状态无法确认有共同的提交，强推可能覆盖远端内容'
    )
    this.name = 'RemoteConflictError'
  }
}

export class ProjectBackupService {
  private configStore: ProjectBackupConfigStore
  /** 注入 GitHub API 实现（测试用）。 */
  private githubFetch?: GithubFetch
  /**
   * 没设备份根时，仓库落在应用自己的内部目录里（用户不可见）。
   * 只推 GitHub 也需要一个本地仓库来生成提交，所以这里必须有个落点。
   */
  private internalRoot: string
  /** 推送重试基准间隔（毫秒）；测试注入更小值以免拖慢用例。 */
  private pushRetryBaseDelayMs: number
  /** 远端更新检查结果的短期缓存（60 秒），避免切换页面就重复打 GitHub API。 */
  private remoteStatusCache = new Map<string, { at: number; status: RemoteStatus }>()
  private localFreshnessCache = new Map<string, { at: number; status: LocalFreshness }>()

  constructor(
    configStore?: ProjectBackupConfigStore,
    githubFetch?: GithubFetch,
    options: { internalRoot?: string; pushRetryBaseDelayMs?: number } = {}
  ) {
    this.configStore = configStore ?? new ProjectBackupConfigStore()
    this.githubFetch = githubFetch
    this.internalRoot = options.internalRoot ?? path.join(os.homedir(), '.xiaoma-guohe', 'project-backup-work')
    this.pushRetryBaseDelayMs = options.pushRetryBaseDelayMs ?? 1000
  }

  /**
   * 按路径查项目。直接用字符串相等会被 `D:/a/b` 与 `D:////a////b`、大小写差异打回，
   * 渲染层传过来的路径形式未必和配置里完全一致，所以统一规范化后再比。
   */
  private findTarget(config: ProjectBackupConfig, projectPath: string) {
    const wanted = path.resolve(projectPath)
    const key = process.platform === 'win32' ? wanted.toLowerCase() : wanted
    return config.projects.find((p) => {
      const current = path.resolve(p.path)
      return (process.platform === 'win32' ? current.toLowerCase() : current) === key
    })
  }

  /** 项目在备份根里的目录名；同名项目用路径哈希消歧。 */
  private repoNameFor(projects: { path: string; name: string }[], target: { path: string; name: string }): string {
    const collisions = projects.filter((p) => p.name === target.name && p.path !== target.path)
    if (collisions.length === 0) return target.name
    const hash = crypto.createHash('sha1').update(target.path).digest('hex').slice(0, 8)
    return `${target.name}-${hash}`
  }

  /**
   * 备份仓库路径。
   * 新结构：`<备份根>/<项目名>/repo.git`（项目一个文件夹，里面放仓库本身）
   * 旧结构：`<备份根>/<项目名>.git`（v1 的扁平布局，存在就继续用，不做迁移以免动到已有历史）
   * 备份根为空（只推 GitHub 模式）：落在内部目录 `<内部根>/<项目名>/repo.git`。
   */
  private gitdirForTarget(backupRoot: string, repoName: string): string {
    const root = backupRoot === '' ? this.internalRoot : backupRoot
    const legacy = gitdirForProject(root, repoName)
    const next = path.join(root, repoName, 'repo.git')
    try {
      if (fs.existsSync(path.join(legacy, 'HEAD')) && !fs.existsSync(path.join(next, 'HEAD'))) {
        return legacy
      }
    } catch {
      // 探测失败按新结构处理。
    }
    return next
  }

  private async gitdirFor(projectPath: string, config: ProjectBackupConfig): Promise<string> {
    const target = this.findTarget(config, projectPath)
    if (!target) throw new Error(`项目未启用备份：${projectPath}`)
    const repoName = this.repoNameFor(config.projects, target)
    return this.gitdirForTarget(config.backupRoot, repoName)
  }

  async getConfig(): Promise<ProjectBackupConfig> {
    return this.configStore.load()
  }

  /** 设置备份根；传空串表示「不留本地副本，只推 GitHub」。 */
  async setBackupRoot(root: string): Promise<ProjectBackupConfig> {
    const trimmed = root.trim()
    if (trimmed !== '') await fsp.mkdir(trimmed, { recursive: true })
    return this.configStore.update((config) => {
      config.backupRoot = trimmed
    })
  }

  async setWatchDirs(dirs: string[]): Promise<ProjectBackupConfig> {
    return this.configStore.update((config) => {
      config.watchDirs = dirs
    })
  }

  async setSchedule(schedule: ProjectBackupSchedule): Promise<ProjectBackupConfig> {
    return this.configStore.update((config) => {
      config.schedule = schedule
    })
  }

  async scan(watchDirs?: string[]): Promise<DiscoveredProject[]> {
    const config = await this.configStore.load()
    const dirs = watchDirs ?? config.watchDirs
    const found = await scanProjects(dirs)
    // 已添加的项目不再重复出现在扫描结果里。
    const known = new Set(config.projects.map((p) => p.path))
    return found.filter((p) => !known.has(p.path))
  }

  /**
   * 纳入备份。名字先按目录名占位，`nameConfirmed=false`，
   * 第一次真正备份时由界面要求用户确认/修改。
   */
  async addProject(projectPath: string, name?: string): Promise<ProjectBackupConfig> {
    const resolved = path.resolve(projectPath)
    return this.configStore.update((config) => {
      if (config.projects.some((p) => p.path === resolved)) return
      config.projects.push({
        path: resolved,
        name: name ?? path.basename(resolved),
        nameConfirmed: false,
        // 默认只做本地备份；要不要推 GitHub 由用户在项目管理里勾。
        enabled: true,
        localEnabled: true,
        githubEnabled: false
      })
    })
  }

  /** 首次备份前确认名字（同时把该项目标记为已命名）。 */
  async renameProject(projectPath: string, name: string): Promise<ProjectBackupConfig> {
    const trimmed = name.trim()
    if (trimmed === '') throw new Error('项目名不能为空')
    const config = await this.configStore.load()
    const target = this.findTarget(config, projectPath)
    if (!target) throw new Error(`项目未启用备份：${projectPath}`)

    const previous = target.name
    if (previous !== trimmed) {
      // 已经建过备份目录时，把仓库目录一起改名（只有本地已有版本时才需要动磁盘）。
      const repoName = this.repoNameFor(config.projects, target)
      const oldGitdir = this.gitdirForTarget(config.backupRoot, repoName)
      if (fs.existsSync(oldGitdir)) {
        throw new Error('该项目已经有备份历史，改名会丢失版本记录。请换一个新项目，或保留原名称。')
      }
    }

    return this.configStore.update((cfg) => {
      const item = this.findTarget(cfg, projectPath)
      if (!item) return
      item.name = trimmed
      item.nameConfirmed = true
    })
  }

  /**
   * 批量起名（首次备份弹窗一次填完）。
   * 只写一次配置：逐个 renameProject 会触发 N 次全量 overview 重算。
   */
  async renameMany(items: { path: string; name: string }[]): Promise<{ renamed: number; errors: { path: string; error: string }[] }> {
    const config = await this.configStore.load()
    const errors: { path: string; error: string }[] = []
    const accepted = new Map<string, string>()

    for (const item of items) {
      const trimmed = item.name.trim()
      const target = this.findTarget(config, item.path)
      if (!target) {
        errors.push({ path: item.path, error: '项目未加入备份' })
        continue
      }
      if (trimmed === '') {
        errors.push({ path: item.path, error: '项目名不能为空' })
        continue
      }
      if (trimmed !== target.name) {
        const gitdir = this.gitdirForTarget(config.backupRoot, this.repoNameFor(config.projects, target))
        if (fs.existsSync(gitdir)) {
          errors.push({ path: item.path, error: '已有备份历史，不能改名' })
          continue
        }
      }
      // 用配置里存的路径做 key：IPC 传进来的写法可能和配置里的分隔符/大小写不一致。
      accepted.set(target.path, trimmed)
    }

    if (accepted.size > 0) {
      await this.configStore.update((cfg) => {
        for (const item of cfg.projects) {
          const next = accepted.get(item.path)
          if (next === undefined) continue
          item.name = next
          item.nameConfirmed = true
        }
      })
    }
    return { renamed: accepted.size, errors }
  }

  /**
   * 批量备份前的准备：把未加入的项目加入、并把所有目标项目的去向统一成这次的选择。
   * 只写一次配置（逐个项目调 setTargets 会触发 N 次 overview 重算）。
   */
  /**
   * 校验这次勾选能不能落地：
   * - 勾了「本地」必须有备份目录；
   * - 勾了「GitHub」必须有 Token；
   * - 备份目录和 Token 都没有时，任何去向都落不了地，直接拦下并提示去设置。
   */
  private assertTargetsUsable(config: ProjectBackupConfig, targets: ProjectBackupTargets): void {
    if (targets.github && !config.github.token) {
      throw new Error('还没有填 GitHub Token，请先到 设置 → 项目备份 里填写')
    }
    if (targets.local && !config.backupRoot) {
      throw new Error('还没有设置备份目录：本地备份需要先选一个目录，或改成只推 GitHub')
    }
    if (!config.backupRoot && !config.github.token) {
      throw new Error('还没有设置备份目录，也没有填 GitHub Token：请先到 设置 → 项目备份 里二选一')
    }
  }

  async prepareBatch(
    projectPaths: string[],
    targets: ProjectBackupTargets
  ): Promise<{ added: number; updated: number }> {
    const config = await this.configStore.load()
    this.assertTargetsUsable(config, targets)

    let added = 0
    let updated = 0
    await this.configStore.update((cfg) => {
      for (const raw of projectPaths) {
        const resolved = path.resolve(raw)
        let item = this.findTarget(cfg, resolved)
        if (!item) {
          item = {
            path: resolved,
            name: path.basename(resolved),
            nameConfirmed: false,
            enabled: targets.local || targets.github,
            localEnabled: targets.local,
            githubEnabled: targets.github
          }
          cfg.projects.push(item)
          added += 1
          continue
        }
        if (item.localEnabled !== targets.local || item.githubEnabled !== targets.github) {
          item.localEnabled = targets.local
          item.githubEnabled = targets.github
          item.enabled = targets.local || targets.github
          updated += 1
        }
      }
      // 不在本次范围的项目不受影响。
    })
    return { added, updated }
  }

  async removeProject(projectPath: string): Promise<ProjectBackupConfig> {
    const resolved = path.resolve(projectPath)
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved
    return this.configStore.update((config) => {
      config.projects = config.projects.filter((p) => {
        const current = path.resolve(p.path)
        return (process.platform === 'win32' ? current.toLowerCase() : current) !== key
      })
    })
  }

  async setProjectEnabled(projectPath: string, enabled: boolean): Promise<ProjectBackupConfig> {
    return this.configStore.update((config) => {
      const target = this.findTarget(config, projectPath)
      if (target) target.enabled = enabled && (target.localEnabled || target.githubEnabled)
    })
  }

  /** 设置两个备份去向；关掉两个去向等于该项目不再备份。 */
  async setTargets(projectPath: string, targets: ProjectBackupTargets): Promise<ProjectBackupConfig> {
    const config = await this.configStore.load()
    const target = this.findTarget(config, projectPath)
    if (!target) throw new Error(`项目未启用备份：${projectPath}`)
    this.assertTargetsUsable(config, targets)
    return this.configStore.update((cfg) => {
      const item = this.findTarget(cfg, projectPath)
      if (!item) return
      item.localEnabled = targets.local
      item.githubEnabled = targets.github
      // 勾了任何一个去向就自动纳入定时备份；两个都不勾则退出。
      item.enabled = targets.local || targets.github
    })
  }

  /** 设置用户自定义排除规则（.gitignore 语法文本，按行）。 */
  async setCustomRules(projectPath: string, rulesText: string): Promise<ProjectBackupConfig> {
    return this.configStore.update((config) => {
      const target = this.findTarget(config, projectPath)
      if (!target) return
      target.customRulesText = rulesText === '' ? undefined : rulesText
    })
  }

  /** 旧版固定远端（保留兼容：填了就不再走自动建仓）。 */
  async setRemote(projectPath: string, url: string, token?: string): Promise<ProjectBackupConfig> {
    return this.configStore.update((config) => {
      const target = this.findTarget(config, projectPath)
      if (!target) return
      target.remoteUrl = url === '' ? undefined : url
      target.remoteToken = !token || token === '' ? undefined : token
      if (url === '') target.githubEnabled = target.githubEnabled && !!config.github.token
    })
  }

  async setAiMessageEnabled(enabled: boolean): Promise<ProjectBackupConfig> {
    return this.configStore.update((config) => {
      config.aiMessageEnabled = enabled
    })
  }

  /** 保存 GitHub Token 并校验（成功才落盘，避免存一个错的 token）。 */
  async setGithubToken(token: string): Promise<{ login: string }> {
    const trimmed = token.trim()
    if (trimmed === '') {
      await this.configStore.update((config) => {
        config.github = {}
      })
      // 清空 token 后，勾着 GitHub 的项目必须一起关掉，否则定时备份会一直报错。
      await this.configStore.update((config) => {
        for (const item of config.projects) {
          item.githubEnabled = false
          item.enabled = item.localEnabled
        }
      })
      return { login: '' }
    }

    const login = await getGithubLogin(trimmed, this.githubFetch ?? fetch)
    await this.configStore.update((config) => {
      config.github = { token: trimmed, login }
    })
    return { login }
  }

  /** 测试当前保存的 token（不改配置）。 */
  async testGithub(): Promise<{ ok: boolean; login: string; message?: string }> {
    const config = await this.configStore.load()
    if (!config.github.token) throw new Error('还没有填 GitHub Token')
    try {
      const login = await getGithubLogin(config.github.token, this.githubFetch ?? fetch)
      if (login !== config.github.login) {
        await this.configStore.update((cfg) => {
          cfg.github.login = login
        })
      }
      return { ok: true, login }
    } catch (error) {
      if (error instanceof GithubError) throw error
      throw new Error(error instanceof Error ? error.message : String(error))
    }
  }

  /**
   * 首次推送前的预检：这个项目在 GitHub 上是不是已经有仓库了。
   *
   * 只读：读本地根目录特征 + 调 GitHub 只读接口，不建仓、不推送。
   * 目的是让用户先看到「会建成什么名字、账号里有没有长得像的旧备份仓」。
   */
  async precheck(projectPath: string): Promise<PrecheckResult> {
    const config = await this.configStore.load()
    if (!config.github.token) {
      throw new Error('还没有填 GitHub Token，请先到 设置 → 项目备份 里填写')
    }
    const target = this.findTarget(config, projectPath)
    const dir = target ? target.path : path.resolve(projectPath)
    const name = target?.name || path.basename(dir)

    let login = config.github.login ?? ''
    if (!login) {
      login = await getGithubLogin(config.github.token, this.githubFetch ?? fetch)
      await this.configStore.update((cfg) => {
        cfg.github.login = login
      })
    }

    return precheckProject({
      dir,
      name,
      token: config.github.token,
      owner: login,
      fetchImpl: this.githubFetch
    })
  }

  /**
   * 把项目绑定到一个已存在的仓库（预检面板里「用这个仓库」）。
   *
   * 注意：备份推送是镜像语义，绑定后首次备份会覆盖该仓库原有历史。
   * 界面必须已经做过「不可恢复」的二次确认。
   */
  async bindGithubRepo(projectPath: string, fullName: string): Promise<void> {
    const trimmed = fullName.trim()
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(trimmed)) {
      throw new Error('仓库名格式应为 owner/repo')
    }
    const config = await this.configStore.load()
    if (!this.findTarget(config, projectPath)) throw new Error(`项目未启用备份：${projectPath}`)
    await this.configStore.update((cfg) => {
      const item = this.findTarget(cfg, projectPath)
      if (!item) return
      item.githubRepo = trimmed
      item.githubEnabled = true
      item.enabled = item.localEnabled || item.githubEnabled
    })
  }

  /** 记录一次自动备份的尝试时间（无论成败，防止每分钟重试打爆）。 */
  async markAutoBackupAttempt(projectPath: string, at: number): Promise<ProjectBackupConfig> {
    return this.configStore.update((config) => {
      const target = this.findTarget(config, projectPath)
      if (target) target.lastAutoBackupAt = at
    })
  }

  /**
   * 只读检查多个项目的远端更新（GitHub API，不碰本地 .git 的 refs）。
   *
   * - 只查配置里启用了备份、且本地是 git 仓库的项目；
   * - 并发 3，避免一次点下去几十个项目把速率打满；
   * - 60 秒内重复调用复用结果，手动刷新传 `force: true`。
   */
  async checkRemoteUpdates(
    paths?: string[],
    options: { force?: boolean } = {}
  ): Promise<RemoteStatus[]> {
    const config = await this.configStore.load()
    const token = config.github.token ?? ''
    const wanted =
      paths && paths.length > 0 ? paths : config.projects.filter((p) => p.enabled).map((p) => p.path)
    if (wanted.length === 0) return []

    const ttl = 60_000
    const now = Date.now()
    const results: RemoteStatus[] = new Array(wanted.length)

    const run = async (index: number): Promise<void> => {
      const target = wanted[index]
      const cached = this.remoteStatusCache.get(target)
      if (!options.force && cached && now - cached.at < ttl) {
        results[index] = cached.status
        return
      }
      const status = await checkRemoteStatus({
        dir: target,
        token,
        fetchImpl: this.githubFetch
      })
      this.remoteStatusCache.set(target, { at: Date.now(), status })
      results[index] = status
    }

    let cursor = 0
    const worker = async (): Promise<void> => {
      while (cursor < wanted.length) {
        const index = cursor
        cursor += 1
        await run(index)
      }
    }
    const concurrency = Math.min(3, wanted.length)
    await Promise.all(Array.from({ length: concurrency }, worker))
    return results.filter(Boolean)
  }

  /**
   * 只读检查本地备份是否最新：拿工作区和本地备份裸仓比 statusMatrix（不写入、不提交）。
   * 和 checkRemoteUpdates 一样带 60 秒缓存；备份完成后由 backupNow 清掉该项目的缓存。
   */
  async checkLocalFreshness(
    paths?: string[],
    options: { force?: boolean } = {}
  ): Promise<LocalFreshness[]> {
    const config = await this.configStore.load()
    const wanted =
      paths && paths.length > 0 ? paths : config.projects.filter((p) => p.enabled).map((p) => p.path)
    if (wanted.length === 0) return []

    const ttl = 60_000
    const now = Date.now()
    const results: LocalFreshness[] = new Array(wanted.length)

    const run = async (index: number): Promise<void> => {
      const target = wanted[index]
      const cached = this.localFreshnessCache.get(target)
      if (!options.force && cached && now - cached.at < ttl) {
        results[index] = cached.status
        return
      }
      const status = await this.computeLocalFreshness(config, target)
      this.localFreshnessCache.set(target, { at: Date.now(), status })
      results[index] = status
    }

    let cursor = 0
    const worker = async (): Promise<void> => {
      while (cursor < wanted.length) {
        const index = cursor
        cursor += 1
        await run(index)
      }
    }
    const concurrency = Math.min(3, wanted.length)
    await Promise.all(Array.from({ length: concurrency }, worker))
    return results.filter(Boolean)
  }

  private async computeLocalFreshness(
    config: ProjectBackupConfig,
    projectPath: string
  ): Promise<LocalFreshness> {
    const target = this.findTarget(config, projectPath)
    if (!target || (!target.localEnabled && !target.githubEnabled)) {
      return { path: projectPath, joined: false }
    }
    const gitdir = await this.gitdirFor(projectPath, config)
    try {
      await fsp.stat(gitdir)
    } catch {
      // 还没首次备份过：谈不上新鲜度，界面显示「尚未备份」。
      return { path: projectPath, joined: true, repoExists: false }
    }
    const customRules = target.customRulesText ? parseIgnoreLines(target.customRulesText) : undefined
    try {
      const preview = await previewBackupChanges({ fs, dir: projectPath, gitdir, customRules })
      const changedFiles = preview.added.length + preview.modified.length + preview.deleted.length
      return {
        path: projectPath,
        joined: true,
        repoExists: true,
        upToDate: changedFiles === 0,
        changedFiles
      }
    } catch {
      // 比不出来（目录被删、权限等）按「未备份」处理，不拦其它功能。
      return { path: projectPath, joined: true, repoExists: false }
    }
  }

  /** 预览某项目下次备份会产生的变更清单（AI commit 信息的数据源）。 */
  async previewChanges(projectPath: string): Promise<PreviewChangesResult> {
    const config = await this.configStore.load()
    const target = this.findTarget(config, projectPath)
    if (!target) throw new Error(`项目未启用备份：${projectPath}`)
    if (config.backupRoot !== '') await fsp.mkdir(config.backupRoot, { recursive: true })
    const gitdir = await this.gitdirFor(projectPath, config)
    await fsp.mkdir(path.dirname(gitdir), { recursive: true })
    const customRules = target.customRulesText ? parseIgnoreLines(target.customRulesText) : undefined
    return previewBackupChanges({ fs, dir: target.path, gitdir, customRules })
  }

  async getOverview(): Promise<ProjectBackupOverview> {
    const config = await this.configStore.load()
    const projects: ProjectOverviewItem[] = []
    for (const target of config.projects) {
      const item: ProjectOverviewItem = {
        path: target.path,
        name: target.name,
        nameConfirmed: target.nameConfirmed !== false,
        enabled: target.enabled,
        localEnabled: target.localEnabled,
        githubEnabled: target.githubEnabled,
        githubRepo: target.githubRepo ?? null,
        githubUrl: target.githubRepo ? `https://github.com/${target.githubRepo}` : null,
        lastBackupAt: null,
        versionCount: 0,
        lastMessage: null,
        customRulesText: target.customRulesText ?? null,
        remoteUrl: target.remoteUrl ?? null,
        localRepoDir: null,
        lastAutoBackupAt: target.lastAutoBackupAt ?? null
      }
      let gitdir: string | null = null
      try {
        // 备份目录按「同名项目加路径哈希」消歧，规则只在主进程里，界面不重复实现，
        // 这里直接把算好的裸仓库目录带出去，供「打开本地备份目录」用。
        gitdir = await this.gitdirFor(target.path, config)
        if (fs.existsSync(path.join(gitdir, 'HEAD'))) {
          item.localRepoDir = gitdir
        }
      } catch {
        // 未加入备份或路径算不出来时保持 null，界面按「没有本地备份」处理。
      }
      if (target.enabled && gitdir) {
        try {
          const versions = await listVersions({ fs, gitdir, depth: 500 })
          item.versionCount = versions.length
          if (versions.length > 0) {
            item.lastBackupAt = versions[0].timestamp
            item.lastMessage = versions[0].message
          }
        } catch {
          // 仓库不存在/损坏时按「从未备份」展示，不阻塞整个 overview。
        }
      }
      projects.push(item)
    }
    return {
      backupRoot: config.backupRoot,
      watchDirs: config.watchDirs,
      projects,
      schedule: config.schedule,
      aiMessageEnabled: config.aiMessageEnabled,
      githubConnected: !!config.github.token,
      githubLogin: config.github.login ?? null
    }
  }

  /**
   * 对单个项目做一次备份（按勾选的两个去向执行）。
   *
   * @param options.pushWhenSkipped 无变更时是否仍补推一次（手动备份兜住「上次推失败」；
   *        定时备份传 false —— 没更新就不该动远端）。
   */
  async backupNow(
    projectPath: string,
    message?: string,
    options: { pushWhenSkipped?: boolean; conflictPolicy?: 'skip' | 'overwrite' | 'ask' } = {}
  ): Promise<BackupOutcome> {
    const config = await this.configStore.load()
    const target = this.findTarget(config, projectPath)
    if (!target) throw new Error(`项目未启用备份：${projectPath}`)
    if (!target.nameConfirmed) throw new ProjectNeedsNameError(projectPath)
    if (!target.localEnabled && !target.githubEnabled) {
      throw new Error('这个项目还没有选择备份去向（本地 / GitHub）')
    }
    this.assertTargetsUsable(config, {
      local: target.localEnabled,
      github: target.githubEnabled
    })

    if (config.backupRoot !== '') await fsp.mkdir(config.backupRoot, { recursive: true })
    const gitdir = await this.gitdirFor(projectPath, config)
    // 新结构每个项目一个文件夹，先把 `<根>/<项目名>` 建好（只推 GitHub 时落在内部目录）。
    await fsp.mkdir(path.dirname(gitdir), { recursive: true })

    const customRules = target.customRulesText ? parseIgnoreLines(target.customRulesText) : undefined

    // 远端：勾了 GitHub 就用自动建仓（或已记住的仓库），否则沿用旧版固定地址。
    let remote: { url: string; token?: string; username?: string } | undefined
    let githubRepo: string | undefined = target.githubRepo ?? undefined
    if (target.githubEnabled) {
      if (!config.github.token) throw new Error('还没有填 GitHub Token，请先到 设置 → 项目备份 里填写')
      if (target.remoteUrl) {
        remote = { url: target.remoteUrl, token: target.remoteToken ?? config.github.token }
      } else if (target.githubRepo) {
        // 已经确认过的仓库：直接推，不再向 GitHub 询问。
        // 这里不能每次都探测——备份仓库推过一次之后就是「非空仓库」，
        // 再探测会被当成别人的仓库而拒绝，等于第二次备份必然失败。
        remote = {
          url: repoHttpsUrl(target.githubRepo),
          token: config.github.token,
          username: config.github.login || 'x-access-token'
        }
      } else {
        const login = config.github.login || (await getGithubLogin(config.github.token, this.githubFetch ?? fetch))
        const repoName = repoNameFor(target.name, target.path)
        const ensured = await ensureGithubRepo(
          config.github.token,
          login,
          repoName,
          this.githubFetch ?? fetch
        )
        githubRepo = ensured.fullName
        remote = { url: repoHttpsUrl(ensured.fullName), token: config.github.token, username: login }
        await this.configStore.update((cfg) => {
          const item = this.findTarget(cfg, projectPath)
          if (item) item.githubRepo = githubRepo
          if (cfg.github.login !== login) cfg.github.login = login
        })
      }
    }

    // 推送前一致性检测：远端有本地没有的提交时，强推会覆盖它们。
    // 缺省策略 skip（定时/批量不打扰人），手动单项目由 IPC 层抛成弹窗问一次。
    const conflictPolicy = options.conflictPolicy ?? 'skip'
    let remoteConflict: RemoteDivergence | null = null
    if (remote?.url) {
      const divergence = await checkRemoteDivergence({
        fs,
        gitdir,
        url: remote.url,
        token: remote.token
      })
      if (divergence.conflict) {
        if (conflictPolicy === 'overwrite') {
          // 用户明确选择覆盖：照常推。
        } else if (conflictPolicy === 'ask') {
          throw new RemoteConflictError(divergence)
        } else {
          remoteConflict = divergence
          remote = undefined // 本地照常备份，但不推送
        }
      }
    }

    const outcome = await backupProject({
      fs,
      dir: target.path,
      gitdir,
      message,
      customRules,
      remote,
      retryBaseDelayMs: this.pushRetryBaseDelayMs,
      // 推送走系统代理（有代理时）；检测失败/无代理自动直连，绝不影响备份本身。
      proxyAgent: await getPushProxyAgent()
    })

    // 无变更时也补一次推送：上次可能提交成功但推送失败。
    // 定时备份不允许这么做（没更新就不动远端），由调用方传 pushWhenSkipped: false 关掉。
    if (remoteConflict) {
      const n = remoteConflict.remoteAhead
      outcome.pushResult = {
        ok: false,
        conflict: true,
        remoteAhead: remoteConflict.remoteAhead,
        repo: githubRepo,
        error:
          n !== undefined
            ? `远端有 ${n} 个本地没有的新提交，为避免覆盖已跳过推送；本地备份已完成。可在另一台机器拉取后再推，或确认后选择覆盖`
            : '无法确认远端与本地的共同历史，为避免覆盖已跳过推送；本地备份已完成'
      }
    } else if (
      !outcome.pushResult &&
      target.githubEnabled &&
      remote &&
      outcome.status === 'skipped' &&
      options.pushWhenSkipped !== false
    ) {
      const pushed = await pushBackupToRemote({
        fs,
        gitdir,
        url: remote.url,
        token: remote.token,
        username: remote.username
      })
      outcome.pushResult = { ...pushed, repo: githubRepo }
    } else if (outcome.pushResult && githubRepo) {
      outcome.pushResult.repo = githubRepo
    }

    // 远端仓库被删除或改名：忘掉这个仓库名，下次备份重新探测/建仓。
    // 否则会一直对着一个不存在的地址推送，用户只能手动删项目重来。
    if (
      outcome.pushResult &&
      !outcome.pushResult.ok &&
      target.githubRepo &&
      // 只认「仓库不存在」这一类，DNS 失败（ENOTFOUND）等网络问题不能清记录。
      /HTTP Error: 404|repository not found/i.test(outcome.pushResult.error ?? '')
    ) {
      await this.configStore.update((cfg) => {
        const item = this.findTarget(cfg, projectPath)
        if (item) item.githubRepo = undefined
      })
    }
    // 备份会改写备份仓库，之前算过的新鲜度作废。
    this.localFreshnessCache.delete(projectPath)
    return outcome
  }

  /**
   * 批量备份（串行执行）：git 仓库同一时刻只允许一个写入者，
   * 并发反而容易踩锁，逐项跑也便于把每一项的结果单独反馈给界面。
   */
  async backupMany(
    projectPaths: string[],
    onProgress?: (result: ProjectBackupResult) => void
  ): Promise<ProjectBackupResult[]> {
    const results: ProjectBackupResult[] = []
    for (const projectPath of projectPaths) {
      const result = await this.backupOne(projectPath)
      results.push(result)
      try {
        onProgress?.(result)
      } catch {
        // 进度回调抛错不影响备份流程。
      }
    }
    return results
  }

  /** 备份单个项目但不抛异常，统一折成结果对象（批量备份复用）。 */
  async backupOne(projectPath: string): Promise<ProjectBackupResult> {
    const config = await this.configStore.load()
    const target = this.findTarget(config, projectPath)
    const name = target?.name ?? path.basename(projectPath)
    try {
      const outcome = await this.backupNow(projectPath)
      const githubOk = outcome.pushResult ? outcome.pushResult.ok : true
      return {
        path: projectPath,
        name,
        ok: githubOk,
        local: outcome,
        github: outcome.pushResult
          ? { ok: outcome.pushResult.ok, repo: outcome.pushResult.repo, error: outcome.pushResult.error }
          : undefined,
        error: outcome.pushResult && !outcome.pushResult.ok ? outcome.pushResult.error : undefined
      }
    } catch (error) {
      return {
        path: projectPath,
        name,
        ok: false,
        error: error instanceof Error ? error.message : String(error)
      }
    }
  }

  /** 该项目是否已经备份过至少一次（定时备份只跟进这类项目，避免给没见过的项目偷偷建仓）。 */
  async hasBackupHistory(projectPath: string): Promise<boolean> {
    const config = await this.configStore.load()
    const target = this.findTarget(config, projectPath)
    if (!target) return false
    try {
      const gitdir = this.gitdirForTarget(config.backupRoot, this.repoNameFor(config.projects, target))
      const versions = await listVersions({ fs, gitdir, depth: 1 })
      return versions.length > 0
    } catch {
      return false
    }
  }

  /** 版本时间线（新在前）。 */
  async listVersions(projectPath: string, depth = 100): Promise<BackupVersionEntry[]> {
    const config = await this.configStore.load()
    const gitdir = await this.gitdirFor(projectPath, config)
    return listVersions({ fs, gitdir, depth })
  }

  /** 两个版本之间的文件级对比。 */
  async diffVersions(projectPath: string, fromCommit: string, toCommit: string): Promise<VersionDiffResult> {
    const config = await this.configStore.load()
    const gitdir = await this.gitdirFor(projectPath, config)
    return diffVersions({ fs, gitdir, fromCommit, toCommit })
  }

  /** 某个文件在两个版本之间的行级对比。 */
  async diffFile(
    projectPath: string,
    fromCommit: string,
    toCommit: string,
    filepath: string
  ): Promise<{ rows: DiffLineRow[]; tooLarge: boolean }> {
    const config = await this.configStore.load()
    const gitdir = await this.gitdirFor(projectPath, config)
    return diffSingleFile({ fs, gitdir, fromCommit, toCommit, filepath })
  }
}

export const projectBackupService = new ProjectBackupService()
