import { describe, expect, it } from 'vitest';
import {
  OVERRIDE_EDIT_DESCRIPTION,
  OVERRIDE_MAX_VERSIONS,
  createOverrideRecord,
  isValidOverrideContent,
  overrideRestoreDescription,
  parseOverrideRecord,
  restoreOverrideVersion,
  summarizeOverride,
  type AgencyOverrideRecord,
} from '../../src/shared/agency-agents-override';

const NOW = '2026-01-01T00:00:00.000Z';
const LATER = '2026-01-02T00:00:00.000Z';

/** 从一条空记录开始，按顺序存几版，返回最新记录 */
function build(...contents: string[]): AgencyOverrideRecord {
  let record: AgencyOverrideRecord | null = null;
  contents.forEach((content, index) => {
    record = createOverrideRecord({
      agentId: 'engineering/frontend',
      content,
      description: `第 ${index + 1} 版`,
      previous: record,
      now: NOW,
    });
  });
  return record as unknown as AgencyOverrideRecord;
}

describe('角色库本地副本 - 版本模型', () => {
  it('第一版从 1 开始，内容与历史首条一致', () => {
    const record = build('# Role\n')!;
    expect(record.history).toHaveLength(1);
    expect(record.history[0].version).toBe(1);
    // content 恒等于 history[0].content：读取方不必自己算「当前是哪一版」
    expect(record.content).toBe(record.history[0].content);
    expect(record.updatedAt).toBe(NOW);
  });

  it('每次保存递增一版，历史新的在前', () => {
    const record = build('v1\n', 'v2\n', 'v3\n');
    expect(record.history.map((item) => item.version)).toEqual([3, 2, 1]);
    expect(record.history.map((item) => item.content)).toEqual(['v3\n', 'v2\n', 'v1\n']);
    expect(record.content).toBe('v3\n');
  });

  it('内容没变不生成新版本，点两次保存不会多两版噪声', () => {
    const first = build('same\n');
    const again = createOverrideRecord({
      agentId: first.agentId,
      content: 'same\n',
      description: OVERRIDE_EDIT_DESCRIPTION,
      previous: first,
      now: LATER,
    });
    expect(again).toBeNull();
  });

  it('空白正文不落盘：空副本等于把角色清空', () => {
    expect(isValidOverrideContent('   ')).toBe(false);
    expect(isValidOverrideContent('')).toBe(false);
    expect(isValidOverrideContent(null)).toBe(false);
    expect(createOverrideRecord({
      agentId: 'a',
      content: '  \n',
      description: OVERRIDE_EDIT_DESCRIPTION,
      now: NOW,
    })).toBeNull();
  });

  it('恢复某个版本 = 存成新版本，而不是删掉后面的历史', () => {
    const record = build('v1\n', 'v2\n', 'v3\n');
    const restored = restoreOverrideVersion(record, 1, LATER)!;
    expect(restored.history.map((item) => item.version)).toEqual([4, 3, 2, 1]);
    expect(restored.content).toBe('v1\n');
    // 「恢复自 v1」这件事本身留在记录里，和提示词历史一致
    expect(restored.history[0].changeDescription).toBe(overrideRestoreDescription(1));
    expect(restored.updatedAt).toBe(LATER);
    // 被恢复的旧版本仍在历史中，可以再恢复回去
    expect(restored.history.some((item) => item.version === 3)).toBe(true);
  });

  it('恢复不存在的版本返回 null，不改动原记录', () => {
    const record = build('v1\n');
    expect(restoreOverrideVersion(record, 9, LATER)).toBeNull();
  });

  it(`最多保留 ${OVERRIDE_MAX_VERSIONS} 版，超出丢最旧的`, () => {
    let record: AgencyOverrideRecord | null = null;
    for (let i = 1; i <= OVERRIDE_MAX_VERSIONS + 5; i += 1) {
      record = createOverrideRecord({
        agentId: 'engineering/frontend',
        content: `v${i}\n`,
        description: OVERRIDE_EDIT_DESCRIPTION,
        previous: record,
        now: NOW,
      });
    }
    expect(record!.history).toHaveLength(OVERRIDE_MAX_VERSIONS);
    expect(record!.history[0].version).toBe(OVERRIDE_MAX_VERSIONS + 5);
    // 最旧的那几版被挤掉了，版本号连续不回头
    expect(record!.history[OVERRIDE_MAX_VERSIONS - 1].version).toBe(6);
  });

  it('摘要只带版本号与时间，不把正文搬给列表', () => {
    const record = build('v1\n', 'v2\n');
    const summary = summarizeOverride(record);
    expect(summary).toEqual({
      agentId: 'engineering/frontend',
      version: 2,
      updatedAt: NOW,
      versionCount: 2,
    });
    expect('content' in summary).toBe(false);
  });
});

describe('角色库本地副本 - 落盘解析', () => {
  it('解析合法记录', () => {
    const record = build('v1\n', 'v2\n');
    const parsed = parseOverrideRecord(JSON.stringify(record));
    expect(parsed?.content).toBe('v2\n');
    expect(parsed?.history.map((item) => item.version)).toEqual([2, 1]);
  });

  it('坏文件当作没有副本，界面回落上游原文而不是显示空白', () => {
    expect(parseOverrideRecord('not json')).toBeNull();
    expect(parseOverrideRecord('null')).toBeNull();
    expect(parseOverrideRecord('[]')).toBeNull();
    expect(parseOverrideRecord(JSON.stringify({ agentId: 'a', content: '', history: [] }))).toBeNull();
    expect(parseOverrideRecord(JSON.stringify({ agentId: '', content: 'x', history: [] }))).toBeNull();
  });

  it('历史里坏掉的条目被跳过，整条记录仍然可用', () => {
    const raw = JSON.stringify({
      agentId: 'engineering/frontend',
      content: 'v2\n',
      updatedAt: LATER,
      history: [
        { version: 2, content: 'v2\n', createdAt: LATER, changeDescription: '编辑更新' },
        { version: 1, content: '' },
        { content: 'no version' },
        null,
      ],
    });
    const parsed = parseOverrideRecord(raw);
    expect(parsed?.history).toHaveLength(1);
    expect(parsed?.content).toBe('v2\n');
  });

  it('老文件里 content 与 history[0] 不一致时，以 history[0] 为准', () => {
    const raw = JSON.stringify({
      agentId: 'engineering/frontend',
      content: '旧的外层正文',
      updatedAt: LATER,
      history: [{ version: 2, content: '历史里的正文', createdAt: LATER, changeDescription: '' }],
    });
    expect(parseOverrideRecord(raw)?.content).toBe('历史里的正文');
  });
});
