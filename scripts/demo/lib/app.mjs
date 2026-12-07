// 演示脚本的公共设施：找应用、起应用（带调试端口）、通过 CDP 在页面里执行代码、关应用。
//
// 两个必踩的坑，已经在这里处理掉：
// 1. 本机 shell 可能带着 ELECTRON_RUN_AS_NODE=1，这会让打包后的 exe 被当成纯 Node 跑，
//    表现是任何参数都报 "bad option" 并立刻退出。启动前必须把这个变量摘掉。
// 2. 中文路径 / 中文进程名通过命令行传给 PowerShell 会被转码弄乱，
//    所以给 PowerShell 的脚本一律用 -EncodedCommand（UTF-16LE base64）传，不经过命令行编码。

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const PROJECT_ROOT = path.resolve(HERE, '..', '..', '..');

export const APP_EXE_NAME = '小马过河Ai-ToolBox.exe';

/** 找应用可执行文件：环境变量优先，其次本地打包产物，最后已安装位置 */
export function resolveAppExe() {
  const candidates = [
    process.env.XIAOMA_DEMO_APP,
    path.join(PROJECT_ROOT, 'dist', 'win-unpacked', APP_EXE_NAME),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', '小马过河Ai-ToolBox', APP_EXE_NAME),
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, '小马过河Ai-ToolBox', APP_EXE_NAME),
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function runPowerShell(script) {
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
    encoding: 'utf8',
    windowsHide: true,
  });
  return { stdout: (result.stdout || '').trim(), status: result.status, stderr: (result.stderr || '').trim() };
}

const psQuote = (value) => `'${String(value).replace(/'/g, "''")}'`;

/** 列出正在跑的应用进程（按可执行文件完整路径精确匹配） */
export function listAppProcesses(exePath) {
  const { stdout } = runPowerShell(
    `$target = ${psQuote(exePath)}; ` +
    'Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath -ieq $target } ' +
    '| ForEach-Object { $_.ProcessId }',
  );
  return stdout.split(/\s+/).filter((line) => /^\d+$/.test(line)).map(Number);
}

/**
 * 尝试让正在运行的应用自己退出（等价于点窗口的关闭按钮），
 * 返回是否全部退出。force=true 时最后会强杀。
 */
export function closeApp(exePath, { force = false, log = () => {} } = {}) {
  let pids = listAppProcesses(exePath);
  if (!pids.length) return true;

  log(`发现 ${pids.length} 个正在运行的应用进程（${pids.join(', ')}），先让它自己退出…`);
  runPowerShell(
    `foreach ($procId in @(${pids.join(',')})) { ` +
    '$p = Get-Process -Id $procId -ErrorAction SilentlyContinue; ' +
    'if ($p) { [void]$p.CloseMainWindow() } }',
  );

  for (let i = 0; i < 10; i += 1) {
    sleepSync(600);
    pids = listAppProcesses(exePath);
    if (!pids.length) return true;
  }

  if (force) {
    log(`应用没有自己退出（可能设置成最小化到托盘），按 --force 直接结束进程：${pids.join(', ')}`);
    runPowerShell(`foreach ($procId in @(${pids.join(',')})) { Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue }`);
    sleepSync(1200);
    return listAppProcesses(exePath).length === 0;
  }

  return false;
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** 找一个当前空闲的本地端口给调试用 */
export function pickFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

/**
 * 启动应用；debugPort 有值时顺带开调试端口。
 *
 * noSandbox：调试实例一律带 --no-sandbox。某些机器（包括本机）首次用新配置目录启动时，
 * 渲染进程会被沙箱拦下（应用日志 reason=crashed exitCode=5），应用于是写降级标记再重启一次，
 * 调试连接就被打断了。开发脚本 scripts/dev-server.js 也是这么起的，这里保持一致。
 */
export function launchApp({ exePath, debugPort, profileDir, noSandbox = Boolean(debugPort) }) {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ELECTRON_ENABLE_LOGGING;
  const args = [];
  if (profileDir) args.push(`--user-data-dir=${profileDir}`);
  if (noSandbox) args.push('--no-sandbox');
  if (debugPort) args.push(`--remote-debugging-port=${debugPort}`);
  const child = spawn(exePath, args, { stdio: 'ignore', env, windowsHide: false });
  child.unref();
  return child;
}

/** 关掉我们启动的那个实例（连同它的渲染进程、GPU 子进程） */
export function killTree(pid) {
  if (!pid) return;
  spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
}

/**
 * 关掉这个可执行文件的所有进程。
 * 应用在降级重启时会换一个新进程（不再是我们的子进程），所以收尾必须按可执行文件路径来清。
 */
export function killAll(exePath) {
  const pids = listAppProcesses(exePath);
  for (const pid of pids) killTree(pid);
  return pids.length;
}

function fetchJson(port, route) {
  return new Promise((resolve, reject) => {
    const request = http.get({ host: '127.0.0.1', port, path: route, timeout: 2000 }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => (body += chunk));
      response.on('end', () => {
        try {
          resolve(JSON.parse(body));
        } catch (error) {
          reject(error);
        }
      });
    });
    request.on('timeout', () => request.destroy(new Error('timeout')));
    request.on('error', reject);
  });
}

