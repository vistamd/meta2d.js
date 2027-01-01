/**
 * 图纸 JSON 脱敏工具（服务端与前端同构规则）。
 * 凭据不随图纸 JSON 保存、导出或下发；仅存于独立凭据库。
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

export function isSensitiveKey(key) {
  return SENSITIVE_KEYS.has(String(key).toLowerCase());
}

/**
 * 递归剥离敏感字段，返回纯数据副本与移除清单。
 * @param {any} data 图纸 JSON
 * @returns {{ data: any, removed: Array<{path: string, key: string}> }}
 */
export function sanitizeDrawing(data) {
  const removed = [];
  const walk = (node, path) => {
    if (Array.isArray(node)) {
      return node.map((item, i) => walk(item, `${path}[${i}]`));
    }
    if (node && typeof node === 'object') {
      const out = {};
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

/**
 * 从图纸 JSON 中提取凭据，按 datasource.id 分组。
 * @param {any} data
 * @returns {Record<string, Record<string, any>>}
 */
export function extractCredentials(data) {
  const result = {};
  const sources = Array.isArray(data?.datasources) ? data.datasources : [];
  for (const ds of sources) {
    if (!ds || !ds.id) continue;
    const cfg = ds.connectConfig || {};
    const opts = cfg.options || {};
    const creds = {};
    for (const container of [cfg, opts]) {
      for (const [k, v] of Object.entries(container)) {
        if (isSensitiveKey(k) && v !== undefined && v !== null && v !== '') {
          creds[k] = v;
        }
      }
    }
    if (Object.keys(creds).length) result[ds.id] = creds;
  }
  return result;
}

/**
 * 将凭据注入内存中的图纸 JSON（不落盘、不导出）。
 * @param {any} data
 * @param {Record<string, Record<string, any>>} credentialsMap
 */
export function injectCredentials(data, credentialsMap) {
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
