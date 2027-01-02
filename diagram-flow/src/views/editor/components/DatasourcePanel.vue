<template>
  <div class="ds-panel">
    <t-alert theme="info" class="mb-12" v-if="!store.datasources.length">
      {{ $t('暂无数据源。新增后可在图元「数据」Tab 中把数据点绑定到图元属性。') }}
    </t-alert>

    <t-alert theme="warning" class="mb-12 pending-tip" v-if="store.pendingReload.length">
      {{ $t('数据源配置已修改，需重新打开图纸后生效。') }}
      {{ $t('请先保存，再点击画布工具栏「运行（预览）」或重新加载已发布版本。') }}
    </t-alert>

    <div class="flex between mb-8">
      <label class="title">{{ $t('数据源') }} ({{ store.datasources.length }})</label>
      <t-button size="small" theme="primary" variant="outline" @click="addDatasource">
        <template #icon><add-icon /></template>{{ $t('新增') }}
      </t-button>
    </div>

    <t-collapse v-model="expanded" :borderless="true" expand-icon-placement="right">
      <t-collapse-panel v-for="(ds, i) in store.datasources" :key="ds.id" :value="String(i)">
        <template #header>
          <span class="ds-head">
            <t-tag :color="typeColor(ds.type)" size="small">{{ ds.type }}</t-tag>
            <b>{{ ds.name }}</b>
            <span class="ds-id">{{ ds.id }}</span>
            <span class="ds-pt-count">{{ (ds.dataPoints || []).length }} {{ $t('点') }}</span>
            <t-tag v-if="store.pendingReload.includes(ds.id)" theme="warning" variant="light" size="small">
              {{ $t('待生效') }}
            </t-tag>
          </span>
        </template>
        <template #extra>
          <t-button size="small" theme="danger" variant="text" @click.stop="delDatasource(ds.id)">
            {{ $t('删除') }}
          </t-button>
        </template>

        <!-- 基本信息 -->
        <div class="form-item mt-8">
          <label class="form-title">{{ $t('名称') }}</label>
          <t-input v-model="ds.name" @change="commit(ds)" />
        </div>
        <div class="form-row-2 mt-12">
          <div class="form-item">
            <label class="form-title">ID</label>
            <t-input v-model="ds.id" @change="commit(ds)" />
          </div>
          <div class="form-item">
            <label class="form-title">{{ $t('类型') }}</label>
            <t-select v-model="ds.type" @change="onTypeChange(ds)">
              <t-option v-for="t in DS_TYPES" :key="t" :value="t" :label="t" />
            </t-select>
          </div>
        </div>

        <!-- 连接配置（按类型动态字段） -->
        <div class="sub-title mt-12 flex between">
          <span>{{ $t('连接配置 connectConfig') }}</span>
          <t-button
            size="small"
            theme="primary"
            variant="outline"
            class="test-conn-btn"
            :loading="testingId === ds.id"
            @click="runTest(ds)"
          >
            <template #icon><check-icon /></template>{{ $t('测试连接') }}
          </t-button>
        </div>
        <div
          v-if="testResults[ds.id]"
          class="test-conn-result mt-8"
          :class="testResults[ds.id].ok ? 'is-ok' : 'is-fail'"
        >
          <b>{{ testResults[ds.id].ok ? $t('成功') : $t('失败') }}</b>
          <span class="test-msg">{{ testResults[ds.id].message }}</span>
          <span class="test-ms">{{ testResults[ds.id].elapsedMs }} ms</span>
        </div>
        <template v-if="ds.type === 'MQTT'">
          <div class="form-item mt-8">
            <label class="form-title">url</label>
            <t-input v-model="cc(ds).url" placeholder="wss://host:8084/mqtt" @change="commit(ds)" />
          </div>
          <div class="form-item mt-8">
            <label class="form-title">topics {{ $t('(多个用逗号分隔)') }}</label>
            <t-input v-model="cc(ds).topics" placeholder="heating/data/station/#" @change="commit(ds)" />
          </div>
          <div class="form-row-2 mt-8">
            <div class="form-item">
              <label class="form-title">clientId</label>
              <t-input v-model="opt(ds).clientId" @change="commit(ds)" />
            </div>
            <div class="form-item">
              <label class="form-title">reconnectPeriod</label>
              <t-input-number v-model="opt(ds).reconnectPeriod" theme="normal" :min="0" @change="commit(ds)" />
            </div>
          </div>
          <div class="form-row-2 mt-8">
            <div class="form-item">
              <label class="form-title">username</label>
              <t-input v-model="opt(ds).username" @change="commit(ds)" />
            </div>
            <div class="form-item">
              <label class="form-title">password</label>
              <t-input v-model="opt(ds).password" type="password" @change="commit(ds)" />
            </div>
          </div>
          <div class="cred-tip mt-8">
            {{ $t('账号与密码不随图纸保存或导出，仅存入服务端独立凭据库；运行页自动注入内存。') }}
          </div>
        </template>
        <template v-else-if="ds.type === 'WebSocket'">
          <div class="form-item mt-8">
            <label class="form-title">url</label>
            <t-input v-model="cc(ds).url" placeholder="wss://host/ws" @change="commit(ds)" />
          </div>
          <div class="form-item mt-8">
            <label class="form-title">protocols</label>
            <t-input v-model="cc(ds).protocols" @change="commit(ds)" />
          </div>
        </template>
        <template v-else-if="ds.type === 'HTTP' || ds.type === 'SSE'">
          <div class="form-item mt-8">
            <label class="form-title">url</label>
            <t-input v-model="cc(ds).url" @change="commit(ds)" />
          </div>
          <div class="form-row-2 mt-8" v-if="ds.type === 'HTTP'">
            <div class="form-item">
              <label class="form-title">method</label>
              <t-select v-model="cc(ds).method" @change="commit(ds)">
                <t-option value="GET" label="GET" />
                <t-option value="POST" label="POST" />
              </t-select>
            </div>
            <div class="form-item">
              <label class="form-title">interval (ms)</label>
              <t-input-number v-model="cc(ds).interval" theme="normal" :min="0" @change="commit(ds)" />
            </div>
          </div>
        </template>
        <template v-else>
          <div class="form-item mt-8">
            <label class="form-title">url</label>
            <t-input v-model="cc(ds).url" @change="commit(ds)" />
          </div>
        </template>

        <div class="form-row-2 mt-12">
          <div class="form-item">
            <label class="form-title">{{ $t('启用') }}</label>
            <t-switch v-model="ds.enable" @change="commit(ds)" />
          </div>
          <div class="form-item">
            <label class="form-title">{{ $t('数据超时 (ms)') }}</label>
            <t-input-number
              v-model="wd(ds).timeoutMs"
              theme="normal"
              :min="500"
              :max="3600000"
              :step="500"
              @change="commit(ds)"
            />
          </div>
        </div>
        <div class="cred-tip mt-8">
          {{ $t('运行态超过该时长未收到任何点位更新，即判定链路离线，并在画面上置灰绑定图元。') }}
        </div>

        <!-- 通信故障报警（数据源级） -->
        <div class="form-row-2 mt-12">
          <div class="form-item">
            <label class="form-title">{{ $t('通信故障报警') }}</label>
            <t-switch v-model="ca(ds).enabled" @change="commit(ds, false)" />
          </div>
          <div class="form-item">
            <label class="form-title">{{ $t('报警级别') }}</label>
            <t-select v-model="ca(ds).level" :disabled="!ca(ds).enabled" @change="commit(ds, false)">
              <t-option value="critical" label="严重" />
              <t-option value="warning" label="警告" />
              <t-option value="info" label="提示" />
            </t-select>
          </div>
        </div>
        <div class="form-item mt-8" v-if="ca(ds).enabled">
          <label class="form-title">{{ $t('自定义文案') }}</label>
          <t-input v-model="ca(ds).message" :disabled="!ca(ds).enabled" :placeholder="$t('留空自动生成')" @change="commit(ds, false)" />
        </div>
        <div class="cred-tip mt-8" v-if="ca(ds).enabled">
          {{ $t('启用后运行态数据源超时（看门狗阈值）将产生「通信故障」报警事件，恢复上线自动清警；可在报警面板确认与查询。') }}
        </div>

        <!-- 历史归档 -->
        <div class="form-row-2 mt-12">
          <div class="form-item">
            <label class="form-title">{{ $t('历史归档') }}</label>
            <t-switch v-model="hs(ds).enabled" @change="commit(ds, false)" />
          </div>
          <div class="form-item">
            <label class="form-title">{{ $t('归档间隔 (ms)') }}</label>
            <t-input-number
              v-model="hs(ds).intervalMs"
              theme="normal"
              :min="1000"
              :max="3600000"
              :step="500"
              :disabled="!hs(ds).enabled"
              @change="commit(ds, false)"
            />
          </div>
        </div>
        <div class="cred-tip mt-8">
          {{ $t('启用后运行页按间隔归档有变化的点位值到后端（趋势曲线查询）；需后端图纸模式。报警配置见各点位的「告警」。') }}
        </div>

        <!-- 数据点表 -->
        <div class="sub-title mt-16">
          {{ $t('数据点 dataPoints') }} ({{ (ds.dataPoints || []).length }})
          <t-button size="small" theme="primary" variant="text" class="ml-8" @click="addPoint(ds)">
            <template #icon><add-icon /></template>{{ $t('加点') }}
          </t-button>
          <t-button size="small" theme="default" variant="text" class="ml-8 import-csv-btn" @click="openImport(ds)">
            {{ $t('导入 CSV') }}
          </t-button>
        </div>
        <div class="pt-list mt-8">
          <div v-for="(row, ri) in ds.dataPoints || []" :key="ri" class="pt-card">
            <div class="pt-line">
              <t-input v-model="row.key" size="small" placeholder="key" @change="commit(ds, false)" />
              <t-select v-model="row.type" size="small" @change="commit(ds, false)">
                <t-option v-for="t in POINT_TYPES" :key="t" :value="t" :label="t" />
              </t-select>
              <t-button
                size="small"
                theme="primary"
                variant="text"
                class="alarm-btn"
                :class="{ 'has-alarm': hasAlarm(row) }"
                @click="openAlarm(ds, row)"
              >
                {{ hasAlarm(row) ? '告警●' : '告警' }}
              </t-button>
              <t-button size="small" theme="danger" variant="text" @click="delPoint(ds, row.key)">
                {{ $t('删') }}
              </t-button>
            </div>
            <t-input v-model="row.name" size="small" placeholder="名称" @change="commit(ds, false)" />
          </div>
        </div>

        <div class="tip mt-12">
          {{ $t('后端消息用数据点 key 匹配：') }} <code>{"TE101": 85.3}</code>。
          {{ $t('非标报文可在本数据源所在图纸 JSON 的 messageNormalizer 中转换。') }}
          {{ $t('事件型点位（仅变化时上报）可在图纸 JSON 中为该点位设置 staleTimeoutMs，避免运行态被判定为点位静默。') }}
        </div>
      </t-collapse-panel>
    </t-collapse>

    <t-dialog
      v-model:visible="alarmVisible"
      :header="`报警配置 · ${alarmRow?.key || ''}`"
      width="520px"
      :footer="false"
    >
      <div class="alarm-config-dialog" v-if="alarmRow">
        <div class="ac-row">
          <label>启用报警</label>
          <t-switch v-model="alarmRow.alarm.enabled" />
        </div>
        <div class="ac-row">
          <label>报警类型</label>
          <t-select v-model="alarmRow.alarm.type" :disabled="!alarmRow.alarm.enabled" style="width: 180px">
            <t-option value="high" label="高限" />
            <t-option value="low" label="低限" />
            <t-option value="range" label="超范围" />
            <t-option value="digital" label="状态量" />
            <t-option value="offline" label="数据静默" />
          </t-select>
        </div>
        <div class="ac-row" v-if="alarmRow.alarm.type === 'high' || alarmRow.alarm.type === 'range'">
          <label>上限</label>
          <t-input-number v-model="alarmRow.alarm.high" theme="normal" :disabled="!alarmRow.alarm.enabled" />
        </div>
        <div class="ac-row" v-if="alarmRow.alarm.type === 'low' || alarmRow.alarm.type === 'range'">
          <label>下限</label>
          <t-input-number v-model="alarmRow.alarm.low" theme="normal" :disabled="!alarmRow.alarm.enabled" />
        </div>
        <div class="ac-row" v-if="alarmRow.alarm.type === 'digital'">
          <label>触发值</label>
          <t-input
            v-model="alarmTriggerText"
            :disabled="!alarmRow.alarm.enabled"
            placeholder="true / 1 / alarm 等"
            style="width: 180px"
          />
        </div>
        <div class="ac-row">
          <label>级别</label>
          <t-select v-model="alarmRow.alarm.level" :disabled="!alarmRow.alarm.enabled" style="width: 180px">
            <t-option value="critical" label="严重" />
            <t-option value="warning" label="警告" />
            <t-option value="info" label="提示" />
          </t-select>
        </div>
        <div class="ac-row" v-if="alarmRow.alarm.type !== 'offline'">
          <label>恢复死区</label>
          <t-input-number v-model="alarmRow.alarm.hysteresis" theme="normal" :min="0" :disabled="!alarmRow.alarm.enabled" />
        </div>
        <div class="ac-row" v-if="alarmRow.alarm.type !== 'offline'">
          <label>触发去抖 (ms)</label>
          <t-input-number v-model="alarmRow.alarm.minDurationMs" theme="normal" :min="0" :step="500" :disabled="!alarmRow.alarm.enabled" />
        </div>
        <div class="ac-row">
          <label>自定义文案</label>
          <t-input v-model="alarmRow.alarm.message" :disabled="!alarmRow.alarm.enabled" placeholder="留空自动生成" />
        </div>
        <div class="ac-tip">
          报警在运行页实时评估：超限/状态/静默触发事件，可确认、查询历史并导出；offline 类型在数据源在线但该点位超时未上报时触发。
        </div>
        <div class="ac-actions">
          <t-button size="small" variant="outline" @click="alarmVisible = false">取消</t-button>
          <t-button size="small" theme="primary" @click="confirmAlarm">确定</t-button>
        </div>
      </div>
    </t-dialog>

    <t-dialog
      v-model:visible="importVisible"
      header="导入点位表 CSV"
      width="560px"
      :footer="false"
    >
      <div class="csv-import-dialog">
        <div class="csv-row">
          <label>{{ $t('目标数据源') }}</label>
          <span><b>{{ importDs?.name }}</b> ({{ importDs?.id }})</span>
        </div>
        <div class="csv-row">
          <label>{{ $t('CSV 文件') }}</label>
          <input type="file" accept=".csv,.txt,text/csv" class="csv-file-input" @change="onCsvFile" />
        </div>
        <div class="csv-row">
          <label>{{ $t('或粘贴内容') }}</label>
          <textarea
            v-model="importText"
            class="csv-import-text"
            rows="7"
            placeholder="key,type,name&#10;TE101,float,一次供水温度&#10;PT101,float,一次供水压力"
          ></textarea>
        </div>
        <div class="csv-row">
          <label>{{ $t('导入方式') }}</label>
          <t-radio-group v-model="importMode" class="csv-import-mode">
            <t-radio value="append">{{ $t('追加（跳过重复 key）') }}</t-radio>
            <t-radio value="merge">{{ $t('合并（同 key 更新）') }}</t-radio>
            <t-radio value="replace">{{ $t('覆盖（替换整表）') }}</t-radio>
          </t-radio-group>
        </div>
        <div class="csv-preview" v-if="importText.trim()">
          <div class="csv-preview-title">{{ $t('解析预览') }}</div>
          <div class="csv-stats">
            <span>{{ $t('有效点位') }} <b>{{ preview.rows.length }}</b></span>
            <span>{{ $t('数据行') }} {{ preview.totalRows }}</span>
            <span v-if="preview.duplicateKeys.length">{{ $t('表内重复') }} {{ preview.duplicateKeys.length }}</span>
            <span v-if="preview.invalidKeys">{{ $t('非法 key') }} {{ preview.invalidKeys }}</span>
            <span v-if="preview.fallbackTypeRows">{{ $t('类型回退 float') }} {{ preview.fallbackTypeRows }}</span>
          </div>
          <div class="csv-sample" v-if="preview.rows.length">
            <code v-for="p in preview.rows.slice(0, 6)" :key="p.key">
              {{ p.key }} · {{ p.type }}{{ p.name ? ' · ' + p.name : '' }}
            </code>
          </div>
        </div>
        <div class="csv-actions">
          <t-button size="small" variant="text" @click="downloadPointCsvTemplate">
            {{ $t('下载 CSV 模板') }}
          </t-button>
          <span class="csv-spacer"></span>
          <t-button size="small" variant="outline" @click="importVisible = false">{{ $t('取消') }}</t-button>
          <t-button
            size="small"
            theme="primary"
            class="csv-import-confirm"
            :disabled="!preview.rows.length"
            @click="confirmImport"
          >
            {{ $t('确认导入') }}（{{ preview.rows.length }} {{ $t('点') }}）
          </t-button>
        </div>
      </div>
    </t-dialog>
  </div>
