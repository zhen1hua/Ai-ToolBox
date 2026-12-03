/**
 * 局域网设置同步的**真机级**端到端验证。
 *
 * 与 `settings-sync.test.ts`（内存假链路）的区别：
 *   - 用真实 TCP（net.createServer / net.createConnection），listen(0) 取随机端口
 *   - 走真实配对流程：challenge → 双方确认 → pair-result 带 secret
 *   - 设置快照经真实帧协议编解码、真实 sha256 校验后投递
 *
 * 只 mock 剪贴板适配器（无头环境没有系统剪贴板）与配置存储（落盘位置无关）。
 */
import { webcrypto } from 'node:crypto';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';

import { LanClipboardService } from '../../src/main/lan-clipboard/service';
import { TcpPeerNetwork } from '../../src/main/lan-clipboard/peer-network';
import type { LanClipboardConfig } from '../../src/main/lan-clipboard/config';
import type { ClipboardAdapter } from '../../src/main/lan-clipboard/clipboard-bridge';
import { SettingsSyncService } from '../../src/renderer/lib/services/settings-sync.service';

function useWebCrypto(): void {
  Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });
}

/** 无头环境的空剪贴板 */
const emptyClipboard: ClipboardAdapter = {
  availableFormats: () => [],
  readText: () => '',
  readImage: () => ({ available: false }) as never,
  writeText: () => {},
  writeImage: () => {}
};

class MemoryConfig {
  constructor(private config: LanClipboardConfig) {}
  async load(): Promise<LanClipboardConfig> {
    return this.config;
  }
  async save(config: LanClipboardConfig): Promise<LanClipboardConfig> {
    this.config = config;
    return config;
  }
}

function makeConfig(deviceId: string, deviceName: string, port: number): LanClipboardConfig {
  return {
    enabled: true,
    deviceId,
    deviceName,
    // 0 = 让系统分配随机端口，避免和真机上运行的实例撞端口
    port,
    discoveryEnabled: false,
    peers: [],
    directory: []
  } as LanClipboardConfig;
}

interface Harness {
  service: LanClipboardService;
  config: MemoryConfig;
}

/** 起一个真实 TCP 的局域网服务 */
async function startService(deviceId: string, deviceName: string): Promise<Harness> {
  const config = new MemoryConfig(makeConfig(deviceId, deviceName, 0));
  const service = new LanClipboardService({
    adapter: emptyClipboard,
    configStore: config,
    // 真实网络：TcpPeerNetwork（net.createServer + listen）
    createNetwork: (device, port, handlers, options) =>
      new TcpPeerNetwork({
        device,
        desiredPort: port,
        discoveryEnabled: false,
        pairingAvailable: options.pairingAvailable,
        handlers
      })
  });
  await service.start();
  return { service, config };
}

/** 等待某个条件成立 */
async function waitFor(predicate: () => boolean, timeoutMs = 8000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error('等待超时');
}

/** 配对两台设备：真实 challenge → 双方 confirmPairing → issuer 下发 secret */
async function pairBothSides(a: Harness, b: Harness): Promise<void> {
  const aId = a.service.getStatus().device.deviceId;
  const bId = b.service.getStatus().device.deviceId;

  // 等链路真正打开（peer 已连接且 link 存活）
  try {
    await waitFor(() => {
      const peer = a.service.getStatus().peers.find(p => p.deviceId === bId);
      return !!peer && peer.connected;
    });
  } catch (error) {
    const sa = a.service.getStatus();
    const sb = b.service.getStatus();
    throw new Error(
      `链路未就绪: A.peers=${JSON.stringify(sa.peers.map(p => ({ d: p.deviceId, c: p.connected, addr: p.address })))} A.notice=${sa.notice?.message ?? '无'} ` +
      `| B.peers=${JSON.stringify(sb.peers.map(p => ({ d: p.deviceId, c: p.connected, addr: p.address })))} B.notice=${sb.notice?.message ?? '无'}`
    );
  }

  // A 主动发起配对请求（真实协议消息）
  const started = a.service.requestPairing(bId);
  if (!started) throw new Error('发起配对请求失败');

  // 等双方都拿到配对会话
  await waitFor(() => {
    const pa = a.service.getStatus().pendingPairings;
    const pb = b.service.getStatus().pendingPairings;
    return pa.length > 0 && pb.length > 0;
  });

  // 双方各自确认配对码（真实交互：用户在两台设备上核对后点确认）
  for (let i = 0; i < 60; i++) {
    a.service.confirmPairing(bId);
    b.service.confirmPairing(aId);
    const pa = a.service.getStatus().peers.find(p => p.deviceId === bId);
    const pb = b.service.getStatus().peers.find(p => p.deviceId === aId);
    if (pa?.paired && pb?.paired) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }

  const sa = a.service.getStatus();
  const sb = b.service.getStatus();
  throw new Error(
    `配对未完成: A.pending=${JSON.stringify(sa.pendingPairings)} A.peers=${JSON.stringify(sa.peers.map(p => ({ d: p.deviceId, paired: p.paired, pairing: p.pairing })))} ` +
    `| B.pending=${JSON.stringify(sb.pendingPairings)} B.peers=${JSON.stringify(sb.peers.map(p => ({ d: p.deviceId, paired: p.paired, pairing: p.pairing })))}`
  );
}


