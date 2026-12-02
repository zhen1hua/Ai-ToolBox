/**
 * 真实 socket 的集成测试。
 *
 * 前面的 service 用例用的是内存假链路，验证的是协议逻辑；
 * 这一条换成真的 TCP（localhost 随机端口），验证分帧、握手、
 * 配对、推送在真实字节流上也能跑通 —— 假链路是不会暴露
 * 「一次 read 只收到半个 JSON」这类问题的。
 *
 * 发现（UDP 广播）不在这里测：广播行为依赖网卡与系统策略，
 * 在 CI/沙箱里不稳定，改为人工验证。这里用 connectManual 直连。
 */

import { afterEach, describe, expect, it } from 'vitest';

import type { LanClipboardConfig } from '@main/lan-clipboard/config';
import { TcpPeerNetwork } from '@main/lan-clipboard/peer-network';
import { LanClipboardService, type LanClipboardConfigSource } from '@main/lan-clipboard/service';
import { ClipboardWatcher } from '@main/lan-clipboard/watcher';

import { FakeClipboard } from './fake-clipboard';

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

function createService(deviceId: string, deviceName: string): { service: LanClipboardService; clipboard: FakeClipboard } {
  const clipboard = new FakeClipboard();
  const service = new LanClipboardService({
    adapter: clipboard,
    configStore: new MemoryConfigStore({
      enabled: true,
      deviceId,
      deviceName,
      port: 0,
      discoveryEnabled: false,
      peers: []
    }),
    createNetwork: (device, _port, handlers) => new TcpPeerNetwork({
      device,
      // 0 = 让系统分配，避免和本机已占用的 43118 打架
      desiredPort: 0,
      discoveryEnabled: false,
      handlers
    }),
    watcher: new ClipboardWatcher({ adapter: clipboard, pollIntervalMs: 60_000, imageIntervalMs: 60_000 }),
    logger: () => undefined
  });
  return { service, clipboard };
}

async function waitFor(condition: () => boolean, timeoutMs = 4_000): Promise<void> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (condition()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error('等待超时');
}

const A_ID = 'device-real-aaa1';
const B_ID = 'device-real-bbb2';
const running: LanClipboardService[] = [];

afterEach(async () => {
  while (running.length > 0) {
    await running.pop()?.stop();
  }
});

describe('真实 TCP 链路', () => {
  it('握手、配对、推送都能在真实 socket 上跑通', async () => {
    const a = createService(A_ID, '真机 A');
    const b = createService(B_ID, '真机 B');
    running.push(a.service, b.service);

    await a.service.start();
    await b.service.start();
    const bPort = b.service.getStatus().port;
    expect(bPort).toBeGreaterThan(0);

    a.service.connectManual('127.0.0.1', bPort);
    await waitFor(() => a.service.getStatus().peers[0]?.connected === true);

    const peerOfA = a.service.getStatus().peers[0];
    expect(peerOfA.deviceId).toBe(B_ID);
    expect(peerOfA.deviceName).toBe('真机 B');
    expect(peerOfA.paired).toBe(false);

    // 未配对时推不过去
    a.clipboard.copyText('配对之前');
    a.service.sendCurrentClipboard();
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(b.clipboard.text).toBe('');

    // 完整配对
    a.service.requestPairing(B_ID);
    await waitFor(() => (b.service.getStatus().pendingPairings[0]?.code ?? '') !== '');
    const codeOnA = a.service.getStatus().pendingPairings[0]?.code;
    const codeOnB = b.service.getStatus().pendingPairings[0]?.code;
    expect(codeOnA).toBe(codeOnB);

    a.service.confirmPairing(B_ID);
    b.service.confirmPairing(A_ID);
    await waitFor(() => a.service.getStatus().peers[0]?.paired === true
      && b.service.getStatus().peers[0]?.paired === true);

    // 中文文本走真实字节流
    a.clipboard.copyText('中文也要原样过去：截图内容 🎉');
    expect(a.service.sendCurrentClipboard()).toBe(true);
    await waitFor(() => b.clipboard.text === '中文也要原样过去：截图内容 🎉');

    // 反向再来一次
    b.clipboard.copyText('从 B 回到 A');
    b.service.sendCurrentClipboard();
    await waitFor(() => a.clipboard.text === '从 B 回到 A');
  }, 20_000);
});
