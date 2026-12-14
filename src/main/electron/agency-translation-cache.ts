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
    };
  } catch {
    return null;
  }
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
    if (!record.titleZh && !record.descriptionZh) continue;
    index[hash] = { titleZh: record.titleZh, descriptionZh: record.descriptionZh };
  }
  return index;
}

/** 清空全部译文（供「清除缓存」或清理数据时调用） */
export async function clearTranslations(dir?: string): Promise<void> {
  await fsp.rm(translationsDir(dir), { recursive: true, force: true });
}
