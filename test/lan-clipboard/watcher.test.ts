import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createTextSnapshot } from '@main/lan-clipboard/clipboard-bridge';
import { ClipboardLoopGuard } from '@main/lan-clipboard/loop-guard';
import { ClipboardWatcher, type ClipboardWatcherEvent } from '@main/lan-clipboard/watcher';
import { LAN_CLIPBOARD_MAX_TEXT_BYTES } from '@shared/lan-clipboard/protocol';
import { BITMAP, FakeClipboard, FakeImage, PNG_A, PNG_B, pngStats, resetPngStats } from './fake-clipboard';

function setup(clipboard: FakeClipboard = new FakeClipboard()) {
  const events: ClipboardWatcherEvent[] = [];
  const watcher = new ClipboardWatcher({ adapter: clipboard });
  watcher.subscribe((event) => events.push(event));
  return { clipboard, watcher, events };
}

describe('剪贴板轮询', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('启动时把已有内容当基线，不推送给其他设备', () => {
    const { clipboard, watcher, events } = setup();
    clipboard.copyText('启动前就复制好的内容');

    watcher.start();
    vi.advanceTimersByTime(3000);

    expect(events).toHaveLength(0);
    watcher.stop();
  });

  it('复制新内容后推送一次，之后重复轮询不再推', () => {
    const { clipboard, watcher, events } = setup();
    clipboard.copyText('旧内容');
    watcher.start();

    clipboard.copyText('新内容');
    vi.advanceTimersByTime(300);

    expect(events).toHaveLength(1);
    expect(events[0].type).toBe('change');
    if (events[0].type === 'change') {
      expect(events[0].snapshot.content).toBe('新内容');
    }

    vi.advanceTimersByTime(5000);
    expect(events).toHaveLength(1);
    watcher.stop();
  });

  it('远端写入过的内容不会被当成「用户复制」再推回去（防回声）', () => {
    const { clipboard, watcher, events } = setup();
    clipboard.copyText('本机原来的内容');
    watcher.start();

    const remote = createTextSnapshot('对面推过来的内容');
    // 模拟：远端内容写进本机剪贴板，然后登记
    clipboard.copyText(remote.content);
    watcher.noteRemoteWrite(remote.identity);

    vi.advanceTimersByTime(3000);
    expect(events).toHaveLength(0);
    watcher.stop();
  });

  it('写入滞后时仍能抑制：登记后本机又复制了别的，远端内容稍后落地也不推回去', () => {
    const { clipboard, watcher, events } = setup();
    clipboard.copyText('起点');
    watcher.start();

    const remote = createTextSnapshot('远端内容 X');
    // 收到远端推送，先登记（此刻剪贴板里其实还没写进去）
    watcher.noteRemoteWrite(remote.identity);

    // 本机用户紧接着复制了别的东西
    clipboard.copyText('本机内容 B');
    vi.advanceTimersByTime(300);

    // 远端内容这时才真正落到剪贴板
    clipboard.copyText(remote.content);
    vi.advanceTimersByTime(3000);

    const pushed = events
      .filter((event): event is Extract<ClipboardWatcherEvent, { type: 'change' }> => event.type === 'change')
      .map((event) => event.snapshot.content);
    // B 是用户真实复制的，应该推出去；X 是回声，必须挡住
    expect(pushed).toEqual(['本机内容 B']);
    watcher.stop();
  });

  it('图片降频：1.5 秒内不重复读图，到点才读', () => {
    const { clipboard, watcher } = setup();
    clipboard.copyImage(PNG_A);
    watcher.start();
    const afterBaseline = clipboard.readImageCalls;

    vi.advanceTimersByTime(1200);
    expect(clipboard.readImageCalls).toBe(afterBaseline);

    vi.advanceTimersByTime(300);
    expect(clipboard.readImageCalls).toBe(afterBaseline + 1);
    watcher.stop();
  });

  it('像素变了才推送图片；像素没变但 PNG 重编码不推送', () => {
    const { clipboard, watcher, events } = setup();
    clipboard.copyImage(PNG_A);
    watcher.start();
    vi.advanceTimersByTime(1500);
    const before = events.length;

    // 同一张图被重新编码：PNG 不同、像素相同
    clipboard.image = new FakeImage(2, 2, BITMAP, PNG_B);
    vi.advanceTimersByTime(1500);
    expect(events.length).toBe(before);

    // 真的换了画面
    clipboard.image = new FakeImage(2, 2, Buffer.from([9, 9, 9, 9]), PNG_A);
    vi.advanceTimersByTime(1500);
    expect(events.length).toBe(before + 1);
    watcher.stop();
  });

  it('复制文本后，不读图的那几轮不再枚举剪贴板格式', () => {
    const { clipboard, watcher } = setup();
    clipboard.copyText('一段普通文字');
    watcher.start();
    const afterBaseline = clipboard.formatsCalls;

    // 1.5 秒 = 中间 4 轮（不读图）+ 到点的那 1 轮（读图，才探测格式）
    vi.advanceTimersByTime(1500);

    // 枚举格式要打开剪贴板，一秒五次会和别的程序抢；现在只剩每秒约 0.67 次
    expect(clipboard.formatsCalls).toBe(afterBaseline + 1);
    watcher.stop();
  });

  it('剪贴板里放着一张没换过的截图时，只有第一轮编码 PNG，之后一直不再编码', () => {
    resetPngStats();
    const { clipboard, watcher, events } = setup();
    clipboard.copyImage(PNG_A);
    watcher.start();

    // 启动时的基线读一次，之后每 1.5 秒才允许再读图
    expect(pngStats.calls).toBe(1);
    expect(events).toHaveLength(0);

    for (let round = 0; round < 10; round += 1) {
      // 系统把同一张图重新编码成 PNG（字节变了、像素没变），模拟真实环境里的重复读取
      clipboard.image = new FakeImage(2, 2, BITMAP, PNG_B);
      vi.advanceTimersByTime(1500);
    }

    // 关键断言：十轮之后依然只有那一次编码，也没有多推一条
    expect(pngStats.calls).toBe(1);
    expect(events).toHaveLength(0);

    // 画面真的变了才允许再编码、再推送
    clipboard.image = new FakeImage(2, 2, Buffer.from([7, 7, 7, 7]), PNG_A);
    vi.advanceTimersByTime(1500);
    expect(pngStats.calls).toBe(2);
    expect(events).toHaveLength(1);
    watcher.stop();
  });

  it('超过上限只提示一次，不会每 300 毫秒刷一条', () => {
    const { clipboard, watcher, events } = setup();
    clipboard.copyText('a'.repeat(LAN_CLIPBOARD_MAX_TEXT_BYTES + 1));
    watcher.start();

    vi.advanceTimersByTime(300);
    const notices = events.filter((event) => event.type === 'too-large');
    expect(notices).toHaveLength(1);

    vi.advanceTimersByTime(3000);
    expect(events.filter((event) => event.type === 'too-large')).toHaveLength(1);
    watcher.stop();
  });

  it('停止后不再轮询', () => {
    const { clipboard, watcher, events } = setup();
    clipboard.copyText('a');
    watcher.start();
    watcher.stop();

    clipboard.copyText('停止之后复制的内容');
    vi.advanceTimersByTime(5000);
    expect(events).toHaveLength(0);
  });

  it('readOnce 返回当前内容，且不影响监听器', () => {
    const { clipboard, watcher, events } = setup();
    clipboard.copyText('手动发送用');
    watcher.start();

    const snapshot = watcher.readOnce();
    expect(snapshot?.content).toBe('手动发送用');
    expect(events).toHaveLength(0);
    watcher.stop();
  });
});

