/**
 * 剪贴板快照：把「当前剪贴板里是什么」压成一条可传输、可比较的记录。
 *
 * 这一层不 import electron，clipboard / nativeImage 由调用方以 adapter 形式注入，
 * 好处是整段逻辑能在 vitest 里用假剪贴板跑，不需要真的开一个 Electron 进程。
 *
 * 两个关键取舍：
 * 1. 文本用内容 hash 判重，图片用「像素指纹」判重。
 *    同一张截图被系统重新编码成 PNG 后字节会变，但像素没变；只比 PNG 字节
 *    会把「没变」误判成「变了」，于是每 1.5 秒给对端推一次同样的图。
 * 2. 超限内容返回 too-large 而不是静默丢弃。
 *    静默丢弃的用户体验是「复制了但对面没反应」，查不出原因；
 *    显式返回才能让面板上说清「这张图超过 10MB，没有发送」。
 */

import { createHash } from 'node:crypto';

import {
  LAN_CLIPBOARD_MAX_IMAGE_BYTES,
  LAN_CLIPBOARD_MAX_TEXT_BYTES,
  utf8ByteLength,
  type LanClipboardContentType,
  type LanClipboardKind
} from '../../shared/lan-clipboard/protocol';

/** Electron nativeImage 里这一层真正用到的部分。 */
export interface ClipboardImageHandle {
  isEmpty(): boolean;
  getSize(): { width: number; height: number };
  toBitmap(options?: { scaleFactor?: number }): Buffer;
  toPNG(): Buffer;
}

/** Electron clipboard 里这一层真正用到的部分。 */
export interface ClipboardAdapter {
  availableFormats(): string[];
  readText(): string;
  readImage(): ClipboardImageHandle;
  writeText(text: string): void;
  writeImage(png: Uint8Array): void;
  /**
   * 可选：把任意图片字节（JPEG / WebP / 手机截图等）转成 PNG。
   * 手机浏览器上传的图不一定是 PNG，而剪贴板写入和后面的像素指纹都按 PNG 走。
   * 实现不了就返回 null，调用方会按「转换失败」处理，不会写坏剪贴板。
   */
  normalizeImage?(bytes: Uint8Array): Uint8Array | null;
}

export interface ClipboardSnapshot {
  kind: LanClipboardKind;
  contentType: LanClipboardContentType;
  /** 文本是原文，图片是 PNG 的 base64。 */
  content: string;
  byteLength: number;
  hash: string;
  /** 仅图片有：像素级指纹，用于判重。 */
  pixelHash?: string;
  /** 判重用的标识：图片取 pixelHash，文本取 hash。 */
  identity: string;
}

export type ClipboardReadResult =
  | { status: 'empty' }
  /** 本轮不允许读图，而剪贴板里确实是一张图 —— 交给下一轮，不要误判成「空了」或「是文本」。 */
  | { status: 'deferred' }
  /**
   * 和调用方已知的那条内容一模一样，且已经用便宜的办法（文本 hash / 图片像素指纹）确认过。
   * 有了它，图片就能在「编码 PNG」之前被挡掉，见 readImageSnapshot 里的说明。
   */
  | { status: 'unchanged'; kind: LanClipboardKind; identity: string }
  | { status: 'too-large'; kind: LanClipboardKind; byteLength: number; limit: number }
  | { status: 'ok'; snapshot: ClipboardSnapshot };

/**
 * 这些格式说明剪贴板里可能有图。
 * 覆盖 Windows(DIB/PNG/JPEG)、macOS(NSPasteboardTypePNG/TIFF) 的常见命名。
 */
const IMAGE_FORMAT_PATTERNS = [
  /^image\//i,
  /png/i,
  /jpe?g/i,
  /tiff?/i,
  /bitmap/i,
  /dib/i,
  /public\.(png|jpeg|tiff?)/i,
  /NSPasteboardType(TIFF|PNG)/i
];

/** 出现这些格式且没有图片格式时，可以安全地跳过读图（省一次位图拷贝）。 */
const TEXT_ONLY_FORMAT_PATTERNS = [
  /^text\/plain$/i,
  /^text\/html$/i,
  /^text\/rtf$/i,
  /public\.(utf8-plain-text|utf16-plain-text|plain-text|html|rtf)$/i,
  /^NSStringPboardType$/i,
  /^NSPasteboardTypeString$/i
];

