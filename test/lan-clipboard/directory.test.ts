import { afterEach, describe, expect, it } from 'vitest';

import type { LanClipboardConfig } from '@main/lan-clipboard/config';
import {
  LanClipboardService,
  type LanClipboardConfigSource
} from '@main/lan-clipboard/service';
import { ClipboardWatcher } from '@main/lan-clipboard/watcher';

import { FakeClipboard } from './fake-clipboard';
import { FakeHub, createFakeNetworkFactory, settle } from './fake-network';

class MemoryConfigStore implements LanClipboardConfigSource {
  constructor(public config: LanClipboardConfig) {}

  async load(): Promise<LanClipboardConfig> {
    return { ...this.config, peers: this.config.peers.map(peer => ({ ...peer })) };
  }

  async save(next: LanClipboardConfig): Promise<LanClipboardConfig> {
    this.config = { ...next, peers: next.peers.map(peer => ({ ...peer })) };
    return this.load();
  }
}

interface Harness {
  service: LanClipboardService
  clipboard: FakeClipboard
  store: MemoryConfigStore
}

function createService(
  deviceId: string,
  deviceName: string,
  hub: FakeHub
): Harness {
  const clipboard = new FakeClipboard();
  const watcher = new ClipboardWatcher({
    adapter: clipboard,
    pollIntervalMs: 60_000,
    imageIntervalMs: 60_000
  });
  const network = createFakeNetworkFactory(hub);
  const store = new MemoryConfigStore({
    enabled: true,
    deviceId,
    deviceName,
    port: 43118,
    discoveryEnabled: true,
    peers: [],
    directory: []
  });
  const service = new LanClipboardService({
    adapter: clipboard,
    configStore: store,
    createNetwork: network.factory,
    watcher,
    logger: () => undefined
  });
  return { service, clipboard, store };
}

const A_ID = 'device-aaa-0001';
const B_ID = 'device-bbb-0002';
const C_ID = 'device-ccc-0003';
const services: LanClipboardService[] = [];

afterEach(async () => {
  while (services.length > 0) {
    const service = services.pop();
    await service?.stop();
  }
});

interface Mesh {
  hub: FakeHub
  a: Harness
  b: Harness
  c: Harness
}

/**
 * 三台设备的标准场景：
 * A↔B 是老搭档（正常配对），C 是新电脑，先和 B 配对一次。
 * 按「绑定一台，其余设备只需确认」的预期，B 应该把 A 介绍给 C。
 */
async function setupMesh(): Promise<Mesh> {
  const hub = new FakeHub();
  const a = createService(A_ID, 'A 机', hub);
  const b = createService(B_ID, 'B 机', hub);
  const c = createService(C_ID, 'C 机', hub);
  services.push(a.service, b.service, c.service);
  await a.service.start();
  await b.service.start();
  await c.service.start();

  // C 先连上 B，正常配对一次（6 位码流程）
  c.service.connectManual(B_ID, 43118);
  await settle();
  c.service.requestPairing(B_ID);
  await settle();
  c.service.confirmPairing(B_ID);
  await settle();
  b.service.confirmPairing(C_ID);
  await settle(6);

  // 再让 A 也连上 B（A↔B 配对）—— 这时 B 的名录该同步给 C
  a.service.connectManual(B_ID, 43118);
  await settle();
  a.service.requestPairing(B_ID);
  await settle();
  a.service.confirmPairing(B_ID);
  await settle();
  b.service.confirmPairing(A_ID);
  await settle(6);

  // A 直连 C（只握手不配对）—— 这样 C 才有通往目标设备的链路
  a.service.connectManual(C_ID, 43118);
  await settle();

  return { hub, a, b, c };
}

describe('设备名录同步', () => {
  it('C 与 B 配对后，名录里出现 A，来源标为 B', async () => {
    const { c } = await setupMesh();
    const directory = c.service.getStatus().directory;
    expect(directory).toHaveLength(1);
    expect(directory[0].deviceId).toBe(A_ID);
    expect(directory[0].deviceName).toBe('A 机');
    expect(directory[0].via).toBe(B_ID);
    expect(directory[0].paired).toBe(false);
    expect(directory[0].online).toBe(true);
  });

  it('已经配对过的设备不会重复进名录', async () => {
    const { b, c } = await setupMesh();
    const directory = b.service.getStatus().directory;
    // B 认识 A 和 C，都是正式配对，不该再出现在名录里
    expect(directory).toHaveLength(0);
    expect(c.service.getStatus().directory.every(entry => entry.deviceId !== B_ID)).toBe(true);
  });

  it('名录条目里没有密钥', async () => {
    const { c } = await setupMesh();
    for (const entry of c.store.config.directory) {
      // 名录只该有这四个字段，混进任何长十六进制串（口令/签名样式）都不行
      expect(Object.keys(entry).sort()).toEqual(['deviceId', 'deviceName', 'updatedAt', 'via']);
      expect(Object.values(entry).some(
        value => typeof value === 'string' && /^[0-9a-f]{32,}$/.test(value)
      )).toBe(false);
    }
  });
});

