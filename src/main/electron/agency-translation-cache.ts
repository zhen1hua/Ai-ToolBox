/**
 * agency-agents 译文缓存（userData 落盘）
 *
 * 与清单缓存同目录（userData/agency-agents/translations/），同样是 runtime 派生产物：
 * 不进安装包、不进云同步，随卸载清理。
 *
 * 为什么一篇一个文件：
 * - 键是上游 blob SHA，天然按内容寻址：正文没改就命中，改了自动失效，不必手动清缓存；
 * - 逐篇原子写，译完一条落一条，进程中途退出最多丢当前这一篇，不会毁掉整张表；
 * - 列表只需要标题/简介，索引单独读一遍即可，不必把几百篇正文都载进内存。
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import { app } from 'electron';
import {
  isTranslationHash,
  mergeTranslationRecord,
  type AgencyTranslationIndex,
  type AgencyTranslationRecord,
} from '@shared/agency-agents-translation';
import { agencyCacheDir } from './agency-catalog-cache';

/** 译文子目录名（与清单文件同父目录） */
export const AGENCY_TRANSLATIONS_DIR = 'translations';

/** 译文目录；可注入，便于单测 */
export function translationsDir(dir?: string): string {
  return path.join(dir ?? agencyCacheDir(), AGENCY_TRANSLATIONS_DIR);
}

/** 单篇译文文件路径；hash 非法时抛错，避免拼出目录穿越路径 */
export function translationFilePath(contentHash: string, dir?: string): string {
  if (!isTranslationHash(contentHash)) {
    throw new Error('译文缓存键不是合法的 git SHA');
  }
  return path.join(translationsDir(dir), `${contentHash.toLowerCase()}.json`);
}

/** 读单篇译文；文件不存在或损坏一律返回 null，让调用方重新翻译 */
export async function readTranslation(
  contentHash: string,
  dir?: string
): Promise<AgencyTranslationRecord | null> {
  if (!isTranslationHash(contentHash)) return null;
  const hash = contentHash.toLowerCase();
  try {
    const raw = await fsp.readFile(translationFilePath(hash, dir), 'utf8');
    const data = JSON.parse(raw) as AgencyTranslationRecord | null;
    if (!data || typeof data !== 'object') return null;
    if (String(data.contentHash ?? '').toLowerCase() !== hash) return null;
    return {
      contentHash: hash,
      titleZh: typeof data.titleZh === 'string' ? data.titleZh : '',
      descriptionZh: typeof data.descriptionZh === 'string' ? data.descriptionZh : '',
      contentZh: typeof data.contentZh === 'string' ? data.contentZh : '',
      failedChunks: Array.isArray(data.failedChunks) ? data.failedChunks.filter(Number.isInteger) : [],
      model: typeof data.model === 'string' ? data.model : '',
      translatedAt: typeof data.translatedAt === 'string' ? data.translatedAt : '',
      skippedAt: typeof data.skippedAt === 'string' ? data.skippedAt : '',
    };
  } catch {
    return null;
  }
}

/**
 * 按前缀读译文：提示词库里的记录只存了 blob 前 12 位锚点（`blob:` 标签），拿不到完整 40 位 SHA。
 * 文件名以该前缀开头即命中。12 位前缀的碰撞概率可忽略，最坏后果只是显示了一篇
 * 邻近版本的译文，不会写坏任何数据，所以不做进一步确认。
 */
export async function readTranslationByPrefix(
  prefix: string,
  dir?: string
): Promise<AgencyTranslationRecord | null> {
  const sha = String(prefix ?? '').trim().toLowerCase();
  if (!/^[0-9a-f]{7,40}$/.test(sha)) return null;
  let files: string[];
  try {
    files = await fsp.readdir(translationsDir(dir));
  } catch {
    return null;
  }
  const hit = files.find((file) => file.endsWith('.json') && file.slice(0, -'.json'.length).startsWith(sha));
  if (!hit) return null;
  return readTranslation(hit.slice(0, -'.json'.length), dir);
}

/**
 * 写入译文（增量合并后原子写）。
 * 标题/简介与正文是两次独立请求，这里读旧再合并，避免后一次把前一次的字段清空。
 */
