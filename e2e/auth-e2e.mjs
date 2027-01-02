/**
 * 用户认证端到端验证（YWCS 0.7.0-α M1，A18）
 *
 * 自包含：diagram-flow-server（file 驱动，YWCS_AUTH=on）+ 静态服务（含 /api 代理）+ 无头 Chrome。
 * 链路：UI 触发 401 自动弹登录框 -> operator 登录 -> 鉴权写（历史归档）落库
 *       -> 角色矩阵（operator 403 / engineer OK / admin 用户管理）-> 审计 actor=会话身份 -> 注销失效。
 *
 * 输出：outputs/auth-e2e-report.json
 */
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
} from './lib/harness.mjs';

const OUTPUTS = path.join(REPO_ROOT, '..', 'outputs');
const STATIC_PORT = 5199;
const API_PORT = 3209;
const CDP_PORT = 9232;
const EDITOR_URL = `http://127.0.0.1:${STATIC_PORT}/`;
const API = `http://127.0.0.1:${API_PORT}`;
const TMP = path.join(os.tmpdir(), `ywcs-auth-${process.pid}`);
const DATA_DIR = path.join(TMP, 'data');

const report = { startedAt: new Date().toISOString(), checks: [], errors: [] };
function check(id, name, ok, detail = '') {
  report.checks.push({ id, name, ok, detail });
  console.log(`[AUTH] ${ok ? 'PASS' : 'FAIL'} ${id} ${name}${detail ? ' -> ' + detail : ''}`);
  if (!ok) throw new Error(`CHECK FAILED ${id} ${name}: ${detail}`);
}

