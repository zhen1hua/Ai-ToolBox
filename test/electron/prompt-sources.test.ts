/**
 * 多来源共享层与缓存隔离单测
 */
import { describe, expect, it } from 'vitest';
import {
  BUILTIN_SOURCES,
  applyEnabledOverrides,
  mergeSources,
  validateCustomSource,
} from '../../src/shared/prompt-sources';
import {
  buildAwesomeCatalog,
  buildCustomTreeCatalog,
  buildFabricCatalog,
  fabricCategoryOf,
  nameFromSlug,
  parseAwesomeCategories,
} from '../../src/shared/prompt-source-adapters';

const COMMIT = '0123456789abcdef0123456789abcdef01234567';

describe('来源注册表', () => {
  it('内置源始终存在，自定义源按 id 去重', () => {
    const merged = mergeSources([
      {
        id: 'mine', name: 'Mine', description: '', repo: 'me/prompts',
        homeUrl: '', kind: 'custom-tree', builtin: false, enabled: true, pathPrefix: 'prompts',
      },
      {
        id: 'agency-agents', name: 'Hack', description: '', repo: 'evil/x',
        homeUrl: '', kind: 'custom-tree', builtin: false, enabled: false,
      },
    ]);
    expect(merged.filter((s) => s.id === 'agency-agents')).toHaveLength(1);
    expect(merged.find((s) => s.id === 'agency-agents')?.name).toBe('Agency Agents');
    expect(merged.some((s) => s.id === 'mine')).toBe(true);
  });

  it('损坏的注册表回落内置源，不丢来源', () => {
    expect(mergeSources(null).map((s) => s.id)).toEqual(BUILTIN_SOURCES.map((s) => s.id));
  });

  it('启用状态覆盖只改布尔值', () => {
    const next = applyEnabledOverrides(mergeSources(null), { fabric: false, bad: true });
    expect(next.find((s) => s.id === 'fabric')?.enabled).toBe(false);
    expect(next.find((s) => s.id === 'awesome-prompts')?.enabled).toBe(true);
  });

  it('自定义来源校验拒绝危险 id 与非法 repo', () => {
    expect(validateCustomSource({ id: '../evil', repo: 'a/b', kind: 'custom-tree', pathPrefix: 'x' })).not.toBeNull();
    expect(validateCustomSource({ id: 'valid-id', repo: '../../x', kind: 'custom-tree', pathPrefix: 'x' })).not.toBeNull();
    expect(validateCustomSource({ id: 'valid-id', repo: 'a/b', kind: 'custom-tree', pathPrefix: '../etc' })).not.toBeNull();
    expect(validateCustomSource({ id: 'valid-id', repo: 'a/b', kind: 'custom-tree', pathPrefix: 'prompts' })).toBeNull();
  });
});

describe('Fabric 清单解析', () => {
  const tree = JSON.stringify({
    tree: [
      { type: 'blob', path: 'data/patterns/analyze_bill/system.md', sha: 'a'.repeat(40), size: 2000 },
      { type: 'blob', path: 'data/patterns/write_email/system.md', sha: 'b'.repeat(40), size: 1000 },
      { type: 'blob', path: 'data/patterns/analyze_bill/user.md', sha: 'c'.repeat(40), size: 300 },
      { type: 'blob', path: 'data/patterns/../evil/system.md', sha: 'd'.repeat(40), size: 100 },
      { type: 'tree', path: 'data/patterns', sha: 'e'.repeat(40) },
      { type: 'blob', path: 'README.md', sha: 'f'.repeat(40), size: 100 },
    ],
    truncated: false,
  });

  it('只取 system.md，分类按前缀派生，危险路径被忽略', () => {
    const catalog = buildFabricCatalog(tree, 'danielmiessler/fabric', COMMIT);
    expect(catalog.agents).toHaveLength(2);
    expect(catalog.agents.map((a) => a.division).sort()).toEqual(['analysis', 'writing']);
    expect(catalog.agents.every((a) => a.sourceUrl.includes(COMMIT))).toBe(true);
  });

  it('分类映射可预期，未知前缀归入 other', () => {
    expect(fabricCategoryOf('analyze_claims')).toBe('analysis');
    expect(fabricCategoryOf('write_tweets')).toBe('writing');
    expect(fabricCategoryOf('totally_unknown')).toBe('other');
    expect(nameFromSlug('ai_ethics_reviewer')).toBe('AI Ethics Reviewer');
  });

  it('truncated 清单直接拒绝，不产出半截数据', () => {
    expect(() => buildFabricCatalog(JSON.stringify({ tree: [], truncated: true }), 'a/b', COMMIT)).toThrow('不完整');
  });
});

describe('awesome-prompts 清单解析', () => {
  const readme = [
    '## Prompts',
    '### Coding & Development',
    '| [prompt](https://github.com/ai-boost/awesome-prompts/blob/main/prompts/code_reviewer.txt) |',
    '### Writing & Academic',
    '| [prompt](https://github.com/ai-boost/awesome-prompts/blob/main/prompts/essay_writer.md) |',
    '## Frameworks',
    '### Prompt Programming',
    '| [prompt](https://github.com/ai-boost/awesome-prompts/blob/main/prompts/framework_x.md) |',
  ].join('\n');

  it('只解析 Prompts 章节的 ### 分类，Framework 不算', () => {
    const map = parseAwesomeCategories(readme);
    expect(map.get('code_reviewer')).toBe('Coding & Development');
    expect(map.get('essay_writer')).toBe('Writing & Academic');
    expect(map.has('framework_x')).toBe(false);
  });

  it('按分类产出清单，未分类条目归入 Uncategorized', () => {
    const tree = JSON.stringify({
      tree: [
        { type: 'blob', path: 'prompts/code_reviewer.txt', sha: 'a'.repeat(40), size: 100 },
        { type: 'blob', path: 'prompts/essay_writer.md', sha: 'b'.repeat(40), size: 200 },
        { type: 'blob', path: 'prompts/lonely_one.txt', sha: 'c'.repeat(40), size: 300 },
        { type: 'blob', path: 'library/en/business-1.md', sha: 'd'.repeat(40), size: 400 },
      ],
    });
    const catalog = buildAwesomeCatalog(tree, readme, 'ai-boost/awesome-prompts', COMMIT);
    expect(catalog.agents).toHaveLength(3);
    expect(catalog.divisions.map((d) => d.label)).toContain('Coding & Development');
    expect(catalog.divisions.map((d) => d.label)).toContain('Uncategorized');
    expect(catalog.agents.some((a) => a.path.startsWith('library/'))).toBe(false);
  });
});

describe('自定义 tree 来源', () => {
  it('只取前缀下的两级目录 .md 文件', () => {
    const tree = JSON.stringify({
      tree: [
        { type: 'blob', path: 'prompts/writing/essay.md', sha: 'a'.repeat(40), size: 100 },
        { type: 'blob', path: 'prompts/coding/reviewer.md', sha: 'b'.repeat(40), size: 100 },
        { type: 'blob', path: 'other/writing/bad.md', sha: 'c'.repeat(40), size: 100 },
        { type: 'blob', path: 'prompts/deep/nested/file.md', sha: 'd'.repeat(40), size: 100 },
      ],
    });
    const catalog = buildCustomTreeCatalog(tree, 'me/prompts', COMMIT, 'prompts');
    expect(catalog.agents).toHaveLength(2);
    expect(catalog.agents.map((a) => a.division).sort()).toEqual(['coding', 'writing']);
  });
});
