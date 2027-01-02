/**
 * 报警事件与历史点位：前端 API 封装（与 storage/remote.ts 同模式，零依赖）。
 */
import { authHeaders, notifyUnauthorized } from './auth';

const API_BASE = String(
  (import.meta as any).env?.VITE_DRAWING_API ?? (import.meta as any).env?.BASE_URL ?? ''
).replace(/\/$/, '');

export type AlarmLevel = 'info' | 'warning' | 'critical';
export type AlarmType = 'high' | 'low' | 'range' | 'digital' | 'offline' | 'comm';
export type AlarmState = 'active' | 'acked' | 'cleared' | 'cleared_acked';

/** 点位级报警定义（随图纸保存于 dataPoints[].alarm） */
export interface PointAlarm {
  enabled: boolean;
  type: AlarmType;
  /** high/range 上限；恢复需 v <= high - hysteresis */
  high?: number;
  /** low/range 下限；恢复需 v >= low + hysteresis */
  low?: number;
  /** digital 触发值（true/1/"1"） */
  triggerValue?: any;
  level: AlarmLevel;
  message?: string;
  /** 恢复死区，默认 0 */
  hysteresis?: number;
  /** 触发去抖（条件持续该毫秒数才生成事件），默认 0 */
  minDurationMs?: number;
}

/** 数据源级通信故障报警定义（随图纸保存于 datasources[].commAlarm） */
export interface DsCommAlarm {
  enabled: boolean;
  level: AlarmLevel;
  message?: string;
  /** 触发去抖：链路超时持续该毫秒数才生成事件（防抖动误报），默认 0 */
  minDurationMs?: number;
}

export interface AlarmEvent {
  id: string;
  site?: string;
  drawingId?: string;
  dsId: string;
  dsName: string;
  pointKey: string;
  pointName: string;
  type: AlarmType;
  level: AlarmLevel;
  message: string;
  value: string | null;
  startedAt: number;
  endedAt: number | null;
  ackAt: number | null;
  ackBy: string | null;
  state?: AlarmState;
}

export interface HistoryPoint {
  key: string;
  t: number;
  v: string;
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
  if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
  return body as T;
}

const enc = encodeURIComponent;

export function pushAlarmEvents(drawingId: string, events: AlarmEvent[]): Promise<{ items: AlarmEvent[] }> {
  return request(`/api/drawings/${enc(drawingId)}/alarm-events`, {
    method: 'POST',
    body: JSON.stringify({ events }),
  });
}

export function closeAlarmEvent(drawingId: string, eventId: string, endedAt?: number): Promise<AlarmEvent> {
  return request(`/api/drawings/${enc(drawingId)}/alarm-events/${enc(eventId)}`, {
    method: 'PATCH',
    body: JSON.stringify({ endedAt }),
  });
}

export function ackAlarmEventRemote(drawingId: string, eventId: string, by?: string): Promise<AlarmEvent> {
  return request(`/api/drawings/${enc(drawingId)}/alarm-events/ack`, {
    method: 'POST',
    body: JSON.stringify({ eventId, by }),
  });
}

export interface AlarmQueryFilter {
  status?: 'active' | 'acked' | 'cleared' | 'cleared_acked' | 'unacked';
  level?: AlarmLevel;
  key?: string;
  from?: number;
  to?: number;
  limit?: number;
  /** 跳过条数（分页，与 limit 搭配；排序恒为 startedAt DESC） */
  offset?: number;
}

export function fetchAlarmEvents(drawingId: string, filter: AlarmQueryFilter = {}): Promise<{ items: AlarmEvent[]; total: number }> {
  const q = new URLSearchParams();
  if (filter.status) q.set('status', filter.status);
  if (filter.level) q.set('level', filter.level);
  if (filter.key) q.set('key', filter.key);
  if (filter.from !== undefined) q.set('from', String(filter.from));
  if (filter.to !== undefined) q.set('to', String(filter.to));
  if (filter.limit) q.set('limit', String(filter.limit));
  if (filter.offset) q.set('offset', String(filter.offset));
  const qs = q.toString();
  return request(`/api/drawings/${enc(drawingId)}/alarm-events${qs ? `?${qs}` : ''}`);
}

// ---- 报警搁置（shelve，ISA-18.2）----

export interface AlarmShelve {
  dsId: string;
  pointKey: string;
  /** 到期毫秒时间戳；0 = 不过期（仅手动解除） */
  until: number;
  by: string | null;
  createdAt: number;
}

export function listAlarmShelves(drawingId: string): Promise<{ site?: string; items: AlarmShelve[]; total: number }> {
  return request(`/api/drawings/${enc(drawingId)}/alarm-shelves`);
}

/** 搁置点位报警；hours 缺省用服务端默认（SHELVE_TIMEOUT_HOURS，8h），0 = 不过期 */
export function shelveAlarmPoint(drawingId: string, dsId: string, pointKey: string, opts: { hours?: number; by?: string } = {}): Promise<{ items: AlarmShelve[]; total: number }> {
  return request(`/api/drawings/${enc(drawingId)}/alarm-shelves`, {
    method: 'POST',
    body: JSON.stringify({ dsId, pointKey, hours: opts.hours, by: opts.by }),
  });
}

export function unshelveAlarmPoint(drawingId: string, dsId: string, pointKey: string): Promise<{ items: AlarmShelve[]; total: number }> {
  return request(`/api/drawings/${enc(drawingId)}/alarm-shelves/${enc(dsId)}/${enc(pointKey)}`, {
    method: 'DELETE',
  });
}

