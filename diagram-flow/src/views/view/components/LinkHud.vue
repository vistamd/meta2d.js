<template>
  <div v-if="visible" class="df-link-bar" :class="overallClass">
    <div class="df-link-overall">
      <span class="dot"></span>
      <span>{{ overallText }}</span>
    </div>
    <div
      v-for="ds in linkState.datasources"
      :key="ds.id"
      class="df-link-chip"
      :class="['is-' + ds.state, { 'is-silent': hasSilent(ds) }]"
      :title="chipTitle(ds)"
    >
      <span class="dot"></span>
      <span class="name">{{ ds.name }}</span>
      <span class="state">{{ stateText(ds) }}</span>
    </div>
  </div>
</template>

<script lang="ts" setup>
/**
 * 运行态链路 HUD：
 * 1) 左下角状态条：逐数据源显示 在线 / 离线（超时） / 等待数据 / 已停用；
 *    数据源在线但存在点位静默时，额外显示「点位静默」计数。
 * 2) 画布置灰层：向 meta2d 的 shadowRoot 注入覆盖层：
 *    - 数据源超时的图元：灰色罩 + grayscale +「数据超时」；
 *    - 仅绑定点位静默的图元：琥珀色罩 +「点位静默」（不误伤同数据源其它图元）。
 * 置灰层不修改图纸数据，数据恢复后自动移除。
 */
import { computed, onBeforeUnmount, onMounted, watch } from 'vue';
import type { Meta2d } from '@meta2d/core';
import { getMonitoredMeta2d, linkState } from '../../../services/linkMonitor';

const visible = computed(() => linkState.attached && linkState.datasources.length > 0);
const anyTimeout = computed(() => linkState.datasources.some((d) => d.state === 'timeout'));
const anyWaiting = computed(() => linkState.datasources.some((d) => d.state === 'waiting'));
const allDisabled = computed(
  () => linkState.datasources.length > 0 && linkState.datasources.every((d) => d.state === 'disabled')
);
function hasSilent(ds: (typeof linkState.datasources)[number]): boolean {
  return ds.state === 'online' && Array.isArray(ds.silentPoints) && ds.silentPoints.length > 0;
}
const silentPointCount = computed(() =>
  linkState.datasources.reduce((n, d) => n + (hasSilent(d) ? d.silentPoints.length : 0), 0)
);
const anySilent = computed(() => silentPointCount.value > 0);
const overallText = computed(() => {
  if (anyTimeout.value) return '链路异常';
  if (anyWaiting.value) return '等待数据';
  if (allDisabled.value) return '无实时数据源';
  if (anySilent.value) return `实时链路正常 · ${silentPointCount.value} 点位静默`;
  return '实时链路正常';
});
const overallClass = computed(() => ({
  'is-bad': anyTimeout.value,
  'is-wait': !anyTimeout.value && anyWaiting.value,
  'is-off': allDisabled.value,
  'is-silent': !anyTimeout.value && !anyWaiting.value && anySilent.value,
}));

function stateText(ds: (typeof linkState.datasources)[number]): string {
  if (ds.state === 'online') {
    if (hasSilent(ds)) return `在线 · ${ds.silentPoints.length} 点位静默`;
    const ago = ds.agoMs == null ? '' : ds.agoMs < 1000 ? '刚刚' : `${Math.floor(ds.agoMs / 1000)}s 前`;
    return `在线${ago ? ' · ' + ago : ''}`;
  }
  if (ds.state === 'timeout') return '离线 · 数据超时';
  if (ds.state === 'waiting') return '等待数据';
  return '已停用';
}
function chipTitle(ds: (typeof linkState.datasources)[number]): string {
  const silent = hasSilent(ds)
    ? `；静默点位：${ds.silentPoints.slice(0, 8).join(', ')}${ds.silentPoints.length > 8 ? ' 等' : ''}`
    : '';
  return `${ds.name} (${ds.type}) 超时阈值 ${ds.timeoutMs}ms，已接收 ${ds.count} 次更新${silent}`;
}

// ---- 置灰层 ----
let layer: HTMLDivElement | null = null;
let pollTimer: ReturnType<typeof setInterval> | undefined;
let attachRetry: ReturnType<typeof setInterval> | undefined;
let boundMeta: Meta2d | null = null;
let lastKey = '';

function onViewChange() {
  renderLayer();
}

function ensureLayer(): HTMLDivElement | null {
  const m = getMonitoredMeta2d() || (document.querySelector('le5le-meta2d') as any);
  const root: ShadowRoot | undefined = m?.shadowRoot;
  if (!root) return null;
  if (!layer || !layer.isConnected || layer.getRootNode() !== root) {
    layer = document.createElement('div');
    layer.className = 'df-stale-layer';
    layer.style.cssText =
      'position:absolute;inset:0;pointer-events:none;overflow:hidden;z-index:60;';
    root.appendChild(layer);
    lastKey = '';
  }
  return layer;
}

