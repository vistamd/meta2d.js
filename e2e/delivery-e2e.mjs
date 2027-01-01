/**
 * 交付能力端到端验证（自包含）：导出脱敏 + 服务端图纸库/版本/发布 + 凭据隔离 + 带认证 MQTT 联调
 *
 * 自行启动：图纸后端（3110，隔离数据目录）+ 带认证隔离 Broker（1884/9002/9102）
 *           + 静态服务（5192，代理 /api）+ 无头 Chrome（9224）
 * 结果写入 e2e/results/delivery-e2e-report.json 与 delivery-e2e-screenshot.png
 */
import mqtt from 'mqtt';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  HERE,
  REPO_ROOT,
  sleep,
  waitFor,
  launchChrome,
  connectCdp,
  spawnNode,
  writeReport,
  saveScreenshot,
} from './lib/harness.mjs';

const CDP_PORT = 9224;
const API_PORT = 3110;
const STATIC_PORT = 5192;
const BROKER_TCP = 1884;
const BROKER_WS = 9002;
const BROKER_STATUS_PORT = 9102;
const EDITOR_URL = `http://127.0.0.1:${STATIC_PORT}/`;
const API = `http://127.0.0.1:${API_PORT}`;
const BROKER_STATUS = `http://127.0.0.1:${BROKER_STATUS_PORT}/status`;
const AUTH_USER = 'hmi_user';
const AUTH_PASS = 'secret-2027';
// 仅测试用：32 字节（64 位十六进制）凭据静态加密密钥
const CREDENTIAL_KEY = 'a1b2c3d4e5f60718'.repeat(4);
const TMP = path.join(os.tmpdir(), `df-delivery-e2e-${process.pid}`);
const USER_DIR = path.join(TMP, 'chrome');
const DATA_DIR = path.join(TMP, 'data');

const report = { startedAt: new Date().toISOString(), checks: [], errors: [] };
function check(name, ok, detail = '') {
  report.checks.push({ name, ok, detail });
  console.log(`[DELIVERY] ${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' -> ' + detail : ''}`);
  if (!ok) throw new Error('CHECK FAILED: ' + name + ' ' + detail);
}

