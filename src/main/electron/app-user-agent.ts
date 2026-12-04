/**
 * 主进程发 HTTP 请求用的 User-Agent / 产品标识。
 *
 * HTTP 头值必须是 ByteString（每个字符 ≤ 0xFF）。一旦塞进中文，Node 的 fetch
 * 会直接抛 `Cannot convert argument to a ByteString because the character at index 0
 * has a value of 23567 which is greater than 255`，请求根本发不出去——
 * 表现就是「技能商店打不开」这类整块功能不可用。
 *
 * 所以这里所有对外发出去的产品名一律用 ASCII，中文只留在界面文案里。
 */

import { app } from 'electron';

/** 英文产品标识：HTTP 头、目录名等只能容纳 ASCII 的地方都用它 */
export const APP_UA_PRODUCT = 'xiaoma-guohe';

/** 需要在第三方面板里显示的可读名称，同样只能用 ASCII */
export const APP_NAME_ASCII = 'Xiaoma Guohe AI ToolBox';

let cachedVersion: string | null = null;

/** 应用版本号；非 Electron 环境（单测）拿不到时退回固定值 */
function appVersion(): string {
  if (cachedVersion) return cachedVersion;
  let version = '1.0';
  try {
    version = app?.getVersion?.() || version;
  } catch {
    // 单测 / 非主进程环境没有 app，用固定版本号即可
  }
  cachedVersion = version;
  return version;
}

/** 普通接口的 UA：`xiaoma-guohe/3.2.1`，可附加说明 */
export function appUserAgent(note?: string): string {
  const base = `${APP_UA_PRODUCT}/${appVersion()}`;
  return note ? `${base} (${note})` : base;
}

/** 抓网页时伪装成通用客户端：GitHub 等站点对非浏览器 UA 有额外限制 */
export function browserUserAgent(): string {
  return `Mozilla/5.0 (compatible; ${APP_UA_PRODUCT}/${appVersion()})`;
}

/**
 * 头值是否安全：拒绝任何 > 0xFF 的字符。
 * 给测试与排查用，正常代码应直接用上面的构造函数。
 */
export function isHeaderSafe(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    if (value.charCodeAt(i) > 0xff) return false;
  }
  return true;
}
