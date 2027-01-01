import { reactive } from 'vue';
import type { Meta2d, Datasource, DataPoint } from '@meta2d/core';
import { emitter } from './emitter';

/**
 * 图纸级数据源与点位表共享 store。
 * - 数据来源：meta2d.getData().datasources（图纸 JSON 内嵌，随文件保存）
 * - 变更：写回 meta2d，并发 emitter 事件通知各面板刷新
 */
export interface DataPointView extends DataPoint {
  label?: string;
}

export interface WatchdogConfig {
  /** 无数据超时阈值（ms），运行态超过该时长未收到报文即判定链路超时并置灰绑定图元 */
  timeoutMs?: number;
}

const state = reactive<{
  datasources: Datasource[];
  loaded: boolean;
  /** 已修改但尚未重新打开图纸生效的数据源 id（非 SQL 连接需 open() 才会重建） */
  pendingReload: string[];
}>({
  datasources: [],
  loaded: false,
  pendingReload: [],
});

function getMeta2d(): Meta2d | null {
  return document.querySelector('le5le-meta2d') as unknown as Meta2d | null;
}

/** 从画布加载数据源（open 后或首次挂载时调用） */
export function loadDatasources(): Datasource[] {
  const m = getMeta2d();
  if (!m) return state.datasources;
  const ds = (m.getData() as any)?.datasources as Datasource[] | undefined;
  state.datasources = ds ? JSON.parse(JSON.stringify(ds)) : [];
  state.loaded = true;
  return state.datasources;
}

/** 确保已加载（幂等） */
export function ensureLoaded(): void {
  if (!state.loaded) loadDatasources();
}

export function useDatasources() {
  return state;
}

/** 汇总所有数据源的 dataPoints，去重（按 key） */
export function allPoints(): DataPointView[] {
  const map = new Map<string, DataPointView>();
  state.datasources.forEach((ds) => {
    (ds.dataPoints || []).forEach((p) => {
      if (!map.has(p.key)) map.set(p.key, { ...p } as DataPointView);
    });
  });
  return Array.from(map.values());
}

/** 新增或更新数据源；写入画布并广播。needReload=false 用于数据点等无需重建连接的变更 */
export function saveDatasource(ds: Datasource, needReload = true): void {
  const m = getMeta2d();
  const clone = JSON.parse(JSON.stringify(ds));
  const idx = state.datasources.findIndex((d) => d.id === clone.id);
  if (idx >= 0) state.datasources[idx] = clone;
  else state.datasources.push(clone);
  if (m) m.addOrUpdateDatasource(clone);
  if (needReload && !state.pendingReload.includes(clone.id)) {
    state.pendingReload.push(clone.id);
  }
  emitter.emit('datasources-changed');
}

/** 图纸重新打开后，连接已按最新配置重建，清空待生效标记 */
export function markReloaded(): void {
  state.pendingReload = [];
}

/** 删除数据源 */
export function removeDatasource(id: string): void {
  const m = getMeta2d();
  state.datasources = state.datasources.filter((d) => d.id !== id);
  if (m) m.deleteDatasource(id);
  emitter.emit('datasources-changed');
}

/** 在指定数据源下新增数据点 */
export function addPoint(dsId: string, point: DataPoint): boolean {
  const ds = state.datasources.find((d) => d.id === dsId);
  if (!ds) return false;
  ds.dataPoints = ds.dataPoints || [];
  if (ds.dataPoints.some((p) => p.key === point.key)) return false;
  ds.dataPoints.push(point);
  saveDatasource(ds, false);
  return true;
}

/** 删除数据点 */
export function removePoint(dsId: string, key: string): void {
  const ds = state.datasources.find((d) => d.id === dsId);
  if (!ds || !ds.dataPoints) return;
  ds.dataPoints = ds.dataPoints.filter((p) => p.key !== key);
  saveDatasource(ds, false);
}

/** 通知画布重新计算绑定（properties 变更后调用） */
export function recalcBindings(): void {
  const m = getMeta2d();
  if (m) m.calcBoundDataPoints();
}

/** 默认数据源模板 */
export function makeDefaultDatasource(): Datasource {
  return {
    id: 'plc',
    name: 'PLC / EMQX',
    type: 'MQTT',
    connectConfig: {
      url: 'wss://emqx-host:8084/mqtt',
      topics: 'heating/data/station/#',
      options: {
        clientId: 'meta2d-hmi',
        username: '',
        password: '',
        reconnectPeriod: 1000,
      },
    },
    dataPoints: [],
    enable: true,
    // 运行态链路看门狗：超过该时长未收到任何点位更新即判定离线并置灰绑定图元
    watchdog: { timeoutMs: 10000 },
  } as Datasource;
}
