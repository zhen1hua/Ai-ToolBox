/**
 * 多来源共享层与缓存隔离单测
 */
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readCatalog } from '../../src/main/electron/agency-catalog-cache';
import { divisionLabelZh } from '../../src/shared/agency-agents-group';
import {
  readSourceCatalog,
  sourceCacheDir,
  writeSourceCatalog,
} from '../../src/main/electron/prompt-source-store';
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

  it('空前缀时按仓库根目录两级解析（agency-agents-zh 结构）', () => {
    const tree = JSON.stringify({
      tree: [
        { type: 'blob', path: 'academic/academic-anthropologist.md', sha: 'a'.repeat(40), size: 5000 },
        { type: 'blob', path: 'company/chief-executive-officer.md', sha: 'b'.repeat(40), size: 4000 },
        { type: 'blob', path: 'README.md', sha: 'c'.repeat(40), size: 100 },
        { type: 'blob', path: 'academic/deep/nested.md', sha: 'd'.repeat(40), size: 100 },
        { type: 'blob', path: '../evil/traversal.md', sha: 'e'.repeat(40), size: 100 },
      ],
    });
    const catalog = buildCustomTreeCatalog(tree, 'jnMetaCode/agency-agents-zh', COMMIT, '');
    expect(catalog.agents).toHaveLength(2);
    expect(catalog.agents.map((a) => a.division).sort()).toEqual(['academic', 'company']);
    expect(catalog.agents.every((a) => a.sourceUrl.includes(COMMIT))).toBe(true);
  });
});

describe('agency-agents-zh 内置源', () => {
  it('作为内置源存在，走 custom-tree 且前缀为空', () => {
    const source = BUILTIN_SOURCES.find((s) => s.id === 'agency-agents-zh');
    expect(source).toBeDefined();
    expect(source?.kind).toBe('custom-tree');
    expect(source?.repo).toBe('jnMetaCode/agency-agents-zh');
    expect(source?.pathPrefix).toBe('');
    expect(source?.builtin).toBe(true);
  });

  it('损坏注册表回落的默认列表包含它', () => {
    expect(mergeSources(null).map((s) => s.id)).toContain('agency-agents-zh');
  });
});

describe('新来源分类中文名', () => {
  it('Fabric 与 awesome-prompts 的分类都有中文映射', () => {
    const fabric = ['extraction', 'summarization', 'analysis', 'writing', 'learning', 'coding',
      'productivity', 'creative', 'security', 'other'];
    const awesome = [
      'ai-ml', 'coding-development', 'data-engineering', 'devops-sre', 'game-development',
      'healthcare-clinical', 'image-video-audio-generation', 'industrial-automotive',
      'knowledge-documentation', 'learning-education', 'legal-compliance', 'meta-prompt-engineering',
      'product-strategy', 'productivity-tasks', 'project-management', 'research-analysis',
      'safety-compliance', 'translation', 'uncategorized', 'writing-academic',
    ];
    const zh = ['company', 'evals', 'examples', 'hr', 'integrations', 'legal', 'scripts', 'strategy', 'supply-chain'];
    for (const id of [...fabric, ...awesome, ...zh]) {
      expect(divisionLabelZh(id, 'EN')).not.toBe('EN');
      expect(divisionLabelZh(id, 'EN')).not.toBe(id);
    }
  });
});

describe('来源缓存与角色库清单的路径一致性', () => {

  const tmpDirs: string[] = [];
  afterEach(async () => {
    await Promise.all(tmpDirs.splice(0).map((d) => fsp.rm(d, { recursive: true, force: true })));
  });

  it('来源层写入的清单必须能被角色库 readCatalog 读到', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'prompt-source-cache-'));
    tmpDirs.push(dir);
    const catalog = {
      commitSha: COMMIT,
      divisions: [{ id: 'analysis', label: 'Analysis', icon: '', color: '' }],
      agents: [{
        id: 'analysis/sample', division: 'analysis', role: 'sample',
        path: 'data/patterns/sample/system.md', blobSha: 'a'.repeat(40), size: 100,
        nameFromPath: 'Sample', sourceUrl: 'https://example.com/sample',
      }],
      fetchedAt: new Date().toISOString(),
    };
    await writeSourceCatalog('fabric', catalog, dir);
    // 角色库链路读的就是来源自己的缓存目录
    const fromAgency = await readCatalog(sourceCacheDir('fabric', dir));
    expect(fromAgency?.commitSha).toBe(COMMIT);
    expect(fromAgency?.agents).toHaveLength(1);
  });

  it('兼容读取早期版本写下的 catalog.json', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'prompt-source-legacy-'));
    tmpDirs.push(dir);
    const legacyCatalog = {
      commitSha: COMMIT,
      divisions: [{ id: 'writing', label: 'Writing', icon: '', color: '' }],
      agents: [{
        id: 'writing/legacy', division: 'writing', role: 'legacy',
        path: 'prompts/legacy.md', blobSha: 'b'.repeat(40), size: 80,
        nameFromPath: 'Legacy', sourceUrl: 'https://example.com/legacy',
      }],
      fetchedAt: new Date().toISOString(),
    };
    const target = sourceCacheDir('awesome-prompts', dir);
    await fsp.mkdir(target, { recursive: true });
    await fsp.writeFile(path.join(target, 'catalog.json'), JSON.stringify(legacyCatalog), 'utf8');
    const read = await readSourceCatalog('awesome-prompts', dir);
    expect(read?.commitSha).toBe(COMMIT);
    expect(read?.agents).toHaveLength(1);
  });
});
