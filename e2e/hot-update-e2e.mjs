/**
 * 运行态发布热更新端到端验证（自包含）：
 * 发布新版本 → 运行页自动热切换到新发布版（不整页刷新、保留视图、重建 MQTT 连接与凭据注入）；
 * 未发布不切换；后端不可用时保留旧版本并在恢复后继续；支持回滚发布。
 *
 * 端口：Broker TCP 1886 / WS 9004 / status 9104；后端 3112；静态 5193；CDP 9226。
 * 结果写入 e2e/results/hot-update-e2e-report.json 与 hot-update-e2e-screenshot.png
 */
import mqtt from 'mqtt';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  REPO_ROOT,
  sleep,
  waitFor,
  launchChrome,
  connectCdp,
  spawnNode,
  writeReport,
  saveScreenshot,
} from './lib/harness.mjs';

const CDP_PORT = 9226;
const API_PORT = 3112;
const STATIC_PORT = 5193;
const BROKER_TCP = 1886;
const BROKER_WS = 9004;
const BROKER_STATUS_PORT = 9104;
const VIEW_URL = `http://127.0.0.1:${STATIC_PORT}/view`;
const API = `http://127.0.0.1:${API_PORT}`;
const BROKER_STATUS = `http://127.0.0.1:${BROKER_STATUS_PORT}/status`;
const AUTH_USER = 'hmi_user';
const AUTH_PASS = 'secret-hot-2027';
const POLL_MS = 500;
const TMP = path.join(os.tmpdir(), `df-hot-update-e2e-${process.pid}`);
const USER_DIR = path.join(TMP, 'chrome');
const DATA_DIR = path.join(TMP, 'data');

const report = { startedAt: new Date().toISOString(), checks: [], errors: [] };
function check(name, ok, detail = '') {
  report.checks.push({ name, ok, detail });
  console.log(`[HOT] ${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' -> ' + detail : ''}`);
  if (!ok) throw new Error('CHECK FAILED: ' + name + ' ' + detail);
}

function makeDrawing({ clientId, title, pens }) {
  return {
    name: title,
    datasources: [
      {
        id: 'plc',
        name: '换热站PLC',
        type: 'MQTT',
        connectConfig: {
          url: `ws://127.0.0.1:${BROKER_WS}/mqtt`,
          topics: 'heating/data/#',
          options: {
            clientId,
            username: '',
            password: '',
            reconnectPeriod: 1000,
          },
        },
        dataPoints: [
          { key: 'TE101', name: '一次供水温度', type: 'float' },
          { key: 'PT101', name: '一次供水压力', type: 'float' },
        ],
        enable: true,
        watchdog: { timeoutMs: 8000 },
      },
    ],
    pens,
  };
}

const boundTextPen = (id, x, width, label, pointKey) => ({
  id,
  type: 0,
  x,
  y: 120,
  width,
  height: 70,
  text: '---',
  background: '#E6F1FB',
  fill: '#E6F1FB',
  color: '#1F2D3D',
  fontSize: 18,
  properties: [{ key: 'text', label, type: 'float', bind: { id: pointKey } }],
});

const staticPen = (id, x, text) => ({
  id,
  type: 0,
  x,
  y: 240,
  width: 240,
  height: 48,
  text,
  background: '#F3F4F6',
  fill: '#F3F4F6',
  color: '#1F2D3D',
  fontSize: 14,
});

const v1Data = () =>
  makeDrawing({
    clientId: 'meta2d-hot-v1',
    title: '热更新测试 v1',
    pens: [
      boundTextPen('T101', 120, 220, '一次供水温度', 'TE101'),
      boundTextPen('P101', 380, 220, '一次供水压力', 'PT101'),
      staticPen('S101', 120, 'v1 标识'),
    ],
  });

// v2：T101 改位置/宽度，新增同点位 T102，删除 P101；clientId 变更以验证旧连接被清理
const v2Data = () =>
  makeDrawing({
    clientId: 'meta2d-hot-v2',
    title: '热更新测试 v2',
    pens: [
      boundTextPen('T101', 260, 260, '一次供水温度', 'TE101'),
      boundTextPen('T102', 620, 220, '一次供水温度(新)', 'TE101'),
      staticPen('S101', 120, 'v2 标识'),
    ],
  });

// v3：在 v2 基础上再新增 T103（绑定 PT101），删除 T102
const v3Data = () =>
  makeDrawing({
    clientId: 'meta2d-hot-v3',
    title: '热更新测试 v3',
    pens: [
      boundTextPen('T101', 260, 260, '一次供水温度', 'TE101'),
      boundTextPen('T103', 620, 220, '一次供水压力', 'PT101'),
      staticPen('S101', 120, 'v3 标识'),
    ],
  });