describe('一键绑定（担保票据）', () => {
  it('C 确认后直接和 A 建立配对，不需要 6 位码', async () => {
    const { a, c } = await setupMesh();

    expect(c.service.requestDirectoryBinding(A_ID)).toBe(true);
    await settle(10);

    const peersOfC = c.service.getStatus().peers;
    const peerA = peersOfC.find(peer => peer.deviceId === A_ID);
    expect(peerA?.paired).toBe(true);

    const peersOfA = a.service.getStatus().peers;
    const peerC = peersOfA.find(peer => peer.deviceId === C_ID);
    expect(peerC?.paired).toBe(true);

    // 绑定成功后名录条目消失
    expect(c.service.getStatus().directory).toHaveLength(0);
  });

  it('绑定后三台设备能互通剪贴板', async () => {
    const { a, c } = await setupMesh();
    c.service.requestDirectoryBinding(A_ID);
    await settle(10);

    c.clipboard.copyText('来自 C 的内容');
    expect(c.service.sendCurrentClipboard()).toBe(true);
    await settle();
    expect(a.clipboard.text).toBe('来自 C 的内容');
  });

  it('推荐设备离线时拒绝发起', async () => {
    const { b, c } = await setupMesh();
    // B 掉线
    const bPeerOnC = c.service.getStatus().peers.find(peer => peer.deviceId === B_ID);
    expect(bPeerOnC).toBeDefined();
    b.service.stop();
    await settle();

    // A 还在名录里（via=B），但担保人不在了
    expect(c.service.requestDirectoryBinding(A_ID)).toBe(false);
  });

  it('目标设备离线时拒绝发起', async () => {
    const { a, c } = await setupMesh();
    a.service.stop();
    await settle();
    expect(c.service.requestDirectoryBinding(A_ID)).toBe(false);
  });

  it('名录里没有的设备不能发起', async () => {
    const { c } = await setupMesh();
    expect(c.service.requestDirectoryBinding('device-zzz-9999')).toBe(false);
  });
});

describe('担保票据校验', () => {
  it('伪造的票据会被退回 6 位码流程，不能直接绑定', async () => {
    const { hub, a, c } = await setupMesh();
    // 恶意设备 C 自己编一张「B 担保我」的票据发给 A：它没有 B↔A 的口令，签名必错
    const link = hub.linkBetween(C_ID, A_ID);
    expect(link).toBeDefined();
    link!.send({
      type: 'pair-request',
      device: { deviceId: C_ID, deviceName: 'C 机', port: 43118 },
      attestation: {
        issuerDeviceId: B_ID,
        expiresAt: Date.now() + 60_000,
        mac: 'f'.repeat(64)
      }
    });
    await settle(6);

    // A 侧不直接放行，走正常配对码流程
    expect(a.service.getStatus().pendingPairings.some(session => session.deviceId === C_ID)).toBe(true);
    expect(a.service.getStatus().peers.find(peer => peer.deviceId === C_ID)?.paired).toBe(false);
  });

  it('过期票据同样退回 6 位码流程', async () => {
    const { hub, a, c } = await setupMesh();
    const link = hub.linkBetween(C_ID, A_ID);
    // 用真口令算签名但时间已过 —— A 的 secret 是配对时生成的，测试拿不到，
    // 所以直接构造一条 mac 为全 0 的过期票据：过期校验在签名校验之前就该拦下
    link!.send({
      type: 'pair-request',
      device: { deviceId: C_ID, deviceName: 'C 机', port: 43118 },
      attestation: {
        issuerDeviceId: B_ID,
        expiresAt: Date.now() - 1000,
        mac: '0'.repeat(64)
      }
    });
    await settle(6);
    expect(a.service.getStatus().pendingPairings.some(session => session.deviceId === C_ID)).toBe(true);
    expect(a.service.getStatus().peers.find(peer => peer.deviceId === C_ID)?.paired).toBe(false);
    void c;
  });

  it('伪造的票据不会绕过配对码（正常绑定仍可用）', async () => {
    const { a, c } = await setupMesh();
    // 恶意构造无效，但 C 走正常一键绑定（票据由 B 真实签发）仍能绑定
    expect(c.service.requestDirectoryBinding(A_ID)).toBe(true);
    await settle(10);
    expect(a.service.getStatus().peers.find(peer => peer.deviceId === C_ID)?.paired).toBe(true);
  });

  it('解除担保人的配对后，靠它背书的名录条目被清掉', async () => {
    const { b, c } = await setupMesh();
    // C 解除和 B 的配对 → C 名录里 via=B 的条目失效
    await c.service.unpair(B_ID);
    await settle();

    expect(c.service.getStatus().directory).toHaveLength(0);
    // B 那边同理：解除与 C 的配对不该影响 B 认识 A
    expect(b.service.getStatus().peers.find(peer => peer.deviceId === A_ID)?.paired).toBe(true);
  });
});
