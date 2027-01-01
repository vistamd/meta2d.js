/**
 * 单点位静默端到端验证（真实 MQTT over WS）：
 * 同一数据源两个点位，只持续推 TE101；超过 PT101 的 staleTimeoutMs 后：
 *   - 数据源仍在线，仅 PT101 绑定的图元出现「点位静默」覆盖（琥珀色），T101 不误伤；
 *   - HUD 显示「在线 · 1 点位静默」，总状态为「实时链路正常 · 1 点位静默」。
 * 恢复同时推两个点位 → 静默覆盖消失、数值恢复；全部停推 → 数据源级「数据超时」覆盖两图元。
 *
 * 端口：Broker TCP 1888 / WS 9006 / status 9106；后端 3115；静态 5195；CDP 9228。
 * 结果写入 e2e/results/silent-e2e-report.json 与 silent-e2e-screenshot.png / silent-e2e-offline.png。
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

const CDP_PORT = 9228;
const STATIC_PORT = 5195;
const API_PORT = 3115;
const BROKER_TCP = 1888;
const BROKER_WS = 9006;
const BROKER_STATUS_PORT = 9106;
const API = `http://127.0.0.1:${API_PORT}`;
const VIEW_URL = `http://127.0.0.1:${STATIC_PORT}/view`;
const BROKER_STATUS = `http://127.0.0.1:${BROKER_STATUS_PORT}/status`;
const AUTH_USER = 'hmi_user';
const AUTH_PASS = 'secret-silent-2027';
const TMP = path.join(os.tmpdir(), `df-silent-e2e-${process.pid}`);
const USER_DIR = path.join(TMP, 'chrome');
const DATA_DIR = path.join(TMP, 'data');

const report = { startedAt: new Date().toISOString(), checks: [], errors: [] };
function check(name, ok, detail = '') {
  report.checks.push({ name, ok, detail });
  console.log(`[SILENT] ${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' -> ' + detail : ''}`);
  if (!ok) throw new Error('CHECK FAILED: ' + name + ' ' + detail);
}

const boundTextPen = (id, x, label, pointKey) => ({
  id,
  type: 0,
  x,
  y: 120,
  width: 220,
  height: 70,
  text: '---',
  background: '#E6F1FB',
  fill: '#E6F1FB',
  color: '#1F2D3D',
  fontSize: 18,
  properties: [{ key: 'text', label, type: 'float', bind: { id: pointKey } }],
});

const drawingData = () => ({
  name: '单点位静默测试',
  datasources: [
    {
      id: 'plc',
      name: '换热站PLC',
      type: 'MQTT',
      connectConfig: {
        url: `ws://127.0.0.1:${BROKER_WS}/mqtt`,
        topics: 'silent/data/#',
        options: {
          clientId: 'meta2d-silent-e2e',
          username: '',
          password: '',
          reconnectPeriod: 1000,
        },
      },
      dataPoints: [
        { key: 'TE101', name: '主温度', type: 'float' },
        // 事件型点位：单独把静默阈值调小，便于验证「仅该点位静默」
        { key: 'PT101', name: '备用压力', type: 'float', staleTimeoutMs: 2000 },
      ],
      enable: true,
      watchdog: { timeoutMs: 3000 },
    },
  ],
  pens: [
    boundTextPen('T101', 120, '主温度', 'TE101'),
    boundTextPen('P101', 400, '备用压力', 'PT101'),
    {
      id: 'S101',
      type: 0,
      x: 120,
      y: 240,
      width: 240,
      height: 48,
      text: '静默测试',
      background: '#F3F4F6',
      fill: '#F3F4F6',
      color: '#1F2D3D',
      fontSize: 14,
    },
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

let broker, backend, staticSrv, chrome, publisher, pubTimer;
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

  backend = spawnNode(path.join(REPO_ROOT, 'diagram-flow-server/server.mjs'), {
    cwd: path.join(REPO_ROOT, 'diagram-flow-server'),
    env: { PORT: String(API_PORT), DATA_DIR },
  });
  backend.stderr.on('data', (d) => process.stderr.write('[api] ' + d));
  await waitFor(async () => (await fetch(`${API}/api/health`)).ok, 12000, 'backend ready');

  staticSrv = spawnNode('static-server.mjs', {
    env: { STATIC_PORT: String(STATIC_PORT), API_TARGET: API },
  });
  staticSrv.stderr.on('data', (d) => process.stderr.write('[static] ' + d));
  await waitFor(async () => (await fetch(`${VIEW_URL.replace('/view', '')}/api/health`)).ok, 12000, 'static proxy ready');

  // 准备图纸：创建（脱敏）→ 凭据入库 → 发布
  const created = await api('/api/drawings', {
    method: 'POST',
    body: JSON.stringify({ name: '单点位静默测试', data: drawingData() }),
  });
  const drawingId = created.id;
  await api(`/api/credentials/${drawingId}/plc`, {
    method: 'PUT',
    body: JSON.stringify({ credentials: { username: AUTH_USER, password: AUTH_PASS } }),
  });
  const rel = await api(`/api/drawings/${drawingId}/release`, { method: 'POST', body: '{}' });
  check('准备：图纸已发布且凭据已独立存储', rel.releaseVersion === 1, `id=${drawingId}`);

  chrome = launchChrome({ port: CDP_PORT, userDir: USER_DIR });
  const cdp = await connectCdp(CDP_PORT);
  await cdp.send('Page.navigate', { url: `${VIEW_URL}?drawingId=${drawingId}&release=1` });
  await waitFor(
    () => cdp.eval(`return !!document.querySelector('le5le-meta2d')?.penMap?.get('T101') && !!document.querySelector('.df-link-bar');`),
    25000,
    'view loaded'
  );

  const num = (v) => {
    const s = v == null ? '' : String(v).trim();
    if (!s || s === '---') return null;
    const n = Number(s);
    return Number.isFinite(n) ? n : null;
  };
  const readHud = () =>
    cdp.eval(`
      const m = document.querySelector('le5le-meta2d');
      const bar = document.querySelector('.df-link-bar');
      const layer = m?.shadowRoot?.querySelector('.df-stale-layer');
      const staleIds = layer ? Array.from(layer.querySelectorAll('.df-stale-box')).map(b => b.dataset.penId) : [];
      const silentIds = layer ? Array.from(layer.querySelectorAll('.df-silent-box')).map(b => b.dataset.penId) : [];
      const silentTags = layer ? Array.from(layer.querySelectorAll('.df-silent-box .df-overlay-tag')).map(t => t.textContent) : [];
      const t = m?.penMap?.get('T101');
      const p = m?.penMap?.get('P101');
      return {
        bar: bar?.innerText || '',
        barClass: bar?.className || '',
        staleIds, silentIds, silentTags,
        tText: t?.text ?? null, tRaw: t?.text,
        pText: p?.text ?? null, pRaw: p?.text,
      };
    `);

  // 发布端（带认证）；mode: single=只推 TE101；both=两点位都推；none=停推
  const state = { mode: 'single', seq: 0 };
  publisher = mqtt.connect(`mqtt://127.0.0.1:${BROKER_TCP}`, {
    username: AUTH_USER,
    password: AUTH_PASS,
    clientId: 'silent-telemetry',
    reconnectPeriod: 500,
    connectTimeout: 3000,
  });
  publisher.on('error', () => {});
  await new Promise((resolve, reject) => {
    publisher.once('connect', resolve);
    publisher.once('error', reject);
  });
  pubTimer = setInterval(() => {
    if (state.mode === 'none') return;
    state.seq = Math.round((state.seq + 0.1) * 10) / 10;
    const base = 60 + state.seq;
    const payload = state.mode === 'single' ? { TE101: base } : { TE101: base, PT101: 200 + state.seq };
    publisher.publish('silent/data/telemetry', JSON.stringify(payload));
  }, 250);

  // 1. 数据源在线、主点位正常更新（备用点位尚未静默判定前）
  await waitFor(async () => {
    const h = await readHud();
    return h.bar.includes('在线') && num(h.tText) != null && num(h.tText) > 60 ? h : null;
  }, 12000, 'online + TE101');
  console.log('[SILENT] 数据源在线，开始等待 PT101 静默判定（staleTimeoutMs=2000）');

  // 2. 超过 PT101 阈值（2s）后：数据源仍在线，仅 P101 出现「点位静默」
  await waitFor(async () => {
    const h = await readHud();
    return num(h.tText) != null && h.bar.includes('点位静默') && h.silentIds.includes('P101') ? h : null;
  }, 12000, 'silent overlay P101');
  const silent = await readHud();
  const silentDetail = {
    bar: silent.bar,
    barClass: silent.barClass,
    staleIds: silent.staleIds,
    silentIds: silent.silentIds,
    silentTags: silent.silentTags,
    tText: silent.tText,
    pText: silent.pText,
  };
  check('数据源仍在线且主点位持续更新（未误判整源离线）',
    silent.bar.includes('在线') && silent.bar.includes('实时链路正常') && silent.bar.includes('1 点位静默') && num(silent.tText) != null && num(silent.tText) > 60,
    JSON.stringify({ bar: silent.bar, t: silent.tText }));
  check('仅静默点位图元出现「点位静默」覆盖（P101），T101 不被误伤',
    JSON.stringify(silent.silentIds) === JSON.stringify(['P101']) &&
      silent.staleIds.length === 0 &&
      JSON.stringify(silent.silentTags) === JSON.stringify(['点位静默']) &&
      silent.barClass.includes('is-silent') &&
      String(silent.pText) === '---',
    JSON.stringify(silentDetail));

  await saveScreenshot(cdp, 'silent-e2e-screenshot.png');

  // 3. 恢复推送备用点位 → 静默覆盖消失、数值更新
  state.mode = 'both';
  await waitFor(async () => {
    const h = await readHud();
    return h.silentIds.length === 0 && !h.bar.includes('点位静默') && num(h.pText) != null ? h : null;
  }, 10000, 'silent recovered');
  const recovered = await readHud();
  check('恢复上报后点位静默消失、两图元均正常更新',
    recovered.silentIds.length === 0 && recovered.staleIds.length === 0 &&
      num(recovered.pText) != null && num(recovered.tText) != null &&
      recovered.bar.includes('在线') && !recovered.bar.includes('点位静默'),
    JSON.stringify({ bar: recovered.bar, t: recovered.tText, p: recovered.pText }));

  // 4. 全部停推超过数据源阈值（3s）→ 数据源级「数据超时」覆盖两图元，不再标单点静默
  state.mode = 'none';
  await waitFor(async () => {
    const h = await readHud();
    return h.bar.includes('离线') && h.staleIds.includes('T101') && h.staleIds.includes('P101') ? h : null;
  }, 12000, 'source timeout overlay');
  const offline = await readHud();
  check('全部停推超时：数据源级「数据超时」覆盖两图元，不再重复标单点静默',
    offline.bar.includes('链路异常') &&
      JSON.stringify(offline.staleIds) === JSON.stringify(['P101', 'T101']) &&
      offline.silentIds.length === 0 &&
      offline.silentTags.length === 0,
    JSON.stringify({ bar: offline.bar, staleIds: offline.staleIds, silentIds: offline.silentIds }));

  await saveScreenshot(cdp, 'silent-e2e-offline.png');

  // 5. 恢复推数 → 数据源重新在线、超时覆盖清除
  state.mode = 'both';
  await waitFor(async () => {
    const h = await readHud();
    return h.bar.includes('在线') && !h.bar.includes('离线') && h.staleIds.length === 0 ? h : null;
  }, 10000, 'source recovered');
  const back = await readHud();
  check('恢复推数后数据源重新在线、数据超时覆盖清除',
    back.bar.includes('实时链路正常') && back.staleIds.length === 0 && back.silentIds.length === 0 && num(back.tText) != null,
    JSON.stringify({ bar: back.bar, t: back.tText, p: back.pText }));

  report.passed = true;
  report.checksCount = report.checks.length;
  report.errors = cdp.errors;
  writeReport('silent-e2e-report.json', report);
  console.log('[SILENT] ALL PASS', report.checks.length, 'checks');
} catch (err) {
  report.passed = false;
  report.errors.push(String(err?.stack || err));
  writeReport('silent-e2e-report.json', report);
  console.error('[SILENT] FAILED:', err);
  process.exitCode = 1;
} finally {
  try { if (pubTimer) clearInterval(pubTimer); } catch {}
  try { publisher?.end(true); } catch {}
  try { chrome?.kill('SIGKILL'); } catch {}
  try { broker?.kill('SIGKILL'); } catch {}
  try { backend?.kill('SIGKILL'); } catch {}
  try { staticSrv?.kill('SIGKILL'); } catch {}
  await sleep(300);
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
}
