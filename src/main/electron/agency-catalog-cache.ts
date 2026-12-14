/**
 * agency-agents 清单缓存（userData 落盘）
 *
 * 清单是「可由上游重建的派生产物」，策略为 runtime：不进云同步、不进安装包。
 * 落盘目录 userData/agency-agents/ 随卸载清理；文件用原子写，避免中途退出
 * 留下半截 JSON 导致下次启动读到一个损坏的清单。
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import { app } from 'electron';
import type { AgencyCatalog } from '@shared/agency-agents-catalog';

/** 缓存文件名；避免与技能目录的 catalog.json 混淆 */
export const AGENCY_CATALOG_FILE = 'agency-agents-catalog.json';

/** 缓存目录（userData 下，卸载时可清理） */
export function agencyCacheDir(): string {
  return path.join(app.getPath('userData'), 'agency-agents');
}

/** 清单文件路径；目录参数可注入，便于单测 */
export function catalogFilePath(dir = agencyCacheDir()): string {
  return path.join(dir, AGENCY_CATALOG_FILE);
}

/** 读缓存；文件不存在或 JSON 损坏都返回 null（让调用方走重新拉取） */
export async function readCatalog(dir = agencyCacheDir()): Promise<AgencyCatalog | null> {
  try {
    const raw = await fsp.readFile(catalogFilePath(dir), 'utf8');
    const data = JSON.parse(raw) as AgencyCatalog | null;
    if (!data || typeof data !== 'object') return null;
    if (typeof data.commitSha !== 'string' || !Array.isArray(data.agents)) return null;
    return data;
  } catch {
    return null;
  }
}

/** 原子写：先写同目录临时文件再 rename，避免半截文件覆盖旧缓存 */
export async function writeCatalog(
  catalog: AgencyCatalog,
  dir = agencyCacheDir()
): Promise<void> {
  await fsp.mkdir(dir, { recursive: true });
  const target = catalogFilePath(dir);
  const tmp = `${target}.${process.pid}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(catalog), 'utf8');
  await fsp.rename(tmp, target);
}

/** 清空缓存（供用户手动「检查更新后重新拉取」或清理数据时调用） */
export async function clearCatalog(dir = agencyCacheDir()): Promise<void> {
  await fsp.rm(catalogFilePath(dir), { force: true });
}