export function pushHistoryPoints(drawingId: string, points: HistoryPoint[]): Promise<{ saved: number }> {
  return request(`/api/drawings/${enc(drawingId)}/history`, {
    method: 'POST',
    body: JSON.stringify({ points }),
  });
}

export function fetchHistory(
  drawingId: string,
  filter: { key?: string; from?: number; to?: number; limit?: number } = {}
): Promise<{ items: HistoryPoint[]; total: number; oldest?: number | null; newest?: number | null }> {
  const q = new URLSearchParams();
  if (filter.key) q.set('key', filter.key);
  if (filter.from !== undefined) q.set('from', String(filter.from));
  if (filter.to !== undefined) q.set('to', String(filter.to));
  if (filter.limit) q.set('limit', String(filter.limit));
  const qs = q.toString();
  return request(`/api/drawings/${enc(drawingId)}/history${qs ? `?${qs}` : ''}`);
}

// ---- 纯函数工具（评估与展示共用） ----

export function alarmStateOf(ev: Pick<AlarmEvent, 'endedAt' | 'ackAt'>): AlarmState {
  if (ev.endedAt === null || ev.endedAt === undefined) return ev.ackAt ? 'acked' : 'active';
  return ev.ackAt ? 'cleared_acked' : 'cleared';
}

/** 数值化：bool → 1/0；字符串数字 → Number；失败返回 null */
export function toNumeric(v: any): number | null {
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

/**
 * 数值型报警评估。返回：
 * - 'trigger'：满足触发条件（未考虑死区恢复语义之外的判定）
 * - 'recover'：满足恢复条件（越过限值 ± 死区）
 * - null：中间态（维持现状）
 */
export function evalNumericAlarm(alarm: PointAlarm, v: number): 'trigger' | 'recover' | null {
  const hyst = Number(alarm.hysteresis) || 0;
  const isTriggered = (val: number, limit: number, cmp: 'gt' | 'lt') =>
    cmp === 'gt' ? val > limit : val < limit;
  const isRecovered = (val: number, limit: number, cmp: 'gt' | 'lt') => {
    // 恢复必须越过死区，避免临界抖动
    return cmp === 'gt' ? val <= limit - hyst : val >= limit + hyst;
  };
  const parts: Array<{ limit?: number; cmp: 'gt' | 'lt' }> = [];
  if (alarm.type === 'high') parts.push({ limit: alarm.high, cmp: 'gt' });
  if (alarm.type === 'low') parts.push({ limit: alarm.low, cmp: 'lt' });
  if (alarm.type === 'range') {
    parts.push({ limit: alarm.high, cmp: 'gt' });
    parts.push({ limit: alarm.low, cmp: 'lt' });
  }
  let anyTrigger = false;
  let anyRecover = false;
  let hasLimit = false;
  for (const p of parts) {
    if (p.limit === undefined || !Number.isFinite(Number(p.limit))) continue;
    hasLimit = true;
    if (isTriggered(v, Number(p.limit), p.cmp)) anyTrigger = true;
    else if (isRecovered(v, Number(p.limit), p.cmp)) anyRecover = true;
  }
  if (!hasLimit) return null;
  return anyTrigger ? 'trigger' : anyRecover ? 'recover' : null;
}

/** digital 报警评估 */
export function evalDigitalAlarm(alarm: PointAlarm, v: any): 'trigger' | 'recover' | null {
  const tv = alarm.triggerValue;
  if (tv === undefined || tv === null || tv === '') return null;
  const normalize = (x: any) => {
    if (typeof x === 'boolean') return x ? 1 : 0;
    if (typeof x === 'number') return x;
    const s = String(x).trim().toLowerCase();
    if (s === 'true') return 1;
    if (s === 'false') return 0;
    const n = Number(s);
    return Number.isFinite(n) ? n : s;
  };
  const a = normalize(v);
  const b = normalize(tv);
  const eq =
    typeof a === 'number' && typeof b === 'number'
      ? a === b
      : String(a) === String(b);
  return eq ? 'trigger' : 'recover';
}

/** 默认报警文案 */
export function defaultAlarmMessage(alarm: PointAlarm, pointName: string, pointKey: string): string {
  const name = pointName || pointKey;
  const lv = (x: any) => (x === undefined || x === null || x === '' ? '-' : String(x));
  switch (alarm.type) {
    case 'high':
      return `${name} 高限报警（> ${lv(alarm.high)}）`;
    case 'low':
      return `${name} 低限报警（< ${lv(alarm.low)}）`;
    case 'range':
      return `${name} 超范围报警（${lv(alarm.low)} ~ ${lv(alarm.high)}）`;
    case 'digital':
      return `${name} 状态报警（= ${lv(alarm.triggerValue)}）`;
    case 'offline':
      return `${name} 数据静默（超时未上报）`;
    default:
      return `${name} 报警`;
  }
}

/** 通信故障报警默认文案 */
export function defaultCommMessage(dsName: string): string {
  return `${dsName} 通信中断（超时未收到数据）`;
}

export const LEVEL_LABEL: Record<AlarmLevel, string> = {
  info: '提示',
  warning: '警告',
  critical: '严重',
};

export const TYPE_LABEL: Record<AlarmType, string> = {
  high: '高限',
  low: '低限',
  range: '超范围',
  digital: '状态量',
  offline: '数据静默',
  comm: '通信故障',
};
