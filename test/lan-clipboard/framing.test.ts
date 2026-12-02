import { describe, expect, it } from 'vitest';

import { LineFrameDecoder, encodeFrame } from '@main/lan-clipboard/framing';

interface Harness {
  decoder: LineFrameDecoder
  frames: unknown[]
  errors: Error[]
}

function createHarness(maxFrameBytes?: number): Harness {
  const frames: unknown[] = [];
  const errors: Error[] = [];
  const decoder = new LineFrameDecoder({
    onFrame: value => frames.push(value),
    onError: error => errors.push(error),
    maxFrameBytes
  });
  return { decoder, frames, errors };
}

describe('NDJSON 分帧', () => {
  it('一条完整帧能解析出来', () => {
    const { decoder, frames } = createHarness();
    decoder.push(encodeFrame({ type: 'ping', sentAt: 1 }));
    expect(frames).toEqual([{ type: 'ping', sentAt: 1 }]);
  });

  it('一帧被拆成两半也能拼回来', () => {
    const { decoder, frames } = createHarness();
    const frame = encodeFrame({ type: 'hello', value: '中文字符' });
    decoder.push(frame.subarray(0, 7));
    expect(frames).toHaveLength(0);
    decoder.push(frame.subarray(7));
    expect(frames).toEqual([{ type: 'hello', value: '中文字符' }]);
  });

  it('一次读到三条会拆成三条', () => {
    const { decoder, frames } = createHarness();
    const merged = Buffer.concat([
      encodeFrame({ index: 1 }),
      encodeFrame({ index: 2 }),
      encodeFrame({ index: 3 })
    ]);
    decoder.push(merged);
    expect(frames).toEqual([{ index: 1 }, { index: 2 }, { index: 3 }]);
  });

  it('空行不算消息', () => {
    const { decoder, frames, errors } = createHarness();
    decoder.push(Buffer.from('\n\n   \n', 'utf8'));
    expect(frames).toHaveLength(0);
    expect(errors).toHaveLength(0);
  });

  it('多次 push 之间保留半条，不会丢数据', () => {
    const { decoder, frames } = createHarness();
    for (const char of '{"a":1}\n{"b":2}\n') {
      decoder.push(Buffer.from(char, 'utf8'));
    }
    expect(frames).toEqual([{ a: 1 }, { b: 2 }]);
  });

  it('大消息分成多块也能拼出来', () => {
    const { decoder, frames } = createHarness();
    const payload = { content: 'x'.repeat(200_000) };
    const frame = encodeFrame(payload);
    for (let offset = 0; offset < frame.length; offset += 4_096) {
      decoder.push(frame.subarray(offset, offset + 4_096));
    }
    expect(frames).toEqual([payload]);
  });

  it('超过上限的帧报错并且不再继续吃掉内存', () => {
    const { decoder, frames, errors } = createHarness(1_024);
    decoder.push(Buffer.alloc(2_048, 0x61));
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toContain('上限');
    // 判错之后再来的数据不再处理
    decoder.push(encodeFrame({ late: true }));
    expect(frames).toHaveLength(0);
    expect(decoder.pendingBytes).toBe(0);
  });

  it('非法 JSON 判错并停止解码（对端已经不是这个协议了）', () => {
    const { decoder, frames, errors } = createHarness();
    decoder.push(Buffer.from('{"oops"\n', 'utf8'));
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toContain('JSON');
    // 这条实现里非法帧会终止解码（对端已经不是这个协议了）
    decoder.push(encodeFrame({ after: true }));
    expect(frames).toHaveLength(0);
  });

  it('reset 之后可以当新连接继续用', () => {
    const { decoder, frames } = createHarness();
    decoder.push(Buffer.from('{"half"', 'utf8'));
    decoder.reset();
    decoder.push(encodeFrame({ ok: true }));
    expect(frames).toEqual([{ ok: true }]);
  });
});
