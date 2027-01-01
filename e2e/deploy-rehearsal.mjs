/**
 * P0-1 部署演练：本地自签证书 + Nginx 容器 + 子路径 /hmi/ + HTTPS/WSS 端到端验证。
 *
 * 前置：先以 VITE_BASE_PATH=/hmi/ 构建 diagram-flow/dist（npm --prefix ../diagram-flow run build）。
 * 本脚本自行启动：隔离 Aedes Broker、图纸后端（凭据加密）、nginx:1.27-alpine 与无头 Chrome。
 * 结果写入 outputs/deploy-rehearsal-report.json 与 outputs/deploy-rehearsal-screenshot.png。
 */
import mqtt from 'mqtt';
import fs from 'fs';
import os from 'os';
import path from 'path';
import https from 'https';
import { spawn, spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import {
  HERE,
  REPO_ROOT,
  sleep,
  waitFor,
  launchChrome,
  connectCdp,
  spawnNode,
} from './lib/harness.mjs';

const HTTPS_PORT = Number(process.env.REHEARSAL_HTTPS_PORT || 8443);
const API_PORT = Number(process.env.REHEARSAL_API_PORT || 3115);
const BROKER_TCP = Number(process.env.REHEARSAL_MQTT_TCP || 18835);
const BROKER_WS = Number(process.env.REHEARSAL_MQTT_WS || 19005);
const BROKER_STATUS = Number(process.env.REHEARSAL_MQTT_STATUS || 19105);
const CDP_PORT = Number(process.env.REHEARSAL_CDP_PORT || 9229);
const BASE = '/hmi/';
const PUBLIC_URL = `https://127.0.0.1:${HTTPS_PORT}`;
const WSS_URL = `wss://127.0.0.1:${HTTPS_PORT}/hmi/mqtt`;
const AUTH_USER = 'hmi_user';
const AUTH_PASS = 'secret-2027';
const CREDENTIAL_KEY = 'a1b2c3d4e5f60718'.repeat(4); // 演练用测试密钥
const CONTAINER = 'ywcs-nginx-rehearsal';
const DIST_DIR = path.join(REPO_ROOT, 'diagram-flow', 'dist');
const OUTPUTS = path.resolve(REPO_ROOT, '..', 'outputs');
const TMP = path.join(os.tmpdir(), `ywcs-deploy-rehearsal-${process.pid}`);
const CERTS_DIR = path.join(TMP, 'certs');
const CONF_FILE = path.join(TMP, 'default.conf');
const USER_DIR = path.join(TMP, 'chrome');
const DATA_DIR = path.join(TMP, 'data');

const report = {
  startedAt: new Date().toISOString(),
  topology: { httpsPort: HTTPS_PORT, base: BASE, apiPort: API_PORT, mqttTcp: BROKER_TCP, mqttWs: BROKER_WS },
  checks: [],
  network: { requests: [], failures: [], badStatus: [] },
  errors: [],
};

function check(name, ok, detail = '') {
  report.checks.push({ name, ok, detail });
  console.log(`[DEPLOY] ${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' -> ' + detail : ''}`);
  if (!ok) throw new Error('CHECK FAILED: ' + name + ' ' + detail);
}

function openssl(args) {
  const bin = process.env.OPENSSL_BIN || 'openssl';
  const r = spawnSync(bin, args, { cwd: CERTS_DIR, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`openssl ${args[0]} failed: ${r.stderr || r.error?.message}`);
}

function generateCerts() {
  fs.mkdirSync(CERTS_DIR, { recursive: true });
  openssl(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.crt',
    '-days', '365', '-subj', '/CN=YWCS Rehearsal CA']);
  openssl(['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'server.key', '-out', 'server.csr',
    '-subj', '/CN=localhost']);
  fs.writeFileSync(path.join(CERTS_DIR, 'san.ext'),
    'subjectAltName=DNS:localhost,IP:127.0.0.1\nbasicConstraints=CA:FALSE\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n');
  openssl(['x509', '-req', '-in', 'server.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial',
    '-out', 'server.crt', '-days', '365', '-extfile', 'san.ext']);
  return fs.readFileSync(path.join(CERTS_DIR, 'ca.crt'));
}

/** 以自签 CA 信任链校验 HTTPS 请求（不用 insecure 跳过） */
function httpsGet(urlPath) {
  const ca = fs.readFileSync(path.join(CERTS_DIR, 'ca.crt'));
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: '127.0.0.1', port: HTTPS_PORT, path: urlPath, method: 'GET', ca,
    }, (res) => {
      let body = '';
      res.on('data', (d) => (body += d));
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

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

async function clickMenu(cdp, menu, label) {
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
}

let broker, backend, nginx, chrome;
try {
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.mkdirSync(USER_DIR, { recursive: true });
  fs.mkdirSync(DATA_DIR, { recursive: true });

  // 0. 前置：dist 必须以 /hmi/ 构建
  const indexHtml = fs.readFileSync(path.join(DIST_DIR, 'index.html'), 'utf8');
  check('dist 以 /hmi/ 子路径构建', indexHtml.includes('href="/hmi/') && indexHtml.includes('src="/hmi/'),
    'index.html 静态资源均带 /hmi/ 前缀');

  generateCerts();
  check('自签 CA + 服务器证书生成（含 localhost/127.0.0.1 SAN）',
    fs.existsSync(path.join(CERTS_DIR, 'server.crt')) && fs.existsSync(path.join(CERTS_DIR, 'ca.crt')),
    'SAN=DNS:localhost,IP:127.0.0.1');

  const confTemplate = fs.readFileSync(path.join(HERE, 'deploy-rehearsal.conf'), 'utf8');
  const conf = confTemplate
    .replace('host.docker.internal:3100', `host.docker.internal:${API_PORT}`)
    .replace('host.docker.internal:19001', `host.docker.internal:${BROKER_WS}`);
  fs.writeFileSync(CONF_FILE, conf);

  // 1. 隔离 Broker（带认证）
  broker = spawnNode('broker.mjs', {
    env: {
      AUTH_USER, AUTH_PASS,
      MQTT_TCP_PORT: String(BROKER_TCP), MQTT_WS_PORT: String(BROKER_WS),
      MQTT_STATUS_PORT: String(BROKER_STATUS),
    },
  });
  broker.stderr.on('data', (d) => process.stderr.write('[broker] ' + d));
  await waitFor(async () => (await fetch(`http://127.0.0.1:${BROKER_STATUS}/status`)).ok, 12000, 'broker status');

  // 2. 后端图纸库（凭据静态加密）
  backend = spawnNode(path.join(REPO_ROOT, 'diagram-flow-server/server.mjs'), {
    cwd: path.join(REPO_ROOT, 'diagram-flow-server'),
    env: { PORT: String(API_PORT), DATA_DIR, CREDENTIAL_KEY },
  });
  backend.stderr.on('data', (d) => process.stderr.write('[api] ' + d));
  await waitFor(async () => (await fetch(`http://127.0.0.1:${API_PORT}/api/health`)).ok, 12000, 'backend health');

  // 3. Nginx 容器（TLS + 子路径 + API/WSS 反代）
  // 探测 host.docker.internal 的 IPv4：Windows Docker Desktop 下 host-gateway 的 getent hosts 优先返回 IPv6
  let hostGw = process.env.REHEARSAL_HOST_GW;
  if (!hostGw) {
    const probe = spawnSync('docker', [
      'run', '--rm', '--add-host=host.docker.internal:host-gateway', 'nginx:1.27-alpine',
      'sh', '-c', 'getent ahostsv4 host.docker.internal | head -n 1',
    ], { encoding: 'utf8' });
    hostGw = String(probe.stdout || '').trim().split(/\s+/)[0];
  }
  if (!hostGw) throw new Error('无法解析 host.docker.internal 的 IPv4 地址，请设置 REHEARSAL_HOST_GW');
  const dockerArgs = [
    'run', '--rm', '--name', CONTAINER,
    '-p', `127.0.0.1:${HTTPS_PORT}:443`,
    '-v', `${DIST_DIR.replace(/\\/g, '/')}:/usr/share/nginx/html/hmi:ro`,
    '-v', `${CONF_FILE.replace(/\\/g, '/')}:/etc/nginx/conf.d/default.conf:ro`,
    '-v', `${CERTS_DIR.replace(/\\/g, '/')}:/etc/nginx/certs:ro`,
    // 显式绑定探测到的 IPv4 网关，避免后端仅监听 127.0.0.1 时 IPv6 优先解析失败
    `--add-host=host.docker.internal:${hostGw}`,
    'nginx:1.27-alpine',
  ];
  nginx = spawn('docker', dockerArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
  nginx.stderr.on('data', (d) => process.stderr.write('[nginx] ' + d));
  await waitFor(async () => {
    try { return (await httpsGet('/hmi/api/health')).status === 200; } catch { return false; }
  }, 20000, 'nginx HTTPS + API proxy');
  check('Nginx HTTPS 监听与 CA 证书链校验通过', true, `${PUBLIC_URL}/hmi/`);

  const healthRes = await httpsGet('/hmi/api/health');
  const health = JSON.parse(healthRes.body);
  check('C4: /hmi/api 反代后端正常', health.driver && health.credentials === 'encrypted',
    `driver=${health.driver}, credentials=${health.credentials}`);
  const rootRes = await httpsGet('/');
  check('C4: 根路径隔离返回 404', rootRes.status === 404, `status=${rootRes.status}`);
  const spaRes = await httpsGet('/hmi/view');
  check('C4: /hmi/view 直接访问与刷新回退 index.html', spaRes.status === 200 && spaRes.body.includes('YWCS'),
    `status=${spaRes.status}`);

  // 4. Chrome（演练用自签证书，故忽略证书错误；生产应使用受信任 CA）
  chrome = launchChrome({ port: CDP_PORT, userDir: USER_DIR, extraArgs: ['--ignore-certificate-errors'] });
  const cdp = await connectCdp(CDP_PORT);
  await cdp.send('Network.enable');
  cdp.ws.on('message', (raw) => {
    const msg = JSON.parse(raw.toString());
    if (msg.method === 'Network.requestWillBeSent') {
      report.network.requests.push(msg.params.request.url);
    } else if (msg.method === 'Network.loadingFailed') {
      report.network.failures.push(msg.params.errorText || 'loadingFailed');
    } else if (msg.method === 'Network.responseReceived' && msg.params.response.status >= 400) {
      report.network.badStatus.push(`${msg.params.response.status} ${msg.params.response.url}`);
    }
  });

  await cdp.send('Page.navigate', { url: `${PUBLIC_URL}/hmi/` });
  await waitFor(() => cdp.eval(`return !!document.querySelector('le5le-meta2d')?.setMode;`), 30000, 'editor under /hmi/');
  await sleep(700);
  const editorInfo = await cdp.eval(`
    return { title: document.title, href: location.href,
      icon: document.querySelector('link[rel=icon]')?.href,
      brand: document.querySelector('.app-header')?.textContent?.slice(0, 60) };
  `);
  check('C4: 编辑器在 /hmi/ 下加载并渲染品牌',
    editorInfo.href.startsWith(`${PUBLIC_URL}/hmi/`) && editorInfo.title.includes('YWCS') && editorInfo.icon?.includes('/hmi/'),
    `title=${editorInfo.title}, icon=${editorInfo.icon}`);

  // 5. 配置 WSS 数据源 + 绑定图元 + 保存服务端 + 发布
  await cdp.eval(`Array.from(document.querySelectorAll('.t-tabs__nav-item')).find(e => e.textContent.trim() === '数据').click();`);
  await waitFor(() => cdp.eval(`return !!document.querySelector('.ds-panel');`), 5000, 'DatasourcePanel');
  await cdp.eval(`document.querySelector('.ds-panel .t-button').click();`);
  await waitFor(() => cdp.eval(`return document.querySelectorAll('.ds-panel .t-collapse-panel').length >= 1;`), 5000, 'datasource added');
  await cdp.eval(setInput('input[placeholder="wss://host:8084/mqtt"]', WSS_URL));
  await cdp.eval(setInput('input[placeholder="heating/data/station/#"]', 'heating/data/station/#'));
  await cdp.eval(setLabeledInput('clientId', 'ywcs-deploy-wss'));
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
  await clickMenu(cdp, '文件', '保存到服务端');
  await waitFor(() => cdp.eval(`return location.search.includes('drawingId=');`), 8000, 'drawingId');
  const drawingId = await cdp.eval(`return new URLSearchParams(location.search).get('drawingId');`);
  await clickMenu(cdp, '文件', '发布当前版本');
  await waitFor(async () => {
    const r = await httpsGet(`/hmi/api/drawings/${drawingId}`);
    return JSON.parse(r.body).releaseVersion !== null;
  }, 8000, 'releaseVersion');
  check('C4: 子路径下保存/发布图纸经 HTTPS API 成功', true, `drawingId=${drawingId}`);

  // 6. 运行页：WSS 穿透 Nginx 到 Broker，真实推数联动
  await cdp.send('Page.navigate', { url: `${PUBLIC_URL}/hmi/view?drawingId=${drawingId}&release=1` });
  await waitFor(() => cdp.eval(`return !!document.querySelector('le5le-meta2d')?.penMap?.get('T101');`), 20000, 'view loaded');
  const st = await waitFor(async () => {
    const s = await (await fetch(`http://127.0.0.1:${BROKER_STATUS}/status`)).json();
    return s.clients.some(([id]) => id === 'ywcs-deploy-wss') ? s : null;
  }, 12000, 'WSS MQTT client through Nginx');
  check('D3: 浏览器经 Nginx WSS 连接带认证 MQTT Broker', true,
    `clients=${st.clients.map((c) => c[0]).join(',')}`);

  const pub = await mqtt.connect(`mqtt://127.0.0.1:${BROKER_TCP}`, {
    username: AUTH_USER, password: AUTH_PASS, clientId: 'deploy-publisher', reconnectPeriod: 0,
  });
  await new Promise((r, j) => { pub.once('connect', r); pub.once('error', j); });
  await new Promise((r) => pub.publish('heating/data/station/telemetry', JSON.stringify({ TE101: 96.4 }), r));
  await waitFor(() => cdp.eval(`return document.querySelector('le5le-meta2d').penMap.get('T101').text == '96.4';`), 8000, 'WSS value binding');
  check('D3: WSS 真实推数触发画面数值绑定', true, 'T101.text=96.4');
  pub.end();
  await sleep(700); // 等待 linkMonitor 刷新链路 HUD 后再截图

  // 7. 混合内容与网络错误核验
  const badScheme = report.network.requests.filter((u) => /^https?:\/\//.test(u) && !u.startsWith('https://'));
  const mixedConsole = cdp.errors.filter((e) => /mixed content|insecure|only secure/i.test(e));
  check('D3: 无 http/ws 混合内容请求', badScheme.length === 0 && mixedConsole.length === 0,
    `requests=${report.network.requests.length}, badScheme=${badScheme.length}, mixedConsole=${mixedConsole.length}`);
  check('C4: 无非预期 4xx/5xx 与资源加载失败',
    report.network.badStatus.length === 0 && report.network.failures.length === 0,
    `badStatus=${report.network.badStatus.length}, failures=${report.network.failures.length}`);

  const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(OUTPUTS, 'deploy-rehearsal-screenshot.png'), Buffer.from(shot.data, 'base64'));
  report.errors = cdp.errors;
  report.finishedAt = new Date().toISOString();
  fs.writeFileSync(path.join(OUTPUTS, 'deploy-rehearsal-report.json'), JSON.stringify(report, null, 2));
  console.log('[DEPLOY] ALL PASS', report.checks.length, 'checks');
} catch (err) {
  report.errors.push(String(err?.stack || err));
  report.finishedAt = new Date().toISOString();
  fs.mkdirSync(OUTPUTS, { recursive: true });
  fs.writeFileSync(path.join(OUTPUTS, 'deploy-rehearsal-report.json'), JSON.stringify(report, null, 2));
  console.error('[DEPLOY] FAILED:', err);
  process.exitCode = 1;
} finally {
  try { spawnSync('docker', ['rm', '-f', CONTAINER], { stdio: 'ignore' }); } catch {}
  try { chrome?.kill('SIGKILL'); } catch {}
  try { broker?.kill('SIGKILL'); } catch {}
  try { backend?.kill('SIGKILL'); } catch {}
  await sleep(300);
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
}