function sha256Hex(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

export function createTextSnapshot(text: string): ClipboardSnapshot {
  const buffer = Buffer.from(text, 'utf8');
  const hash = sha256Hex(buffer);
  return {
    kind: 'text',
    contentType: 'text/plain',
    content: text,
    byteLength: buffer.byteLength,
    hash,
    identity: hash
  };
}

export function createImageSnapshot(png: Buffer, pixelHash?: string): ClipboardSnapshot {
  const hash = sha256Hex(png);
  return {
    kind: 'image',
    contentType: 'image/png',
    content: png.toString('base64'),
    byteLength: png.byteLength,
    hash,
    pixelHash,
    identity: pixelHash || hash
  };
}

/**
 * 按协议里的编码规则重算内容哈希（文本按 UTF-8，图片按 base64 解码后的字节）。
 *
 * 接收方必须自己算一遍：不能让发送方说「hash 是 X」就直接信，
 * 否则内容被中间改过、hash 没改，接收端会因为「和上次一样」而跳过写入。
 */
export function hashClipboardContent(kind: LanClipboardKind, content: string): string {
  const buffer = kind === 'text' ? Buffer.from(content, 'utf8') : Buffer.from(content, 'base64');
  return sha256Hex(buffer);
}

/**
 * 像素指纹：宽高 + 位图原始字节。
 * 只要画面一样，PNG 重新编码、颜色通道重排都不影响这个值。
 */
export function imagePixelHash(image: ClipboardImageHandle): string | undefined {
  try {
    const { width, height } = image.getSize();
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      return undefined;
    }
    const bitmap = image.toBitmap({ scaleFactor: 1 });
    return createHash('sha256').update(`${width}x${height}:`).update(bitmap).digest('hex');
  } catch {
    // 某些平台/格式下 toBitmap 会抛错，此时退回用 PNG 字节判重，不影响功能。
    return undefined;
  }
}

function safeFormats(adapter: ClipboardAdapter): string[] {
  try {
    return adapter.availableFormats() || [];
  } catch {
    return [];
  }
}

function formatsContainImage(formats: string[]): boolean {
  return formats.some((format) => IMAGE_FORMAT_PATTERNS.some((pattern) => pattern.test(format)));
}

function formatsAreOnlyText(formats: string[]): boolean {
  return formats.length > 0 && formats.every((format) => TEXT_ONLY_FORMAT_PATTERNS.some((pattern) => pattern.test(format)));
}

function readTextSnapshot(adapter: ClipboardAdapter, knownIdentity: string | undefined): ClipboardReadResult {
  const text = adapter.readText();
  if (text.length === 0) return { status: 'empty' };
  const byteLength = utf8ByteLength(text);
  if (byteLength > LAN_CLIPBOARD_MAX_TEXT_BYTES) {
    return { status: 'too-large', kind: 'text', byteLength, limit: LAN_CLIPBOARD_MAX_TEXT_BYTES };
  }
  const snapshot = createTextSnapshot(text);
  if (knownIdentity && snapshot.identity === knownIdentity) {
    return { status: 'unchanged', kind: 'text', identity: snapshot.identity };
  }
  return { status: 'ok', snapshot };
}

function readImageSnapshot(
  adapter: ClipboardAdapter,
  knownIdentity: string | undefined
): ClipboardReadResult | null {
  const image = adapter.readImage();
  if (!image || image.isEmpty()) return null;

  // 顺序很关键：先算像素指纹（一次位图拷贝，十几毫秒），确认真的变了才 toPNG。
  // 反过来的话，只要剪贴板里放着一张还没被换掉的截图，每一轮轮询都会在主线程上
  // 重新编码一次整张 PNG（4K 图上百毫秒），表现为鼠标反复出现漏斗状忙光标，
  // 而内容其实一个字都没变。
  const pixelHash = imagePixelHash(image);
  if (pixelHash && knownIdentity && pixelHash === knownIdentity) {
    return { status: 'unchanged', kind: 'image', identity: pixelHash };
  }

  const png = image.toPNG();
  if (png.byteLength === 0) return null;
  if (png.byteLength > LAN_CLIPBOARD_MAX_IMAGE_BYTES) {
    return { status: 'too-large', kind: 'image', byteLength: png.byteLength, limit: LAN_CLIPBOARD_MAX_IMAGE_BYTES };
  }
  return { status: 'ok', snapshot: createImageSnapshot(png, pixelHash) };
}

