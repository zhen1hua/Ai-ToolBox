/**
 * agency-agents 下载编排：注入假 fetcher 的确定性验证
 *
 * 重点：只下载不入库；两道大小闸（清单 size / 流式上限）；批量保序且单篇失败
 * 不拖垮其余；中文名映射拉取失败不阻断导入。
 */
import { beforeEach, describe, expect, it } from 'vitest';

import {
  downloadAgentDraft,
  downloadAgentDrafts,
  downloadAgentSourceSummary,
  loadZhNames,
  resetAgentSummaryCacheForTest,
  resetZhNamesCacheForTest,
  type RemoteFetcher,
} from '@main/electron/agency-agent-service';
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

function catalog(agents: AgencyAgentEntry[] = [entry()]): AgencyCatalog {
  return {
    commitSha: COMMIT_SHA,
    divisions: [{ id: 'engineering', label: 'Engineering', icon: 'Code', color: '#3B82F6' }],
    agents,
    fetchedAt: '2026-12-14T00:00:00.000Z',
  };
}

const EN_DOC = `---
name: Code Reviewer
description: Expert code reviewer
color: purple
emoji: 👁️
vibe: mentor
---

# Code Reviewer Agent

Body text for review.
`;

function fetcherReturning(map: Record<string, string>): RemoteFetcher {
  return async (url: string) => {
    const hit = map[url];
    if (hit === undefined) throw new Error(`unexpected url: ${url}`);
    return hit;
  };
}

describe('agency-agents 下载编排', () => {
  beforeEach(() => resetZhNamesCacheForTest());

  it('下载单篇返回草稿但不入库：content 为权威正文，标题用中文名', async () => {
    const fetcher = fetcherReturning({
      [entry().sourceUrl]: EN_DOC,
    });
    const res = await downloadAgentDraft(entry(), catalog(), { 'Code Reviewer': { name: '代码审查工程师', description: '专家' } }, fetcher);
    expect(res.ok).toBe(true);
    expect(res.draft?.content).toContain('Body text for review.');
    expect(res.draft?.title).toBe('代码审查工程师');
    expect(res.draft?.contentHash).toBe(BLOB_SHA);
  });

  it('清单 size 超限时不发起请求', async () => {
    let called = false;
    const fetcher: RemoteFetcher = async () => {
      called = true;
      return EN_DOC;
    };
    const res = await downloadAgentDraft(entry({ size: AGENCY_AGENT_MAX_BYTES + 1 }), catalog(), {}, fetcher);
    expect(res.ok).toBe(false);
    expect(res.error).toContain(String(AGENCY_AGENT_MAX_BYTES));
    expect(called).toBe(false);
  });

  it('下载失败或解析失败都返回 ok=false 而非抛异常', async () => {
    const failing: RemoteFetcher = async () => {
      throw new Error('HTTP 404：/x');
    };
    const a = await downloadAgentDraft(entry(), catalog(), {}, failing);
    expect(a.ok).toBe(false);
    expect(a.error).toContain('404');

    const emptyBody = fetcherReturning({ [entry().sourceUrl]: '---\nname: X\n---' });
    const b = await downloadAgentDraft(entry(), catalog(), {}, emptyBody);
    expect(b.ok).toBe(false);
    expect(b.error).toContain('正文');
  });

  it('批量下载保持输入顺序，单篇失败不影响其余', async () => {
    const e1 = entry({ id: 'engineering/a', role: 'a', sourceUrl: 'https://raw.githubusercontent.com/x/a.md' });
    const e2 = entry({ id: 'engineering/b', role: 'b', sourceUrl: 'https://raw.githubusercontent.com/x/b.md' });
    const e3 = entry({ id: 'engineering/c', role: 'c', sourceUrl: 'https://raw.githubusercontent.com/x/c.md' });
    const fetcher: RemoteFetcher = async (url) => {
      if (url.endsWith('/b.md')) throw new Error('boom');
      return EN_DOC;
    };
    const results = await downloadAgentDrafts([e1, e2, e3], catalog([e1, e2, e3]), {}, fetcher);
    expect(results.map((r) => r.agentId)).toEqual(['engineering/a', 'engineering/b', 'engineering/c']);
    expect(results[0].ok).toBe(true);
    expect(results[1].ok).toBe(false);
    expect(results[2].ok).toBe(true);
  });

  it('中文名映射：命中缓存不重复请求，失败返回空表不阻断', async () => {
    let calls = 0;
    const okFetcher: RemoteFetcher = async () => {
      calls += 1;
      return JSON.stringify({ 'Code Reviewer': { name: '代码审查工程师', description: '专家' } });
    };
    const first = await loadZhNames(COMMIT_SHA, okFetcher);
    expect(first['Code Reviewer'].name).toBe('代码审查工程师');
    const second = await loadZhNames(COMMIT_SHA, okFetcher);
    expect(second['Code Reviewer'].name).toBe('代码审查工程师');
    expect(calls).toBe(1); // 第二次命中内存缓存

    resetZhNamesCacheForTest();
    const badFetcher: RemoteFetcher = async () => {
      throw new Error('network down');
    };
    const failed = await loadZhNames(COMMIT_SHA, badFetcher);
    expect(failed).toEqual({});
  });
});

describe('缺失简介的原文素材下载', () => {
  beforeEach(() => resetAgentSummaryCacheForTest());

  it('有 frontmatter 简介时返回简介，同一条只下载一次', async () => {
    let calls = 0;
    const fetcher: RemoteFetcher = async () => {
      calls += 1;
      return EN_DOC;
    };
    const first = await downloadAgentSourceSummary(entry(), fetcher);
    expect(first.ok).toBe(true);
    expect(first.description).toBe('Expert code reviewer');
    expect(first.excerpt).toBe('');
    const second = await downloadAgentSourceSummary(entry(), fetcher);
    expect(second.ok).toBe(true);
    expect(calls).toBe(1);
  });

  it('没有 frontmatter 简介时返回正文摘录', async () => {
    const raw = '# IDENTITY\n\nReview pull requests for security issues.\n';
    const res = await downloadAgentSourceSummary(entry({ blobSha: 'e'.repeat(40) }), async () => raw);
    expect(res.ok).toBe(true);
    expect(res.description).toBe('');
    expect(res.excerpt).toContain('Review pull requests for security issues.');
    expect(res.excerpt).not.toContain('# IDENTITY');
  });

  it('下载失败返回 ok=false，不抛异常', async () => {
    const res = await downloadAgentSourceSummary(entry({ blobSha: 'f'.repeat(40) }), async () => {
      throw new Error('HTTP 404：/x');
    });
    expect(res.ok).toBe(false);
    expect(res.error).toContain('404');
  });
});
