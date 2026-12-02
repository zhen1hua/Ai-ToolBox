/**
 * 把 Electron 的 clipboard / nativeImage 适配成 ClipboardBridge 需要的形状。
 *
 * 单独放一个文件，是因为 clipboard-bridge 刻意不 import electron（否则 vitest 跑不起来）。
 * 需要真实剪贴板的地方（主进程 service）才引这个模块。
 */

import { clipboard, nativeImage } from 'electron';

import type { ClipboardAdapter, ClipboardImageHandle } from './clipboard-bridge';

export function createElectronClipboardAdapter(): ClipboardAdapter {
  return {
    availableFormats: () => {
      try {
        return clipboard.availableFormats();
      } catch {
        return [];
      }
    },
    readText: () => clipboard.readText(),
    // NativeImage 已经满足 ClipboardImageHandle（isEmpty/getSize/toBitmap/toPNG）。
    readImage: () => clipboard.readImage() as unknown as ClipboardImageHandle,
    writeText: (text: string) => {
      clipboard.writeText(text);
    },
    writeImage: (png: Uint8Array) => {
      const image = nativeImage.createFromBuffer(Buffer.from(png));
      // 解码失败时不要往剪贴板写空图：那会把用户原本的内容也清掉。
      if (!image.isEmpty()) {
        clipboard.writeImage(image);
      }
    }
  };
}
