/**
 * Agent 项目的显示名判定（纯函数，主进程/渲染进程/测试共用）。
 *
 * 背景：扫描器按目录名给出 name，WorkBuddy 自动建的会话目录就是
 * `2026-11-14-12-12-28` 这种，列表里全是日期毫无辨识度。
 * 用户或 AI 起的名字存在 custom_name，扫描结果里不带这个字段，
 * 所以下次扫描不会把它覆盖掉。
 */

/** 列表/搜索统一用的显示名：起过名就用它，否则退回目录名。 */
export function displayName(p: { name: string; custom_name?: string }): string {
  return (p.custom_name ?? '').trim() || p.name;
}

/**
 * 名字是否「没有信息量」——日期、时间戳、UUID 这类。
 *
 * 只有这类名字才允许在批量生成时被 AI 顺手改掉；
 * `yolov5-7.0`、`剃刀应用授权` 这种有意义的名字一律不动，避免误改。
 */
export function isGenericName(name: string): boolean {
  const n = (name ?? '').trim();
  if (!n) return true;
  // 2026-11-14-12-12-28 / 2026_11_14 / 2026.11.14 / 2026-11-14 12:12:28
  if (/^\d{4}[-_.]?\d{2}[-_.]?\d{2}([-_. T]\d{2}[-_.:]?\d{2}([-_.:]?\d{2})?)?$/.test(n)) return true;
  if (/^\d{8}$/.test(n)) return true; // 20261114
  if (/^\d{10,}$/.test(n)) return true; // unix 时间戳（秒/毫秒）
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-/i.test(n)) return true; // uuid
  return false;
}
