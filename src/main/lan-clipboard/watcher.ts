/**
 * 剪贴板轮询。
 *
 * Electron 没有「剪贴板变了」这种事件，只能轮询。这里有两处刻意的设计：
 *
 * 1. 文本与图片分开降频。文本每 300ms 读一次很便宜；图片要经过 toPNG()，
 *    一张 4K 截图大约几十毫秒，按 300ms 轮就是持续吃 CPU。所以图片单独
 *    降到 1.5 秒一轮，代价是截图同步慢半秒到一秒，体感可以接受。
 * 2. 用「排下一次」而不是 setInterval。读取是同步的，但万一下次实现里
 *    出现异步，setInterval 会让多轮叠在一起，同一张图被 emit 多次。
 */

import {
  LAN_CLIPBOARD_IMAGE_POLL_INTERVAL_MS,
  LAN_CLIPBOARD_POLL_INTERVAL_MS,
  type LanClipboardKind
} from '../../shared/lan-clipboard/protocol';
import { readClipboardSnapshot, type ClipboardAdapter, type ClipboardSnapshot } from './clipboard-bridge';
import { ClipboardLoopGuard } from './loop-guard';
import { isSensitiveClipboardIdentity } from './sensitive-content';

export type ClipboardWatcherEvent =
  | { type: 'change'; snapshot: ClipboardSnapshot }
  | { type: 'too-large'; kind: LanClipboardKind; byteLength: number; limit: number };

export type ClipboardWatcherListener = (event: ClipboardWatcherEvent) => void;

type TimerHandle = ReturnType<typeof setTimeout>;

export interface ClipboardWatcherOptions {
  adapter: ClipboardAdapter;
  pollIntervalMs?: number;
  imageIntervalMs?: number;
  loopGuard?: ClipboardLoopGuard;
  now?: () => number;
  schedule?: (callback: () => void, delayMs: number) => TimerHandle;
  cancel?: (handle: TimerHandle) => void;
  onError?: (error: unknown) => void;
  /**
   * 这条内容是否可以广播。返回 false 表示「本机刚复制了敏感内容」（如密钥库里的密钥），
   * 本轮不推给任何设备。默认走 sensitive-content 的一次性标记。
   */
  isBroadcastable?: (identity: string) => boolean;
}

export class ClipboardWatcher {
  private readonly adapter: ClipboardAdapter;
  private readonly pollIntervalMs: number;
  private readonly imageIntervalMs: number;
  private readonly loopGuard: ClipboardLoopGuard;
  private readonly now: () => number;
  private readonly schedule: (callback: () => void, delayMs: number) => TimerHandle;
  private readonly cancel: (handle: TimerHandle) => void;
  private readonly onError?: (error: unknown) => void;
  private readonly isBroadcastable: (identity: string) => boolean;

  private readonly listeners = new Set<ClipboardWatcherListener>();
  private timer: TimerHandle | null = null;
  private running = false;
  private lastIdentity = '';
  private lastImageReadAt = 0;
  private lastSnapshot: ClipboardSnapshot | null = null;
  private lastTooLargeKey = '';

  constructor(options: ClipboardWatcherOptions) {
    this.adapter = options.adapter;
    this.pollIntervalMs = options.pollIntervalMs ?? LAN_CLIPBOARD_POLL_INTERVAL_MS;
    this.imageIntervalMs = options.imageIntervalMs ?? LAN_CLIPBOARD_IMAGE_POLL_INTERVAL_MS;
    this.loopGuard = options.loopGuard ?? new ClipboardLoopGuard({ now: options.now });
    this.now = options.now ?? (() => Date.now());
    this.schedule = options.schedule ?? ((callback, delayMs) => setTimeout(callback, delayMs));
    this.cancel = options.cancel ?? ((handle) => clearTimeout(handle));
    this.onError = options.onError;
    this.isBroadcastable = options.isBroadcastable
      ?? ((identity: string) => !isSensitiveClipboardIdentity(identity, this.now()));
  }

  get isRunning(): boolean {
    return this.running;
  }

  get current(): ClipboardSnapshot | null {
    return this.lastSnapshot;
  }

  /**
   * 这条身份是否允许广播。手动发送（readOnce 路径）复用它与自动广播共用同一套
   * 敏感判定，避免「自动拦、手动发仍漏」绕过密钥库保护。
   */
  canBroadcast(identity: string): boolean {
    return this.isBroadcastable(identity);
  }

  /**
   * 丢弃当前快照。手动发送命中敏感内容时调用：readOnce 已经把快照写进
   * lastSnapshot，不清掉的话手机网页入口启动会用 current 把密钥补发出去。
   */
  discardCurrent(): void {
    this.lastSnapshot = null;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    // 启动时先记下当前内容，避免一启动就把用户早前复制的旧内容推给所有设备。
    this.primeBaseline();
    this.timer = this.schedule(() => this.tick(), this.pollIntervalMs);
  }

