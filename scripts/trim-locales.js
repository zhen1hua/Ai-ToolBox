/**
 * electron-builder afterPack 钩子：裁掉用不上的 Chromium 语言包，给安装包瘦身。
 *
 * Electron 默认往包里塞 55 个 .pak（约 40MB），应用界面只有 5 种语言。
 * 保留这 5 种（外加 en-US 兜底），其余删掉能省约 37MB 未压缩体积——
 * 这对 Gitee 100MB 单附件上限很关键。
 *
 * 只在 Windows / Linux 的 Electron 目录结构上执行；macOS 的 .app 结构不同，跳过。
 */
const fs = require('fs');
const path = require('path');
const { removableLocalePacks } = require('../src/shared/locale-pack');

module.exports = async function trimLocales(context) {
  const platform = context && context.electronPlatformName;
  if (platform === 'darwin' || platform === 'mas') {
    return;
  }

  const appOutDir = context && context.appOutDir;
  if (!appOutDir) {
    return;
  }

  const localesDir = path.join(appOutDir, 'locales');
  if (!fs.existsSync(localesDir)) {
    return;
  }

  const names = fs.readdirSync(localesDir);
  const removable = removableLocalePacks(names.filter((name) => /\.pak$/i.test(name)));
  for (const name of removable) {
    fs.unlinkSync(path.join(localesDir, name));
  }

  console.log(`[trim-locales] removed ${removable.length} unused locale packs from ${localesDir}`);
};
