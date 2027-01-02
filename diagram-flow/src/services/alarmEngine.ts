/**
 * 运行态报警引擎（协议无关）。
 *
 * 评估位置：浏览器主线程。监听 meta2d `rawValueUpdate`（通信 Worker 的数据点
 * 原始值旁路，未按图元绑定过滤），按 {dsId,key,value} 直接评估
 * dataPoints[].alarm 定义的规则——报警与画面绑定完全解耦。
 * offline 报警复用 linkMonitor 的点位静默判定（数据源在线但该点位超时未上报）。
 *
 * 持久化：提供 drawingId（后端图纸模式）时，事件批量写后端（1s 合并），
 * 恢复/确认回写；本地 IndexedDB 模式仅内存态。页面打开时拉取未恢复事件重建状态。
 *
 * 同时维护最近值缓存 lastValues（供历史归档 historyRecorder 使用）。
 */
import { reactive } from 'vue';
import type { Meta2d } from '@meta2d/core';
import { linkState } from './linkMonitor';
import { operatorIdentity, currentUser } from './auth';
import {
  type AlarmEvent,
  type AlarmShelve,
  type PointAlarm,
  type DsCommAlarm,
  pushAlarmEvents,
  closeAlarmEvent,
  ackAlarmEventRemote,
  fetchAlarmEvents,
  listAlarmShelves,
  shelveAlarmPoint,
  unshelveAlarmPoint,
  defaultAlarmMessage,
  defaultCommMessage,
  evalNumericAlarm,
  evalDigitalAlarm,
  toNumeric,
  alarmStateOf,
} from './alarms';

export interface RuntimeAlarmEvent extends AlarmEvent {
  /** 本地标记：待服务端确认 id（本地模式下 id 为内存生成） */
  _local?: boolean;
}

export const alarmState = reactive<{
  attached: boolean;
  /** 未恢复事件（active + acked），按 startedAt 倒序 */
  events: RuntimeAlarmEvent[];
  /** 最近 200 条历史事件（面板历史 Tab 本轮运行缓存，完整历史走后端查询） */
  recentCleared: RuntimeAlarmEvent[];
  /** 当前有效搁置列表（点位级，未过期） */
  shelved: AlarmShelve[];
}>({
  attached: false,
  events: [],
  recentCleared: [],
  shelved: [],
});

/** 搁置默认时长（小时）；与后端 SHELVE_TIMEOUT_HOURS 默认一致 */
export const SHELVE_HOURS_DEFAULT = 8;

/** 操作员名（P1-8；0.7.0 起已登录用户恒用会话用户名，未登录回退 legacy localStorage） */
const OPERATOR_KEY = 'ywcs_operator';
export function getOperatorName(): string {
  return operatorIdentity();
}
export function setOperatorName(name: string): void {
  // 会话身份优先：登录状态下操作员名由登录决定，忽略手改（兼容期保留未登录时的手工输入）
  if (currentUser.value) return;
  const v = name.trim().slice(0, 64);
  if (v) localStorage.setItem(OPERATOR_KEY, v);
  else localStorage.removeItem(OPERATOR_KEY);
}

export function unackCount(): number {
  return (
    alarmState.events.filter((e) => !e.ackAt && !isShelved(e.dsId, e.pointKey)).length +
    alarmState.recentCleared.filter((e) => !e.ackAt && !isShelved(e.dsId, e.pointKey)).length
  );
}

// ---- 配置索引 ----

interface AlarmMeta {
  dsId: string;
  dsName: string;
  pointKey: string;
  pointName: string;
  alarm: PointAlarm;
}

interface PointRuntime {
  meta: AlarmMeta;
  /** 已生成事件的 id（后端或内存）；无则未处于报警态 */
  eventId: string | null;
  /** 触发条件首次满足时刻（minDurationMs 去抖用） */
  pendingSince: number | null;
  /** 最近评估结果 */
  lastEval: 'trigger' | 'recover' | null;
}

