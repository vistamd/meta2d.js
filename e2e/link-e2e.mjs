/**
 * 链路韧性端到端验证（自包含）：
 * 在线 → 停 Broker → 超时判定离线 + 绑定图元置灰 → 重启 Broker → 自动重连恢复 + 置灰消失 + 数据继续更新
 * 同时验证编辑器「数据源待生效」提示与重新打开后清除。
 *
 * 自行启动：隔离 Broker（1885/9003/9103，带认证）/ 图纸后端（3110，隔离数据目录）
 *           / 静态服务（5191）/ 无头 Chrome（9225）
 * 结果写入 e2e/results/link-e2e-report.json 及 offline/recovered 截图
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

const CDP_PORT = 9225;
const STATIC_PORT = 5191;
const API_PORT = 3110;
const BROKER_TCP = 1885;
const BROKER_WS = 9003;
const BROKER_STATUS = 9103;
const EDITOR_URL = `http://127.0.0.1:${STATIC_PORT}/`;
const API = `http://127.0.0.1:${API_PORT}`;
const BROKER_STATUS_URL = `http://127.0.0.1:${BROKER_STATUS}/status`;
const AUTH_USER = 'hmi_user';
const AUTH_PASS = 'secret-link-2027';
const TMP = path.join(os.tmpdir(), `df-link-e2e-${process.pid}`);
const USER_DIR = path.join(TMP, 'chrome');
const DATA_DIR = path.join(TMP, 'data');

const report = { startedAt: new Date().toISOString(), checks: [], errors: [] };
function check(name, ok, detail = '') {
  report.checks.push({ name, ok, detail, at: new Date().toISOString() });
  console.log(`[LINK] ${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' -> ' + detail : ''}`);
  if (!ok) throw new Error('CHECK FAILED: ' + name + ' ' + detail);
}

/** 启动带认证 Broker，返回子进程 */
function startBroker() {
  const b = spawnNode('broker.mjs', {
    env: {
      AUTH_USER,
      AUTH_PASS,
      MQTT_TCP_PORT: String(BROKER_TCP),
      MQTT_WS_PORT: String(BROKER_WS),
      MQTT_STATUS_PORT: String(BROKER_STATUS),
    },
  });
  b.stdout.on('data', () => { /* 保留管道避免阻塞，日志按需调试 */ });
  b.stderr.on('data', (d) => process.stderr.write('[broker-err] ' + d));
  return b;
}

