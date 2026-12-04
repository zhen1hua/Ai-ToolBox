/**
 * 项目备份的配置（~/.xiaoma-guohe/project-backup-config.json）。
 *
 * 存的内容：备份根目录、要扫描的父目录、启用的项目、定时策略、
 * 各项目的远端推送地址，以及定时调度用的 lastAutoBackupAt。
 */

import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import type {
  ProjectBackupConfig,
  ProjectBackupSchedule,
  ProjectBackupTarget,
  ProjectGithubConfig
} from './types'

const CONFIG_DIR = '.xiaoma-guohe'
const CONFIG_FILE = 'project-backup-config.json'
/** v2：拆出 local/github 两个去向，并加了全局 GitHub 凭据。 */
const CONFIG_VERSION = 2

const DEFAULT_SCHEDULE: ProjectBackupSchedule = {
  mode: 'manual',
  intervalHours: 6,
  dailyTime: '12:00'
}

function normalizeSchedule(raw: unknown): ProjectBackupSchedule {
  const schedule = (raw ?? {}) as Partial<ProjectBackupSchedule>
  const mode: ProjectBackupSchedule['mode'] =
    schedule.mode === 'interval' || schedule.mode === 'daily' ? schedule.mode : 'manual'
  const intervalHours =
    typeof schedule.intervalHours === 'number' && Number.isFinite(schedule.intervalHours) && schedule.intervalHours >= 1
      ? Math.floor(schedule.intervalHours)
      : DEFAULT_SCHEDULE.intervalHours
  const dailyTime =
    typeof schedule.dailyTime === 'string' && /^\d{2}:\d{2}$/.test(schedule.dailyTime)
      ? schedule.dailyTime
      : DEFAULT_SCHEDULE.dailyTime
  return { mode, intervalHours, dailyTime }
}

function normalizeTarget(raw: unknown): ProjectBackupTarget | null {
  const target = (raw ?? {}) as Partial<ProjectBackupTarget>
  if (typeof target.path !== 'string' || target.path === '') return null

  const remoteUrl = typeof target.remoteUrl === 'string' && target.remoteUrl !== '' ? target.remoteUrl : undefined

  // v1 → v2 迁移：旧配置只有一个 enabled 总开关。
  // 勾着备份的项目一律视为「本地备份」，而填过远端地址的额外视为「GitHub 备份」，
  // 这样升级后行为与升级前完全一致，用户不用重新勾一遍。
  const isV2 = typeof target.localEnabled === 'boolean'
  const localEnabled = isV2 ? (target.localEnabled as boolean) : target.enabled === true
  const githubEnabled =
    typeof target.githubEnabled === 'boolean' ? target.githubEnabled : !!remoteUrl
  // 老配置里 enabled 就是唯一开关；新配置里它只是「参与定时/批量」的总闸。
  const enabled = isV2 ? target.enabled !== false : target.enabled === true

  return {
    path: target.path,
    name: typeof target.name === 'string' && target.name !== '' ? target.name : path.basename(target.path),
    // 旧配置里的项目名是自动取的目录名，升级后当作已确认，避免升级时集体弹起名弹窗。
    nameConfirmed: typeof target.nameConfirmed === 'boolean' ? target.nameConfirmed : true,
    // 两个去向都不选时总闸没有意义，统一置 false，界面显示为「未设置备份」。
    enabled: enabled && (localEnabled || githubEnabled),
    localEnabled,
    githubEnabled,
    githubRepo: typeof target.githubRepo === 'string' && target.githubRepo !== '' ? target.githubRepo : undefined,
    remoteUrl,
    remoteToken: typeof target.remoteToken === 'string' && target.remoteToken !== '' ? target.remoteToken : undefined,
    customRulesText:
      typeof target.customRulesText === 'string' && target.customRulesText !== '' ? target.customRulesText : undefined,
    lastAutoBackupAt:
      typeof target.lastAutoBackupAt === 'number' && Number.isFinite(target.lastAutoBackupAt) && target.lastAutoBackupAt > 0
        ? target.lastAutoBackupAt
        : undefined
  }
}

function normalizeGithub(raw: unknown): ProjectGithubConfig {
  const github = (raw ?? {}) as Partial<ProjectGithubConfig>
  return {
    token: typeof github.token === 'string' && github.token !== '' ? github.token : undefined,
    login: typeof github.login === 'string' && github.login !== '' ? github.login : undefined
  }
}

export function normalizeConfig(raw: unknown): ProjectBackupConfig {
  const config = (raw ?? {}) as Partial<ProjectBackupConfig>
  return {
    version: CONFIG_VERSION,
    backupRoot: typeof config.backupRoot === 'string' && config.backupRoot !== '' ? config.backupRoot : '',
    watchDirs: Array.isArray(config.watchDirs)
      ? config.watchDirs.filter((d): d is string => typeof d === 'string' && d !== '')
      : [],
    projects: Array.isArray(config.projects)
      ? (config.projects.map(normalizeTarget).filter((t): t is ProjectBackupTarget => t !== null))
      : [],
    schedule: normalizeSchedule(config.schedule),
    aiMessageEnabled: config.aiMessageEnabled !== false,
    github: normalizeGithub(config.github)
  }
}

export interface ProjectBackupConfigStoreOptions {
  /** 注入配置文件路径（测试用）；默认 ~/.xiaoma-guohe/project-backup-config.json。 */
  configPath?: string
}

export class ProjectBackupConfigStore {
  private configPath: string
  private cached: ProjectBackupConfig | null = null

  constructor(options: ProjectBackupConfigStoreOptions = {}) {
    this.configPath =
      options.configPath ?? path.join(os.homedir(), CONFIG_DIR, CONFIG_FILE)
  }

  /** 读取配置（带缓存）；文件不存在或损坏时返回默认配置。 */
  async load(): Promise<ProjectBackupConfig> {
    if (this.cached) return this.cached
    try {
      const content = await fsp.readFile(this.configPath, 'utf8')
      this.cached = normalizeConfig(JSON.parse(content))
    } catch {
      this.cached = normalizeConfig(null)
    }
    return this.cached
  }

  /** 保存配置。 */
  async save(config: ProjectBackupConfig): Promise<void> {
    this.cached = normalizeConfig(config)
    await fsp.mkdir(path.dirname(this.configPath), { recursive: true })
    await fsp.writeFile(this.configPath, JSON.stringify(this.cached, null, 2), 'utf8')
  }

  /** 修改配置（读 → 改 → 写）。 */
  async update(mutate: (config: ProjectBackupConfig) => void): Promise<ProjectBackupConfig> {
    const config = await this.load()
    mutate(config)
    await this.save(config)
    return config
  }
}