</template>

<script lang="ts" setup>
import { computed, onMounted, reactive, ref, h, resolveComponent } from 'vue';
import { AddIcon, CheckIcon } from 'tdesign-icons-vue-next';
import { MessagePlugin } from 'tdesign-vue-next';
import type { Datasource, DataPoint } from '@meta2d/core';
import {
  useDatasources,
  loadDatasources,
  markReloaded,
  saveDatasource,
  removeDatasource,
  addPoint as storeAddPoint,
  removePoint as storeRemovePoint,
  makeDefaultDatasource,
} from '../services/datasources';
import { emitter } from '../services/emitter';
import { testDatasourceConnection, type ConnectionTestResult } from '../services/connectionTest';
import {
  parsePointCsv,
  applyPointImport,
  downloadPointCsvTemplate,
  type PointImportMode,
} from '../services/pointCsv';

const store = useDatasources();
const expanded = ref<string[]>([]);

const testingId = ref('');
const testResults = reactive<Record<string, ConnectionTestResult>>({});

async function runTest(ds: Datasource) {
  testingId.value = ds.id;
  delete testResults[ds.id];
  try {
    const res = await testDatasourceConnection(ds);
    testResults[ds.id] = res;
    if (res.ok) await MessagePlugin.success(res.message);
    else await MessagePlugin.error(res.message);
  } finally {
    if (testingId.value === ds.id) testingId.value = '';
  }
}

