// 用户体系与强认证（0.7.0 M1）：密码哈希（scrypt，零依赖）、规范化、角色、进程内会话。
// 存储在三驱动（file/sqlite/postgres）各自实现 users 表/文件；本模块只放与存储无关的纯逻辑与会话。
import crypto from 'node:crypto';

export const ROLES = ['operator', 'engineer', 'admin'];
/** 角色权限序：operator(1) < engineer(2) < admin(3) */
export const ROLE_RANK = { operator: 1, engineer: 2, admin: 3 };

const USERNAME_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const PASSWORD_MIN = 6;
const PASSWORD_MAX = 128;

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;

export function httpError(status, message, details) {
  const err = new Error(message);
  err.status = status;
  if (details !== undefined) err.details = details;
  return err;
}

/** 用户名规范化：不合法返回 null（含类型/长度/字符集） */
export function normalizeUsername(v) {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  return USERNAME_RE.test(s) ? s : null;
}

/** 角色规范化：不合法返回 null */
export function normalizeRole(v) {
  if (typeof v !== 'string') return null;
  const s = v.trim().toLowerCase();
  return ROLES.includes(s) ? s : null;
}

/** 密码策略校验（登录不校验，仅创建/改密时校验）；不合法返回错误消息，合法返回 null */
export function passwordPolicyError(v) {
  if (typeof v !== 'string' || v.length < PASSWORD_MIN) return `password must be at least ${PASSWORD_MIN} characters`;
  if (v.length > PASSWORD_MAX) return `password must be at most ${PASSWORD_MAX} characters`;
  return null;
}

/** scrypt 哈希：格式 scrypt:N:r:p:saltHex:hashHex */
export function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(password), salt, SCRYPT_KEYLEN, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P });
  return `scrypt:${SCRYPT_N}:${SCRYPT_R}:${SCRYPT_P}:${salt.toString('hex')}:${hash.toString('hex')}`;
}

/** 校验密码与存储哈希；格式不识别时抛 500（避免静默放行） */
export function verifyPassword(password, stored) {
  if (typeof stored !== 'string') throw httpError(500, 'Stored password hash is missing');
  const parts = stored.split(':');
  if (parts.length !== 6 || parts[0] !== 'scrypt') throw httpError(500, 'Stored password hash format is unknown');
  const [, n, r, p, saltHex, hashHex] = parts;
  const hash = crypto.scryptSync(String(password), Buffer.from(saltHex, 'hex'), Buffer.from(hashHex, 'hex').length, {
    N: Number(n), r: Number(r), p: Number(p),
  });
  const expected = Buffer.from(hashHex, 'hex');
  return hash.length === expected.length && crypto.timingSafeEqual(hash, expected);
}

/** 用户记录规范化（存储层入口统一走这里）；返回 null 表示输入不合法 */
export function normalizeUser(item, now = Date.now()) {
  if (!item || typeof item !== 'object') return null;
  const username = normalizeUsername(item.username);
  if (!username) return null;
  const role = normalizeRole(item.role);
  if (!role) return null;
  if (typeof item.passwordHash !== 'string' || !item.passwordHash) return null;
  const createdAt = Number(item.createdAt) || now;
  const createdBy = typeof item.createdBy === 'string' && item.createdBy ? item.createdBy.slice(0, 64) : 'system';
  return { username, passwordHash: item.passwordHash, role, createdAt, createdBy };
}

/** 对外输出（永不带 passwordHash） */
export function sanitizeUser(u) {
  if (!u) return null;
  const out = { username: u.username, role: u.role, createdAt: u.createdAt, createdBy: u.createdBy };
  if (u.updatedAt !== undefined) out.updatedAt = u.updatedAt;
  if (u.updatedBy !== undefined) out.updatedBy = u.updatedBy;
  return out;
}

export function envInt(name, fallback) {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
}

/** 编辑锁 TTL 毫秒（默认 120s；前端心跳 30s 续期，约 4 个心跳容忍断线） */
export function editLockTtlMs() {
  return envInt('EDIT_LOCK_TTL_SECONDS', 120) * 1000;
}

/** 编辑锁规范化（存储层入口）；holder 必填（≤64），返回 null 表示输入不合法 */
export function normalizeEditLock(item, now = Date.now(), ttlMs = editLockTtlMs()) {
  if (!item || typeof item !== 'object') return null;
  const holder = normalizeUsername(item.holder);
  if (!holder) return null;
  return {
    holder,
    role: normalizeRole(item.role) || 'operator',
    acquiredAt: Number(item.acquiredAt) || now,
    expiresAt: now + ttlMs,
  };
}

/** 锁是否有效（未过期） */
export function lockAlive(lock, now = Date.now()) {
  return !!lock && Number(lock.expiresAt) > now;
}

/**
 * 进程内会话表：token(64 hex) -> { username, role, createdAt, expiresAt }。
 * 单实例口径（与 roadmap M4 一致）：多实例部署时改 PG 存 session 或换 JWT，本批次不实现。
 * 访问即滑动续期；惰性清扫过期项。
 */
export class SessionManager {
  constructor(options = {}) {
    this.ttlMs = options.ttlMs ?? envInt('SESSION_TTL_HOURS', 12) * 3600 * 1000;
    this.sessions = new Map();
    this.lastSweepAt = 0;
  }

  /** 签发会话，返回 token */
  create(user) {
    const token = crypto.randomBytes(32).toString('hex');
    const now = Date.now();
    this.sessions.set(token, {
      username: user.username,
      role: user.role,
      createdAt: now,
      expiresAt: now + this.ttlMs,
    });
    this.sweep(now);
    return token;
  }

  /** 取有效会话（滑动续期）；无效返回 null */
  get(token) {
    if (typeof token !== 'string' || !token) return null;
    const s = this.sessions.get(token);
    if (!s) return null;
    const now = Date.now();
    if (s.expiresAt <= now) {
      this.sessions.delete(token);
      return null;
    }
    s.expiresAt = now + this.ttlMs;
    return { username: s.username, role: s.role };
  }

  /** 注销；返回是否确有会话被移除 */
  revoke(token) {
    return this.sessions.delete(token);
  }

  sweep(now = Date.now()) {
    if (now - this.lastSweepAt < 60000) return;
    this.lastSweepAt = now;
    for (const [k, s] of this.sessions) {
      if (s.expiresAt <= now) this.sessions.delete(k);
    }
  }

  get size() {
    return this.sessions.size;
  }
}

/** 从 Authorization: Bearer <token> 提取 token */
export function bearerToken(req) {
  const raw = req.headers.authorization;
  if (!raw || typeof raw !== 'string') return null;
  const m = raw.match(/^Bearer\s+(\S+)$/i);
  return m ? m[1] : null;
}

/** 首次启动引导管理员：无任何用户时创建 admin（密码 YWCS_ADMIN_PASSWORD，缺省 admin123）；返回创建的用户或 null */
export async function bootstrapAdmin(store) {
  const { total } = await store.listUsers();
  if (total > 0) return null;
  const password = process.env.YWCS_ADMIN_PASSWORD || 'admin123';
  const policy = passwordPolicyError(password);
  if (policy) throw new Error(`YWCS_ADMIN_PASSWORD invalid: ${policy}`);
  const created = await store.createUser({
    username: 'admin',
    passwordHash: hashPassword(password),
    role: 'admin',
    by: 'bootstrap',
  });
  return sanitizeUser(created);
}
