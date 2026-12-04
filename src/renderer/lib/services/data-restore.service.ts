import { unwrapBackupData } from '@shared/backup-integrity'
import { PlatformDetector } from '@shared/platform'
import type { ImportResult } from '@shared/types/data-management'
import { DatabaseServiceManager } from './database-manager.service'
import { cloudSyncService, type CloudSyncRestoreSuspension } from './cloud-sync.service'
import { localBackupService } from './local-backup.service'
import { applyBackupUserConfig, pickBackupUserConfig } from './backup-user-config'

export interface RestorePreview {
  categories: number
  prompts: number
  promptVariables: number
  promptHistories: number
  aiConfigs: number
  quickOptimizationConfigs: number
  aiHistory: number
  settings: number
  total: number
}

export interface CoordinatedRestoreResult extends ImportResult {
  preview?: RestorePreview
  suspensions?: CloudSyncRestoreSuspension[]
  /** 备份里的用户配置（数据库/WebDAV/模型 Key）恢复情况 */
  userConfig?: { applied: number; error?: string }
}

export class DataRestoreService {
  private static instance: DataRestoreService
  private readonly database = DatabaseServiceManager.getInstance()

  static getInstance(): DataRestoreService {
    if (!DataRestoreService.instance) DataRestoreService.instance = new DataRestoreService()
    return DataRestoreService.instance
  }

  prepare(input: unknown): { data: any; preview: RestorePreview } {
    const data = unwrapBackupData(input)
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new Error('恢复数据格式无效')
    }
    const knownFields = [
      'categories', 'prompts', 'promptVariables', 'promptHistories',
      'aiConfigs', 'quickOptimizationConfigs', 'aiHistory', 'settings', 'syncTombstones'
    ]
    if (!knownFields.some(field => field in data)) {
      throw new Error('恢复数据不包含可恢复的数据表')
    }
    const count = (field: string) => Array.isArray((data as any)[field]) ? (data as any)[field].length : 0
    const preview: RestorePreview = {
      categories: count('categories'),
      prompts: count('prompts'),
      promptVariables: count('promptVariables'),
      promptHistories: count('promptHistories'),
      aiConfigs: count('aiConfigs'),
      quickOptimizationConfigs: count('quickOptimizationConfigs'),
      aiHistory: count('aiHistory'),
      settings: count('settings'),
      total: 0
    }
    preview.total = Object.entries(preview)
      .filter(([key]) => key !== 'total')
      .reduce((sum, [, value]) => sum + value, 0)
    return { data, preview }
  }

  async restore(input: unknown, options: {
    source: 'local-file' | 'cloud-backup'
    backupId?: string
  }): Promise<CoordinatedRestoreResult> {
    let preview: RestorePreview
    let data: any
    try {
      ({ data, preview } = this.prepare(input))
    } catch (error) {
      return {
        success: false,
        atomic: true,
        phase: 'validate',
        retryable: false,
        errorCode: 'INVALID_DATA',
        error: error instanceof Error ? error.message : String(error),
        message: '恢复数据校验失败'
      }
    }

    // 恢复会整体覆盖本机数据：先备份当前数据，备份失败就不继续，避免数据无法找回
    try {
      await localBackupService.createSafetyBackup('restore')
    } catch (error) {
      return {
        success: false,
        atomic: true,
        phase: 'prepare',
        retryable: true,
        error: error instanceof Error ? error.message : String(error),
        message: '恢复前没能备份当前数据，已取消恢复，本机数据没有变化',
        preview
      }
    }

    const result = await this.database.replaceAllData(data)
    if (!result.success) return { ...result, preview }
    const suspensions = await cloudSyncService.suspendEnabledStoragesAfterRestore(options)
    // 业务数据已替换成功，再回放备份里的连接配置；配置失败不回滚数据，只把原因带回界面。
    const userConfig = await this.restoreUserConfig(input)
    return { ...result, preview, suspensions, ...(userConfig ? { userConfig } : {}) }
  }

  /** 备份里带用户配置时才回放；移动端/Web 没有本地连接配置，跳过 */
  private async restoreUserConfig(input: unknown): Promise<{ applied: number; error?: string } | undefined> {
    const userConfig = pickBackupUserConfig(input)
    if (!userConfig) return undefined
    if (!PlatformDetector.isElectron()) {
      return { applied: 0, error: '当前平台不支持恢复数据库/WebDAV 等连接配置，请到桌面端导入' }
    }
    const applied = await applyBackupUserConfig(userConfig)
    if (!applied.ok) console.warn('恢复备份里的用户配置失败:', applied.error)
    return { applied: applied.applied, ...(applied.error ? { error: applied.error } : {}) }
  }
}

export const dataRestoreService = DataRestoreService.getInstance()
