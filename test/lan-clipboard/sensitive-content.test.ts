import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createTextSnapshot } from '@main/lan-clipboard/clipboard-bridge';
import { ClipboardWatcher, type ClipboardWatcherEvent } from '@main/lan-clipboard/watcher';
import {
  SENSITIVE_MARK_TTL_MS,
  clearSensitiveClipboardMarks,
  isSensitiveClipboardIdentity,
  markSensitiveClipboardText,
  sensitiveMarkCount
} from '@main/lan-clipboard/sensitive-content';
import { FakeClipboard } from './fake-clipboard';

const SECRET = 'sk-live-abcdef0123456789abcdef';
const secretIdentity = () => createTextSnapshot(SECRET).identity;

describe('敏感剪贴板标记', () => {
  beforeEach(() => {
    clearSensitiveClipboardMarks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    clearSensitiveClipboardMarks();
    vi.useRealTimers();
  });

  it('按内容指纹识别，有效期内一直算敏感（不是一次性）', () => {
    markSensitiveClipboardText(SECRET);
    // 有效期内的反复查询都应为真：网页入口启动时会拿当前内容补发一次，不能漏拦
    expect(isSensitiveClipboardIdentity(secretIdentity())).toBe(true);
    expect(isSensitiveClipboardIdentity(secretIdentity())).toBe(true);
    // 别的文本不受影响
    expect(isSensitiveClipboardIdentity(createTextSnapshot('普通内容').identity)).toBe(false);
  });

  it('空文本不登记', () => {
    markSensitiveClipboardText('');
    expect(sensitiveMarkCount()).toBe(0);
  });

  it('标记过期后失效（避免同一串文本以后被永久静音）', () => {
    markSensitiveClipboardText(SECRET);
    vi.advanceTimersByTime(SENSITIVE_MARK_TTL_MS + 1);
    expect(isSensitiveClipboardIdentity(secretIdentity())).toBe(false);
  });

  it('新登记时顺手清掉已过期的标记', () => {
    markSensitiveClipboardText('old-secret-0000000001');
    expect(sensitiveMarkCount()).toBe(1);
    vi.advanceTimersByTime(SENSITIVE_MARK_TTL_MS + 1);
    markSensitiveClipboardText('new-secret-0000000002');
    expect(sensitiveMarkCount()).toBe(1);
  });
});

describe('剪贴板轮询：敏感内容不广播', () => {
  beforeEach(() => {
    clearSensitiveClipboardMarks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    clearSensitiveClipboardMarks();
    vi.useRealTimers();
  });

  function setup() {
    const clipboard = new FakeClipboard();
    const events: ClipboardWatcherEvent[] = [];
    const watcher = new ClipboardWatcher({ adapter: clipboard });
    watcher.subscribe((event) => events.push(event));
    return { clipboard, watcher, events };
  }

  it('从密钥库复制的密钥不会被推给其他设备，普通内容照常推', () => {
    const { clipboard, watcher, events } = setup();
    clipboard.copyText('基线内容');
    watcher.start();

    // 模拟「渲染进程写剪贴板 → 主进程登记指纹」这一段
    clipboard.copyText(SECRET);
    markSensitiveClipboardText(SECRET);
    vi.advanceTimersByTime(300);
    expect(events).toHaveLength(0);
    // 不留快照，避免手机网页入口启动时把密钥补发出去
    expect(watcher.current).toBeNull();

    // 后续轮询不能因为「内容一直没变」而反复尝试广播
    vi.advanceTimersByTime(5000);
    expect(events).toHaveLength(0);

    clipboard.copyText('普通内容');
    vi.advanceTimersByTime(300);
    expect(events).toHaveLength(1);
    if (events[0].type === 'change') expect(events[0].snapshot.content).toBe('普通内容');

    watcher.stop();
  });

  it('没登记的内容照常广播（回归：不能把整条链路静音）', () => {
    const { clipboard, watcher, events } = setup();
    clipboard.copyText('基线内容');
    watcher.start();

    clipboard.copyText(SECRET);
    vi.advanceTimersByTime(300);

    expect(events).toHaveLength(1);
    watcher.stop();
  });
});
