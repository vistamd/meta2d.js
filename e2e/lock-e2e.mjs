/**
 * 编辑锁与 Presence 端到端验证（YWCS 0.7.0-β M2，A19）
 *
 * 自包含：diagram-flow-server（file 驱动，YWCS_AUTH=on）+ 静态服务（含 /api 代理）+ 无头 Chrome。
 * 链路：eng1 加锁 -> eng2 打开编辑器看到软只读横幅、保存被拦截（版本不变）
 *       -> admin 在 UI 接管 -> 审计 drawing.lock.takeover -> 保存恢复
 *       -> 被接管方无法再获取 -> 释放后锁为空。
 *
 * 输出：outputs/lock-e2e-report.json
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
const STATIC_PORT = 5200;
const API_PORT = 3210;
const CDP_PORT = 9233;
const EDITOR_URL = `http://127.0.0.1:${STATIC_PORT}/`;
const API = `http://127.0.0.1:${API_PORT}`;
const TMP = path.join(os.tmpdir(), `ywcs-lock-${process.pid}`);
const DATA_DIR = path.join(TMP, 'data');

const report = { startedAt: new Date().toISOString(), checks: [], errors: [] };
function check(id, name, ok, detail = '') {
  report.checks.push({ id, name, ok, detail });
  console.log(`[LOCK] ${ok ? 'PASS' : 'FAIL'} ${id} ${name}${detail ? ' -> ' + detail : ''}`);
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

  // A19-1：账号与图纸
  const adminLogin = await login('admin', 'admin-e2e-001');
  const adminTok = adminLogin.body.token;
  for (const [username, role] of [['eng1', 'engineer'], ['eng2', 'engineer'], ['op1', 'operator']]) {
    const r = await api('/api/users', {
      method: 'POST',
      body: { username, password: 'pass-123456', role },
      token: adminTok,
    });
    if (r.status !== 201) throw new Error(`创建 ${username} 失败: ${r.status}`);
  }
  const eng1 = await login('eng1', 'pass-123456');
  const eng2 = await login('eng2', 'pass-123456');
  const op1 = await login('op1', 'pass-123456');
  const eng1Tok = eng1.body.token;
  const eng2Tok = eng2.body.token;
  const created = await (
    await api('/api/drawings', { method: 'POST', body: { name: '编辑锁验证画面', data: { pens: [] } }, token: adminTok })
  ).body;
  const id = created.id;
  const lockUrl = `/api/drawings/${id}/edit-lock`;
  check('A19-1', '账号与图纸准备', !!id, `drawingId=${id}`);

  // A19-2：角色矩阵与 409 holder
  const opTry = await api(lockUrl, { method: 'POST', body: {}, token: op1.body.token });
  const eng1Acq = await api(lockUrl, { method: 'POST', body: {}, token: eng1Tok });
  const eng2Conflict = await api(lockUrl, { method: 'POST', body: {}, token: eng2Tok });
  check('A19-2', 'operator 403；eng1 加锁 201；eng2 冲突 409 且回传 holder',
    opTry.status === 403 && eng1Acq.status === 201 && eng2Conflict.status === 409 && eng2Conflict.body.holder === 'eng1',
    `op=${opTry.status}, eng1=${eng1Acq.status}, eng2=${eng2Conflict.status}/${eng2Conflict.body.holder}`);

  // A19-3：eng2 打开编辑器 -> 软只读横幅（无接管按钮）
  chrome = launchChrome({ port: CDP_PORT, userDir: path.join(TMP, 'chrome') });
  cdp = await connectCdp(CDP_PORT);
  // 先到同源页面写入 eng2 会话令牌，再进入编辑器
  await cdp.send('Page.navigate', { url: EDITOR_URL });
  await waitFor(() => cdp.eval(`return typeof localStorage !== 'undefined';`), 15000, 'origin ready');
  await cdp.eval(`
    localStorage.setItem('ywcs.token', ${JSON.stringify(eng2Tok)});
    localStorage.setItem('ywcs.user', ${JSON.stringify(JSON.stringify(eng2.body.user))});
    return true;
  `);
  await cdp.send('Page.navigate', { url: `${EDITOR_URL}?drawingId=${id}` });
  await waitFor(() => cdp.eval(`return !!document.querySelector('le5le-meta2d')?.setMode;`), 30000, 'editor ready');
  const banner = await waitFor(
    () => cdp.eval(`return !!document.querySelector('[data-testid="lock-banner"]');`),
    20000,
    'lock banner shown'
  );
  const bannerText = await cdp.eval(`return document.querySelector('[data-testid="lock-banner"]')?.innerText || '';`);
  const takeoverHidden = await cdp.eval(`return !document.querySelector('[data-testid="lock-takeover"]');`);
  check('A19-3', 'eng2 编辑器显示软只读横幅（含持锁人），engineer 无接管按钮',
    !!banner && bannerText.includes('eng1') && takeoverHidden === true,
    `text=${bannerText.slice(0, 60)}`);

  // A19-4：软只读拦截保存——点击「保存到服务端」版本不增加，出现禁用提示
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
        if (!a) throw new Error('menu item not found: ' + ${JSON.stringify(label)});
        a.click();
      })()
    `);
  };
  await clickMenu('文件', '保存到服务端');
  const toastShown = await waitFor(
    () => cdp.eval(`return (document.body.innerText || '').includes('保存已禁用');`),
    8000,
    'save blocked toast'
  ).catch(() => false);
  const metaBefore = await (await api(`/api/drawings/${id}/meta`)).body;
  check('A19-4', '他人持锁时保存被拦截（提示禁用、版本不变）',
    !!toastShown && metaBefore.currentVersion === 1,
    `toast=${!!toastShown}, currentVersion=${metaBefore.currentVersion}`);

  // A19-5：admin 接管（UI 按钮可见并点击）
  await cdp.eval(`
    localStorage.setItem('ywcs.token', ${JSON.stringify(adminTok)});
    localStorage.setItem('ywcs.user', ${JSON.stringify(JSON.stringify(adminLogin.body.user))});
    return true;
  `);
  await cdp.send('Page.navigate', { url: `${EDITOR_URL}?drawingId=${id}` });
  await waitFor(() => cdp.eval(`return !!document.querySelector('le5le-meta2d')?.setMode;`), 30000, 'editor ready (admin)');
  await waitFor(
    () => cdp.eval(`return !!document.querySelector('[data-testid="lock-takeover"]');`),
    20000,
    'takeover button shown'
  );
  await cdp.eval(`document.querySelector('[data-testid="lock-takeover"]').click(); return true;`);
  const bannerGone = await waitFor(
    () => cdp.eval(`return !document.querySelector('[data-testid="lock-banner"]');`),
    10000,
    'banner gone after takeover'
  );
  const lockAfter = await (await api(lockUrl)).body;
  const audit = await (await api(`/api/audit?drawingId=${id}&action=drawing.lock.takeover`)).body;
  const entry = audit.items.find((x) => x.action === 'drawing.lock.takeover');
  check('A19-5', 'admin UI 接管成功，横幅消失，锁持有者=admin，审计记录 from=eng1',
    !!bannerGone && lockAfter.lock?.holder === 'admin' && entry?.actor === 'admin' && entry?.detail?.from === 'eng1',
    `holder=${lockAfter.lock?.holder}, actor=${entry?.actor}, from=${entry?.detail?.from}`);

  // A19-6：接管后可保存（版本 +1）
  await clickMenu('文件', '保存到服务端');
  const bumped = await waitFor(
    async () => (await api(`/api/drawings/${id}/meta`)).body.currentVersion === 2,
    12000,
    'version bumped after takeover save'
  ).catch(() => false);
  check('A19-6', '接管后保存恢复（版本 1 -> 2）', !!bumped, `currentVersion=${(await api(`/api/drawings/${id}/meta`)).body.currentVersion}`);

  // A19-7：被接管方 eng1 再次获取仍 409（holder=admin）；释放后锁为空
  const eng1Again = await api(lockUrl, { method: 'POST', body: {}, token: eng1Tok });
  const released = await api(lockUrl, { method: 'DELETE', token: adminTok });
  const afterRelease = await (await api(lockUrl)).body;
  check('A19-7', '被接管方无法夺回（409 holder=admin）；释放后锁为空',
    eng1Again.status === 409 && eng1Again.body.holder === 'admin' && released.status === 200 && afterRelease.lock === null,
    `eng1Again=${eng1Again.status}/${eng1Again.body.holder}, release=${released.status}, lock=${JSON.stringify(afterRelease.lock)}`);

  console.log('\n[LOCK-E2E] 全部通过');
} catch (err) {
  report.errors.push(String(err?.stack || err));
  console.error('[LOCK-E2E] FAILED:', err?.message || err);
  process.exitCode = 1;
} finally {
  try { await chrome?.close?.(); } catch { /* ignore */ }
  chrome?.kill?.();
  staticSrv?.kill?.();
  backend?.kill?.();
  report.finishedAt = new Date().toISOString();
  report.passed = report.checks.every((c) => c.ok) && report.errors.length === 0;
  fs.writeFileSync(path.join(OUTPUTS, 'lock-e2e-report.json'), JSON.stringify(report, null, 2));
  await fs.promises.rm(TMP, { recursive: true, force: true }).catch(() => {});
}