async function api(pathname, init = {}) {
  const res = await fetch(`${API}${pathname}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init.headers || {}) },
  });
  const text = await res.text();
  const body = text ? JSON.parse(text) : {};
  if (!res.ok) throw new Error(`API ${pathname} -> ${res.status} ${body.error || text}`);
  return body;
}

let broker, backend, staticSrv, chrome, pub;
async function startBackend() {
  backend = spawnNode(path.join(REPO_ROOT, 'diagram-flow-server/server.mjs'), {
    cwd: path.join(REPO_ROOT, 'diagram-flow-server'),
    env: { PORT: String(API_PORT), DATA_DIR },
  });
  backend.stderr.on('data', (d) => process.stderr.write('[api] ' + d));
  await waitFor(async () => (await fetch(`${API}/api/health`)).ok, 12000, 'backend ready');
}

try {
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.mkdirSync(USER_DIR, { recursive: true });
  fs.mkdirSync(DATA_DIR, { recursive: true });

  broker = spawnNode('broker.mjs', {
    env: {
      AUTH_USER,
      AUTH_PASS,
      MQTT_TCP_PORT: String(BROKER_TCP),
      MQTT_WS_PORT: String(BROKER_WS),
      MQTT_STATUS_PORT: String(BROKER_STATUS_PORT),
    },
  });
  broker.stderr.on('data', (d) => process.stderr.write('[broker] ' + d));
  await waitFor(async () => (await fetch(BROKER_STATUS)).ok, 12000, 'auth broker');

  await startBackend();

  staticSrv = spawnNode('static-server.mjs', {
    env: { STATIC_PORT: String(STATIC_PORT), API_TARGET: API },
  });
  staticSrv.stderr.on('data', (d) => process.stderr.write('[static] ' + d));
  await waitFor(async () => (await fetch(`${VIEW_URL.replace('/view', '')}/api/health`)).ok, 12000, 'static proxy ready');

  chrome = launchChrome({ port: CDP_PORT, userDir: USER_DIR });
  const cdp = await connectCdp(CDP_PORT);

  const evalPage = (code) => cdp.eval(code);
  const badge = () =>
    evalPage(`
      const el = document.querySelector('.df-release-badge');
      return el
        ? { state: el.dataset.state || '', version: el.dataset.version || '', latest: el.dataset.latest || '', text: el.textContent.trim() }
        : null;
    `);
  const waitBadgeVersion = (v, timeout = 10000) =>
    waitFor(async () => {
      const b = await badge();
      return b && b.version === String(v) && b.state === 'watching' ? b : null;
    }, timeout, `release badge v${v}`);
  const penInfo = (id) =>
    evalPage(`
      const m = document.querySelector('le5le-meta2d');
      const p = m?.penMap?.get(${JSON.stringify(id)});
      return p ? { id: p.id, text: p.text, x: p.x, width: p.width } : null;
    `);
  const mqttClients = async () => {
    const s = await (await fetch(BROKER_STATUS)).json();
    return s.clients.map(([id]) => id);
  };
  const waitMqttClient = (id, present = true, timeout = 12000) =>
    waitFor(async () => {
      const ids = await mqttClients();
      return present ? ids.includes(id) : !ids.includes(id);
    }, timeout, `broker client ${id} ${present ? 'connected' : 'gone'}`);

  // ---- 1. 创建图纸 v1 + 凭据 + 发布 ----
  const created = await api('/api/drawings', {
    method: 'POST',
    body: JSON.stringify({ name: '热更新测试', data: v1Data(), note: 'v1' }),
  });
  const drawingId = created.id;
  await api(`/api/credentials/${drawingId}/plc`, {
    method: 'PUT',
    body: JSON.stringify({ credentials: { username: AUTH_USER, password: AUTH_PASS } }),
  });
  const rel1 = await api(`/api/drawings/${drawingId}/release`, { method: 'POST', body: JSON.stringify({}) });
  check('准备：v1 已发布', rel1.releaseVersion === 1 && typeof rel1.releasedAt === 'number', `id=${drawingId}`);

  // ---- 2. 打开运行页（发布版 + 500ms 轮询）----
  await cdp.send('Page.navigate', { url: `${VIEW_URL}?drawingId=${drawingId}&release=1&poll=${POLL_MS}` });
  await waitFor(() => evalPage(`return document.querySelector('le5le-meta2d')?.penMap?.get('T101')?.id === 'T101';`), 20000, 'view v1 loaded');
  await waitFor(() => evalPage(`return document.querySelector('.df-release-badge')?.dataset.version === '1';`), 6000, 'badge v1');
  await sleep(500);
  check('运行页加载 v1 并进入自动更新监视', (await badge()).state === 'watching');

  // 记录页面实例标记与自定义视图，用于验证「不整页刷新」与「保留视图」
  await evalPage(`
    window.__hotMarker = 'kept-' + Date.now();
    const m = document.querySelector('le5le-meta2d');
    m.scale(1.35, { x: 0, y: 0 });
    m.setViewPosition(-40, -25);
    return true;
  `);
  const markerBefore = await evalPage(`return window.__hotMarker;`);
  const viewBefore = await evalPage(`
    const m = document.querySelector('le5le-meta2d');
    return { x: m.data.x, y: m.data.y, scale: m.data.scale };
  `);

  await waitMqttClient('meta2d-hot-v1', true);

  // 真实推数：v1 两个绑定生效
  pub = await mqtt.connect(`mqtt://127.0.0.1:${BROKER_TCP}`, {
    username: AUTH_USER,
    password: AUTH_PASS,
    clientId: 'hot-publisher',
    reconnectPeriod: 0,
  });
  await new Promise((resolve, reject) => { pub.once('connect', resolve); pub.once('error', reject); });
  const publish = (payload) =>
    new Promise((resolve, reject) =>
      pub.publish('heating/data/station/telemetry', JSON.stringify(payload), { qos: 0 }, (err) => (err ? reject(err) : resolve()))
    );
  await publish({ TE101: 85.2, PT101: 0.42 });
  await waitFor(async () => (await penInfo('T101'))?.text == '85.2' && (await penInfo('P101'))?.text == '0.42', 8000, 'v1 bindings');
  check('v1 运行态绑定生效（带认证 MQTT）', true, 'T101=85.2, P101=0.42');

  // ---- 3. 仅保存 v2 不发布：不应触发切换 ----
  await api(`/api/drawings/${drawingId}`, {
    method: 'PUT',
    body: JSON.stringify({ data: v2Data(), baseVersion: 1, note: 'v2-unreleased' }),
  });
  await sleep(POLL_MS * 3 + 400);
  const afterUnreleased = {
    badge: await badge(),
    t102: await penInfo('T102'),
    p101: await penInfo('P101'),
    t101: await penInfo('T101'),
  };
  check(
    '仅保存未发布：运行页保持 v1 不切换',
    afterUnreleased.badge.version === '1' && afterUnreleased.t102 === null && afterUnreleased.p101 !== null && String(afterUnreleased.t101?.text) === '85.2',
    `badge=${afterUnreleased.badge.version}, state=${afterUnreleased.badge.state}, T101=${afterUnreleased.t101?.text}, P101=${afterUnreleased.p101 ? '存在' : '无'}, T102=${afterUnreleased.t102 ? '存在' : '无'}`
  );

  // ---- 4. 发布 v2：运行页自动热切换 ----
  const rel2 = await api(`/api/drawings/${drawingId}/release`, { method: 'POST', body: JSON.stringify({}) });
  await waitBadgeVersion(2, 12000);
  const switched = {
    t102: await penInfo('T102'),
    p101: await penInfo('P101'),
    t101: await penInfo('T101'),
    marker: await evalPage(`return window.__hotMarker;`),
    view: await evalPage(`const m = document.querySelector('le5le-meta2d'); return { x: m.data.x, y: m.data.y, scale: m.data.scale };`),
    injected: await evalPage(`
      const m = document.querySelector('le5le-meta2d');
      return {
        clientId: m.data.datasources?.[0]?.connectConfig?.options?.clientId,
        password: m.data.datasources?.[0]?.connectConfig?.options?.password,
        mode: m.options?.mode,
      };
    `),
  };
  check('发布 v2 后运行页自动热切换到 v2', switched.t102?.id === 'T102' && switched.p101 === null && switched.t101?.id === 'T101',
    `T102=${switched.t102 ? '出现' : '无'}, P101=${switched.p101 ? '存在' : '已移除'}, T101.x=${switched.t101?.x}`);
  check('热切换未整页刷新（页面实例标记保留）', switched.marker === markerBefore && !!markerBefore, `marker=${switched.marker}`);
  check(
    '热切换保留当前视图（平移/缩放）',
    Math.abs(switched.view.x - viewBefore.x) < 1 && Math.abs(switched.view.y - viewBefore.y) < 1 && Math.abs(switched.view.scale - viewBefore.scale) < 1e-3,
    `before=${JSON.stringify(viewBefore)}, after=${JSON.stringify(switched.view)}`
  );
  check('新版本数据源已注入凭据且保持运行模式', switched.injected.password === AUTH_PASS && switched.injected.clientId === 'meta2d-hot-v2' && switched.injected.mode === 0,
    `clientId=${switched.injected.clientId}, mode=${switched.injected.mode}`);
  await waitMqttClient('meta2d-hot-v2', true);
  await waitMqttClient('meta2d-hot-v1', false);
  check('热切换重建 MQTT 连接：旧连接已断开、新连接已建立', true, 'v1 已断开 / v2 已连接');

  // 新版本绑定继续生效（T101 与新增的 T102 都绑定 TE101）
  await publish({ TE101: 96.4, PT101: 0.55 });
  await waitFor(async () => (await penInfo('T101'))?.text == '96.4' && (await penInfo('T102'))?.text == '96.4', 8000, 'v2 bindings');
  check('热切换后真实推数生效（含新增图元绑定）', true, 'T101=96.4, T102=96.4');

  // ---- 5. 后端不可用：保留 v2 并进入 failed，恢复后回到 watching ----
  backend.kill('SIGKILL');
  await sleep(300);
  const failed = await waitFor(async () => {
    const b = await badge();
    return b && b.state === 'failed' ? b : null;
  }, 8000, 'badge failed while backend down');
  const duringOutage = { t102: await penInfo('T102'), t101: await penInfo('T101') };
  check(
    '后端不可用：保留当前版本并提示失败',
    failed.version === '2' && duringOutage.t102?.id === 'T102' && String(duringOutage.t101?.text) === '96.4',
    `badge="${failed.text}"`
  );
  await startBackend();
  await waitFor(async () => (await badge())?.state === 'watching', 15000, 'badge recovered');
  const afterRecover = { badge: await badge(), t102: await penInfo('T102'), marker: await evalPage(`return window.__hotMarker;`) };
  check('后端恢复：自动回到监视状态且未重载页面', afterRecover.badge.version === '2' && afterRecover.t102?.id === 'T102' && afterRecover.marker === markerBefore,
    `badge="${afterRecover.badge.text}"`);

  // ---- 6. 连续发布 v3：再次热切换到 v3（新增 T103、移除 T102）----
  const upd3 = await api(`/api/drawings/${drawingId}`, {
    method: 'PUT',
    body: JSON.stringify({ data: v3Data(), baseVersion: 2, note: 'v3' }),
  });
  const rel3 = await api(`/api/drawings/${drawingId}/release`, { method: 'POST', body: JSON.stringify({}) });
  await waitBadgeVersion(3, 12000);
  const v3 = { t103: await penInfo('T103'), t102: await penInfo('T102'), t101: await penInfo('T101') };
  check('连续发布 v3：再次热切换（T103 出现、T102 移除）', rel3.releaseVersion === upd3.version && v3.t103?.id === 'T103' && v3.t102 === null && v3.t101?.id === 'T101');
  await waitMqttClient('meta2d-hot-v3', true);
  await waitMqttClient('meta2d-hot-v2', false);
  await publish({ TE101: 60.1, PT101: 0.77 });
  await waitFor(async () => (await penInfo('T103'))?.text == '0.77', 8000, 'v3 T103 binding');
  check('v3 新绑定生效（T103 ← PT101）', true, 'T103=0.77');

  // ---- 7. 回滚发布到 v2：版本号回退同样触发热切换 ----
  const rollback = await api(`/api/drawings/${drawingId}/release`, { method: 'POST', body: JSON.stringify({ version: 2 }) });
  await waitBadgeVersion(2, 12000);
  const back = { t102: await penInfo('T102'), t103: await penInfo('T103'), marker: await evalPage(`return window.__hotMarker;`) };
  check('回滚发布到 v2：运行页自动切回 v2（T102 恢复、T103 移除）', rollback.releaseVersion === 2 && back.t102?.id === 'T102' && back.t103 === null && back.marker === markerBefore);
  await waitMqttClient('meta2d-hot-v2', true);
  await waitMqttClient('meta2d-hot-v3', false);
  // 回滚热切换后再次真实推数，确认连接重建与绑定恢复
  await publish({ TE101: 88.8, PT101: 0.33 });
  await waitFor(async () => String((await penInfo('T102'))?.text) == '88.8', 8000, 'post-rollback binding');
  check('回滚后真实推数恢复（连接与绑定生效）', String((await penInfo('T102'))?.text) === '88.8' && String((await penInfo('T101'))?.text) === '88.8', 'T101=T102=88.8');
  await sleep(400);

  await saveScreenshot(cdp, 'hot-update-e2e-screenshot.png');
  report.errors = cdp.errors;
  report.releaseVersions = { v1: rel1, v2: rel2, v3: rel3, rollback };
  writeReport('hot-update-e2e-report.json', report);
  console.log('[HOT] ALL PASS', report.checks.length, 'checks');
} catch (err) {
  report.errors.push(String(err?.stack || err));
  writeReport('hot-update-e2e-report.json', report);
  console.error('[HOT] FAILED:', err);
  process.exitCode = 1;
} finally {
  try { pub?.end(true); } catch {}
  try { chrome?.kill('SIGKILL'); } catch {}
  try { broker?.kill('SIGKILL'); } catch {}
  try { backend?.kill('SIGKILL'); } catch {}
  try { staticSrv?.kill('SIGKILL'); } catch {}
  await sleep(300);
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
}