/** 等应用把渲染进程的页面开出来，返回该页面的调试信息 */
export async function waitForPage(port, { timeoutMs = 60000, onTick } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const targets = await fetchJson(port, '/json');
      const page = targets.find((target) => target.type === 'page' && target.webSocketDebuggerUrl);
      if (page) return page;
    } catch (error) {
      // 应用还在启动，继续等
    }
    if (onTick) onTick();
    await new Promise((resolve) => setTimeout(resolve, 700));
  }
  throw new Error(`等了 ${Math.round(timeoutMs / 1000)} 秒也没等到应用窗口，可能启动失败（可加 --no-open 看错误日志）`);
}

/** 极简 CDP 客户端：只用到 Runtime.evaluate */
export async function connectCdp(wsUrl) {
  const WebSocketImpl = globalThis.WebSocket || (await import('ws')).default;
  const socket = new WebSocketImpl(wsUrl);
  const pending = new Map();
  let nextId = 0;

  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', () => reject(new Error('连不上调试端口')), { once: true });
  });

  socket.addEventListener('message', (event) => {
    let message;
    try {
      message = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data));
    } catch (error) {
      return;
    }
    if (message.id && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(message.error.message || '调试通道报错'));
      else resolve(message.result);
    }
  });

  const send = (method, params = {}) => new Promise((resolve, reject) => {
    nextId += 1;
    pending.set(nextId, { resolve, reject });
    socket.send(JSON.stringify({ id: nextId, method, params }));
  });

  await send('Runtime.enable');

  return {
    send,
    async evaluate(expression, { timeoutMs = 120000 } = {}) {
      const result = await send('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true,
        timeout: timeoutMs,
      });
      if (result.exceptionDetails) {
        const detail = result.exceptionDetails;
        const message = detail.exception?.description || detail.text || '页面内执行出错';
        throw new Error(message);
      }
      return result.result?.value;
    },
    close() {
      try {
        socket.close();
      } catch (error) {
        // 忽略
      }
    },
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 等一个「能真正执行代码」的页面连上。
 * 应用刚启动时窗口可能还在初始化，甚至因为降级而换过一次进程，所以这里反复连、连上就先试跑一句，
 * 成功才算真的就绪。
 */
export async function openStableSession(port, { timeoutMs = 90000, onTick } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    let cdp = null;
    try {
      const page = await waitForPage(port, { timeoutMs: 6000 });
      cdp = await connectCdp(page.webSocketDebuggerUrl);
      await cdp.evaluate('document.readyState', { timeoutMs: 8000 });
      return cdp;
    } catch (error) {
      lastError = error;
      if (cdp) cdp.close();
    }
    if (onTick) onTick();
    await sleep(1500);
  }
  throw lastError || new Error('没能连上应用窗口');
}

/** 把 lib/page-*.js 的内容包成一次调用表达式，payload 以 JSON 字面量注入 */export function composeExpression(scriptFile, call) {
  const source = fs.readFileSync(scriptFile, 'utf8');
  return `(async () => {\n${source}\nreturn await ${call};\n})()\n//# sourceURL=${path.basename(scriptFile)}`;
}

/** JSON 直接塞进表达式时，行分隔符要转义，否则会被当成换行把语法打断 */
export function toJsLiteral(value) {
  return JSON.stringify(value).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}
