import { describe, expect, it } from 'vitest';

import {
  PairingManager,
  computeAuthProof,
  createPairingSecret,
  generatePairingCode,
  verifyAuthProof
} from '@main/lan-clipboard/pairing';

describe('配对码与口令', () => {
  it('配对码固定 6 位纯数字，不足补零', () => {
    for (let index = 0; index < 50; index += 1) {
      expect(generatePairingCode()).toMatch(/^\d{6}$/);
    }
  });

  it('口令是 64 位小写十六进制', () => {
    expect(createPairingSecret()).toMatch(/^[a-f0-9]{64}$/);
  });

  it('两端算出的 proof 相同（与谁是「我」无关）', () => {
    const secret = createPairingSecret();
    const fromA = computeAuthProof(secret, 'device-aaa', 'device-bbb');
    const fromB = computeAuthProof(secret, 'device-bbb', 'device-aaa');
    expect(fromA).toBe(fromB);
    expect(fromA).toMatch(/^[a-f0-9]{64}$/);
  });

  it('口令不同则 proof 不同', () => {
    const one = computeAuthProof(createPairingSecret(), 'device-aaa', 'device-bbb');
    const two = computeAuthProof(createPairingSecret(), 'device-aaa', 'device-bbb');
    expect(one).not.toBe(two);
  });

  it('换了对方 deviceId 就验不过（不能拿 A↔B 的 proof 冒充 A↔C）', () => {
    const secret = createPairingSecret();
    const proof = computeAuthProof(secret, 'device-aaa', 'device-bbb');
    expect(verifyAuthProof(secret, 'device-aaa', 'device-bbb', proof)).toBe(true);
    expect(verifyAuthProof(secret, 'device-ccc', 'device-bbb', proof)).toBe(false);
  });

  it('没有 proof、proof 乱写都验不过', () => {
    const secret = createPairingSecret();
    expect(verifyAuthProof(secret, 'device-aaa', 'device-bbb', undefined)).toBe(false);
    expect(verifyAuthProof(secret, 'device-aaa', 'device-bbb', 'deadbeef')).toBe(false);
    expect(verifyAuthProof(secret, 'device-aaa', 'device-bbb', 'z'.repeat(64))).toBe(false);
  });
});

describe('配对会话状态', () => {
  it('发起方一开始没有码，收到 challenge 后才有', () => {
    const manager = new PairingManager({ now: () => 1_000 });
    const session = manager.beginAsRequester('device-bbb', 'B 机');
    expect(session.code).toBeNull();
    expect(manager.attachChallenge('device-bbb', '123456', 2_000)?.code).toBe('123456');
  });

  it('出码方一建会话就有码', () => {
    const manager = new PairingManager({ now: () => 1_000, createCode: () => '000042' });
    const session = manager.beginAsIssuer('device-bbb', 'B 机');
    expect(session.code).toBe('000042');
    expect(session.expiresAt).toBe(1_000 + 2 * 60 * 1000);
  });

  it('没有会话时 attachChallenge 返回 null（对方没请求过配对）', () => {
    const manager = new PairingManager();
    expect(manager.attachChallenge('device-bbb', '123456', Date.now() + 60_000)).toBeNull();
  });

  it('码过期之后会话作废', () => {
    let now = 1_000;
    const manager = new PairingManager({ now: () => now });
    manager.beginAsIssuer('device-bbb', 'B 机');
    now += 2 * 60 * 1000 + 1;
    expect(manager.get('device-bbb')).toBeNull();
    expect(manager.list()).toHaveLength(0);
  });

  it('sweep 回报过期的设备 id', () => {
    let now = 1_000;
    const manager = new PairingManager({ now: () => now });
    manager.beginAsIssuer('device-bbb', 'B 机');
    manager.beginAsIssuer('device-ccc', 'C 机');
    now += 3 * 60 * 1000;
    expect(manager.sweep().sort()).toEqual(['device-bbb', 'device-ccc']);
  });

  it('本地与远端确认分开记录', () => {
    const manager = new PairingManager({ now: () => 1_000 });
    manager.beginAsIssuer('device-bbb', 'B 机');
    expect(manager.confirmLocal('device-bbb')?.localConfirmed).toBe(true);
    expect(manager.get('device-bbb')?.remoteConfirmed).toBe(false);
    expect(manager.confirmRemote('device-bbb')?.remoteConfirmed).toBe(true);
  });

  it('重复发起会重置会话（旧码作废）', () => {
    let code = '111111';
    const manager = new PairingManager({ now: () => 1_000, createCode: () => code });
    manager.beginAsIssuer('device-bbb', 'B 机');
    code = '222222';
    const session = manager.beginAsIssuer('device-bbb', 'B 机');
    expect(session.code).toBe('222222');
    expect(manager.list()).toHaveLength(1);
  });
});
