/**
 * 规范同步的文件工具：内容哈希、原子写入、备份、回滚、选择目录。
 * 所有文件操作在主进程完成，通过 IPC 暴露给渲染层。
 */
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import crypto from 'crypto';
import { dialog } from 'electron';

/** 备份根目录：~/.aigist/spec-sync/backups/<linkId>/<时间戳>.md */
const BACKUP_ROOT = path.join(os.homedir(), '.aigist', 'spec-sync', 'backups');

/** 计算内容 SHA-256，用于「同步时自动检测原稿是否变化」 */
export function contentHash(content: string): string {
  return crypto.createHash('sha256').update(content, 'utf8').digest('hex');
}

/** 读取文本文件（utf-8）；文件不存在时抛出可读错误 */
export async function readTextFile(filePath: string): Promise<string> {
  return fs.readFile(filePath, 'utf8');
}

/**
 * 原子写入：先写同目录临时文件，再 rename 覆盖目标。
 * 中途失败不会写坏目标文件（rename 在 NTFS 上为原子替换）。
 */
export async function atomicWriteFile(filePath: string, content: string): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${Date.now()}.tmp`);
  try {
    await fs.writeFile(tmp, content, 'utf8');
    await fs.rename(tmp, filePath);
  } catch (error) {
    // 清理可能残留的临时文件
    try { await fs.unlink(tmp); } catch { /* ignore */ }
    throw error;
  }
}

/**
 * 备份项目文件到软件私有目录。
 * @param linkId 挂载关系标识（作为备份子目录名）
 * @param filePath 项目内文件绝对路径
 * @returns 备份文件绝对路径；源文件不存在时返回 null
 */
export async function backupProjectFile(linkId: string, filePath: string): Promise<string | null> {
  let content: string;
  try {
    content = await fs.readFile(filePath, 'utf8');
  } catch {
    return null; // 项目文件尚不存在，无需备份
  }
  const dir = path.join(BACKUP_ROOT, linkId);
  await fs.mkdir(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupPath = path.join(dir, `${stamp}.md`);
  await fs.writeFile(backupPath, content, 'utf8');
  return backupPath;
}

/** 列出某挂载关系的备份（按时间倒序） */
export async function listBackups(linkId: string): Promise<{ path: string; mtime: Date }[]> {
  const dir = path.join(BACKUP_ROOT, linkId);
  try {
    const names = await fs.readdir(dir);
    const entries = await Promise.all(
      names.map(async (name) => {
        const p = path.join(dir, name);
        const stat = await fs.stat(p);
        return { path: p, mtime: stat.mtime };
      })
    );
    return entries.sort((a, b) => b.mtime.getTime() - a.mtime.getTime());
  } catch {
    return [];
  }
}

/** 从备份恢复到项目文件（原子写） */
export async function restoreFromBackup(backupPath: string, targetPath: string): Promise<void> {
  const content = await fs.readFile(backupPath, 'utf8');
  await atomicWriteFile(targetPath, content);
}

/** 选择原稿文件（仅 .md），返回绝对路径或 null（取消） */
export async function selectMarkdownFile(): Promise<string | null> {
  const result = await dialog.showOpenDialog({
    title: '选择 Markdown 原稿文件',
    filters: [
      { name: 'Markdown 文件', extensions: ['md', 'markdown'] },
      { name: '所有文件', extensions: ['*'] },
    ],
    properties: ['openFile'],
  });
  return result.canceled || result.filePaths.length === 0 ? null : result.filePaths[0];
}

/** 选择项目目录，返回绝对路径或 null（取消） */
export async function selectProjectDirectory(): Promise<string | null> {
  const result = await dialog.showOpenDialog({
    title: '选择项目目录',
    properties: ['openDirectory', 'createDirectory'],
  });
  return result.canceled || result.filePaths.length === 0 ? null : result.filePaths[0];
}
