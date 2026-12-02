/**
 * 测试用的假剪贴板。
 * 只实现 ClipboardAdapter / ClipboardImageHandle 里真正被用到的几个方法，
 * 让 bridge 与 watcher 的测试跑在纯 Node 里，不需要 Electron。
 */

import type { ClipboardAdapter, ClipboardImageHandle } from '@main/lan-clipboard/clipboard-bridge';

export const BITMAP = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]);
export const PNG_A = Buffer.from('png-a-bytes');
export const PNG_B = Buffer.from('png-b-bytes-different-length');

/**
 * PNG 编码次数。真实环境里 toPNG() 是在主线程上压缩整张图，
 * 4K 截图要上百毫秒，期间系统会显示忙光标 —— 这个计数器就是用来守住
 * 「内容没变就不要编码」这条不变量。
 */
export const pngStats = { calls: 0 };

export function resetPngStats(): void {
  pngStats.calls = 0;
}

export class FakeImage implements ClipboardImageHandle {
  constructor(
    private readonly width: number,
    private readonly height: number,
    private readonly bitmap: Buffer,
    private readonly png: Buffer
  ) {}

  isEmpty(): boolean {
    return false;
  }

  getSize(): { width: number; height: number } {
    return { width: this.width, height: this.height };
  }

  toBitmap(): Buffer {
    return this.bitmap;
  }

  toPNG(): Buffer {
    pngStats.calls += 1;
    return this.png;
  }
}

export class EmptyImage implements ClipboardImageHandle {
  isEmpty(): boolean {
    return true;
  }

  getSize(): { width: number; height: number } {
    return { width: 0, height: 0 };
  }

  toBitmap(): Buffer {
    return Buffer.alloc(0);
  }

  toPNG(): Buffer {
    return Buffer.alloc(0);
  }
}

export class FakeClipboard implements ClipboardAdapter {
  formats: string[] = [];
  text = '';
  image: ClipboardImageHandle = new EmptyImage();
  readImageCalls = 0;
  formatsCalls = 0;
  writeTextCalls = 0;
  writtenText: string | null = null;
  writtenImages: Buffer[] = [];

  availableFormats(): string[] {
    this.formatsCalls += 1;
    return this.formats;
  }

  readText(): string {
    return this.text;
  }

  readImage(): ClipboardImageHandle {
    this.readImageCalls += 1;
    return this.image;
  }

  writeText(text: string): void {
    this.writeTextCalls += 1;
    this.writtenText = text;
    this.text = text;
    this.formats = ['text/plain'];
    this.image = new EmptyImage();
  }

  writeImage(png: Uint8Array): void {
    this.writtenImages.push(Buffer.from(png));
  }

  /** 模拟用户复制文本。 */
  copyText(text: string): void {
    this.formats = ['text/plain'];
    this.text = text;
    this.image = new EmptyImage();
  }

  /** 模拟用户截图或复制图片。 */
  copyImage(png: Buffer = PNG_A): void {
    this.formats = ['image/png', 'text/plain'];
    this.text = '';
    this.image = new FakeImage(2, 2, BITMAP, png);
  }
}
