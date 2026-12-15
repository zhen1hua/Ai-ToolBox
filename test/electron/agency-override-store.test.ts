import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  OVERRIDE_DIR,
  clearOverride,
  listOverrideIndex,
  overrideDir,
  overrideFilePath,
  readOverride,
  restoreOverride,
  saveOverride,
} from '../../src/main/electron/agency-override-store';

/** 用非 agency-agents 的来源：那条路径会落到 app.getPath，测试里没有 electron 可用 */
const SOURCE = 'fabric';
const AGENT = 'data/patterns/system/summarize';

let root = '';

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'agency-override-'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('角色库本地副本 - 落盘', () => {
  it('副本按 agentId 落盘在来源目录下，文件名是定长 sha1', () => {
    const dir = overrideDir(SOURCE, root);
    expect(dir).toBe(path.join(root, 'by-source', SOURCE, OVERRIDE_DIR));

    const file = overrideFilePath(SOURCE, AGENT, root);
    // agentId 含 `/` 不能直接当文件名
    expect(path.dirname(file)).toBe(dir);
    expect(path.basename(file)).toMatch(/^[0-9a-f]{40}\.json$/);
    // 同一个 id 每次都落到同一个文件：上游改了 SHA 也不会让副本变孤儿
    expect(overrideFilePath(SOURCE, AGENT, root)).toBe(file);
  });

  it('保存后能读回，第一版从 1 开始', async () => {
    const { record, changed } = await saveOverride({
      sourceId: SOURCE,
      agentId: AGENT,
      content: 'v1\n',
      description: '编辑更新',
      dir: root,
    });
    expect(changed).toBe(true);
    expect(record?.history[0].version).toBe(1);

    const read = await readOverride(SOURCE, AGENT, root);
    expect(read?.content).toBe('v1\n');
    expect(read?.agentId).toBe(AGENT);
  });

  it('内容没变时不写盘、不生成新版本', async () => {
    await saveOverride({ sourceId: SOURCE, agentId: AGENT, content: 'v1\n', description: '', dir: root });
    const second = await saveOverride({
      sourceId: SOURCE,
      agentId: AGENT,
      content: 'v1\n',
      description: '',
      dir: root,
    });
    expect(second.changed).toBe(false);
    expect(second.record?.history).toHaveLength(1);
  });

  it('改两次得到两版，历史新的在前', async () => {
    await saveOverride({ sourceId: SOURCE, agentId: AGENT, content: 'v1\n', description: '', dir: root });
    await saveOverride({ sourceId: SOURCE, agentId: AGENT, content: 'v2\n', description: '', dir: root });
    const read = await readOverride(SOURCE, AGENT, root);
    expect(read?.content).toBe('v2\n');
    expect(read?.history.map((item) => item.version)).toEqual([2, 1]);
  });

  it('恢复历史版本 = 存成新版本，历史不丢', async () => {
    await saveOverride({ sourceId: SOURCE, agentId: AGENT, content: 'v1\n', description: '', dir: root });
    await saveOverride({ sourceId: SOURCE, agentId: AGENT, content: 'v2\n', description: '', dir: root });

    const restored = await restoreOverride(SOURCE, AGENT, 1, root);
    expect(restored?.content).toBe('v1\n');
    expect(restored?.history.map((item) => item.version)).toEqual([3, 2, 1]);
    expect(restored?.history[0].changeDescription).toContain('恢复自 v1');
  });

  it('恢复不存在的版本返回 null，原记录不动', async () => {
    await saveOverride({ sourceId: SOURCE, agentId: AGENT, content: 'v1\n', description: '', dir: root });
    expect(await restoreOverride(SOURCE, AGENT, 99, root)).toBeNull();
    expect((await readOverride(SOURCE, AGENT, root))?.content).toBe('v1\n');
  });

  it('还原上游原文：删除副本后读回 null', async () => {
    await saveOverride({ sourceId: SOURCE, agentId: AGENT, content: 'v1\n', description: '', dir: root });
    expect(await clearOverride(SOURCE, AGENT, root)).toBe(true);
    expect(await readOverride(SOURCE, AGENT, root)).toBeNull();
    expect(await listOverrideIndex(SOURCE, root)).toEqual({});
  });

  it('索引按 agentId 聚合，坏文件跳过、不影响其它条目', async () => {
    await saveOverride({ sourceId: SOURCE, agentId: 'a/one', content: 'x\n', description: '', dir: root });
    await saveOverride({ sourceId: SOURCE, agentId: 'a/two', content: 'y\n', description: '', dir: root });
    // 手写一条坏文件：模拟磁盘损坏 / 旧版本写坏
    await writeFile(path.join(overrideDir(SOURCE, root), 'broken.json'), '{oops', 'utf8');

    const index = await listOverrideIndex(SOURCE, root);
    expect(Object.keys(index).sort()).toEqual(['a/one', 'a/two']);
    expect(index['a/one'].version).toBe(1);
    expect(index['a/one'].versionCount).toBe(1);

    // 坏文件仍躺在目录里，只是不参与索引
    const files = await readdir(overrideDir(SOURCE, root));
    expect(files).toContain('broken.json');
  });

  it('没有副本目录时索引是空对象，不是报错', async () => {
    expect(await listOverrideIndex('never-used', root)).toEqual({});
  });
});
