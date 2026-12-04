import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * 回归：设置页的每个入口都必须落在某个导航分组里。
 *
 * 事故：`project-backup`（项目备份）加进了 settingItems，却漏在 navGroups 的
 * pick(...) 列表外——功能整套还在、组件也能挂载，但左侧导航永远渲染不出入口，
 * 用户看到的就是「这个功能怎么没了」。
 *
 * 现在 group 写在清单同一条记录上，这里再兜一道：key/group 必须成对出现且分组合法。
 */
const source = readFileSync(
  resolve(process.cwd(), 'src/renderer/pages/SettingsPage.vue'),
  'utf8'
);

const GROUP_KEYS = ['ai', 'data', 'preferences', 'system', 'other'];

const itemBlock = source.slice(
  source.indexOf('const settingItems'),
  source.indexOf('const navGroups')
);

/** 一行一个入口：`{ label: ..., key: "xxx", icon: ..., group: 'yyy', visible: ... }` */
const entries = [...itemBlock.matchAll(/key:\s*"([^"]+)"[^}]*?group:\s*'([^']+)'/g)].map(
  (m) => ({ key: m[1], group: m[2] })
);

describe('设置页导航分组完整性', () => {
  it('能解析出入口清单', () => {
    expect(entries.length).toBeGreaterThanOrEqual(14);
  });

  it('每个入口都声明了合法分组', () => {
    const invalid = entries.filter((entry) => !GROUP_KEYS.includes(entry.group));
    expect(invalid).toEqual([]);
  });

  it('所有入口的分组都在 navGroups 里被消费', () => {
    const groupsBlock = source.slice(
      source.indexOf('const navGroups'),
      source.indexOf('const compactMenuOptions')
    );
    const declared = [...groupsBlock.matchAll(/key:\s*'([^']+)'/g)].map((m) => m[1]);
    const missing = entries.filter((entry) => !declared.includes(entry.group));
    expect(missing.map((entry) => `${entry.key} -> ${entry.group}`)).toEqual([]);
  });

  it('项目备份入口存在且归在数据组（曾经整块消失过）', () => {
    expect(entries).toContainEqual({ key: 'project-backup', group: 'data' });
  });

  it('不再保留第二份 pick(...) 分组清单', () => {
    expect(itemBlock).not.toContain('pick(');
    const groupsBlock = source.slice(
      source.indexOf('const navGroups'),
      source.indexOf('const compactMenuOptions')
    );
    expect(groupsBlock).not.toContain('pick(');
  });
});