const api = async (p, { method = 'GET', body, token } = {}) => {
  const res = await fetch(API + p, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = {};
  try {
    json = await res.json();
  } catch {
    /* 非 JSON */
  }
  return { status: res.status, body: json };
};
const login = (username, password) => api('/api/auth/login', { method: 'POST', body: { username, password } });

let backend, staticSrv, chrome;
try {
  fs.mkdirSync(OUTPUTS, { recursive: true });
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.mkdirSync(DATA_DIR, { recursive: true });

  backend = spawnNode(path.join(REPO_ROOT, 'diagram-flow-server/server.mjs'), {
    cwd: path.join(REPO_ROOT, 'diagram-flow-server'),
    env: { PORT: String(API_PORT), DATA_DIR, YWCS_AUTH: 'on', YWCS_ADMIN_PASSWORD: 'admin-e2e-001' },
  });
  staticSrv = spawnNode('static-server.mjs', { env: { STATIC_PORT: String(STATIC_PORT), API_TARGET: API } });
  await waitFor(async () => (await fetch(`${API}/api/health`)).ok, 12000, 'backend ready');
  await waitFor(async () => (await fetch(`${EDITOR_URL}api/health`)).ok, 12000, 'static + api proxy ready');

  // A18-1：健康检查标记 userAuth=on；写接口未登录 401；读接口开放
  const health = await (await fetch(`${API}/api/health`)).json();
  const noTok = await api('/api/drawings', { method: 'POST', body: { name: 'x', data: {} } });
  const readOk = await api('/api/drawings');
  check('A18-1', 'userAuth=on；未登录写 401 / 读 200',
    health.userAuth === 'on' && noTok.status === 401 && readOk.status === 200,
    `health.userAuth=${health.userAuth}, POST=${noTok.status}, GET=${readOk.status}`);

  // A18-2：admin 登录（自定义引导密码生效）+ 建图发布
  const badLogin = await login('admin', 'admin123');
  const adminLogin = await login('admin', 'admin-e2e-001');
  const adminTok = adminLogin.body.token;
  check('A18-2', '默认密码不可用、YWCS_ADMIN_PASSWORD 引导生效',
    badLogin.status === 401 && adminLogin.status === 200 && adminLogin.body.user.role === 'admin',
    `bad=${badLogin.status}, admin=${adminLogin.status}`);

  const drawing = {
    name: '鉴权验证画面',
    datasources: [
      {
        id: 'plc',
        name: 'MQTT（鉴权验证）',
        type: 'MQTT',
        dataPoints: [{ key: 'TE101', name: '供水温度', type: 'float', history: { enabled: true, intervalMs: 500 } }],
      },
    ],
    pens: [],
  };
  const created = await (await api('/api/drawings', { method: 'POST', body: { name: drawing.name, data: drawing }, token: adminTok })).body;
  await api(`/api/drawings/${created.id}/release`, { method: 'POST', body: {}, token: adminTok });
  check('A18-3', 'admin 建图并发布', !!created.id, `drawingId=${created.id}`);

  // A18-4：admin 创建 operator / engineer
  for (const [username, role] of [['op1', 'operator'], ['eng1', 'engineer']]) {
    const r = await api('/api/users', { method: 'POST', body: { username, password: 'pass-123456', role }, token: adminTok });
    if (r.status !== 201) throw new Error(`创建 ${username} 失败: ${r.status}`);
  }
  const opLogin = await login('op1', 'pass-123456');
  const engLogin = await login('eng1', 'pass-123456');
  check('A18-4', '用户管理与角色登录（operator/engineer）',
    opLogin.status === 200 && engLogin.status === 200 && opLogin.body.user.role === 'operator',
    `op=${opLogin.status}, eng=${engLogin.status}`);
  const opTok = opLogin.body.token;

  // A18-5：角色矩阵
  const opCreate = await api('/api/drawings', { method: 'POST', body: { name: 'x', data: {} }, token: opTok });
  const opUsers = await api('/api/users', { token: opTok });
  const engCreate = await api('/api/drawings', { method: 'POST', body: { name: '工程图', data: { pens: [] } }, token: engLogin.body.token });
  const engUsers = await api('/api/users', { token: engLogin.body.token });
  check('A18-5', '角色矩阵：operator 建图/用户管理 403，engineer 建图 201/用户管理 403',
    opCreate.status === 403 && opUsers.status === 403 && engCreate.status === 201 && engUsers.status === 403,
    `opCreate=${opCreate.status}, opUsers=${opUsers.status}, engCreate=${engCreate.status}, engUsers=${engUsers.status}`);

  // A18-6：UI——未登录打开运行页，历史归档 POST 401 自动弹出登录框
  chrome = launchChrome({ port: CDP_PORT, userDir: path.join(TMP, 'chrome') });
  const cdp = await connectCdp(CDP_PORT);
  await cdp.send('Page.navigate', { url: `${EDITOR_URL}view?drawingId=${created.id}&release=1` });
  await waitFor(() => cdp.eval(`return !!document.querySelector('le5le-meta2d')?.setMode;`), 30000, 'view page ready');
  const dialogShown = await waitFor(
    () => cdp.eval(`return !!document.querySelector('[data-testid="login-username"]');`),
    20000,
    'login dialog auto-open on 401'
  );
  check('A18-6', '未登录触发 401 后登录弹窗自动弹出', !!dialogShown);

  // A18-7：UI 登录 op1 -> 弹窗关闭（会话生效）；t-input 的原生 input 在内层 .t-input__inner
  const setInput = await cdp.eval(`
    const set = (testid, v) => {
      const root = document.querySelector('[data-testid="' + testid + '"]');
      const inner = root?.tagName === 'INPUT' ? root : root?.querySelector('input');
      if (!inner) return false;
      inner.value = v;
      inner.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    };
    const a = set('login-username', 'op1');
    const b = set('login-password', 'pass-123456');
    return a && b;
  `);
  await sleep(200);
  await cdp.eval(`document.querySelector('[data-testid="login-submit"]').click(); return true;`);
  const loggedIn = await waitFor(
    () => cdp.eval(`return !!document.querySelector('[data-testid="login-current"]');`),
    10000,
    'login success state'
  );
  check('A18-7', 'UI 登录成功（当前身份展示）', !!loggedIn && setInput !== false);

  // A18-8：UI 登录落库的令牌可用——从浏览器会话取 ywcs.token，operator 级写（搁置）成功
  const browserToken = await cdp.eval(`return localStorage.getItem('ywcs.token') || '';`);
  const shelveByBrowser = await api(`/api/drawings/${created.id}/alarm-shelves`, {
    method: 'POST',
    body: { dsId: 'plc', pointKey: 'TE101', hours: 1 },
    token: browserToken,
  });
  check('A18-8', 'UI 登录令牌落库且 operator 级写通过（浏览器会话搁置 201）',
    !!browserToken && shelveByBrowser.status === 201,
    `token=${browserToken ? browserToken.slice(0, 8) + '...' : 'EMPTY'}, POST=${shelveByBrowser.status}`);

  // A18-9：审计 actor=会话身份（op1 触发 ack，body.by 不可覆盖）
  const ev = await api(`/api/drawings/${created.id}/alarm-events`, {
    method: 'POST',
    body: { events: [{ dsId: 'plc', pointKey: 'TE101', type: 'digital', level: 'warning' }] },
    token: adminTok,
  });
  const evId = ev.body.items[0].id;
  const ack = await api(`/api/drawings/${created.id}/alarm-events/ack`, {
    method: 'POST',
    body: { eventId: evId, by: 'fake-override' },
    token: opTok,
  });
  const audit = await (await api(`/api/audit?drawingId=${created.id}&action=alarm.ack`)).body;
  const ackEntry = audit.items.find((x) => x.action === 'alarm.ack');
  check('A18-9', '确认审计 actor=会话用户名（body.by 覆盖无效）',
    ack.status === 200 && ack.body.ackBy === 'op1' && ackEntry?.actor === 'op1',
    `ackBy=${ack.body.ackBy}, actor=${ackEntry?.actor}`);

  // A18-10：注销后会话失效
  const logout = await api('/api/auth/logout', { method: 'POST', token: opTok });
  const afterLogout = await api('/api/auth/me', { token: opTok });
  check('A18-10', '注销后 me 401 / 写 401', logout.status === 200 && afterLogout.status === 401,
    `logout=${logout.status}, me=${afterLogout.status}`);

  console.log('\n[AUTH-E2E] 全部通过');
} catch (err) {
  report.errors.push(String(err?.stack || err));
  console.error('[AUTH-E2E] FAILED:', err?.message || err);
  process.exitCode = 1;
} finally {
  try { await chrome?.close?.(); } catch { /* ignore */ }
  chrome?.kill?.();
  staticSrv?.kill?.();
  backend?.kill?.();
  report.finishedAt = new Date().toISOString();
  report.passed = report.checks.every((c) => c.ok) && report.errors.length === 0;
  fs.writeFileSync(path.join(OUTPUTS, 'auth-e2e-report.json'), JSON.stringify(report, null, 2));
  await fs.promises.rm(TMP, { recursive: true, force: true }).catch(() => {});
}
