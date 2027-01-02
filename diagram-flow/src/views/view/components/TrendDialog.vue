<template>
  <div class="run-toolbar">
    <t-button size="small" variant="outline" class="trend-btn" @click="openDialog">
      趋势
    </t-button>
  </div>

  <t-dialog v-model:visible="visible" header="历史趋势" width="760px" :footer="false" top="6vh" @close="stopLive">
    <div class="trend-dialog" data-testid="trend-dialog">
      <div class="trend-controls">
        <t-select v-model="selectedKeys" multiple size="small" :min-collapsed-num="3" placeholder="选择点位" class="trend-keys">
          <t-option v-for="p in pointOptions" :key="p.key" :value="p.key" :label="p.label" />
        </t-select>
        <t-radio-group v-model="rangePreset" variant="default-filled" size="small" @change="onRangeChange">
          <t-radio-button value="3600000">1小时</t-radio-button>
          <t-radio-button value="28800000">8小时</t-radio-button>
          <t-radio-button value="86400000">24小时</t-radio-button>
        </t-radio-group>
        <t-button size="small" variant="outline" :disabled="!series.length" @click="exportCsv">导出 CSV</t-button>
      </div>
      <div class="trend-controls">
        <div class="live-wrap">
          <t-switch v-model="live" size="small" data-testid="trend-live" @change="onLiveToggle" />
          <span class="live-label" :class="{ on: live }">实时{{ live ? '（5s 刷新）' : '' }}</span>
        </div>
        <t-radio-group v-model="axisMode" variant="default-filled" size="small">
          <t-radio-button value="single">单轴</t-radio-button>
          <t-radio-button value="dual">双轴</t-radio-button>
          <t-radio-button value="norm">归一化</t-radio-button>
        </t-radio-group>
        <span v-if="axisMode === 'dual' && rightSeries.length" class="axis-hint">状态量序列已分配到右轴</span>
      </div>
      <div class="trend-chart" data-testid="trend-chart" @mousemove="onChartMove" @mouseleave="cursorT = null">
        <svg v-if="series.length && hasData" :viewBox="`0 0 ${W} ${H}`" preserveAspectRatio="none" class="trend-svg">
          <!-- 网格 -->
          <g stroke="var(--td-component-border, #e7e7e7)" stroke-width="1">
            <line v-for="i in 5" :key="'h' + i" :x1="PAD_L" :y1="PAD_T + ((i - 1) * (H - PAD_T - PAD_B)) / 4" :x2="W - padR" :y2="PAD_T + ((i - 1) * (H - PAD_T - PAD_B)) / 4" />
            <line v-for="i in 6" :key="'v' + i" :x1="PAD_L + ((i - 1) * (W - PAD_L - padR)) / 5" :y1="PAD_T" :x2="PAD_L + ((i - 1) * (W - PAD_L - padR)) / 5" :y2="H - PAD_B" />
          </g>
          <!-- 左 Y 轴刻度 -->
          <text v-for="i in 5" :key="'y' + i" :x="PAD_L - 6" :y="PAD_T + ((i - 1) * (H - PAD_T - PAD_B)) / 4 + 4" text-anchor="end" class="axis-text">
            {{ fmtAxisTick(leftAxis.min === null ? 0 : leftAxisMax - ((i - 1) * (leftAxisMax - leftAxisMin)) / 4, false) }}
          </text>
          <!-- 右 Y 轴刻度（双轴且有右轴序列） -->
          <template v-if="axisMode === 'dual' && rightSeries.length">
            <text v-for="i in 5" :key="'yr' + i" :x="W - padR + 6" :y="PAD_T + ((i - 1) * (H - PAD_T - PAD_B)) / 4 + 4" text-anchor="start" class="axis-text axis-right">
              {{ fmtAxisTick(rightAxisMax - ((i - 1) * (rightAxisMax - rightAxisMin)) / 4, true) }}
            </text>
          </template>
          <!-- X 轴刻度 -->
          <text v-for="i in 5" :key="'x' + i" :x="PAD_L + ((i - 1) * (W - PAD_L - padR)) / 5" :y="H - PAD_B + 14" text-anchor="middle" class="axis-text">
            {{ fmtTimeAxis(xMin + ((i - 1) * (xMax - xMin)) / 5) }}
          </text>
          <!-- 曲线 -->
          <g v-for="(s, si) in series" :key="s.key">
            <polyline
              :points="s.path"
              fill="none"
              :stroke="COLORS[si % COLORS.length]"
              stroke-width="1.6"
              stroke-linejoin="round"
            />
          </g>
          <!-- 十字光标：竖线 + 各序列取值圆点 -->
          <g v-if="cursorT !== null && hasData" class="cursor-g">
            <line :x1="cursorX" :y1="PAD_T" :x2="cursorX" :y2="H - PAD_B" stroke="var(--td-text-color-placeholder, #aaa)" stroke-width="1" stroke-dasharray="3 3" />
            <circle
              v-for="(c, ci) in cursorDots"
              :key="ci"
              :cx="cursorX"
              :cy="c.y"
              r="3.5"
              :fill="COLORS[c.si % COLORS.length]"
              stroke="var(--td-bg-color-container, #fff)"
              stroke-width="1"
            />
          </g>
        </svg>
        <div v-else class="trend-empty">{{ loading ? '加载中…' : '选择点位后加载趋势数据' }}</div>
        <!-- hover 读数 -->
        <div v-if="cursorT !== null && cursorDots.length" class="trend-tooltip" :style="tooltipStyle" data-testid="trend-tooltip">
          <div class="tt-time">{{ fmtTimeFull(cursorT) }}</div>
          <div v-for="(c, ci) in cursorDots" :key="ci" class="tt-row">
            <i :style="{ background: COLORS[c.si % COLORS.length] }"></i>
            <span class="tt-label">{{ series[c.si].label }}</span>
            <span class="tt-value">{{ c.display }}</span>
          </div>
        </div>
        <div class="trend-legend">
          <span v-for="(s, si) in series" :key="s.key" class="legend-item">
            <i :style="{ background: COLORS[si % COLORS.length] }"></i>{{ s.label }}<em v-if="s.axis === 'right'" class="legend-axis">右轴</em>
          </span>
        </div>
        <div v-if="boundaryHint" class="trend-boundary" data-testid="trend-boundary">{{ boundaryHint }}</div>
      </div>
    </div>
  </t-dialog>
