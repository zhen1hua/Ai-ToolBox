/**
 * 手机浏览器接入的凭据管理。
 *
 * 两种进门方式，都在电脑屏幕上给出：
 *   1. 二维码里带的票据（一串随机十六进制）；
 *   2. 6 位数字码，手输用。
 * 两者共用同一个轮换周期：每 10 分钟换一次，过期后自动续一张新的。
 * 换来的是一个长期令牌，存在手机 localStorage 里，之后每次请求带上它就行。
 *
 * 为什么票据可以重复使用而不是一次性的：手机页面可能被浏览器回收、刷新、
 * 或者在另一台手机上打开同一个地址。做成一次性的话，每次都要回电脑屏幕前重新扫。
 * 安全性来自「这张码只出现在电脑屏幕上」，和蓝牙配对码是同一个思路。
 *
 * 连续输错 5 次锁 60 秒：6 位码只有一百万种，不挡的话同网段的人可以慢慢试。
 */

import { randomBytes, randomInt, timingSafeEqual } from 'node:crypto';

export const WEB_PAIRING_TTL_MS = 10 * 60 * 1000;
export const WEB_PAIRING_CODE_LENGTH = 6;
export const WEB_MAX_FAILURES = 5;
export const WEB_LOCK_MS = 60 * 1000;
/** 与 config.ts 里的校验保持一致：32 字节十六进制。 */
const TOKEN_PATTERN = /^[a-f0-9]{64}$/;

export interface WebClientRecord {
  token: string
  /** 手机型号之类的标签，只用于面板上显示「哪台手机连过」。 */
  label: string
  createdAt: number
}

export interface WebPairingTicket {
  /** 二维码里带的那串票据。 */
  token: string
  /** 手输用的 6 位码。 */
  code: string
  expiresAt: number
}

export type WebRedeemResult =
  | { ok: true; token: string; client: WebClientRecord }
  | { ok: false; reason: 'invalid' | 'locked'; retryAfterMs?: number };

export interface WebAccessOptions {
  now?: () => number
  ttlMs?: number
  initialClients?: WebClientRecord[]
  createToken?: () => string
  createCode?: () => string
}

function defaultToken(): string {
  return randomBytes(32).toString('hex');
}

function defaultCode(): string {
  return String(randomInt(0, 10 ** WEB_PAIRING_CODE_LENGTH))
    .padStart(WEB_PAIRING_CODE_LENGTH, '0');
}

function equalsConstantTime(left: string, right: string): boolean {
  const a = Buffer.from(left, 'utf8');
  const b = Buffer.from(right, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export class WebAccessControl {
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly createToken: () => string;
  private readonly createCode: () => string;
  private readonly failures = new Map<string, { count: number; lockedUntil: number }>();

  private ticket = '';
  private code = '';
  private expiresAt = 0;
  private clients: WebClientRecord[];

  constructor(options: WebAccessOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.ttlMs = options.ttlMs ?? WEB_PAIRING_TTL_MS;
    this.createToken = options.createToken ?? defaultToken;
    this.createCode = options.createCode ?? defaultCode;
    this.clients = (options.initialClients ?? [])
      .filter(client => TOKEN_PATTERN.test(client.token));
  }

  /** 当前该显示在面板上的票据；过期会自动换新的一张。 */
  currentTicket(): WebPairingTicket {
    this.ensureTicket();
    return { token: this.ticket, code: this.code, expiresAt: this.expiresAt };
  }

  isLocked(ip: string): boolean {
    const record = this.failures.get(ip);
    if (!record) return false;
    // 还没触发锁定：计数要留着继续累加，不能在这里删掉，
    // 否则每次调用都会把进度清零，连错多少次都锁不上。
    if (record.lockedUntil === 0) return false;
    if (record.lockedUntil > this.now()) return true;
    // 锁已过期：清掉记录，重新给机会
    this.failures.delete(ip);
    return false;
  }

  /** 用票据或 6 位码换长期令牌。 */
  redeem(secret: string, label: string, ip: string): WebRedeemResult {
    const now = this.now();
    if (this.isLocked(ip)) {
      const record = this.failures.get(ip);
      return { ok: false, reason: 'locked', retryAfterMs: Math.max(0, (record?.lockedUntil ?? now) - now) };
    }

    this.ensureTicket(now);
    const input = secret.trim().toLowerCase();
    const matches = (input.length > 0 && equalsConstantTime(input, this.ticket))
      || (input.length > 0 && equalsConstantTime(input.replace(/[\s-]/gu, ''), this.code));

    if (!matches) {
      this.noteFailure(ip, now);
      return { ok: false, reason: 'invalid' };
    }

    this.failures.delete(ip);
    const client: WebClientRecord = {
      token: this.createToken(),
      label: label.trim().slice(0, 40) || '手机浏览器',
      createdAt: now
    };
    // 同一台手机（同 label）重连时替换旧令牌，避免列表里堆一长串
    this.clients = this.clients.filter(item => item.label !== client.label);
    this.clients.push(client);
    if (this.clients.length > 8) {
      this.clients = this.clients.slice(-8);
    }
    return { ok: true, token: client.token, client };
  }

  verify(token: string | null | undefined): boolean {
    if (!token || !TOKEN_PATTERN.test(token)) return false;
    return this.clients.some(client => equalsConstantTime(client.token, token));
  }

  list(): WebClientRecord[] {
    return this.clients.map(client => ({ ...client }));
  }

  remove(token: string): boolean {
    const before = this.clients.length;
    this.clients = this.clients.filter(client => client.token !== token);
    return this.clients.length !== before;
  }

  clearClients(): void {
    this.clients = [];
  }

  private ensureTicket(now = this.now()): void {
    if (this.ticket && this.code && this.expiresAt > now) return;
    this.ticket = this.createToken();
    this.code = this.createCode();
    this.expiresAt = now + this.ttlMs;
  }

  private noteFailure(ip: string, now: number): void {
    const record = this.failures.get(ip) ?? { count: 0, lockedUntil: 0 };
    record.count += 1;
    if (record.count >= WEB_MAX_FAILURES) {
      record.lockedUntil = now + WEB_LOCK_MS;
      record.count = 0;
    }
    this.failures.set(ip, record);
  }
}
