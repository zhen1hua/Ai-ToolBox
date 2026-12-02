/**
 * 项目备份的配置（~/.xiaoma-guohe/project-backup-config.json）。
 *
 * 存的内容：备份根目录、要扫描的父目录、启用的项目、定时策略、
 * 各项目的远端推送地址，以及定时调度用的 lastAutoBackupAt。
 */

import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import type { ProjectBackupConfig, ProjectBackupSchedule, ProjectBackupTarget } from './types'

const CONFIG_DIR = '.xiaoma-guohe'
const CONFIG_FILE = 'project-backup-config.json'
const CONFIG_VERSION = 1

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
  return {
    path: target.path,
    name: typeof target.name === 'string' && target.name !== '' ? target.name : path.basename(target.path),
    enabled: target.enabled === true,
    remoteUrl: typeof target.remoteUrl === 'string' && target.remoteUrl !== '' ? target.remoteUrl : undefined,
    remoteToken: typeof target.remoteToken === 'string' && target.remoteToken !== '' ? target.remoteToken : undefined,
    customRulesText:
      typeof target.customRulesText === 'string' && target.customRulesText !== '' ? target.customRulesText : undefined,
    lastAutoBackupAt:
      typeof target.lastAutoBackupAt === 'number' && Number.isFinite(target.lastAutoBackupAt) && target.lastAutoBackupAt > 0
        ? target.lastAutoBackupAt
        : undefined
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
    aiMessageEnabled: config.aiMessageEnabled !== false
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
