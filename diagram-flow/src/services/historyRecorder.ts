/**
 * 运行态历史归档（协议无关）。
 *
 * 策略：数据源配置 history: { enabled, intervalMs }，每 intervalMs 对
 * 「最近 interval 内有值更新」的点位写当前值（变化才记，非定时快照），
 * 批量 POST 后端（本地 IndexedDB 模式不归档）。
 *
 * 值来源：alarmEngine 的 lastValues 缓存（valueUpdate 时写入）。
 */
import type { Meta2d } from '@meta2d/core';
import { lastValues } from './alarmEngine';
import { pushHistoryPoints, type HistoryPoint } from './alarms';

export interface HistoryConfig {
  enabled: boolean;
  intervalMs: number;
}

export const DEFAULT_HISTORY_INTERVAL_MS = 5000;
export const MIN_HISTORY_INTERVAL_MS = 1000;
export const MAX_HISTORY_INTERVAL_MS = 3600000;

export function historyConfigOf(ds: any): HistoryConfig | null {
  const h = ds?.history;
  if (!h || typeof h !== 'object' || !h.enabled) return null;
  const n = Number(h.intervalMs) || DEFAULT_HISTORY_INTERVAL_MS;
  return {
    enabled: true,
    intervalMs: Math.min(MAX_HISTORY_INTERVAL_MS, Math.max(MIN_HISTORY_INTERVAL_MS, n)),
  };
}

interface DsRuntime {
  dsId: string;
  dsName: string;
  intervalMs: number;
  points: Array<{ key: string; name: string }>;
  lastFlushAt: number;
}

let drawingId: string | null = null;
let timer: ReturnType<typeof setInterval> | undefined;
let dsRuntimes: DsRuntime[] = [];
let pending: HistoryPoint[] = [];

async function flush(): Promise<void> {
  if (!drawingId || !pending.length) return;
  const batch = pending.splice(0, pending.length);
  try {
    await pushHistoryPoints(drawingId, batch);
  } catch (err) {
    // 失败回滚，下一轮重试；超出 5000 条丢弃最旧，避免内存膨胀
    pending.unshift(...batch);
    if (pending.length > 5000) pending = pending.slice(-5000);
    console.warn('[historyRecorder] flush failed:', (err as Error).message);
  }
}

function tick(now: number): void {
  for (const ds of dsRuntimes) {
    const due = now - ds.lastFlushAt >= ds.intervalMs;
    if (!due) continue;
    ds.lastFlushAt = now;
    for (const p of ds.points) {
      const rec = lastValues.get(`${ds.dsId}\u0000${p.key}`);
      if (!rec) continue;
      // 变化才记：仅归档本 interval 内有更新的点位
      if (now - rec.t > ds.intervalMs * 2) continue;
      const v = rec.v === undefined || rec.v === null ? null : String(rec.v);
      if (v === null || v.length > 64) continue;
      pending.push({ key: p.key, t: rec.t, v });
    }
  }
  if (pending.length) void flush();
}

export function startHistoryRecorder(m: Meta2d, opts: { drawingId?: string | null } = {}): void {
  stopHistoryRecorder();
  drawingId = opts.drawingId ?? null;
  if (!drawingId) return; // 本地模式不归档
  const data: any = (m as any).data || {};
  const dss: any[] = Array.isArray(data.datasources) ? data.datasources : [];
  const now = Date.now();
  dsRuntimes = [];
  for (const ds of dss) {
    const cfg = historyConfigOf(ds);
    if (!cfg) continue;
    const points = (ds.dataPoints || [])
      .filter((p: any) => p?.key)
      .map((p: any) => ({ key: String(p.key), name: String(p.name || '') }));
    if (!points.length) continue;
    dsRuntimes.push({
      dsId: ds.id,
      dsName: ds.name || ds.id,
      intervalMs: cfg.intervalMs,
      points,
      lastFlushAt: now,
    });
  }
  if (!dsRuntimes.length) return;
  timer = setInterval(() => tick(Date.now()), 500);
}

export function stopHistoryRecorder(): void {
  if (timer) {
    clearInterval(timer);
    timer = undefined;
  }
  // 结束前尽力清空队列
  if (pending.length) void flush();
  drawingId = null;
  dsRuntimes = [];
  pending = [];
}
