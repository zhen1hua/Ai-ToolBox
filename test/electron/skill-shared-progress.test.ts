import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

/**
 * Z 盘共享下载状态回归测试。
 *
 * 背景：断点续传分片与进度状态必须放在技能根目录（通常是 Z 盘共享盘），
 * 多台电脑才能协作：已完成的跳过、正在被别的电脑下载的让开、崩溃残留可接管。
 * 这里覆盖三件事：
 *  1) done.jsonl 追加后能读回，且末行写一半（进程被强杀）不影响解析；
 *  2) 占用声明是原子互斥的：别的机器占着时拿不到，过期后可接管；
 *  3) 共享进度统计能区分「已完成 / 本机 / 被占用」。
 */

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn(), on: vi.fn() },
  app: {
    getPath: () => path.join(os.tmpdir(), 'aigist-test-appdata'),
    getAppPath: () => process.cwd(),
    isPackaged: false,
  },
}));

const { syncPaths, readDoneLedger, appendDoneLedger, claimSkill, releaseClaim, readSyncStats } =
  await import('../../src/main/electron/workbuddy-store-ipc');

let root = '';

beforeAll(async () => {
  root = await fsp.mkdtemp(path.join(os.tmpdir(), 'wb-sync-'));
});
afterAll(async () => {
  await fsp.rm(root, { recursive: true, force: true }).catch(() => undefined);
});

describe('共享完成流水 done.jsonl', () => {
  it('追加后能按 skillId 读回，且容忍末行写一半', async () => {
    await appendDoneLedger(root, { i: 'skill_a', v: '1.0.0', h: 'hash-a', d: 'dev/a' });
    await appendDoneLedger(root, { i: 'skill_b', v: '1.0.0', h: 'hash-b' });

    let ledger = await readDoneLedger(root);
    expect(ledger.size).toBe(2);
    expect(ledger.get('skill_a')?.h).toBe('hash-a');

    // 模拟另一台机正在追加、进程被杀：留下半行 JSON
    const file = syncPaths(root).done;
    await fsp.appendFile(file, '{"i":"skill_c","v":"1.0', 'utf8');

    ledger = await readDoneLedger(root);
    expect(ledger.size).toBe(2); // 半行被丢弃，不影响已完成的记录

    // 续写完整行后仍能正常解析
    await fsp.appendFile(file, '0.0","h":"hash-c"}\n', 'utf8');
    ledger = await readDoneLedger(root);
    expect(ledger.size).toBe(3);
    expect(ledger.get('skill_c')?.h).toBe('hash-c');
  });

  it('同一技能重复追加时以最后一条为准，不重复计数', async () => {
    await appendDoneLedger(root, { i: 'skill_a', v: '2.0.0', h: 'hash-a2' });
    const ledger = await readDoneLedger(root);
    expect(ledger.get('skill_a')?.h).toBe('hash-a2');
    expect(ledger.size).toBe(3);
  });
});

describe('下载占用声明（跨机互斥）', () => {
  it('本机可抢占，释放后可被别人再抢', async () => {
    expect(await claimSkill(root, 'skill_lock')).toBe(true);
    await releaseClaim(root, 'skill_lock');
    expect(await claimSkill(root, 'skill_lock')).toBe(true);
    await releaseClaim(root, 'skill_lock');
  });

  it('别的机器占着时拿不到；声明过期后可接管', async () => {
    const id = 'skill_busy';
    const file = path.join(syncPaths(root).claims, `${id}.json`);
    await fsp.mkdir(path.dirname(file), { recursive: true });

    // 对方 1 分钟前开始下载（未过期）
    await fsp.writeFile(file, JSON.stringify({ m: 'other-pc', t: Date.now() - 60_000 }), 'utf8');
    expect(await claimSkill(root, id)).toBe(false);

    // 对方 20 分钟没动静（异常退出）-> 接管
    await fsp.writeFile(file, JSON.stringify({ m: 'other-pc', t: Date.now() - 20 * 60_000 }), 'utf8');
    expect(await claimSkill(root, id)).toBe(true);
    await releaseClaim(root, id);
  });
});

describe('共享进度统计', () => {
  it('区分已完成 / 本机完成 / 被占用', async () => {
    const stats = await readSyncStats(root);
    expect(stats.done).toBe(3);
    // skill_c 是测试里手写的半行续写记录、没带 machine 字段，所以只算 2 条本机
    expect(stats.mine).toBe(2);
    expect(stats.claimed).toBe(0);
    expect(stats.dir).toBe(syncPaths(root).dir);
  });
});