</template>

<script lang="ts" setup>
import { computed, ref, watch } from 'vue';
import { MessagePlugin } from 'tdesign-vue-next';
import { fetchHistory, type HistoryPoint } from '../../../services/alarms';
import { linkState } from '../../../services/linkMonitor';

const props = defineProps<{ drawingId?: string | null }>();

const COLORS = ['#0052d9', '#e37318', '#00a870', '#d54941', '#8f5cd6', '#0aa5a5', '#c257a3', '#6b771e'];
const W = 700;
const H = 380;
const PAD_L = 56;
const PAD_R_SINGLE = 16;
const PAD_R_DUAL = 56;
const PAD_T = 16;
const PAD_B = 34;
const LIVE_INTERVAL_MS = 5000;

const visible = ref(false);
const loading = ref(false);
const rangePreset = ref('3600000');
const selectedKeys = ref<string[]>([]);
const raw = ref<HistoryPoint[]>([]);
/** 服务端数据边界（oldest/newest），用于提示容量/保留策略导致的数据缺口 */
const dataBounds = ref<{ oldest: number | null; newest: number | null } | null>(null);

// ---- 实时追加模式（P1-3） ----
const live = ref(false);
let liveTimer: ReturnType<typeof setInterval> | undefined;

function startLive(): void {
  stopLive();
  if (!live.value) return;
  liveTimer = setInterval(() => {
    if (visible.value) void load(true);
  }, LIVE_INTERVAL_MS);
}
function stopLive(): void {
  if (liveTimer) {
    clearInterval(liveTimer);
    liveTimer = undefined;
  }
}
function onLiveToggle(): void {
  if (live.value) {
    startLive();
    void load(true);
  } else {
    stopLive();
  }
}
function onRangeChange(): void {
  void load();
}
watch(visible, (v) => {
  if (!v) stopLive();
});

/** 可选点位：从链路监控的数据源点位取（运行页已配置点位全集；显示 name(key)，P1-8） */
const pointOptions = computed(() => {
  const out: Array<{ key: string; label: string }> = [];
  const seen = new Set<string>();
  for (const ds of linkState.datasources) {
    for (const p of ds.points) {
      if (seen.has(p.key)) continue;
      seen.add(p.key);
      out.push({ key: p.key, label: p.name ? `${p.name}（${p.key}）` : p.key });
    }
  }
  return out;
});

const hasData = computed(() => raw.value.length > 0 && selectedKeys.value.length > 0);

