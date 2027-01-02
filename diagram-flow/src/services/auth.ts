/**
 * 用户认证（0.7.0 M1）：与 diagram-flow-server YWCS_AUTH=on 配套。
 * Bearer 会话令牌存 localStorage（ywcs.token），用户信息缓存 ywcs.user 仅作 UI 预热，
 * 真实身份以 GET /api/auth/me 校验为准。服务端关闭认证（默认 off）时接口行为不变。
 */
import { ref } from 'vue';

const API_BASE = String(
  (import.meta as any).env?.VITE_DRAWING_API ?? (import.meta as any).env?.BASE_URL ?? ''
).replace(/\/$/, '');

const TOKEN_KEY = 'ywcs.token';
const USER_KEY = 'ywcs.user';

export type Role = 'admin' | 'engineer' | 'operator';

export interface AuthUser {
  username: string;
  role: Role;
}

export const ROLE_LABEL: Record<Role, string> = {
  admin: '管理员',
  engineer: '工程师',
  operator: '操作员',
};

function readCachedUser(): AuthUser | null {
  try {
    const raw = localStorage.getItem(USER_KEY);
    if (!raw) return null;
    const u = JSON.parse(raw);
    return u && typeof u.username === 'string' && typeof u.role === 'string' ? (u as AuthUser) : null;
  } catch {
    return null;
  }
}

/** 当前登录用户（响应式；缓存值预热，/api/auth/me 校验后刷新） */
export const currentUser = ref<AuthUser | null>(readCachedUser());

// ---- 全局弹窗开关（LoginDialog / AccountDialog 共享，0.7.0-β2）----

/** 登录弹窗可见性（401 自动弹出，也可由「登录」入口手动打开） */
export const loginDialogVisible = ref(false);
/** 账户弹窗可见性（自助改密 + admin 用户管理） */
export const accountDialogVisible = ref(false);

/** 打开登录弹窗 */
export function openLoginDialog(): void {
  loginDialogVisible.value = true;
}

/** 打开账户弹窗；未登录时退化为打开登录弹窗 */
export function openAccountDialog(): void {
  if (!currentUser.value) {
    loginDialogVisible.value = true;
    return;
  }
  accountDialogVisible.value = true;
}

export function getToken(): string | null {
  return localStorage.getItem(TOKEN_KEY) || null;
}

/** API 请求附带的鉴权头（未登录返回空对象） */
export function authHeaders(): Record<string, string> {
  const token = getToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

// ---- 401 事件（登录弹窗订阅；在 API 包装层触发）----

type UnauthorizedHandler = () => void;
const handlers = new Set<UnauthorizedHandler>();

export function onUnauthorized(fn: UnauthorizedHandler): () => void {
  handlers.add(fn);
  return () => handlers.delete(fn);
}

/** API 收到 401 时调用（仅一次去抖由弹窗侧处理） */
export function notifyUnauthorized(): void {
  for (const fn of handlers) {
    try {
      fn();
    } catch {
      /* 订阅方异常不影响其他订阅 */
    }
  }
}

function cacheUser(u: AuthUser | null): void {
  currentUser.value = u;
  try {
    if (u) localStorage.setItem(USER_KEY, JSON.stringify(u));
    else localStorage.removeItem(USER_KEY);
  } catch {
    /* 隐私模式等写入失败可忽略 */
  }
}

/** 登录：成功后写入令牌与用户缓存 */
export async function login(username: string, password: string): Promise<AuthUser> {
  const res = await fetch(`${API_BASE}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
  localStorage.setItem(TOKEN_KEY, String(body.token));
  cacheUser(body.user as AuthUser);
  return body.user as AuthUser;
}

/** 注销：尽力调服务端失效，随后清本地 */
export async function logout(): Promise<void> {
  const token = getToken();
  if (token) {
    await fetch(`${API_BASE}/api/auth/logout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    }).catch(() => {});
  }
  localStorage.removeItem(TOKEN_KEY);
  cacheUser(null);
}

/** 校验缓存会话是否仍有效；无效则清除本地并返回 null（服务关闭认证时返回 null，不报错） */
export async function fetchMe(): Promise<AuthUser | null> {
  const token = getToken();
  if (!token) {
    cacheUser(null);
    return null;
  }
  try {
    const res = await fetch(`${API_BASE}/api/auth/me`, { headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) {
      if (res.status === 401) localStorage.removeItem(TOKEN_KEY);
      cacheUser(null);
      return null;
    }
    const body = await res.json();
    cacheUser(body.user as AuthUser);
    return body.user as AuthUser;
  } catch {
    return null;
  }
}

/** 角色判定（engineer 及以上可编辑保存） */
export function canEdit(user: AuthUser | null): boolean {
  return !!user && (user.role === 'admin' || user.role === 'engineer');
}

/**
 * 操作员名兼容（兼容期一版）：已登录时恒用会话用户名；
 * 未登录回退 legacy localStorage（ywcs_operator，默认 operator）。
 */
export function operatorIdentity(): string {
  return currentUser.value?.username || localStorage.getItem('ywcs_operator')?.trim() || 'operator';
}
