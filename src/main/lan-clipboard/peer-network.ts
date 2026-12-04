/**
 * 传输层：TCP 收发帧 + UDP 广播发现。
 *
 * 这一层只负责「把消息送到对面」和「告诉上层网段里有哪些设备」，
 * 不解析业务语义（谁配对过、剪贴板怎么合并都在 service 里）。
 * 这样 service 可以拿假传输层做完整单测，不必真的开端口。
 *
 * 几个刻意的选择：
 * - TCP 服务端端口被占用时回退到随机端口，而不是直接失败。开发机上同时开着
 *   两个实例（或上一次没退干净）时，回退能让功能照常可用；真实端口靠广播带出去。
 * - UDP 用 reuseAddr 绑定。Windows 上两个进程绑同一个广播端口才能都收到广播，
 *   否则本机双实例自测根本跑不起来。
 * - 广播按网卡逐个发定向广播地址，不只发 255.255.255.255。
 *   装了 VMware / Hyper-V / VPN 的机器有多个网段，limited broadcast 往往只走默认网卡。
 */

import dgram from 'node:dgram';
import net from 'node:net';
import os from 'node:os';

import {
  LAN_CLIPBOARD_ANNOUNCE_INTERVAL_MS,
  LAN_CLIPBOARD_DISCOVERY_PORT,
  buildAnnouncePacket,
  parseAnnouncePacket,
  type LanClipboardDevice,
  type LanClipboardMessage
} from '../../shared/lan-clipboard/protocol';
import { LineFrameDecoder, encodeFrame } from './framing';

const DIAL_TIMEOUT_MS = 5_000;

export interface LanClipboardLink {
  readonly id: number
  readonly remoteAddress: string
  /** true 表示这条连接是我方主动拨出去的，用于消除双向同时连接产生的重复链路。 */
  readonly initiatedByUs: boolean
  send(message: LanClipboardMessage): void
  close(): void
  isOpen(): boolean
}

export interface PeerNetworkHandlers {
  /** 仅对「别人连进来」的连接触发；主动拨号的连接由 dial() 的返回值交付。 */
  onInboundLink: (link: LanClipboardLink) => void
  onFrame: (link: LanClipboardLink, value: unknown) => void
  onLinkClosed: (link: LanClipboardLink, reason: string) => void
  onPeerDiscovered: (device: LanClipboardDevice, address: string) => void
  onError?: (message: string) => void
}

export interface PeerNetworkOptions {
  device: LanClipboardDevice
  desiredPort: number
  discoveryEnabled: boolean
  discoveryPort?: number
  announceIntervalMs?: number
  /** 广播里告诉别人「我还接受新配对」。关掉同步后置 false，对端就不白连。 */
  pairingAvailable?: boolean
  handlers: PeerNetworkHandlers
}

class TcpLink implements LanClipboardLink {
  readonly id: number;
  readonly remoteAddress: string;
  readonly initiatedByUs: boolean;

  private readonly socket: net.Socket;
  private readonly decoder: LineFrameDecoder;
  private closed = false;

  constructor(
    id: number,
    socket: net.Socket,
    initiatedByUs: boolean,
    handlers: {
      onFrame: (link: LanClipboardLink, value: unknown) => void
      onClosed: (link: LanClipboardLink, reason: string) => void
    }
  ) {
    this.id = id;
    this.socket = socket;
    this.initiatedByUs = initiatedByUs;
    this.remoteAddress = `${socket.remoteAddress ?? ''}`.replace(/^::ffff:/u, '');

    this.decoder = new LineFrameDecoder({
      onFrame: value => handlers.onFrame(this, value),
      onError: error => {
        handlers.onClosed(this, error.message);
        this.close();
      }
    });

    socket.setNoDelay(true);
    socket.on('data', chunk => {
      this.decoder.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
    });
    socket.on('error', error => {
      handlers.onClosed(this, error.message);
      this.close();
    });
    socket.on('close', () => {
      this.closed = true;
      handlers.onClosed(this, '连接已关闭');
    });
  }

  isOpen(): boolean {
    return !this.closed && !this.socket.destroyed;
  }

  send(message: LanClipboardMessage): void {
    if (!this.isOpen()) return;
    try {
      this.socket.write(encodeFrame(message));
    } catch {
      this.close();
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.socket.destroy();
  }

  /** 只给网络层内部用：主动断开时不重复上报。 */
  markClosed(): boolean {
    if (this.closed) return false;
    this.closed = true;
    return true;
  }
}

/**
 * 列出本机所有 IPv4 网卡的定向广播地址。
 * 取不到掩码时跳过该网卡，最后统一补一个 255.255.255.255 兜底。
 */
export function listBroadcastAddresses(
  interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces()
): string[] {
  const result = new Set<string>();
  for (const entries of Object.values(interfaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.internal || entry.family !== 'IPv4') continue;
      const address = entry.address;
      const netmask = entry.netmask;
      if (!net.isIPv4(address) || !net.isIPv4(netmask)) continue;
      const addrParts = address.split('.').map(Number);
      const maskParts = netmask.split('.').map(Number);
      if (addrParts.length !== 4 || maskParts.length !== 4) continue;
      const broadcast = addrParts
        .map((part, index) => part | (~maskParts[index] & 0xff))
        .join('.');
      result.add(broadcast);
    }
  }
  // 没有可用网卡（比如只在回环环境里）时也要能跑本机双实例
  result.add('255.255.255.255');
  return [...result];
}

export class TcpPeerNetwork {
  private readonly options: PeerNetworkOptions;
  private readonly links = new Map<number, TcpLink>();
  private readonly broadcastAddresses: string[];