const importVisible = ref(false);
const importDs = ref<Datasource | null>(null);
const importText = ref('');
const importMode = ref<PointImportMode>('append');
const preview = computed(() => parsePointCsv(importText.value));

function openImport(ds: Datasource) {
  importDs.value = ds;
  importText.value = '';
  importMode.value = 'append';
  importVisible.value = true;
}

function onCsvFile(e: Event) {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    importText.value = String(reader.result || '');
  };
  reader.readAsText(file, 'utf-8');
  input.value = '';
}

function confirmImport() {
  if (!importDs.value || !preview.value.rows.length) return;
  const stats = applyPointImport(importDs.value, preview.value, importMode.value);
  importVisible.value = false;
  void MessagePlugin.success(
    `点位导入完成：新增 ${stats.added}，更新 ${stats.updated}，跳过 ${stats.skipped}，共 ${stats.total} 点`,
  );
}

const DS_TYPES = ['MQTT', 'WebSocket', 'HTTP', 'SSE', 'SQL', 'IOT'];
const POINT_TYPES = ['float', 'integer', 'bool', 'string', 'object', 'array'];

function typeColor(t: string) {
  const map: Record<string, string> = {
    MQTT: 'blue',
    WebSocket: 'green',
    HTTP: 'orange',
    SSE: 'purple',
    SQL: 'cyan',
    IOT: 'brown',
  };
  return map[t] || 'gray';
}

