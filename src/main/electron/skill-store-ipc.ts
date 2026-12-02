/**
 * 技能商店 + Agent 项目 IPC（主进程）
 *
 * 包含：
 * - skill-store:fetchRemoteContent  代理远端 SKILL.md / index.json 拉取（绕 CORS）
 * - agent-projects:*                Python 扫描器（agent_scanner.py）完整能力：
 *                                   扫描 / 列表 / 打开 / 清空空项目 / 清理临时 / AI 简介 / 读取上下文
 *
 * 扫描器随应用分发在 resources/agent-scanner/，与源项目行为一致。
 */
import { app, ipcMain, shell } from 'electron';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

// ─── 远端内容拉取（技能商店）────────────────────────────────────────────────

const ALLOWED_REMOTE_HOSTS = [
  'github.com',
  'raw.githubusercontent.com',
  'api.github.com',
  'gitee.com',
  'gitlab.com',
  'codeload.github.com',
  'skills.sh',
  'www.skills.sh',
];

function assertAllowedUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('无效的 URL');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error('仅支持 http/https');
  }
  if (!ALLOWED_REMOTE_HOSTS.includes(url.hostname)) {
    throw new Error(`不支持的域名：${url.hostname}`);
  }
  return url;
}

async function fetchRemoteContent(raw: string): Promise<string> {
  const url = assertAllowedUrl(raw);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);
  try {
    const resp = await fetch(url.toString(), {
      signal: controller.signal,
      headers: {
        'User-Agent': '小马过河Ai-ToolBox/1.0',
        Accept: 'text/plain, application/json, */*',
      },
    });
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}：${url.pathname}`);
    }
    return await resp.text();
  } catch (e) {
    if (e instanceof Error && e.name === 'AbortError') {
      throw new Error('请求超时（20 秒）');
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

// ─── Python 扫描器路径与运行环境 ────────────────────────────────────────────

/** 定位 agent_scanner.py：打包后在 resources，开发时在项目根 resources/ */
function resolveScannerScript(): string {
  const candidates = [
    process.env.AGENT_SCANNER_PY,
    path.join(process.resourcesPath ?? '', 'agent-scanner', 'agent_scanner.py'),
    path.join(String(app.getAppPath() ?? ''), 'resources', 'agent-scanner', 'agent_scanner.py'),
    path.join(process.cwd(), 'resources', 'agent-scanner', 'agent_scanner.py'),
  ].filter((p): p is string => Boolean(p));

  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      /* 继续 */
    }
  }
  return candidates[candidates.length - 1] ?? '';
}

/** 列出候选 Python 运行时（按优先级）：环境变量 > 随包 embeddable > 系统 python / py 启动器。 */
function pythonCandidates(): string[] {
  const out: string[] = [];
  if (process.env.PYTHON) out.push(process.env.PYTHON);
  if (app.isPackaged) {
    out.push(path.join(process.resourcesPath ?? '', 'python-runtime', 'python.exe'));
  }
  if (process.platform === 'win32') {
    // 'py' 是官方安装器的启动器，很多机器只装了它而 python 不在 PATH 上
    out.push('python', 'py');
  } else {
    out.push('python3', 'python');
  }
  return [...new Set(out)];
}

/** 探测并缓存可用的 Python 运行时（null 表示当前没有，60 秒后允许重试）。 */
let pythonCache: { value: string | null; probedAt: number } | null = null;

async function pickPython(): Promise<string> {
  if (pythonCache && pythonCache.value) return pythonCache.value;
  if (pythonCache && Date.now() - pythonCache.probedAt < 60_000) {
    throw new Error('找不到可用的 Python 3 运行时（已尝试所有候选，稍后自动重试）');
  }
  const tried: string[] = [];
  for (const candidate of pythonCandidates()) {
    tried.push(candidate);
    try {
      const r = await execFileAsync(candidate, ['--version'], {
        timeout: 10_000,
        windowsHide: true
      });
      const text = (r.stdout || r.stderr || '').trim();
      // 必须 Python 3.x：过滤微软商店的 python.exe 假别名（无版本输出）
      if (/^Python 3\./.test(text)) {
        pythonCache = { value: candidate, probedAt: Date.now() };
        return candidate;
      }
    } catch {
      /* 试下一个候选 */
    }
  }
  pythonCache = { value: null, probedAt: Date.now() };
  throw new Error(`找不到可用的 Python 3 运行时（已尝试：${tried.join(', ')}）`);
}

/** 扫描结果输出目录 */
function getScannerOutputDir(): string {
  const dir = app.isPackaged
    ? path.join(app.getPath('userData'), 'agent-scanner')
    : path.join(path.dirname(resolveScannerScript() || process.cwd()));
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {
    /* 忽略 */
  }
  return dir;
}

function getScannerEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  // Windows 下 Python 默认 GBK 输出会导致中文乱码
  env.PYTHONIOENCODING = 'utf-8';
  env.AGENT_SCANNER_OUTPUT_DIR = getScannerOutputDir();
  // 保护应用自身与运行目录：清理临时文件时，位于这些路径下的任何目录都不碰。
  // 防止扫描器把本应用(或其它运行中的宿主)当成普通项目，误删其 node_modules 导致无法启动。
  env.AGENT_SCANNER_PROTECT_PATHS = [
    app.getAppPath(),
    process.cwd(),
  ].filter(Boolean).join(path.delimiter);
  // 随包可执行文件（Everything / disk-usage）
  if (app.isPackaged) {
    const base = path.join(process.resourcesPath ?? '', 'agent-scanner');
    env.AGENT_SCANNER_ES = path.join(base, 'bin', 'es.exe');
    env.AGENT_SCANNER_DISKUSAGE = path.join(base, 'bin', 'disk-usage.exe');
    env.AGENT_SCANNER_EVERYTHING = path.join(
      process.resourcesPath ?? '',
      'everything',
      'everything.exe'
    );
    // 宿主 Python 环境变量会污染随包 embeddable 运行时
    delete env.PYTHONHOME;
    delete env.PYTHONPATH;
  }
  return { ...env, ...extra };
}

async function runScanner(
  args: string[],
  timeout = 600_000,
  extraEnv: Record<string, string> = {}
): Promise<string> {
  const script = resolveScannerScript();
  if (!script || !fs.existsSync(script)) {
    throw new Error(
      `找不到 agent_scanner.py（预期位置：resources/agent-scanner/agent_scanner.py）`
    );
  }
  try {
    const pythonBin = await pickPython();
    const result = await execFileAsync(pythonBin, [script, ...args], {
      timeout,
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true,
      env: getScannerEnv(extraEnv),
    });
    const stderr = result.stderr?.trim();
    if (stderr) {
      console.warn('[agent-scanner] stderr:', stderr.slice(-2000));
    }
    return result.stdout ?? '';
  } catch (error) {
    const err = error as NodeJS.ErrnoException & { stdout?: string; stderr?: string };
    const detail = [err.stderr?.trim(), err.stdout?.trim()].filter(Boolean).join('\n').slice(-3000);
    const reason =
      err.code === 'ENOENT'
        ? '找不到 Python 运行时。请安装 Python 3 并加入 PATH，或设置 PYTHON 环境变量指向 python.exe'
        : `扫描器执行失败（${err.code ?? '非零退出码'}）`;
    throw new Error(detail ? `${reason}\n${detail}` : reason);
  }
}

/** 读取扫描结果 JSON */
function readProjectsResult(): unknown[] {
  const jsonPath = path.join(getScannerOutputDir(), 'agent_projects.json');
  try {
    const data = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

function parseSummary(stdout: string): { stdout: string; lines: string[] } {
  return {
    stdout,
    lines: stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean),
  };
}

// ─── 注册 ───────────────────────────────────────────────────────────────────


// ─── 新建技能：手动创建 / Git 安装 ──────────────────────────────────────────
function skillsRoot(): string {
  const home = app.getPath('home');
  return path.join(home, '.workbuddy', 'skills');
}

function safeSkillDir(name: string): string {
  const cleaned = String(name || '').replace(/[^a-zA-Z0-9_\-\u4e00-\u9fa5]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'skill';
  return cleaned;
}

function buildSkillMarkdown(name: string, description: string, body: string): string {
  const desc = String(description || name || '小马过河Ai-ToolBox 技能').replace(/[\r\n]+/g, ' ').slice(0, 200);
  const content = String(body || '').trim() || `Describe what this skill does and how to use it.\n`;
  return `---\nname: ${safeSkillDir(name)}\ndescription: ${desc}\n---\n\n# ${name}\n\n${content}\n`;
}

