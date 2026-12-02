import { createHash } from 'node:crypto';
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

const A_ID = 'device-aaa-0001';
const B_ID = 'device-bbb-0002';
const services: LanClipboardService[] = [];

afterEach(async () => {
  while (services.length > 0) {
    const service = services.pop();
    await service?.stop();
  }
});

function makeService(deviceId: string, deviceName: string, hub: FakeHub): LanClipboardService {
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
    peers: []
  });
  const service = new LanClipboardService({
    adapter: clipboard,
    configStore: store,
    createNetwork: network.factory,
    watcher,
    logger: () => undefined
  });
  services.push(service);
  return service;
}

async function setupPaired(): Promise<{ a: LanClipboardService; b: LanClipboardService }> {
  const hub = new FakeHub();
  const a = makeService(A_ID, 'A 机', hub);
  const b = makeService(B_ID, 'B 机', hub);
  await a.start();
  await b.start();
  a.connectManual(B_ID, 43118);
  await settle();
  a.requestPairing(B_ID);
  await settle();
  a.confirmPairing(B_ID);
  await settle();
  b.confirmPairing(A_ID);
  await settle(6);
  return { a, b };
}

function snapshot(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64');
}

describe('局域网设置快照收发', () => {
  it('配对后 A 广播的快照能被 B 的订阅者收到', async () => {
    const { a, b } = await setupPaired();
    const received: Array<{ payloadBase64: string; source: string }> = [];
    b.subscribeSettingsSync((payload, sourceDeviceId) => {
      received.push({ payloadBase64: payload.content, source: sourceDeviceId });
    });

    const content = snapshot('encrypted-settings-payload');
    const result = a.sendSettingsSnapshot(content);
    expect(result.error).toBeUndefined();
    expect(result.delivered).toBe(1);
    await settle(4);

    expect(received).toHaveLength(1);
    expect(received[0].payloadBase64).toBe(content);
    expect(received[0].source).toBe(A_ID);
  });

  it('hash 由发送方自算，接收方校验通过才转发', async () => {
    const { a, b } = await setupPaired();
    const received: string[] = [];
    b.subscribeSettingsSync(payload => received.push(payload.content));

    const content = snapshot('payload-with-correct-hash');
    a.sendSettingsSnapshot(content);
    await settle(4);
    expect(received).toEqual([content]);
  });

  it('非法 base64 被发送侧拒绝，不投递', async () => {
    const { a } = await setupPaired();
    const result = a.sendSettingsSnapshot('这不是base64!!!');
    expect(result.delivered).toBe(0);
    expect(result.error).toBeTruthy();
  });

  it('空快照被拒绝', async () => {
    const { a } = await setupPaired();
    expect(a.sendSettingsSnapshot('').error).toBeTruthy();
  });

  it('没有配对设备时 delivered 为 0', async () => {
    const hub = new FakeHub();
    const a = makeService(A_ID, 'A 机', hub);
    await a.start();
    const result = a.sendSettingsSnapshot(snapshot('x'));
    expect(result.delivered).toBe(0);
  });

  it('hash 与内容不符的消息不触发订阅者', async () => {
    const { a, b } = await setupPaired();
    const received: string[] = [];
    b.subscribeSettingsSync(payload => received.push(payload.content));

    // 直接往 B 的链路注入一条 hash 被篡改的消息
    const content = snapshot('original');
    const tampered = {
      type: 'settings-sync',
      payload: {
        format: 'xiaoma-settings-sync',
        content,
        byteLength: Buffer.from(content, 'base64').byteLength,
        hash: createHash('sha256').update('other-bytes').digest('hex')
      },
      sourceDeviceId: A_ID,
      sentAt: 1
    };
    // 在 B 的 peer link 上直接推一条伪造帧
    const peerLink = (b as any).peers.get(A_ID)?.link;
    expect(peerLink).toBeTruthy();
    peerLink.handlers?.onFrame?.(JSON.stringify(tampered));
    await settle(2);
    // 篡改帧要么被协议层拒、要么被 hash 校验拒，总之不进订阅者
    expect(received).toHaveLength(0);
  });
});