/** 连接配置对象（确保存在） */
function cc(ds: Datasource): any {
  if (!ds.connectConfig || typeof ds.connectConfig !== 'object') ds.connectConfig = {};
  return ds.connectConfig;
}
function opt(ds: Datasource): any {
  const c = cc(ds);
  if (!c.options) c.options = {};
  return c.options;
}
/** 看门狗配置（超时置灰阈值） */
function wd(ds: Datasource): { timeoutMs: number } {
  const anyDs = ds as any;
  if (!anyDs.watchdog || typeof anyDs.watchdog !== 'object') anyDs.watchdog = { timeoutMs: 10000 };
  return anyDs.watchdog;
}

/** 数据源级通信故障报警配置（确保存在；默认关闭） */
function ca(ds: Datasource): { enabled: boolean; level: string; message: string } {
  const anyDs = ds as any;
  if (!anyDs.commAlarm || typeof anyDs.commAlarm !== 'object') {
    anyDs.commAlarm = { enabled: false, level: 'critical', message: '' };
  }
  return anyDs.commAlarm;
}

function commit(ds: Datasource, needReload = true) {
  saveDatasource(ds, needReload);
}

function onTypeChange(ds: Datasource) {
  // 切换类型时重置为对应默认连接配置
  if (ds.type === 'MQTT') {
    ds.connectConfig = {
      url: 'wss://emqx-host:8084/mqtt',
      topics: 'heating/data/station/#',
      options: { clientId: 'meta2d-hmi', username: '', password: '', reconnectPeriod: 1000 },
    };
  } else if (ds.type === 'WebSocket') {
    ds.connectConfig = { url: 'wss://host/ws' };
  } else if (ds.type === 'HTTP') {
    ds.connectConfig = { url: 'http://host/api', method: 'GET', interval: 1000 };
  } else if (ds.type === 'SSE') {
    ds.connectConfig = { url: 'http://host/stream', withCredentials: false };
  } else {
    ds.connectConfig = { url: '', db: '', sql: '', interval: 2000 };
  }
  commit(ds);
}

