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
import { appUserAgent } from './app-user-agent';
import { legacyMachineIds, machineId, machineName } from './machine-id';
import { bundledRuntimeDirs, diagnosePython, requirePython } from './python-runtime';
import { listAgentProjectSnapshots, publishAgentProjectSnapshot } from './mysql-sync-ipc';
import {
  buildSnapshot,
  flattenSnapshots,
  readRemoteProjects,
  resolveBackupRoot,
  snapshotContentFingerprint,
  writeRemoteSnapshot,
} from '../project-backup/remote-snapshots';
import { createStableChecksum } from '../../shared/data-checksum';
import type {
  CleanPlan,
  CleanTempOptions,
  CleanTempResult,
} from '../../shared/types/clean-plan';
import { normalizeProjectScope, parseCleanPlan, selectCleanPaths } from '../../shared/clean-plan-utils';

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
        'User-Agent': appUserAgent(),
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
    const pythonBin = await requirePython();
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

/**
 * 把本机项目列表发布成快照。
 *
 * 两条通道各写一份，任一条成功就算发布成功：
 * - MySQL：配了数据库同步就能跨机，不依赖共享盘（主通道）
 * - 共享盘：保留给只配了备份目录、没配 MySQL 的用户（回落）
 *
 * 数据源是渲染进程的 IndexedDB 记录（不是扫描器输出的原始 JSON）：
 * 只有表里有用户/AI 起的 custom_name，扫描器输出里没有。
 */
async function publishSnapshot(
  projects: import('../project-backup/remote-snapshots').RemoteSnapshotProjectInput[]
): Promise<{ written: boolean; error?: string }> {
  if (!Array.isArray(projects) || projects.length === 0) {
    return { written: false, error: '没有可写的项目' };
  }

  const deviceId = machineId();
  const deviceName = machineName();
  const snapshot = buildSnapshot({ deviceId, deviceName, projects });
  const errors: string[] = [];
  let written = false;

  // 1. MySQL（主通道）
  try {
    // 指纹只算项目内容：scannedAt 每次发布都是新时间、deviceName 改计算机名就变，
    // 算进去等于永远不命中「内容没变」，每次打开页面都整行重写 26KB payload。
    // 设备名变化由 repository 侧单独 UPDATE，扫描时间随内容一起走。
    const contentHash = createStableChecksum(snapshotContentFingerprint(snapshot));
    const res = await publishAgentProjectSnapshot({
      deviceId,
      deviceName,
      scannedAt: snapshot.scannedAt,
      payload: JSON.stringify(snapshot),
      contentHash,
    });
    if (res.success) {
      written = true;
    } else if (res.errorCode !== 'config') {
      // 没配 MySQL 是正常状态，不算失败，交给共享盘
      errors.push(`MySQL：${res.error || '写入失败'}`);
    }
  } catch (error) {
    errors.push(`MySQL：${error instanceof Error ? error.message : String(error)}`);
  }

  // 2. 共享盘（回落通道）
  try {
    const backupRoot = await resolveBackupRoot();
    if (backupRoot) {
      const res = await writeRemoteSnapshot({ backupRoot, deviceId, deviceName, projects });
      if (res.written) {
        written = true;
      } else if (res.error) {
        errors.push(`共享盘：${res.error}`);
      }
    }
  } catch (error) {
    errors.push(`共享盘：${error instanceof Error ? error.message : String(error)}`);
  }

  return written ? { written } : { written: false, error: errors.join('；') || '没有可用的跨机通道' };
}

function parseSummary(stdout: string): { stdout: string; lines: string[] } {
  return {
    stdout,
    lines: stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean),
  };
}

// ─── 注册 ───────────────────────────────────────────────────────────────────

/**
 * 跑 `clean-temp --json`，把扫描器的结构化计划解析出来。
 *
 * `projectPaths` 是项目范围：界面勾选了项目时只处理这几个，省略则处理全部已扫描项目。
 * 注意它与执行阶段的「要删哪些目录」是两件事——后者由 selectCleanPaths 做白名单校验。
 *
 * 扫描器在 json 模式下保证 stdout 只有一段 JSON；这里仍按首尾大括号截取，
 * 以防 Python 侧某个 warning 漏到 stdout（stderr 已被 runScanner 单独处理）。
 */
