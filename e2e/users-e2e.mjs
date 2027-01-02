/**
 * 用户管理与改密前端 UI 端到端验证（YWCS 0.7.0-β2 B，A21）
 *
 * 自包含：diagram-flow-server（file 驱动，YWCS_AUTH=on）+ 静态服务 + 无头 Chrome。
 * 链路：admin 顶栏账户入口 → 账户弹窗 → UI 新建 ui-op → UI 改角色 operator→engineer
 *       → UI 重置密码（新密码可登录、旧密码失效）→ operator 视角无用户管理区
 *       → UI 删除 ui-op → 删除最后 admin 被 409 拦截并提示 → 自助改密（新密码可登录）。
 *
 * 输出：outputs/users-e2e-report.json
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { REPO_ROOT, sleep, waitFor, launchChrome, connectCdp, spawnNode } from './lib/harness.mjs';

const OUTPUTS = path.join(REPO_ROOT, '..', 'outputs');
const STATIC_PORT = 5202;
const API_PORT = 3212;
const CDP_PORT = 9235;
const EDITOR_URL = `http://127.0.0.1:${STATIC_PORT}/`;
const API = `http://127.0.0.1:${API_PORT}`;
const TMP = path.join(os.tmpdir(), `ywcs-users-${process.pid}`);
const DATA_DIR = path.join(TMP, 'data');

const report = { startedAt: new Date().toISOString(), checks: [], errors: [] };
function check(id, name, ok, detail = '') {
  report.checks.push({ id, name, ok, detail });
  console.log(`[USERS] ${ok ? 'PASS' : 'FAIL'} ${id} ${name}${detail ? ' -> ' + detail : ''}`);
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

let backend, staticSrv, chrome, cdp;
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

  const admin = await login('admin', 'admin-e2e-001');
  const adminTok = admin.body.token;

  chrome = launchChrome({ port: CDP_PORT, userDir: path.join(TMP, 'chrome') });
  cdp = await connectCdp(CDP_PORT);

  // 页面级工具：setInput / click / 等待条件
  const setInput = async (testid, v) => {
    const ok = await cdp.eval(`
      return (() => {
        const root = document.querySelector('[data-testid="${testid}"]');
        const inner = root?.tagName === 'INPUT' ? root : root?.querySelector('input');
        if (!inner) return false;
        inner.value = ${JSON.stringify(v)};
        inner.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      })()
    `);
    if (!ok) throw new Error(`setInput 失败: ${testid}`);
    await sleep(120);
  };
  const click = async (testid) => {
    const ok = await cdp.eval(`
      return (() => {
        const el = document.querySelector('[data-testid="${testid}"]');
        if (!el) return false;
        el.click();
        return true;
      })()
    `);
    if (!ok) throw new Error(`click 失败: ${testid}`);
  };
  const isVisible = (testid) =>
    cdp.eval(
      `return (() => { const el = document.querySelector('[data-testid="${testid}"]'); return !!el && el.getClientRects().length > 0; })()`,
    );
  const setSession = async (token, user) => {
    await cdp.eval(`
      localStorage.setItem('ywcs.token', ${JSON.stringify(token)});
      localStorage.setItem('ywcs.user', ${JSON.stringify(JSON.stringify(user))});
      return true;
    `);
  };
  const openAccountAs = async (token, user) => {
    await cdp.send('Page.navigate', { url: EDITOR_URL });
    await waitFor(() => cdp.eval(`return typeof localStorage !== 'undefined';`), 15000, 'origin ready');
    await setSession(token, user);
    await cdp.send('Page.navigate', { url: EDITOR_URL });
    await waitFor(() => cdp.eval(`return !!document.querySelector('le5le-meta2d')?.setMode;`), 30000, 'editor ready');
    await click('account-btn');
    await waitFor(async () => isVisible('account-dialog'), 12000, 'account dialog shown');
  };

  // A21-1：admin 账户入口 → 账户弹窗（当前用户 + 用户管理区）
  await openAccountAs(adminTok, admin.body.user);
  const headText = await cdp.eval(`return document.querySelector('[data-testid="account-current"]')?.innerText || '';`);
  const hasAdminZone = await cdp.eval(`return !!document.querySelector('[data-testid="user-admin"]');`);
  check(
    'A21-1',
    'admin 打开账户弹窗：显示当前用户 admin，含用户管理区',
    headText.includes('admin') && hasAdminZone === true,
    `head=${headText.replace(/\s+/g, ' ')}`,
  );

  // A21-2：UI 新建用户 ui-op（默认角色 operator）
  await setInput('um-username', 'ui-op');
  await setInput('um-password', 'pass-123456');
  await click('um-create');
  const createdRow = await waitFor(
    () => cdp.eval(`return !!document.querySelector('[data-testid="um-row-ui-op"]');`),
    10000,
    'ui-op row appears',
  ).catch(() => false);
  const uiOpLogin = await login('ui-op', 'pass-123456');
  check(
    'A21-2',
    'UI 新建 ui-op 成功并出现在列表，API 登录 200 且角色 operator',
    !!createdRow && uiOpLogin.status === 200 && uiOpLogin.body.user?.role === 'operator',
    `row=${!!createdRow}, login=${uiOpLogin.status}, role=${uiOpLogin.body.user?.role}`,
  );

  // A21-3：UI 改角色 operator → engineer（t-select 下拉）
  const selectOpened = await cdp.eval(`
      return (() => {
      const root = document.querySelector('[data-testid="um-role-ui-op"]');
      if (!root) return false;
      const target = root.querySelector('input') || root;
      target.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      root.click();
      return true;
    })()
  `);
  await sleep(400);
  const optionClicked = await waitFor(
    () =>
      cdp.eval(`
      return (() => {
          const opts = Array.from(document.querySelectorAll('.t-select-option, .t-select__list .t-select-option, li.t-select-option'));
          const target = opts.find((el) => el.textContent.trim() === '工程师');
          if (!target) return false;
          target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
          target.click();
          return true;
        })()
      `),
    6000,
    'role option 工程师 clicked',
  ).catch(() => false);
  const roleChanged = await waitFor(
    async () => {
      const list = await api('/api/users', { token: adminTok });
      return list.body.items?.find((u) => u.username === 'ui-op')?.role === 'engineer';
    },
    8000,
    'ui-op role becomes engineer',
  ).catch(() => false);
  check(
    'A21-3',
    'UI 改角色 operator→engineer 生效（列表/API 均为 engineer）',
    !!selectOpened && !!optionClicked && !!roleChanged,
    `opened=${!!selectOpened}, option=${!!optionClicked}, role=${!!roleChanged}`,
  );

  // A21-4：UI 重置密码 → 新密码可登录、旧密码 401
  await click('um-reset-ui-op');
  await waitFor(async () => isVisible('um-reset-row'), 6000, 'reset row shown');
  await setInput('um-reset-input', 'reset-7890');
  await click('um-reset-confirm');
  const newPwdLogin = await waitFor(
    async () => (await login('ui-op', 'reset-7890')).status === 200,
    10000,
    'login with reset password',
  ).catch(() => false);
  const oldPwdLogin = await login('ui-op', 'pass-123456');
  check(
    'A21-4',
    'UI 重置密码成功：新密码登录 200，旧密码 401',
    !!newPwdLogin && oldPwdLogin.status === 401,
    `new=${!!newPwdLogin}, old=${oldPwdLogin.status}`,
  );

  // A21-5：operator 视角：可自助改密，无用户管理区
  const uiOpToken = (await login('ui-op', 'reset-7890')).body.token;
  const uiOpUser = (await login('ui-op', 'reset-7890')).body.user;
  await openAccountAs(uiOpToken, uiOpUser);
  const noAdminZone = await cdp.eval(`return !document.querySelector('[data-testid="user-admin"]');`);
  const hasChangePwd = await cdp.eval(`return !!document.querySelector('[data-testid="cp-new"]');`);
  const opHead = await cdp.eval(`return document.querySelector('[data-testid="account-current"]')?.innerText || '';`);
  check(
    'A21-5',
    'operator 账户弹窗：有自助改密、无用户管理区',
    noAdminZone === true && hasChangePwd === true && opHead.includes('ui-op'),
    `noAdmin=${noAdminZone}, cp=${hasChangePwd}`,
  );

  // A21-6：admin 回到账户弹窗 → UI 删除 ui-op（二次确认）
  const admin2 = await login('admin', 'admin-e2e-001');
  await openAccountAs(admin2.body.token, admin2.body.user);
  await waitFor(
    () => cdp.eval(`return !!document.querySelector('[data-testid="um-row-ui-op"]');`),
    10000,
    'ui-op row visible',
  );
  await click('um-del-ui-op');
  await waitFor(async () => isVisible('um-del-confirm'), 6000, 'confirm dialog');
  await click('um-del-confirm');
  const rowGone = await waitFor(
    () => cdp.eval(`return !document.querySelector('[data-testid="um-row-ui-op"]');`),
    10000,
    'ui-op row removed',
  ).catch(() => false);
  const deletedLogin = await login('ui-op', 'reset-7890');
  check(
    'A21-6',
    'UI 删除 ui-op 成功：行消失且该账号登录 401',
    !!rowGone && deletedLogin.status === 401,
    `rowGone=${!!rowGone}, login=${deletedLogin.status}`,
  );

  // A21-7：删除最后一个 admin 被服务端 409 拦截并提示
  await click('um-del-admin');
  await waitFor(async () => isVisible('um-del-confirm'), 6000, 'confirm dialog (admin)');
  await click('um-del-confirm');
  const errShown = await waitFor(
    () =>
      cdp.eval(`return (document.querySelector('[data-testid="um-error"]')?.innerText || '').includes('last admin');`),
    10000,
    'last admin error shown',
  ).catch(() => false);
  const adminRowStill = await cdp.eval(`return !!document.querySelector('[data-testid="um-row-admin"]');`);
  check(
    'A21-7',
    '删除最后 admin 被 409 拦截：界面提示 last admin，admin 行仍在',
    !!errShown && adminRowStill === true,
    `err=${!!errShown}, adminRow=${adminRowStill}`,
  );

  // A21-8：自助改密（admin 改自己密码）→ 新密码可登录、旧密码 401
  await setInput('cp-new', 'admin-new-999');
  await setInput('cp-confirm', 'admin-new-999');
  await click('cp-submit');
  const cpOk = await waitFor(
    async () => (await login('admin', 'admin-new-999')).status === 200,
    10000,
    'login with new admin password',
  ).catch(() => false);
  const oldAdmin = await login('admin', 'admin-e2e-001');
  const cpErr = await cdp.eval(`return document.querySelector('[data-testid="cp-error"]')?.innerText || '';`);
  check(
    'A21-8',
    '自助改密成功：新密码登录 200、旧密码 401',
    !!cpOk && oldAdmin.status === 401 && !cpErr,
    `new=${!!cpOk}, old=${oldAdmin.status}, err=${cpErr}`,
  );

  console.log('\n[USERS-E2E] 全部通过');
} catch (err) {
  report.errors.push(String(err?.stack || err));
  console.error('[USERS-E2E] FAILED:', err?.message || err);
  process.exitCode = 1;
} finally {
  try {
    await chrome?.close?.();
  } catch {
    /* ignore */
  }
  chrome?.kill?.();
  staticSrv?.kill?.();
  backend?.kill?.();
  report.finishedAt = new Date().toISOString();
  report.passed = report.checks.every((c) => c.ok) && report.errors.length === 0;
  fs.writeFileSync(path.join(OUTPUTS, 'users-e2e-report.json'), JSON.stringify(report, null, 2));
  await fs.promises.rm(TMP, { recursive: true, force: true }).catch(() => {});
}