function renderLayer(): void {
  const m = (getMonitoredMeta2d() || (document.querySelector('le5le-meta2d') as any)) as any;
  const el = ensureLayer();
  if (!m || !el) return;
  if (boundMeta !== m) {
    boundMeta = m;
    try {
      m.on('translate', onViewChange);
      m.on('scale', onViewChange);
      m.on('resizeView', onViewChange);
      m.on('opened', onViewChange);
    } catch {
      // 事件名不存在时忽略
    }
  }
  const data = m.data || {};
  const scale = data.scale || 1;
  const tx = data.x || 0;
  const ty = data.y || 0;
  const stale = linkState.stalePenIds;
  const silent = linkState.silentPenIds;
  const key = stale.join(',') + '|' + silent.join(',') + '|' + [tx, ty, scale].join(',');
  if (key === lastKey) return;
  lastKey = key;

  el.innerHTML = '';
  if (!stale.length && !silent.length) return;
  const penMap: Map<string, any> = m.penMap || new Map();
  for (const id of stale) appendOverlay(el, penMap, id, 'stale', scale, tx, ty);
  for (const id of silent) appendOverlay(el, penMap, id, 'silent', scale, tx, ty);
}

function appendOverlay(
  el: HTMLDivElement,
  penMap: Map<string, any>,
  id: string,
  kind: 'stale' | 'silent',
  scale: number,
  tx: number,
  ty: number
): void {
  const pen = penMap.get(id);
  if (!pen) return;
  const box = document.createElement('div');
  box.className = kind === 'stale' ? 'df-stale-box' : 'df-silent-box';
  box.dataset.penId = id;
  const w = Math.max(2, (pen.width || 0) * scale);
  const h = Math.max(2, (pen.height || 0) * scale);
  const base =
    `position:absolute;box-sizing:border-box;left:${(pen.x || 0) * scale + tx}px;top:${(pen.y || 0) * scale + ty}px;` +
    `width:${w}px;height:${h}px;border-radius:3px;border:1.5px dashed `;
  if (kind === 'stale') {
    box.style.cssText =
      base + '#8a94a6;background:rgba(120,128,140,0.38);-webkit-backdrop-filter:grayscale(1);backdrop-filter:grayscale(1);';
  } else {
    box.style.cssText = base + '#d97706;background:rgba(245,158,11,0.14);';
  }
  const tag = document.createElement('span');
  tag.className = 'df-overlay-tag';
  tag.textContent = kind === 'stale' ? '数据超时' : '点位静默';
  tag.style.cssText =
    'position:absolute;right:0;top:0;font-size:10px;line-height:1;padding:2px 4px;color:#fff;' +
    'border-radius:0 0 0 4px;white-space:nowrap;' +
    (kind === 'stale' ? 'background:rgba(90,98,110,0.92);' : 'background:rgba(180,83,9,0.92);');
  box.appendChild(tag);
  el.appendChild(box);
}

function cleanupMeta() {
  if (boundMeta) {
    try {
      boundMeta.off('translate', onViewChange);
      boundMeta.off('scale', onViewChange);
      boundMeta.off('resizeView', onViewChange);
      boundMeta.off('opened', onViewChange);
    } catch {
      // ignore
    }
    boundMeta = null;
  }
}

watch(
  () => linkState.stalePenIds.join(',') + '|' + linkState.silentPenIds.join(','),
  () => renderLayer()
);

onMounted(() => {
  // shadowRoot 由父组件 onMounted 中的 createMeta2d 创建，需轮询等待
  renderLayer();
  attachRetry = setInterval(() => {
    if (ensureLayer()) {
      renderLayer();
      if (attachRetry) {
        clearInterval(attachRetry);
        attachRetry = undefined;
      }
    }
  }, 200);
  pollTimer = setInterval(renderLayer, 400);
  window.addEventListener('resize', renderLayer);
});

onBeforeUnmount(() => {
  if (attachRetry) clearInterval(attachRetry);
  if (pollTimer) clearInterval(pollTimer);
  window.removeEventListener('resize', renderLayer);
  cleanupMeta();
  if (layer?.parentNode) layer.parentNode.removeChild(layer);
  layer = null;
});
</script>

<style lang="postcss" scoped>
.df-link-bar {
  position: fixed;
  left: 12px;
  bottom: 12px;
  z-index: 1000;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  max-width: calc(100vw - 24px);
  padding: 6px 10px;
  border-radius: 6px;
  background: rgba(17, 24, 39, 0.86);
  color: #f3f4f6;
  font-size: 12px;
  line-height: 1.2;
  box-shadow: 0 2px 10px rgba(0, 0, 0, 0.25);
  pointer-events: none;
  user-select: none;

  .dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: #9ca3af;
    flex: none;
  }
  .df-link-overall {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-weight: 600;
    .dot { background: #22c55e; }
  }
  &.is-bad .df-link-overall .dot { background: #ef4444; }
  &.is-wait .df-link-overall .dot { background: #f59e0b; }
  &.is-off .df-link-overall .dot { background: #9ca3af; }
  &.is-silent .df-link-overall .dot { background: #f59e0b; }

  .df-link-chip {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 2px 7px;
    border-radius: 4px;
    background: rgba(255, 255, 255, 0.08);
    .name { color: #e5e7eb; max-width: 140px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .state { color: #cbd5e1; }

    &.is-online .dot { background: #22c55e; }
    &.is-online .state { color: #86efac; }
    &.is-silent {
      background: rgba(245, 158, 11, 0.2);
      .dot { background: #f59e0b; }
      .state { color: #fcd34d; }
    }
    &.is-timeout {
      background: rgba(239, 68, 68, 0.22);
      .dot { background: #ef4444; }
      .state { color: #fca5a5; font-weight: 600; }
    }
    &.is-waiting .dot { background: #f59e0b; }
    &.is-waiting .state { color: #fcd34d; }
    &.is-disabled .dot { background: #6b7280; }
    &.is-disabled .state { color: #9ca3af; }
  }
}
</style>
