/**
 * 规范同步 IPC 注册
 * 主进程只提供无状态工具：合并、读文件+hash、原子写、备份、回滚、选文件/目录。
 * 数据（原稿/挂载/baseVersion）在渲染层 IndexedDB，同步编排也在渲染层，
 * 因为主进程访问不到渲染层的 IndexedDB。
 */
import { ipcMain } from 'electron';
import {
  contentHash,
  readTextFile,
  atomicWriteFile,
  backupProjectFile,
  listBackups,
  restoreFromBackup,
  probePath,
  selectMarkdownFile,
  selectProjectDirectory,
} from './file-store';
import {
  threeWayMerge,
  parseConflictMarkers,
  resolveConflicts,
  type ConflictResolution,
} from './merge-engine';

export function registerSpecSyncIpcHandlers(): void {
  // 三方合并：返回带标记文本 + 冲突块列表
  ipcMain.handle(
    'spec:merge',
    (
      _e,
      args: { base: string; origin: string; target: string }
    ) => {
      return threeWayMerge(args.base ?? '', args.origin ?? '', args.target ?? '');
    }
  );

  // 解析冲突标记（供冲突列表 / 重新检测）
  ipcMain.handle('spec:parseConflicts', (_e, args: { text: string }) => {
    return parseConflictMarkers(args.text ?? '');
  });

  // 应用裁决：清除标记生成干净文本
  ipcMain.handle(
    'spec:resolveConflicts',
    (
      _e,
      args: { text: string; decisions: { index: number; choice: ConflictResolution }[] }
    ) => {
      return resolveConflicts(args.text ?? '', args.decisions ?? []);
    }
  );

  // 读文件并返回内容 + hash（用于原稿变化检测）
  ipcMain.handle('spec:readWithHash', async (_e, args: { filePath: string }) => {
    const content = await readTextFile(args.filePath);
    return { content, hash: contentHash(content) };
  });

  // 仅算 hash（不读全文的场景预留）
  ipcMain.handle('spec:hash', (_e, args: { content: string }) => {
    return contentHash(args.content ?? '');
  });

  // 原子写入
  ipcMain.handle(
    'spec:atomicWrite',
    async (_e, args: { filePath: string; content: string }) => {
      await atomicWriteFile(args.filePath, args.content);
      return { success: true };
    }
  );

  // 备份项目文件
  ipcMain.handle(
    'spec:backup',
    async (_e, args: { linkId: string; filePath: string }) => {
      return backupProjectFile(args.linkId, args.filePath);
    }
  );

  // 列出备份
  ipcMain.handle('spec:listBackups', async (_e, args: { linkId: string }) => {
    return listBackups(args.linkId);
  });

  // 回滚：从备份恢复到目标文件
  ipcMain.handle(
    'spec:restore',
    async (_e, args: { backupPath: string; targetPath: string }) => {
      await restoreFromBackup(args.backupPath, args.targetPath);
      return { success: true };
    }
  );

  // 探测路径状态（存在 / 是否目录 / 大小），不抛错
  ipcMain.handle('spec:probePath', async (_e, args: { filePath: string }) => {
    return probePath(args.filePath ?? '');
  });

  // 选择文件 / 目录
  ipcMain.handle('spec:selectFile', async () => selectMarkdownFile());
  ipcMain.handle('spec:selectDirectory', async () => selectProjectDirectory());
}
