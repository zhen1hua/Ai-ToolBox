import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import {
  LAN_CLIPBOARD_MAX_TEXT_BYTES,
  LAN_CLIPBOARD_PROTOCOL_VERSION,
  LAN_SETTINGS_SYNC_FORMAT,
  LanClipboardPayloadError,
  base64ByteLength,
  normalizeClipboardPayload,
  normalizeSettingsSyncPayload,
  parseLanClipboardMessage,
  utf8ByteLength
} from '@shared/lan-clipboard/protocol';

function settingsSyncPayload(contentBytes: Buffer) {
  return {
    format: LAN_SETTINGS_SYNC_FORMAT,
    content: contentBytes.toString('base64'),
    byteLength: contentBytes.byteLength,
    hash: sha(contentBytes)
  };
}

function sha(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function textPayload(text: string) {
  return {
    kind: 'text',
    contentType: 'text/plain',
    content: text,
    byteLength: utf8ByteLength(text),
    hash: sha(text)
  };
}

function imagePayload(base64: string) {
  return {
    kind: 'image',
    contentType: 'image/png',
    content: base64,
    byteLength: base64ByteLength(base64),
    hash: sha(Buffer.from(base64, 'base64'))
  };
}

const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function expectPayloadError(run: () => unknown, code?: string) {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(LanClipboardPayloadError);
    if (code) expect((error as LanClipboardPayloadError).code).toBe(code);
    return;
  }
  throw new Error('应当抛错但没有');
}

describe('字节数计算', () => {
  it('中文按 UTF-8 算，不是按字符数', () => {
    expect(utf8ByteLength('你好')).toBe(6);
    expect(utf8ByteLength('abc')).toBe(3);
    expect(utf8ByteLength('')).toBe(0);
  });

  it('base64 反推的字节数与真实解码一致', () => {
    for (const sample of ['', 'AAAA', PNG_BASE64, 'YQ==', 'YWI=']) {
      expect(base64ByteLength(sample)).toBe(Buffer.from(sample, 'base64').byteLength);
    }
  });
});

describe('文本内容校验', () => {
  it('正常文本通过，并保持字段原样', () => {
    const payload = normalizeClipboardPayload(textPayload('随便复制点什么'));
    expect(payload.kind).toBe('text');
    expect(payload.contentType).toBe('text/plain');
    expect(payload.content).toBe('随便复制点什么');
    expect(payload.byteLength).toBe(utf8ByteLength('随便复制点什么'));
  });

  it('byteLength 与真实长度不一致时拒绝', () => {
    const broken = { ...textPayload('你好'), byteLength: 2 };
    expectPayloadError(() => normalizeClipboardPayload(broken));
  });

  it('超过文本上限时给出 payload-too-large', () => {
    const huge = 'a'.repeat(LAN_CLIPBOARD_MAX_TEXT_BYTES + 1);
    expectPayloadError(() => normalizeClipboardPayload(textPayload(huge)), 'payload-too-large');
  });

  it('文本的 contentType 不能是图片类型', () => {
    expectPayloadError(() => normalizeClipboardPayload({ ...textPayload('x'), contentType: 'image/png' }));
  });
});

describe('图片内容校验', () => {
  it('合法 PNG base64 通过', () => {
    const payload = normalizeClipboardPayload(imagePayload(PNG_BASE64));
    expect(payload.kind).toBe('image');
    expect(payload.contentType).toBe('image/png');
    expect(payload.byteLength).toBe(Buffer.from(PNG_BASE64, 'base64').byteLength);
  });

  it('只接受 image/png，jpeg 与 webp 一律拒绝', () => {
    for (const contentType of ['image/jpeg', 'image/webp']) {
      expectPayloadError(() => normalizeClipboardPayload({ ...imagePayload(PNG_BASE64), contentType }));
    }
  });

  it('不是合法 base64 时拒绝', () => {
    expectPayloadError(() => normalizeClipboardPayload({
      ...imagePayload(PNG_BASE64),
      content: '这不是base64!!'
    }));
  });

  it('base64 长度不是 4 的倍数时拒绝', () => {
    expectPayloadError(() => normalizeClipboardPayload({
      ...imagePayload(PNG_BASE64),
      content: 'AAAAA'
    }));
  });

  it('byteLength 与 base64 长度不一致时拒绝', () => {
    expectPayloadError(() => normalizeClipboardPayload({
      ...imagePayload(PNG_BASE64),
      byteLength: 1
    }));
  });
});