function parseGitRepoUrl(raw: string): { owner: string; repo: string; host: string } | null {
  try {
    const u = new URL(raw.trim().replace(/\.git$/, ''));
    const parts = u.pathname.split('/').filter(Boolean);
    if (parts.length < 2) return null;
    return { owner: parts[0], repo: parts[1], host: u.hostname };
  } catch {
    return null;
  }
}

export function registerSkillStoreIpcHandlers(): void {

  // 新建技能：手动创建（写 SKILL.md 落盘）
  ipcMain.handle(
    'skill:createManual',
    async (_e, payload?: { name?: string; description?: string; content?: string }) => {
      const name = String(payload?.name || '').trim();
      if (!name) throw new Error('请填写技能名称');
      const dirName = safeSkillDir(name);
      const target = path.join(skillsRoot(), dirName);
      await fsp.mkdir(target, { recursive: true });
      const file = path.join(target, 'SKILL.md');
      await fsp.writeFile(file, buildSkillMarkdown(name, String(payload?.description || ''), String(payload?.content || '')), 'utf8');
      return { dir: target, slug: dirName, name };
    }
  );

  // 新建技能：从 Git 仓库安装（git clone --depth 1 → 复制 SKILL.md）
  ipcMain.handle(
    'skill:installFromGit',
    async (_e, payload?: { url?: string }) => {
      const url = String(payload?.url || '').trim();
      const parsed = parseGitRepoUrl(url);
      if (!parsed) throw new Error('请输入有效的 GitHub / Gitee / GitLab 仓库地址');
      if (!['github.com', 'gitee.com', 'gitlab.com'].includes(parsed.host)) {
        throw new Error(`暂不支持该 Git 托管平台：${parsed.host}`);
      }
      const tmp = path.join(app.getPath('temp'), `xiaoma-guohe-skill-${Date.now()}`);
      const dirName = safeSkillDir(`${parsed.owner}-${parsed.repo}`);
      const target = path.join(skillsRoot(), dirName);
      try {
        await fsp.mkdir(tmp, { recursive: true });
        await execFileAsync('git', ['clone', '--depth', '1', url, tmp], { timeout: 120_000, maxBuffer: 4 * 1024 * 1024 });
        // 找 SKILL.md（根目录或 skills/ 下）
        const candidates = [
          path.join(tmp, 'SKILL.md'),
          path.join(tmp, 'skill.md'),
          path.join(tmp, 'skills', 'SKILL.md'),
        ];
        let src = '';
        for (const c of candidates) {
          if (fs.existsSync(c)) { src = c; break; }
        }
        if (!src) throw new Error('仓库中未找到 SKILL.md');
        await fsp.mkdir(target, { recursive: true });
        await fsp.copyFile(src, path.join(target, 'SKILL.md'));
        return { dir: target, slug: dirName, name: parsed.repo };
      } finally {
        await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
      }
    }
  );

  // 技能商店：远端内容代理
  ipcMain.handle('skill-store:fetchRemoteContent', async (_e, url: string) => {
    if (typeof url !== 'string' || !url.trim()) throw new Error('无效的 URL');
    return fetchRemoteContent(url);
  });

  // Agent 项目：一键扫描（fingerprint 可选，完整内容签名）
  ipcMain.handle(
    'agent-projects:scan',
    async (_e, options?: { fingerprint?: boolean }) => {
      const args = ['scan'];
      if (options?.fingerprint) args.push('--fingerprint');
      await runScanner(args);
      return readProjectsResult();
    }
  );

  // Agent 项目：读取上次扫描结果（不重扫）
  ipcMain.handle('agent-projects:list', async () => readProjectsResult());

  // Agent 项目：在资源管理器中打开
  ipcMain.handle('agent-projects:open', async (_e, dirPath?: string) => {
    if (typeof dirPath !== 'string' || !dirPath.trim()) {
      throw new Error('缺少项目路径');
    }
    if (!fs.existsSync(dirPath)) {
      return { success: false, error: '项目目录不存在' };
    }
    const err = await shell.openPath(dirPath);
    return { success: !err, error: err || undefined };
  });

  // 兼容旧通道名
  ipcMain.handle('agent-projects:openFolder', async (_e, dirPath: string) => {
    if (fs.existsSync(dirPath)) await shell.openPath(dirPath);
  });


  // Agent 项目：清空空项目（yes=true 才真正删除）
  ipcMain.handle(
    'agent-projects:clearEmpty',
    async (_e, options?: { yes?: boolean }) => {
      const args = ['clear-empty'];
      if (options?.yes) args.push('--yes');
      return parseSummary(await runScanner(args));
    }
  );

  // Agent 项目：清理临时文件
  ipcMain.handle(
    'agent-projects:cleanTemp',
    async (_e, options?: { yes?: boolean }) => {
      const args = ['clean-temp'];
      if (options?.yes) args.push('--yes');
      return parseSummary(await runScanner(args));
    }
  );

  // Agent 项目：只重算现有项目占用大小（清理临时文件后刷新统计）
  // 不重新发现项目、不改动简介/分类，仅刷新 size_bytes 等占用字段。
  ipcMain.handle('agent-projects:recalcSizes', async () => {
    await runScanner(['recalc-sizes']);
    return readProjectsResult();
  });

  // Agent 项目：AI 生成简介（带 AI 配置）
  ipcMain.handle(
    'agent-projects:intro',
    async (
      _e,
      payload?: { projectPath?: string; aiConfig?: { apiUrl?: string; apiKey?: string; model?: string } }
    ) => {
      const projectPath = payload?.projectPath;
      if (typeof projectPath !== 'string' || !projectPath.trim()) {
        throw new Error('缺少项目路径');
      }
      const script = resolveScannerScript();
      const pythonBin = await pickPython();
      const result = await execFileAsync(pythonBin, [script, 'intro', projectPath], {
        timeout: 90_000,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
        env: getScannerEnv({
          AGENT_SCANNER_AI_URL: payload?.aiConfig?.apiUrl ?? '',
          AGENT_SCANNER_AI_KEY: payload?.aiConfig?.apiKey ?? '',
          AGENT_SCANNER_AI_MODEL: payload?.aiConfig?.model ?? '',
        }),
      });
      return parseSummary(result.stdout ?? '');
    }
  );

  // Agent 项目：只取上下文（不调 AI）
  ipcMain.handle('agent-projects:context', async (_e, projectPath?: string) => {
    if (typeof projectPath !== 'string' || !projectPath.trim()) {
      throw new Error('缺少项目路径');
    }
    const script = resolveScannerScript();
    const pythonBin = await pickPython();
    const result = await execFileAsync(
      pythonBin,
      [script, 'intro', projectPath, '--context-only'],
      {
        timeout: 30_000,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
        env: getScannerEnv(),
      }
    );
    const stdout = (result.stdout ?? '').trim();
    try {
      return JSON.parse(stdout) as { name: string; path: string; context: string };
    } catch {
      throw new Error(`读取项目上下文失败：输出不是合法 JSON\n${stdout.slice(-500)}`);
    }
  });

  // 诊断：检查 Python 运行时与扫描器是否就绪
  ipcMain.handle('agent-projects:checkEnv', async () => {
    const script = resolveScannerScript();
    const scriptExists = Boolean(script) && fs.existsSync(script);
    let pythonVersion = '';
    try {
      const pythonBin = await pickPython();
      const r = await execFileAsync(pythonBin, ['--version'], {
        timeout: 10_000,
        windowsHide: true,
      });
      pythonVersion = (r.stdout || r.stderr || '').trim();
    } catch {
      pythonVersion = '';
    }
    return { scriptExists, scriptPath: script, pythonVersion };
  });

  void fsp; // 保留引用，避免未使用告警
}
