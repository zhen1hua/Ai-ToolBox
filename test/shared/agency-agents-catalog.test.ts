/**
 * agency-agents 清单解析：确定性纯函数验证
 *
 * 重点：只认部门目录下一层 .md（排除 integrations/strategy 等非 agent 目录），
 * 下载 URL 锁定 commitSha，更新检测只看 SHA，路径穿越与超限内容不得入库。
 */
import { describe, expect, it } from 'vitest';

import {
  buildCatalog,
  divisionsRawUrl,
  isCatalogStale,
  nameFromPath,
  parseDivisions,
  rawAgentUrl,
  selectAgents,
  treeApiUrl,
  zhNamesRawUrl,
} from '@shared/agency-agents-catalog';
import { AGENCY_AGENT_MAX_BYTES } from '@shared/agency-agents-source';

const DIVISIONS = JSON.stringify({
  divisions: {
    engineering: { label: 'Engineering', icon: 'Code', color: '#3B82F6' },
    design: { label: 'Design', icon: 'PenTool', color: '#EC4899' },
  },
});

function tree(entries: Record<string, unknown>[]): string {
  return JSON.stringify({ sha: 'dca2ec4dfad654e7e0b355786aa79566ecdeb7d1', tree: entries, truncated: false });
}

function blob(path: string, sha = 'a'.repeat(40), size = 8000): Record<string, unknown> {
  return { path, type: 'blob', sha, size, mode: '100644', url: 'https://api.github.com/x' };
}

const SHA = 'dca2ec4dfad654e7e0b355786aa79566ecdeb7d1';

describe('agency-agents 清单解析', () => {
  it('解析 divisions.json 并过滤非安全部门 id', () => {
    const d = parseDivisions(JSON.stringify({
      divisions: {
        engineering: { label: 'Engineering', icon: 'Code', color: '#3B82F6' },
        '../evil': { label: 'Evil', icon: 'X', color: '#000' },
      },
    }));
    expect(d.map((x) => x.id)).toEqual(['engineering']);
    expect(d[0]).toMatchObject({ label: 'Engineering', icon: 'Code', color: '#3B82F6' });
  });

  it('只保留部门目录下一层的 agent .md，排除非部门目录与嵌套路径', () => {
    const raw = tree([
      blob('engineering/engineering-code-reviewer.md'),
      blob('design/design-ui-designer.md'),
      blob('integrations/claude/engineering-reviewer.md'),
      blob('strategy/runbooks.json'),
      blob('README.md'),
      blob('engineering/nested/another.md'),
      { path: 'engineering', type: 'tree', sha: 'b'.repeat(40) },
    ]);
    const agents = selectAgents(raw, parseDivisions(DIVISIONS), SHA);
    expect(agents.map((a) => a.id)).toEqual([
      'design/design-ui-designer',
      'engineering/engineering-code-reviewer',
    ]);
  });

  it('拒绝路径穿越与绝对路径，即使伪装成部门文件', () => {
    const raw = tree([
      blob('engineering/../../etc/passwd.md'),
      blob('/engineering/abs.md'),
      blob('engineering/ok.md'),
    ]);
    const agents = selectAgents(raw, parseDivisions(DIVISIONS), SHA);
    expect(agents.map((a) => a.id)).toEqual(['engineering/ok']);
  });

  it('下载 URL 锁定 commitSha，size 与 blobSha 原样带入清单', () => {
    const agents = selectAgents(tree([blob('engineering/eng-a.md', 'c'.repeat(40), 9000)]), parseDivisions(DIVISIONS), SHA);
    expect(agents[0]).toMatchObject({ blobSha: 'c'.repeat(40), size: 9000 });
    expect(agents[0].sourceUrl).toBe(`https://raw.githubusercontent.com/msitarzewski/agency-agents/${SHA}/engineering/eng-a.md`);
    expect(rawAgentUrl(SHA, 'engineering/eng-a.md')).toBe(agents[0].sourceUrl);
  });

  it('buildCatalog 丢弃 size 为 0 的条目，保留完整部门信息', () => {
    const raw = tree([
      blob('engineering/eng-a.md', 'c'.repeat(40), 9000),
      blob('engineering/empty.md', 'd'.repeat(40), 0),
    ]);
    const catalog = buildCatalog(raw, DIVISIONS, SHA, '2026-12-14T00:00:00.000Z');
    expect(catalog.commitSha).toBe(SHA);
    expect(catalog.divisions).toHaveLength(2);
    expect(catalog.agents).toHaveLength(1);
    expect(catalog.fetchedAt).toBe('2026-12-14T00:00:00.000Z');
  });

  it('truncated 清单直接报错，不让不完整的目录入库', () => {
    const raw = JSON.stringify({ tree: [blob('engineering/eng-a.md')], truncated: true });
    expect(() => selectAgents(raw, parseDivisions(DIVISIONS), SHA)).toThrow(/truncated|不完整/);
  });

  it('更新检测只看 SHA：本地缺失或不一致都判定为有更新', () => {
    expect(isCatalogStale(undefined, SHA)).toBe(true);
    expect(isCatalogStale('f'.repeat(40), SHA)).toBe(true);
    expect(isCatalogStale(SHA, SHA)).toBe(false);
  });

  it('非法 JSON / 非法 commitSha 明确报错', () => {
    expect(() => parseDivisions('not json')).toThrow(/JSON/);
    expect(() => buildCatalog(tree([blob('engineering/a.md')]), DIVISIONS, 'bad sha')).toThrow(/SHA/);
  });

  it('显示名由文件名派生，接口地址固定到上游', () => {
    // 上游真实形态：文件名已带部门前缀，不能再拼一次
    expect(nameFromPath('engineering', 'engineering-code-reviewer')).toBe('Code Reviewer');
    expect(nameFromPath('engineering', 'engineering-ai-data-remediation-engineer')).toBe(
      'AI Data Remediation Engineer'
    );
    // 兼容不带前缀的写法
    expect(nameFromPath('engineering', 'code-reviewer')).toBe('Engineering Code Reviewer');
    expect(treeApiUrl('main')).toContain('/git/trees/main?recursive=1');
    expect(divisionsRawUrl()).toMatch(/\/main\/divisions\.json$/);
    expect(zhNamesRawUrl()).toMatch(/agent-names-zh\.json$/);
    expect(AGENCY_AGENT_MAX_BYTES).toBe(65536);
  });
});