/**
 * 读一次剪贴板。
 *
 * 顺序上先判断「有没有可能含图」：复制纯文本时直接读文本，省掉一次整张位图的拷贝；
 * 只有格式里出现图片、或格式集合为空（拿不到格式信息）时才去读图。
 * 图片为空则退回文本 —— 截图工具之外的复制操作都是这个路径。
 *
 * allowImage=false 时跳过读图，只读文本。轮询里图片是降频读的，
 * 降频期间不能因此把「这是一张图」误判成「剪贴板空了」。
 *
 * knownIdentity 传「调用方上次见过的身份」时，内容没变会提前返回 unchanged，
 * 从而跳过 PNG 编码这一步 —— 这是剪贴板放着截图时不再出现忙光标的关键。
 */
export function readClipboardSnapshot(
  adapter: ClipboardAdapter,
  options: { allowImage?: boolean; knownIdentity?: string; knownKind?: LanClipboardKind } = {}
): ClipboardReadResult {
  const allowImage = options.allowImage !== false;
  const knownIdentity = options.knownIdentity;

  if (!allowImage) {
    // 不读图的这几轮（每 5 轮里有 4 轮）：只要上一轮确认是文本，就直接读文本，
    // 完全不去枚举剪贴板格式。枚举格式要打开剪贴板，一秒五次会和别的程序抢，
    // 抢输的那一方会被系统卡住一下 —— 这就是「另一台电脑鼠标变漏斗」的来源之一。
    if (options.knownKind === 'image') return { status: 'deferred' };
    if (options.knownKind === 'text') return readTextSnapshot(adapter, knownIdentity);

    // 还不知道上一轮是什么（首次、或基线读取失败）：保守地探测一下格式，
    // 否则会把图片附带的说明文字当成正文发出去。
    const formats = safeFormats(adapter);
    const mightBeImage = formats.length === 0
      || formatsContainImage(formats)
      || !formatsAreOnlyText(formats);
    return mightBeImage ? { status: 'deferred' } : readTextSnapshot(adapter, knownIdentity);
  }

  // 允许读图的那一轮：完整探测格式，图片优先于它的说明文字
  const formats = safeFormats(adapter);
  const mightBeImage = formats.length === 0
    || formatsContainImage(formats)
    || !formatsAreOnlyText(formats);

  if (mightBeImage) {
    const imageResult = readImageSnapshot(adapter, knownIdentity);
    if (imageResult) return imageResult;
  }

  return readTextSnapshot(adapter, knownIdentity);
}

/**
 * 只取「判重标识」，不做完整快照。
 *
 * 专给「刚把内容写进剪贴板，要登记防回声」这一步用：那时系统正在向所有剪贴板
 * 监听者广播，此刻再整份读一遍并做 PNG 编码，等于把卡顿叠在卡顿上。
 * 这里文本只算 hash、图片只算像素指纹，都不碰编码。
 */
export function readClipboardIdentity(adapter: ClipboardAdapter, kind: LanClipboardKind): string | null {
  try {
    if (kind === 'text') {
      const text = adapter.readText();
      return text.length === 0 ? null : createTextSnapshot(text).identity;
    }
    const image = adapter.readImage();
    if (!image || image.isEmpty()) return null;
    return imagePixelHash(image) ?? null;
  } catch {
    return null;
  }
}

/** 把快照写进剪贴板。写入后调用方要拿 snapshot.identity 登记到 loop guard。 */
export function writeSnapshot(adapter: ClipboardAdapter, snapshot: ClipboardSnapshot): void {
  if (snapshot.kind === 'text') {
    adapter.writeText(snapshot.content);
    return;
  }
  adapter.writeImage(Buffer.from(snapshot.content, 'base64'));
}
