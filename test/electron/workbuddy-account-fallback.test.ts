import { describe, it, expect, afterAll, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * 商城登录态回归测试。
 *
 * 背景：商城复用本机配套软件的 accounts.json。以前总是取数组第一个账号，
 * 一旦那个账号的 refresh token 被服务端吊销（needs_relogin=true），整个商城
 * 就报「登录态已失效」，明明本机还有别的可用账号。
 * 这里覆盖：
 *  1) needs_relogin / 已过期的账号被判定为不可用；
 *  2) 账号清单给出健康状态，可用账号只有一个时不应该算「全部失效」；
 *  3) 切换账号会把偏好写盘（不存在时拒绝）；
 *  4) 配套软件改名 WorkBuddy Shift 后目录从 ~/.wb-switch 迁到 ~/.workbuddy-shift，
 *     两处都要读、同 uid 取更新的那条、只剩新目录时仍然可用。
 */

const home = path.join(os.tmpdir(), `xiaoma-acc-home-${process.pid}`);
const userData = path.join(os.tmpdir(), `xiaoma-acc-data-${process.pid}`);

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

describe('配套软件改名 WorkBuddy Shift：新旧目录合并', () => {
  const shiftDir = path.join(home, '.workbuddy-shift');

  it('两处都有时按 uid 合并，同账号取刷新时间更新的那条', () => {
    fs.mkdirSync(shiftDir, { recursive: true });
    fs.writeFileSync(
      path.join(shiftDir, 'accounts.json'),
      JSON.stringify(
        [
          // 与旧目录同 uid，但 token 已在新软件里刷新（expiresAt 更晚）
          {
            uid: 'uid-ok',
            nickname: '可用账号（Shift 刷新后）',
            domain: 'www.codebuddy.cn',
            access_token: 'token-c-new',
            expiresAt: now + 60 * 24 * 3600 * 1000,
          },
          // 只在新目录里的账号
          {
            uid: 'uid-shift-only',
            nickname: '仅新目录账号',
            domain: 'www.codebuddy.cn',
            access_token: 'token-d',
            expiresAt: now + 30 * 24 * 3600 * 1000,
          },
        ],
        null,
        2
      ),
      'utf8'
    );

    const rows = listAccounts();
    // 3 条旧账号 + 1 条新账号，同 uid 不重复
    expect(rows).toHaveLength(4);
    expect(rows.map((r) => r.id)).toContain('uid-shift-only');
    // 同 uid 取新目录那条：用 nickname 区分新旧目录
    expect(rows.find((r) => r.id === 'uid-ok')?.nickname).toBe('可用账号（Shift 刷新后）');
    // 只在旧目录里的账号不能丢
    expect(rows.find((r) => r.id === 'uid-revoked')).toBeTruthy();
  });

  it('只剩新目录（旧目录被清理）时仍能读到登录态', () => {
    fs.rmSync(path.join(home, '.wb-switch'), { recursive: true, force: true });

    const rows = listAccounts();
    expect(rows.map((r) => r.id).sort()).toEqual(['uid-ok', 'uid-shift-only']);
  });

  it('两处都没有时抛错，提示里同时给出新旧两个路径', () => {
    fs.rmSync(shiftDir, { recursive: true, force: true });

    // listAccounts 内部吞掉异常返回 []
    expect(listAccounts()).toEqual([]);
    // 直接读登录态的操作要把两个候选路径都提示出来，否则用户按旧路径找不到文件
    expect(() => setActiveAccount('uid-ok')).toThrow(/\.workbuddy-shift[\s\S]*\.wb-switch/);
  });
});