let broker, backend, staticSrv, chrome, publisher, pubTimer;
try {
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.mkdirSync(USER_DIR, { recursive: true });
  fs.mkdirSync(DATA_DIR, { recursive: true });

  broker = startBroker();
  await waitFor(async () => (await fetch(BROKER_STATUS_URL)).ok, 12000, 'broker ready');
  console.log('[LINK] broker ready (auth)');

  backend = spawnNode(path.join(REPO_ROOT, 'diagram-flow-server/server.mjs'), {
    cwd: path.join(REPO_ROOT, 'diagram-flow-server'),
    env: { PORT: String(API_PORT), DATA_DIR },
  });
  backend.stderr.on('data', (d) => process.stderr.write('[api-err] ' + d));

  staticSrv = spawnNode('static-server.mjs', {
    env: { STATIC_PORT: String(STATIC_PORT), API_TARGET: API },
  });
  staticSrv.stderr.on('data', (d) => process.stderr.write('[static-err] ' + d));

  await waitFor(async () => {
    const r = await fetch(`${EDITOR_URL}api/health`);
    return r.ok;
  }, 15000, 'backend + static ready');
  console.log('[LINK] backend/static ready');

  chrome = launchChrome({ port: CDP_PORT, userDir: USER_DIR });
  const cdp = await connectCdp(CDP_PORT);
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
        const a = Array.from(document.querySelectorAll('a')).find(e => e.textContent.trim() === ${JSON.stringify(label)});
        if (!a) throw new Error('menu item not found: ' + ${JSON.stringify(label)});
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
      el.focus();
      el.blur();
    })()
  `;

  // 1. 面板配置数据源（含超时阈值）
  await cdp.eval(`Array.from(document.querySelectorAll('.t-tabs__nav-item')).find(e => e.textContent.trim() === '数据').click();`);
  await waitFor(() => cdp.eval(`return !!document.querySelector('.ds-panel');`), 5000, 'DatasourcePanel');
  await cdp.eval(`document.querySelector('.ds-panel .t-button').click();`);
  await waitFor(() => cdp.eval(`return document.querySelectorAll('.ds-panel .t-collapse-panel').length >= 1;`), 5000, 'datasource added');
  await cdp.eval(setInput('input[placeholder="wss://host:8084/mqtt"]', `ws://127.0.0.1:${BROKER_WS}/mqtt`));
  await cdp.eval(setInput('input[placeholder="heating/data/station/#"]', 'heating/data/station/#'));
  await cdp.eval(setLabeledInput('clientId', 'meta2d-link-e2e'));
  await cdp.eval(setLabeledInput('username', AUTH_USER));
  await cdp.eval(setLabeledInput('password', AUTH_PASS));
  await cdp.eval(setLabeledInput('数据超时 (ms)', '3000'));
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
  await sleep(300);
  const dsCfg = await cdp.eval(`
    const d = document.querySelector('le5le-meta2d').data.datasources?.[0];
    return d ? { timeout: d.watchdog?.timeoutMs, url: d.connectConfig?.url, clientId: d.connectConfig?.options?.clientId } : null;
  `);
  check('面板写入数据源超时阈值配置', dsCfg?.timeout === 3000 && dsCfg?.clientId === 'meta2d-link-e2e', JSON.stringify(dsCfg));

  // 2. 配置生效提示
  const hintText = await cdp.eval(`return document.querySelector('.ds-panel').innerText;`);
  check('编辑器显示数据源待生效提示', hintText.includes('待生效') && hintText.includes('重新打开图纸后生效'));

  // 3. 写入绑定图元
  await cdp.eval(`
    const m = document.querySelector('le5le-meta2d');
    m.addPens([
      { id: 'T101', type: 0, x: 120, y: 120, width: 160, height: 64,
        text: '---', background: '#E6F1FB', fill: '#E6F1FB', color: '#1F2D3D', fontSize: 16 },
    ]);
    m.setValue([
      { id: 'T101', properties: [{ key: 'text', label: '一次供水温度', type: 'float', bind: { id: 'TE101' } }] },
    ]);
    m.calcBoundDataPoints();
  `);
  await sleep(200);

  // 4. 保存到服务端并发布
  await clickMenu('文件', '保存到服务端');
  await waitFor(() => cdp.eval(`return location.search.includes('drawingId=');`), 8000, 'drawingId in URL');
  const drawingId = await cdp.eval(`return new URLSearchParams(location.search).get('drawingId');`);
  const saved = await (await fetch(`${API}/api/drawings/${drawingId}`)).json();
  check('服务端图纸包含超时配置且无明文凭据',
    saved.data?.datasources?.[0]?.watchdog?.timeoutMs === 3000 && !JSON.stringify(saved.data).includes(AUTH_PASS),
    `id=${drawingId}, v${saved.version}`);

  await clickMenu('文件', '发布当前版本');
  await waitFor(async () => (await (await fetch(`${API}/api/drawings/${drawingId}`)).json()).releaseVersion === saved.version, 6000, 'releaseVersion');
  console.log('[LINK] published v' + saved.version);

  // 5. 重新打开图纸：待生效标记应清除
  await cdp.send('Page.navigate', { url: `${EDITOR_URL}?drawingId=${drawingId}` });
  await waitFor(() => cdp.eval(`return !!document.querySelector('le5le-meta2d')?.penMap?.get('T101');`), 20000, 'editor reopen T101');
  await sleep(600);
  await cdp.eval(`Array.from(document.querySelectorAll('.t-tabs__nav-item')).find(e => e.textContent.trim() === '数据').click();`);
  await waitFor(() => cdp.eval(`return !!document.querySelector('.ds-panel');`), 5000, 'DatasourcePanel after reopen');
  await sleep(300);
  const reopened = await cdp.eval(`
    const text = document.querySelector('.ds-panel').innerText;
    const ds = document.querySelector('le5le-meta2d').data.datasources?.[0];
    return { pending: text.includes('待生效') || text.includes('重新打开图纸后生效'), dsCount: document.querySelectorAll('.ds-panel .t-collapse-panel').length, points: ds?.dataPoints?.length, url: ds?.connectConfig?.url };
  `);
  check('重新打开图纸后配置生效提示清除且不丢配置',
    reopened.pending === false && reopened.dsCount === 1 && reopened.points === 1 && reopened.url?.includes(String(BROKER_WS)),
    JSON.stringify(reopened));

  // 6. 运行页：初始状态
  await cdp.send('Page.navigate', { url: `${EDITOR_URL}view?drawingId=${drawingId}&release=1` });
  await waitFor(() => cdp.eval(`return !!document.querySelector('le5le-meta2d')?.penMap?.get('T101') && !!document.querySelector('.df-link-bar');`), 20000, 'view + link bar');
  const initialBar = await cdp.eval(`return document.querySelector('.df-link-bar').innerText;`);
  check('运行页显示链路状态条', initialBar.includes('等待数据') || initialBar.includes('在线'), JSON.stringify(initialBar));

  // 7. 遥测发布端（带认证，断线自动重连）
  let counter = 60;
  let publishedSinceReconnect = 0;
  let linkDown = false;
  publisher = mqtt.connect(`mqtt://127.0.0.1:${BROKER_TCP}`, {
    username: AUTH_USER, password: AUTH_PASS, clientId: 'link-telemetry',
    reconnectPeriod: 500, connectTimeout: 3000,
  });
  publisher.on('connect', () => { publishedSinceReconnect = 0; });
  publisher.on('error', () => {});
  await new Promise((resolve, reject) => { publisher.once('connect', resolve); publisher.once('error', reject); });
  pubTimer = setInterval(() => {
    if (linkDown) return;
    counter = Math.round((counter + 0.1) * 10) / 10;
    publishedSinceReconnect++;
    publisher.publish('heating/data/station/telemetry', JSON.stringify({ TE101: counter }));
  }, 300);

  const readHud = () => cdp.eval(`
    const m = document.querySelector('le5le-meta2d');
    const bar = document.querySelector('.df-link-bar');
    const layer = m?.shadowRoot?.querySelector('.df-stale-layer');
    const boxes = layer ? Array.from(layer.querySelectorAll('.df-stale-box')).map(b => b.dataset.penId) : [];
    const pen = m?.penMap?.get('T101');
    return {
      bar: bar?.innerText || null,
      barClass: bar?.className || '',
      boxes,
      layer: !!layer,
      text: pen?.text,
      value: pen?.text != null && pen.text !== '---' ? Number(pen.text) : null,
      mode: m?.options?.mode,
    };
  `);

  await waitFor(async () => {
    const h = await readHud();
    return h.bar?.includes('在线') && Number.isFinite(h.value) && h.value > 60;
  }, 12000, 'online + first data');
  const onlineHud = await readHud();
  check('运行态在线且绑定值更新', onlineHud.bar.includes('在线') && onlineHud.boxes.length === 0, JSON.stringify({ bar: onlineHud.bar, text: onlineHud.text }));
  const beforeKillValue = onlineHud.value;

  // 8. 停掉 Broker → 超时判定离线 + 置灰
  linkDown = true;
  const killAt = Date.now();
  broker.kill('SIGKILL');
  await new Promise((r) => broker.once('exit', r));

  await waitFor(async () => {
    const h = await readHud();
    return h.bar?.includes('离线') && h.boxes.includes('T101');
  }, 10000, 'offline + stale overlay');
  const offlineHud = await readHud();
  const offlineLatency = Date.now() - killAt;
  check('停 Broker 后判定离线并置灰绑定图元',
    offlineHud.bar.includes('离线') && offlineHud.bar.includes('链路异常') && offlineHud.boxes.includes('T101'),
    `latency=${offlineLatency}ms bar=${JSON.stringify(offlineHud.bar)} boxes=${JSON.stringify(offlineHud.boxes)}`);

  await saveScreenshot(cdp, 'link-e2e-offline.png');

  // 9. 重启 Broker → 自动重连恢复
  broker = startBroker();
  await waitFor(async () => (await fetch(BROKER_STATUS_URL)).ok, 12000, 'broker restarted');
  linkDown = false;
  const restartAt = Date.now();
  await waitFor(async () => {
    const h = await readHud();
    return h.bar?.includes('在线') && h.boxes.length === 0 && h.value != null && h.value > beforeKillValue + 1;
  }, 25000, 'reconnect + recovery');
  const recoveredHud = await readHud();
  const recoverLatency = Date.now() - restartAt;
  const st = await (await fetch(BROKER_STATUS_URL)).json();
  check('重启 Broker 后自动重连、置灰恢复、数据继续更新',
    recoveredHud.bar.includes('在线') && recoveredHud.boxes.length === 0 && recoveredHud.value > beforeKillValue + 1 &&
      st.clients.some(([id]) => id === 'meta2d-link-e2e'),
    `latency=${recoverLatency}ms before=${beforeKillValue} after=${recoveredHud.value} clients=${st.clients.map((c) => c[0]).join(',')}`);

  await saveScreenshot(cdp, 'link-e2e-recovered.png');

  clearInterval(pubTimer);
  publisher.end(true);
  report.errors = cdp.errors;
  writeReport('link-e2e-report.json', report);
  console.log('[LINK] ALL PASS', report.checks.length, 'checks');
} catch (err) {
  report.errors.push(String(err?.stack || err));
  writeReport('link-e2e-report.json', report);
  console.error('[LINK] FAILED:', err);
  process.exitCode = 1;
} finally {
  try { clearInterval(pubTimer); } catch {}
  try { publisher?.end(true); } catch {}
  try { chrome?.kill('SIGKILL'); } catch {}
  try { broker?.kill('SIGKILL'); } catch {}
  try { backend?.kill('SIGKILL'); } catch {}
  try { staticSrv?.kill('SIGKILL'); } catch {}
  await sleep(400);
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
}
