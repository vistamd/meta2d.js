/**
 * 运行态数据链路监控（协议无关）。
 *
 * 引擎的 utility worker 不向主线程回传连接事件，因此本模块以「数据新鲜度」作为链路判据：
 * 监听 meta2d 的 valueUpdate（只在 worker 收到报文并 setValue 时触发），按绑定点位归属到数据源，
 * 数据源在 watchdog.timeoutMs 内无任何值更新即判定为 timeout（断线/超时）。
 *
 * 在数据源在线的前提下，再按点位粒度区分「点位静默」：某绑定点位超过其阈值
 * （点位字段 staleTimeoutMs，未设则用数据源 timeoutMs）未更新，而同数据源其它点位仍在更新，
 * 则该点位标记 silent，仅其绑定的图元显示「点位静默」，不误伤同数据源其它图元。
 *
 * 该判据对 MQTT / WebSocket / HTTP / SSE 等周期上报的数据源均适用；
 * 仅在 Mode.Run 下生效（编辑模式引擎不会把报文写入图元）。
 */
import { reactive } from 'vue';
import type { Meta2d } from '@meta2d/core';

export type LinkState = 'disabled' | 'waiting' | 'online' | 'timeout';
export type LinkPointState = 'waiting' | 'online' | 'silent';

export interface PointLinkStatus {
  key: string;
  /** 点位名称（dataPoints[].name，未配置为空） */
  name: string;
  state: LinkPointState;
  lastAt: number | null;
  agoMs: number | null;
  timeoutMs: number;
}

export interface DsLinkStatus {
  id: string;
  name: string;
  type: string;
  state: LinkState;
  lastAt: number | null;
  /** 距最近一次收到数据的毫秒数，未收到为 null */
  agoMs: number | null;
  /** 收到值更新的次数（按批次计） */
  count: number;
  timeoutMs: number;
  /** 各配置点位的状态（仅在数据源在线时判定 silent） */
  points: PointLinkStatus[];
  /** 数据源在线但超过点位阈值未更新的点位 key 列表 */
  silentPoints: string[];
}

export const DEFAULT_TIMEOUT_MS = 10000;
export const MIN_TIMEOUT_MS = 500;
export const MAX_TIMEOUT_MS = 3600000;

export const linkState = reactive<{
  attached: boolean;
  startedAt: number;
  updatedAt: number;
  datasources: DsLinkStatus[];
  /** 绑定点位所属数据源超时的图元 id 列表（数据源级） */
  stalePenIds: string[];
  /** 仅所绑定点位静默（数据源仍在线）的图元 id 列表 */
  silentPenIds: string[];
}>({
  attached: false,
  startedAt: 0,
  updatedAt: 0,
  datasources: [],
  stalePenIds: [],
  silentPenIds: [],
});

interface PointMeta {
  key: string;
  name: string;
  timeoutMs: number;
}

interface DsMeta {
  id: string;
  name: string;
  type: string;
  enabled: boolean;
  timeoutMs: number;
  points: PointMeta[];
}

let meta: Meta2d | null = null;
let timer: ReturnType<typeof setInterval> | undefined;
let startedAt = 0;
let onValueUpdate: ((vals: any) => void) | null = null;

let dsMeta: DsMeta[] = [];
let pointToDs = new Map<string, string>();
/** penId -> { 属性 key -> 数据点 key } */
let penBindings = new Map<string, Record<string, string>>();
/** dsId -> { firstAt, lastAt, count } */
let dsSeen = new Map<string, { firstAt: number; lastAt: number; count: number }>();
/** `${dsId}\u0000${pointKey}` -> { lastAt, count } */
let pointSeen = new Map<string, { lastAt: number; count: number }>();
let indexedPenCount = -1;

const pointSeenKey = (dsId: string, key: string) => `${dsId}\u0000${key}`;

function clampTimeout(raw: unknown, fallback: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, n));
}

function getTimeout(ds: any): number {
  const raw = Number(ds?.watchdog?.timeoutMs);
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_TIMEOUT_MS;
  return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, raw));
}

function buildIndex(m: Meta2d): void {
  const data: any = (m as any).data || {};
  const dss: any[] = Array.isArray(data.datasources) ? data.datasources : [];
  indexedPenCount = (m as any).penMap?.size ?? 0;
  dsMeta = dss.map((ds) => {
    const timeoutMs = getTimeout(ds);
    const points: PointMeta[] = [];
    for (const p of ds.dataPoints || []) {
      if (!p?.key) continue;
      // 点位可选 staleTimeoutMs：事件型点位可单独调大，未配置时沿用数据源超时阈值
      points.push({ key: String(p.key), name: String(p.name || ''), timeoutMs: clampTimeout(p.staleTimeoutMs, timeoutMs) });
    }
    return {
      id: ds.id,
      name: ds.name || ds.id,
      type: ds.type || '',
      enabled: ds.enable !== false && !ds.connectOnDemand,
      timeoutMs,
      points,
    };
  });

  pointToDs = new Map();
  for (const ds of dss) {
    for (const p of ds.dataPoints || []) {
      if (p?.key && !pointToDs.has(p.key)) pointToDs.set(p.key, ds.id);
    }
  }

  penBindings = new Map();
  const penMap: Map<string, any> = (m as any).penMap || new Map();
  for (const pen of penMap.values()) {
    const props = pen?.properties;
    if (!Array.isArray(props)) continue;
    const map: Record<string, string> = {};
    for (const prop of props) {
      if (prop?.bind?.id) map[prop.key] = prop.bind.id;
    }
    if (Object.keys(map).length) penBindings.set(pen.id, map);
  }
}

