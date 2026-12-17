/**
 * agency-agents 单篇正文解析：确定性纯函数验证
 *
 * 重点：权威正文逐字保留且喂 AI 用它；中文源零翻译；英文源译文留空；
 * 中文名只做展示不改正文；超限 / 空正文拒绝；路径 sha 作内容哈希。
 */
import { describe, expect, it } from 'vitest';

import {
  buildPromptDraft,
  detectSourceLanguage,
  extractAgentSourceSummary,
  parseAgentDocument,
  parseAgentFrontmatter,
  splitAgentDocument,
  utf8ByteLength,
} from '@shared/agency-agents-agent';
import { AGENCY_AGENT_MAX_BYTES } from '@shared/agency-agents-source';
import type { AgencyAgentEntry, AgencyCatalog } from '@shared/agency-agents-catalog';

const BLOB_SHA = 'b'.repeat(40);
const COMMIT_SHA = 'dca2ec4dfad654e7e0b355786aa79566ecdeb7d1';

function entry(overrides: Partial<AgencyAgentEntry> = {}): AgencyAgentEntry {
  return {
    id: 'engineering/code-reviewer',
    division: 'engineering',
    role: 'code-reviewer',
    path: 'engineering/code-reviewer.md',
    blobSha: BLOB_SHA,
    size: 8000,
    nameFromPath: 'Engineering Code Reviewer',
    sourceUrl: `https://raw.githubusercontent.com/msitarzewski/agency-agents/${COMMIT_SHA}/engineering/code-reviewer.md`,
    ...overrides,
  };
}

function catalog(): AgencyCatalog {
  return {
    commitSha: COMMIT_SHA,
    divisions: [{ id: 'engineering', label: 'Engineering', icon: 'Code', color: '#3B82F6' }],
    agents: [entry()],
    fetchedAt: '2026-12-14T00:00:00.000Z',
  };
}

const EN_DOC = `---
name: Code Reviewer
description: Expert code reviewer focused on correctness
color: purple
emoji: 👁️
vibe: Reviews code like a mentor, not a gatekeeper.
---

# Code Reviewer Agent

You are a code reviewer. Check security and correctness.
`;

const ZH_NAMES = {
  'Code Reviewer': { name: '代码审查工程师', description: '建设性代码审查专家' },
};