/** 实时模式下窗口固定为 [now-range, now]，历史模式跟随数据 */
const windowNow = ref(Date.now());
const xMin = computed(() => {
  if (live.value) return windowNow.value - Number(rangePreset.value);
  const pts = visibleRaw();
  return pts.length ? Math.min(...pts.map((p) => p.t)) : Date.now() - 3600000;
});
const xMax = computed(() => {
  if (live.value) return windowNow.value;
  const pts = visibleRaw();
  return pts.length ? Math.max(...pts.map((p) => p.t)) : Date.now();
});

// ---- 序列与 Y 轴分配（P1-5：单轴 / 双轴 / 归一化） ----
type AxisMode = 'single' | 'dual' | 'norm';
const axisMode = ref<AxisMode>('single');

const padR = computed(() => (axisMode.value === 'dual' && rightSeries.value.length ? PAD_R_DUAL : PAD_R_SINGLE));

interface SeriesDef {
  key: string;
  label: string;
  pts: Array<{ t: number; v: number }>;
  axis: 'left' | 'right';
  /** 归一化模式：序列自身量程 */
  nMin: number;
  nMax: number;
}

/** 布尔型序列：全部取值近似 0/1（状态量，混画时分配到右轴） */
function isBooleanLike(pts: Array<{ t: number; v: number }>): boolean {
  if (!pts.length) return false;
  return pts.every((p) => Math.abs(p.v) < 1e-6 || Math.abs(p.v - 1) < 1e-6);
}

function numericPts(key: string): Array<{ t: number; v: number }> {
  return raw.value
    .filter((p) => p.key === key && selectedKeys.value.includes(p.key))
    .map((p) => ({ t: p.t, v: Number(p.v) }))
    .filter((p) => Number.isFinite(p.v))
    .sort((a, b) => a.t - b.t);
}

const seriesDefs = computed<SeriesDef[]>(() => {
  const nameBy = new Map(pointOptions.value.map((o) => [o.key, o.label]));
  return selectedKeys.value.map((key) => {
    const pts = numericPts(key);
    let nMin = Math.min(...pts.map((p) => p.v), 0);
    let nMax = Math.max(...pts.map((p) => p.v), 0);
    if (pts.length && nMin === nMax) {
      nMin = nMin === 0 ? -1 : nMin - Math.abs(nMin) * 0.1;
      nMax = nMax === 0 ? 1 : nMax + Math.abs(nMax) * 0.1;
    }
    return {
      key,
      label: nameBy.get(key) || key,
      pts,
      axis: axisMode.value === 'dual' && isBooleanLike(pts) ? 'right' : 'left',
      nMin,
      nMax,
    };
  });
});

const leftSeries = computed(() => seriesDefs.value.filter((s) => s.axis === 'left'));
const rightSeries = computed(() => seriesDefs.value.filter((s) => s.axis === 'right'));

/** 轴量程计算：norm 模式固定 0~1，否则按该轴全部序列取值范围加 8% 边距 */
function axisRange(list: SeriesDef[]): { min: number; max: number } | null {
  if (axisMode.value === 'norm') return { min: 0, max: 1 };
  const vs = list.flatMap((s) => s.pts.map((p) => p.v));
  if (!vs.length) return null;
  const lo = Math.min(...vs);
  const hi = Math.max(...vs);
  if (lo === hi) {
    return lo === 0 ? { min: -1, max: 1 } : { min: lo - Math.abs(lo) * 0.1, max: hi + Math.abs(hi) * 0.1 };
  }
  const pad = (hi - lo) * 0.08;
  return { min: lo - pad, max: hi + pad };
}

const leftAxis = computed(() => axisRange(leftSeries.value) || { min: 0, max: 1 });
const rightAxis = computed(() => axisRange(rightSeries.value) || { min: 0, max: 1 });
const leftAxisMin = computed(() => leftAxis.value.min);
const leftAxisMax = computed(() => leftAxis.value.max);
const rightAxisMin = computed(() => rightAxis.value.min);
const rightAxisMax = computed(() => rightAxis.value.max);

/** 查询范围超出服务端数据边界时给出提示（容量/保留策略所致） */
const boundaryHint = computed(() => {
  const b = dataBounds.value;
  if (!b?.oldest) return '';
  const fmt = (ts: number) => {
    const d = new Date(ts);
    return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  };
  return `服务端数据范围：${fmt(b.oldest)} ~ ${b.newest ? fmt(b.newest) : '-'}（更早数据已被容量/保留策略清理）`;
});

