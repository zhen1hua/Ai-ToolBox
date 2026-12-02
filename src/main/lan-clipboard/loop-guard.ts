/**
 * 防回声。
 *
 * 没有这一层，两台机器会互相刷屏：
 *   A 复制 → 推给 B → B 写剪贴板 → B 的轮询发现「剪贴板变了」→ 推回 A →
 *   A 写剪贴板 → A 的轮询又发现变了 → …… 直到两边 CPU 打满。
 *
 * 做法是「写完就登记」：谁把内容写进本机剪贴板，谁就把这条内容的 identity
 * 记下来，下一次轮询读到它时直接跳过，并且只跳过一次（消费掉），
 * 这样用户之后手动再复制同样的内容仍然能正常发出去。
 */

export interface ClipboardLoopGuardOptions {
  /** 登记后多久内算「自己写的」。图片轮询是 1.5 秒一轮，留足余量。 */
  suppressMs?: number;
  /** 最多记多少条，防止异常情况下无限增长。 */
  maxEntries?: number;
  now?: () => number;
}

const DEFAULT_SUPPRESS_MS = 5_000;
const DEFAULT_MAX_ENTRIES = 32;

export class ClipboardLoopGuard {
  private readonly suppressMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;
  private readonly applied = new Map<string, number>();

  constructor(options: ClipboardLoopGuardOptions = {}) {
    this.suppressMs = options.suppressMs ?? DEFAULT_SUPPRESS_MS;
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.now = options.now ?? (() => Date.now());
  }

  /** 内容写进本机剪贴板后登记。 */
  markApplied(identity: string): void {
    if (!identity) return;
    const now = this.now();
    this.prune(now);
    this.applied.delete(identity);
    this.applied.set(identity, now);
    this.trimOverflow();
  }

  /**
   * 轮询读到这条内容时问一句：是不是我刚写进去的？
   * 返回 true 表示要跳过，并且这条登记会被消费掉。
   */
  shouldSuppress(identity: string): boolean {
    if (!identity) return false;
    const appliedAt = this.applied.get(identity);
    if (appliedAt === undefined) return false;
    this.applied.delete(identity);
    return this.now() - appliedAt <= this.suppressMs;
  }

  clear(): void {
    this.applied.clear();
  }

  /** 仅用于测试与状态展示。 */
  get size(): number {
    this.prune(this.now());
    return this.applied.size;
  }

  private prune(now: number): void {
    for (const [identity, appliedAt] of this.applied.entries()) {
      if (now - appliedAt > this.suppressMs) {
        this.applied.delete(identity);
      }
    }
  }

  private trimOverflow(): void {
    while (this.applied.size > this.maxEntries) {
      const oldest = this.applied.keys().next();
      if (oldest.done) return;
      this.applied.delete(oldest.value);
    }
  }
}