describe('agency-agents 单篇正文解析', () => {
  it('解析 frontmatter 全部字段并去掉引号', () => {
    const fm = parseAgentFrontmatter(
      'name: "Code Reviewer"\ndescription: \'Expert reviewer\'\ncolor: purple\nemoji: 👁️\nvibe: mentor not gatekeeper'
    );
    expect(fm).toEqual({
      name: 'Code Reviewer',
      description: 'Expert reviewer',
      color: 'purple',
      emoji: '👁️',
      vibe: 'mentor not gatekeeper',
    });
  });

  it('拆分 frontmatter 与权威正文，正文逐字保留', () => {
    const { frontmatter, content } = splitAgentDocument(EN_DOC);
    expect(frontmatter).toContain('name: Code Reviewer');
    expect(content).toBe('\n# Code Reviewer Agent\n\nYou are a code reviewer. Check security and correctness.\n');
  });

  it('英文源解析：正文逐字一致、内容哈希取 blobSha、中文名只做展示', () => {
    const res = parseAgentDocument(EN_DOC, entry(), ZH_NAMES);
    expect(res.ok).toBe(true);
    const parsed = res.agent!;
    expect(parsed.frontmatter.name).toBe('Code Reviewer');
    expect(parsed.content).toBe(splitAgentDocument(EN_DOC).content);
    expect(parsed.contentHash).toBe(BLOB_SHA);
    expect(parsed.sourceLanguage).toBe('en');
    expect(parsed.nameZh).toBe('代码审查工程师');
    expect(parsed.descriptionZh).toBe('建设性代码审查专家');
  });

  it('英文源构造草稿：标题/描述用中文展示，content 永远是英文权威正文，contentZh 留空', () => {
    const parsed = parseAgentDocument(EN_DOC, entry(), ZH_NAMES).agent!;
    const draft = buildPromptDraft(parsed, entry(), catalog());
    expect(draft.title).toBe('代码审查工程师');
    expect(draft.description).toBe('建设性代码审查专家');
    expect(draft.content).toBe(parsed.content);
    expect(draft.content).toContain('You are a code reviewer');
    expect(draft.contentZh).toBe('');
    expect(draft.sourceLanguage).toBe('en');
    expect(draft.sourceCommit).toBe(COMMIT_SHA);
    expect(draft.contentHash).toBe(BLOB_SHA);
    expect(draft.tags).toContain('agency-agents');
    expect(draft.tags).toContain('division:engineering');
    expect(draft.tags).toContain('role:code-reviewer');
  });

  it('中文源保持中文：sourceLanguage=zh 且 contentZh 直接复用正文、零翻译', () => {
    const zhDoc = `---
name: 中文审查员
description: 中文代码审查专家
---

你是一位代码审查员，请检查安全性与正确性。
`;
    const parsed = parseAgentDocument(zhDoc, entry()).agent!;
    expect(parsed.sourceLanguage).toBe('zh');
    expect(parsed.frontmatter.name).toBe('中文审查员');
    const draft = buildPromptDraft(parsed, entry(), catalog());
    expect(draft.content).toBe(parsed.content);
    expect(draft.contentZh).toBe(parsed.content);
    expect(draft.title).toBe('中文审查员');
  });

  it('源语言判定是确定性规则：纯英文/纯中文/中英混合边界', () => {
    expect(detectSourceLanguage('Hello world, this is English text only.')).toBe('en');
    expect(detectSourceLanguage('这是一段纯中文的提示词正文。')).toBe('zh');
    // 中文占比低于阈值判英文；高于阈值判中文
    expect(detectSourceLanguage('hello 你好 world')).toBe('en');
    expect(detectSourceLanguage('你好世界 hello')).toBe('zh');
  });

  it('缺 name 时用文件名派生名兜底，不拒绝导入', () => {
    const res = parseAgentDocument('---\ndescription: no name here\n---\n\nBody text.', entry());
    expect(res.ok).toBe(true);
    expect(res.agent!.frontmatter.name).toBe('Engineering Code Reviewer');
  });

  it('无 frontmatter 的正文整篇作为权威正文', () => {
    const res = parseAgentDocument('Just a plain prompt, no frontmatter.', entry());
    expect(res.ok).toBe(true);
    expect(res.agent!.content).toBe('Just a plain prompt, no frontmatter.');
  });

  it('超过 64KB 上限直接拒绝，不截断不入库', () => {
    const huge = 'x'.repeat(AGENCY_AGENT_MAX_BYTES + 1);
    const res = parseAgentDocument(huge, entry());
    expect(res.ok).toBe(false);
    expect(res.error).toContain(String(AGENCY_AGENT_MAX_BYTES));
    expect(res.agent).toBeUndefined();
  });

  it('空正文与只有 frontmatter 的正文都拒绝', () => {
    expect(parseAgentDocument('   ', entry()).ok).toBe(false);
    expect(parseAgentDocument('---\nname: X\n---', entry()).ok).toBe(false);
  });

  it('兼容 CRLF 与 BOM，正文仍逐字保留', () => {
    const crlf = '\uFEFF---\r\nname: Code Reviewer\r\n---\r\n\r\nBody line.\r\n';
    const res = parseAgentDocument(crlf, entry());
    expect(res.ok).toBe(true);
    expect(res.agent!.frontmatter.name).toBe('Code Reviewer');
    expect(res.agent!.content).toContain('Body line.');
  });

  it('utf8ByteLength 按字节而非字符计数（中文 3 字节）', () => {
    expect(utf8ByteLength('abc')).toBe(3);
    expect(utf8ByteLength('你')).toBe(3);
  });
});

describe('缺失简介的原文素材提取', () => {
  it('有 frontmatter 简介时只给简介，不再拼摘录', () => {
    const summary = extractAgentSourceSummary(EN_DOC);
    expect(summary.name).toBe('Code Reviewer');
    expect(summary.description).toBe('Expert code reviewer focused on correctness');
    expect(summary.excerpt).toBe('');
  });

  it('中文原文带出中文 name/description，供预翻译直采跳过模型', () => {
    const summary = extractAgentSourceSummary(
      '---\nname: 人类学家\ndescription: 文化体系、仪式、亲属关系专家\n---\n\n# 人类学家智能体人格\n\n你是人类学家。'
    );
    expect(summary.name).toBe('人类学家');
    expect(summary.description).toBe('文化体系、仪式、亲属关系专家');
    expect(summary.excerpt).toBe('');
  });

  it('没有 frontmatter 简介时从正文首段摘录，去掉标题、代码块与标记符号', () => {
    const raw = `# IDENTITY

Extract the key **claims** from an article.

\`\`\`txt
code block should be ignored
\`\`\`

See [the guide](https://example.com) for details.
`;
    const summary = extractAgentSourceSummary(raw);
    expect(summary.description).toBe('');
    expect(summary.excerpt).toContain('Extract the key claims from an article.');
    expect(summary.excerpt).toContain('See the guide for details.');
    expect(summary.excerpt).not.toContain('code block should be ignored');
    expect(summary.excerpt).not.toContain('# IDENTITY');
    expect(summary.excerpt).not.toContain('https://example.com');
  });

  it('摘录按上限截断并加省略号', () => {
    const raw = `---\nname: Planner\n---\n${'Long paragraph sentence. '.repeat(80)}`;
    const summary = extractAgentSourceSummary(raw, 80);
    expect(summary.description).toBe('');
    expect(summary.excerpt.length).toBeLessThanOrEqual(81);
    expect(summary.excerpt.endsWith('…')).toBe(true);
  });

  it('空内容返回空素材，不编造', () => {
    expect(extractAgentSourceSummary('')).toEqual({ name: '', description: '', excerpt: '' });
  });
});
