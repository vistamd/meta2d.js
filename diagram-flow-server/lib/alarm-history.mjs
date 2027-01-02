/**
 * 报警事件与历史点位：三驱动共享的规范化与过滤逻辑。
 * 仅做数据整形，不做 IO；各驱动负责持久化与并发控制。
 */

export const ALARM_LEVELS = ['info', 'warning', 'critical'];
export const ALARM_TYPES = ['high', 'low', 'range', 'digital', 'offline', 'comm'];
export const ALARM_MAX_LIMIT = 500;
export const ALARM_EVENTS_CAP = 5000;

/**
 * 历史容量与保留策略（环境变量可配置，三驱动统一口径）：
 * - HISTORY_POINTS_CAP：每图纸历史点位总条数上限（超出丢弃最旧）。默认 200000。
 * - HISTORY_RETENTION_HOURS：保留时长（小时），过期点位在写入路径惰性清理。默认 720（30 天）；0 表示不按时间清理。
 * 容量换算参考（变化才记）：N 点位 × 上报周期 P 秒 × 24h ≈ N×86400/P 条/天。
 */
function envInt(name, def, min, max) {
  const n = Number(process.env[name]);
  if (!Number.isFinite(n) || n < min || n > max) return def;
  return Math.round(n);
}
export const HISTORY_POINTS_CAP = envInt('HISTORY_POINTS_CAP', 200000, 10, 20000000);
export const HISTORY_RETENTION_HOURS = envInt('HISTORY_RETENTION_HOURS', 720, 0, 87600);
/** 文件驱动压实阈值（字节）：JSONL 超过该大小时重写去重 */
export const HISTORY_COMPACT_BYTES = 8 * 1024 * 1024;

/** 保留期截止时间戳（早于该值的点位应清理）；RETENTION=0 时返回 0（不清理） */
export function historyRetentionCutoff(now = Date.now()) {
  if (!HISTORY_RETENTION_HOURS) return 0;
  return now - HISTORY_RETENTION_HOURS * 3600000;
}


const SITE_RE = /^[A-Za-z0-9_-]{1,64}$/;
const KEY_MAX = 200;

export function isValidKey(key) {
  return typeof key === 'string' && key.length > 0 && key.length <= KEY_MAX && !key.includes('\u0000');
}

/** 规范化一条报警事件；非法字段抛 400 */
export function normalizeAlarmEvent(raw, ctx = {}) {
  const err = (msg) => {
    const e = new Error(msg);
    e.status = 400;
    return e;
  };
  if (!raw || typeof raw !== 'object') throw err('event must be an object');
  const dsId = String(raw.dsId || '').slice(0, 64);
  if (!dsId) throw err('dsId required');
  const pointKey = String(raw.pointKey || '');
  if (!isValidKey(pointKey)) throw err('pointKey invalid');
  const type = ALARM_TYPES.includes(raw.type) ? raw.type : null;
  if (!type) throw err(`type must be one of ${ALARM_TYPES.join('/')}`);
  const level = ALARM_LEVELS.includes(raw.level) ? raw.level : 'warning';
  const now = Date.now();
  const startedAt = Number.isFinite(Number(raw.startedAt)) ? Number(raw.startedAt) : now;
  return {
    dsId,
    dsName: String(raw.dsName || dsId).slice(0, 128),
    pointKey,
    pointName: String(raw.pointName || '').slice(0, 128),
    type,
    level,
    message: String(raw.message || '').slice(0, 500),
    value: raw.value === undefined || raw.value === null ? null : String(raw.value).slice(0, 64),
    startedAt,
    endedAt: null,
    ackAt: null,
    ackBy: null,
    drawingId: ctx.drawingId || null,
    site: ctx.site || null,
  };
}

/** 派生展示状态 */
export function alarmStateOf(ev) {
  if (ev.endedAt === null || ev.endedAt === undefined) return ev.ackAt ? 'acked' : 'active';
  return ev.ackAt ? 'cleared_acked' : 'cleared';
}

