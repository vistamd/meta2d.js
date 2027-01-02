/**
 * 保存冲突增强端到端验证（YWCS 0.7.0-β2 M3，A20）
 *
 * 自包含：diagram-flow-server（file 驱动，YWCS_AUTH=on）+ 静态服务（含 /api 代理）+ 无头 Chrome。
 * 链路：eng1 打开编辑器加载 v2 → 他端把服务端推进到 v3 → eng1 点「保存到服务端」被 409 拒绝
 *       → 冲突弹窗显示 serverVersion=v3 与差异摘要（服务端 v3 相对基线 v2：图元 新增1/修改1/删除0，连线 新增1/修改0/删除0）
 *       → 「以我的版本覆盖」→ 版本 v3→v4、审计 drawing.save.overwrite（overwrittenVersion=3）
 *       → 再次冲突选「拉取最新」→ 版本不再增长、路由 version 同步为最新。
 *
 * 输出：outputs/conflict-e2e-report.json
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { REPO_ROOT, sleep, waitFor, launchChrome, connectCdp, spawnNode } from './lib/harness.mjs';

const OUTPUTS = path.join(REPO_ROOT, '..', 'outputs');
const STATIC_PORT = 5201;
const API_PORT = 3211;
const CDP_PORT = 9234;
const EDITOR_URL = `http://127.0.0.1:${STATIC_PORT}/`;
const API = `http://127.0.0.1:${API_PORT}`;
const TMP = path.join(os.tmpdir(), `ywcs-conflict-${process.pid}`);
const DATA_DIR = path.join(TMP, 'data');

const report = { startedAt: new Date().toISOString(), checks: [], errors: [] };
function check(id, name, ok, detail = '') {
  report.checks.push({ id, name, ok, detail });
  console.log(`[CONFLICT] ${ok ? 'PASS' : 'FAIL'} ${id} ${name}${detail ? ' -> ' + detail : ''}`);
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

// 数据：v2 = 浏览器打开的版本；v3 = 他端推进后的服务端版本；MINE = 浏览器里的 v2 内容
const mk = (pens) => ({ name: '冲突验证画面', pens });
const V1 = mk([{ id: 'OLD', type: 'text', x: 1, y: 1 }]);
const V2 = mk([
  { id: 'A', type: 'text', x: 10, y: 10 },
  { id: 'B', type: 'rectangle', x: 20, y: 20 },
  { id: 'L1', type: 'line', anchors: [] },
]);
const V3 = mk([
  { id: 'A', type: 'text', x: 99, y: 10 },
  { id: 'B', type: 'rectangle', x: 20, y: 20 },
  { id: 'L1', type: 'line', anchors: [] },
  { id: 'C', type: 'text', x: 30, y: 30 },
  { id: 'L2', type: 'orthogonal', anchors: [{ x: 1, y: 1 }] },
]);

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

  // A20-1：账号与图纸（v1 → v2）
  const adminLogin = await login('admin', 'admin-e2e-001');
  const adminTok = adminLogin.body.token;
  const mkUser = await api('/api/users', {
    method: 'POST',
    body: { username: 'eng1', password: 'pass-123456', role: 'engineer' },
    token: adminTok,
  });
  if (mkUser.status !== 201) throw new Error('创建 eng1 失败');
  const eng1 = await login('eng1', 'pass-123456');
  const eng1Tok = eng1.body.token;
  const created = await (
    await api('/api/drawings', { method: 'POST', body: { name: '冲突验证画面', data: V1 }, token: adminTok })
  ).body;
  const id = created.id;
  const up2 = await api(`/api/drawings/${id}`, { method: 'PUT', body: { data: V2, baseVersion: 1 }, token: eng1Tok });
  check(
    'A20-1',
    '准备图纸：v1 创建、v2 保存成功',
    up2.status === 200 && up2.body.version === 2,
    `id=${id}, v=${up2.body.version}`,
  );

  // A20-2：API 冲突响应含 serverVersion 与差异摘要
  const stale = await api(`/api/drawings/${id}`, { method: 'PUT', body: { data: V3, baseVersion: 1 }, token: eng1Tok });
  const d2 = stale.body?.diff;
  check(
    'A20-2',
    'stale baseVersion=1 保存 409：serverVersion=2，diff（v2 相对 v1）图元{新增2,删除1} 连线{新增1}',
    stale.status === 409 &&
      stale.body.serverVersion === 2 &&
      d2?.nodes?.added === 2 &&
      d2?.nodes?.removed === 1 &&
      d2?.lines?.added === 1 &&
      d2?.totals?.modified === 0,
    `status=${stale.status}, serverVersion=${stale.body.serverVersion}, diff=${JSON.stringify(d2?.totals)}`,
  );

  // A20-3：eng1 浏览器打开编辑器（加载 v2，路由 version=2）
  chrome = launchChrome({ port: CDP_PORT, userDir: path.join(TMP, 'chrome') });
  cdp = await connectCdp(CDP_PORT);
  await cdp.send('Page.navigate', { url: EDITOR_URL });
  await waitFor(() => cdp.eval(`return typeof localStorage !== 'undefined';`), 15000, 'origin ready');
  await cdp.eval(`
    localStorage.setItem('ywcs.token', ${JSON.stringify(eng1Tok)});
    localStorage.setItem('ywcs.user', ${JSON.stringify(JSON.stringify(eng1.body.user))});
    return true;
  `);
  await cdp.send('Page.navigate', { url: `${EDITOR_URL}?drawingId=${id}` });
  await waitFor(() => cdp.eval(`return !!document.querySelector('le5le-meta2d')?.setMode;`), 30000, 'editor ready');
  const versionSynced = await waitFor(
    () => cdp.eval(`return location.search.includes('version=2');`),
    15000,
    'route version=2 synced',
  );
  // 打开后 1s 内即取数：getData() 必须只返回 penMap 里的 3 个图元（曾因 data.pens 延迟清理而重复）
  const loadedPenIds = await cdp.eval(
    `return (document.querySelector('le5le-meta2d').getData().pens || []).map((p) => p.id).join(',');`,
  );
  check(
    'A20-3',
    'eng1 编辑器加载 v2（路由 version=2），getData() 图元不重复',
    !!versionSynced && loadedPenIds === 'A,B,L1',
    `pens=${loadedPenIds}`,
  );

  // A20-4：他端把服务端推进到 v3（浏览器仍停留在 baseVersion=2）
  const up3 = await api(`/api/drawings/${id}`, { method: 'PUT', body: { data: V3, baseVersion: 2 }, token: eng1Tok });
  check('A20-4', '他端保存 v3 成功', up3.status === 200 && up3.body.version === 3, `v=${up3.body.version}`);

  // A20-5：eng1 点「保存到服务端」→ 冲突弹窗显示 serverVersion 与差异摘要
  const clickMenu = async (menu, label) => {
    const opened = await cdp.eval(
      `return Array.from(document.querySelectorAll('a')).some(e => e.textContent.trim() === ${JSON.stringify(label)});`,
    );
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
  // TDesign 弹窗内容即使未打开也可能在 DOM 中，用 getClientRects 判定「实际可见」
  const dialogVisible = () =>
    cdp.eval(
      `return (() => { const el = document.querySelector('[data-testid="conflict-dialog"]'); return !!el && el.getClientRects().length > 0; })()`,
    );
  await clickMenu('文件', '保存到服务端');
  const dialogShown = await waitFor(
    async () =>
      (await dialogVisible()) &&
      (await cdp.eval(
        `return (document.querySelector('[data-testid="conflict-server-version"]')?.textContent || '').trim() === 'v3';`,
      )),
    12000,
    'conflict dialog shown (v3)',
  ).catch(() => false);
  const serverVerText = await cdp.eval(
    `return document.querySelector('[data-testid="conflict-server-version"]')?.innerText || '';`,
  );
  const diffText = await cdp.eval(`return document.querySelector('[data-testid="conflict-diff"]')?.innerText || '';`);
  // 服务端 v3 相对用户基线 v2：图元 新增1(C)/修改1(A)/删除0；连线 新增1(L2)/修改0/删除0
  const diffOk = diffText.includes('图元：新增 1，修改 1，删除 0') && diffText.includes('连线：新增 1，修改 0，删除 0');
  check(
    'A20-5',
    '冲突弹窗：serverVersion=v3，差异摘要（服务端 v3 相对基线 v2）图元(1/1/0) 与 连线(1/0/0)',
    !!dialogShown && serverVerText.trim() === 'v3' && diffOk,
    `ver=${serverVerText.trim()}, diff=${diffText.replace(/\s+/g, ' ').slice(0, 90)}`,
  );

  // A20-6：点「以我的版本覆盖」→ 版本 3→4，审计 drawing.save.overwrite
  await cdp.eval(`document.querySelector('[data-testid="conflict-overwrite"]').click(); return true;`);
  const bumped = await waitFor(
    async () => (await api(`/api/drawings/${id}/meta`)).body.currentVersion === 4,
    12000,
    'version bumped to 4 after overwrite',
  ).catch(() => false);
  const audit = await (await api(`/api/audit?drawingId=${id}&action=drawing.save.overwrite`)).body;
  const entry = audit.items.find((x) => x.action === 'drawing.save.overwrite');
  const dialogGone = await waitFor(async () => !(await dialogVisible()), 8000, 'dialog closed after overwrite').catch(
    () => false,
  );
  check(
    'A20-6',
    '以我的版本覆盖成功：v3→v4，审计 actor=eng1 / overwrittenVersion=3',
    !!bumped && !!dialogGone && entry?.actor === 'eng1' && entry?.detail?.overwrittenVersion === 3,
    `bumped=${!!bumped}, actor=${entry?.actor}, overwrittenVersion=${entry?.detail?.overwrittenVersion}`,
  );

  // A20-7：再冲突选「拉取最新」→ 版本不增长，路由 version 同步为服务端最新
  const up5 = await api(`/api/drawings/${id}`, { method: 'PUT', body: { data: V3, baseVersion: 4 }, token: eng1Tok });
  check('A20-7a', '他端再次推进到 v5', up5.status === 200 && up5.body.version === 5, `v=${up5.body.version}`);
  await clickMenu('文件', '保存到服务端');
  await waitFor(
    async () =>
      (await dialogVisible()) &&
      (await cdp.eval(
        `return (document.querySelector('[data-testid="conflict-server-version"]')?.textContent || '').trim() === 'v5';`,
      )),
    12000,
    'second conflict dialog shown (v5)',
  );
  await cdp.eval(`document.querySelector('[data-testid="conflict-reload"]').click(); return true;`);
  const reloaded = await waitFor(
    async () => (await cdp.eval(`return location.search.includes('version=5');`)) && !(await dialogVisible()),
    15000,
    'reloaded latest version=5',
  ).catch(() => false);
  const metaAfter = await (await api(`/api/drawings/${id}/meta`)).body;
  const overwriteAudits = await (await api(`/api/audit?drawingId=${id}&action=drawing.save.overwrite`)).body;
  check(
    'A20-7',
    '冲突选「拉取最新」：版本保持 v5，路由同步 version=5，未产生新覆盖审计',
    !!reloaded && metaAfter.currentVersion === 5 && overwriteAudits.items.length === 1,
    `reloaded=${!!reloaded}, currentVersion=${metaAfter.currentVersion}, overwriteAudits=${overwriteAudits.items.length}`,
  );

  console.log('\n[CONFLICT-E2E] 全部通过');
} catch (err) {
  report.errors.push(String(err?.stack || err));
  console.error('[CONFLICT-E2E] FAILED:', err?.message || err);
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
  fs.writeFileSync(path.join(OUTPUTS, 'conflict-e2e-report.json'), JSON.stringify(report, null, 2));
  await fs.promises.rm(TMP, { recursive: true, force: true }).catch(() => {});
}
