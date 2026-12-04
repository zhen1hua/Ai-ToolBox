/**
 * Python 运行时探测（扫描器 / 技能脚本共用）。
 *
 * 为什么单独一个模块：打包后的「随包 Python」可能落在几个不同位置——
 * 安装版在 <安装目录>/resources，便携版在临时解压目录，开发态在项目 resources，
 * 而 app.isPackaged 为 false 时旧实现完全不去看随包运行时，只能靠系统 PATH。
 * 这里把所有可能落点都当候选，命中即用；都不行时把「试过哪些、各自为什么失败」
 * 一起返回，界面才能给出可操作的提示，而不是笼统让人去装 Python。
 */

import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'

import { app } from 'electron'

const execFileAsync = promisify(execFile)

/** 随包运行时里 python 可执行文件的相对位置（Windows 是根目录，类 Unix 在 bin/）。 */
function runtimeExe(relDir: string): string {
  return process.platform === 'win32'
    ? path.join(relDir, 'python.exe')
    : path.join(relDir, 'bin', 'python3')
}

/**
 * 随包运行时的候选目录（去重、只保留绝对路径）。
 * 依次覆盖：真实 resourcesPath → exe 同级 resources（便携版/自定义安装）→
 * app.getAppPath() → 开发态 cwd → 开发态 dist/win-unpacked。
 */
export function bundledRuntimeDirs(): string[] {
  const dirs: string[] = []
  const push = (dir: string | undefined | null): void => {
    if (!dir) return
    const normalized = path.resolve(dir)
    if (!path.isAbsolute(normalized)) return
    if (!dirs.includes(normalized)) dirs.push(normalized)
  }

  push(process.resourcesPath ? path.join(process.resourcesPath, 'python-runtime') : '')
  push(path.join(path.dirname(process.execPath ?? ''), 'resources', 'python-runtime'))
  try {
    push(path.join(app.getAppPath(), 'resources', 'python-runtime'))
  } catch {
    /* app 未就绪时忽略 */
  }
  push(path.join(process.cwd(), 'resources', 'python-runtime'))
  push(path.join(process.cwd(), 'dist', 'win-unpacked', 'resources', 'python-runtime'))
  return dirs.filter((dir) => {
    try {
      return fs.existsSync(runtimeExe(dir))
    } catch {
      return false
    }
  })
}

/** 候选可执行文件，按优先级：环境变量 > 随包 > 系统 PATH。 */
export function pythonCandidates(): string[] {
  const out: string[] = []
  if (process.env.PYTHON) out.push(process.env.PYTHON)
  for (const dir of bundledRuntimeDirs()) out.push(runtimeExe(dir))
  if (process.platform === 'win32') {
    // 'py' 是官方安装器的启动器，很多机器只装了它而 python 不在 PATH 上。
    out.push('python', 'py')
  } else {
    out.push('python3', 'python')
  }
  return [...new Set(out)]
}

/** 探测子进程的环境：宿主 PYTHONHOME/PYTHONPATH 会污染随包 embeddable 运行时。 */
function probeEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, PYTHONIOENCODING: 'utf-8' }
  delete env.PYTHONHOME
  delete env.PYTHONPATH
  return env
}

export interface PythonAttempt {
  bin: string
  ok: boolean
  /** 成功时是版本号（Python 3.11.9），失败时是原因。 */
  detail: string
}

export interface PythonDiagnosis {
  ok: boolean
  /** 可用的解释器路径（失败时为空串）。 */
  bin: string
  /** 版本号文案（"Python 3.11.9"），失败时为空串。 */
  version: string
  /** 每个候选的探测结果，界面用来解释「为什么没有」。 */
  attempts: PythonAttempt[]
}

/** 探测单个候选的版本号；失败时抛错（错误信息会写进诊断）。 */
export type VersionProbe = (bin: string) => Promise<string>

const defaultProbe: VersionProbe = async (bin) => {
  const r = await execFileAsync(bin, ['--version'], {
    // 首次运行随包解释器时，杀软常先把 exe 扫一遍，10 秒会不够用
    // （实测冷启动超时后连续几次探测都失败，用户看到「未就绪」）。
    timeout: 20_000,
    windowsHide: true,
    env: probeEnv(),
    // 随包 embeddable 用 python311._pth 定位标准库，cwd 放在它自己目录最稳。
    cwd: path.isAbsolute(bin) ? path.dirname(bin) : undefined
  })
  return (r.stdout || r.stderr || '').trim()
}

/** 正例缓存 5 分钟，反例只缓存 5 秒：刚解压/刚装好的运行时被杀软临时锁住时能自己恢复。 */
const POSITIVE_TTL_MS = 5 * 60_000
const NEGATIVE_TTL_MS = 5_000
let cache: { at: number; result: PythonDiagnosis } | null = null

/** 逐个试候选，返回完整诊断（不会抛异常）。 */
export async function diagnosePython(
  options: { force?: boolean; probe?: VersionProbe } = {}
): Promise<PythonDiagnosis> {
  const ttl = cache ? (cache.result.ok ? POSITIVE_TTL_MS : NEGATIVE_TTL_MS) : 0
  if (cache && !options.force && Date.now() - cache.at < ttl) return cache.result

  const probe = options.probe ?? defaultProbe
  const attempts: PythonAttempt[] = []
  for (const candidate of pythonCandidates()) {
    try {
      const text = await probe(candidate)
      // 必须 Python 3.x：过滤微软商店的 python.exe 假别名（无版本输出）。
      if (/^Python 3\./.test(text)) {
        attempts.push({ bin: candidate, ok: true, detail: text })
        const result: PythonDiagnosis = { ok: true, bin: candidate, version: text, attempts }
        cache = { at: Date.now(), result }
        return result
      }
      attempts.push({
        bin: candidate,
        ok: false,
        detail: text === '' ? '没有输出版本号（可能是应用商店别名）' : `不是 Python 3：${text.slice(0, 80)}`
      })
    } catch (error) {
      // 只写 err.message 时，很多失败会退化成「Command failed: …」一句话，
      // 看不出到底是权限、超时还是退出码；把关键字段拼出来，界面才有诊断价值。
      const err = error as NodeJS.ErrnoException & {
        signal?: string
        killed?: boolean
        stdout?: string
        stderr?: string
      }
      const parts = [
        err.code ? `code=${err.code}` : '',
        err.signal ? `signal=${err.signal}` : '',
        err.killed ? 'killed' : '',
        (err.stderr ?? '').trim(),
        (err.stdout ?? '').trim(),
        err.message
      ].filter(Boolean)
      attempts.push({
        bin: candidate,
        ok: false,
        detail: err.code === 'ENOENT' ? '文件不存在' : parts.join(' | ').slice(0, 200)
      })
    }
  }

  const result: PythonDiagnosis = { ok: false, bin: '', version: '', attempts }
  cache = { at: Date.now(), result }
  return result
}

/** 取可用的解释器路径；不可用时抛出带全部候选原因的异常。 */
export async function requirePython(probe?: VersionProbe): Promise<string> {
  const diagnosis = await diagnosePython(probe ? { probe } : {})
  if (diagnosis.ok) return diagnosis.bin
  const reasons = diagnosis.attempts.map((a) => `${a.bin}（${a.detail}）`).join('；')
  throw new Error(`Python 运行时不可用。已尝试：${reasons || '无候选'}`)
}

/** 测试用：清空探测缓存。 */
export function resetPythonCache(): void {
  cache = null
}
