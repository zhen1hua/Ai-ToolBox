/**
 * 帧编码：一条消息一行 JSON（NDJSON），用 `\n` 分隔。
 *
 * 为什么不用 WebSocket：两端都是本项目的 Electron 主进程，没有浏览器客户端，
 * ws 的握手、掩码、控制帧全都用不上；而多装一个依赖就要多担一次
 * 「打包时漏带模块」的风险。TCP + 换行分隔足够，且协议层完全自己可控。
 *
 * 两个必须处理好的点：
 * 1. TCP 是字节流，一次 read 可能只有半个 JSON，也可能一次读到三条。
 *    这里用可增长的缓冲区 + 逐帧扫描，避免每来一个 chunk 就整块 concat
 *    （一张 13MB 的图会被切成一两百个 chunk，整块 concat 是平方级拷贝）。
 * 2. 对端可以不发换行，一直往里塞字节。到上限就直接判错断开，
 *    不能让一条坏连接把主进程内存撑爆。
 */

import { LAN_CLIPBOARD_MAX_FRAME_BYTES } from '../../shared/lan-clipboard/protocol';

const NEWLINE = 0x0a;
const INITIAL_BUFFER_BYTES = 64 * 1024;

export function encodeFrame(payload: unknown): Buffer {
  return Buffer.from(`${JSON.stringify(payload)}\n`, 'utf8');
}

export interface LineFrameDecoderOptions {
  onFrame: (value: unknown) => void
  /** 单帧超限或 JSON 解析失败。调用方通常据此断开连接。 */
  onError?: (error: Error) => void
  maxFrameBytes?: number
}

export class LineFrameDecoder {
  private readonly onFrame: (value: unknown) => void;
  private readonly onError?: (error: Error) => void;
  private readonly maxFrameBytes: number;

  private buffer: Buffer = Buffer.allocUnsafe(INITIAL_BUFFER_BYTES);
  private length = 0;
  private closed = false;

  constructor(options: LineFrameDecoderOptions) {
    this.onFrame = options.onFrame;
    this.onError = options.onError;
    this.maxFrameBytes = options.maxFrameBytes ?? LAN_CLIPBOARD_MAX_FRAME_BYTES;
  }

  /** 已缓冲但还没凑成一帧的字节数，仅用于状态展示与测试。 */
  get pendingBytes(): number {
    return this.length;
  }

  push(chunk: Buffer): void {
    if (this.closed || chunk.length === 0) return;

    this.ensureCapacity(this.length + chunk.length);
    chunk.copy(this.buffer, this.length);
    this.length += chunk.length;

    let start = 0;
    while (true) {
      const newlineIndex = this.buffer.indexOf(NEWLINE, start);
      // indexOf 会扫到 length 之后的未初始化区域，必须自己再判一次边界。
      if (newlineIndex === -1 || newlineIndex >= this.length) break;

      const line = this.buffer.toString('utf8', start, newlineIndex);
      start = newlineIndex + 1;
      if (line.trim().length === 0) continue;
      this.emitLine(line);
      if (this.closed) return;
    }

    if (start > 0) {
      this.buffer.copy(this.buffer, 0, start, this.length);
      this.length -= start;
    }

    if (this.length > this.maxFrameBytes) {
      this.fail(new Error(`单帧超过 ${this.maxFrameBytes} 字节上限，断开连接`));
    }
  }

  /** 连接结束时调用，丢弃残余字节。半条消息没有意义，不尝试解析。 */
  reset(): void {
    this.length = 0;
    this.closed = false;
  }

  private emitLine(line: string): void {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      this.fail(new Error('收到无法解析的 JSON 帧'));
      return;
    }
    try {
      this.onFrame(value);
    } catch (error) {
      // 上层处理消息时的异常不能反过来打断帧解析循环
      this.onError?.(error instanceof Error ? error : new Error(String(error)));
    }
  }

  private fail(error: Error): void {
    this.closed = true;
    this.length = 0;
    this.onError?.(error);
  }

  private ensureCapacity(required: number): void {
    if (required <= this.buffer.length) return;
    let capacity = this.buffer.length * 2;
    while (capacity < required) capacity *= 2;
    const next = Buffer.allocUnsafe(capacity);
    this.buffer.copy(next, 0, 0, this.length);
    this.buffer = next;
  }
}