async function runCleanPlan(projectPaths?: string[]): Promise<CleanPlan> {
  const scope = normalizeProjectScope(projectPaths);
  const args = ['clean-temp', '--json'];
  for (const projectPath of scope) {
    args.push('--only', projectPath);
  }
  const stdout = await runScanner(args);
  return parseCleanPlan(stdout);
}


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
        await fsp.rm(tmp, { recursive: true, force: true }).catch(() => undefined);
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

  // Agent 项目：把本机项目列表（含用户/AI 起的显示名）写到自己那份共享盘快照。
  // 由渲染进程在扫描入库后、改名后调用——那里才有 custom_name。
  ipcMain.handle(
    'agent-projects:publishSnapshot',
    async (_e, projects?: import('../project-backup/remote-snapshots').RemoteSnapshotProjectInput[]) =>
      publishSnapshot(Array.isArray(projects) ? projects : [])
  );

  // Agent 项目：读取其它机器的扫描快照（只读，不含本机）
  // MySQL 优先（配了同步就能跨机），没有数据再回落共享盘（只配了备份目录的用户）
  ipcMain.handle('agent-projects:remoteList', async () => {
    const selfDeviceId = machineId();
    const legacyIds = legacyMachineIds();
    const excluded = [selfDeviceId, ...legacyIds];

    try {
      const res = await listAgentProjectSnapshots(excluded);
      if (res.success && res.snapshots && res.snapshots.length > 0) {
        const parsed: unknown[] = [];
        for (const row of res.snapshots) {
          try {
            const snapshot = JSON.parse(row.payload);
            if (!snapshot || typeof snapshot !== 'object') continue;
            // 以库里的设备标识为准，避免 payload 里写着旧 ID
            parsed.push({
              ...snapshot,
              deviceId: row.deviceId,
              deviceName: row.deviceName || (snapshot as { deviceName?: string }).deviceName,
              scannedAt: row.scannedAt || (snapshot as { scannedAt?: string }).scannedAt,
            });
          } catch {
            /* 坏 payload 跳过 */
          }
        }
        const fromDb = flattenSnapshots(parsed, excluded);
        if (fromDb.projects.length > 0) return fromDb;
      }
    } catch (error) {
      console.warn('[remoteList] 读取 MySQL 快照失败，回落共享盘：', error);
    }

    const backupRoot = await resolveBackupRoot();
    return readRemoteProjects({ backupRoot, selfDeviceId, excludeDeviceIds: legacyIds });
  });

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

  // Agent 项目：构建清理计划 / 执行清理（执行走系统回收站，可还原）
  ipcMain.handle(
    'agent-projects:cleanTemp',
    async (_e, options?: CleanTempOptions): Promise<CleanTempResult> => {
      // 计划与执行必须用同一个项目范围：执行时再全量扫一遍既慢，也可能把
      // 范围外项目的新计划混进来（虽然会被 paths 白名单挡住，但用户看到
      // 的「N 项未处理」会莫名其妙）。
      const plan = await runCleanPlan(options?.projectPaths);

      if (!options?.yes) {
        return { plan, trashed: [], failed: [], freedBytes: 0 };
      }
      if (plan.error) {
        throw new Error(plan.message || '无法构建清理计划');
      }

      // 以本次重扫的计划为准：渲染层传来的路径必须仍在计划里。
      // 一是防注入（渲染进程被攻破也不能删任意路径），二是防 TOCTOU
      // （计划生成到执行之间目录被替换成别的）。
      const selection = selectCleanPaths(plan, options.paths ?? [], !!options.includeRisky);

      const trashed: string[] = [];
      const failed: { path: string; error: string }[] = selection.rejected.map((item) => ({
        path: item.path,
        error: item.error,
      }));
      let freedBytes = 0;

      for (const item of selection.allowed) {
        try {
          // 进系统回收站，用户随时可以还原
          await shell.trashItem(item.path);
          trashed.push(item.path);
          freedBytes += item.size;
        } catch (error) {
          failed.push({
            path: item.path,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }

      return { plan: null, trashed, failed, freedBytes };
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
      const pythonBin = await requirePython();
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
    const pythonBin = await requirePython();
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
  // force=true 时跳过缓存重新探测（界面「重新检测」按钮用）。
  ipcMain.handle('agent-projects:checkEnv', async (_event, options?: { force?: boolean }) => {
    const script = resolveScannerScript();
    const scriptExists = Boolean(script) && fs.existsSync(script);
    const diagnosis = await diagnosePython({ force: options?.force === true });
    return {
      scriptExists,
      scriptPath: script,
      pythonVersion: diagnosis.version,
      pythonBin: diagnosis.bin,
      attempts: diagnosis.attempts,
      bundledDirs: bundledRuntimeDirs(),
    };
  });

  void fsp; // 保留引用，避免未使用告警
}
