/**
 * 译文记录与标题/简介翻译的确定性验证。
 *
 * 这里盯三件事：
 * 1. 缓存键必须是 git SHA 形态——它会被拼进文件路径；
 * 2. 合并写入只能「补空」，不能把已经译好的字段冲掉（标题与正文是两次请求）；
 * 3. 标题译文必须真有中文，模型把英文抄回来时宁可判失败、继续显示英文原名。
 */
import { describe, expect, it } from 'vitest';
import {
  buildAgentMetaTranslatePrompt,
  emptyTranslationRecord,
  extractFirstJsonObject,
  hasTranslationContent,
  isTranslationHash,
  mergeTranslationRecord,
  parseAgentMetaTranslation,
  type AgencyTranslationRecord,
} from '@shared/agency-agents-translation';

const HASH = 'a'.repeat(40);

function record(patch: Partial<AgencyTranslationRecord> = {}): AgencyTranslationRecord {
  return { ...emptyTranslationRecord(HASH), ...patch };
}

describe('译文缓存键', () => {
  it('接受 git blob SHA', () => {
    expect(isTranslationHash(HASH)).toBe(true);
    expect(isTranslationHash('dca2ec4')).toBe(true);
  });

  it('拒绝会拼进路径的可疑值', () => {
    for (const bad of ['', '..', '../../etc/passwd', 'a/b', 'A'.repeat(65), 'zz']) {
      expect(isTranslationHash(bad)).toBe(false);
    }
  });
});

describe('译文记录合并', () => {
  it('先译标题、后译正文时不会把标题冲掉', () => {
    const first = mergeTranslationRecord(null, {
      contentHash: HASH, titleZh: '学术人类学家', descriptionZh: '做田野观察',
      model: 'm1', translatedAt: '2026-12-15T00:00:00.000Z',
    });
    const second = mergeTranslationRecord(first, {
      contentHash: HASH, contentZh: '正文译文', failedChunks: [],
    });

    expect(second.titleZh).toBe('学术人类学家');
    expect(second.descriptionZh).toBe('做田野观察');
    expect(second.contentZh).toBe('正文译文');
    expect(second.model).toBe('m1');
  });

  it('contentHash 变了就按新记录重来，不继承旧译文', () => {
    const old = record({ titleZh: '旧标题', contentZh: '旧正文' });
    const next = mergeTranslationRecord(old, { contentHash: 'b'.repeat(40), titleZh: '新标题' });

    expect(next.titleZh).toBe('新标题');
    expect(next.contentZh).toBe('');
  });

  it('正文重译成功时清掉旧的失败块记录', () => {
    const old = record({ contentZh: '半成品', failedChunks: [1, 2] });
    const next = mergeTranslationRecord(old, { contentHash: HASH, contentZh: '完整译文', failedChunks: [] });

    expect(next.failedChunks).toEqual([]);
  });

  it('空白字符串不会覆盖已有译文', () => {
    const old = record({ titleZh: '学术人类学家' });
    const next = mergeTranslationRecord(old, { contentHash: HASH, titleZh: '   ' });

    expect(next.titleZh).toBe('学术人类学家');
  });
});

describe('标题/简介译文解析', () => {
  it('接受标准 JSON', () => {
    const result = parseAgentMetaTranslation('{"title":"学术人类学家","description":"以田野观察研究人类行为。"}');
    expect(result).toMatchObject({ ok: true, titleZh: '学术人类学家', descriptionZh: '以田野观察研究人类行为。' });
  });

  it('剥掉代码围栏与开场白后仍能解析', () => {
    const raw = '好的，结果如下：\n```json\n{"title":"代码审查员","description":"审查代码质量与安全。"}\n```';
    expect(parseAgentMetaTranslation(raw)).toMatchObject({ ok: true, titleZh: '代码审查员' });
  });

  it('标题是英文原文时判失败，不假装译过', () => {
    const result = parseAgentMetaTranslation('{"title":"Academic Anthropologist","description":"田野观察。"}');
    expect(result.ok).toBe(false);
    expect(result.titleZh).toBe('');
  });

  it('标题为空时判失败', () => {
    expect(parseAgentMetaTranslation('{"title":"","description":"田野观察。"}').ok).toBe(false);
  });

  it('简介是英文时保留标题、丢掉简介', () => {
    const result = parseAgentMetaTranslation('{"title":"学术人类学家","description":"Field observation only."}');
    expect(result.ok).toBe(true);
    expect(result.titleZh).toBe('学术人类学家');
    expect(result.descriptionZh).toBe('');
  });

  it('非 JSON 输出判失败', () => {
    expect(parseAgentMetaTranslation('学术人类学家：做田野观察').ok).toBe(false);
  });

  it('简介为空是合法的（上游本来没写）', () => {
    expect(parseAgentMetaTranslation('{"title":"学术人类学家","description":""}'))
      .toMatchObject({ ok: true, titleZh: '学术人类学家', descriptionZh: '' });
  });
});

describe('提取 JSON 对象', () => {
  it('从前后夹带说明的文本里取出第一个完整对象', () => {
    expect(extractFirstJsonObject('说明 {"a":{"b":1}} 尾巴')).toBe('{"a":{"b":1}}');
  });

  it('字符串里的花括号不打断匹配', () => {
    expect(extractFirstJsonObject('{"title":"含 } 的标题"}')).toBe('{"title":"含 } 的标题"}');
  });

  it('没有对象时返回 null', () => {
    expect(extractFirstJsonObject('没有 JSON')).toBeNull();
  });
});

describe('翻译指令', () => {
  it('带上名称与简介，并要求只输出 JSON', () => {
    const prompt = buildAgentMetaTranslatePrompt('Academic Anthropologist', 'Field researcher.');
    expect(prompt).toContain('Academic Anthropologist');
    expect(prompt).toContain('Field researcher.');
    expect(prompt).toContain('{"title"');
  });

  it('简介为空时明确标注，避免模型自行编造', () => {
    expect(buildAgentMetaTranslatePrompt('Planner', '')).toContain('（空）');
  });
});

describe('是否有可展示译文', () => {
  it('任一字段非空即算有', () => {
    expect(hasTranslationContent(null)).toBe(false);
    expect(hasTranslationContent(record())).toBe(false);
    expect(hasTranslationContent(record({ titleZh: '学术人类学家' }))).toBe(true);
    expect(hasTranslationContent(record({ contentZh: '正文' }))).toBe(true);
  });
});