  private server: net.Server | null = null;
  private udp: dgram.Socket | null = null;
  private announceTimer: ReturnType<typeof setInterval> | null = null;
  private nextLinkId = 1;
  private actualPort = 0;
  private started = false;

  constructor(options: PeerNetworkOptions) {
    this.options = options;
    this.broadcastAddresses = listBroadcastAddresses();
  }

  get port(): number {
    return this.actualPort;
  }

  get linksSnapshot(): LanClipboardLink[] {
    return [...this.links.values()];
  }

  async start(): Promise<number> {
    if (this.started) return this.actualPort;
    this.started = true;
    this.actualPort = await this.listenTcp(this.options.desiredPort);
    if (this.options.discoveryEnabled) {
      this.startDiscovery();
    }
    return this.actualPort;
  }

  async stop(): Promise<void> {
    this.started = false;
    if (this.announceTimer) {
      clearInterval(this.announceTimer);
      this.announceTimer = null;
    }
    for (const link of this.links.values()) {
      link.markClosed();
      link.close();
    }
    this.links.clear();

    const server = this.server;
    this.server = null;
    if (server) {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }

    const udp = this.udp;
    this.udp = null;
    if (udp) {
      await new Promise<void>(resolve => {
        try {
          udp.close(() => resolve());
        } catch {
          resolve();
        }
      });
    }
  }

  /** 主动连接某台设备。失败时 reject，由上层决定是否退避重试。 */
  async dial(address: string, port: number): Promise<LanClipboardLink> {
    const socket = await new Promise<net.Socket>((resolve, reject) => {
      const candidate = net.createConnection({ host: address, port });
      const timer = setTimeout(() => {
        candidate.destroy();
        reject(new Error(`连接 ${address}:${port} 超时`));
      }, DIAL_TIMEOUT_MS);
      const cleanup = () => {
        clearTimeout(timer);
        candidate.removeListener('error', onError);
      };
      const onError = (error: Error) => {
        cleanup();
        candidate.destroy();
        reject(error);
      };
      candidate.once('error', onError);
      candidate.once('connect', () => {
        cleanup();
        resolve(candidate);
      });
    });

    return this.attach(socket, true);
  }

  private attach(socket: net.Socket, initiatedByUs: boolean): TcpLink {
    const link = new TcpLink(this.nextLinkId++, socket, initiatedByUs, {
      onFrame: (target, value) => this.options.handlers.onFrame(target, value),
      onClosed: (target, reason) => {
        const internal = target as TcpLink;
        const wasTracked = this.links.delete(target.id);
        if (!wasTracked) return;
        internal.markClosed();
        this.options.handlers.onLinkClosed(target, reason);
      }
    });
    this.links.set(link.id, link);
    return link;
  }

  private listenTcp(desiredPort: number): Promise<number> {
    return new Promise((resolve, reject) => {
      const server = net.createServer(socket => {
        socket.setNoDelay(true);
        const link = this.attach(socket, false);
        this.options.handlers.onInboundLink(link);
      });

      const listen = (port: number) => {
        server.once('error', onError);
        server.listen(port, () => {
          server.removeListener('error', onError);
          const address = server.address();
          resolve(typeof address === 'object' && address ? address.port : port);
        });
      };

      const onError = (error: NodeJS.ErrnoException) => {
        server.removeListener('error', onError);
        if (error.code === 'EADDRINUSE' && desiredPort !== 0) {
          // 端口被占：退回随机端口，广播会把真实端口带出去
          this.options.handlers.onError?.(`端口 ${desiredPort} 被占用，改用随机端口`);
          listen(0);
          return;
        }
        reject(error);
      };

      this.server = server;
      listen(desiredPort);
    });
  }

  private startDiscovery(): void {
    const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    this.udp = socket;

    socket.on('error', error => {
      this.options.handlers.onError?.(`发现通道出错：${error.message}`);
      try {
        socket.close();
      } catch {
        // 已经关掉了
      }
    });

    socket.on('message', (message, info) => {
      const announce = parseAnnouncePacket(message);
      if (!announce) return;
      // 听到自己的广播是正常的，直接忽略
      if (announce.device.deviceId === this.options.device.deviceId) return;
      this.options.handlers.onPeerDiscovered(announce.device, info.address.replace(/^::ffff:/u, ''));
    });

    socket.bind(this.options.discoveryPort ?? LAN_CLIPBOARD_DISCOVERY_PORT, () => {
      try {
        socket.setBroadcast(true);
      } catch (error) {
        this.options.handlers.onError?.(`开启广播失败：${error instanceof Error ? error.message : String(error)}`);
      }
      this.announce();
    });

    const interval = this.options.announceIntervalMs ?? LAN_CLIPBOARD_ANNOUNCE_INTERVAL_MS;
    this.announceTimer = setInterval(() => this.announce(), interval);
    // 广播用的定时器不该拖住进程退出
    this.announceTimer.unref?.();
  }

  private announce(): void {
    const socket = this.udp;
    if (!socket) return;
    const packet = Buffer.from(
      buildAnnouncePacket(this.options.device, this.options.pairingAvailable ?? true),
      'utf8'
    );
    const port = this.options.discoveryPort ?? LAN_CLIPBOARD_DISCOVERY_PORT;
    for (const address of this.broadcastAddresses) {
      try {
        socket.send(packet, port, address);
      } catch {
        // 某个网卡发不出去不影响其它网卡
      }
    }
  }

  /** 广播内容里的「是否还接受配对」随开关变化，下次广播即生效。 */
  setPairingAvailable(value: boolean): void {
    this.options.pairingAvailable = value;
  }
}
