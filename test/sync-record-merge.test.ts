import { describe, expect, it } from 'vitest';
import { dedupeRecordsByBusinessKey, recordTimestamp } from '../src/shared/sync-record-merge';

describe('recordTimestamp', () => {
  it('识别 Date、ISO 字符串与毫秒数', () => {
    const iso = '2026-12-07T14:35:16.103Z';
    const ms = Date.parse(iso);
    expect(recordTimestamp({ updatedAt: iso })).toBe(ms);
    expect(recordTimestamp({ updatedAt: new Date(ms) })).toBe(ms);
    expect(recordTimestamp({ updatedAt: ms })).toBe(ms);
  });

  it('字段缺失或非法时返回 0，不抛错', () => {
    expect(recordTimestamp({})).toBe(0);
    expect(recordTimestamp({ updatedAt: 'not-a-date' })).toBe(0);
    expect(recordTimestamp(null)).toBe(0);
  });

  it('updatedAt 缺失时退到 createdAt', () => {
    expect(recordTimestamp({ createdAt: '2026-01-02T00:00:00.000Z' })).toBe(Date.parse('2026-01-02T00:00:00.000Z'));
  });
});

describe('dedupeRecordsByBusinessKey', () => {
  it('同一个 configId 的两份副本只留较新的一条', () => {
    const records = [
      { uuid: 'B', configId: 'same', name: '旧名字', updatedAt: '2026-11-20T00:00:00.000Z' },
      { uuid: 'A', configId: 'same', name: '新名字', updatedAt: '2026-12-07T14:35:16.103Z' },
    ];
    const { records: kept, dropped } = dedupeRecordsByBusinessKey(records, 'configId');
    expect(kept).toHaveLength(1);
    expect(kept[0]).toMatchObject({ uuid: 'A', name: '新名字' });
    expect(dropped).toHaveLength(1);
  });

  it('较新的一份排在前时也保留它', () => {
    const records = [
      { uuid: 'A', configId: 'same', name: '新名字', updatedAt: '2026-12-07T14:35:16.103Z' },
      { uuid: 'B', configId: 'same', name: '旧名字', updatedAt: '2026-11-20T00:00:00.000Z' },
    ];
    const { records: kept, dropped } = dedupeRecordsByBusinessKey(records, 'configId');
    expect(kept).toHaveLength(1);
    expect(kept[0]).toMatchObject({ uuid: 'A' });
    expect(dropped).toHaveLength(1);
    expect(dropped[0]).toMatchObject({ uuid: 'B' });
  });

  it('业务键为空的多条记录都保留（IndexedDB 允许多个 undefined）', () => {
    const records = [
      { uuid: 'A', name: '没有 configId 的旧配置' },
      { uuid: 'B', name: '另一条没有 configId 的旧配置' },
      { uuid: 'C', configId: null },
    ];
    const { records: kept, dropped } = dedupeRecordsByBusinessKey(records, 'configId');
    expect(kept).toHaveLength(3);
    expect(dropped).toHaveLength(0);
  });

  it('业务键互不相同则一条都不丢', () => {
    const records = [
      { uuid: 'A', configId: 'c1', updatedAt: '2026-12-07T00:00:00.000Z' },
      { uuid: 'B', configId: 'c2', updatedAt: '2026-12-07T00:00:00.000Z' },
    ];
    const { records: kept, dropped } = dedupeRecordsByBusinessKey(records, 'configId');
    expect(kept).toHaveLength(2);
    expect(dropped).toHaveLength(0);
  });

  it('两条都没有时间字段时保留先出现的那条', () => {
    const records = [
      { uuid: 'first', configId: 'same' },
      { uuid: 'second', configId: 'same' },
    ];
    const { records: kept } = dedupeRecordsByBusinessKey(records, 'configId');
    expect(kept).toHaveLength(1);
    expect(kept[0]).toMatchObject({ uuid: 'first' });
  });
});