let broker, backend, staticSrv, chrome;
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
  console.log('[DELIVERY] authenticated broker ready');

  backend = spawnNode(path.join(REPO_ROOT, 'diagram-flow-server/server.mjs'), {
    cwd: path.join(REPO_ROOT, 'diagram-flow-server'),
    env: { PORT: String(API_PORT), DATA_DIR, CREDENTIAL_KEY },
  });
  backend.stderr.on('data', (d) => process.stderr.write('[api] ' + d));

  staticSrv = spawnNode('static-server.mjs', {
    env: { STATIC_PORT: String(STATIC_PORT), API_TARGET: API },
  });
  staticSrv.stderr.on('data', (d) => process.stderr.write('[static] ' + d));
  await waitFor(async () => (await fetch(`${API}/api/health`)).ok, 12000, 'backend ready');
  await waitFor(async () => (await fetch(`${EDITOR_URL}api/health`)).ok, 12000, 'static + api proxy ready');

  chrome = launchChrome({ port: CDP_PORT, userDir: USER_DIR });
  const cdp = await connectCdp(CDP_PORT);
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `
      const origCreate = URL.createObjectURL.bind(URL);
      URL.createObjectURL = function(obj) {
        if (obj instanceof Blob) obj.text().then(t => { window.__lastDownload = t; }).catch(()=>{});
        return origCreate(obj);
      };
    `,
  });
  await cdp.send('Page.navigate', { url: EDITOR_URL });
  await waitFor(() => cdp.eval(`return !!document.querySelector('le5le-meta2d')?.setMode;`), 30000, 'meta2d ready');
  await sleep(600);

  const setInput = (sel, value) => `
    (() => {
      const el = document.querySelector(${JSON.stringify(sel)});
      if (!el) throw new Error('input not found: ' + ${JSON.stringify(sel)});
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, ${JSON.stringify(value)});
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      el.dispatchEvent(new Event('blur', { bubbles: true }));
    })()
  `;
  const clickMenu = async (menu, label) => {
    const opened = await cdp.eval(`return Array.from(document.querySelectorAll('a')).some(e => e.textContent.trim() === ${JSON.stringify(label)});`);
    if (!opened) {
      await cdp.eval(`
        (() => {
          const a = Array.from(document.querySelectorAll('.app-header a')).find(e => e.textContent.trim() === ${JSON.stringify(menu)});
          if (!a) throw new Error('menu not found: ' + ${JSON.stringify(menu)});
          a.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
          a.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
        })()
      `);
      await sleep(350);
    }
    await cdp.eval(`
      (() => {
        const all = Array.from(document.querySelectorAll('a'));
        const a = all.find(e => e.textContent.trim() === ${JSON.stringify(label)});
        if (!a) {
          throw new Error('menu item not found: ' + ${JSON.stringify(label)});
        }
        a.click();
      })()
    `);
  };
  const setLabeledInput = (labelText, value) => `
    (() => {
      const l = Array.from(document.querySelectorAll('.ds-panel label')).find(e => e.textContent.trim() === ${JSON.stringify(labelText)});
      const el = l?.parentElement?.querySelector('input');
      if (!el) throw new Error('labeled input not found: ' + ${JSON.stringify(labelText)});
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, ${JSON.stringify(value)});
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      el.dispatchEvent(new Event('blur', { bubbles: true }));
    })()
  `;

  // 1. 面板配置带认证的数据源
  await cdp.eval(`Array.from(document.querySelectorAll('.t-tabs__nav-item')).find(e => e.textContent.trim() === '数据').click();`);
  await waitFor(() => cdp.eval(`return !!document.querySelector('.ds-panel');`), 5000, 'DatasourcePanel');
  await cdp.eval(`document.querySelector('.ds-panel .t-button').click();`);
  await waitFor(() => cdp.eval(`return document.querySelectorAll('.ds-panel .t-collapse-panel').length >= 1;`), 5000, 'datasource added');
  await cdp.eval(setInput('input[placeholder="wss://host:8084/mqtt"]', `ws://127.0.0.1:${BROKER_WS}/mqtt`));
  await cdp.eval(setInput('input[placeholder="heating/data/station/#"]', 'heating/data/station/#'));
  await cdp.eval(setLabeledInput('clientId', 'meta2d-delivery-e2e'));
  await cdp.eval(setLabeledInput('username', AUTH_USER));
  await cdp.eval(setLabeledInput('password', AUTH_PASS));
  await cdp.eval(`Array.from(document.querySelectorAll('.ds-panel button')).find(b => b.textContent.includes('加点')).click();`);
  await waitFor(() => cdp.eval(`return document.querySelectorAll('.ds-panel .pt-card').length === 1;`), 5000, '1 point');
  await cdp.eval(`
    (() => {
      const el = document.querySelector('.ds-panel .pt-card input');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, 'TE101');
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    })()
  `);
  check('面板配置含凭据的 MQTT 数据源', true, `ws://127.0.0.1:${BROKER_WS}/mqtt`);

  // 写入绑定图元
  await cdp.eval(`
    const m = document.querySelector('le5le-meta2d');
    m.addPens([
      { id: 'T101', type: 0, x: 120, y: 120, width: 140, height: 60,
        text: '---', background: '#E6F1FB', fill: '#E6F1FB', color: '#1F2D3D', fontSize: 16 },
    ]);
    m.setValue([
      { id: 'T101', properties: [{ key: 'text', label: '一次供水温度', type: 'float', bind: { id: 'TE101' } }] },
    ]);
    m.calcBoundDataPoints();
  `);
  await sleep(200);

  // 2. 下载文件脱敏
  await clickMenu('文件', '下载文件');
  const downloaded = await waitFor(() => cdp.eval(`return window.__lastDownload || null;`), 5000, 'downloaded JSON');
  check('导出 JSON 不含明文凭据', !downloaded.includes(AUTH_PASS) && !downloaded.includes(AUTH_USER),
    `size=${downloaded.length}, url保留=${downloaded.includes(`${BROKER_WS}/mqtt`)}`);

  // 3. 保存到服务端
  await clickMenu('文件', '保存到服务端');
  await waitFor(() => cdp.eval(`return location.search.includes('drawingId=');`), 8000, 'drawingId in URL');
  const drawingId = await cdp.eval(`return new URLSearchParams(location.search).get('drawingId');`);
  const saved = await (await fetch(`${API}/api/drawings/${drawingId}`)).json();
  check('服务端图纸不含明文凭据', !JSON.stringify(saved.data).includes(AUTH_PASS), `id=${drawingId}, v${saved.version}`);
  const cred = await (await fetch(`${API}/api/credentials/${drawingId}/plc`)).json();
  check('凭据独立存储可查', cred.credentials?.password === AUTH_PASS, `keys=${Object.keys(cred.credentials || {}).join(',')}`);
  const health = await (await fetch(`${API}/api/health`)).json();
  check('后端凭据静态加密已启用', health.credentials === 'encrypted', `credentials=${health.credentials}`);
  const credFile = path.join(DATA_DIR, 'credentials', `${drawingId}__plc.json`);
  const rawCred = fs.readFileSync(credFile, 'utf8').trim();
  check('凭据密文落盘（文件不含明文）',
    rawCred.startsWith('enc:v1:') && !rawCred.includes(AUTH_PASS) && !rawCred.includes(AUTH_USER),
    `file=${path.basename(credFile)}, bytes=${rawCred.length}`);

  // 4. 发布当前版本
  await clickMenu('文件', '发布当前版本');
  await waitFor(async () => (await (await fetch(`${API}/api/drawings/${drawingId}`)).json()).releaseVersion === saved.version, 6000, 'releaseVersion');

  // 5. 运行页加载发布版并注入凭据，连接带认证 Broker
  await cdp.send('Page.navigate', { url: `${EDITOR_URL}view?drawingId=${drawingId}&release=1` });
  await waitFor(() => cdp.eval(`return !!document.querySelector('le5le-meta2d')?.penMap?.get('T101');`), 20000, 'view loaded');
  await sleep(500);
  const injected = await cdp.eval(`
    const m = document.querySelector('le5le-meta2d');
    return { pass: m.data?.datasources?.[0]?.connectConfig?.options?.password, mode: m.mode };
  `);
  check('运行页内存注入凭据', injected.pass === AUTH_PASS, `mode=${injected.mode}`);
  const st = await waitFor(async () => {
    const s = await (await fetch(BROKER_STATUS)).json();
    return s.clients.some(([id]) => id === 'meta2d-delivery-e2e') ? s : null;
  }, 10000, 'authenticated MQTT client');
  check('带认证 MQTT 连接成功', true, `clients=${st.clients.map((c) => c[0]).join(',')}`);

  // 6. 真实推数验证绑定
  const pub = await mqtt.connect(`mqtt://127.0.0.1:${BROKER_TCP}`, {
    username: AUTH_USER, password: AUTH_PASS, clientId: 'delivery-publisher', reconnectPeriod: 0,
  });
  await new Promise((r, j) => { pub.once('connect', r); pub.once('error', j); });
  await new Promise((r) => pub.publish('heating/data/station/telemetry', JSON.stringify({ TE101: 96.4 }), r));
  await waitFor(() => cdp.eval(`return document.querySelector('le5le-meta2d').penMap.get('T101').text == '96.4';`), 8000, 'binding value');
  check('凭据隔离后真实 MQTT 推数生效', true, 'T101.text=96.4');
  pub.end();

  await saveScreenshot(cdp, 'delivery-e2e-screenshot.png');
  report.errors = cdp.errors;
  writeReport('delivery-e2e-report.json', report);
  console.log('[DELIVERY] ALL PASS', report.checks.length, 'checks');
} catch (err) {
  report.errors.push(String(err?.stack || err));
  writeReport('delivery-e2e-report.json', report);
  console.error('[DELIVERY] FAILED:', err);
  process.exitCode = 1;
} finally {
  try { chrome?.kill('SIGKILL'); } catch {}
  try { broker?.kill('SIGKILL'); } catch {}
  try { backend?.kill('SIGKILL'); } catch {}
  try { staticSrv?.kill('SIGKILL'); } catch {}
  await sleep(300);
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
}