/** 数据源级通信故障运行时（ds.commAlarm 配置，linkMonitor timeout 判定） */
interface CommRuntime {
  dsId: string;
  dsName: string;
  config: DsCommAlarm;
  /** 已生成事件的 id；无则未处于报警态 */
  eventId: string | null;
  /** 超时首次满足时刻（minDurationMs 去抖用） */
  pendingSince: number | null;
}

let meta: Meta2d | null = null;
let drawingId: string | null = null;
let timer: ReturnType<typeof setInterval> | undefined;
let flushTimer: ReturnType<typeof setInterval> | undefined;
let onValueUpdate: ((vals: any) => void) | null = null;

/** pointKey -> AlarmMeta（多数据源同 key 时先到先得，与 linkMonitor 口径一致） */
let alarmIndex = new Map<string, AlarmMeta>();
/** `${dsId}\u0000${key}` -> 运行时 */
let runtimes = new Map<string, PointRuntime>();
/** dsId -> 通信故障运行时 */
let commRuntimes = new Map<string, CommRuntime>();
/** `${dsId}\u0000${key}` -> 搁置条目（点位级；comm 事件 key 为 rtKey(dsId, dsId)） */
let shelvedMap = new Map<string, AlarmShelve>();

/** 最近值缓存：`${dsId}\u0000${pointKey}` -> { v, t }（供 historyRecorder 复用） */
export const lastValues = new Map<string, { v: any; t: number }>();

const rtKey = (dsId: string, key: string) => `${dsId}\u0000${key}`;

// ---- 待写后端队列 ----
let pendingRaise: RuntimeAlarmEvent[] = [];
let pendingClose: Array<{ eventId: string; endedAt: number }> = [];

function buildIndex(m: Meta2d): void {
  const data: any = (m as any).data || {};
  const dss: any[] = Array.isArray(data.datasources) ? data.datasources : [];
  alarmIndex = new Map();
  for (const ds of dss) {
    for (const p of ds.dataPoints || []) {
      if (!p?.key) continue;
      const alarm = (p as any).alarm as PointAlarm | undefined;
      if (!alarm || !alarm.enabled) continue;
      if (!alarmIndex.has(p.key)) {
        alarmIndex.set(p.key, {
          dsId: ds.id,
          dsName: ds.name || ds.id,
          pointKey: p.key,
          pointName: p.name || '',
          alarm,
        });
      }
    }
  }
  // 为新增配置补运行时
  for (const m2 of alarmIndex.values()) {
    const k = rtKey(m2.dsId, m2.pointKey);
    if (!runtimes.has(k)) {
      runtimes.set(k, { meta: m2, eventId: null, pendingSince: null, lastEval: null });
    }
  }
  // 通信故障运行时：重建但保留进行中的事件 id 与去抖起点（buildIndex 每 tick 执行）
  const nextComm = new Map<string, CommRuntime>();
  for (const ds of dss) {
    const cfg = (ds as any).commAlarm as DsCommAlarm | undefined;
    if (!cfg || !cfg.enabled) continue;
    const prev = commRuntimes.get(ds.id);
    nextComm.set(ds.id, {
      dsId: ds.id,
      dsName: ds.name || ds.id,
      config: cfg,
      eventId: prev?.eventId ?? null,
      pendingSince: prev?.pendingSince ?? null,
    });
  }
  commRuntimes = nextComm;
}

// ---- 搁置（shelve，ISA-18.2）----

function isShelved(dsId: string, pointKey: string): boolean {
  return shelvedMap.has(rtKey(dsId, pointKey));
}

/** 搁置到期清理（tick 调用）；返回是否有条目被移除 */
function expireShelves(now: number): boolean {
  let removed = false;
  for (const [k, s] of shelvedMap) {
    if (s.until > 0 && s.until <= now) {
      shelvedMap.delete(k);
      removed = true;
    }
  }
  if (removed) alarmState.shelved = [...shelvedMap.values()];
  return removed;
}