function addDatasource() {
  const ds = makeDefaultDatasource();
  // 保证 id 唯一
  let id = ds.id;
  let n = 1;
  while (store.datasources.some((d) => d.id === id)) id = `plc${++n}`;
  ds.id = id;
  saveDatasource(ds);
  expanded.value = [String(store.datasources.length - 1)];
}

function delDatasource(id: string) {
  removeDatasource(id);
}

function addPoint(ds: Datasource) {
  const p: DataPoint = { key: `tag${(ds.dataPoints || []).length + 1}`, name: '', type: 'float' };
  if (!storeAddPoint(ds.id, p)) {
    // key 冲突时递增
    p.key = `tag${Date.now().toString().slice(-6)}`;
    storeAddPoint(ds.id, p);
  }
}

function delPoint(ds: Datasource, key: string) {
  storeRemovePoint(ds.id, key);
}

// ---- 点位报警配置 ----
const alarmVisible = ref(false);
const alarmDs = ref<Datasource | null>(null);
const alarmRow = ref<any>(null);
const alarmTriggerText = ref('');

/** 点位是否已启用报警（DataPoint 类型未声明 alarm 字段，运行态读取） */
function hasAlarm(row: any): boolean {
  return !!row?.alarm?.enabled;
}

function openAlarm(ds: Datasource, row: any) {
  alarmDs.value = ds;
  alarmRow.value = row;
  if (!row.alarm || typeof row.alarm !== 'object') {
    row.alarm = { enabled: false, type: 'high', level: 'warning', hysteresis: 0, minDurationMs: 0 };
  }
  alarmTriggerText.value =
    row.alarm.triggerValue === undefined || row.alarm.triggerValue === null
      ? ''
      : String(row.alarm.triggerValue);
  alarmVisible.value = true;
}