describe('消息外壳校验', () => {
  it('协议版本常量存在', () => {
    expect(LAN_CLIPBOARD_PROTOCOL_VERSION).toBe(1);
  });

  it('hello 消息能解析出设备信息', () => {
    const message = parseLanClipboardMessage({
      type: 'hello',
      protocolVersion: 1,
      device: { deviceId: 'dev-12345678', deviceName: '办公室台式机', port: 43118 },
      paired: true
    });
    expect(message.type).toBe('hello');
    if (message.type !== 'hello') return;
    expect(message.device.deviceName).toBe('办公室台式机');
    expect(message.device.port).toBe(43118);
    expect(message.paired).toBe(true);
  });

  it('JSON 字符串也能解析', () => {
    const message = parseLanClipboardMessage(JSON.stringify({ type: 'ping', sentAt: 123 }));
    expect(message).toEqual({ type: 'ping', sentAt: 123 });
  });

  it('未知消息类型直接抛错，不静默忽略', () => {
    expectPayloadError(() => parseLanClipboardMessage({ type: 'whatever' }));
  });

  it('clipboard-update 会连带校验内容', () => {
    const message = parseLanClipboardMessage({
      type: 'clipboard-update',
      payload: textPayload('hi'),
      sourceDeviceId: 'dev-12345678',
      sentAt: 1
    });
    expect(message.type).toBe('clipboard-update');
    if (message.type !== 'clipboard-update') return;
    expect(message.payload.content).toBe('hi');

    expectPayloadError(() => parseLanClipboardMessage({
      type: 'clipboard-update',
      payload: { ...textPayload('hi'), hash: 'short' },
      sourceDeviceId: 'dev-12345678',
      sentAt: 1
    }));
  });

  it('设备名过长或端口越界时拒绝', () => {
    expectPayloadError(() => parseLanClipboardMessage({
      type: 'hello',
      protocolVersion: 1,
      device: { deviceId: 'dev-12345678', deviceName: 'x'.repeat(80), port: 43118 },
      paired: false
    }));
    expectPayloadError(() => parseLanClipboardMessage({
      type: 'hello',
      protocolVersion: 1,
      device: { deviceId: 'dev-12345678', deviceName: 'ok', port: 70000 },
      paired: false
    }));
  });

  it('错误码必须是已知枚举', () => {
    expect(parseLanClipboardMessage({ type: 'error', code: 'busy', message: '忙' }).type).toBe('error');
    expectPayloadError(() => parseLanClipboardMessage({ type: 'error', code: 'something-else', message: 'x' }));
  });
});

describe('设置同步消息校验', () => {
  it('合法加密快照通过，字段原样保留', () => {
    const payload = settingsSyncPayload(Buffer.from('encrypted-snapshot-bytes'));
    const normalized = normalizeSettingsSyncPayload(payload);
    expect(normalized.format).toBe(LAN_SETTINGS_SYNC_FORMAT);
    expect(normalized.content).toBe(payload.content);
    expect(normalized.byteLength).toBe(payload.byteLength);
  });

  it('格式标记不对时拒绝', () => {
    const payload = settingsSyncPayload(Buffer.from('abc'));
    expectPayloadError(() => normalizeSettingsSyncPayload({ ...payload, format: 'other-format' }));
  });

  it('hash 与内容不符在协议层只验格式，尺寸/base64 仍严格', () => {
    const payload = settingsSyncPayload(Buffer.from('abc'));
    expectPayloadError(() => normalizeSettingsSyncPayload({ ...payload, content: '!!not-base64' }));
    expectPayloadError(() => normalizeSettingsSyncPayload({ ...payload, byteLength: 0 }));
    expectPayloadError(() => normalizeSettingsSyncPayload({ ...payload, hash: 'short' }));
  });

  it('settings-sync 消息能解析出 payload 与设备', () => {
    const message = parseLanClipboardMessage({
      type: 'settings-sync',
      payload: settingsSyncPayload(Buffer.from('snapshot')),
      sourceDeviceId: 'dev-12345678',
      sentAt: 123
    });
    expect(message.type).toBe('settings-sync');
    if (message.type !== 'settings-sync') return;
    expect(message.sourceDeviceId).toBe('dev-12345678');
    expect(message.payload.format).toBe(LAN_SETTINGS_SYNC_FORMAT);
    expect(message.sentAt).toBe(123);
  });

  it('settings-sync-ack 的 hash 必须是 64 位十六进制', () => {
    const hash = sha('x');
    expect(parseLanClipboardMessage({ type: 'settings-sync-ack', hash }).type).toBe('settings-sync-ack');
    expectPayloadError(() => parseLanClipboardMessage({ type: 'settings-sync-ack', hash: 'bad' }));
  });
});