/** 最小内存适配器：只实现设置同步用到的读写 */
function makeMemoryAdapter(store: Map<string, unknown>, deviceId: string) {
  const meta: Record<string, { checksum: string; updatedAt: string }> = {};
  return {
    async read(entry: { id: string }) {
      if (!store.has(entry.id)) return null;
      return { value: store.get(entry.id) };
    },
    async write(entry: { id: string }, value: unknown) {
      store.set(entry.id, value);
    },
    getDeviceId: () => deviceId,
    getPassword: async () => 'e2e-test-passphrase',
    async getChecksumMeta() {
      return { ...meta };
    },
    async setChecksumMeta(next: Record<string, { checksum: string; updatedAt: string }>) {
      for (const k of Object.keys(meta)) delete meta[k];
      Object.assign(meta, next);
    }
  } as never;
}

describe('局域网设置同步真机端到端（真实 TCP）', () => {
  beforeEach(() => {
    useWebCrypto();
  });

  const started: Harness[] = [];

  afterEach(async () => {
    for (const h of started.splice(0)) {
      try {
        await h.service.stop();
      } catch {
        // 停止失败不影响断言结果
      }
    }
  });

  it('真实 TCP 链路：配对后设置快照能广播到对端并通过 hash 校验', async () => {
    const a = await startService('device-A', '设备 A');
    const b = await startService('device-B', '设备 B');
    started.push(a, b);

    // A 主动连 B（真实 TCP 连接，用 B 实际监听的随机端口）
    a.service.connectManual('127.0.0.1', b.service.getStatus().port);

    // 等待双方看到对方
    try {
      await waitFor(() => {
        const peersA = a.service.getStatus().peers.length;
        const peersB = b.service.getStatus().peers.length;
        return peersA > 0 && peersB > 0;
      });
    } catch (error) {
      const sa = a.service.getStatus();
      const sb = b.service.getStatus();
      throw new Error(
        `连接未建立: A.port=${sa.port} A.running=${sa.running} A.notice=${sa.notice?.message ?? '无'} ` +
        `A.peers=${sa.peers.length} | B.port=${sb.port} B.running=${sb.running} B.notice=${sb.notice?.message ?? '无'} B.peers=${sb.peers.length}`
      );
    }

    await pairBothSides(a, b);

    // B 订阅设置快照
    const received: Array<{ content: string; source: string }> = [];
    b.service.subscribeSettingsSync((payload, sourceDeviceId) => {
      received.push({ content: payload.content, source: sourceDeviceId });
    });

    // A 广播一份设置快照（base64 密文字节）
    const secretBytes = new TextEncoder().encode('encrypted-settings-payload');
    const base64 = Buffer.from(secretBytes).toString('base64');
    const result = a.service.sendSettingsSnapshot(base64);
    expect(result.error).toBeUndefined();
    expect(result.delivered).toBe(1);

    await waitFor(() => received.length > 0);
    expect(received[0].content).toBe(base64);
    expect(received[0].source).toBe(a.service.getStatus().device.deviceId);
  }, 30000);

  it('完整闭环：局域网收到密文快照后能解密、裁决并应用', async () => {
    const a = await startService('device-E', '设备 E');
    const b = await startService('device-F', '设备 F');
    started.push(a, b);

    a.service.connectManual('127.0.0.1', b.service.getStatus().port);
    await waitFor(() => {
      const peer = a.service.getStatus().peers.find(p => p.deviceId === b.service.getStatus().device.deviceId);
      return !!peer && peer.connected;
    });
    await pairBothSides(a, b);

    // B 端：收到局域网快照 -> 走真实 SettingsSyncService 的解密与裁决
    const receiverValues = new Map<string, unknown>();
    const receiver = new SettingsSyncService({
      adapter: makeMemoryAdapter(receiverValues, 'device-F'),
      cloud: { read: async () => null, write: async () => ({}) },
      now: () => new Date('2026-12-03T01:00:00.000Z')
    });

    b.service.subscribeSettingsSync(async (payload) => {
      const bytes = Buffer.from(payload.content, 'base64');
      await receiver.applyRemoteBytes(new Uint8Array(bytes));
    });

    // A 端：构造一份真实的加密设置快照并广播
    const sender = new SettingsSyncService({
      adapter: makeMemoryAdapter(new Map([['theme-legacy', 'dark']]), 'device-E'),
      cloud: { read: async () => null, write: async () => ({}) },
      now: () => new Date('2026-12-03T02:00:00.000Z')
    });
    const built = await sender.buildOutgoingBytes();
    expect(built.status).toBe('ok');
    expect(built.bytes).toBeTruthy();

    const base64 = Buffer.from(built.bytes!).toString('base64');
    const sent = a.service.sendSettingsSnapshot(base64);
    expect(sent.delivered).toBe(1);

    // B 端应当把远端设置应用进来
    await waitFor(() => receiverValues.has('theme-legacy'));
    expect(receiverValues.get('theme-legacy')).toBe('dark');
  }, 30000);

  it('未配对的设备发来快照会被拒绝', async () => {
    const a = await startService('device-C', '设备 C');
    const b = await startService('device-D', '设备 D');
    started.push(a, b);

    a.service.connectManual('127.0.0.1', b.service.getStatus().port);
    await waitFor(() => a.service.getStatus().peers.length > 0 && b.service.getStatus().peers.length > 0);

    // 不配对，直接让 A 广播——B 不应收到
    const received: unknown[] = [];
    b.service.subscribeSettingsSync(() => {
      received.push(1);
    });

    const base64 = Buffer.from(new TextEncoder().encode('payload')).toString('base64');
    const result = a.service.sendSettingsSnapshot(base64);
    // A 侧也没配对，不该投递出去
    expect(result.delivered).toBe(0);

    await new Promise(resolve => setTimeout(resolve, 400));
    expect(received).toHaveLength(0);
  }, 30000);
});