function confirmAlarm() {
  if (!alarmRow.value) return;
  const a = alarmRow.value.alarm;
  if (a.type === 'digital') {
    const txt = alarmTriggerText.value.trim();
    a.triggerValue = txt === 'true' ? true : txt === 'false' ? false : txt !== '' && Number.isFinite(Number(txt)) ? Number(txt) : txt;
  }
  if (!a.enabled) {
    delete alarmRow.value.alarm; // 不保留无效配置，保持图纸 JSON 干净
  }
  if (alarmDs.value) commit(alarmDs.value, false);
  alarmVisible.value = false;
  void MessagePlugin.success(a.enabled ? '报警配置已保存（运行页重新打开后生效）' : '已清除报警配置');
}

/** 历史归档配置（确保存在） */
function hs(ds: Datasource): { enabled: boolean; intervalMs: number } {
  const anyDs = ds as any;
  if (!anyDs.history || typeof anyDs.history !== 'object') {
    anyDs.history = { enabled: false, intervalMs: 5000 };
  }
  return anyDs.history;
}

onMounted(() => {
  loadDatasources();
  if (store.datasources.length) expanded.value = ['0'];
});

// 图纸 open 后重新加载数据源，并按最新配置重建了连接 → 清除待生效标记
emitter.on('open', () => {
  loadDatasources();
  markReloaded();
});
</script>

