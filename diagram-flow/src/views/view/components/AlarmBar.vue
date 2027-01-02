<template>
  <div v-if="alarmState.attached" class="alarm-bar" :class="{ 'has-alarm': unacked > 0 }" :data-level="topLevel" @click="visible = true">
    <span class="alarm-icon">{{ topLevel === 'critical' ? '◉' : topLevel === 'warning' ? '◎' : '○' }}</span>
    <span class="alarm-count" data-testid="alarm-unack-count">{{ unacked }}</span>
    <span class="alarm-label">{{ unacked > 0 ? '未确认报警' : '报警' }}</span>
    <t-tooltip :content="soundEnabled ? '关闭声音提示' : '开启声音提示（critical 报警）'">
      <button
        class="sound-toggle"
        :class="{ on: soundEnabled }"
        data-testid="alarm-sound-toggle"
        @click.stop="toggleSound"
      >
        {{ soundEnabled ? '🔊' : '🔇' }}
      </button>
    </t-tooltip>
  </div>

  <t-drawer v-model:visible="visible" header="报警" size="520px" :footer="false" class="alarm-drawer-wrap">
    <div class="alarm-panel">
      <t-radio-group v-model="tab" variant="default-filled" size="small">
        <t-radio-button value="active">实时报警（{{ alarmState.events.length }}）</t-radio-button>
        <t-radio-button value="history">历史查询</t-radio-button>
      </t-radio-group>

      <template v-if="tab === 'active'">
        <div class="active-toolbar">
          <span class="active-hint">活动 {{ alarmState.events.length }} · 本轮已恢复 {{ alarmState.recentCleared.length }}</span>
          <t-button
            size="small"
            variant="outline"
            class="ack-all-btn"
            data-testid="ack-all-btn"
            :disabled="unacked === 0 || ackingAll"
            :loading="ackingAll"
            @click="onAckAll"
          >
            全部确认{{ unacked > 0 ? `（${unacked}）` : '' }}
          </t-button>
        </div>
        <div v-if="!alarmState.events.length" class="empty">暂无活动报警</div>
        <div
          v-for="ev in alarmState.events"
          :key="ev.id"
          class="alarm-item"
          :class="'lv-' + ev.level"
          :data-pointkey="ev.pointKey"
        >
          <div class="row-1">
            <t-tag :theme="levelTheme(ev.level)" size="small">{{ LEVEL_LABEL[ev.level] }}</t-tag>
            <t-tag variant="outline" size="small">{{ TYPE_LABEL[ev.type] }}</t-tag>
            <span class="msg">{{ ev.message }}</span>
          </div>
          <div class="row-2">
            <span class="meta">{{ ev.dsName }}{{ ev.type !== 'comm' ? ' · ' + ev.pointKey : '' }}{{ ev.value !== null ? ' · ' + ev.value : '' }}</span>
            <span class="time">{{ fmtTime(ev.startedAt) }}</span>
            <t-button
              size="small"
              variant="outline"
              class="ack-btn"
              :disabled="!!ev.ackAt"
              @click="onAck(ev)"
            >
              {{ ev.ackAt ? '已确认' : '确认' }}
            </t-button>
          </div>
        </div>
        <template v-if="alarmState.recentCleared.length">
          <div class="sub-title">本轮已恢复（{{ alarmState.recentCleared.length }}）</div>
          <div
            v-for="ev in alarmState.recentCleared"
            :key="ev.id"
            class="alarm-item is-cleared"
            :class="'lv-' + ev.level"
          >
            <div class="row-1">
              <t-tag theme="success" size="small">已恢复</t-tag>
              <t-tag :theme="levelTheme(ev.level)" variant="light" size="small">{{ LEVEL_LABEL[ev.level] }}</t-tag>
              <span class="msg">{{ ev.message }}</span>
            </div>
            <div class="row-2">
              <span class="meta">{{ ev.dsName }} · {{ ev.pointKey }}</span>
              <span class="time">{{ fmtTime(ev.startedAt) }} → {{ fmtTime(ev.endedAt || 0) }}</span>
              <t-button size="small" variant="outline" class="ack-btn" :disabled="!!ev.ackAt" @click="onAck(ev)">
                {{ ev.ackAt ? '已确认' : '确认' }}
              </t-button>
            </div>
          </div>
        </template>
      </template>

      <template v-else>
        <div class="query-bar">
          <t-date-range-picker
            v-model="range"
            size="small"
            :disable-date="() => false"
            allow-input
            clearable
          />
          <t-select v-model="queryLevel" size="small" clearable placeholder="级别" style="width: 100px">
            <t-option v-for="(label, lv) in LEVEL_LABEL" :key="lv" :value="lv" :label="label" />
          </t-select>
          <t-button size="small" theme="primary" @click="doQuery">查询</t-button>
          <t-button size="small" variant="outline" :disabled="!history.length" @click="exportCsv">
            导出 CSV
          </t-button>
        </div>
        <div v-if="!history.length" class="empty">{{ queried ? '无记录' : '选择时间范围后查询' }}</div>
        <div v-for="ev in history" :key="ev.id" class="alarm-item" :class="'lv-' + ev.level">
          <div class="row-1">
            <t-tag :theme="stateTheme(ev)" size="small">{{ stateLabel(ev) }}</t-tag>
            <t-tag :theme="levelTheme(ev.level)" variant="light" size="small">{{ LEVEL_LABEL[ev.level] }}</t-tag>
            <span class="msg">{{ ev.message }}</span>
          </div>
          <div class="row-2">
            <span class="meta">{{ ev.dsName }}{{ ev.type !== 'comm' ? ' · ' + ev.pointKey : '' }}{{ ev.value !== null ? ' · ' + ev.value : '' }}</span>
            <span class="time">{{ fmtTime(ev.startedAt) }}{{ ev.endedAt ? ' → ' + fmtTime(ev.endedAt) : '' }}</span>
          </div>
        </div>
      </template>
    </div>
  </t-drawer>
