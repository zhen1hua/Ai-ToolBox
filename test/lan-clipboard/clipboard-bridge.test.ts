import { beforeEach, describe, expect, it } from 'vitest';

import {
  createImageSnapshot,
  createTextSnapshot,
  readClipboardIdentity,
  readClipboardSnapshot,
  writeSnapshot
} from '@main/lan-clipboard/clipboard-bridge';
import {
  LAN_CLIPBOARD_MAX_IMAGE_BYTES,
  LAN_CLIPBOARD_MAX_TEXT_BYTES
} from '@shared/lan-clipboard/protocol';
import { BITMAP, FakeClipboard, FakeImage, PNG_A, PNG_B, pngStats, resetPngStats } from './fake-clipboard';

describe('读取剪贴板', () => {
  it('纯文本复制得到文本快照，字节数按 UTF-8', () => {
    const clipboard = new FakeClipboard();
    clipboard.formats = ['text/plain'];
    clipboard.text = '你好世界';

    const result = readClipboardSnapshot(clipboard);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.snapshot.kind).toBe('text');
    expect(result.snapshot.content).toBe('你好世界');
    expect(result.snapshot.byteLength).toBe(12);
    expect(result.snapshot.identity).toBe(result.snapshot.hash);
  });

  it('格式里只有纯文本时不去读图，省一次位图拷贝', () => {
    const clipboard = new FakeClipboard();
    clipboard.formats = ['text/plain'];
    clipboard.text = 'abc';
    readClipboardSnapshot(clipboard);
    expect(clipboard.readImageCalls).toBe(0);
  });

  it('剪贴板里有图片时优先取图片，而不是图片的说明文字', () => {
    const clipboard = new FakeClipboard();
    clipboard.formats = ['image/png', 'text/plain'];
    clipboard.text = '这是说明文字';
    clipboard.image = new FakeImage(2, 2, BITMAP, PNG_A);

    const result = readClipboardSnapshot(clipboard);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.snapshot.kind).toBe('image');
    expect(result.snapshot.contentType).toBe('image/png');
    expect(result.snapshot.content).toBe(PNG_A.toString('base64'));
    expect(result.snapshot.byteLength).toBe(PNG_A.byteLength);
  });

  it('空白剪贴板返回 empty', () => {
    const clipboard = new FakeClipboard();
    clipboard.formats = ['text/plain'];
    expect(readClipboardSnapshot(clipboard)).toEqual({ status: 'empty' });
  });

  it('图片超过上限时返回 too-large 并带上限值', () => {
    const clipboard = new FakeClipboard();
    clipboard.formats = ['image/png'];
    clipboard.image = new FakeImage(1, 1, BITMAP, Buffer.alloc(LAN_CLIPBOARD_MAX_IMAGE_BYTES + 1));

    const result = readClipboardSnapshot(clipboard);
    expect(result.status).toBe('too-large');
    if (result.status !== 'too-large') return;
    expect(result.kind).toBe('image');
    expect(result.limit).toBe(LAN_CLIPBOARD_MAX_IMAGE_BYTES);
  });

  it('文本超过上限时同样返回 too-large', () => {
    const clipboard = new FakeClipboard();
    clipboard.formats = ['text/plain'];
    clipboard.text = 'a'.repeat(LAN_CLIPBOARD_MAX_TEXT_BYTES + 1);

    const result = readClipboardSnapshot(clipboard);
    expect(result.status).toBe('too-large');
    if (result.status !== 'too-large') return;
    expect(result.kind).toBe('text');
  });

  it('降频期间遇到图片返回 deferred，不会被误判成空或文本', () => {
    const clipboard = new FakeClipboard();
    clipboard.formats = ['image/png', 'text/plain'];
    clipboard.text = '说明文字';
    clipboard.image = new FakeImage(2, 2, BITMAP, PNG_A);

    expect(readClipboardSnapshot(clipboard, { allowImage: false })).toEqual({ status: 'deferred' });
    expect(clipboard.readImageCalls).toBe(0);
  });

  it('降频期间纯文本照常读取', () => {
    const clipboard = new FakeClipboard();
    clipboard.formats = ['text/plain'];
    clipboard.text = 'abc';

    const result = readClipboardSnapshot(clipboard, { allowImage: false });
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.snapshot.content).toBe('abc');
  });
});

