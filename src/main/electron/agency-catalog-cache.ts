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
import {
  nameFromPath,
  rawAgentUrl,
  type AgencyAgentEntry,
  type AgencyCatalog,
} from '@shared/agency-agents-catalog';
import { nameFromSlug } from '@shared/prompt-source-adapters';
import { atomicWriteFile } from './fs-atomic';

/** 缓存文件名；避免与技能目录的 catalog.json 混淆 */
export const AGENCY_CATALOG_FILE = 'agency-agents-catalog.json';

/**
 * 活动来源的缓存目录覆盖：切换来源时由来源管理 IPC 设置。
 * 为空时保持兼容——仍读原来的 userData/agency-agents/ 目录。
 * 用模块级变量而非同步读注册表，是因为这里的调用者全是同步默认参数；
 * 注册表的异步读取发生在 IPC 入口（sources:switch / 启动初始化）。
 */
let activeCacheDirOverride: string | null = null;

/** 设置活动来源缓存目录；传 null 恢复默认（agency-agents） */
export function setAgencyCacheDirOverride(dir: string | null): void {
  activeCacheDirOverride = dir && dir.trim() ? dir : null;
}

/** 当前生效的缓存目录（userData 下，卸载时可清理） */
export function agencyCacheDir(): string {
  return activeCacheDirOverride ?? path.join(app.getPath('userData'), 'agency-agents');
}

/** 清单文件路径；目录参数可注入，便于单测 */
export function catalogFilePath(dir = agencyCacheDir()): string {
  return path.join(dir, AGENCY_CATALOG_FILE);
}

/**
 * 缓存里只认上游原始字段（path / blobSha / size / commitSha），其余派生字段按下面规则处理：
 *
 * - 显示名：缓存里的名字**不能一律按 agency 规则重算**。Fabric 的 role 是
 *   `analyze_answers` 这种下划线 slug，agency 规则会拼出「Analysis Analyze_answers」
 *   这种带分类前缀的垃圾名（还会被送进翻译模型，导致译文不合格被跳过）。
 *   只在两种情况重算：缓存没存名字；或命中旧版 agency 规则留下的重复部门前缀
 *   （role 本身带 `<division>-` 前缀，缓存名又以部门名开头）。其余保留适配器算好的名字。
 * - 下载地址则**必须保留清单写入时算好的 sourceUrl**：多来源的清单由各自
 *   适配器生成（repo 各不相同，如 fabric / awesome-prompts），若在这里用
 *   rawAgentUrl（写死 agency-agents repo）重算，会把新来源的 URL 拼成
 *   `agency-agents/<新来源 commit>/<新来源 path>` → 404。仅当缓存里的 URL
 *   不是合法 https（老缓存缺字段）时才回退派生，保持向后兼容。
 */
function refreshDerived(entry: AgencyAgentEntry, commitSha: string): AgencyAgentEntry {
  if (!entry || typeof entry.path !== 'string' || typeof entry.role !== 'string') return entry;
  const cachedUrl = (entry as { sourceUrl?: unknown }).sourceUrl;
  const sourceUrl = typeof cachedUrl === 'string' && /^https:\/\//.test(cachedUrl)
    ? cachedUrl
    : rawAgentUrl(commitSha, entry.path);
  const stored = typeof entry.nameFromPath === 'string' ? entry.nameFromPath.trim() : '';
  const division = typeof entry.division === 'string' ? entry.division : '';
  const divisionTitle = `${division.charAt(0).toUpperCase()}${division.slice(1)} `;
  const staleAgencyName = division !== ''
    && entry.role.startsWith(`${division}-`)
    && stored.startsWith(divisionTitle);
  const nextNameFromPath = !stored || staleAgencyName
    ? (entry.role.includes('_') ? nameFromSlug(entry.role) : nameFromPath(entry.division, entry.role))
    : stored;
  return {
    ...entry,
    nameFromPath: nextNameFromPath,
    sourceUrl,
  };
}

/**
 * 清单内存缓存（按文件路径 + mtime/size 命中）。
 *
 * 切换来源标签时，主进程会同时收到 sources:list（每个来源状态）、agency:listCatalog、
 * 译文索引等多次读取；以前每次都重新读 100~300KB JSON 并逐条 refreshDerived，
 * 切一次标签就卡一下。缓存后同一份未变更的清单只解析一次。
 */
interface CatalogCacheEntry {
  mtimeMs: number;
  size: number;
  catalog: AgencyCatalog;
}
const catalogCache = new Map<string, CatalogCacheEntry>();

/** 让某个目录（或缺省全部）的清单缓存失效；清缓存/删除来源后调用 */
export function invalidateCatalogCache(dir?: string): void {
  if (!dir) {
    catalogCache.clear();
    return;
  }
  catalogCache.delete(path.resolve(catalogFilePath(dir)));
}

function normalizeCatalog(data: AgencyCatalog): AgencyCatalog {
  return {
    ...data,
    agents: data.agents.map((entry) => refreshDerived(entry, data.commitSha)),
  };
}

/** 读缓存；文件不存在或 JSON 损坏都返回 null（让调用方走重新拉取） */
export async function readCatalog(dir = agencyCacheDir()): Promise<AgencyCatalog | null> {
  const file = catalogFilePath(dir);
  const key = path.resolve(file);
  let stat: { mtimeMs: number; size: number };
  try {
    stat = await fsp.stat(file);
  } catch {
    catalogCache.delete(key);
    return null;
  }
  const hit = catalogCache.get(key);
  if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) {
    return hit.catalog;
  }
  try {
    const raw = await fsp.readFile(file, 'utf8');
    const data = JSON.parse(raw) as AgencyCatalog | null;
    if (!data || typeof data !== 'object') return null;
    if (typeof data.commitSha !== 'string' || !Array.isArray(data.agents)) return null;
    const catalog = normalizeCatalog(data);
    catalogCache.set(key, { mtimeMs: stat.mtimeMs, size: stat.size, catalog });
    return catalog;
  } catch {
    return null;
  }
}

/** 原子写：先写同目录临时文件再 rename，避免半截文件覆盖旧缓存；同时刷新内存缓存 */
export async function writeCatalog(
  catalog: AgencyCatalog,
  dir = agencyCacheDir()
): Promise<void> {
  const file = catalogFilePath(dir);
  const content = JSON.stringify(catalog);
  await atomicWriteFile(file, content, 'utf8');
  const key = path.resolve(file);
  try {
    const stat = await fsp.stat(file);
    catalogCache.set(key, {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      catalog: normalizeCatalog(catalog),
    });
  } catch {
    catalogCache.delete(key);
  }
}

/** 清空缓存（供用户手动「检查更新后重新拉取」或清理数据时调用） */
export async function clearCatalog(dir = agencyCacheDir()): Promise<void> {
  catalogCache.delete(path.resolve(catalogFilePath(dir)));
  await fsp.rm(catalogFilePath(dir), { force: true });
}
