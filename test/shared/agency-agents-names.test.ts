import { describe, expect, it } from 'vitest';
import type { AgencyAgentEntry } from '../../src/shared/agency-agents-catalog';
import type { AgentZhNames } from '../../src/shared/agency-agents-agent';
import {
  buildAgentZhNameIndex,
  filterAgentViews,
  lookupAgentZhName,
  mergeAgentZhNames,
  normalizeAgentNameKey,
  zhNameCoverage,
} from '../../src/shared/agency-agents-names';

const SHA = 'b'.repeat(40);

function entry(division: string, role: string, nameFromPath: string): AgencyAgentEntry {
  return {
    id: `${division}/${role}`,
    division,
    role,
    path: `${division}/${role}.md`,
    blobSha: `${role}-sha`,
    size: 4096,
    nameFromPath,
    sourceUrl: `https://example.test/${SHA}/${division}/${role}.md`,
  };
}

const NAMES: AgentZhNames = {
  'Academic Anthropologist': { name: '学术人类学家', description: '文化研究、田野调查专家' },
  Anthropologist: { name: '学术人类学家', description: '文化研究、田野调查专家' },
  'macOS Spatial/Metal Engineer': { name: 'macOS 空间/Metal 工程师', description: 'Swift 与 Metal 专家' },
  'Code Reviewer': { name: '代码审查工程师', description: '建设性代码审查专家' },
};

describe('normalizeAgentNameKey', () => {
  it('忽略大小写与标点，只留字母数字', () => {
    expect(normalizeAgentNameKey('macOS Spatial/Metal Engineer')).toBe('macosspatialmetalengineer');
    expect(normalizeAgentNameKey('  Code   Reviewer ')).toBe('codereviewer');
    expect(normalizeAgentNameKey('')).toBe('');
  });
});

describe('buildAgentZhNameIndex / lookupAgentZhName', () => {
  const index = buildAgentZhNameIndex(NAMES);

  it('精确命中（大小写不敏感）', () => {
    expect(lookupAgentZhName(index, 'code reviewer')?.name).toBe('代码审查工程师');
    expect(lookupAgentZhName(index, 'Academic Anthropologist')?.name).toBe('学术人类学家');
  });

  it('标点差异走归一化兜底', () => {
    expect(lookupAgentZhName(index, 'macOS Spatial Metal Engineer')?.name)
      .toBe('macOS 空间/Metal 工程师');
  });

  it('未收录与空名一律返回 null，不拿近似词硬凑', () => {
    expect(lookupAgentZhName(index, 'Drupal Performance')).toBeNull();
    expect(lookupAgentZhName(index, '')).toBeNull();
    expect(lookupAgentZhName(index, '   ')).toBeNull();
  });

  it('同一归一化键对应不同中文名时，宽松档整键作废（精确键仍有效）', () => {
    const ambiguous = buildAgentZhNameIndex({
      'Data Engineer': { name: '数据工程师', description: '' },
      'Data-Engineer': { name: '数据工程专家', description: '' },
    });
    // 精确命中是确定的：原样给出的 key 就用它自己的中文名
    expect(lookupAgentZhName(ambiguous, 'Data Engineer')?.name).toBe('数据工程师');
    // 只能靠归一化才命中时（"DataEngineer"），无法确定该用哪个 → 回落英文
    expect(lookupAgentZhName(ambiguous, 'DataEngineer')).toBeNull();
  });

  it('重复收录同一中文名不算歧义', () => {
    const duplicated = buildAgentZhNameIndex({
      'Code Reviewer': { name: '代码审查工程师', description: '' },
      'Code-Reviewer': { name: '代码审查工程师', description: '' },
    });
    expect(lookupAgentZhName(duplicated, 'Code Reviewer')?.name).toBe('代码审查工程师');
  });

  it('跳过 name 为空或非对象的脏条目', () => {
    const dirty = buildAgentZhNameIndex({
      Empty: { name: '   ', description: 'x' },
      Broken: null as unknown as { name: string; description: string },
      'Real One': { name: '真实条目', description: '' },
    });
    expect(lookupAgentZhName(dirty, 'Empty')).toBeNull();
    expect(lookupAgentZhName(dirty, 'Broken')).toBeNull();
    expect(lookupAgentZhName(dirty, 'Real One')?.name).toBe('真实条目');
  });
});

describe('mergeAgentZhNames', () => {
  const agents = [
    entry('academic', 'academic-anthropologist', 'Academic Anthropologist'),
    entry('engineering', 'engineering-drupal-performance', 'Drupal Performance'),
  ];

  it('命中补中文名与描述，未命中留空串回落英文', () => {
    const views = mergeAgentZhNames(agents, NAMES);
    expect(views[0].nameZh).toBe('学术人类学家');
    expect(views[0].descriptionZh).toBe('文化研究、田野调查专家');
    expect(views[1].nameZh).toBe('');
    expect(views[1].descriptionZh).toBe('');
    // 英文名始终保留，供副标题对照与喂 AI
    expect(views[1].nameFromPath).toBe('Drupal Performance');
  });

  it('返回新对象，不修改清单条目（中文名不回写缓存）', () => {
    const views = mergeAgentZhNames(agents, NAMES);
    expect(views[0]).not.toBe(agents[0]);
    expect(Object.prototype.hasOwnProperty.call(agents[0], 'nameZh')).toBe(false);
    expect(views).toHaveLength(agents.length);
  });

  it('空表时全部回落英文，不报错', () => {
    const views = mergeAgentZhNames(agents, {});
    expect(views.every((v) => v.nameZh === '')).toBe(true);
    expect(views[0].nameFromPath).toBe('Academic Anthropologist');
  });
});

describe('filterAgentViews', () => {
  const views = mergeAgentZhNames([
    entry('academic', 'academic-anthropologist', 'Academic Anthropologist'),
    entry('engineering', 'engineering-code-reviewer', 'Code Reviewer'),
    entry('engineering', 'engineering-drupal-performance', 'Drupal Performance'),
  ], NAMES);

  it('空关键词返回全部', () => {
    expect(filterAgentViews(views, '   ')).toHaveLength(3);
  });

  it('中文名与中文描述都能搜到', () => {
    expect(filterAgentViews(views, '人类学').map((v) => v.role))
      .toEqual(['academic-anthropologist']);
    expect(filterAgentViews(views, '田野调查').map((v) => v.role))
      .toEqual(['academic-anthropologist']);
  });

  it('英文名与路径仍可搜（未命中中文名的条目也能找到）', () => {
    expect(filterAgentViews(views, 'drupal').map((v) => v.role))
      .toEqual(['engineering-drupal-performance']);
    expect(filterAgentViews(views, 'code-reviewer').map((v) => v.role))
      .toEqual(['engineering-code-reviewer']);
  });

  it('没有匹配时返回空数组，不隐式回落全量', () => {
    expect(filterAgentViews(views, '不存在的角色')).toEqual([]);
  });
});

describe('zhNameCoverage', () => {
  it('统计命中条数', () => {
    const views = mergeAgentZhNames([
      entry('academic', 'academic-anthropologist', 'Academic Anthropologist'),
      entry('engineering', 'engineering-drupal-performance', 'Drupal Performance'),
    ], NAMES);
    expect(zhNameCoverage(views)).toBe(1);
    expect(zhNameCoverage([])).toBe(0);
  });
});
