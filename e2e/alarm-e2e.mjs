/**
 * 报警引擎 / 历史趋势 / 工业图库 端到端验证（YWCS 0.3.0）
 *
 * 自包含：Aedes Broker + diagram-flow-server（file 驱动）+ 静态服务（含 /api 代理）+ 无头 Chrome。
 * 链路：真实 MQTT 推数 -> 运行页报警引擎评估 -> 报警条/面板 -> 服务端事件持久化 -> 确认/恢复
 *       -> 历史归档 -> 趋势曲线渲染 -> 编辑器工业图库面板。
 *
 * 输出：outputs/alarm-e2e-report.json + outputs/alarm-e2e-screenshot.png
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import mqtt from 'mqtt';
import {
  REPO_ROOT,
  sleep,
  waitFor,
  launchChrome,
  connectCdp,
  spawnNode,
} from './lib/harness.mjs';

const OUTPUTS = path.join(REPO_ROOT, '..', 'outputs');
const STATIC_PORT = 5198;
const API_PORT = 3208;
const CDP_PORT = 9231;
const MQTT_TCP_PORT = Number(process.env.E2E_TCP_PORT || 18836);
const MQTT_WS_PORT = Number(process.env.E2E_WS_PORT || 19006);
const MQTT_STATUS_PORT = Number(process.env.E2E_STATUS_PORT || 19106);
const EDITOR_URL = `http://127.0.0.1:${STATIC_PORT}/`;
const API = `http://127.0.0.1:${API_PORT}`;
const BROKER_STATUS = `http://127.0.0.1:${MQTT_STATUS_PORT}/status`;
const TMP = path.join(os.tmpdir(), `ywcs-alarm-${process.pid}`);
const DATA_DIR = path.join(TMP, 'data');
const CLIENT_ID = 'ywcs-alarm-hmi';

const report = { startedAt: new Date().toISOString(), checks: [], errors: [] };
function check(id, name, ok, detail = '') {
  report.checks.push({ id, name, ok, detail });
  console.log(`[ALARM] ${ok ? 'PASS' : 'FAIL'} ${id} ${name}${detail ? ' -> ' + detail : ''}`);
  if (!ok) throw new Error(`CHECK FAILED ${id} ${name}: ${detail}`);
}

const post = (p, body) => fetch(API + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

/** 状态符号三态图（0.5.0 图库状态化）：与 symbols.ts 同口径的内联 SVG data URL */
const stateSvg = (fill) =>
  'data:image/svg+xml;utf8,' +
  encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><g stroke="#4a5568" stroke-width="2" fill="none"><circle cx="32" cy="34" r="16" fill="${fill}"/></g></svg>`
  );
const SYM_URLS = {
  stop: stateSvg('#dbe7f5'),
  run: stateSvg('#95d7a5'),
  fault: stateSvg('#f29696'),
};

function sampleDrawing() {
  return {
    name: '报警引擎验证',
    datasources: [
      {
        id: 'plc',
        name: 'EMQX（报警验证）',
        type: 'MQTT',
        connectConfig: {
          url: `ws://127.0.0.1:${MQTT_WS_PORT}/mqtt`,
          topics: 'heating/data/station/#',
          options: { clientId: CLIENT_ID, reconnectPeriod: 1000 },
        },
        dataPoints: [
          {
            key: 'TE101',
            name: '一次供水温度',
            type: 'float',
            alarm: { enabled: true, type: 'high', high: 90, level: 'critical', hysteresis: 2, minDurationMs: 0 },
          },
          {
            key: 'P101RUN',
            name: '循环泵运行',
            type: 'bool',
            alarm: { enabled: true, type: 'digital', triggerValue: 1, level: 'warning', message: '循环泵运行中' },
          },
          { key: 'LT101', name: '补水箱液位', type: 'float' },
          {
            key: 'FT101',
            name: '瞬时流量',
            type: 'float',
            // 无图元绑定：验证报警/历史面向数据点而非画面元素（P0-A1 解耦）
            alarm: { enabled: true, type: 'high', high: 500, level: 'critical', hysteresis: 5, message: '瞬时流量超上限' },
          },
        ],
        watchdog: { timeoutMs: 10000 },
        commAlarm: { enabled: true, level: 'critical' },
        history: { enabled: true, intervalMs: 1000 },
      },
    ],
    pens: [
      { id: 'TITLE', text: '报警引擎验证画面', x: 60, y: 40, width: 320, height: 32, type: 'text' },
      { id: 'T101', text: '---', x: 60, y: 120, width: 160, height: 44, type: 'text',
        properties: [{ key: 'text', label: '一次供水温度', type: 'float', bind: { id: 'TE101' } }] },
      { id: 'PRUN', text: '---', x: 260, y: 120, width: 160, height: 44, type: 'text',
        properties: [{ key: 'text', label: '循环泵运行', type: 'bool', bind: { id: 'P101RUN' } }] },
      { id: 'LT', text: '---', x: 460, y: 120, width: 160, height: 44, type: 'text',
        properties: [{ key: 'text', label: '补水箱液位', type: 'float', bind: { id: 'LT101' } }] },
      // 状态符号（0.5.0 图库状态化）：三态图 + symbolState 绑定槽（绑定 LT101，无报警配置不干扰 A9 计数）
      { id: 'SYM_PUMP', type: 'image', image: SYM_URLS.stop, x: 60, y: 200, width: 100, height: 100,
        symbolStates: { stop: SYM_URLS.stop, run: SYM_URLS.run, fault: SYM_URLS.fault },
        properties: [{ key: 'symbolState', label: '状态值 0停/1运/2故', type: 'integer', bind: { id: 'LT101' } }] },
    ],
  };
}