</template>

<script lang="ts" setup>
import { computed, ref, watch } from 'vue';
import { MessagePlugin } from 'tdesign-vue-next';
import {
  alarmState,
  unackCount,
  ackAlarm,
  ackAll,
} from '../../../services/alarmEngine';
import {
  fetchAlarmEvents,
  LEVEL_LABEL,
  TYPE_LABEL,
  alarmStateOf,
  type AlarmEvent,
  type AlarmLevel,
} from '../../../services/alarms';

const props = defineProps<{ drawingId?: string | null }>();

const visible = ref(false);
const tab = ref<'active' | 'history'>('active');

const unacked = computed(unackCount);
const topLevel = computed<AlarmLevel>(() => {
  let top: AlarmLevel = 'info';
  for (const ev of [...alarmState.events, ...alarmState.recentCleared]) {
    if (!ev.ackAt) {
      if (ev.level === 'critical') return 'critical';
      if (ev.level === 'warning') top = 'warning';
    }
  }
  return top;
});

function levelTheme(lv: AlarmLevel) {
  return lv === 'critical' ? 'danger' : lv === 'warning' ? 'warning' : 'info';
}
function stateTheme(ev: AlarmEvent) {
  const st = alarmStateOf(ev);
  if (st === 'active') return 'danger';
  if (st === 'acked') return 'warning';
  if (st === 'cleared') return 'success';
  return 'default';
}
function stateLabel(ev: AlarmEvent) {
  const st = alarmStateOf(ev);
  return { active: '活动中', acked: '已确认·未恢复', cleared: '已恢复·未确认', cleared_acked: '已关闭' }[st];
}
function fmtTime(ts: number) {
  if (!ts) return '-';
  const d = new Date(ts);
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
}

async function onAck(ev: AlarmEvent) {
  await ackAlarm(ev as any, 'operator');
  void MessagePlugin.success('已确认');
}

// ---- 批量确认 ----
const ackingAll = ref(false);
async function onAckAll() {
  if (ackingAll.value) return;
  ackingAll.value = true;
  try {
    const n = await ackAll('operator');
    void MessagePlugin.success(`已批量确认 ${n} 条报警`);
  } catch (err) {
    void MessagePlugin.error('批量确认失败：' + (err as Error).message);
  } finally {
    ackingAll.value = false;
  }
}

// ---- 声音提示（critical 新报警时蜂鸣；默认关，localStorage 记忆） ----
const SOUND_KEY = 'ywcs_alarm_sound';
const soundEnabled = ref(localStorage.getItem(SOUND_KEY) === '1');

function toggleSound() {
  soundEnabled.value = !soundEnabled.value;
  localStorage.setItem(SOUND_KEY, soundEnabled.value ? '1' : '0');
  if (soundEnabled.value) playBeep();
  void MessagePlugin.success(soundEnabled.value ? '已开启声音提示' : '已关闭声音提示');
}

function playBeep() {
  try {
    const Ctx = window.AudioContext || (window as any).webkitAudioContext;
    if (!Ctx) return;
    const ctx = new Ctx();
    const beep = (at: number, freq = 880) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.frequency.value = freq;
      osc.type = 'square';
      gain.gain.setValueAtTime(0.12, at);
      gain.gain.exponentialRampToValueAtTime(0.001, at + 0.18);
      osc.connect(gain).connect(ctx.destination);
      osc.start(at);
      osc.stop(at + 0.2);
    };
    const t0 = ctx.currentTime + 0.02;
    beep(t0, 880);
    beep(t0 + 0.25, 1180);
    setTimeout(() => void ctx.close().catch(() => {}), 700);
  } catch {
    // 无音频设备 / 自动播放策略限制时静默降级
  }
}

/** critical 未确认计数增加时蜂鸣（含已恢复未确认） */
let lastCriticalUnack = criticalUnackCount();
watch(criticalUnackCount, (n) => {
  if (n > lastCriticalUnack && soundEnabled.value) playBeep();
  lastCriticalUnack = n;
});

function criticalUnackCount(): number {
  return [...alarmState.events, ...alarmState.recentCleared].filter((e) => !e.ackAt && e.level === 'critical').length;
}

