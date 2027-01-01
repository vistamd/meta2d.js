import crypto from 'node:crypto';

/**
 * 凭据静态加密：AES-256-GCM（Node 内置 crypto，零第三方依赖）。
 *
 * 配置：环境变量 CREDENTIAL_KEY（或 createStore({ credentialKey })）为 32 字节密钥：
 *   - 64 位十六进制（openssl rand -hex 32）
 *   - 或 base64 / base64url 编码的 32 字节（openssl rand -base64 32）
 * 未设置时保持原有的明文存储（启动日志会告警）。
 *
 * 密文格式：`enc:v1:<iv b64>:<tag b64>:<ciphertext b64>`，每次加密随机 12 字节 IV，
 * AAD 固定为 `diagram-flow:credentials:v1`（防止密文被跨用途挪用）。
 */

const PREFIX = 'enc:v1:';
const AAD = Buffer.from('diagram-flow:credentials:v1', 'utf8');
const IV_LEN = 12;
const TAG_LEN = 16;

export function isEncryptedPayload(value) {
  return typeof value === 'string' && value.startsWith(PREFIX);
}

/** 解析 32 字节密钥；空值返回 null；非法值抛错（启动即失败，避免误用明文） */
export function parseCredentialKey(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return null;
  let buf;
  if (/^[0-9a-fA-F]{64}$/.test(s)) {
    buf = Buffer.from(s, 'hex');
  } else {
    try {
      buf = Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    } catch {
      buf = null;
    }
  }
  if (!buf || buf.length !== 32) {
    const err = new Error(
      'CREDENTIAL_KEY 无效：需为 32 字节密钥（64 位十六进制或 base64 编码）；可用 `openssl rand -hex 32` 生成'
    );
    err.code = 'ERR_CREDENTIAL_KEY';
    throw err;
  }
  return buf;
}

export class CredentialCipher {
  constructor(key) {
    if (!Buffer.isBuffer(key) || key.length !== 32) {
      throw new Error('CredentialCipher 需要 32 字节密钥');
    }
    this.key = Buffer.from(key);
    this.algorithm = 'aes-256-gcm';
  }

  /** 加密对象，返回可直接落盘的 `enc:v1:...` 文本 */
  encrypt(value) {
    const iv = crypto.randomBytes(IV_LEN);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.key, iv);
    cipher.setAAD(AAD);
    const plain = Buffer.from(JSON.stringify(value ?? {}), 'utf8');
    const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `${PREFIX}${iv.toString('base64')}:${tag.toString('base64')}:${ct.toString('base64')}`;
  }

  /** 解密 `enc:v1:...` 文本并解析为对象；认证失败抛 500 错误 */
  decrypt(text) {
    try {
      if (!isEncryptedPayload(text)) throw new Error('not encrypted');
      const parts = text.slice(PREFIX.length).split(':');
      if (parts.length !== 3) throw new Error('bad format');
      const iv = Buffer.from(parts[0], 'base64');
      const tag = Buffer.from(parts[1], 'base64');
      const ct = Buffer.from(parts[2], 'base64');
      if (iv.length !== IV_LEN || tag.length !== TAG_LEN) throw new Error('bad length');
      const decipher = crypto.createDecipheriv('aes-256-gcm', this.key, iv);
      decipher.setAAD(AAD);
      decipher.setAuthTag(tag);
      const plain = Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
      return JSON.parse(plain);
    } catch {
      const err = new Error('凭据解密失败：CREDENTIAL_KEY 不匹配或密文已损坏');
      err.status = 500;
      err.code = 'ERR_CREDENTIAL_DECRYPT';
      throw err;
    }
  }
}

/** 非空密钥 → CredentialCipher；空 → null（明文模式） */
export function createCredentialCipher(rawKey) {
  const key = parseCredentialKey(rawKey);
  return key ? new CredentialCipher(key) : null;
}

/**
 * 驱动统一入口：
 * - 显式传入 cipher（可为 null 表示强制明文）时直接使用；
 * - 否则按 credentialKey ?? process.env.CREDENTIAL_KEY 创建。
 */
export function resolveCredentialCipher(options = {}) {
  if (options.cipher !== undefined) return options.cipher;
  const raw = options.credentialKey !== undefined ? options.credentialKey : process.env.CREDENTIAL_KEY;
  return createCredentialCipher(raw);
}

/** 编码凭据对象为落盘文本：加密模式返回密文；明文模式返回 JSON 文本（兼容原格式） */
export function encodeCredential(cipher, obj) {
  return cipher ? cipher.encrypt(obj) : JSON.stringify(obj);
}

/**
 * 解码落盘凭据：兼容密文、旧明文 JSON 文本、PostgreSQL JSONB 已解析对象。
 * - 密文但未配置 CREDENTIAL_KEY → 500，明确提示配置缺失；
 * - 密文但密钥不匹配/损坏 → cipher.decrypt 抛出 500。
 */
export function decodeCredential(cipher, stored) {
  if (isEncryptedPayload(stored)) {
    if (!cipher) {
      const err = new Error('凭据已加密，但服务未配置 CREDENTIAL_KEY，无法解密');
      err.status = 500;
      err.code = 'ERR_CREDENTIAL_KEY_MISSING';
      throw err;
    }
    return cipher.decrypt(stored);
  }
  if (stored === null || stored === undefined) return null;
  if (typeof stored === 'string') return JSON.parse(stored);
  return stored;
}
