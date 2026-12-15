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
  clearTranslationsReport,
  inspectTranslations,
  pruneTranslations,
  readTranslation,
  readTranslationByPrefix,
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

describe('按前缀读译文（提示词库只有 12 位锚点）', () => {
  const BLOB = `${'f'.repeat(11)}8${'0'.repeat(28)}`; // 完整 40 位

  it('12 位前缀能命中完整 SHA 的缓存', async () => {
    const dir = await tmpDir();
    await saveTranslation({ contentHash: BLOB, contentZh: '译文正文' }, dir);
    expect(await readTranslationByPrefix(BLOB.slice(0, 12), dir)).toMatchObject({ contentZh: '译文正文' });
    // 混合大小写也要命中：锚点统一小写，但调用方传什么样都兜住
    expect(await readTranslationByPrefix(BLOB.slice(0, 12).toUpperCase(), dir)).toMatchObject({ contentZh: '译文正文' });
  });

  it('没有命中返回 null；非法前缀（非十六进制/过长）同样返回 null', async () => {
    const dir = await tmpDir();
    await saveTranslation({ contentHash: BLOB, contentZh: '译文正文' }, dir);
    expect(await readTranslationByPrefix('deadbeefcafe', dir)).toBeNull();
    expect(await readTranslationByPrefix('', dir)).toBeNull();
    expect(await readTranslationByPrefix('zzzzzz', dir)).toBeNull();
    // 超过 40 位、带路径符号的一律拒绝，不进目录扫描
    expect(await readTranslationByPrefix(`${BLOB}${'0'.repeat(24)}`, dir)).toBeNull();
    expect(await readTranslationByPrefix('../evil', dir)).toBeNull();
  });

  it('目录不存在时返回 null，不抛错', async () => {
    const dir = await tmpDir();
    expect(await readTranslationByPrefix('deadbeefcafe', dir)).toBeNull();
  });
});

describe('译文索引', () => {
  it('只收标题/简介，且跳过空记录', async () => {
    const dir = await tmpDir();
    await saveTranslation({ contentHash: HASH_A, titleZh: '学术人类学家', descriptionZh: '田野观察' }, dir);
    await saveTranslation({ contentHash: HASH_B, contentZh: '只有正文没标题' }, dir);

    const index = await readTranslationIndex(dir);
    expect(Object.keys(index)).toEqual([HASH_A]);
    expect(index[HASH_A]).toEqual({
      titleZh: '学术人类学家',
      descriptionZh: '田野观察',
      skippedAt: '',
    });
  });

  it('「无需翻译」的跳过标记也进索引，前端才能不再重复排队', async () => {
    const dir = await tmpDir();
    await saveTranslation(
      { contentHash: HASH_B, skippedAt: '2026-12-15T10:00:00.000Z' },
      dir
    );

    const index = await readTranslationIndex(dir);
    // 没有标题也必须出现：漏掉它这条每次打开都会重翻
    expect(index[HASH_B]?.skippedAt).toBe('2026-12-15T10:00:00.000Z');
    expect(index[HASH_B]?.titleZh).toBe('');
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

describe('孤儿回收', () => {
  const HASH_C = 'c'.repeat(40);

  it('统计篇数、字节数与孤儿篇数', async () => {
    const dir = await tmpDir();
    await saveTranslation({ contentHash: HASH_A, titleZh: '学术人类学家' }, dir);
    await saveTranslation({ contentHash: HASH_B, titleZh: '学术地理学家' }, dir);

    const stats = await inspectTranslations([HASH_A], dir);
    expect(stats.count).toBe(2);
    expect(stats.bytes).toBeGreaterThan(0);
    expect(stats.orphanCount).toBe(1);
    expect(stats.orphanBytes).toBeGreaterThan(0);
  });

  it('没有清单时不把任何一篇算成孤儿（避免诱使用户一键删光）', async () => {
    const dir = await tmpDir();
    await saveTranslation({ contentHash: HASH_A, titleZh: '学术人类学家' }, dir);

    const stats = await inspectTranslations([], dir);
    expect(stats.count).toBe(1);
    expect(stats.orphanCount).toBe(0);
  });

  it('清单为空时拒绝清理，并保住现有译文', async () => {
    const dir = await tmpDir();
    await saveTranslation({ contentHash: HASH_A, titleZh: '学术人类学家' }, dir);

    await expect(pruneTranslations([], dir)).rejects.toThrow();
    expect(await readTranslation(HASH_A, dir)).not.toBeNull();
  });

  it('只删当前清单之外的，留下的仍可读', async () => {
    const dir = await tmpDir();
    await saveTranslation({ contentHash: HASH_A, titleZh: '学术人类学家' }, dir);
    await saveTranslation({ contentHash: HASH_B, titleZh: '学术地理学家' }, dir);
    await saveTranslation({ contentHash: HASH_C, titleZh: '学术历史学家' }, dir);

    const res = await pruneTranslations([HASH_A, HASH_C], dir);
    expect(res.removed).toBe(1);
    expect(res.bytes).toBeGreaterThan(0);

    expect(await readTranslation(HASH_B, dir)).toBeNull();
    expect((await readTranslation(HASH_A, dir))?.titleZh).toBe('学术人类学家');
    expect((await readTranslation(HASH_C, dir))?.titleZh).toBe('学术历史学家');
  });

  it('清理不碰非译文文件', async () => {
    const dir = await tmpDir();
    await fsp.mkdir(translationsDir(dir), { recursive: true });
    await fsp.writeFile(path.join(translationsDir(dir), 'notes.txt'), 'x', 'utf8');
    await saveTranslation({ contentHash: HASH_B, titleZh: '学术地理学家' }, dir);

    await pruneTranslations([HASH_A], dir);
    await expect(fsp.stat(path.join(translationsDir(dir), 'notes.txt'))).resolves.toBeTruthy();
  });

  it('清空回报删了几篇多少字节', async () => {
    const dir = await tmpDir();
    await saveTranslation({ contentHash: HASH_A, titleZh: '学术人类学家' }, dir);
    await saveTranslation({ contentHash: HASH_B, titleZh: '学术地理学家' }, dir);

    const res = await clearTranslationsReport(dir);
    expect(res.removed).toBe(2);
    expect(res.bytes).toBeGreaterThan(0);
    expect(await inspectTranslations([HASH_A], dir)).toMatchObject({ count: 0, orphanCount: 0 });
  });
});