function handleValueUpdate(vals: any): void {
  if (!Array.isArray(vals)) return;
  const now = Date.now();
  const touched = new Set<string>();
  for (const item of vals) {
    if (!item || typeof item !== 'object') continue;
    const map = penBindings.get(item.id);
    if (!map) continue;
    for (const propKey of Object.keys(map)) {
      if (!(propKey in item)) continue;
      const pointKey = map[propKey];
      const dsId = pointToDs.get(pointKey);
      if (!dsId) continue;
      touched.add(dsId);
      const pk = pointSeenKey(dsId, pointKey);
      const prec = pointSeen.get(pk) || { lastAt: 0, count: 0 };
      prec.lastAt = now;
      prec.count++;
      pointSeen.set(pk, prec);
    }
  }
  for (const dsId of touched) {
    const rec = dsSeen.get(dsId) || { firstAt: now, lastAt: now, count: 0 };
    rec.lastAt = now;
    rec.count++;
    dsSeen.set(dsId, rec);
  }
}

function tick(): void {
  if (!meta) return;
  // open() 后图元可能分批进入 penMap，数量变化时重建绑定索引
  const penCount = (meta as any).penMap?.size ?? 0;
  if (!dsMeta.length || penCount !== indexedPenCount) {
    buildIndex(meta);
  }
  const now = Date.now();
  const statusMap = new Map<string, LinkState>();
  const silentByDs = new Map<string, Set<string>>();
  const list: DsLinkStatus[] = [];

  for (const ds of dsMeta) {
    const rec = dsSeen.get(ds.id);
    let state: LinkState;
    if (!ds.enabled) {
      state = 'disabled';
    } else {
      const ref = rec ? rec.lastAt : startedAt;
      if (now - ref <= ds.timeoutMs) {
        state = rec ? 'online' : 'waiting';
      } else {
        state = 'timeout';
      }
    }
    statusMap.set(ds.id, state);

    const points: PointLinkStatus[] = [];
    const silentPoints: string[] = [];
    for (const p of ds.points) {
      const prec = pointSeen.get(pointSeenKey(ds.id, p.key));
      let pState: LinkPointState;
      if (state === 'online') {
        // 数据源在线：点位阈值内无更新即为静默。
        // 从未上报过的点位以「数据源首次上线时间」为起点（不能取最近更新，否则会被其它点位的更新无限推迟）；
        // 上报过又停止的点位以自身最近更新时间为起点。
        const ref = prec ? prec.lastAt : (rec ? rec.firstAt : startedAt);
        pState = now - ref <= p.timeoutMs ? 'online' : 'silent';
        if (pState === 'silent') silentPoints.push(p.key);
      } else {
        // 数据源级离线时由整源置灰表达，不重复标记单点静默
        pState = prec && now - prec.lastAt <= p.timeoutMs ? 'online' : 'waiting';
      }
      points.push({
        key: p.key,
        name: p.name,
        state: pState,
        lastAt: prec?.lastAt ?? null,
        agoMs: prec ? Math.max(0, now - prec.lastAt) : null,
        timeoutMs: p.timeoutMs,
      });
    }
    if (silentPoints.length) silentByDs.set(ds.id, new Set(silentPoints));

    list.push({
      id: ds.id,
      name: ds.name,
      type: ds.type,
      state,
      lastAt: rec?.lastAt ?? null,
      agoMs: rec ? Math.max(0, now - rec.lastAt) : null,
      count: rec?.count ?? 0,
      timeoutMs: ds.timeoutMs,
      points,
      silentPoints,
    });
  }

  // 图元置灰：数据源超时优先（数据超时）；否则若任一绑定点位静默 → 点位静默
  const stale = new Set<string>();
  const silent = new Set<string>();
  if (statusMap.size) {
    for (const [penId, map] of penBindings) {
      const pointKeys = Object.values(map);
      let isStale = false;
      for (const pointKey of pointKeys) {
        const dsId = pointToDs.get(pointKey);
        if (dsId && statusMap.get(dsId) === 'timeout') {
          isStale = true;
          break;
        }
      }
      if (isStale) {
        stale.add(penId);
        continue;
      }
      for (const pointKey of pointKeys) {
        const dsId = pointToDs.get(pointKey);
        if (dsId && silentByDs.get(dsId)?.has(pointKey)) {
          silent.add(penId);
          break;
        }
      }
    }
  }

  linkState.updatedAt = now;
  linkState.datasources = list;
  linkState.stalePenIds = Array.from(stale).sort();
  linkState.silentPenIds = Array.from(silent).sort();
}

/** 在运行页打开图纸后调用 */
export function startLinkMonitor(m: Meta2d): void {
  stopLinkMonitor();
  meta = m;
  startedAt = Date.now();
  dsSeen = new Map();
  pointSeen = new Map();
  buildIndex(m);
  onValueUpdate = (vals: any) => handleValueUpdate(vals);
  (m as any).on('valueUpdate', onValueUpdate);
  timer = setInterval(tick, 250);
  linkState.attached = true;
  linkState.startedAt = startedAt;
  tick();
}

export function stopLinkMonitor(): void {
  if (timer) {
    clearInterval(timer);
    timer = undefined;
  }
  if (meta && onValueUpdate) {
    try {
      (meta as any).off('valueUpdate', onValueUpdate);
    } catch {
      // meta2d 可能已销毁
    }
  }
  meta = null;
  onValueUpdate = null;
  indexedPenCount = -1;
  dsMeta = [];
  pointToDs = new Map();
  penBindings = new Map();
  dsSeen = new Map();
  pointSeen = new Map();
  linkState.attached = false;
  linkState.datasources = [];
  linkState.stalePenIds = [];
  linkState.silentPenIds = [];
}

/** 当前监控的画布实例（供置灰层坐标换算使用） */
export function getMonitoredMeta2d(): Meta2d | null {
  return meta;
}
