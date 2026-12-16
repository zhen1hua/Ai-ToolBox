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
  isTranslationSkippedFresh,
  mergeTranslationRecord,
  parseAgentMetaTranslation,
  TRANSLATION_SKIP_RETRY_MS,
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

  it('「英文品牌 + 中文」的标题算合格译文（曾因占比不足 0.2 被误杀）', () => {
    // WordPress 性能 = 2 个汉字 / 11 个字符 ≈ 0.18，旧判据判「不像中文」→
    // 不落盘 → 每次打开角色库都重翻。判据改为「含汉字即合格」。
    const result = parseAgentMetaTranslation('{"title":"WordPress 性能","description":""}');
    expect(result.ok).toBe(true);
    expect(result.titleZh).toBe('WordPress 性能');

    const sql = parseAgentMetaTranslation('{"title":"SQL 优化师","description":""}');
    expect(sql.ok).toBe(true);
    expect(sql.titleZh).toBe('SQL 优化师');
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

describe('「无需翻译」的跳过标记', () => {
  const now = Date.parse('2026-12-15T12:00:00.000Z');

  it('有效期内不再重复排队', () => {
    expect(isTranslationSkippedFresh('2026-12-15T11:00:00.000Z', now)).toBe(true);
    // 差 1 秒到期仍算有效
    expect(
      isTranslationSkippedFresh(new Date(now - TRANSLATION_SKIP_RETRY_MS + 1000).toISOString(), now)
    ).toBe(true);
  });

  it('超过有效期后允许重试，换模型/改提示词能自愈', () => {
    expect(
      isTranslationSkippedFresh(new Date(now - TRANSLATION_SKIP_RETRY_MS - 1000).toISOString(), now)
    ).toBe(false);
  });

  it('空值或非法时间当作没有标记', () => {
    expect(isTranslationSkippedFresh('', now)).toBe(false);
    expect(isTranslationSkippedFresh('not-a-date', now)).toBe(false);
  });

  it('译出标题后跳过标记被清掉', () => {
    const merged = mergeTranslationRecord(record({ skippedAt: '2026-12-15T10:00:00.000Z' }), {
      contentHash: HASH,
      titleZh: '代码审查员',
    });
    expect(merged.titleZh).toBe('代码审查员');
    expect(merged.skippedAt).toBe('');
  });

  it('没译出标题时保留跳过时间', () => {
    const at = '2026-12-15T10:00:00.000Z';
    expect(mergeTranslationRecord(null, { contentHash: HASH, skippedAt: at }).skippedAt).toBe(at);
  });
});

describe('缺失简介：从原文摘录提炼', () => {
  it('原文没有简介时，指令要求根据摘录写一两句且不编造', () => {
    const prompt = buildAgentMetaTranslatePrompt('Analyze Answers', '', '# IDENTITY\nExtract key claims.');
    expect(prompt).toContain('原文摘录');
    expect(prompt).toContain('Extract key claims.');
    expect(prompt).toContain('不编造');
    expect(prompt).not.toContain('（空）');
  });

  it('原文有简介时仍按翻译处理，不进入摘录模式', () => {
    const prompt = buildAgentMetaTranslatePrompt('Code Reviewer', 'Expert reviewer', 'irrelevant excerpt');
    expect(prompt).toContain('逐句对应翻译');
    expect(prompt).not.toContain('irrelevant excerpt');
  });

  it('标题被判无需翻译时，合格的中文简介仍然返回', () => {
    const result = parseAgentMetaTranslation('{"title":"Academic Anthropologist","description":"田野观察。"}');
    expect(result.ok).toBe(false);
    expect(result.titleZh).toBe('');
    expect(result.descriptionZh).toBe('田野观察。');
  });

  it('标题失败时，不含中文的简介也要丢掉', () => {
    const result = parseAgentMetaTranslation('{"title":"Academic Anthropologist","description":"Field only."}');
    expect(result.ok).toBe(false);
    expect(result.descriptionZh).toBe('');
  });

  it('显式传入跳过标记时，即使同一次译出了标题也不清掉', () => {
    const at = '2026-12-15T10:00:00.000Z';
    const merged = mergeTranslationRecord(null, {
      contentHash: HASH,
      titleZh: '代码审查员',
      descriptionZh: '',
      skippedAt: at,
    });
    expect(merged.titleZh).toBe('代码审查员');
    expect(merged.skippedAt).toBe(at);
  });

  it('简介译出（无标题）也会清掉旧跳过标记', () => {
    const merged = mergeTranslationRecord(record({ skippedAt: '2026-12-15T10:00:00.000Z' }), {
      contentHash: HASH,
      descriptionZh: '田野观察。',
    });
    expect(merged.descriptionZh).toBe('田野观察。');
    expect(merged.skippedAt).toBe('');
  });
});
