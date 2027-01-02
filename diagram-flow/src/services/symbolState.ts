/**
 * 图库符号状态化运行态服务（YWCS 0.5.0）。
 *
 * 数据流：通信 Worker → meta2d `rawValueUpdate`（全点位原始值旁路，未按绑定过滤）→
 * 本服务按「图元 properties 中 key='symbolState' 的绑定（bind.id = 点位 key）」建索引，
 * 值经状态映射得到目标态（stop/run/fault），命中即 `meta2d.setValue({ id, image })` 换图
 * （core 的 setValue 检测 image 变化会自动 loadImages，无需额外加载）。
 *
 * 状态图元判定：pen.symbolStates = { stop, run, fault }（data URL，来自工业图库状态符号，
 * 见 editor/services/symbols.ts）。默认映射：0/false/off/close=stop，1/true/on/open=run，
 * 2/fault/error=alarm；pen.symbolStateMap 可按点位值自定义覆盖（key 同样小写匹配）。
 *
 * 设计要点：
 * - 面向数据点：点位值走 rawValueUpdate 旁路，即使该点位同时绑定其他图元属性也不受影响；
 * - 初始同步：页面打开时用报警引擎缓存的最近值（lastValues）做一次回放，
 *   避免点位长时间无变化时状态符号停留在默认停止态；
 * - 图元索引在 penMap 数量变化时自动重建（open() 后图元分批进入，口径与 linkMonitor 一致）；
 * - 仅运行态生效：core 在 Edit 模式不发射 rawValueUpdate，编辑器画布不受影响。
 */

import type { Meta2d } from '@meta2d/core';
import { lastValues } from './alarmEngine';

export type SymbolVariant = 'stop' | 'run' | 'fault';

interface StatePenRef {
  penId: string;
  /** 三态图（data URL） */
  states: Record<SymbolVariant, string>;
  /** 自定义映射（值字符串小写 → 态），缺省用 DEFAULT_MAP */
  map?: Record<string, SymbolVariant>;
  /** 当前已应用的态（避免重复 setValue 触发无谓重绘） */
  current: SymbolVariant;
}

let meta: Meta2d | null = null;
let handler: ((vals: Array<{ dsId: string; key: string; value: any }>) => void) | null = null;
/** pointKey -> 状态图元列表 */
let index = new Map<string, StatePenRef[]>();
let lastPenCount = -1;

/** 默认状态映射（键为值的小写字符串形式） */
const DEFAULT_MAP: Record<string, SymbolVariant> = {
  '0': 'stop', 'false': 'stop', 'off': 'stop', 'stop': 'stop', 'close': 'stop', 'closed': 'stop', 'stopped': 'stop',
  '1': 'run', 'true': 'run', 'on': 'run', 'run': 'run', 'open': 'run', 'running': 'run',
  '2': 'fault', 'fault': 'fault', 'error': 'fault', 'err': 'fault', 'alarm': 'fault',
};

/** 值 → 目标态；无法识别返回 null（保持现状） */
export function mapSymbolValue(value: any, custom?: Record<string, SymbolVariant>): SymbolVariant | null {
  if (value === null || value === undefined) return null;
  const s = String(value).trim().toLowerCase();
  if (!s) return null;
  if (custom && custom[s]) return custom[s];
  return DEFAULT_MAP[s] || null;
}

/**
 * 扫描 penMap 重建 pointKey → 状态图元索引。
 * open() 后图元可能分批进入 penMap，外部可在加载完成后显式调用。
 */
export function refreshSymbolStateIndex(m: Meta2d): number {
  const penMap: Map<string, any> = (m as any).penMap || new Map();
  const next = new Map<string, StatePenRef[]>();
  let count = 0;
  for (const pen of penMap.values()) {
    const states = (pen as any).symbolStates as Record<SymbolVariant, string> | undefined;
    if (!states || !states.stop || !states.run || !states.fault) continue;
    const prop = (pen.properties || []).find(
      (p: any) => p?.key === 'symbolState' && p?.bind?.id,
    );
    if (!prop) continue;
    const pointKey = prop.bind.id as string;
    const ref: StatePenRef = {
      penId: pen.id,
      states: { stop: states.stop, run: states.run, fault: states.fault },
      map: (pen as any).symbolStateMap as Record<string, SymbolVariant> | undefined,
      current: 'stop',
    };
    const list = next.get(pointKey) || [];
    list.push(ref);
    next.set(pointKey, list);
    // 图元当前 image 若已是某态图，标记为该态（避免初始同步重复换图）
    for (const v of ['stop', 'run', 'fault'] as SymbolVariant[]) {
      if (pen.image === states[v]) {
        ref.current = v;
        break;
      }
    }
    count++;
  }
  index = next;
  lastPenCount = (m as any).penMap?.size ?? 0;
  return count;
}

function applyVariant(ref: StatePenRef, v: SymbolVariant): void {
  if (ref.current === v) return;
  const url = ref.states[v];
  if (!url || !meta) return;
  ref.current = v;
  try {
    meta.setValue({ id: ref.penId, image: url });
  } catch (err) {
    // 图元可能已被删除；下次索引重建自然收敛
    console.warn('[symbolState] setValue failed:', (err as Error).message);
  }
}

function handleRawValues(vals: Array<{ dsId: string; key: string; value: any }>): void {
  if (!Array.isArray(vals) || !meta) return;
  // 图元分批进入：数量变化时惰性重建索引（与 linkMonitor 口径一致）
  const penCount = (meta as any).penMap?.size ?? 0;
  if (penCount !== lastPenCount) refreshSymbolStateIndex(meta);

  for (const item of vals) {
    if (!item || typeof item?.key !== 'string') continue;
    const refs = index.get(item.key);
    if (!refs?.length) continue;
    for (const ref of refs) {
      const v = mapSymbolValue(item.value, ref.map);
      if (v) applyVariant(ref, v);
    }
  }
}

/** 初始同步：用报警引擎缓存的最近值回放一次（页面刚打开、点位尚无新值时） */
function initialSync(): void {
  if (!meta) return;
  if (!lastValues?.size) return;
  for (const [pointKey, refs] of index) {
    // rtKey 格式 `${dsId}\u0000${key}`；同 key 多数据源先到先得，任一匹配即可
    for (const [rtKey, rec] of lastValues) {
      if (!rtKey.endsWith(`\u0000${pointKey}`)) continue;
      for (const ref of refs) {
        const v = mapSymbolValue(rec.v, ref.map);
        if (v) applyVariant(ref, v);
      }
      break;
    }
  }
}

export function startSymbolState(m: Meta2d): void {
  stopSymbolState();
  meta = m;
  refreshSymbolStateIndex(m);
  handler = (vals) => handleRawValues(vals);
  (m as any).on('rawValueUpdate', handler);
  initialSync();
}

export function stopSymbolState(): void {
  if (meta && handler) {
    try {
      (meta as any).off('rawValueUpdate', handler);
    } catch {
      // meta2d 可能已销毁
    }
  }
  meta = null;
  handler = null;
  index = new Map();
  lastPenCount = -1;
}