/** 点位是否被搁置（UI 查询：活动列表灰显与未确认计数排除） */
export function isShelvedPoint(dsId: string, pointKey: string): boolean {
  return isShelved(dsId, pointKey);
}

/** 搁置点位报警（UI 调用）：后端持久化 + 审计（后端模式），本地模式仅内存 */
export async function shelvePoint(dsId: string, pointKey: string, hours?: number): Promise<void> {
  const by = getOperatorName();
  if (drawingId) {
    const res = await shelveAlarmPoint(drawingId, dsId, pointKey, { hours, by });
    shelvedMap = new Map(res.items.map((s) => [rtKey(s.dsId, s.pointKey), s]));
  } else {
    const h = Number(hours) > 0 ? Number(hours) : SHELVE_HOURS_DEFAULT;
    const now = Date.now();
    shelvedMap.set(rtKey(dsId, pointKey), { dsId, pointKey, until: now + h * 3600000, by, createdAt: now });
  }
  alarmState.shelved = [...shelvedMap.values()];
}

/** 解除搁置（UI 调用） */
export async function unshelvePoint(dsId: string, pointKey: string): Promise<void> {
  if (drawingId) {
    const res = await unshelveAlarmPoint(drawingId, dsId, pointKey);
    shelvedMap = new Map(res.items.map((s) => [rtKey(s.dsId, s.pointKey), s]));
  } else {
    shelvedMap.delete(rtKey(dsId, pointKey));
  }
  alarmState.shelved = [...shelvedMap.values()];
  // 解除后立即重评估（offline/comm 判定在 tick）
  tick();
}

async function loadShelves(): Promise<void> {
  if (!drawingId) return;
  try {
    const res = await listAlarmShelves(drawingId);
    shelvedMap = new Map((res.items || []).map((s) => [rtKey(s.dsId, s.pointKey), s]));
    alarmState.shelved = [...shelvedMap.values()];
  } catch (err) {
    console.warn('[alarmEngine] load shelves failed:', (err as Error).message);
  }
}

function makeLocalId(): string {
  return `local_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`;
}

function raiseAlarm(rt: PointRuntime, value: any, now: number): void {
  const meta2 = rt.meta;
  const ev: RuntimeAlarmEvent = {
    id: makeLocalId(),
    dsId: meta2.dsId,
    dsName: meta2.dsName,
    pointKey: meta2.pointKey,
    pointName: meta2.pointName,
    type: meta2.alarm.type,
    level: meta2.alarm.level || 'warning',
    message:
      meta2.alarm.message?.trim() || defaultAlarmMessage(meta2.alarm, meta2.pointName, meta2.pointKey),
    value: value === undefined || value === null ? null : String(value).slice(0, 64),
    startedAt: now,
    endedAt: null,
    ackAt: null,
    ackBy: null,
    _local: true,
  };
  rt.eventId = ev.id;
  rt.pendingSince = null;
  alarmState.events.unshift(ev);
  if (alarmState.events.length > 200) alarmState.events.pop();
  if (drawingId) pendingRaise.push({ ...ev });
}

async function closeAlarm(rt: PointRuntime, now: number): Promise<void> {
  const id = rt.eventId;
  rt.eventId = null;
  rt.pendingSince = null;
  rt.lastEval = null;
  if (!id) return;
  const ev = alarmState.events.find((x) => x.id === id);
  if (ev) {
    ev.endedAt = now;
    alarmState.recentCleared.unshift({ ...ev });
    if (alarmState.recentCleared.length > 200) alarmState.recentCleared.pop();
    alarmState.events = alarmState.events.filter((x) => x.id !== id);
  }
  if (drawingId && !id.startsWith('local_')) {
    pendingClose.push({ eventId: id, endedAt: now });
  }
}

