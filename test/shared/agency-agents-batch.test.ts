import { describe, expect, it } from 'vitest';
import {
  agentIdLabel,
  describeBatchResult,
  planAgencyBatch,
  type AgencyBatchDownloadItem,
} from '../../src/shared/agency-agents-batch';
import { AGENCY_PROMPT_TAG } from '../../src/shared/agency-agents-import';
import type { AgencyPromptDraft } from '../../src/shared/agency-agents-agent';

function draft(role: string, title: string, overrides: Partial<AgencyPromptDraft> = {}): AgencyPromptDraft {
  return {
    title,
    content: '# Role\n',
    description: '',
    tags: [AGENCY_PROMPT_TAG, 'division:engineering', `role:${role}`],
    sourceUrl: `https://raw.githubusercontent.com/x/y/aaaaaaaa/engineering/${role}.md`,
    sourceCommit: 'a'.repeat(40),
    sourceLanguage: 'en',
    contentZh: '',
    contentHash: 'b'.repeat(40),
    ...overrides,
  };
}

function item(agentId: string, draftValue?: AgencyPromptDraft, error?: string): AgencyBatchDownloadItem {
  return draftValue
    ? { agentId, ok: true, draft: draftValue }
    : { agentId, ok: false, error };
}

describe('角色库批量导入判定', () => {
  it('puts downloaded drafts into the write queue in input order', () => {
    const plan = planAgencyBatch(
      [
        item('engineering/frontend', draft('frontend', '前端工程师')),
        item('engineering/backend', draft('backend', '后端工程师')),
      ],
      new Set()
    );

    expect(plan.drafts.map((d) => d.title)).toEqual(['前端工程师', '后端工程师']);
    expect(plan.skipped).toHaveLength(0);
    expect(plan.failures).toHaveLength(0);
  });

  it('skips roles that are already in the prompt library instead of overwriting them', () => {
    const plan = planAgencyBatch(
      [item('engineering/frontend', draft('frontend', '前端工程师'))],
      // 幂等键是 division|role，由 tags 还原
      new Set(['engineering|frontend'])
    );

    expect(plan.drafts).toHaveLength(0);
    expect(plan.skipped).toEqual([
      { agentId: 'engineering/frontend', title: '前端工程师' },
    ]);
  });

  it('reports download failures with the reason given by the main process', () => {
    const plan = planAgencyBatch(
      [item('engineering/broken', undefined, '正文超过 65536 字节上限，拒绝下载')],
      new Set()
    );

    expect(plan.drafts).toHaveLength(0);
    expect(plan.skipped).toHaveLength(0);
    expect(plan.failures).toHaveLength(1);
    expect(plan.failures[0].reason).toContain('超过 65536 字节上限');
  });

  it('keeps a readable label for failed downloads that have no draft title', () => {
    const plan = planAgencyBatch([item('engineering/some-role')], new Set());

    // 没有草稿时不能只给 id，否则失败清单里对不上是哪个角色
    expect(plan.failures[0].title).toBe('engineering / some-role');
    expect(plan.failures[0].reason).toBe('下载正文失败');
  });

  it('never queues the same agent twice when the batch contains duplicates', () => {
    const plan = planAgencyBatch(
      [
        item('engineering/frontend', draft('frontend', '前端工程师')),
        item('engineering/frontend', draft('frontend', '前端工程师')),
      ],
      new Set()
    );

    expect(plan.drafts).toHaveLength(1);
  });

  it('counts a missing draft as a failure even when ok is true', () => {
    const plan = planAgencyBatch([{ agentId: 'engineering/frontend', ok: true }], new Set());

    expect(plan.drafts).toHaveLength(0);
    expect(plan.failures[0].reason).toBe('下载正文失败');
  });

  it('does not let a duplicate slip through when the first copy was skipped', () => {
    // 第一条因已导入被跳过，第二条同样是已导入：既不能进 drafts，也不该记两次跳过
    const plan = planAgencyBatch(
      [
        item('engineering/frontend', draft('frontend', '前端工程师')),
        item('engineering/frontend', draft('frontend', '前端工程师')),
      ],
      new Set(['engineering|frontend'])
    );

    expect(plan.drafts).toHaveLength(0);
    expect(plan.skipped).toHaveLength(1);
  });
});

describe('agentIdLabel', () => {
  it('turns a division/role id into a readable label', () => {
    expect(agentIdLabel('engineering/engineering-frontend')).toBe('engineering / engineering-frontend');
  });

  it('falls back to the raw id when it has no separator', () => {
    expect(agentIdLabel('weird-id')).toBe('weird-id');
    expect(agentIdLabel('')).toBe('');
  });
});

describe('describeBatchResult', () => {
  it('reports imported, skipped and failed counts together', () => {
    expect(describeBatchResult(3, 2, 1)).toBe('批量导入完成：已导入 3 个，跳过 2 个已存在的，1 个失败');
  });

  it('omits categories that did not happen', () => {
    expect(describeBatchResult(5, 0, 0)).toBe('批量导入完成：已导入 5 个');
    expect(describeBatchResult(0, 0, 4)).toBe('批量导入完成：4 个失败');
  });

  it('says so when there was nothing to import at all', () => {
    expect(describeBatchResult(0, 0, 0)).toBe('没有可导入的角色');
  });
});