export async function saveTranslation(
  patch: Partial<AgencyTranslationRecord> & { contentHash: string },
  dir?: string
): Promise<AgencyTranslationRecord> {
  if (!isTranslationHash(patch.contentHash)) {
    throw new Error('译文缓存键不是合法的 git SHA');
  }
  // 统一小写：文件名、记录里的键、合并比对都用同一形态，避免大小写不同被判成两篇
  const hash = patch.contentHash.toLowerCase();
  const target = translationsDir(dir);
  await fsp.mkdir(target, { recursive: true });
  const previous = await readTranslation(hash, dir);
  const merged = mergeTranslationRecord(previous, { ...patch, contentHash: hash });
  const file = translationFilePath(hash, dir);
  const tmp = `${file}.${process.pid}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(merged), 'utf8');
  await fsp.rename(tmp, file);
  return merged;
}

/**
 * 读标题/简介索引，供列表把所有卡片一次性铺成中文。
 * 单个文件损坏只跳过它，不影响其余译文。
 */
export async function readTranslationIndex(dir?: string): Promise<AgencyTranslationIndex> {
  const target = translationsDir(dir);
  let files: string[];
  try {
    files = await fsp.readdir(target);
  } catch {
    return {};
  }
  const index: AgencyTranslationIndex = {};
  for (const file of files) {
    if (!file.endsWith('.json')) continue;
    const hash = file.slice(0, -'.json'.length);
    if (!isTranslationHash(hash)) continue;
    const record = await readTranslation(hash, dir);
    if (!record) continue;
    // 只有「跳过标记」的记录也必须进索引：前端靠它判断这条已经试过、别再排队。
    // 漏掉的话，被判无需翻译的条目每次打开角色库都会重发一次请求。
    if (!record.titleZh && !record.descriptionZh && !record.skippedAt) continue;
    index[hash] = {
      titleZh: record.titleZh,
      descriptionZh: record.descriptionZh,
      skippedAt: record.skippedAt,
    };
  }
  return index;
}

/** 清空全部译文（供「清除缓存」或清理数据时调用） */
export async function clearTranslations(dir?: string): Promise<void> {
  await fsp.rm(translationsDir(dir), { recursive: true, force: true });
}

/** 译文缓存占用情况；孤儿 = 当前清单里已不存在该 blob 的译文 */
export interface TranslationCacheStats {
  /** 磁盘上的译文篇数 */
  count: number;
  /** 译文目录总字节数 */
  bytes: number;
  /** 当前清单里已找不到对应角色的篇数（上游删了或内容改过） */
  orphanCount: number;
  /** 孤儿译文占用字节数 */
  orphanBytes: number;
}

interface CachedFile {
  hash: string;
  bytes: number;
}

/**
 * 列出译文文件及大小。
 * 只认 `<40位hex>.json`，其余（临时文件、损坏名）不统计也不删——
 * 清理接口的职责是回收孤儿译文，不是打扫别人的垃圾。
 */
async function listCachedFiles(dir?: string): Promise<CachedFile[]> {
  const target = translationsDir(dir);
  let files: string[];
  try {
    files = await fsp.readdir(target);
  } catch {
    return [];
  }
  const out: CachedFile[] = [];
  for (const file of files) {
    if (!file.endsWith('.json')) continue;
    const hash = file.slice(0, -'.json'.length);
    if (!isTranslationHash(hash)) continue;
    try {
      const stat = await fsp.stat(path.join(target, file));
      out.push({ hash: hash.toLowerCase(), bytes: stat.size });
    } catch {
      // 并发删除：跳过即可
    }
  }
  return out;
}

/**
 * 统计译文缓存。
 *
 * `keepHashes` 为空表示「不知道当前清单」——此时孤儿数按 0 报，
 * 避免在清单没加载出来时把整目录都标成过期、诱使用户一键删光。
 */
export async function inspectTranslations(
  keepHashes: readonly string[],
  dir?: string
): Promise<TranslationCacheStats> {
  const files = await listCachedFiles(dir);
  const keep = new Set(keepHashes.map((h) => String(h).toLowerCase()));
  let orphanCount = 0;
  let orphanBytes = 0;
  let bytes = 0;
  for (const file of files) {
    bytes += file.bytes;
    if (keep.size > 0 && !keep.has(file.hash)) {
      orphanCount += 1;
      orphanBytes += file.bytes;
    }
  }
  return { count: files.length, bytes, orphanCount, orphanBytes };
}

/**
 * 删除当前清单之外的译文（孤儿回收）。
 *
 * 护栏：`keepHashes` 为空时直接抛错。调用方拿不到清单就意味着无法判断谁过期，
 * 这时候「回收」等价于「全删」，必须在上一层的空清单分支就拦住。
 */
export async function pruneTranslations(
  keepHashes: readonly string[],
  dir?: string
): Promise<{ removed: number; bytes: number }> {
  if (keepHashes.length === 0) {
    throw new Error('没有当前清单，无法判断哪些译文已经过期');
  }
  const keep = new Set(keepHashes.map((h) => String(h).toLowerCase()));
  const files = await listCachedFiles(dir);
  let removed = 0;
  let bytes = 0;
  for (const file of files) {
    if (keep.has(file.hash)) continue;
    try {
      await fsp.rm(translationFilePath(file.hash, dir), { force: true });
      removed += 1;
      bytes += file.bytes;
    } catch {
      // 单篇删不掉不影响其余，统计按实际删掉的算
    }
  }
  return { removed, bytes };
}

/** 清空全部译文并回报删了多少（界面要显示结果，不能静默） */
export async function clearTranslationsReport(
  dir?: string
): Promise<{ removed: number; bytes: number }> {
  const files = await listCachedFiles(dir);
  const bytes = files.reduce((sum, file) => sum + file.bytes, 0);
  await clearTranslations(dir);
  return { removed: files.length, bytes };
}
