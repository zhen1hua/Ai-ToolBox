/**
 * 主进程里的局域网剪贴板单例。
 *
 * 只有这里把「真实 Electron 剪贴板」「真实 TCP/UDP 传输」「手机网页入口」
 * 接进 service；service 本身不 import electron，也不直接开端口，方便单测。
 */

import { lanClipboardConfigStore } from './config';
import { createElectronClipboardAdapter } from './electron-clipboard-adapter';
import { TcpPeerNetwork } from './peer-network';
import { LanClipboardService } from './service';
import { renderWebPage } from './web-page';
import { WebGateway } from './web-gateway';

export const lanClipboardService = new LanClipboardService({
  adapter: createElectronClipboardAdapter(),
  configStore: lanClipboardConfigStore,
  createNetwork: (device, port, handlers, options) => new TcpPeerNetwork({
    device,
    desiredPort: port,
    discoveryEnabled: options.discoveryEnabled,
    handlers
  })
});

/**
 * 手机浏览器打开的那个页面。
 *
 * 写剪贴板走 service 的 applyExternal*：那两条路会登记防回声，
 * 否则手机刚发过来的内容会被轮询当成「本机复制」再推给别的电脑。
 */
export const lanClipboardWebGateway = new WebGateway({
  deviceName: () => lanClipboardService.getStatus().device.deviceName || '这台电脑',
  writeText: text => lanClipboardService.applyExternalText(text),
  writeImage: bytes => lanClipboardService.applyExternalImage(bytes)
});
lanClipboardWebGateway.setPageRenderer(renderWebPage);
lanClipboardService.attachWebGateway(lanClipboardWebGateway);

export { LAN_CLIPBOARD_DEFAULT_PORT } from '../../shared/lan-clipboard/protocol';
export type { LanClipboardStatus } from '../../shared/types/lan-clipboard';
