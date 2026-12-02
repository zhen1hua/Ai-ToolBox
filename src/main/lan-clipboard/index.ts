/**
 * 主进程里的局域网剪贴板单例。
 *
 * 只有这里把「真实 Electron 剪贴板」和「真实 TCP/UDP 传输」接进 service；
 * service 本身不 import electron，也不直接开端口，方便单测。
 */

import { lanClipboardConfigStore } from './config';
import { createElectronClipboardAdapter } from './electron-clipboard-adapter';
import { TcpPeerNetwork } from './peer-network';
import { LanClipboardService } from './service';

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

export { LAN_CLIPBOARD_DEFAULT_PORT } from '../../shared/lan-clipboard/protocol';
export type { LanClipboardStatus } from '../../shared/types/lan-clipboard';
