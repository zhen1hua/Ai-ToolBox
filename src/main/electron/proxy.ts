/**
 * HTTP 代理探测
 *
 * 更新包和更新检查都要访问 GitHub。国内网络直连通常只有几十 KB/s，
 * 甚至握手就超时；而用户机器上多数已经跑着 Clash / V2Ray 之类的本地代理，
 * 系统代理开关也是开着的。Node 不会自动读系统代理，所以这里自己找：
 *
 * 1. 环境变量（HTTPS_PROXY / HTTP_PROXY / ALL_PROXY，大小写都认）
 * 2. Windows「Internet 选项」里的代理（Clash 等客户端默认写这里）
 *
 * 找到就走 CONNECT 隧道；找不到就照旧直连，绝不因为代理配置有问题把下载卡死。
 */
import { execFile } from 'child_process';
import * as http from 'http';
import * as https from 'https';
import * as net from 'net';
import * as tls from 'tls';

export interface ProxyConfig {
  host: string;
  port: number;
}

/** 连接代理、等隧道建立的上限：代理没起时不要拖着下载一起卡住 */
const PROXY_CONNECT_TIMEOUT_MS = 8000;

let cached: { value: ProxyConfig | null; at: number } | null = null;

/** 没探测到代理时的重试间隔：用户中途打开代理客户端，不必重启应用就能恢复 */
const NULL_RETRY_MS = 60_000;

function parseProxyValue(raw: string): ProxyConfig | null {
  const text = String(raw ?? '').trim();
  if (!text) return null;

  // 系统代理可能是 `http=127.0.0.1:7897;https=127.0.0.1:7897`，优先取 https 那段
  const picked = /https=([^;]+)/i.exec(text)?.[1] ?? /http=([^;]+)/i.exec(text)?.[1] ?? text;

  const withScheme = /^[a-z]+:\/\//i.test(picked) ? picked : `http://${picked}`;
  try {
    const url = new URL(withScheme);
    const port = Number(url.port) || (url.protocol === 'https:' ? 443 : 80);
    if (!url.hostname || !port) return null;
    return { host: url.hostname, port };
  } catch {
    return null;
  }
}

function fromEnv(): ProxyConfig | null {
  const candidates = [
    process.env.HTTPS_PROXY,
    process.env.https_proxy,
    process.env.HTTP_PROXY,
    process.env.http_proxy,
    process.env.ALL_PROXY,
    process.env.all_proxy
  ];
  for (const value of candidates) {
    const parsed = parseProxyValue(value ?? '');
    if (parsed) return parsed;
  }
  return null;
}

/**
 * 读 Windows 系统代理。
 *
 * 优先问 Chromium 自己要用的代理——`session.resolveProxy` 读的就是系统设置
 * （Clash 这类客户端默认就写在那里，PAC 脚本也能正确解析）。拿不到再退回读注册表，
 * 两条路都失败就直连，绝不因为探测失败把下载卡死。
 */
async function fromSystem(targetUrl: string): Promise<ProxyConfig | null> {
  try {
    const { session } = await import('electron');
    const resolved = await session.defaultSession.resolveProxy(targetUrl);
    // 形如 "PROXY 127.0.0.1:7897;DIRECT" 或 "DIRECT" 或 "SOCKS5 127.0.0.1:7890"
    for (const entry of String(resolved ?? '').split(';')) {
      const [kind, hostPort] = entry.trim().split(/\s+/, 2);
      const upper = (kind ?? '').toUpperCase();
      if (!hostPort) continue;
      if (upper === 'PROXY' || upper === 'HTTPS') {
        const parsed = parseProxyValue(hostPort);
        if (parsed) return parsed;
      }
      if (upper === 'SOCKS' || upper === 'SOCKS5') {
        // 只实现了 HTTP 代理，SOCKS 就没法用；如实返回 null 让调用方直连
        return null;
      }
    }
    return null;
  } catch {
    return fromWindowsRegistry();
  }
}
/** 读注册表兜底：resolveProxy 拿不到时（例如非 Electron 环境）再用这条 */
function fromWindowsRegistry(): Promise<ProxyConfig | null> {
  if (process.platform !== 'win32') return Promise.resolve(null);

  const read = (name: string): Promise<string> =>
    new Promise((resolve) => {
      execFile(
        'reg',
        ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings', '/v', name],
        { windowsHide: true, timeout: 4000 },
        (error, stdout) => resolve(error ? '' : String(stdout ?? ''))
      );
    });

  return Promise.all([read('ProxyEnable'), read('ProxyServer')]).then(([enableOut, serverOut]) => {
    const enabled = /ProxyEnable\s+REG_DWORD\s+0x1/i.test(enableOut);
    if (!enabled) return null;
    const value = /ProxyServer\s+REG_SZ\s+(.+)/i.exec(serverOut)?.[1]?.trim() ?? '';
    return parseProxyValue(value);
  });
}

