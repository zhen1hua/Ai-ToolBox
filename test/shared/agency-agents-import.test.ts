import { describe, expect, it } from 'vitest';
import {
  AGENCY_PROMPT_TAG,
  agencyRoleKey,
  buildAgencyPromptInput,
  normalizePromptTags,
  roleKeyFromTags,
  roleKeyOfDraft,
} from '../../src/shared/agency-agents-import';
import type { AgencyPromptDraft } from '../../src/shared/agency-agents-agent';

function draft(overrides: Partial<AgencyPromptDraft> = {}): AgencyPromptDraft {
  return {
    title: '前端工程师',
    content: '# Role\n\n你是前端工程师。\n',
    description: '负责界面实现',
    tags: [AGENCY_PROMPT_TAG, 'division:engineering', 'role:engineering-frontend'],
    sourceUrl: 'https://raw.githubusercontent.com/x/y/aaaaaaaa/engineering/engineering-frontend.md',
    sourceCommit: 'a'.repeat(40),
    sourceLanguage: 'zh',
    contentZh: '# Role\n\n你是前端工程师。\n',
    contentHash: 'b'.repeat(40),
    ...overrides,
  };
}

describe('角色库入库映射', () => {
  it('builds a stable role key from division and role', () => {
    expect(agencyRoleKey('engineering', 'engineering-frontend')).toBe('engineering|engineering-frontend');
    // 缺一半就不是可判定的键，返回空串让调用方跳过判定
    expect(agencyRoleKey('', 'engineering-frontend')).toBe('');
    expect(agencyRoleKey('engineering', '')).toBe('');
  });

  it('normalizes both array and comma-separated tag formats', () => {
    expect(normalizePromptTags(['a', ' b ', ''])).toEqual(['a', 'b']);
    expect(normalizePromptTags('a, b ,')).toEqual(['a', 'b']);
    expect(normalizePromptTags(undefined)).toEqual([]);
    expect(normalizePromptTags(null)).toEqual([]);
  });

  it('recovers the role key from tags written by the importer', () => {
    expect(roleKeyFromTags(['agency-agents', 'division:design', 'role:design-ui']))
      .toBe('design|design-ui');
    // 旧格式（逗号分隔字符串）也要能判定，否则老数据会重复导入
    expect(roleKeyFromTags('agency-agents, division:design, role:design-ui'))
      .toBe('design|design-ui');
  });

  it('treats prompts without the agency tag as not imported', () => {
    expect(roleKeyFromTags(['writing', 'division:design', 'role:design-ui'])).toBe('');
    expect(roleKeyFromTags([])).toBe('');
    expect(roleKeyFromTags(undefined)).toBe('');
  });

  it('treats hand-edited incomplete tags as not imported', () => {
    // 用户删掉 division 标签后无法确认是哪个部门，宁可当作未导入也不误判
    expect(roleKeyFromTags(['agency-agents', 'role:design-ui'])).toBe('');
    expect(roleKeyFromTags(['agency-agents', 'division:design'])).toBe('');
  });

  it('derives the same key from the draft as from stored tags', () => {
    expect(roleKeyOfDraft(draft())).toBe('engineering|engineering-frontend');
  });

  it('copies the authoritative content verbatim into the prompt', () => {
    const content = '\n# Role\r\n\r\n  缩进保留\n---\n**Vibe**: 稳定\n\n';
    const input = buildAgencyPromptInput(draft({ content }));

    // 逐字入库：不 trim、不换行归一、不改写
    expect(input.content).toBe(content);
    expect(input.title).toBe('前端工程师');
    expect(input.description).toBe('负责界面实现');
    expect(input.tags).toEqual([AGENCY_PROMPT_TAG, 'division:engineering', 'role:engineering-frontend']);
    expect(input.isFavorite).toBe(false);
    expect(input.useCount).toBe(0);
    expect(input.isActive).toBe(true);
  });

  it('never writes the translated view into the prompt library', () => {
    const input = buildAgencyPromptInput(draft({ contentZh: '这是译文，不该入库' }));
    // 译文是只读派生视图：入库字段里不能出现它，否则回写就成了既成事实
    expect(input).not.toHaveProperty('contentZh');
    expect(input.content).not.toContain('不该入库');
  });

  it('does not share the tags array with the draft', () => {
    const source = draft();
    const input = buildAgencyPromptInput(source);
    (input.tags as string[]).push('extra');
    expect(source.tags).not.toContain('extra');
  });
});
