/**
 * 用户管理 API 封装（0.7.0-β2，配合 M1 服务端 /api/users 契约）。
 * 仅 admin 可调用列表/新建/改角色/删除/重置密码；任意登录用户可改自己密码（同一路径）。
 */
import { authHeaders, notifyUnauthorized, type Role } from './auth';
import { ApiError } from './http';

const API_BASE = String(
  (import.meta as any).env?.VITE_DRAWING_API ?? (import.meta as any).env?.BASE_URL ?? ''
).replace(/\/$/, '');

export interface UserRecord {
  username: string;
  role: Role;
  createdAt?: number;
  createdBy?: string;
  updatedAt?: number;
  updatedBy?: string;
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...authHeaders(), ...(init.headers || {}) },
  });
  if (res.status === 401) notifyUnauthorized();
  const text = await res.text();
  let body: any = {};
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    body = { error: text };
  }
  if (!res.ok) throw new ApiError(body.error || `HTTP ${res.status}`, res.status, body);
  return body as T;
}

export function listUsers(): Promise<{ items: UserRecord[]; total: number }> {
  return request('/api/users');
}

export function createUser(input: { username: string; password: string; role: Role }): Promise<UserRecord> {
  return request('/api/users', { method: 'POST', body: JSON.stringify(input) });
}

export function deleteUser(username: string): Promise<{ username: string; removed: boolean }> {
  return request(`/api/users/${encodeURIComponent(username)}`, { method: 'DELETE' });
}

export function updateUserRole(username: string, role: Role): Promise<UserRecord> {
  return request(`/api/users/${encodeURIComponent(username)}/role`, {
    method: 'POST',
    body: JSON.stringify({ role }),
  });
}

/** 重置密码（admin 对任意用户）/ 自助改密（本人对本人），服务端同一路径 */
export function setUserPassword(username: string, password: string): Promise<UserRecord> {
  return request(`/api/users/${encodeURIComponent(username)}/password`, {
    method: 'POST',
    body: JSON.stringify({ password }),
  });
}
