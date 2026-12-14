/**
 * 译文落盘缓存：确定性验证。
 *
 * 关注点：
 * 1. 键非法时**不能**拼出路径（会被当成目录穿越）；
 * 2. 标题与正文分两次写，后写的不许把先写的冲掉；
 * 3. 索引只读标题/简介；单个文件损坏不影响其余；
 * 4. 清理要真的清干净。
 */
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  AGENCY_TRANSLATIONS_DIR,
  clearTranslations,
  readTranslation,
  readTranslationIndex,
  saveTranslation,
  translationFilePath,
  translationsDir,
} from '@main/electron/agency-translation-cache';

const HASH_A = 'a'.repeat(40);
const HASH_B = 'b'.repeat(40);

const dirs: string[] = [];
async function tmpDir(): Promise<string> {
  const d = await fsp.mkdtemp(path.join(os.tmpdir(), 'agency-translation-test-'));
  dirs.push(d);
  return d;
}
afterEach(async () => {
  for (const d of dirs.splice(0)) await fsp.rm(d, { recursive: true, force: true }).catch(() => undefined);
});

describe('译文缓存路径', () => {
  it('落在 agency-agents/translations 下', async () => {
    const dir = await tmpDir();
    expect(translationsDir(dir)).toBe(path.join(dir, AGENCY_TRANSLATIONS_DIR));
    expect(translationFilePath(HASH_A, dir)).toBe(path.join(dir, AGENCY_TRANSLATIONS_DIR, `${HASH_A}.json`));
  });

  it('键非法时抛错，不产生文件路径', async () => {
    const dir = await tmpDir();
    expect(() => translationFilePath('../../evil', dir)).toThrow();
    expect(() => translationFilePath('', dir)).toThrow();
    await expect(saveTranslation({ contentHash: '../evil', titleZh: 'x' }, dir)).rejects.toThrow();
  });
});

describe('译文读写', () => {
  it('写入后可读回', async () => {
    const dir = await tmpDir();
    await saveTranslation({
      contentHash: HASH_A,
      titleZh: '学术人类学家',
      descriptionZh: '以田野观察研究人类行为。',
      contentZh: '正文译文',
      failedChunks: [],
      model: 'model-a',
      translatedAt: '2026-12-15T00:00:00.000Z',
    }, dir);

    const record = await readTranslation(HASH_A, dir);
    expect(record).toMatchObject({
      titleZh: '学术人类学家',
      descriptionZh: '以田野观察研究人类行为。',
      contentZh: '正文译文',
      model: 'model-a',
    });
  });

  it('先写标题、再写正文，标题不会被清空', async () => {
    const dir = await tmpDir();
    await saveTranslation({ contentHash: HASH_A, titleZh: '学术人类学家', model: 'model-a' }, dir);
    await saveTranslation({ contentHash: HASH_A, contentZh: '正文译文', failedChunks: [] }, dir);

    const record = await readTranslation(HASH_A, dir);
    expect(record?.titleZh).toBe('学术人类学家');
    expect(record?.contentZh).toBe('正文译文');
  });

  it('没写过的键返回 null', async () => {
    const dir = await tmpDir();
    expect(await readTranslation(HASH_B, dir)).toBeNull();
  });

  it('文件损坏返回 null，不抛错', async () => {
    const dir = await tmpDir();
    await fsp.mkdir(translationsDir(dir), { recursive: true });
    await fsp.writeFile(translationFilePath(HASH_A, dir), '{ 半截 json', 'utf8');
    expect(await readTranslation(HASH_A, dir)).toBeNull();
  });

  it('大小写不同的同一个 SHA 落到同一篇', async () => {
    const dir = await tmpDir();
    await saveTranslation({ contentHash: HASH_A.toUpperCase(), titleZh: '学术人类学家' }, dir);
    expect(await readTranslation(HASH_A, dir)).toMatchObject({ titleZh: '学术人类学家' });
  });
});

describe('译文索引', () => {
  it('只收标题/简介，且跳过空记录', async () => {
    const dir = await tmpDir();
    await saveTranslation({ contentHash: HASH_A, titleZh: '学术人类学家', descriptionZh: '田野观察' }, dir);
    await saveTranslation({ contentHash: HASH_B, contentZh: '只有正文没标题' }, dir);

    const index = await readTranslationIndex(dir);
    expect(Object.keys(index)).toEqual([HASH_A]);
    expect(index[HASH_A]).toEqual({ titleZh: '学术人类学家', descriptionZh: '田野观察' });
  });

  it('目录不存在时返回空索引', async () => {
    const dir = await tmpDir();
    expect(await readTranslationIndex(path.join(dir, 'nope'))).toEqual({});
  });

  it('跳过非 JSON 与非法文件名', async () => {
    const dir = await tmpDir();
    await fsp.mkdir(translationsDir(dir), { recursive: true });
    await fsp.writeFile(path.join(translationsDir(dir), 'notes.txt'), 'x', 'utf8');
    await fsp.writeFile(path.join(translationsDir(dir), 'bad.json'), '{}', 'utf8');
    await saveTranslation({ contentHash: HASH_A, titleZh: '学术人类学家' }, dir);

    const index = await readTranslationIndex(dir);
    expect(Object.keys(index)).toEqual([HASH_A]);
  });
});

describe('清理', () => {
  it('清空后读不到任何译文', async () => {
    const dir = await tmpDir();
    await saveTranslation({ contentHash: HASH_A, titleZh: '学术人类学家' }, dir);
    await clearTranslations(dir);

    expect(await readTranslation(HASH_A, dir)).toBeNull();
    expect(await readTranslationIndex(dir)).toEqual({});
  });
});