function evaluateValue(rt: PointRuntime, v: any, now: number): void {
  const alarm = rt.meta.alarm;
  if (alarm.type === 'offline') return; // 由 tick 按 linkMonitor 判定
  let verdict: 'trigger' | 'recover' | null = null;
  if (alarm.type === 'digital') {
    verdict = evalDigitalAlarm(alarm, v);
  } else {
    const n = toNumeric(v);
    if (n === null) return;
    verdict = evalNumericAlarm(alarm, n);
  }
  rt.lastEval = verdict;
  if (verdict === 'trigger') {
    if (rt.eventId || isShelved(rt.meta.dsId, rt.meta.pointKey)) return; // 已在报警态 / 已搁置
    const dur = Number(alarm.minDurationMs) || 0;
    if (dur > 0) {
      if (rt.pendingSince === null) rt.pendingSince = now;
      if (now - rt.pendingSince < dur) return;
    }
    raiseAlarm(rt, v, now);
  } else if (verdict === 'recover') {
    if (rt.pendingSince !== null) rt.pendingSince = null;
    if (rt.eventId) void closeAlarm(rt, now);
  }
}

function handleRawValues(vals: Array<{ dsId: string; key: string; value: any }>): void {
  if (!Array.isArray(vals)) return;
  const now = Date.now();
  for (const item of vals) {
    if (!item || typeof item?.key !== 'string' || !item.dsId) continue;
    const k = rtKey(item.dsId, item.key);
    // 最近值缓存（供历史归档；覆盖全部配置点位，与画面绑定无关）
    lastValues.set(k, { v: item.value, t: now });
    const rt = runtimes.get(k);
    if (rt) evaluateValue(rt, item.value, now);
  }
}

/** offline 报警：数据源在线但点位静默（linkMonitor 判定）；支持 minDurationMs 去抖 */
function evaluateOffline(now: number): void {
  const silentByPoint = new Map<string, boolean>();
  for (const ds of linkState.datasources) {
    if (ds.state !== 'online') continue;
    for (const key of ds.silentPoints || []) silentByPoint.set(key, true);
  }
  for (const rt of runtimes.values()) {
    if (rt.meta.alarm.type !== 'offline') continue;
    if (isShelved(rt.meta.dsId, rt.meta.pointKey)) continue;
    const silent = silentByPoint.get(rt.meta.pointKey) === true;
    if (silent && !rt.eventId) {
      const dur = Number(rt.meta.alarm.minDurationMs) || 0;
      if (dur > 0) {
        if (rt.pendingSince === null) rt.pendingSince = now;
        if (now - rt.pendingSince < dur) continue;
      }
      raiseAlarm(rt, null, now);
    } else if (!silent && rt.eventId) {
      void closeAlarm(rt, now);
    } else if (!silent) {
      rt.pendingSince = null; // 恢复上报，去抖计时重置
    }
  }
}

function raiseCommAlarm(cr: CommRuntime, now: number): void {
  const ev: RuntimeAlarmEvent = {
    id: makeLocalId(),
    dsId: cr.dsId,
    dsName: cr.dsName,
    pointKey: cr.dsId, // 数据源级事件无点位，用 dsId 占位（服务端要求 pointKey 非空）
    pointName: cr.dsName,
    type: 'comm',
    level: cr.config.level || 'critical',
    message: cr.config.message?.trim() || defaultCommMessage(cr.dsName),
    value: null,
    startedAt: now,
    endedAt: null,
    ackAt: null,
    ackBy: null,
    _local: true,
  };
  cr.eventId = ev.id;
  alarmState.events.unshift(ev);
  if (alarmState.events.length > 200) alarmState.events.pop();
  if (drawingId) pendingRaise.push({ ...ev });
}

