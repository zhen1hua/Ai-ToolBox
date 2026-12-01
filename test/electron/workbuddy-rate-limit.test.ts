import { describe, it, expect, beforeAll, vi } from 'vitest';
import os from 'node:os';
import path from 'node:path';

/**
 * 下载速率限制回归测试。
 *
 * 背景：一次性下载 7 万个技能会产生几十万次请求，原来只靠并发数控制，
 * 没有全局限速，很容易触发服务端风控（429 / 业务限流码）。
 * 现在所有出站请求都过同一个 pacer：
 *  1) 档位决定最小请求间隔（safe 400ms / balanced 200ms / fast 90ms）；
 *  2) 被限流后惩罚间隔翻倍，之后逐渐回落；
 *  3) Retry-After 支持秒数与 HTTP 日期两种写法。
 */

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn(), on: vi.fn() },
  app: {
    getPath: () => path.join(os.tmpdir(), 'aigist-rate-test-data'),
    getAppPath: () => process.cwd(),
    isPackaged: false,
  },
}));

const { applyRatePreset, acquireOutboundSlot, pacerSnapshot, noteThrottled, parseRetryAfter } =
  await import('../../src/main/electron/workbuddy-store-ipc');

beforeAll(() => {
  applyRatePreset('fast');
});

describe('下载限流', () => {
  it('safe 档位会把相邻请求拉开到约 400ms', async () => {
    applyRatePreset('safe');
    const t0 = Date.now();
    const r1 = await acquireOutboundSlot();
    const r2 = await acquireOutboundSlot();
    const elapsed = Date.now() - t0;
    r1();
    r2();
    expect(elapsed).toBeGreaterThanOrEqual(330);
  });

  it('fast 档位间隔明显更短', async () => {
    applyRatePreset('fast');
    const t0 = Date.now();
    const r1 = await acquireOutboundSlot();
    const r2 = await acquireOutboundSlot();
    const elapsed = Date.now() - t0;
    r1();
    r2();
    expect(elapsed).toBeLessThan(400);
  });

  it('被限流后惩罚间隔变大，且次数被统计', async () => {
    applyRatePreset('fast');
    const before = pacerSnapshot();
    const penalty = noteThrottled(1000);
    expect(penalty).toBeGreaterThanOrEqual(600);
    const after = pacerSnapshot();
    expect(after.penaltyMs).toBeGreaterThanOrEqual(penalty);
    expect(after.throttleCount).toBe(before.throttleCount + 1);
  });

  it('Retry-After 支持秒数与 HTTP 日期', () => {
    expect(parseRetryAfter('2')).toBe(2000);
    expect(parseRetryAfter('0')).toBe(0);
    const date = new Date(Date.now() + 5000).toUTCString();
    const ms = parseRetryAfter(date);
    expect(ms).toBeGreaterThan(0);
    expect(ms).toBeLessThanOrEqual(5000);
    expect(parseRetryAfter('not-a-date')).toBeUndefined();
    expect(parseRetryAfter(null)).toBeUndefined();
  });
});