/** 当前要用的代理；找到就缓存，没找到只缓存一小段时间以免代理晚启动后永久直连 */
export async function getSystemProxy(targetUrl = 'https://api.github.com'): Promise<ProxyConfig | null> {
  const now = Date.now();
  if (cached) {
    if (cached.value) return cached.value;
    if (now - cached.at < NULL_RETRY_MS) return null;
  }

  const env = fromEnv();
  const value = env ?? (await fromSystem(targetUrl).catch(() => null));
  cached = { value, at: now };
  return value;
}

/** 让下一次请求重新探测（用户中途开关代理时用） */
export function clearProxyCache(): void {
  cached = null;
}

/** 代理是不是本机地址：本机代理连不上时更要快速失败，别让用户以为死机了 */
export function isLoopbackProxy(proxy: ProxyConfig): boolean {
  return proxy.host === '127.0.0.1' || proxy.host === 'localhost' || proxy.host === '::1';
}

function connectProxy(proxy: ProxyConfig, authority: string): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: proxy.host, port: proxy.port });
    let buffer = '';
    let settled = false;

    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      socket.off('data', onData);
      socket.off('error', onError);
      socket.setTimeout(0);
      if (error) {
        socket.destroy();
        reject(error);
      } else {
        resolve(socket);
      }
    };

    const onData = (chunk: Buffer) => {
      buffer += chunk.toString('latin1');
      if (!buffer.includes('\r\n\r\n')) return;
      const status = Number(/^HTTP\/1\.[01]\s+(\d{3})/.exec(buffer)?.[1]);
      if (status === 200) finish();
      else finish(new Error(`代理拒绝建立隧道：HTTP ${status || '无响应'}`));
    };

    const onError = (error: Error) => finish(error);

    socket.setTimeout(PROXY_CONNECT_TIMEOUT_MS, () => finish(new Error('连接代理超时')));
    socket.on('data', onData);
    socket.on('error', onError);
    socket.once('connect', () => {
      socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\nProxy-Connection: keep-alive\r\n\r\n`);
    });
  });
}

/**
 * 这些目标不该走代理。
 *
 * 本机/内网地址交给代理是错的：代理在另一台机器（或另一个进程）上，它看到的
 * 127.0.0.1 是它自己，请求要么被拒要么一直挂着。NO_PROXY 也要尊重。
 */
function shouldBypassProxy(target: URL): boolean {
  const host = target.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host === '::1' || host === '0.0.0.0') return true;
  if (/^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return true;

  const noProxy = String(process.env.NO_PROXY ?? process.env.no_proxy ?? '');
  return noProxy
    .split(/[,;]/)
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean)
    .some((item) => (item === '*' ? true : host === item || host.endsWith(`.${item.replace(/^\./, '')}`)));
}

export interface CreateRequestOptions {
  headers?: Record<string, string>;
  timeoutMs?: number;
  /**
   * 强制直连。代理出口 IP 被 GitHub 限流（403）或代理本身不可用时，
   * 调用方用它在不走代理的情况下重试一次。
   */
  direct?: boolean;
}

/**
 * GET 没有请求体，必须显式 end()——只挂监听不调用 end()，Node 永远不会把请求行写出去，
 * 调用方只能等到自己的超时，表现成「连不上服务器」。这里统一收口，避免每个调用点各漏一次。
 */
function dispatch(request: http.ClientRequest): http.ClientRequest {
  request.end();
  return request;
}

/**
 * 发起一个 GET 请求，自动经系统代理（如果有）。
 *
 * 返回的 ClientRequest 已经**发出**：https 目标的隧道在这个 Promise 里建好，请求也已
 * 通过 dispatch 落盘。调用方拿到后直接监听 'response' 即可，不要再调用 end()。
 */
export async function createProxyAwareGet(
  rawUrl: string,
  options: CreateRequestOptions = {}
): Promise<http.ClientRequest> {
  const target = new URL(rawUrl);
  const isTls = target.protocol === 'https:';
  const proxy = options.direct || shouldBypassProxy(target) ? null : await getSystemProxy(rawUrl);

  if (proxy) {
    const authority = `${target.hostname}:${target.port || (isTls ? 443 : 80)}`;
    if (isTls) {
      const tunnel = await connectProxy(proxy, authority);
      const secure = tls.connect({ socket: tunnel, servername: target.hostname });
      await new Promise<void>((resolve, reject) => {
        secure.once('secureConnect', () => resolve());
        secure.once('error', reject);
      });

      // 注意：不能写 `agent: false`——那样 Node 会新建一个默认 Agent，
      // 它自己又去连一次 github.com（直连，正是要走代理绕开的路径），于是卡在超时上。
      // 必须给一个 Agent 实例，并把它的 createConnection 换成已经建好的隧道。
      const agent = new https.Agent({ keepAlive: false, maxSockets: 1 });
      agent.createConnection = () => secure;

      return dispatch(https.request(rawUrl, {
        method: 'GET',
        headers: options.headers,
        agent
      }));
    }

    // http 目标走正向代理：请求行里放绝对地址
    return dispatch(http.request({
      host: proxy.host,
      port: proxy.port,
      method: 'GET',
      path: rawUrl,
      headers: options.headers
    }));
  }

  const client = isTls ? https : http;
  return dispatch(client.request(rawUrl, { method: 'GET', headers: options.headers } as https.RequestOptions));
}