async function closeCommAlarm(cr: CommRuntime, now: number): Promise<void> {
  const id = cr.eventId;
  cr.eventId = null;
  if (!id) return;
  const ev = alarmState.events.find((x) => x.id === id);
  if (ev) {
    ev.endedAt = now;
    alarmState.recentCleared.unshift({ ...ev });
    if (alarmState.recentCleared.length > 200) alarmState.recentCleared.pop();
    alarmState.events = alarmState.events.filter((x) => x.id !== id);
  }
  if (drawingId && !id.startsWith('local_')) {
    pendingClose.push({ eventId: id, endedAt: now });
  }
}

/** comm 报警：数据源级链路超时（linkMonitor state === 'timeout'），恢复上线即清警；支持 minDurationMs 去抖 */
function evaluateComm(now: number): void {
  if (!commRuntimes.size) return;
  const stateByDs = new Map<string, string>();
  for (const ds of linkState.datasources) stateByDs.set(ds.id, ds.state);
  for (const cr of commRuntimes.values()) {
    if (isShelved(cr.dsId, cr.dsId)) continue; // comm 事件 pointKey 用 dsId 占位
    const st = stateByDs.get(cr.dsId);
    if (st === 'timeout' && !cr.eventId) {
      const dur = Number(cr.config.minDurationMs) || 0;
      if (dur > 0) {
        if (cr.pendingSince === null) cr.pendingSince = now;
        if (now - cr.pendingSince < dur) continue;
      }
      cr.pendingSince = null;
      raiseCommAlarm(cr, now);
    } else if (st && st !== 'timeout' && cr.eventId) {
      cr.pendingSince = null;
      void closeCommAlarm(cr, now);
    } else if (st && st !== 'timeout') {
      cr.pendingSince = null;
    }
  }
}

function tick(): void {
  if (!meta) return;
  const penCount = (meta as any).penMap?.size ?? 0;
  buildIndex(meta);
  void penCount;
  const now = Date.now();
  expireShelves(now);
  // minDurationMs 去抖：条件持续满足的点位评估触发
  for (const rt of runtimes.values()) {
    if (
      rt.pendingSince !== null &&
      !rt.eventId &&
      rt.lastEval === 'trigger' &&
      !isShelved(rt.meta.dsId, rt.meta.pointKey)
    ) {
      const dur = Number(rt.meta.alarm.minDurationMs) || 0;
      if (dur > 0 && now - rt.pendingSince >= dur) raiseAlarm(rt, lastValues.get(rtKey(rt.meta.dsId, rt.meta.pointKey))?.v ?? null, now);
    }
  }
  evaluateOffline(now);
  evaluateComm(now);
}

async function flush(): Promise<void> {
  if (!drawingId) return;
  const raises = pendingRaise.splice(0, pendingRaise.length);
  const closes = pendingClose.splice(0, pendingClose.length);
  try {
    if (raises.length) {
      const payload = raises.map(({ _local, ...ev }) => ev);
      const res = await pushAlarmEvents(drawingId, payload as AlarmEvent[]);
      // 以服务端 id 替换本地 id
      res.items?.forEach((srv, i) => {
        const local = raises[i];
        if (!srv?.id || local.id.startsWith('evt_')) return;
        const ev = alarmState.events.find((x) => x.id === local.id);
        const rc = alarmState.recentCleared.find((x) => x.id === local.id);
        if (ev) ev.id = srv.id;
        if (rc) rc.id = srv.id;
        for (const rt of runtimes.values()) {
          if (rt.eventId === local.id) rt.eventId = srv.id;
        }
        for (const cr of commRuntimes.values()) {
          if (cr.eventId === local.id) cr.eventId = srv.id;
        }
      });
    }
    for (const c of closes) {
      await closeAlarmEvent(drawingId, c.eventId, c.endedAt);
    }
  } catch (err) {
    // 网络失败回滚队列，等待下轮重试（避免丢事件）
    pendingRaise.unshift(...raises);
    pendingClose.unshift(...closes);
    console.warn('[alarmEngine] flush failed:', (err as Error).message);
  }
}