let broker, backend, staticSrv, chrome, pub;
try {
  fs.mkdirSync(OUTPUTS, { recursive: true });
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.mkdirSync(DATA_DIR, { recursive: true });

  broker = spawnNode('broker.mjs', {
    env: {
      MQTT_TCP_PORT: String(MQTT_TCP_PORT),
      MQTT_WS_PORT: String(MQTT_WS_PORT),
      MQTT_STATUS_PORT: String(MQTT_STATUS_PORT),
    },
  });
  backend = spawnNode(path.join(REPO_ROOT, 'diagram-flow-server/server.mjs'), {
    cwd: path.join(REPO_ROOT, 'diagram-flow-server'),
    env: { PORT: String(API_PORT), DATA_DIR },
  });
  staticSrv = spawnNode('static-server.mjs', { env: { STATIC_PORT: String(STATIC_PORT), API_TARGET: API } });
  await waitFor(async () => (await fetch(BROKER_STATUS)).ok, 12000, 'broker ready');
  await waitFor(async () => (await fetch(`${API}/api/health`)).ok, 12000, 'backend ready');
  await waitFor(async () => (await fetch(`${EDITOR_URL}api/health`)).ok, 12000, 'static + api proxy ready');

  // A0：创建并发布含报警配置的图纸
  const created = await (await post('/api/drawings', { name: '报警引擎验证', data: sampleDrawing() })).json();
  const rel = await (await post(`/api/drawings/${created.id}/release`, {})).json();
  check('A0', '图纸创建与发布（含报警/历史配置随图纸保存）',
    !!created.id && rel.releaseVersion >= 1
      && (await (await fetch(`${API}/api/drawings/${created.id}?release=1`)).json()).data.datasources[0].dataPoints[0].alarm.high === 90,
    `drawingId=${created.id}`);

  chrome = launchChrome({ port: CDP_PORT, userDir: path.join(TMP, 'chrome') });
  const cdp = await connectCdp(CDP_PORT);
  await cdp.send('Page.navigate', { url: `${EDITOR_URL}view?drawingId=${created.id}&release=1` });
  await waitFor(() => cdp.eval(`return !!document.querySelector('le5le-meta2d')?.setMode;`), 30000, 'view page ready');
  await sleep(800);

  // A1：运行页建立真实 MQTT 连接
  const connected = await waitFor(async () => {
    const s = await (await fetch(BROKER_STATUS)).json();
    return s.clients.find(([id]) => id === CLIENT_ID) || null;
  }, 15000, 'alarm hmi mqtt connection');
  check('A1', '运行页数据源建立真实 MQTT over WS 连接', !!connected, JSON.stringify(connected));

  // A2：推超限值 -> 报警条计数 + 服务端事件
  pub = mqtt.connect(`mqtt://127.0.0.1:${MQTT_TCP_PORT}`, { clientId: `alarm-pub-${process.pid}` });
  await waitFor(async () => pub.connected, 8000, 'publisher connected');
  const publish = (vals) => new Promise((resolve, reject) => {
    pub.publish('heating/data/station/telemetry', JSON.stringify({ ...vals, ts: Date.now() }), (err) => (err ? reject(err) : resolve()));
  });
  /** 重试式发布：规避「订阅未完成即发布」的竞态丢包 */
  const publishRepeat = async (vals, times = 10, everyMs = 400) => {
    for (let i = 0; i < times; i++) {
      await publish(vals);
      await sleep(everyMs);
    }
  };

  const alarmPublish = publishRepeat({ TE101: 95.5, P101RUN: 1, LT101: 62, FT101: 520 }, 6, 400);
  let unack = null;
  try {
    unack = await waitFor(async () => {
      const n = await cdp.eval(`return Number(document.querySelector('[data-testid="alarm-unack-count"]')?.textContent || 0);`);
      return n >= 3 ? n : null;
    }, 15000, 'alarm bar unack count');
  } catch (err) {
    const diag = await cdp.eval(`
      const m = document.querySelector('le5le-meta2d');
      const t = m?.penMap?.get('T101');
      return {
        alarmBar: !!document.querySelector('.alarm-bar'),
        countEl: document.querySelector('[data-testid="alarm-unack-count"]')?.textContent ?? null,
        penText: t ? String(t.text) : null,
        penProps: t?.properties?.map(p => ({ key: p.key, bind: p.bind?.id })),
        dsCount: (m?.data?.datasources || []).length,
        dsPoints: (m?.data?.datasources?.[0]?.dataPoints || []).map(p => p.key),
        alarmCfg: m?.data?.datasources?.[0]?.dataPoints?.[0]?.alarm,
        mode: m?.options?.mode,
      };
    `);
    console.log('[ALARM] A2 DIAG:', JSON.stringify(diag));
    const s = await (await fetch(BROKER_STATUS)).json();
    console.log('[ALARM] A2 BROKER:', JSON.stringify(s.clients));
    throw err;
  }
  check('A2', '超限推数触发报警条未确认计数（TE101 高限 + P101RUN 状态量 + FT101 无绑定点位）', unack >= 3, `unackCount=${unack}`);

  const activeApi = await waitFor(async () => {
    const r = await (await fetch(`${API}/api/drawings/${created.id}/alarm-events?status=active`)).json();
    return r.total >= 3 ? r : null;
  }, 10000, 'alarm events persisted');
  check('A3', '报警事件持久化（3 条 active，含无绑定点位 FT101——报警与画面绑定解耦）',
    activeApi.total === 3
      && activeApi.items.some((e) => e.pointKey === 'TE101' && e.type === 'high' && e.level === 'critical' && e.value === '95.5')
      && activeApi.items.some((e) => e.pointKey === 'P101RUN' && e.type === 'digital' && e.message === '循环泵运行中')
      && activeApi.items.some((e) => e.pointKey === 'FT101' && e.type === 'high' && e.level === 'critical' && e.value === '520'),
    JSON.stringify(activeApi.items.map((e) => ({ k: e.pointKey, t: e.type, v: e.value }))));
  const teEvent = activeApi.items.find((e) => e.pointKey === 'TE101');

  const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(OUTPUTS, 'alarm-e2e-screenshot.png'), Buffer.from(shot.data, 'base64'));

  // A4：UI 确认报警
  await cdp.eval(`document.querySelector('.alarm-bar').click()`);
  await sleep(600);
  const ackBtn = await waitFor(() => cdp.eval(`
    const items = Array.from(document.querySelectorAll('.alarm-item [data-pointkey], .alarm-item'));
    const btn = Array.from(document.querySelectorAll('.alarm-drawer-wrap .alarm-item .ack-btn'))
      .find(b => !b.disabled);
    if (!btn) return null;
    btn.click();
    return true;
  `), 8000, 'ack button');
  const ackedApi = await waitFor(async () => {
    const r = await (await fetch(`${API}/api/drawings/${created.id}/alarm-events?status=acked`)).json();
    return r.total >= 1 ? r : null;
  }, 8000, 'ack persisted');
  check('A4', 'UI 确认报警且后端 ackAt 落库（含审计）',
    !!ackBtn && ackedApi.total >= 1 && !!(await (await fetch(`${API}/api/audit?action=alarm.ack`)).json()).items.length,
    `acked=${ackedApi.total}`);

  // A5：恢复推数 -> 事件清除（先等报警工况发布完成，避免值来回震荡）
  await alarmPublish;
  await publishRepeat({ TE101: 70.5, P101RUN: 1, LT101: 62, FT101: 300 }, 4, 300);
  const clearedApi = await waitFor(async () => {
    const r = await (await fetch(`${API}/api/drawings/${created.id}/alarm-events?key=TE101`)).json();
    const latest = r.items?.[0];
    return latest && latest.endedAt ? r : null;
  }, 12000, 'event cleared');
  check('A5', '恢复值回写 endedAt（TE101 最新事件已关闭）', !!clearedApi && !!clearedApi.items[0].endedAt,
    JSON.stringify(clearedApi?.items?.slice(0, 2).map((e) => ({ k: e.pointKey, endedAt: e.endedAt, state: e.state }))));

  // A6：历史归档（变化才记：TE101 95.5 -> 70.5 至少 2 点）
  const hist = await waitFor(async () => {
    const r = await (await fetch(`${API}/api/drawings/${created.id}/history?key=TE101`)).json();
    return r.items.length >= 2 ? r : null;
  }, 12000, 'history archived');
  check('A6', '历史归档按间隔记录变化点位（TE101 ≥ 2 点）', !!hist && hist.items.length >= 2,
    JSON.stringify(hist?.items));

  // A6b：无绑定点位 FT101 同样归档（解耦验证：归档面向数据点）
  const histFt = await waitFor(async () => {
    const r = await (await fetch(`${API}/api/drawings/${created.id}/history?key=FT101`)).json();
    return r.items.length >= 2 ? r : null;
  }, 12000, 'unbound point history');
  check('A6b', '无绑定点位 FT101 历史归档（归档与画面绑定解耦）', !!histFt && histFt.items.length >= 2,
    JSON.stringify(histFt?.items?.slice(0, 3)));

  // A7：趋势弹窗渲染曲线
  await cdp.eval(`document.querySelector('.trend-btn').click()`);
  await sleep(400);
  await cdp.eval(`
    (() => {
      const opts = Array.from(document.querySelectorAll('.trend-dialog .t-select .t-option'));
      const te = opts.find(o => o.innerText.includes('TE101'));
      if (te) te.click();
    })()
  `);
  const polyline = await waitFor(() => cdp.eval(`
    const svg = document.querySelector('[data-testid="trend-chart"] svg');
    if (!svg) return null;
    const pl = svg.querySelector('polyline');
    return pl && pl.getAttribute('points').split(' ').length >= 2 ? pl.getAttribute('points').split(' ').length : null;
  `), 12000, 'trend polyline');
  check('A7', '趋势弹窗渲染 SVG 折线（≥2 数据点）', polyline >= 2, `pathPoints=${polyline}`);

  // A8：数字量恢复（P101RUN=0）
  await publishRepeat({ TE101: 70.5, P101RUN: 0, LT101: 62, FT101: 300 }, 4, 300);
  const digitalCleared = await waitFor(async () => {
    const r = await (await fetch(`${API}/api/drawings/${created.id}/alarm-events?key=P101RUN`)).json();
    const latest = r.items?.[0];
    return latest && latest.endedAt ? r : null;
  }, 12000, 'digital cleared');
  check('A8', '状态量恢复（P101RUN=0 清警，最新事件已关闭）', !!digitalCleared && !!digitalCleared.items[0].endedAt,
    JSON.stringify(digitalCleared?.items?.slice(0, 2).map((e) => ({ k: e.pointKey, endedAt: e.endedAt, state: e.state }))));

  // A9：报警历史查询 API（全部状态，含未确认恢复项）
  const all = await (await fetch(`${API}/api/drawings/${created.id}/alarm-events?limit=100`)).json();
  const teAll = all.items.filter((e) => e.pointKey === 'TE101');
  const prAll = all.items.filter((e) => e.pointKey === 'P101RUN');
  const ftAll = all.items.filter((e) => e.pointKey === 'FT101');
  check('A9', '报警事件查询（3 条事件各含完整生命周期：触发→确认→恢复）',
    all.total === 3 && teAll.length === 1 && prAll.length === 1 && ftAll.length === 1
      && teAll[0].startedAt && teAll[0].endedAt && prAll[0].startedAt && prAll[0].endedAt
      && ftAll[0].startedAt && ftAll[0].endedAt
      && (teAll[0].ackAt || prAll[0].ackAt || ftAll[0].ackAt),
    JSON.stringify(all.items.map((e) => ({ k: e.pointKey, ack: !!e.ackAt, ended: !!e.endedAt }))));

  // A12：通信故障报警（P1-1）——停止推数超过看门狗阈值（10s），数据源级 comm 事件触发
  console.log('[ALARM] A12: waiting for watchdog silence (comm alarm)...');
  const commActive = await waitFor(async () => {
    const r = await (await fetch(`${API}/api/drawings/${created.id}/alarm-events?status=active&limit=100`)).json();
    const comm = (r.items || []).find((e) => e.type === 'comm');
    return comm ? comm : null;
  }, 25000, 'comm alarm raised');
  check('A12', '数据源静默超时触发通信故障报警（ds 级 comm 事件，pointKey=dsId）',
    !!commActive && commActive.pointKey === 'plc' && commActive.level === 'critical' && !!commActive.startedAt,
    JSON.stringify({ pointKey: commActive?.pointKey, level: commActive?.level, msg: commActive?.message }));

  // A13：批量确认（P1-2）——报警面板「全部确认」后服务端无未确认事件
  await cdp.eval(`document.querySelector('.alarm-bar').click()`);
  await sleep(600);
  const ackAllBtn = await waitFor(() => cdp.eval(`
    const btn = document.querySelector('[data-testid="ack-all-btn"]');
    if (!btn || btn.disabled) return null;
    btn.click();
    return true;
  `), 8000, 'ack-all button');
  const unackedAfter = await waitFor(async () => {
    const r = await (await fetch(`${API}/api/drawings/${created.id}/alarm-events?status=unacked&limit=100`)).json();
    return r.total === 0 ? r : null;
  }, 10000, 'all unacked cleared');
  check('A13', '报警面板「全部确认」批量确认（服务端 unacked 归零，含 comm 事件）',
    !!ackAllBtn && !!unackedAfter,
    JSON.stringify(unackedAfter));

  // A14：恢复推数 -> comm 事件自动清警（endedAt 回写）
  await publishRepeat({ TE101: 70.5, P101RUN: 0, LT101: 62, FT101: 300 }, 5, 400);
  const commCleared = await waitFor(async () => {
    const r = await (await fetch(`${API}/api/drawings/${created.id}/alarm-events?limit=100`)).json();
    const comm = (r.items || []).find((e) => e.type === 'comm');
    return comm && comm.endedAt ? comm : null;
  }, 15000, 'comm alarm cleared');
  check('A14', '恢复推数后通信故障报警自动清警（cleared_acked 生命周期完整）',
    !!commCleared && !!commCleared.endedAt && !!commCleared.ackAt,
    JSON.stringify({ state: commCleared?.state, ack: !!commCleared?.ackAt, ended: !!commCleared?.endedAt }));

  // A15：图库符号状态化（P1-6）——rawValueUpdate 驱动状态符号换图（stop/run/fault）
  // 绑定 LT101（无报警配置）：1=运行（绿）、2=故障（红）、0=停止（默认），互不影响报警事件计数
  const penImage = () => cdp.eval(`return document.querySelector('le5le-meta2d')?.penMap?.get('SYM_PUMP')?.image || null;`);
  await publishRepeat({ TE101: 70.5, P101RUN: 0, LT101: 1, FT101: 300 }, 6, 300);
  const runImg = await waitFor(async () => ((await penImage()) === SYM_URLS.run ? true : null), 12000, 'symbol run state');
  await publishRepeat({ TE101: 70.5, P101RUN: 0, LT101: 2, FT101: 300 }, 4, 300);
  const faultImg = await waitFor(async () => ((await penImage()) === SYM_URLS.fault ? true : null), 12000, 'symbol fault state');
  await publishRepeat({ TE101: 70.5, P101RUN: 0, LT101: 0, FT101: 300 }, 4, 300);
  const stopImg = await waitFor(async () => ((await penImage()) === SYM_URLS.stop ? true : null), 12000, 'symbol stop state');
  // 状态切换不产生报警事件（LT101 无报警配置；事件总数维持 A12 之后的 4 = 3 点位事件 + 1 comm 事件）
  const allAfterState = await (await fetch(`${API}/api/drawings/${created.id}/alarm-events?limit=100`)).json();
  check('A15', '图库符号状态化（symbolState 绑定：1=run 绿 / 2=fault 红 / 0=stop 默认，rawValueUpdate 驱动换图）',
    !!runImg && !!faultImg && !!stopImg && allAfterState.total === 4,
    JSON.stringify({ run: !!runImg, fault: !!faultImg, stop: !!stopImg, total: allAfterState.total }));

  // A16：报警历史分页（P1-7）——批量写入 30 条历史事件，limit=10 三页翻页无重叠且 total 一致
  const now16 = Date.now();
  const batch16 = Array.from({ length: 30 }, (_, i) => ({
    dsId: 'plc',
    dsName: 'EMQX（报警验证）',
    pointKey: 'TE101',
    pointName: '一次供水温度',
    type: 'high',
    level: 'warning',
    message: `分页历史事件 ${i}`,
    startedAt: now16 - 3600000 - i * 1000, // 全部在过去，不干扰当前活动状态
  }));
  const pushed16 = await (await post(`/api/drawings/${created.id}/alarm-events`, { events: batch16 })).json();
  const p1 = await (await fetch(`${API}/api/drawings/${created.id}/alarm-events?limit=10&offset=0`)).json();
  const p2 = await (await fetch(`${API}/api/drawings/${created.id}/alarm-events?limit=10&offset=10`)).json();
  const p3 = await (await fetch(`${API}/api/drawings/${created.id}/alarm-events?limit=10&offset=20`)).json();
  const pAll = await (await fetch(`${API}/api/drawings/${created.id}/alarm-events?limit=100`)).json();
  const ids16 = new Set([...p1.items, ...p2.items, ...p3.items].map((x) => x.id));
  const seq16 = [...p1.items, ...p2.items, ...p3.items].map((x) => x.startedAt);
  let descOk = true;
  for (let i = 1; i < seq16.length; i++) if (seq16[i - 1] < seq16[i]) descOk = false;
  check('A16', '报警历史分页（offset 翻页 3 页无重叠、页序 startedAt DESC、total 与全量一致）',
    pushed16.items.length === 30 && p1.items.length === 10 && p2.items.length === 10 && p3.items.length === 10
      && ids16.size === 30 && descOk && p1.total === pAll.total,
    JSON.stringify({ total: p1.total, p1: p1.items.length, p2: p2.items.length, p3: p3.items.length, unique: ids16.size, desc: descOk }));

  // A17：报警搁置（P2 shelve）——搁置 P101RUN 后触发条件满足不产生新事件，解除后恢复触发，审计留痕
  const shelveRes = await (await post(`/api/drawings/${created.id}/alarm-shelves`, { dsId: 'plc', pointKey: 'P101RUN', by: 'e2e-op', hours: 2 })).json();
  check('A17a', '搁置 API（点位级持久化 + by 记录 + 到期时间戳）',
    shelveRes.total === 1 && shelveRes.items[0].pointKey === 'P101RUN' && shelveRes.items[0].by === 'e2e-op' && shelveRes.items[0].until > Date.now(),
    JSON.stringify(shelveRes.items[0]));
  // 引擎侧验证：重启运行页（loadShelves 在引擎启动时拉取后端搁置列表）
  await cdp.send('Page.navigate', { url: `${EDITOR_URL}view?drawingId=${created.id}&release=1` });
  await waitFor(() => cdp.eval(`return !!document.querySelector('le5le-meta2d')?.setMode;`), 30000, 'view page re-ready');
  await sleep(1000);
  await publishRepeat({ TE101: 70.5, P101RUN: 1, LT101: 0, FT101: 300 }, 6, 300);
  await sleep(2000);
  const prDuringShelve = await (await fetch(`${API}/api/drawings/${created.id}/alarm-events?key=P101RUN`)).json();
  check('A17b', '搁置期间触发条件满足不产生新事件（引擎启动加载搁置列表）',
    prDuringShelve.total === 1,
    JSON.stringify({ prEvents: prDuringShelve.total, total: (await (await fetch(`${API}/api/drawings/${created.id}/alarm-events?limit=1`)).json()).total }));
  // UI 搁置区显示 + 解除后恢复触发
  await cdp.eval(`document.querySelector('.alarm-bar').click()`);
  await sleep(600);
  const shelveZone = await cdp.eval(`return !!document.querySelector('[data-testid="shelve-zone"]');`);
  await cdp.eval(`
    (() => {
      const btns = Array.from(document.querySelectorAll('.shelve-item button'));
      const b = btns.find(x => x.textContent.includes('恢复'));
      if (b) b.click();
      return !!b;
    })()
  `);
  await sleep(800);
  const shelveAfter = await (await fetch(`${API}/api/drawings/${created.id}/alarm-shelves`)).json();
  // 解除后重新推值（digital 报警由值推送驱动评估）→ 恢复触发
  await publishRepeat({ TE101: 70.5, P101RUN: 1, LT101: 0, FT101: 300 }, 6, 300);
  const prAfterUnshelve = await waitFor(async () => {
    const r = await (await fetch(`${API}/api/drawings/${created.id}/alarm-events?key=P101RUN&status=active`)).json();
    return r.total >= 1 ? r : null;
  }, 12000, 'alarm re-raised after unshelve');
  const shelveAudit = await (await fetch(`${API}/api/audit?action=alarm.shelve&drawingId=${created.id}`)).json();
  const unshelveAudit = await (await fetch(`${API}/api/audit?action=alarm.unshelve&drawingId=${created.id}`)).json();
  check('A17', '报警搁置全链路（UI 搁置区渲染 → 解除恢复 → 后端清空 → 触发恢复 → shelve/unshelve 审计）',
    !!shelveZone && shelveAfter.total === 0 && !!prAfterUnshelve && !!shelveAudit.items.length && !!unshelveAudit.items.length,
    JSON.stringify({ zone: shelveZone, shelves: shelveAfter.total, reRaised: prAfterUnshelve?.total, shelveAudit: shelveAudit.items.length, unshelveAudit: unshelveAudit.items.length }));

  // A10：工业图库（编辑器图形面板含工业图库分组且符号数正确）
  await cdp.send('Page.navigate', { url: EDITOR_URL });
  await waitFor(() => cdp.eval(`return !!document.querySelector('le5le-meta2d')?.setMode;`), 30000, 'editor ready');
  await sleep(600);
  const gallery = await cdp.eval(`
    const panels = Array.from(document.querySelectorAll('.t-collapse-panel'));
    const panel = panels.find(p => p.querySelector('.t-collapse-panel__header')?.textContent.includes('工业图库'));
    return {
      exists: !!panel,
      count: panel ? panel.querySelectorAll('.graphic').length : 0,
      svgCount: panel ? panel.querySelectorAll('.graphic .svg-box svg').length : 0,
    };
  `);
  check('A10', '编辑器工业图库面板渲染（≥30 个 SVG 符号）', gallery.exists && gallery.count >= 30 && gallery.svgCount >= 30,
    JSON.stringify(gallery));
  // 图库符号可拖入（模拟点击选中 + dragEnd 落笔）
  await cdp.eval(`
    (() => {
      const panels = Array.from(document.querySelectorAll('.t-collapse-panel'));
      const panel = panels.find(p => p.querySelector('.t-collapse-panel__header')?.textContent.includes('工业图库'));
      const g = panel.querySelector('.graphic');
      g.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    })()
  `);
  await sleep(200);
  const inserted = await cdp.eval(`
    const m = document.querySelector('le5le-meta2d');
    return { caches: (m.addCaches || []).length, firstType: m.addCaches?.[0]?.type, hasImage: !!m.addCaches?.[0]?.image?.startsWith('data:image/svg+xml') };
  `);
  check('A11', '图库符号可选中并携带内联 SVG data URL（无外部资源依赖）',
    inserted.caches >= 1 && inserted.firstType === 'image' && inserted.hasImage, JSON.stringify(inserted));

  report.finishedAt = new Date().toISOString();
  report.summary = `ALL PASSED (${report.checks.length}/${report.checks.length})`;
  fs.writeFileSync(path.join(OUTPUTS, 'alarm-e2e-report.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(`[ALARM] ALL PASSED (${report.checks.length}/${report.checks.length})`);
} catch (err) {
  report.errors.push(String(err && err.stack || err));
  report.finishedAt = new Date().toISOString();
  fs.writeFileSync(path.join(OUTPUTS, 'alarm-e2e-report.json'), JSON.stringify(report, null, 2) + '\n');
  console.error('[ALARM] FAILED:', err);
  process.exitCode = 1;
} finally {
  try { pub && pub.end && pub.end(true); } catch {}
  for (const proc of [chrome, staticSrv, backend, broker]) {
    try { proc && proc.kill && proc.kill('SIGTERM'); } catch {}
  }
}
