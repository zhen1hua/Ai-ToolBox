// @vitest-environment node

/**
 * 回归：随包 Python 运行时必须能被找到。
 *
 * 曾经的线上表现：界面提示「找不到 Python 运行时，请安装 Python 3 并加入 PATH」，
 * 但安装包里明明带着 python-runtime —— 探测只在 `app.isPackaged` 时才看随包目录，
 * 且只认 process.resourcesPath 一个落点；开发态、便携版自定义安装目录全部漏掉。
 * 这里锁死「候选顺序」与「随包优先于系统」两条不变式。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getAppPath: () => process.cwd() } }));

const { bundledRuntimeDirs, pythonCandidates, diagnosePython, requirePython, resetPythonCache } = await import(
  '../../src/main/electron/python-runtime'
);

let tmp: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'py-rt-'));
  resetPythonCache();
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
  delete process.env.PYTHON;
});

function makeRuntime(dir: string): string {
  const runtime = path.join(dir, 'python-runtime');
  fs.mkdirSync(runtime, { recursive: true });
  const exe = process.platform === 'win32' ? 'python.exe' : path.join('bin', 'python3');
  const full = path.join(runtime, exe);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, '');
  return runtime;
}

describe('pythonCandidates', () => {
  it('随包运行时排在系统 python 之前', () => {
    const runtime = makeRuntime(tmp);
    Object.defineProperty(process, 'resourcesPath', { value: tmp, configurable: true });

    const candidates = pythonCandidates();
    const bundledExe = path.join(runtime, process.platform === 'win32' ? 'python.exe' : path.join('bin', 'python3'));
    expect(candidates).toContain(bundledExe);
    // 随包必须在裸 'python' / 'py' 之前：本机没装 Python 也能跑扫描器
    const bundledIndex = candidates.indexOf(bundledExe);
    const plainPythonIndex = candidates.indexOf(process.platform === 'win32' ? 'python' : 'python3');
    if (plainPythonIndex >= 0) expect(bundledIndex).toBeLessThan(plainPythonIndex);
  });

  it('PYTHON 环境变量优先级最高，且候选不重复', () => {
    makeRuntime(tmp);
    Object.defineProperty(process, 'resourcesPath', { value: tmp, configurable: true });
    process.env.PYTHON = '/custom/python';

    const candidates = pythonCandidates();
    expect(candidates[0]).toBe('/custom/python');
    expect(new Set(candidates).size).toBe(candidates.length);
  });

  it('没有随包目录时只留系统候选', () => {
    Object.defineProperty(process, 'resourcesPath', { value: path.join(tmp, 'nope'), configurable: true });
    const candidates = pythonCandidates();
    expect(candidates.every((c) => !c.startsWith(tmp))).toBe(true);
    expect(candidates.length).toBeGreaterThan(0);
  });
});

describe('diagnosePython', () => {
  it('第一个候选失败时继续试下一个，并记录失败原因', async () => {
    const tried: string[] = [];
    const diagnosis = await diagnosePython({
      force: true,
      probe: async (bin) => {
        tried.push(bin);
        if (tried.length === 1) throw Object.assign(new Error('access denied'), { code: 'EACCES' });
        return 'Python 3.11.9';
      }
    });

    expect(diagnosis.ok).toBe(true);
    expect(diagnosis.version).toBe('Python 3.11.9');
    expect(diagnosis.attempts).toHaveLength(2);
    expect(diagnosis.attempts[0].ok).toBe(false);
    expect(diagnosis.attempts[0].detail).toContain('access denied');
    expect(diagnosis.bin).toBe(tried[1]);
  });

  it('应用商店假别名（没有版本输出）不算可用', async () => {
    const diagnosis = await diagnosePython({ force: true, probe: async () => '' });
    expect(diagnosis.ok).toBe(false);
    expect(diagnosis.attempts.every((a) => !a.ok)).toBe(true);
    expect(diagnosis.attempts[0].detail).toContain('没有输出版本号');
  });

  it('全部失败时异常里带出每个候选的失败原因', async () => {
    await expect(
      requirePython(async () => {
        throw Object.assign(new Error('文件不存在'), { code: 'ENOENT' });
      })
    ).rejects.toThrow(/已尝试：.*文件不存在/);
  });
});
