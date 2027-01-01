/**
 * 图纸 JSON 脱敏工具（与 diagram-flow-server/lib/sanitize.mjs 同构规则）。
 * 连接凭据不随图纸保存、导出或下发，仅存于独立凭据库。
 */

export const SENSITIVE_KEYS = new Set([
  'password',
  'passwd',
  'pwd',
  'token',
  'accesstoken',
  'refreshtoken',
  'secret',
  'clientsecret',
  'apikey',
  'privatekey',
  'authorization',
  'username',
  'user',
  'credential',
  'credentials',
]);

export function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEYS.has(String(key).toLowerCase());
}

export interface RemovedField {
  path: string;
  key: string;
}

/** 递归剥离敏感字段，返回纯数据副本与移除清单 */
export function sanitizeDrawing<T = any>(data: T): { data: T; removed: RemovedField[] } {
  const removed: RemovedField[] = [];
  const walk = (node: any, path: string): any => {
    if (Array.isArray(node)) {
      return node.map((item, i) => walk(item, `${path}[${i}]`));
    }
    if (node && typeof node === 'object') {
      const out: Record<string, any> = {};
      for (const [k, v] of Object.entries(node)) {
        const p = path ? `${path}.${k}` : k;
        if (isSensitiveKey(k)) {
          removed.push({ path: p, key: k });
          continue;
        }
        out[k] = walk(v, p);
      }
      return out;
    }
    return node;
  };
  return { data: walk(data, ''), removed };
}

/** 按 datasource.id 提取凭据，用于写入独立凭据库 */
export function extractCredentials(data: any): Record<string, Record<string, string>> {
  const result: Record<string, Record<string, string>> = {};
  const sources = Array.isArray(data?.datasources) ? data.datasources : [];
  for (const ds of sources) {
    if (!ds || !ds.id) continue;
    const cfg = ds.connectConfig || {};
    const opts = cfg.options || {};
    const creds: Record<string, string> = {};
    for (const container of [cfg, opts]) {
      for (const [k, v] of Object.entries(container)) {
        if (isSensitiveKey(k) && typeof v === 'string' && v !== '') creds[k] = v;
      }
    }
    if (Object.keys(creds).length) result[ds.id] = creds;
  }
  return result;
}

/** 将凭据注入内存中的图纸 JSON（不落盘、不导出） */
export function injectCredentials(data: any, credentialsMap: Record<string, Record<string, string>>): any {
  if (!data || !credentialsMap || !Array.isArray(data.datasources)) return data;
  for (const ds of data.datasources) {
    const creds = credentialsMap[ds.id];
    if (!creds || !ds.connectConfig) continue;
    const opts = ds.connectConfig.options || (ds.connectConfig.options = {});
    for (const [k, v] of Object.entries(creds)) {
      if (Object.prototype.hasOwnProperty.call(ds.connectConfig, k)) ds.connectConfig[k] = v;
      else opts[k] = v;
    }
  }
  return data;
}
