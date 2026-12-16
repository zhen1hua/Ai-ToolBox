/**
 * 原子写文件（主进程公共工具）
 *
 * Windows 上直接 rename 覆盖目标文件偶发 EPERM/EACCES/EBUSY：
 * - 安全软件 / 索引器短暂占用刚写出的文件；
 * - 同一进程里多个 IPC 并发写同一个目标，共用 `<target>.<pid>.tmp` 时互相踩踏。
 *
 * 这里做三件事：
 * 1. 同一个目标文件的写入串行排队（避免读改写竞态与临时文件冲突）；
 * 2. 每次使用带序号与随机后缀的独立临时文件；
 * 3. rename 遇到可重试错误按指数退避重试，仍失败则清理临时文件后抛错。
 */
import { randomBytes } from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';

const RETRYABLE_CODES = new Set(['EPERM', 'EACCES', 'EBUSY', 'ENOENT', 'EMFILE', 'ENFILE']);
const MAX_RENAME_ATTEMPTS = 6;

let tmpSeq = 0;
const writeChains = new Map<string, Promise<void>>();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function renameWithRetry(from: string, to: string): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt < MAX_RENAME_ATTEMPTS; attempt += 1) {
    try {
      await fsp.rename(from, to);
      return;
    } catch (error) {
      lastError = error;
      const code = (error as NodeJS.ErrnoException | null)?.code ?? '';
      if (!RETRYABLE_CODES.has(code)) throw error;
      await sleep(15 * 2 ** attempt);
    }
  }
  throw lastError;
}

/** 原子写文本/二进制文件；同一目标路径的写入在进程内串行执行 */
export async function atomicWriteFile(
  target: string,
  content: string | Uint8Array,
  encoding: BufferEncoding = 'utf8'
): Promise<void> {
  const key = path.resolve(target);
  const previous = writeChains.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const tail = previous.then(() => gate);
  writeChains.set(key, tail);

  await previous.catch(() => undefined);
  try {
    await fsp.mkdir(path.dirname(target), { recursive: true });
    tmpSeq += 1;
    const suffix = `${process.pid}.${tmpSeq}.${randomBytes(4).toString('hex')}`;
    const tmp = `${target}.${suffix}.tmp`;
    try {
      await fsp.writeFile(tmp, content, typeof content === 'string' ? encoding : undefined);
      await renameWithRetry(tmp, target);
    } catch (error) {
      await fsp.rm(tmp, { force: true }).catch(() => undefined);
      throw error;
    }
  } finally {
    release();
    if (writeChains.get(key) === tail) writeChains.delete(key);
  }
}
