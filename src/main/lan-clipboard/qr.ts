/**
 * 把一条 URL 画成二维码（SVG 字符串，直接塞进 <img src="data:image/svg+xml;base64,...">）。
 *
 * 编码器本体在 ./vendor/qrcode-generator.ts：单文件、零依赖、MIT。
 * 这里只做两件事：换成 UTF-8 字节表（库默认按单字节处理，中文会乱码），
 * 以及把返回的 SVG 缩到面板能直接铺满的尺寸。
 */

import qrcode from './vendor/qrcode-generator';

interface QrCodeInstance {
  addData(data: string): void
  make(): void
  createSvgTag(options: { cellSize?: number; margin?: number; scalable?: boolean }): string
}

type QrFactory = ((typeNumber: number, level: 'L' | 'M' | 'Q' | 'H') => QrCodeInstance) & {
  stringToBytes: (text: string) => number[]
};

// 编码器是内联的单文件库（见 vendor/），没有对外类型，这里收窄成本文件真正用到的形状
const factory = qrcode as unknown as QrFactory;

// 库用 stringToBytes 把待编码文本转成字节序列。默认实现把每个字符当一个字节，
// 含中文的 URL（带设备名时会出现）会编码错误，这里统一按 UTF-8 转。
factory.stringToBytes = (text: string) => Array.from(new TextEncoder().encode(text));

export interface QrRenderOptions {
  /** 每个模块占多少像素；只影响 SVG 的坐标尺度，实际显示尺寸由 CSS 决定。 */
  cellSize?: number
  /** 四周留白（模块数）。二维码规范要求至少 4，太小会扫不出。 */
  margin?: number
}

export function renderQrSvg(text: string, options: QrRenderOptions = {}): string {
  if (!text) throw new Error('二维码内容不能为空');
  // 0 = 自动选择版本，M = 中等容错（约 15%），面板上贴着看足够
  const qr = factory(0, 'M');
  qr.addData(text);
  qr.make();
  return qr.createSvgTag({
    cellSize: options.cellSize ?? 4,
    margin: options.margin ?? 4,
    scalable: true
  });
}

/** 面板上用 data URL 显示，避免为了一个图标再起一个静态资源路由。 */
export function renderQrDataUrl(text: string, options: QrRenderOptions = {}): string {
  const svg = renderQrSvg(text, options);
  return `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`;
}
