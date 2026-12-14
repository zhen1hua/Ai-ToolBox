import { describe, expect, it } from 'vitest';
import type { AgencyAgentEntry, AgencyCatalog, AgencyDivision } from '../../src/shared/agency-agents-catalog';
import {
  DIVISION_LABELS_ZH,
  divisionLabelZh,
  filterAgents,
  formatAgentSize,
  groupAgentsByDivision,
  totalAgentCount,
} from '../../src/shared/agency-agents-group';

/** 上游 divisions.json 当前的 18 个部门 id，用于校验中文名映射齐全 */
const UPSTREAM_DIVISIONS = [
  'academic', 'design', 'engineering', 'finance', 'game-development', 'gis', 'healthcare',
  'marketing', 'paid-media', 'product', 'project-management', 'research', 'sales', 'security',
  'spatial-computing', 'specialized', 'support', 'testing',
];

function division(id: string, label = id, icon = 'Code', color = '#3B82F6'): AgencyDivision {
  return { id, label, icon, color };
}

function agent(divisionId: string, role: string): AgencyAgentEntry {
  return {
    id: `${divisionId}/${role}`,
    division: divisionId,
    role,
    path: `${divisionId}/${role}.md`,
    blobSha: 'a'.repeat(40),
    size: 4096,
    nameFromPath: role.split('-').join(' '),
    sourceUrl: `https://raw.githubusercontent.com/x/y/abc/${divisionId}/${role}.md`,
  };
}

function catalog(divisions: AgencyDivision[], agents: AgencyAgentEntry[]): AgencyCatalog {
  return { commitSha: 'a'.repeat(40), divisions, agents, fetchedAt: '2026-12-14T00:00:00.000Z' };
}

describe('division labels', () => {
  it('covers every upstream division id and no unknown keys', () => {
    const mapped = Object.keys(DIVISION_LABELS_ZH).sort();
    expect(mapped).toEqual([...UPSTREAM_DIVISIONS].sort());
    for (const id of UPSTREAM_DIVISIONS) {
      expect(DIVISION_LABELS_ZH[id], id).toBeTruthy();
    }
  });

  it('falls back to the upstream English label for unknown divisions', () => {
    expect(divisionLabelZh('engineering')).toBe('工程');
    expect(divisionLabelZh('brand-new', 'Brand New')).toBe('Brand New');
    expect(divisionLabelZh('brand-new')).toBe('brand-new');
  });
});

describe('groupAgentsByDivision', () => {
  it('returns an empty list without a catalog', () => {
    expect(groupAgentsByDivision(null)).toEqual([]);
  });

  it('keeps catalog division order, fills counts and skips empty divisions', () => {
    const cat = catalog(
      [division('design', 'Design'), division('engineering', 'Engineering'), division('healthcare', 'Healthcare')],
      [agent('engineering', 'engineering-code-reviewer'), agent('engineering', 'engineering-frontend'), agent('design', 'design-ui')],
    );

    const groups = groupAgentsByDivision(cat);

    expect(groups.map((g) => g.id)).toEqual(['design', 'engineering']);
    expect(groups.map((g) => g.count)).toEqual([1, 2]);
    expect(groups.every((g) => g.count === g.agents.length)).toBe(true);
    expect(groups[0].labelZh).toBe('设计');
    expect(groups[1].labelZh).toBe('工程');
    // 上游英文 label 与品牌色原样透传，供界面点缀与对照
    expect(groups[1].label).toBe('Engineering');
    expect(groups[1].color).toBe('#3B82F6');
  });

  it('drops divisions that the catalog lists but has no agents for', () => {
    const cat = catalog([division('gis')], []);
    expect(groupAgentsByDivision(cat)).toEqual([]);
  });
});

describe('filterAgents', () => {
  const agents = [
    agent('engineering', 'engineering-code-reviewer'),
    agent('engineering', 'engineering-frontend'),
    agent('design', 'design-ui'),
  ];

  it('returns every agent for a blank query', () => {
    expect(filterAgents(agents, '   ')).toHaveLength(3);
  });

  it('matches id, derived name and path, ignoring case and padding', () => {
    expect(filterAgents(agents, ' CODE-REVIEWER ').map((a) => a.role)).toEqual(['engineering-code-reviewer']);
    expect(filterAgents(agents, 'design ui').map((a) => a.role)).toEqual(['design-ui']);
    expect(filterAgents(agents, 'engineering/engineering-frontend.md').map((a) => a.role))
      .toEqual(['engineering-frontend']);
  });

  it('returns an empty list when nothing matches', () => {
    expect(filterAgents(agents, '不存在的角色')).toEqual([]);
  });
});

describe('totalAgentCount / formatAgentSize', () => {
  it('counts agents from the catalog and treats missing catalogs as zero', () => {
    expect(totalAgentCount(null)).toBe(0);
    expect(totalAgentCount(catalog([division('gis')], [agent('gis', 'gis-analyst')]))).toBe(1);
  });

  it('formats sizes readably without pretending to be an exact measure', () => {
    expect(formatAgentSize(0)).toBe('—');
    expect(formatAgentSize(Number.NaN)).toBe('—');
    expect(formatAgentSize(512)).toBe('512 B');
    expect(formatAgentSize(4096)).toBe('4.0 KB');
    expect(formatAgentSize(93 * 1024)).toBe('93 KB');
    expect(formatAgentSize(2 * 1024 * 1024)).toBe('2.0 MB');
  });
});
