/**
 * 编辑锁（0.7.0 β M2）：编辑器打开远端图纸时加锁，30s 心跳续期，页面卸载释放。
 * 他人持锁时软只读（禁保存 + 横幅提示；防覆盖写由 baseVersion 乐观锁兜底）。
 * 服务端 YWCS_AUTH=off 时为匿名锁（同 holder 空转降级，不阻断任何操作）。
 */
import { ref } from 'vue';
import { authHeaders, currentUser, getToken } from './auth';

const API_BASE = String(
  (import.meta as any).env?.VITE_DRAWING_API ?? (import.meta as any).env?.BASE_URL ?? ''
).replace(/\/$/, '');

export interface EditLock {
  holder: string;
  role: string;
  acquiredAt: number;
  expiresAt: number;
}

/** 心跳间隔（与服务端 EDIT_LOCK_TTL_SECONDS=120 配套，约 4 个心跳容忍断线） */
const HEARTBEAT_MS = 30000;

/** 服务端当前锁（他人持锁时用于横幅展示） */
export const editLockState = ref<{ state: 'none' | 'mine' | 'other'; lock: EditLock | null }>({
  state: 'none',
  lock: null,
});

let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
let currentDrawingId: string | null = null;

function headers(): Record<string, string> {
  const h: Record<string, string> = { 'Content-Type': 'application/json' };
  const token = getToken();
  if (token) h['X-API-Token'] = token;
  return { ...h, ...authHeaders() };
}

async function lockRequest(path: string, init: RequestInit = {}): Promise<{ status: number; body: any }> {
  const res = await fetch(`${API_BASE}${path}`, { ...init, headers: { ...headers(), ...(init.headers || {}) } });
  let body: any = {};
  try {
    body = await res.json();
  } catch {
    /* 非 JSON */
  }
  return { status: res.status, body };
}

function stopHeartbeat(): void {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}

/** 释放锁（页面卸载用 keepalive 尽力送达；服务端 TTL 兜底） */
export async function releaseFor(drawingId: string, keepalive = false): Promise<void> {
  stopHeartbeat();
  if (currentDrawingId === drawingId) currentDrawingId = null;
  editLockState.value = { state: 'none', lock: null };
  try {
    await fetch(`${API_BASE}/api/drawings/${encodeURIComponent(drawingId)}/edit-lock`, {
      method: 'DELETE',
      headers: headers(),
      keepalive,
    });
  } catch {
    /* 卸载期失败静默，服务端 TTL 兜底 */
  }
}

/** 心跳续期；丢锁（被接管/过期重取）自动降级为他人持锁态 */
function startHeartbeat(drawingId: string): void {
  stopHeartbeat();
  heartbeatTimer = setInterval(async () => {
    if (currentDrawingId !== drawingId) return stopHeartbeat();
    const { status, body } = await lockRequest(
      `/api/drawings/${encodeURIComponent(drawingId)}/edit-lock`,
      { method: 'POST', body: JSON.stringify({}) }
    );
    if (status === 201 || status === 200) {
      if (body?.lock) editLockState.value = { state: 'mine', lock: body.lock };
    } else if (status === 409 || status === 404 || status === 401) {
      editLockState.value = { state: 'other', lock: body?.holder ? { ...body, holder: body.holder } : null };
    }
  }, HEARTBEAT_MS);
}

/** 打开编辑器时获取锁；他人持锁返回 false 并填充横幅信息 */
export async function acquireFor(drawingId: string): Promise<boolean> {
  currentDrawingId = drawingId;
  const { status, body } = await lockRequest(`/api/drawings/${encodeURIComponent(drawingId)}/edit-lock`, {
    method: 'POST',
    body: JSON.stringify({}),
  });
  if (status === 201 || status === 200) {
    editLockState.value = { state: 'mine', lock: body?.lock || null };
    startHeartbeat(drawingId);
    return true;
  }
  editLockState.value = { state: 'other', lock: body?.holder ? { ...body, holder: body.holder, role: body.role || 'engineer' } : null };
  return false;
}

/** admin 强制接管（服务端写 drawing.lock.takeover 审计） */
export async function takeoverFor(drawingId: string): Promise<boolean> {
  currentDrawingId = drawingId;
  const { status, body } = await lockRequest(`/api/drawings/${encodeURIComponent(drawingId)}/edit-lock`, {
    method: 'POST',
    body: JSON.stringify({ takeover: true }),
  });
  if (status === 200 || status === 201) {
    editLockState.value = { state: 'mine', lock: body?.lock || null };
    startHeartbeat(drawingId);
    return true;
  }
  editLockState.value = { state: 'other', lock: body?.holder ? { ...body, holder: body.holder } : null };
  return false;
}

/** 是否可执行管理接管（admin 登录态） */
export function canTakeover(): boolean {
  return currentUser.value?.role === 'admin';
}