export function normalizeAlarmFilter(filter = {}) {
  const status = ['active', 'acked', 'cleared', 'cleared_acked', 'unacked'].includes(filter.status)
    ? filter.status
    : undefined;
  const level = ALARM_LEVELS.includes(filter.level) ? filter.level : undefined;
  const limit = Math.max(1, Math.min(ALARM_MAX_LIMIT, Number(filter.limit) || 200));
  const offset = Math.max(0, Math.min(100000, Math.round(Number(filter.offset) || 0)));
  return {
    status,
    level,
    key: isValidKey(filter.key) ? filter.key : undefined,
    from: Number.isFinite(Number(filter.from)) ? Number(filter.from) : undefined,
    to: Number.isFinite(Number(filter.to)) ? Number(filter.to) : undefined,
    limit,
    offset,
  };
}

export function matchAlarmEvent(ev, f) {
  const st = alarmStateOf(ev);
  if (f.status) {
    if (f.status === 'unacked') {
      if (ev.ackAt) return false;
    } else if (st !== f.status) return false;
  }
  if (f.level && ev.level !== f.level) return false;
  if (f.key && ev.pointKey !== f.key) return false;
  if (f.from !== undefined && (ev.startedAt || 0) < f.from) return false;
  if (f.to !== undefined && (ev.startedAt || 0) > f.to) return false;
  return true;
}

/** 规范化历史点位批量写入；单条非法即跳过，返回有效数组 */
export function normalizeHistoryPoints(raw, ctx = {}) {
  const list = Array.isArray(raw) ? raw : raw?.points;
  if (!Array.isArray(list)) {
    const e = new Error('points must be an array');
    e.status = 400;
    throw e;
  }
  const out = [];
  for (const p of list) {
    if (!p || typeof p !== 'object') continue;
    if (!isValidKey(String(p.key || ''))) continue;
    const t = Number(p.t);
    if (!Number.isFinite(t) || t < 0) continue;
    const v = p.v === undefined || p.v === null ? null : String(p.v).slice(0, 64);
    if (v === null) continue;
    out.push({ key: String(p.key), t: Math.round(t), v });
  }
  return out;
}

export function normalizeHistoryFilter(filter = {}) {
  const limit = Math.max(1, Math.min(5000, Number(filter.limit) || 2000));
  return {
    key: isValidKey(filter.key) ? filter.key : undefined,
    from: Number.isFinite(Number(filter.from)) ? Number(filter.from) : undefined,
    to: Number.isFinite(Number(filter.to)) ? Number(filter.to) : undefined,
    limit,
  };
}

export function matchHistoryPoint(p, f) {
  if (f.key && p.key !== f.key) return false;
  if (f.from !== undefined && p.t < f.from) return false;
  if (f.to !== undefined && p.t > f.to) return false;
  return true;
}

// ---- 报警搁置（shelve，ISA-18.2）----

/**
 * 搁置自动超时（小时）：SHELVE_TIMEOUT_HOURS 环境变量，默认 8（ISA-18.2 建议上限）。
 * 0 表示不过期（仅手动解除）。
 */
export const SHELVE_TIMEOUT_HOURS = envInt('SHELVE_TIMEOUT_HOURS', 8, 0, 24 * 365);

/** 搁置条目的唯一键（dsId + pointKey）；comm 事件以 dsId 同时充当 pointKey */
export function shelveItemKey(item) {
  return `${item?.dsId ?? ''}\u0000${item?.pointKey ?? ''}`;
}

/** 规范化搁置条目；非法返回 null。until 为绝对到期毫秒时间戳（0=不过期） */
export function normalizeAlarmShelve(raw, now = Date.now()) {
  if (!raw || typeof raw !== 'object') return null;
  const dsId = String(raw.dsId || '');
  const pointKey = String(raw.pointKey || '');
  if (!dsId || !pointKey || dsId.length > 64 || pointKey.length > 64) return null;
  let until = Number(raw.until);
  if (!Number.isFinite(until) || until < 0) {
    const hours = Number(raw.hours);
    const base = Number.isFinite(hours) && hours > 0 ? hours : SHELVE_TIMEOUT_HOURS;
    until = base > 0 ? now + base * 3600000 : 0;
  } else {
    until = Math.round(until);
  }
  const by = String(raw.by || '').slice(0, 64) || 'operator';
  return { dsId, pointKey, until, by, createdAt: Math.round(Number(raw.createdAt) || now) };
}

/** 过滤已过期条目（until=0 表示不过期） */
export function activeShelves(list, now = Date.now()) {
  return (Array.isArray(list) ? list : []).filter((s) => s && (s.until === 0 || s.until > now));
}

export function validSite(site) {
  return typeof site === 'string' && SITE_RE.test(site);
}