// ---- 历史查询 ----
const history = ref<AlarmEvent[]>([]);
const queried = ref(false);
const queryLevel = ref<AlarmLevel | undefined>(undefined);
const range = ref<string[]>([]);
const queriedRange = ref<[number, number] | null>(null);

function parseRange(): [number, number] | null {
  const v = range.value;
  if (Array.isArray(v) && v.length === 2 && v[0] && v[1]) {
    const from = new Date(v[0]).getTime();
    const to = new Date(v[1]).getTime();
    if (Number.isFinite(from) && Number.isFinite(to)) return [from, to];
  }
  return null;
}

async function doQuery() {
  if (!props.drawingId) {
    void MessagePlugin.warning('本地模式无报警历史，请使用后端图纸模式');
    return;
  }
  const rg = parseRange();
  queriedRange.value = rg;
  try {
    const res = await fetchAlarmEvents(props.drawingId, {
      level: queryLevel.value,
      from: rg?.[0],
      to: rg?.[1],
      limit: 300,
    });
    history.value = res.items || [];
    queried.value = true;
  } catch (err) {
    void MessagePlugin.error('查询失败：' + (err as Error).message);
  }
}

function exportCsv() {
  const rg = queriedRange.value;
  const head = 'pointKey,pointName,dsName,type,level,state,value,startedAt,endedAt,ackAt,ackBy,message';
  const lines = history.value.map((ev) =>
    [
      ev.pointKey,
      ev.pointName,
      ev.dsName,
      ev.type,
      ev.level,
      stateLabel(ev),
      ev.value ?? '',
      new Date(ev.startedAt).toISOString(),
      ev.endedAt ? new Date(ev.endedAt).toISOString() : '',
      ev.ackAt ? new Date(ev.ackAt).toISOString() : '',
      ev.ackBy ?? '',
      `"${(ev.message || '').replaceAll('"', '""')}"`,
    ].join(',')
  );
  const blob = new Blob(['\ufeff' + head + '\n' + lines.join('\n')], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  const tag = rg ? `_${new Date(rg[0]).toISOString().slice(0, 10)}` : '';
  a.download = `alarm-history${tag}.csv`;
  a.click();
  URL.revokeObjectURL(a.href);
}

defineExpose({ doQuery, history });
</script>

<style lang="postcss" scoped>
.alarm-bar {
  position: fixed;
  top: 12px;
  right: 16px;
  z-index: 60;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 12px;
  border-radius: 16px;
  background: var(--td-bg-color-container, #fff);
  border: 1px solid var(--td-component-border, #e7e7e7);
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.12);
  cursor: pointer;
  font-size: 13px;
  user-select: none;
  .alarm-count { font-weight: 700; min-width: 14px; text-align: center; }
  .alarm-label { color: var(--td-text-color-secondary, #666); }
  .sound-toggle {
    border: none;
    background: none;
    cursor: pointer;
    font-size: 13px;
    padding: 0 2px;
    opacity: 0.45;
    &.on { opacity: 1; }
  }
  &.has-alarm {
    border-color: var(--td-warning-color, #e37318);
    .alarm-count, .alarm-icon { color: var(--td-warning-color, #e37318); }
  }
  /* critical：红色 + 闪烁（SCADA 惯例：未确认严重报警需远处可辨） */
  &.has-alarm[data-level='critical'] {
    border-color: var(--td-error-color, #d54941);
    .alarm-count, .alarm-icon { color: var(--td-error-color, #d54941); }
    .alarm-icon { animation: alarm-critical-blink 1s steps(2, start) infinite; }
  }
}
@keyframes alarm-critical-blink {
  0% { opacity: 1; }
  50% { opacity: 0.25; }
  100% { opacity: 1; }
}
@media (prefers-reduced-motion: reduce) {
  .alarm-bar.has-alarm[data-level='critical'] .alarm-icon { animation: none; }
}
</style>

<style lang="postcss">
.alarm-drawer-wrap {
  .alarm-panel { display: flex; flex-direction: column; gap: 8px; font-size: 12px; }
  .empty { color: var(--td-text-color-placeholder, #aaa); padding: 24px 0; text-align: center; }
  .sub-title { font-weight: 600; margin-top: 8px; }
  .alarm-item {
    border: 1px solid var(--td-component-border, #e7e7e7);
    border-left-width: 3px;
    border-radius: 4px;
    padding: 6px 8px;
    display: flex;
    flex-direction: column;
    gap: 4px;
    &.lv-critical { border-left-color: var(--td-error-color, #d54941); }
    &.lv-warning { border-left-color: var(--td-warning-color, #e37318); }
    &.lv-info { border-left-color: var(--td-brand-color, #0052d9); }
    &.is-cleared { opacity: 0.75; }
    .row-1 { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
    .row-2 { display: flex; align-items: center; gap: 8px; color: var(--td-text-color-secondary, #666); }
    .msg { flex: 1; word-break: break-word; }
    .meta { flex: 1; word-break: break-word; }
    .time { white-space: nowrap; font-size: 11px; }
    .ack-btn { margin-left: auto; }
  }
  .query-bar { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  .active-toolbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    .active-hint { color: var(--td-text-color-secondary, #666); }
  }
}
</style>