describe('像素指纹', () => {
  it('PNG 字节不同但像素相同，identity 仍然相同（关键：防止重复推送同一张图）', () => {
    const clipboard = new FakeClipboard();
    clipboard.formats = ['image/png'];
    clipboard.image = new FakeImage(2, 2, BITMAP, PNG_A);
    const first = readClipboardSnapshot(clipboard);
    expect(first.status).toBe('ok');
    if (first.status !== 'ok') return;

    // 系统把同一张图重新编码成 PNG，字节变了，像素没变
    clipboard.image = new FakeImage(2, 2, BITMAP, PNG_B);
    const second = readClipboardSnapshot(clipboard);
    expect(second.status).toBe('ok');
    if (second.status !== 'ok') return;

    expect(second.snapshot.hash).not.toBe(first.snapshot.hash);
    expect(second.snapshot.identity).toBe(first.snapshot.identity);
  });

  it('像素变了，identity 就变', () => {
    const a = createImageSnapshot(PNG_A, 'pixel-1');
    const b = createImageSnapshot(PNG_B, 'pixel-2');
    expect(a.identity).not.toBe(b.identity);
  });

  it('文本快照的 identity 就是内容 hash', () => {
    const one = createTextSnapshot('hello');
    const two = createTextSnapshot('hello');
    const three = createTextSnapshot('hellp');
    expect(one.identity).toBe(two.identity);
    expect(one.identity).not.toBe(three.identity);
  });
});

describe('写回剪贴板', () => {
  it('文本写回走 writeText', () => {
    const clipboard = new FakeClipboard();
    writeSnapshot(clipboard, createTextSnapshot('写回去'));
    expect(clipboard.writtenText).toBe('写回去');
  });

  it('图片写回走 writeImage，内容与快照一致', () => {
    const clipboard = new FakeClipboard();
    const snapshot = createImageSnapshot(PNG_A, 'pixel');
    writeSnapshot(clipboard, snapshot);
    expect(clipboard.writtenImages).toHaveLength(1);
    expect(clipboard.writtenImages[0].equals(PNG_A)).toBe(true);
  });
});

/**
 * 这一组守的是「剪贴板里放着一张没换过的截图时，不要每轮都重新编码 PNG」。
 * 那一步在真实环境里发生在主线程上，4K 图要上百毫秒，期间系统会显示忙光标。
 */
describe('内容没变时不做昂贵的 PNG 编码', () => {
  beforeEach(() => {
    resetPngStats();
  });

  it('图片像素没变：返回 unchanged，且完全没有调用 toPNG', () => {
    const clipboard = new FakeClipboard();
    clipboard.copyImage(PNG_A);

    const first = readClipboardSnapshot(clipboard);
    expect(first.status).toBe('ok');
    if (first.status !== 'ok') return;
    expect(pngStats.calls).toBe(1);

    // 同一张图被系统重新编码后放回剪贴板：字节变了，像素没变
    clipboard.image = new FakeImage(2, 2, BITMAP, PNG_B);
    const second = readClipboardSnapshot(clipboard, { knownIdentity: first.snapshot.identity });

    expect(second.status).toBe('unchanged');
    // 关键断言：没有第二次 PNG 编码
    expect(pngStats.calls).toBe(1);
  });

  it('像素真的变了：仍然要编码一次并返回新快照', () => {
    const clipboard = new FakeClipboard();
    clipboard.copyImage(PNG_A);
    const first = readClipboardSnapshot(clipboard);
    if (first.status !== 'ok') return;

    clipboard.image = new FakeImage(2, 2, Buffer.from([9, 9, 9, 9]), PNG_B);
    const second = readClipboardSnapshot(clipboard, { knownIdentity: first.snapshot.identity });

    expect(second.status).toBe('ok');
    expect(pngStats.calls).toBe(2);
  });

  it('readClipboardIdentity 只算标识：图片不编码 PNG', () => {
    const clipboard = new FakeClipboard();
    clipboard.copyImage(PNG_A);

    const identity = readClipboardIdentity(clipboard, 'image');
    expect(identity).toBeTruthy();
    // 只做了一次位图指纹，没有为了拿标识把整张图编码成 PNG
    expect(pngStats.calls).toBe(0);
  });

  it('readClipboardIdentity 文本返回内容 hash，空剪贴板返回 null', () => {
    const clipboard = new FakeClipboard();
    clipboard.copyText('标识用');
    expect(readClipboardIdentity(clipboard, 'text')).toBe(createTextSnapshot('标识用').identity);

    clipboard.copyText('');
    expect(readClipboardIdentity(clipboard, 'text')).toBeNull();
  });

  it('文本没变返回 unchanged，变了返回 ok', () => {
    const clipboard = new FakeClipboard();
    clipboard.copyText('同一段文字');

    const first = readClipboardSnapshot(clipboard);
    expect(first.status).toBe('ok');
    if (first.status !== 'ok') return;

    expect(readClipboardSnapshot(clipboard, { knownIdentity: first.snapshot.identity }).status)
      .toBe('unchanged');

    clipboard.copyText('换了一段文字');
    expect(readClipboardSnapshot(clipboard, { knownIdentity: first.snapshot.identity }).status)
      .toBe('ok');
  });
});