<style lang="postcss" scoped>
.ds-panel {
  .ds-head {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    b { font-weight: 600; }
    .ds-id, .ds-pt-count { color: var(--color-desc); font-size: 12px; }
  }
  .sub-title {
    font-weight: 600;
    font-size: 13px;
    padding-top: 8px;
    border-top: 1px solid var(--color-border);
  }
  /* 右侧属性栏固定 300px：标签堆叠到控件上方，网格列用 minmax(0,1fr) 可收缩 */
  .form-item { display: flex; flex-direction: column; align-items: stretch; min-width: 0; }
  .form-item > label { width: auto; margin: 0 0 4px; line-height: 1.4; white-space: normal; overflow: visible; text-overflow: clip; }
  .form-item > div { min-width: 0; width: 100%; }
  :deep(.t-select__wrap), :deep(.t-input__wrap), :deep(.t-select), :deep(.t-input), :deep(.t-input-number) { width: 100%; min-width: 0; }
  .form-row-2 {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 8px;
  }
  /* 数据点卡片行：300px 栏内两行排布，key + 类型 + 删除 一行，名称占满下方一行 */
  .pt-list { display: flex; flex-direction: column; gap: 6px; }
  .pt-card {
    border: 1px solid var(--color-border);
    border-radius: 4px;
    padding: 6px;
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .pt-line {
    display: grid;
    grid-template-columns: minmax(0, 1.2fr) minmax(0, 0.8fr) 44px 28px;
    gap: 4px;
    align-items: center;
  }
  .pt-line .alarm-btn {
    padding: 0 2px;
    font-size: 11px;
    &.has-alarm { color: var(--td-warning-color, #e37318); font-weight: 600; }
  }
  .pt-line :deep(.t-select__wrap), .pt-line :deep(.t-input__wrap), .pt-card :deep(.t-input__wrap) { width: 100%; min-width: 0; }
  .test-conn-result {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    padding: 6px 8px;
    border-radius: 4px;
    font-size: 11px;
    line-height: 1.5;
    .test-msg { flex: 1 1 140px; word-break: break-word; }
    .test-ms { color: var(--color-desc); white-space: nowrap; }
    &.is-ok { background: rgba(0, 168, 112, 0.08); color: #008a5e; border: 1px solid rgba(0, 168, 112, 0.25); }
    &.is-fail { background: rgba(213, 60, 60, 0.08); color: #d54941; border: 1px solid rgba(213, 60, 60, 0.25); }
  }
  .cred-tip {
    font-size: 11px;
    color: var(--color-desc);
    line-height: 1.5;
    padding: 5px 8px;
    background: rgba(69, 131, 255, 0.06);
    border-radius: 4px;
  }
  .tip {
    font-size: 12px;
    color: var(--color-desc);
    line-height: 1.7;
    padding: 8px 10px;
    background: rgba(69, 131, 255, 0.06);
    border-left: 2px solid var(--color-primary);
    border-radius: 0 4px 4px 0;
    code { color: var(--color-primary); }
  }
}
</style>

<style lang="postcss">
/* t-dialog 挂载到 body，弹窗内部样式需全局作用域 */
.alarm-config-dialog {
  display: flex;
  flex-direction: column;
  gap: 10px;
  font-size: 12px;
  .ac-row {
    display: grid;
    grid-template-columns: 96px minmax(0, 1fr);
    align-items: center;
    gap: 8px;
    > label { font-weight: 600; color: var(--color-text-secondary); }
  }
  .ac-tip {
    padding: 6px 8px;
    background: rgba(69, 131, 255, 0.06);
    border-left: 2px solid var(--color-primary);
    border-radius: 0 4px 4px 0;
    line-height: 1.6;
    color: var(--color-desc);
  }
  .ac-actions { display: flex; justify-content: flex-end; gap: 8px; }
}
.csv-import-dialog {
  display: flex;
  flex-direction: column;
  gap: 10px;
  font-size: 12px;
  .csv-row {
    display: flex;
    flex-direction: column;
    gap: 4px;
    > label { font-weight: 600; color: var(--color-text-secondary); }
  }
  .csv-file-input { font-size: 12px; }
  .csv-import-text {
    width: 100%;
    box-sizing: border-box;
    padding: 8px;
    font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
    font-size: 12px;
    line-height: 1.5;
    border: 1px solid var(--color-border);
    border-radius: 4px;
    resize: vertical;
    background: var(--color-bg-container);
    color: var(--color-text-primary);
  }
  .csv-import-mode { display: flex; flex-wrap: wrap; gap: 12px; }
  .csv-preview {
    padding: 8px 10px;
    border-radius: 4px;
    background: rgba(69, 131, 255, 0.06);
    border-left: 2px solid var(--color-primary);
  }
  .csv-preview-title { font-weight: 600; margin-bottom: 4px; }
  .csv-stats { display: flex; flex-wrap: wrap; gap: 12px; color: var(--color-desc); }
  .csv-stats b { color: var(--color-primary); }
  .csv-sample { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 6px; }
  .csv-sample code {
    padding: 2px 6px;
    border-radius: 3px;
    background: var(--color-bg-container);
    font-size: 11px;
  }
  .csv-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .csv-spacer { flex: 1; }
}
</style>
