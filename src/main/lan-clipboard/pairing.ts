/**
 * 配对：让两台设备确认「我们确实互相同意」，然后把一个共享口令存下来。
 *
 * 流程（数字比对，和蓝牙的 numeric comparison 一个思路）：
 *   1. 一方点「配对」→ 发 pair-request
 *   2. 收到请求的一方生成 6 位码 → 发 pair-challenge，同时自己也显示这 6 位
 *   3. 两边屏幕上都出现同一个 6 位码，各自点确认 —— 用户看到的一致才算数
 *   4. 由生成码的一方造共享口令，通过 pair-result 交给对方
 *
 * 6 位码会走网络，所以它本身不是秘密，安全性来自「两张屏幕对得上」。
 * 真正的凭据是口令：之后每次 hello 都带一个用口令算出的 proof，
 * 没有口令的人无法冒充已配对设备。
 */

import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';

import {
  LAN_CLIPBOARD_PAIRING_CODE_LENGTH,
  LAN_CLIPBOARD_PAIRING_TTL_MS
} from '../../shared/lan-clipboard/protocol';

export type PairingRole = 'issuer' | 'requester';

export interface PairingSession {
  peerDeviceId: string
  peerDeviceName: string
  role: PairingRole
  /** requester 在收到 challenge 之前还没有码。 */
  code: string | null
  expiresAt: number
  localConfirmed: boolean
  remoteConfirmed: boolean
}

export function generatePairingCode(): string {
  return String(randomInt(0, 10 ** LAN_CLIPBOARD_PAIRING_CODE_LENGTH))
    .padStart(LAN_CLIPBOARD_PAIRING_CODE_LENGTH, '0');
}

export function createPairingSecret(): string {
  return randomBytes(32).toString('hex');
}

/**
 * 用共享口令算出一个只能由「知道口令的两端」产生的指纹。
 *
 * 两个 deviceId 先排序再拼进去：这样两端算出来的值一定相同
 * （不需要约定谁是「我」谁是「对方」），同时又绑定了这对设备，
 * 把 A↔B 的 proof 拿去连 C 会验不过。
 */
export function computeAuthProof(secret: string, myDeviceId: string, peerDeviceId: string): string {
  const [first, second] = [myDeviceId, peerDeviceId].sort();
  return createHash('sha256').update(`${secret}|${first}|${second}`).digest('hex');
}

export function verifyAuthProof(
  secret: string,
  myDeviceId: string,
  peerDeviceId: string,
  proof: string | undefined
): boolean {
  if (!proof) return false;
  const expected = computeAuthProof(secret, myDeviceId, peerDeviceId);
  const left = Buffer.from(proof, 'utf8');
  const right = Buffer.from(expected, 'utf8');
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/**
 * 担保票据的签名。
 *
 * 签名者是「目标设备本来就信任的那台电脑」（issuer），它用 issuer↔target 的共享口令
 * 为「applicant 想绑定 target」这件事背书。applicant 只是转发票据，拿不到口令，
 * 所以伪造不了；target 用自己的口令复算即可验证。
 * expiresAt 卡住票据的复用窗口，避免一张票据被存下来反复用。
 */
export function computeAttestationMac(
  secret: string,
  issuerDeviceId: string,
  applicantDeviceId: string,
  targetDeviceId: string,
  expiresAt: number
): string {
  return createHmac('sha256', secret)
    .update(`attest|${issuerDeviceId}|${applicantDeviceId}|${targetDeviceId}|${expiresAt}`)
    .digest('hex');
}

export function verifyAttestationMac(
  secret: string,
  issuerDeviceId: string,
  applicantDeviceId: string,
  targetDeviceId: string,
  expiresAt: number,
  mac: string
): boolean {
  const expected = computeAttestationMac(secret, issuerDeviceId, applicantDeviceId, targetDeviceId, expiresAt);
  const left = Buffer.from(mac, 'utf8');
  const right = Buffer.from(expected, 'utf8');
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

export interface PairingManagerOptions {
  now?: () => number
  ttlMs?: number
  createCode?: () => string
}

/**
 * 待确认的配对会话。同一时刻对同一个设备只会有一场，
 * 重复发起时重开一场（旧码作废），避免出现「两个码都对」的歧义。
 */
export class PairingManager {
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly createCode: () => string;
  private readonly sessions = new Map<string, PairingSession>();

  constructor(options: PairingManagerOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.ttlMs = options.ttlMs ?? LAN_CLIPBOARD_PAIRING_TTL_MS;
    this.createCode = options.createCode ?? generatePairingCode;
  }

  /** 我方主动发起：先建会话，等对方回 challenge。 */
  beginAsRequester(peerDeviceId: string, peerDeviceName: string): PairingSession {
    const session: PairingSession = {
      peerDeviceId,
      peerDeviceName,
      role: 'requester',
      code: null,
      expiresAt: this.now() + this.ttlMs,
      localConfirmed: false,
      remoteConfirmed: false
    };
    this.sessions.set(peerDeviceId, session);
    return session;
  }

  /** 对方发起：生成码，同时发出去也自己显示。 */
  beginAsIssuer(peerDeviceId: string, peerDeviceName: string): PairingSession {
    const session: PairingSession = {
      peerDeviceId,
      peerDeviceName,
      role: 'issuer',
      code: this.createCode(),
      expiresAt: this.now() + this.ttlMs,
      localConfirmed: false,
      remoteConfirmed: false
    };
    this.sessions.set(peerDeviceId, session);
    return session;
  }

  /** 收到 challenge：把码填进我方会话。没有会话或已过期则返回 null。 */
  attachChallenge(peerDeviceId: string, code: string, expiresAt: number): PairingSession | null {
    const session = this.get(peerDeviceId);
    if (!session) return null;
    if (expiresAt > 0 && expiresAt < this.now()) return null;
    session.code = code;
    return session;
  }

  get(peerDeviceId: string): PairingSession | null {
    const session = this.sessions.get(peerDeviceId);
    if (!session) return null;
    if (session.expiresAt <= this.now()) {
      this.sessions.delete(peerDeviceId);
      return null;
    }
    return session;
  }

  list(): PairingSession[] {
    this.sweep();
    return [...this.sessions.values()];
  }

  confirmLocal(peerDeviceId: string): PairingSession | null {
    const session = this.get(peerDeviceId);
    if (!session) return null;
    session.localConfirmed = true;
    return session;
  }

  confirmRemote(peerDeviceId: string): PairingSession | null {
    const session = this.get(peerDeviceId);
    if (!session) return null;
    session.remoteConfirmed = true;
    return session;
  }

  remove(peerDeviceId: string): void {
    this.sessions.delete(peerDeviceId);
  }

  clear(): void {
    this.sessions.clear();
  }

  /** 清理过期会话，返回被清掉的设备 id。 */
  sweep(): string[] {
    const now = this.now();
    const expired: string[] = [];
    for (const [peerDeviceId, session] of this.sessions.entries()) {
      if (session.expiresAt <= now) {
        this.sessions.delete(peerDeviceId);
        expired.push(peerDeviceId);
      }
    }
    return expired;
  }
}
