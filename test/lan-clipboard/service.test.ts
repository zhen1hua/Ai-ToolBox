import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  clearSensitiveClipboardMarks,
  markSensitiveClipboardText
} from '@main/lan-clipboard/sensitive-content';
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
  /** service 在 start() 时才创建传输层，所以要按需取。 */
  network: () => ReturnType<ReturnType<typeof createFakeNetworkFactory>['current']>
}

function createService(
  deviceId: string,
  deviceName: string,
  hub: FakeHub,
  options: { pollIntervalMs?: number } = {}
): Harness {
  const clipboard = new FakeClipboard();
  // 默认把轮询间隔拉长到一分钟：多数用例关心的是「收到后怎么处理」，
  // 自动轮询另有 watcher 的测试覆盖，不让它在这里抢时序。
  // 防回声那条用例会把间隔调小，真的让轮询跑起来。
  const pollIntervalMs = options.pollIntervalMs ?? 60_000;
  const watcher = new ClipboardWatcher({
    adapter: clipboard,
    pollIntervalMs,
    imageIntervalMs: pollIntervalMs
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
  return { service, clipboard, store, network: () => network.current() };
}

const A_ID = 'device-aaa-0001';
const B_ID = 'device-bbb-0002';
const services: LanClipboardService[] = [];

beforeEach(() => {
  clearSensitiveClipboardMarks();
});

afterEach(async () => {
  while (services.length > 0) {
    const service = services.pop();
    await service?.stop();
  }
  clearSensitiveClipboardMarks();
});

/** 建两台设备并让 A 主动连上 B（只握手，不配对）。 */
async function setupLinkedPair(): Promise<{ hub: FakeHub; a: Harness; b: Harness }> {
  const hub = new FakeHub();
  const a = createService(A_ID, 'A 机', hub);
  const b = createService(B_ID, 'B 机', hub);
  services.push(a.service, b.service);
  await a.service.start();
  await b.service.start();
  a.service.connectManual(B_ID, 43118);
  await settle();
  return { hub, a, b };
}

/** 完成一次完整的配对（A 发起，B 出码，两边各自确认）。 */
async function pairDevices(a: Harness, b: Harness): Promise<void> {
  a.service.requestPairing(B_ID);
  await settle();
  a.service.confirmPairing(B_ID);
  await settle();
  b.service.confirmPairing(A_ID);
  await settle(6);
}

describe('链路握手', () => {
  it('连上后能看到对方，但默认未配对', async () => {
    const { a, b } = await setupLinkedPair();
    const peerOfA = a.service.getStatus().peers[0];
    expect(a.service.getStatus().peers).toHaveLength(1);
    expect(peerOfA.deviceId).toBe(B_ID);
    expect(peerOfA.deviceName).toBe('B 机');
    expect(peerOfA.connected).toBe(true);
    expect(peerOfA.paired).toBe(false);
    expect(b.service.getStatus().peers[0].deviceId).toBe(A_ID);
  });

  it('未配对时不会把剪贴板推过去', async () => {
    const { a, b } = await setupLinkedPair();
    a.clipboard.copyText('这段内容不该出去');
    const sent = a.service.sendCurrentClipboard();
    await settle();

    expect(sent).toBe(false);
    expect(b.clipboard.text).toBe('');
    expect(a.service.getStatus().history[0].delivered).toBe(0);
  });

  it('连自己会被拒绝', async () => {
    const { a } = await setupLinkedPair();
    a.service.connectManual(A_ID, 43118);
    await settle();
    expect(a.service.getStatus().peers.filter(peer => peer.deviceId === A_ID)).toHaveLength(0);
  });
});

describe('配对', () => {
  it('两边显示同一个 6 位码，各自确认后成为已配对', async () => {
    const { a, b } = await setupLinkedPair();
    a.service.requestPairing(B_ID);
    await settle();

    const pendingA = a.service.getStatus().pendingPairings[0];
    const pendingB = b.service.getStatus().pendingPairings[0];
    expect(pendingA.role).toBe('requester');
    expect(pendingB.role).toBe('issuer');
    expect(pendingB.code).toMatch(/^\d{6}$/);
    expect(pendingA.code).toBe(pendingB.code);

    a.service.confirmPairing(B_ID);
    await settle();
    // 只有一边确认还不够
    expect(a.service.getStatus().peers[0].paired).toBe(false);

    b.service.confirmPairing(A_ID);
    await settle(6);

    expect(a.service.getStatus().peers[0].paired).toBe(true);
    expect(b.service.getStatus().peers[0].paired).toBe(true);
    expect(a.service.getStatus().pendingPairings).toHaveLength(0);
    expect(b.service.getStatus().pendingPairings).toHaveLength(0);
    // 口令落到了两边的配置里，且一致
    expect(a.store.config.peers[0]?.secret).toBe(b.store.config.peers[0]?.secret);
  });

  it('配对后剪贴板双向同步', async () => {
    const { a, b } = await setupLinkedPair();
    await pairDevices(a, b);

    a.clipboard.copyText('从 A 复制');
    a.service.sendCurrentClipboard();
    await settle();
    expect(b.clipboard.text).toBe('从 A 复制');

    b.clipboard.copyText('从 B 复制');
    b.service.sendCurrentClipboard();
    await settle();
    expect(a.clipboard.text).toBe('从 B 复制');

    const receivedByB = b.service.getStatus().history.find(entry => entry.direction === 'received');
    expect(receivedByB?.preview).toBe('从 A 复制');
    expect(receivedByB?.deviceName).toBe('A 机');
  });

  it('重复收到同一条内容时不再写一次剪贴板', async () => {
    const { a, b } = await setupLinkedPair();
    await pairDevices(a, b);

    // B 的剪贴板里本来就是这段文本
    b.clipboard.copyText('两边本来就有的一段话');
    a.clipboard.copyText('两边本来就有的一段话');
    a.service.sendCurrentClipboard();
    await settle();

    // 写剪贴板会向系统所有剪贴板监听者广播，重复写没意义还会让系统闪忙光标
    expect(b.clipboard.writeTextCalls).toBe(0);

    // 换成真正不同的内容就必须写
    a.clipboard.copyText('完全不同的另一段话');
    a.service.sendCurrentClipboard();
    await settle();
    expect(b.clipboard.writeTextCalls).toBe(1);
    expect(b.clipboard.text).toBe('完全不同的另一段话');
  });

  it('手动发送被标记的密钥时不推给任何设备，也不留在 current 里补发', async () => {
    const { a, b } = await setupLinkedPair();
    await pairDevices(a, b);

    const SECRET = 'sk-proj-manual-send-should-be-blocked-0001';
    a.clipboard.copyText(SECRET);
    markSensitiveClipboardText(SECRET);

    expect(a.service.sendCurrentClipboard()).toBe(false);
    await settle();
    // 对端没收到，本机历史里也没有一条成功的发送
    expect(b.clipboard.text).not.toBe(SECRET);
    expect(a.service.getStatus().history.filter(entry => entry.direction === 'sent')).toHaveLength(0);

    // 标记有效期内重复发送仍被拦下（TTL 内持续生效）
    expect(a.service.sendCurrentClipboard()).toBe(false);
  });

  it('手动发送普通文本不受影响', async () => {
    const { a, b } = await setupLinkedPair();
    await pairDevices(a, b);

    a.clipboard.copyText('普通文本照样能发');
    expect(a.service.sendCurrentClipboard()).toBe(true);
    await settle();
    expect(b.clipboard.text).toBe('普通文本照样能发');
  });

  it('解绑后立刻回到未配对，不能再推', async () => {
    const { a, b } = await setupLinkedPair();
    await pairDevices(a, b);

    await a.service.unpair(B_ID);
    expect(a.service.getStatus().peers[0].paired).toBe(false);
    expect(a.store.config.peers).toHaveLength(0);

    a.clipboard.copyText('解绑之后');
    expect(a.service.sendCurrentClipboard()).toBe(false);
    await settle();
    expect(b.clipboard.text).not.toBe('解绑之后');
  });
});

describe('防回声', () => {
  it('对端写进剪贴板的内容不会被本机当成「新复制」再推回去', async () => {
    // 只有 B 的轮询真的跑起来（20ms 一轮）：收到内容后它会立刻在下一轮
    // 读到「剪贴板变了」。如果防回声没生效，B 会把它推回 A，
    // A 再写一次剪贴板，于是 A 的历史里会多出一条 received。
    const hub = new FakeHub();
    const a = createService(A_ID, 'A 机', hub);
    const b = createService(B_ID, 'B 机', hub, { pollIntervalMs: 20 });
    services.push(a.service, b.service);
    await a.service.start();
    await b.service.start();
    a.service.connectManual(B_ID, 43118);
    await settle();
    await pairDevices(a, b);

    a.clipboard.copyText('只该出现一次');
    a.service.sendCurrentClipboard();
    await new Promise(resolve => setTimeout(resolve, 200));

    const sentByA = a.service.getStatus().history.filter(entry => entry.direction === 'sent');
    const receivedByB = b.service.getStatus().history.filter(entry => entry.direction === 'received');
    const receivedByA = a.service.getStatus().history.filter(entry => entry.direction === 'received');

    expect(receivedByB).toHaveLength(1);
    expect(sentByA).toHaveLength(1);
    expect(receivedByA).toHaveLength(0);
    expect(a.clipboard.text).toBe('只该出现一次');
  });

  it('手机页面发来的内容不会回流成「来」列表里的一条', async () => {
    const { service, clipboard } = createService(A_ID, 'A 机', new FakeHub(), { pollIntervalMs: 20 });
    services.push(service);
    const seen: string[] = [];
    service.subscribeActivity(snapshot => seen.push(snapshot.content));
    await service.start();

    clipboard.copyText('基线内容');
    await new Promise(resolve => setTimeout(resolve, 100));
    seen.length = 0;

    service.applyExternalText('手机发来的文字');
    await new Promise(resolve => setTimeout(resolve, 250));

    // 这条是手机自己发的，不该再从电脑的「来」列表里冒出来
    expect(seen).not.toContain('手机发来的文字');
  });
});

describe('链路去重', () => {
  it('两边同时互连只保留一条连接', async () => {
    // 两边同时拨号：物理上会产生两条连接，必须收敛成一条。
    // 这条用例守的是结果（不留双连接、不重复投递、不反复重拨），
    // 而不是某一个具体的裁决算法 —— 只要两端判断一致就能收敛。
    const hub = new FakeHub();
    const a = createService(A_ID, 'A 机', hub);
    const b = createService(B_ID, 'B 机', hub);
    services.push(a.service, b.service);
    await a.service.start();
    await b.service.start();

    b.service.connectManual(A_ID, 43118);
    a.service.connectManual(B_ID, 43118);
    await settle(8);

    // 一条物理连接在假传输里对应两个端点对象，所以是 1 而不是 2
    expect(hub.openConnectionCount()).toBe(1);
    expect(a.service.getStatus().peers[0].connected).toBe(true);
    expect(b.service.getStatus().peers[0].connected).toBe(true);

    // 两端对「保留哪条」的判断必须一致，否则会各关一条把连接关没，
    // 然后陷入反复重连。这里继续观察一段时间，重拨次数不应再增长。
    const dialedBefore = (a.network()?.dialed.length ?? 0) + (b.network()?.dialed.length ?? 0);
    await new Promise(resolve => setTimeout(resolve, 400));
    const dialedAfter = (a.network()?.dialed.length ?? 0) + (b.network()?.dialed.length ?? 0);
    expect(dialedAfter).toBe(dialedBefore);
    expect(hub.openConnectionCount()).toBe(1);

    // 去重之后同步仍然正常，而且只到一次
    await pairDevices(a, b);
    a.clipboard.copyText('只发一次');
    a.service.sendCurrentClipboard();
    await settle();
    const received = b.service.getStatus().history.filter(entry => entry.direction === 'received');
    expect(received).toHaveLength(1);
  });
});

describe('内容与历史', () => {
  it('超大内容不发送，并给出提示', async () => {
    const { a } = await setupLinkedPair();
    const huge = 'a'.repeat(1024 * 1024 + 1);
    a.clipboard.copyText(huge);
    expect(a.service.sendCurrentClipboard()).toBe(false);
    expect(a.service.getStatus().notice?.level).toBe('info');
  });

  it('历史里能再从文本条目写回剪贴板', async () => {
    const { a } = await setupLinkedPair();
    a.clipboard.copyText('要留档的内容');
    a.service.sendCurrentClipboard();
    const entry = a.service.getStatus().history[0];

    a.clipboard.copyText('被别的东西覆盖了');
    expect(a.service.copyHistoryItem(entry.id)).toBe(true);
    expect(a.clipboard.text).toBe('要留档的内容');
  });

  it('清空历史', async () => {
    const { a } = await setupLinkedPair();
    a.clipboard.copyText('x');
    a.service.sendCurrentClipboard();
    expect(a.service.getStatus().history.length).toBeGreaterThan(0);
    a.service.clearHistory();
    expect(a.service.getStatus().history).toHaveLength(0);
  });
});

describe('开关', () => {
  it('关掉同步会断开连接并停止监听', async () => {
    const { a, b, hub } = await setupLinkedPair();
    await pairDevices(a, b);

    await a.service.updateConfig({ enabled: false });
    await settle();
    expect(a.service.isRunning).toBe(false);
    expect(a.service.getStatus().enabled).toBe(false);
    expect(hub.openConnectionCount()).toBe(0);
    expect(b.service.getStatus().peers[0].connected).toBe(false);

    // 重新打开能恢复
    await a.service.updateConfig({ enabled: true });
    await settle();
    expect(a.service.isRunning).toBe(true);
  });
});
