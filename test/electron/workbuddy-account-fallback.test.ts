import { describe, it, expect, afterAll, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * 商城登录态回归测试。
 *
 * 背景：商城复用本机 wb-switch 的 accounts.json。以前总是取数组第一个账号，
 * 一旦那个账号的 refresh token 被服务端吊销（needs_relogin=true），整个商城
 * 就报「登录态已失效」，明明本机还有别的可用账号。
 * 这里覆盖：
 *  1) needs_relogin / 已过期的账号被判定为不可用；
 *  2) 账号清单给出健康状态，可用账号只有一个时不应该算「全部失效」；
 *  3) 切换账号会把偏好写盘（不存在时拒绝）。
 */

const home = path.join(os.tmpdir(), `aigist-acc-home-${process.pid}`);
const userData = path.join(os.tmpdir(), `aigist-acc-data-${process.pid}`);

const now = Date.now();
const accounts = [
  {
    uid: 'uid-revoked',
    nickname: '被吊销的账号',
    domain: 'www.codebuddy.cn',
    access_token: 'token-a',
    expiresAt: now + 30 * 24 * 3600 * 1000,
    needs_relogin: true,
    needs_relogin_reason: 'refresh token revoked (http 401)',
  },
  {
    uid: 'uid-expired',
    nickname: '已过期账号',
    domain: 'www.codebuddy.cn',
    access_token: 'token-b',
    expiresAt: now - 1000,
  },
  {
    uid: 'uid-ok',
    nickname: '可用账号',
    domain: 'www.codebuddy.cn',
    access_token: 'token-c',
    expiresAt: now + 30 * 24 * 3600 * 1000,
  },
];

fs.mkdirSync(path.join(home, '.wb-switch'), { recursive: true });
fs.writeFileSync(
  path.join(home, '.wb-switch', 'accounts.json'),
  JSON.stringify(accounts, null, 2),
  'utf8'
);

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn(), on: vi.fn() },
  app: {
    // home 决定 accounts.json 位置，userData 决定账号偏好文件位置
    getPath: (key?: string) => (key === 'home' ? home : userData),
    getAppPath: () => process.cwd(),
    isPackaged: false,
  },
}));

const { listAccounts, setActiveAccount } = await import(
  '../../src/main/electron/workbuddy-store-ipc'
);

afterAll(() => {
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(userData, { recursive: true, force: true });
});

describe('商城登录态：跳过失效账号', () => {
  it('needs_relogin / 过期账号标记为不可用，只有健康账号可用', () => {
    const rows = listAccounts();
    expect(rows).toHaveLength(3);

    const revoked = rows.find((r) => r.id === 'uid-revoked')!;
    expect(revoked.needsRelogin).toBe(true);
    expect(revoked.healthy).toBe(false);

    const expired = rows.find((r) => r.id === 'uid-expired')!;
    expect(expired.expired).toBe(true);
    expect(expired.healthy).toBe(false);

    const ok = rows.find((r) => r.id === 'uid-ok')!;
    expect(ok.healthy).toBe(true);

    // 恰好一个可用账号：这时不应该再报「登录态全部失效」
    expect(rows.filter((r) => r.healthy)).toHaveLength(1);
  });

  it('切换账号会写入本机偏好文件，且账号不存在时拒绝', () => {
    const res = setActiveAccount('uid-ok');
    expect(res.ok).toBe(true);

    const pref = JSON.parse(
      fs.readFileSync(path.join(userData, 'workbuddy-account.json'), 'utf8')
    ) as { id: string };
    expect(pref.id).toBe('uid-ok');

    // 偏好生效后，该账号在清单里被标记为 active
    const rows = listAccounts();
    expect(rows.find((r) => r.id === 'uid-ok')?.active).toBe(true);

    const bad = setActiveAccount('uid-not-exist');
    expect(bad.ok).toBe(false);
    expect(bad.error).toBeTruthy();
  });
});
