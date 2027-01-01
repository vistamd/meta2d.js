/**
 * 运行态热切换图纸数据（发布热更新的最后一步）。
 *
 * - 通过 meta2d.open() 用新数据整体替换画布：图元、绑定、触发器、数据源都来自新发布版；
 *   引擎内部 startConnections(true) 会先停掉旧连接，再按新数据源重建（含重新注入的凭据），
 *   不会残留旧 Worker 连接。
 * - 默认保留当前平移/缩放：操作员正在查看的视图不应因后台发布新版本而被重置。
 * - 调用方在切换后需重启链路监控（stop/startLinkMonitor），让 HUD 与新绑定索引同步。
 */
import type { Meta2d } from '@meta2d/core';

export interface HotSwapOptions {
  /** 是否保留当前平移与缩放，默认 true */
  preserveView?: boolean;
}

export interface HotSwapResult {
  preservedView: boolean;
  view: { x: number; y: number; scale: number };
  penCount: number;
}

interface ViewState {
  x: number;
  y: number;
  scale: number;
}

function readView(m: any): ViewState {
  const data = m?.data || {};
  const scale = Number(data.scale);
  return {
    x: Number(data.x) || 0,
    y: Number(data.y) || 0,
    scale: Number.isFinite(scale) && scale > 0 ? scale : 1,
  };
}

export function hotSwapDrawing(meta2d: Meta2d, data: any, options: HotSwapOptions = {}): HotSwapResult {
  if (!data || typeof data !== 'object' || !Array.isArray(data.pens)) {
    throw new Error('热更新数据格式非法（缺少 pens 数组），保留当前版本');
  }
  const m = meta2d as any;
  const preserveView = options.preserveView !== false;
  const before = readView(m);

  m.open(data);

  let preserved = false;
  if (preserveView) {
    try {
      const after = readView(m);
      if (Math.abs(after.scale - before.scale) > 1e-6) {
        m.scale(before.scale, { x: 0, y: 0 });
      }
      m.setViewPosition(before.x, before.y);
      const finalView = readView(m);
      preserved =
        Math.abs(finalView.x - before.x) < 0.5 &&
        Math.abs(finalView.y - before.y) < 0.5 &&
        Math.abs(finalView.scale - before.scale) < 1e-4;
    } catch (err) {
      console.warn('[hotSwap] 恢复视图失败:', err);
      preserved = false;
    }
  }

  return {
    preservedView: preserved,
    view: readView(m),
    penCount: m.penMap?.size ?? 0,
  };
}
