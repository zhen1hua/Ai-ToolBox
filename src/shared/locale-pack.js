/**
 * Electron 随包 locales 裁剪规则（纯逻辑，主进程构建钩子与单测共用）。
 *
 * Electron 32 在 dist/win-unpacked/locales 里放 55 个 .pak，合计约 40MB，
 * 但应用自身只提供 5 种界面语言。缺某个 .pak 时 Chromium 会回退到 en-US，
 * 不会导致启动失败，所以只保留应用支持的语言即可省下约 37MB。
 *
 * 这里刻意保留 en-US：它既是应用语言之一，也是所有未匹配语言的兜底。
 */
const KEEP_LOCALES = Object.freeze(['en-US', 'zh-CN', 'zh-TW', 'ja', 'it']);

/**
 * 判断某个 locale 文件名是否要保留。
 * 同时接受 `zh-CN.pak` 与 `zh-CN` 两种写法，方便直接对目录文件名调用。
 */
function shouldKeepLocalePack(name) {
  const raw = String(name == null ? '' : name).trim();
  const base = raw.replace(/\.pak$/i, '');
  return KEEP_LOCALES.includes(base);
}

/** 列出要删掉的文件名；传入的文件名应带 `.pak` 后缀 */
function removableLocalePacks(names) {
  return (Array.isArray(names) ? names : []).filter((name) => !shouldKeepLocalePack(name));
}

module.exports = { KEEP_LOCALES, shouldKeepLocalePack, removableLocalePacks };
