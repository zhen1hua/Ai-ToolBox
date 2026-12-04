import * as path from 'path';
import { fsService } from './fs-service';
import { app, dialog } from 'electron';
import { checkBackupDirectoryPath, type BackupDirectoryValidation } from '@shared/backup-directory';
import { getMainStrings } from '../electron/main-locale';
import { formatMainString } from '../electron/main-strings';

/** 文件选择框里的「CSV 文件」「JSON 文件」「所有文件」过滤项 */
function fileFilter(format: string): Electron.FileFilter {
  const strings = getMainStrings().fileDialog;
  return { name: formatMainString(strings.formatFiles, { format: format.toUpperCase() }), extensions: [format] };
}

function allFilesFilter(): Electron.FileFilter {
  return { name: getMainStrings().fileDialog.allFiles, extensions: ['*'] };
}

/**
 * 数据管理服务
 * 负责数据导入导出等管理功能
 */
export class DataManagementService {
  constructor() {
    console.log('DataManagementService: 正在初始化...');
  }

  /**
   * 选择导入文件
   */
  async selectImportFile(format: string): Promise<string | null> {
    const result = await dialog.showOpenDialog({
      title: getMainStrings().fileDialog.importTitle,
      filters: [fileFilter(format), allFilesFilter()],
      properties: ['openFile'],
    });

    return result.canceled ? null : result.filePaths[0];
  }

  /**
   * 选择导出路径
   */
  async selectExportPath(defaultName: string): Promise<string | null> {
    const fileExtension = defaultName.split('.').pop()?.toLowerCase();
    const filters = fileExtension === 'csv' || fileExtension === 'json'
      ? [fileFilter(fileExtension), allFilesFilter()]
      : [fileFilter('csv'), fileFilter('json'), allFilesFilter()];

    const result = await dialog.showSaveDialog({
      title: getMainStrings().fileDialog.exportTitle,
      defaultPath: defaultName,
      filters: filters,
    });

    return result.canceled ? null : result.filePath;
  }

  /**
   * 选择备份保存目录（只选文件夹，可新建）。返回绝对路径或 null（取消）。
   */
  async selectBackupDirectory(): Promise<string | null> {
    const result = await dialog.showOpenDialog({
      title: '选择备份保存目录',
      properties: ['openDirectory', 'createDirectory'],
    });
    return result.canceled || result.filePaths.length === 0 ? null : result.filePaths[0];
  }

  /**
   * 完整校验备份目录：先做字符串规则（非 C 盘、绝对路径），再实际探测可写。
   */
  async checkBackupDirectory(dirPath: string): Promise<BackupDirectoryValidation> {
    const basic = checkBackupDirectoryPath(dirPath);
    if (!basic.valid) return { valid: false, issue: basic.issue };
    try {
      const writable = await fsService.isWritable(dirPath);
      if (!writable) return { valid: false, issue: 'not-writable' };
      return { valid: true };
    } catch (error) {
      console.error('探测备份目录失败:', error);
      return { valid: false, issue: 'io-error' };
    }
  }

  /**
   * 旧备份目录（C 盘 userData/backups）里的备份数量。用于判断要不要提示一键迁移。
   */
  async getLegacyBackupCount(): Promise<number> {
    try {
      const legacyDir = path.join(app.getPath('userData'), 'backups');
      const files = await fsService.readDir(legacyDir);
      return files.filter(file => file.endsWith('.json')).length;
    } catch {
      return 0;
    }
  }

  /**
   * 把旧备份复制到新目录（不删原文件）。目标里已存在同名文件时跳过，避免覆盖新备份。
   */
  async migrateLegacyBackups(targetDir: string): Promise<{ copied: number; skipped: number; error?: string }> {
    const check = await this.checkBackupDirectory(targetDir);
    if (!check.valid) return { copied: 0, skipped: 0, error: check.issue };
    try {
      const legacyDir = path.join(app.getPath('userData'), 'backups');
      await fsService.ensureDir(targetDir);
      const files = await fsService.readDir(legacyDir);
      const jsonFiles = files.filter(file => file.endsWith('.json'));
      let copied = 0;
      let skipped = 0;
      for (const file of jsonFiles) {
        const target = path.join(targetDir, file);
        try {
          await fsService.stat(target);
          skipped++;
          continue;
        } catch {
          // 目标不存在，复制过去
        }
        await fsService.copyFile(path.join(legacyDir, file), target);
        copied++;
      }
      return { copied, skipped };
    } catch (error) {
      console.error('迁移旧备份失败:', error);
      return { copied: 0, skipped: 0, error: error instanceof Error ? error.message : '迁移失败' };
    }
  }

  /**
   * 写入文件
   */
  async writeFile(filePath: string, content: string): Promise<{ success: boolean; error?: string }> {
    try {
      await fsService.writeFile(filePath, content);
      return { success: true };
    } catch (error) {
      console.error('写入文件失败:', error);
      return { 
        success: false, 
        error: error instanceof Error ? error.message : '写入文件失败' 
      };
    }
  }

  /**
   * 读取文件
   */
  async readFile(filePath: string): Promise<{ success: boolean; content?: string; error?: string }> {
    try {
      const content = await fsService.readFile(filePath);
      return { success: true, content };
    } catch (error) {
      console.error('读取文件失败:', error);
      return { 
        success: false, 
        error: error instanceof Error ? error.message : '读取文件失败' 
      };
    }
  }
}

// 单例模式
export const dataManagementService = new DataManagementService();
