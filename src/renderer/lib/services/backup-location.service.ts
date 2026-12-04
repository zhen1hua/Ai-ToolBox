/**
 * 备份位置服务：设置备份目录、校验（非 C 盘 + 可写）、迁移 C 盘旧备份。
 *
 * 桌面端走主进程 IPC（选目录对话框 / 文件系统探测）；Web 端没有本地目录概念，
 * 全部降级为「始终就绪、无目录、无迁移」，与既有 Web 备份行为保持一致。
 */

import { PlatformDetector } from '@shared/platform';
import {
  BACKUP_DIRECTORY_SETTING_KEY,
  checkBackupDirectoryPath,
  isBackupLocationReady,
  type BackupDirectoryValidation
} from '@shared/backup-directory';
import { AppSettingsService } from './app-settings.service';

export interface BackupDirectorySetResult {
  success: boolean;
  issue?: string;
  error?: string;
  directory?: string;
}

export interface LegacyBackupMigrationResult {
  copied: number;
  skipped: number;
  error?: string;
}

function dataApi(): any {
  if (typeof window === 'undefined') return null;
  return (window as any).electronAPI?.data ?? null;
}

export const backupLocationService = {
  /** 当前配置的备份目录；未设置为空字符串。 */
  async getConfiguredDirectory(): Promise<string> {
    return AppSettingsService.getInstance().getStringValue(BACKUP_DIRECTORY_SETTING_KEY, '');
  },

  /** 桌面端是否已配置合法的非 C 盘目录；Web 端始终就绪。 */
  async isReady(): Promise<boolean> {
    if (!PlatformDetector.isElectron()) return true;
    const configured = await this.getConfiguredDirectory();
    return isBackupLocationReady(configured, true);
  },

  /** 弹出系统目录选择框；返回绝对路径或 null（取消 / 非桌面端）。 */
  async pickDirectory(): Promise<string | null> {
    const api = dataApi();
    if (!PlatformDetector.isElectron() || !api?.selectBackupDirectory) return null;
    try {
      return await api.selectBackupDirectory();
    } catch (error) {
      console.error('选择备份目录失败:', error);
      return null;
    }
  },

  /** 校验目录：先做字符串规则，再交给主进程做可写探测。 */
  async validateDirectory(dir: string): Promise<BackupDirectoryValidation> {
    const basic = checkBackupDirectoryPath(dir);
    if (!basic.valid) return { valid: false, issue: basic.issue };
    const api = dataApi();
    if (!PlatformDetector.isElectron() || !api?.checkBackupDirectory) return { valid: true };
    try {
      return await api.checkBackupDirectory(dir);
    } catch (error) {
      console.error('校验备份目录失败:', error);
      return { valid: false, issue: 'io-error' };
    }
  },

  /** 校验通过后写入设置。 */
  async setDirectory(dir: string): Promise<BackupDirectorySetResult> {
    const check = await this.validateDirectory(dir);
    if (!check.valid) return { success: false, issue: check.issue };
    try {
      await AppSettingsService.getInstance().setStringValue(
        BACKUP_DIRECTORY_SETTING_KEY,
        dir,
        '本地备份文件保存目录（不可位于 C 盘）'
      );
      return { success: true, directory: dir };
    } catch (error) {
      console.error('保存备份目录失败:', error);
      return { success: false, error: error instanceof Error ? error.message : '保存失败' };
    }
  },

  /** C 盘旧备份数量（仅桌面端）。 */
  async getLegacyBackupCount(): Promise<number> {
    const api = dataApi();
    if (!PlatformDetector.isElectron() || !api?.getLegacyBackupCount) return 0;
    try {
      return await api.getLegacyBackupCount();
    } catch {
      return 0;
    }
  },

  /** 一键迁移旧备份到当前目录（复制不删原文件）。 */
  async migrateLegacyBackups(targetDir: string): Promise<LegacyBackupMigrationResult> {
    const api = dataApi();
    if (!PlatformDetector.isElectron() || !api?.migrateLegacyBackups) {
      return { copied: 0, skipped: 0, error: '当前平台不支持迁移' };
    }
    try {
      return await api.migrateLegacyBackups(targetDir);
    } catch (error) {
      console.error('迁移旧备份失败:', error);
      return { copied: 0, skipped: 0, error: error instanceof Error ? error.message : '迁移失败' };
    }
  }
};