function visibleRaw(): HistoryPoint[] {
  return raw.value.filter((p) => selectedKeys.value.includes(p.key));
}

function yOf(v: number, s: SeriesDef): number {
  let lo: number;
  let hi: number;
  if (axisMode.value === 'norm') {
    const range = s.nMax - s.nMin || 1;
    lo = 0;
    hi = 1;
    v = (v - s.nMin) / range;
  } else if (s.axis === 'right') {
    lo = rightAxis.value.min;
    hi = rightAxis.value.max;
  } else {
    lo = leftAxis.value.min;
    hi = leftAxis.value.max;
  }
  const yspan = hi - lo || 1;
  return PAD_T + (1 - (v - lo) / yspan) * (H - PAD_T - PAD_B);
}

const series = computed(() => {
  const x0 = xMin.value;
  const x1 = xMax.value;
  const span = x1 - x0 || 1;
  const PAD_R = padR.value;
  return seriesDefs.value.map((s, si) => {
    const path = s.pts
      .filter((p) => p.t >= x0 && p.t <= x1)
      .map((p) => {
        const x = PAD_L + ((p.t - x0) / span) * (W - PAD_L - PAD_R);
        const y = yOf(p.v, s);
        return `${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(' ');
    return { key: s.key, label: s.label, path, axis: s.axis, si, pts: s.pts };
  });
});

// ---- 十字光标与 hover 读数（P1-4） ----
const cursorT = ref<number | null>(null);
const cursorX = ref(0);

function onChartMove(e: MouseEvent): void {
  if (!hasData.value) return;
  const svg = (e.currentTarget as HTMLElement).querySelector('svg');
  if (!svg) return;
  const rect = svg.getBoundingClientRect();
  if (!rect.width) return;
  const svgX = ((e.clientX - rect.left) / rect.width) * W;
  if (svgX < PAD_L || svgX > W - padR.value) {
    cursorT.value = null;
    return;
  }
  // 反算时间并吸附到最近样本
  const x0 = xMin.value;
  const x1 = xMax.value;
  const span = x1 - x0 || 1;
  const PAD_R = padR.value;
  const t = x0 + ((svgX - PAD_L) / (W - PAD_L - PAD_R)) * span;
  let best: { t: number } | null = null;
  let bestDist = Infinity;
  for (const s of seriesDefs.value) {
    for (const p of s.pts) {
      const d = Math.abs(p.t - t);
      if (d < bestDist) {
        bestDist = d;
        best = p;
      }
    }
  }
  if (!best) {
    cursorT.value = null;
    return;
  }
  cursorT.value = best.t;
  cursorX.value = PAD_L + ((best.t - x0) / span) * (W - PAD_L - PAD_R);
}

const cursorDots = computed(() => {
  if (cursorT.value === null) return [];
  const out: Array<{ y: number; si: number; display: string }> = [];
  for (const def of seriesDefs.value) {
    if (!def.pts.length) continue;
    // 吸附到该序列在光标时刻附近最近的样本（光标 t 已全局吸附，直接取值）
    let pt = def.pts[0];
    let dist = Math.abs(pt.t - cursorT.value);
    for (const p of def.pts) {
      const d = Math.abs(p.t - cursorT.value);
      if (d < dist) {
        dist = d;
        pt = p;
      }
    }
    // 序列在该时刻无数据（光标吸附自其它序列）时仍显示最近值
    const rawVal = pt.v;
    const display =
      axisMode.value === 'norm'
        ? `${rawVal}（${(((rawVal - def.nMin) / (def.nMax - def.nMin || 1)) * 100).toFixed(0)}%）`
        : String(rawVal);
    out.push({ y: yOf(pt.v, def), si: seriesDefs.value.indexOf(def), display });
  }
  return out;
});

const tooltipStyle = computed(() => {
  if (cursorT.value === null) return {};
  const leftPct = (cursorX.value / W) * 100;
  const flip = leftPct > 62;
  return {
    left: `${leftPct}%`,
    transform: flip ? 'translateX(calc(-100% - 10px))' : 'translateX(10px)',
  };
});

function fmtAxisTick(n: number, _right: boolean): string {
  if (axisMode.value === 'norm') return `${Math.round(n * 100)}%`;
  const v = Number(n.toFixed(Math.abs(n) < 1 ? 3 : Math.abs(n) < 10 ? 2 : 1));
  return String(v);
}
function fmtTimeAxis(t: number) {
  const d = new Date(t);
  const span = xMax.value - xMin.value;
  const base = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return span >= 6 * 3600000 ? `${d.getMonth() + 1}/${d.getDate()} ${base}` : base;
}
function fmtTimeFull(t: number) {
  const d = new Date(t);
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
}

function openDialog() {
  visible.value = true;
  if (!selectedKeys.value.length && pointOptions.value.length) {
    selectedKeys.value = pointOptions.value.slice(0, 2).map((o) => o.key);
  }
  void load();
  if (live.value) startLive();
}

async function load(isLivePoll = false) {
  if (!props.drawingId) {
    if (!isLivePoll) void MessagePlugin.warning('本地模式无历史归档，请使用后端图纸模式');
    return;
  }
  loading.value = true;
  try {
    if (live.value) windowNow.value = Date.now();
    const to = live.value ? windowNow.value : Date.now();
    const from = live.value ? windowNow.value - Number(rangePreset.value) : to - Number(rangePreset.value);
    const res = await fetchHistory(props.drawingId, { from, to, limit: 5000 });
    raw.value = res.items || [];
    dataBounds.value = { oldest: res.oldest ?? null, newest: res.newest ?? null };
  } catch (err) {
    if (!isLivePoll) void MessagePlugin.error('趋势加载失败：' + (err as Error).message);
  } finally {
    loading.value = false;
  }
}

function exportCsv() {
  const head = 'key,time,value';
  const lines = visibleRaw()
    .sort((a, b) => a.t - b.t)
    .map((p) => `${p.key},${new Date(p.t).toISOString()},${p.v}`);
  const blob = new Blob(['\ufeff' + head + '\n' + lines.join('\n')], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'trend.csv';
  a.click();
  URL.revokeObjectURL(a.href);
}
</script>

<style lang="postcss" scoped>
.run-toolbar {
  position: fixed;
  bottom: 14px;
  left: 16px;
  z-index: 60;
  display: flex;
  gap: 8px;
}
</style>

<style lang="postcss">
.trend-dialog {
  display: flex;
  flex-direction: column;
  gap: 10px;
  font-size: 12px;
  .trend-controls {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    .trend-keys { flex: 1; min-width: 220px; }
    .live-wrap {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      .live-label { color: var(--td-text-color-secondary, #666); &.on { color: var(--td-success-color, #00a870); font-weight: 600; } }
    }
    .axis-hint { color: var(--td-text-color-placeholder, #aaa); }
  }
  .trend-chart { position: relative; }
  .trend-svg { width: 100%; height: auto; background: var(--td-bg-color-container, #fff); }
  .axis-text { font-size: 10px; fill: var(--td-text-color-secondary, #888); }
  .axis-right { fill: var(--td-warning-color, #e37318); }
  .cursor-g { pointer-events: none; }
  .trend-empty {
    height: 300px;
    display: flex;
    align-items: center;
    justify-content: center;
    color: var(--td-text-color-placeholder, #aaa);
    border: 1px dashed var(--td-component-border, #e7e7e7);
    border-radius: 6px;
  }
  .trend-tooltip {
    position: absolute;
    top: 10px;
    pointer-events: none;
    background: var(--td-bg-color-container, #fff);
    border: 1px solid var(--td-component-border, #e7e7e7);
    border-radius: 4px;
    box-shadow: 0 2px 8px rgba(0, 0, 0, 0.14);
    padding: 6px 8px;
    min-width: 130px;
    max-width: 240px;
    z-index: 5;
    .tt-time { font-weight: 600; margin-bottom: 4px; white-space: nowrap; }
    .tt-row {
      display: flex;
      align-items: center;
      gap: 6px;
      margin-top: 2px;
      i { width: 12px; height: 3px; border-radius: 2px; flex: none; }
      .tt-label { color: var(--td-text-color-secondary, #666); flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .tt-value { font-weight: 600; white-space: nowrap; }
    }
  }
  .trend-boundary {
    font-size: 11px;
    color: var(--td-text-color-placeholder, #aaa);
    margin-top: 4px;
  }
  .trend-legend {
    display: flex;
    flex-wrap: wrap;
    gap: 12px;
    .legend-item {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      i { width: 14px; height: 3px; border-radius: 2px; display: inline-block; }
      .legend-axis {
        font-style: normal;
        font-size: 10px;
        color: var(--td-warning-color, #e37318);
        border: 1px solid currentColor;
        border-radius: 2px;
        padding: 0 2px;
      }
    }
  }
}
</style>