async function restoreActive(): Promise<void> {
  if (!drawingId) return;
  try {
    const res = await fetchAlarmEvents(drawingId, { status: 'active', limit: 500 });
    const ackedRes = await fetchAlarmEvents(drawingId, { status: 'acked', limit: 500 }).catch(() => ({ items: [] }));
    const all = [...(res.items || []), ...(ackedRes.items || [])];
    for (const ev of all) {
      if (ev.type === 'comm') {
        // 数据源级通信故障事件：按 commRuntimes 重建
        const cr = commRuntimes.get(ev.dsId);
        if (!cr || cr.eventId) continue;
        cr.eventId = ev.id;
        alarmState.events.push({ ...ev, _local: false });
        continue;
      }
      const meta2 = alarmIndex.get(ev.pointKey);
      if (!meta2 || meta2.dsId !== ev.dsId) continue; // 配置已删除的事件不重建
      const rt = runtimes.get(rtKey(ev.dsId, ev.pointKey));
      if (!rt) continue;
      if (!rt.eventId) {
        rt.eventId = ev.id;
        alarmState.events.push({ ...ev, _local: false });
      }
    }
    alarmState.events.sort((a, b) => b.startedAt - a.startedAt);
  } catch (err) {
    console.warn('[alarmEngine] restore failed:', (err as Error).message);
  }
}

export function startAlarmEngine(m: Meta2d, opts: { drawingId?: string | null } = {}): void {
  stopAlarmEngine();
  meta = m;
  drawingId = opts.drawingId ?? null;
  buildIndex(m);
  onValueUpdate = (vals: any) => handleRawValues(vals);
  (m as any).on('rawValueUpdate', onValueUpdate);
  timer = setInterval(tick, 500);
  flushTimer = setInterval(() => void flush(), 1000);
  alarmState.attached = true;
  tick();
  void restoreActive();
  void loadShelves();
}

export function stopAlarmEngine(): void {
  if (timer) {
    clearInterval(timer);
    timer = undefined;
  }
  if (flushTimer) {
    clearInterval(flushTimer);
    flushTimer = undefined;
  }
  if (meta && onValueUpdate) {
    try {
      // 订阅的是 rawValueUpdate，解绑必须用同一事件名
      (meta as any).off('rawValueUpdate', onValueUpdate);
    } catch {
      // meta2d 可能已销毁
    }
  }
  // 热更新/页面关闭前：把已恢复事件从活动列表归档（内存态）
  meta = null;
  onValueUpdate = null;
  drawingId = null;
  alarmIndex = new Map();
  runtimes = new Map();
  commRuntimes = new Map();
  shelvedMap = new Map();
  alarmState.shelved = [];
  lastValues.clear();
  pendingRaise = [];
  pendingClose = [];
  alarmState.attached = false;
  alarmState.events = [];
  alarmState.recentCleared = [];
}

/** 确认报警（UI 调用）：本地立即生效，后端持久化；by 缺省取操作员名（localStorage） */
export async function ackAlarm(ev: RuntimeAlarmEvent, by?: string): Promise<void> {
  if (ev.ackAt) return;
  const actor = by || getOperatorName();
  ev.ackAt = Date.now();
  ev.ackBy = actor;
  if (drawingId && !ev.id.startsWith('local_')) {
    try {
      await ackAlarmEventRemote(drawingId, ev.id, actor);
    } catch (err) {
      console.warn('[alarmEngine] ack failed:', (err as Error).message);
    }
  }
}

/** 批量确认全部未确认报警（实时 + 本轮已恢复；搁置点位除外），返回确认条数 */
export async function ackAll(by?: string): Promise<number> {
  const targets = [...alarmState.events, ...alarmState.recentCleared].filter(
    (e) => !e.ackAt && !isShelved(e.dsId, e.pointKey)
  );
  let n = 0;
  for (const ev of targets) {
    try {
      await ackAlarm(ev, by);
      n++;
    } catch {
      // 单条失败不中断其余确认
    }
  }
  return n;
}

export { alarmStateOf };
