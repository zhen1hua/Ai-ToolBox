import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import http from 'node:http';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

/**
 * 断点续传回归测试。
 *
 * 背景：旧实现失败时无条件删除 .zip.part，导致「中断后重试」实际上总是从 0 重下，
 * 断点续传形同虚设。这里用本地 HTTP 服务精确模拟三种服务端行为：
 *  1) 传输中途断连 -> 必须抛可续传错误并保留分片，下次 Range 续传补齐；
 *  2) 服务端忽略 Range（返回 200）-> 必须整包覆盖写，不能把两份内容拼在一起；
 *  3) 服务端 206 但区间起点不是分片末尾 -> 必须丢弃分片从头写。
 */

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn(), on: vi.fn() },
  app: {
    getPath: () => path.join(os.tmpdir(), 'xiaoma-test-appdata'),
    getAppPath: () => process.cwd(),
    isPackaged: false,
  },
}));

const PAYLOAD = Buffer.from(
  Array.from({ length: 40_000 }, (_, i) => String.fromCharCode(97 + (i % 26))).join(''),
  'utf8'
);
const CUT = 12_000;
const ETAG = '"v1-test"';

type Mode = 'interrupt-once' | 'ignore-range' | 'wrong-range' | 'normal';
let mode: Mode = 'normal';
let interrupted = false;

const server = http.createServer((req, res) => {
  const range = req.headers.range;
  const start = range ? Number(/bytes=(\d+)-/.exec(range)?.[1] ?? 0) : 0;

  if (mode === 'ignore-range') {
    res.writeHead(200, { 'Content-Length': String(PAYLOAD.length), ETag: ETAG });
    res.end(PAYLOAD);
    return;
  }

  if (mode === 'interrupt-once' && !interrupted) {
    interrupted = true;
    res.writeHead(206, {
      'Content-Length': String(PAYLOAD.length),
      'Content-Range': `bytes 0-${PAYLOAD.length - 1}/${PAYLOAD.length}`,
      ETag: ETAG,
    });
    res.write(PAYLOAD.subarray(0, CUT));
    // 写一半直接掐断连接，模拟网络中断
    setTimeout(() => res.socket?.destroy(), 20);
    return;
  }

  if (mode === 'wrong-range') {
    // 谎报区间起点（不是请求的 start）
    res.writeHead(206, {
      'Content-Length': String(PAYLOAD.length),
      'Content-Range': `bytes 0-${PAYLOAD.length - 1}/${PAYLOAD.length}`,
      ETag: ETAG,
    });
    res.end(PAYLOAD);
    return;
  }

  const body = PAYLOAD.subarray(start);
  res.writeHead(206, {
    'Content-Length': String(body.length),
    'Content-Range': `bytes ${start}-${PAYLOAD.length - 1}/${PAYLOAD.length}`,
    ETag: ETAG,
  });
  res.end(body);
});

let baseUrl = '';
let workDir = '';

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  baseUrl = `http://127.0.0.1:${port}/skill.zip`;
  workDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'xiaoma-resume-'));
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await fsp.rm(workDir, { recursive: true, force: true });
});

async function seedPart(file: string, bytes: number) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, PAYLOAD.subarray(0, bytes));
  await fsp.writeFile(
    `${file}.json`,
    JSON.stringify({ etag: ETAG, total: PAYLOAD.length }),
    'utf8'
  );
}

describe('downloadWithResume 断点续传', () => {
  it('下载中途断连时保留分片，下次用 Range 续传补齐', async () => {
    mode = 'interrupt-once';
    interrupted = false;
    const part = path.join(workDir, 'a', 'skill.zip.part');
    const { downloadWithResume } = await import('../../src/main/electron/workbuddy-store-ipc');

    // 第一次：断在 CUT 字节
    await expect(downloadWithResume(baseUrl, part)).rejects.toThrow(/网络|中断|下载/);
    const partialSize = (await fsp.stat(part)).size;
    expect(partialSize).toBeGreaterThan(0);
    expect(partialSize).toBeLessThan(PAYLOAD.length);

    // 第二次：必须续传，而不是从头重下
    const res = await downloadWithResume(baseUrl, part);
    expect(res.resumedFrom).toBe(partialSize);
    expect(res.bytes).toBe(PAYLOAD.length);
    const buf = await fsp.readFile(part);
    expect(buf.equals(PAYLOAD)).toBe(true);
  });

  it('服务端忽略 Range（200）时整包覆盖，不拼接出坏包', async () => {
    mode = 'ignore-range';
    const part = path.join(workDir, 'b', 'skill.zip.part');
    await seedPart(part, 5000);

    const { downloadWithResume } = await import('../../src/main/electron/workbuddy-store-ipc');
    const res = await downloadWithResume(baseUrl, part);
    expect(res.resumedFrom).toBe(0);
    const buf = await fsp.readFile(part);
    expect(buf.length).toBe(PAYLOAD.length);
    expect(buf.equals(PAYLOAD)).toBe(true);
  });

  it('206 但区间起点不等于分片长度时丢弃分片从头写', async () => {
    mode = 'wrong-range';
    const part = path.join(workDir, 'c', 'skill.zip.part');
    await seedPart(part, 3000);

    const { downloadWithResume } = await import('../../src/main/electron/workbuddy-store-ipc');
    const res = await downloadWithResume(baseUrl, part);
    expect(res.resumedFrom).toBe(0);
    const buf = await fsp.readFile(part);
    expect(buf.equals(PAYLOAD)).toBe(true);
  });

  it('进度回调能拿到总长度与递增的已下载字节', async () => {
    mode = 'normal';
    const part = path.join(workDir, 'd', 'skill.zip.part');
    const ticks: Array<{ received: number; total: number }> = [];

    const { downloadWithResume } = await import('../../src/main/electron/workbuddy-store-ipc');
    await downloadWithResume(baseUrl, part, {
      onProgress: (t) => ticks.push({ received: t.received, total: t.total }),
    });

    expect(ticks.length).toBeGreaterThan(0);
    expect(ticks[ticks.length - 1].received).toBe(PAYLOAD.length);
    expect(ticks[ticks.length - 1].total).toBe(PAYLOAD.length);
  });
});
