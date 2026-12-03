/**
 * 敏感字段名规则 —— 单一事实源。
 *
 * 备份加密（backup-crypto）与设置同步自检（settings-sync-payload）都从这里取规则，
 * 避免两处各写一份名单、越走越偏。
 *
 * 判定分两层：
 *   1. 精确名单：归一化后与名单全等（password / token / apiKey 等）。
 *   2. 后缀规则：归一化后以某个后缀结尾（webdavPassword / clientSecret / dbPwd 等）。
 *      没有第 2 层时，`webdavPassword`、`apiToken`、`clientSecret` 这类常见命名
 *      会被漏加密，导致密钥明文上云。
 *
 * 归一化规则：转小写并去掉 `-` / `_`，因此 API_KEY、apiKey、api-key 等价。
 */

/** 精确匹配的敏感字段名（归一化后） */
export const SENSITIVE_FIELD_NAMES: ReadonlySet<string> = new Set([
  'apikey',
  'secretkey',
  'accesskeyid',
  'accesskeysecret',
  'accesstoken',
  'refreshtoken',
  'authorization',
  'token',
  'password',
  'passphrase'
]);

/**
 * 后缀匹配的敏感字段名（归一化后以之结尾）。
 * 只收录「几乎不可能出现在普通配置里」的词根，避免误伤。
 */
export const SENSITIVE_FIELD_SUFFIXES: readonly string[] = [
  'password',
  'passwd',
  'pwd',
  'secret',
  'token',
  'apikey',
  'secretkey',
  'privatekey',
  'credential',
  'credentials'
];

/** 归一化字段名：转小写并去掉连字符与下划线 */
export function normalizeFieldName(name: string): string {
  return name.toLowerCase().replace(/[-_]/g, '');
}

/**
 * 判断一个字段名是否应当被当作敏感字段（需加密）。
 *
 * @param name 原始字段名
 */
export function isSensitiveFieldName(name: string): boolean {
  const normalized = normalizeFieldName(name);
  if (!normalized) return false;
  if (SENSITIVE_FIELD_NAMES.has(normalized)) return true;
  return SENSITIVE_FIELD_SUFFIXES.some(suffix => normalized.endsWith(suffix));
}

/**
 * 扫描一个值，列出「长得像密钥但规则没覆盖」的字段名。
 *
 * 用途：新功能接入设置同步时做体检——如果某字段名以 pass/secret/token 等词根结尾
 * 却不被识别为敏感字段，就要么改名，要么补进规则，避免明文上云。
 *
 * 启发式只看词根，不看值内容，因此会有少量误报（例如 `passwordRequired`），
 * 它的用途是提示人工确认，不是直接拦截。
 */
export function findUnrecognizedSecretLikeNames(value: unknown): string[] {
  const suspiciousRoots = ['pass', 'pwd', 'secret', 'token', 'apikey', 'credential'];
  const found = new Set<string>();
  const visited = new WeakSet<object>();

  const walk = (node: unknown): void => {
    if (!node || typeof node !== 'object') return;
    if (visited.has(node)) return;
    visited.add(node);
    const entries = Array.isArray(node)
      ? node.map((item, index) => [String(index), item] as const)
      : Object.entries(node as Record<string, unknown>);
    for (const [key, child] of entries) {
      const normalized = normalizeFieldName(key);
      if (isSensitiveFieldName(key)) continue;
      if (suspiciousRoots.some(root => normalized.includes(root))) {
        found.add(key);
      }
      walk(child);
    }
  };

  walk(value);
  return [...found].sort();
}
