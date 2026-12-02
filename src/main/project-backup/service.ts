/**
 * 项目备份的服务层：配置、扫描、备份、版本与 diff 的统一入口。
 * IPC 层（electron/project-backup-ipc.ts）只做参数搬运，逻辑都在这里。
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'

import {
  ProjectBackupConfigStore,
  backupProject,
  diffSingleFile,
  diffVersions,
  gitdirForProject,
  listVersions,
  scanProjects,
  type BackupOutcome,
  type BackupVersionEntry,
  type DiscoveredProject,
  type IgnoreRule
} from './index'
import { parseIgnoreLines } from './ignore'
import type { DiffLineRow, VersionDiffResult } from './diff'
import type { ProjectBackupConfig, ProjectBackupSchedule } from './types'

export interface ProjectOverviewItem {
  path: string
  name: string
  enabled: boolean
  /** 最近一次备份时间（毫秒时间戳）；从未备份为 null。 */
  lastBackupAt: number | null
  /** 备份仓库里的版本总数。 */
  versionCount: number
  /** 最近一条提交说明。 */
  lastMessage: string | null
  /** 自定义排除规则文本（编辑弹窗回显用）。 */
  customRulesText: string | null
}

export interface ProjectBackupOverview {
  backupRoot: string
  watchDirs: string[]
  projects: ProjectOverviewItem[]
  schedule: ProjectBackupSchedule
}

export class ProjectBackupService {
  private configStore: ProjectBackupConfigStore

  constructor(configStore?: ProjectBackupConfigStore) {
    this.configStore = configStore ?? new ProjectBackupConfigStore()
  }

  /** 项目在备份根里的裸仓库目录名；同名项目用路径哈希消歧。 */
  private repoNameFor(projects: { path: string; name: string }[], target: { path: string; name: string }): string {
    const collisions = projects.filter((p) => p.name === target.name && p.path !== target.path)
    if (collisions.length === 0) return target.name
    const hash = crypto.createHash('sha1').update(target.path).digest('hex').slice(0, 8)
    return `${target.name}-${hash}`
  }

  private async gitdirFor(projectPath: string, config: ProjectBackupConfig): Promise<string> {
    const target = config.projects.find((p) => p.path === projectPath)
    if (!target) throw new Error(`项目未启用备份：${projectPath}`)
    const repoName = this.repoNameFor(config.projects, target)
    return gitdirForProject(config.backupRoot, repoName)
  }

  async getConfig(): Promise<ProjectBackupConfig> {
    return this.configStore.load()
  }

  async setBackupRoot(root: string): Promise<ProjectBackupConfig> {
    await fsp.mkdir(root, { recursive: true })
    return this.configStore.update((config) => {
      config.backupRoot = root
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

  async addProject(projectPath: string, name?: string): Promise<ProjectBackupConfig> {
    const resolved = path.resolve(projectPath)
    return this.configStore.update((config) => {
      if (config.projects.some((p) => p.path === resolved)) return
      config.projects.push({
        path: resolved,
        name: name ?? path.basename(resolved),
        enabled: true
      })
    })
  }

  async removeProject(projectPath: string): Promise<ProjectBackupConfig> {
    return this.configStore.update((config) => {
      config.projects = config.projects.filter((p) => p.path !== projectPath)
    })
  }

  async setProjectEnabled(projectPath: string, enabled: boolean): Promise<ProjectBackupConfig> {
    return this.configStore.update((config) => {
      const target = config.projects.find((p) => p.path === projectPath)
      if (target) target.enabled = enabled
    })
  }

  /** 设置用户自定义排除规则（.gitignore 语法文本，按行）。 */
  async setCustomRules(projectPath: string, rulesText: string): Promise<ProjectBackupConfig> {
    return this.configStore.update((config) => {
      const target = config.projects.find((p) => p.path === projectPath)
      if (!target) return
      target.customRulesText = rulesText === '' ? undefined : rulesText
    })
  }

  async getOverview(): Promise<ProjectBackupOverview> {
    const config = await this.configStore.load()
    const projects: ProjectOverviewItem[] = []
    for (const target of config.projects) {
      const item: ProjectOverviewItem = {
        path: target.path,
        name: target.name,
        enabled: target.enabled,
        lastBackupAt: null,
        versionCount: 0,
        lastMessage: null,
        customRulesText: target.customRulesText ?? null
      }
      if (config.backupRoot !== '' && target.enabled) {
        try {
          const gitdir = await this.gitdirFor(target.path, config)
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
      schedule: config.schedule
    }
  }

  /** 对单个项目做一次备份。 */
  async backupNow(projectPath: string, message?: string): Promise<BackupOutcome> {
    const config = await this.configStore.load()
    if (config.backupRoot === '') {
      throw new Error('尚未设置备份位置，请先在设置里选择备份根目录')
    }
    const target = config.projects.find((p) => p.path === projectPath)
    if (!target) throw new Error(`项目未启用备份：${projectPath}`)
    await fsp.mkdir(config.backupRoot, { recursive: true })
    const gitdir = await this.gitdirFor(projectPath, config)

    // 自定义排除规则（存配置里的文本）。
    const customRules = target.customRulesText ? parseIgnoreLines(target.customRulesText) : undefined

    return backupProject({ fs, dir: target.path, gitdir, message, customRules })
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