describe('防回声守卫', () => {
  it('登记过的内容只抑制一次', () => {
    const guard = new ClipboardLoopGuard({ now: () => 1000 });
    guard.markApplied('abc');
    expect(guard.shouldSuppress('abc')).toBe(true);
    expect(guard.shouldSuppress('abc')).toBe(false);
  });

  it('没登记过的内容不抑制', () => {
    const guard = new ClipboardLoopGuard({ now: () => 1000 });
    expect(guard.shouldSuppress('never-seen')).toBe(false);
  });

  it('超过抑制窗口后不再生效', () => {
    let now = 0;
    const guard = new ClipboardLoopGuard({ suppressMs: 5_000, now: () => now });
    guard.markApplied('abc');

    now = 4_999;
    expect(guard.shouldSuppress('abc')).toBe(true);

    guard.markApplied('xyz');
    now = 12_000;
    expect(guard.shouldSuppress('xyz')).toBe(false);
  });

  it('条目数量有上限，不会无限增长', () => {
    const guard = new ClipboardLoopGuard({ maxEntries: 4, now: () => 0 });
    for (let index = 0; index < 20; index += 1) {
      guard.markApplied(`item-${index}`);
    }
    expect(guard.size).toBe(4);
    // 最近登记的还在
    expect(guard.shouldSuppress('item-19')).toBe(true);
    // 最早的已经被挤掉
    expect(guard.shouldSuppress('item-0')).toBe(false);
  });

  it('空 identity 不会污染状态', () => {
    const guard = new ClipboardLoopGuard({ now: () => 0 });
    guard.markApplied('');
    expect(guard.size).toBe(0);
    expect(guard.shouldSuppress('')).toBe(false);
  });
});