  stop(): void {
    this.running = false;
    if (this.timer !== null) {
      this.cancel(this.timer);
      this.timer = null;
    }
  }

  subscribe(listener: ClipboardWatcherListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * 远端内容已经写进本机剪贴板，登记一下，下一轮读到它时不要当成「用户复制」再推回去。
   *
   * 这里只登记、不改 lastIdentity：写入是滞后的（图片尤其明显，写进去到下一轮
   * 读出来可能隔了一轮），登记的那一刻剪贴板里未必已经是这条内容。
   * 如果在这里就把 lastIdentity 改掉，不仅语义不对，还会让「登记之后本机
   * 又复制了别的东西」这种真实情况漏判。
   */
  noteRemoteWrite(identity: string): void {
    this.loopGuard.markApplied(identity);
  }

  /**
   * 立刻读一次并返回快照（不触发监听器）。
   * 供面板上的「发送当前剪贴板」使用：用户主动点的，不该受回声守卫影响。
   *
   * 读到之后要把 identity 记成「已见过」：否则下一轮轮询会把同一份内容
   * 当成新复制的东西，再自动推一遍，等于发两次。
   */
  readOnce(): ClipboardSnapshot | null {
    const result = readClipboardSnapshot(this.adapter);
    if (result.status !== 'ok') return null;
    this.lastIdentity = result.snapshot.identity;
    this.lastSnapshot = result.snapshot;
    return result.snapshot;
  }

  private primeBaseline(): void {
    try {
      const result = readClipboardSnapshot(this.adapter);
      if (result.status === 'ok') {
        this.lastSnapshot = result.snapshot;
        this.lastIdentity = result.snapshot.identity;
        this.lastImageReadAt = this.now();
      }
    } catch (error) {
      this.reportError(error);
    }
  }

  private tick(): void {
    this.timer = null;
    if (!this.running) return;

    try {
      const now = this.now();
      const allowImage = now - this.lastImageReadAt >= this.imageIntervalMs;
      if (allowImage) {
        // 先记时间再读：读取本身要几十毫秒，用读完之后的时间会把下一轮推迟。
        this.lastImageReadAt = now;
      }
      // 把「上次见过的身份」传进去：内容没变时 bridge 会提前返回 unchanged，
      // 图片就不会被重新编码成 PNG（那一步在主线程上要上百毫秒，会让系统显示忙光标）。
      this.consume(readClipboardSnapshot(this.adapter, {
        allowImage,
        knownIdentity: this.lastIdentity,
        knownKind: this.lastSnapshot?.kind
      }));
    } catch (error) {
      this.reportError(error);
    } finally {
      if (this.running) {
        this.timer = this.schedule(() => this.tick(), this.pollIntervalMs);
      }
    }
  }

  private consume(result: ReturnType<typeof readClipboardSnapshot>): void {
    switch (result.status) {
      case 'empty':
      case 'deferred':
        return;
      case 'unchanged':
        // 已经确认和上次一样，连快照都不用重建
        return;
      case 'too-large': {
        // 同一张超限内容只报一次，不然 300ms 一条会把面板刷满。
        const key = `${result.kind}:${result.byteLength}`;
        if (key === this.lastTooLargeKey) return;
        this.lastTooLargeKey = key;
        this.emit({ type: 'too-large', kind: result.kind, byteLength: result.byteLength, limit: result.limit });
        return;
      }
      case 'ok': {
        this.lastTooLargeKey = '';
        const snapshot = result.snapshot;
        if (snapshot.identity === this.lastIdentity) return;
        // 顺序很重要：先比「上次见过的」，再问守卫。
        // 反过来会把自己写进去的内容反复消费掉，导致守卫提前失效。
        if (this.loopGuard.shouldSuppress(snapshot.identity)) {
          this.lastIdentity = snapshot.identity;
          this.lastSnapshot = snapshot;
          return;
        }
        // 敏感内容（密钥库复制出来的密钥）：记成「已见过」但不广播。
        // 记成已见过是必须的——否则下一轮会重新判定为新内容，等于一直尝试发送。
        // lastSnapshot 故意不保留：手机网页入口启动时会拿 current 填充「来」列表，
        // 留着它等于把密钥补发给手机。
        if (!this.isBroadcastable(snapshot.identity)) {
          this.lastIdentity = snapshot.identity;
          this.lastSnapshot = null;
          return;
        }
        this.lastIdentity = snapshot.identity;
        this.lastSnapshot = snapshot;
        this.emit({ type: 'change', snapshot });
        return;
      }
    }
  }

  private emit(event: ClipboardWatcherEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (error) {
        this.reportError(error);
      }
    }
  }

  private reportError(error: unknown): void {
    this.onError?.(error);
  }
}
