import { describe, expect, it } from 'vitest';
import {
  assembleTranslation,
  buildAgentTranslatePrompt,
  checkTranslation,
  cjkRatio,
  formatTranslateProgress,
  needsTranslation,
  splitForTranslation,
  stripOuterFence,
  stripTranslationPreamble,
} from '../../src/shared/agency-agents-translate';

/** 生成指定长度的段落文本 */
function paragraph(prefix: string, chars: number): string {
  return `${prefix} ${'word '.repeat(Math.ceil(chars / 5)).slice(0, chars)}`;
}

describe('needsTranslation', () => {
  it('英文源需要翻译', () => {
    expect(needsTranslation({ sourceLanguage: 'en', content: 'You are a reviewer.' })).toBe(true);
  });

  it('中文源不翻译：再走一遍模型只会引入改写风险', () => {
    expect(needsTranslation({ sourceLanguage: 'zh', content: '你是一名代码审查员。' })).toBe(false);
  });

  it('空正文不翻译', () => {
    expect(needsTranslation({ sourceLanguage: 'en', content: '   \n ' })).toBe(false);
  });
});

describe('splitForTranslation', () => {
  it('短文本原样返回单块', () => {
    const text = '# Role\n\nYou are a reviewer.\n';
    expect(splitForTranslation(text)).toEqual([text]);
  });

  it('空白文本返回空数组', () => {
    expect(splitForTranslation('   \n\n ')).toEqual([]);
  });

  it('切块后 join 与原文逐字一致（段落结构不被切碎）', () => {
    const text = Array.from({ length: 12 }, (_, i) => `## 小节 ${i}\n\n${paragraph(`段落${i}`, 500)}`)
      .join('\n\n');
    const chunks = splitForTranslation(text, 1200);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.join('\n')).toBe(text);
  });

  it('优先在空行处切，不把段落劈开', () => {
    const block = (i: number) => `## 小节 ${i}\n\n${paragraph(`段落${i}`, 400)}`;
    const text = [block(1), block(2), block(3), block(4)].join('\n\n');
    const chunks = splitForTranslation(text, 900);
    // 每块都应从标题行开始，说明切点落在段落之间
    for (const chunk of chunks) {
      expect(chunk.startsWith('## 小节')).toBe(true);
    }
  });

  it('代码围栏内部不切', () => {
    const code = '```ts\n' + Array.from({ length: 40 }, (_, i) => `const v${i} = ${i};`).join('\n') + '\n```';
    const text = `${paragraph('前文', 700)}\n\n${code}\n\n${paragraph('后文', 700)}`;
    const chunks = splitForTranslation(text, 500);
    for (const chunk of chunks) {
      // 围栏要么完整出现，要么完全不出现，不能出现半截
      const fences = (chunk.match(/```/g) || []).length;
      expect(fences % 2).toBe(0);
    }
    expect(chunks.join('\n')).toBe(text);
  });

  it('没有空行的紧凑文本也能按上限切开', () => {
    const text = Array.from({ length: 200 }, (_, i) => `- 条目 ${i} ${'细节 '.repeat(10)}`).join('\n');
    const chunks = splitForTranslation(text, 1000);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.join('\n')).toBe(text);
  });

  it('末尾过短的块并入前一块，不产生碎片请求', () => {
    const text = `${paragraph('正文', 1500)}\n\n短尾`;
    const chunks = splitForTranslation(text, 700);
    expect(chunks[chunks.length - 1].length).toBeGreaterThanOrEqual(200);
    expect(chunks.join('\n')).toBe(text);
  });
});

describe('buildAgentTranslatePrompt', () => {
  const prompt = buildAgentTranslatePrompt('You are a reviewer.', 1, 3);

  it('包含段序号与原文', () => {
    expect(prompt).toContain('第 2/3 段');
    expect(prompt).toContain('You are a reviewer.');
  });

  it('明确禁止增删、总结与夹带解释', () => {
    expect(prompt).toContain('不增、不删、不概括、不总结');
    expect(prompt).toContain('只输出译文本身');
  });

  it('要求代码与专有名词保持原文', () => {
    expect(prompt).toContain('保持原文，不翻译');
    expect(prompt).toContain('API');
  });
});

describe('stripOuterFence / stripTranslationPreamble', () => {
  it('剥掉整段 markdown 围栏', () => {
    expect(stripOuterFence('```markdown\n# 标题\n正文\n```')).toBe('# 标题\n正文');
    expect(stripOuterFence('```\n纯围栏\n```')).toBe('纯围栏');
  });

  it('不碰正文里的局部围栏', () => {
    const text = '说明\n\n```ts\nconst a = 1;\n```\n\n结尾';
    expect(stripOuterFence(text)).toBe(text);
  });

  it('去掉常见开场白', () => {
    expect(stripTranslationPreamble('以下是译文：\n\n# 标题')).toBe('# 标题');
    expect(stripTranslationPreamble('译文：\n内容')).toBe('内容');
    expect(stripTranslationPreamble('# 标题')).toBe('# 标题');
  });
});

describe('cjkRatio', () => {
  it('中英混合按字符占比计算', () => {
    expect(cjkRatio('纯中文')).toBe(1);
    expect(cjkRatio('english')).toBe(0);
    expect(cjkRatio('中文 English')).toBeCloseTo(2 / 9, 5);
    expect(cjkRatio('12345')).toBe(0);
  });
});

describe('checkTranslation', () => {
  const source = 'You are a senior code reviewer. Focus on readability and security.';

  it('正常译文通过', () => {
    const result = checkTranslation('你是一名资深代码审查员。关注可读性与安全性。', source);
    expect(result.ok).toBe(true);
    expect(result.text).toBe('你是一名资深代码审查员。关注可读性与安全性。');
  });

  it('模型把英文原样吐回来时判为不合格（不能假装是译文）', () => {
    const result = checkTranslation(source, source);
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('不像中文译文');
  });

  it('夹带大段解释导致长度明显超出时判为不合格', () => {
    const bloated = `你是一名资深代码审查员。${'以下是详细说明。'.repeat(40)}`;
    const result = checkTranslation(bloated, source);
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('疑似夹带解释');
  });

  it('译文过短（被截断）判为不合格', () => {
    const result = checkTranslation('你', source);
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('疑似被截断');
  });

  it('空输出判为不合格', () => {
    expect(checkTranslation('   ', source)).toEqual({ ok: false, text: '', reason: '模型返回空内容' });
  });

  it('清洗掉围栏与开场白后再校验', () => {
    const result = checkTranslation('```markdown\n以下是译文：\n你是一名资深代码审查员，关注可读性与安全性。\n```', source);
    expect(result.ok).toBe(true);
    expect(result.text).toBe('你是一名资深代码审查员，关注可读性与安全性。');
  });
});

describe('assembleTranslation', () => {
  it('按块拼回全文', () => {
    const sources = ['## 一\n\n第一段', '## 二\n\n第二段'];
    const result = assembleTranslation(sources, [
      { ok: true, text: '## 一\n\n第一段（译）' },
      { ok: true, text: '## 二\n\n第二段（译）' },
    ]);
    expect(result.text).toBe('## 一\n\n第一段（译）\n## 二\n\n第二段（译）');
    expect(result.failedChunks).toEqual([]);
  });

  it('失败块用英文原文占位并记录序号，不让译文缺段', () => {
    const sources = ['one', 'two', 'three'];
    const result = assembleTranslation(sources, [
      { ok: true, text: '一' },
      null,
      { ok: false, text: '三', reason: '不像中文译文' },
    ]);
    expect(result.text).toBe('一\ntwo\nthree');
    expect(result.failedChunks).toEqual([1, 2]);
  });
});

describe('formatTranslateProgress', () => {
  it('从 1 开始显示', () => {
    expect(formatTranslateProgress(0, 5)).toBe('第 1/5 段');
    expect(formatTranslateProgress(4, 5)).toBe('第 5/5 段');
  });
});
