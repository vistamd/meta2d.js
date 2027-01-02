/**
 * 后端图纸库接口封装（零依赖，默认同源 /api）。
 * 生产环境由 Nginx 将 /api 代理到 diagram-flow-server；
 * 开发/静态联调可通过 VITE_DRAWING_API 指定后端地址。
 */
import { injectCredentials } from '../sanitize';
import { authHeaders, notifyUnauthorized } from '../auth';
import { ApiError } from '../http';

// 默认随 VITE_BASE_PATH 走同源子路径（如 /hmi/api）；VITE_DRAWING_API 可显式覆盖（含跨域后端）
const API_BASE = String(
  (import.meta as any).env?.VITE_DRAWING_API ?? (import.meta as any).env?.BASE_URL ?? ''
).replace(/\/$/, '');

export interface RemoteDrawingMeta {
  id: string;
  name: string;
  /** 所属站点（默认 default） */
  site?: string;
  currentVersion: number;
  releaseVersion: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface RemoteDrawing extends RemoteDrawingMeta {
  version: number;
  releasedAt?: number | null;
  note: string;
  data: any;
  strippedFields: number;
}

/** 发布元数据（不含图元数据），运行页轮询热更新用 */
export interface RemoteReleaseMeta {
  id: string;
  name: string;
  currentVersion: number;
  releaseVersion: number | null;
  releasedAt: number | null;
  updatedAt: number;
}

function headers(): Record<string, string> {
  const h: Record<string, string> = { 'Content-Type': 'application/json' };
  const token = localStorage.getItem('df_api_token');
  if (token) h['X-API-Token'] = token;
  return { ...h, ...authHeaders() };
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, {
    ...init,
    headers: { ...headers(), ...(init.headers || {}) },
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

/** 保存冲突差异摘要（0.7.0 M3）：服务端当前版相对用户基线版的图元增删改计数 */
export interface DrawingDiffSummary {
  nodes: { added: number; removed: number; modified: number };
  lines: { added: number; removed: number; modified: number };
  totals: { added: number; removed: number; modified: number };
  samples?: Record<string, string[]>;
}

export function listRemoteDrawings(site?: string): Promise<{ items: RemoteDrawingMeta[] }> {
  const qs = site ? `?site=${encodeURIComponent(site)}` : '';
  return request(`/api/drawings${qs}`);
}

export function getRemoteDrawing(id: string, opts: { release?: boolean; version?: number } = {}): Promise<RemoteDrawing> {
  const q = new URLSearchParams();
  if (opts.release) q.set('release', '1');
  if (opts.version !== undefined) q.set('version', String(opts.version));
  const qs = q.toString();
  return request(`/api/drawings/${encodeURIComponent(id)}${qs ? `?${qs}` : ''}`);
}

/** 轻量发布元数据：运行页轮询判断是否发布了新版本 */
export function getRemoteReleaseMeta(id: string): Promise<RemoteReleaseMeta> {
  return request(`/api/drawings/${encodeURIComponent(id)}/meta`);
}

export function createRemoteDrawing(name: string, data: any, note = '', site?: string): Promise<{
  id: string; name: string; site?: string; version: number; updatedAt: number; strippedFields: number;
  prunedCredentials?: string[];
}> {
  return request('/api/drawings', {
    method: 'POST',
    body: JSON.stringify({ name, data, note, ...(site ? { site } : {}) }),
  });
}

export function updateRemoteDrawing(
  id: string,
  data: any,
  baseVersion: number | undefined,
  note = '',
  opts: { force?: boolean } = {}
): Promise<{
  id: string; name: string; version: number; updatedAt: number; strippedFields: number;
  /** 保存后服务端清理的失效数据源凭据（不再被当前版/发布版引用） */
  prunedCredentials?: string[];
  /** 仅 force 覆盖更高版本时返回：被覆盖的服务端版本号 */
  overwrittenVersion?: number;
}> {
  return request(`/api/drawings/${encodeURIComponent(id)}`, {
    method: 'PUT',
    body: JSON.stringify({ data, baseVersion, note, ...(opts.force ? { force: true } : {}) }),
  });
}

export function releaseRemoteDrawing(id: string, version?: number): Promise<{
  id: string; releaseVersion: number; releasedAt?: number; prunedCredentials?: string[];
}> {
  return request(`/api/drawings/${encodeURIComponent(id)}/release`, {
    method: 'POST',
    body: JSON.stringify({ version }),
  });
}

export function getRemoteCredentials(drawingId: string, dsId: string): Promise<{
  credentials: Record<string, string> | null;
}> {
  return request(`/api/credentials/${encodeURIComponent(drawingId)}/${encodeURIComponent(dsId)}`);
}

export function saveRemoteCredentials(
  drawingId: string,
  dsId: string,
  credentials: Record<string, string>
): Promise<{ keys: string[] }> {
  return request(`/api/credentials/${encodeURIComponent(drawingId)}/${encodeURIComponent(dsId)}`, {
    method: 'PUT',
    body: JSON.stringify({ credentials }),
  });
}

/** 加载图纸并注入凭据到内存（凭据不落盘、不导出） */
export async function loadDrawingWithCredentials(
  id: string,
  opts: { release?: boolean; version?: number } = {}
): Promise<RemoteDrawing> {
  const rec = await getRemoteDrawing(id, opts);
  const sources = Array.isArray(rec.data?.datasources) ? rec.data.datasources : [];
  const entries = await Promise.all(
    sources.map(async (ds: any) => {
      if (!ds?.id) return null;
      try {
        const res = await getRemoteCredentials(id, ds.id);
        return [ds.id, res.credentials || {}] as const;
      } catch {
        return [ds.id, {}] as const;
      }
    })
  );
  const map: Record<string, Record<string, string>> = {};
  for (const item of entries) if (item) map[item[0]] = item[1];
  injectCredentials(rec.data, map);
  return rec;
}
