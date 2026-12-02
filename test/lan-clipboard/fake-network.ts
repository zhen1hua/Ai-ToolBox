/**
 * 内存版传输层：让两台 LanClipboardService 在同一个进程里真实地「连起来」，
 * 走完整的握手、配对、收发流程，但不碰任何端口。
 *
 * 消息用 setTimeout(0) 投递，刻意做成异步：真实网络不会同步回调，
 * 如果这里同步投递，很多「A 收到后立刻回 B」的递归在测试里会变成深递归，
 * 反而掩盖了真实时序问题。
 */

import type { PeerNetworkHandlers, LanClipboardLink } from '@main/lan-clipboard/peer-network';
import type { LanClipboardNetwork, LanClipboardNetworkFactory } from '@main/lan-clipboard/service';
import type {
  LanClipboardDevice,
  LanClipboardMessage
} from '@shared/lan-clipboard/protocol';

let nextLinkId = 1;

export class FakeLink implements LanClipboardLink {
  readonly id = nextLinkId++;
  readonly initiatedByUs: boolean;
  readonly remoteAddress: string;
  /** 持有这条链路一端的设备地址（= deviceId），供测试按设备找链路。 */
  ownerAddress = '';

  closed = false;
  peer: FakeLink | null = null;
  deliver: ((value: unknown) => void) | null = null;
  notifyClosed: (() => void) | null = null;

  constructor(initiatedByUs: boolean, remoteAddress: string) {
    this.initiatedByUs = initiatedByUs;
    this.remoteAddress = remoteAddress;
  }

  isOpen(): boolean {
    return !this.closed;
  }

  send(message: LanClipboardMessage): void {
    if (this.closed) return;
    const payload = JSON.parse(JSON.stringify(message)) as unknown;
    const target = this.peer;
    setTimeout(() => {
      if (!target || target.closed) return;
      target.deliver?.(payload);
    }, 0);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.notifyClosed?.();
    const target = this.peer;
    if (target && !target.closed) {
      target.closed = true;
      target.notifyClosed?.();
    }
  }
}

export class FakeHub {
  private readonly endpoints = new Map<string, FakeNetwork>();
  private readonly connections: FakeLink[][] = [];
  private nextPort = 43001;

  register(network: FakeNetwork): void {
    this.endpoints.set(network.address, network);
  }

  allocatePort(): number {
    return this.nextPort++;
  }

  /** 已建立且两端都还开着的连接数。用来验证「双向同时拨号只保留一条」。 */
  openConnectionCount(): number {
    return this.connections.filter(pair => pair.some(link => link.isOpen())).length;
  }

  /** 测试注入用：找到 from→to 方向上的链路（from 侧），可以往里塞构造好的消息。 */
  linkBetween(fromDeviceId: string, toDeviceId: string): FakeLink | undefined {
    return this.connections
      .flat()
      .find(link =>
        link.isOpen()
        && link.ownerAddress === fromDeviceId
        && link.peer?.ownerAddress === toDeviceId
      );
  }

  connect(from: FakeNetwork, address: string): Promise<FakeLink> {
    const to = this.endpoints.get(address);
    if (!to || !to.started) {
      return Promise.reject(new Error(`无法连接 ${address}`));
    }
    const outbound = new FakeLink(true, address);
    const inbound = new FakeLink(false, from.address);
    outbound.ownerAddress = from.address;
    inbound.ownerAddress = to.address;
    outbound.peer = inbound;
    inbound.peer = outbound;
    outbound.deliver = value => from.handlers.onFrame(outbound, value);
    inbound.deliver = value => to.handlers.onFrame(inbound, value);
    outbound.notifyClosed = () => from.handlers.onLinkClosed(outbound, 'fake-close');
    inbound.notifyClosed = () => to.handlers.onLinkClosed(inbound, 'fake-close');
    this.connections.push([outbound, inbound]);
    to.handlers.onInboundLink(inbound);
    return Promise.resolve(outbound);
  }
}

export class FakeNetwork implements LanClipboardNetwork {
  port = 0;
  started = false;
  dialed: { address: string; port: number }[] = [];
  pairingAvailable = true;

  constructor(
    readonly address: string,
    private readonly hub: FakeHub,
    readonly handlers: PeerNetworkHandlers
  ) {}

  start(): Promise<number> {
    this.started = true;
    this.port = this.hub.allocatePort();
    return Promise.resolve(this.port);
  }

  stop(): Promise<void> {
    this.started = false;
    return Promise.resolve();
  }

  dial(address: string, port: number): Promise<LanClipboardLink> {
    this.dialed.push({ address, port });
    return this.hub.connect(this, address);
  }

  setPairingAvailable(value: boolean): void {
    this.pairingAvailable = value;
  }
}

export interface FakeNetworkHandle {
  factory: LanClipboardNetworkFactory
  /** 最后创建的那个网络实例（service 在 start 时才创建）。 */
  current: () => FakeNetwork | undefined
}

export function createFakeNetworkFactory(hub: FakeHub): FakeNetworkHandle {
  let created: FakeNetwork | undefined;
  return {
    factory: (device: LanClipboardDevice, _port, handlers) => {
      // 用 deviceId 当「地址」，测试里就能直接 connectManual(对方 deviceId)
      created = new FakeNetwork(device.deviceId, hub, handlers);
      hub.register(created);
      return created;
    },
    current: () => created
  };
}

/** 等几轮事件循环，让 setTimeout(0) 投递的消息落地。 */
export async function settle(rounds = 4): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}
