/**
 * 存储与审计端到端验证（HTTP 级，无浏览器）：
 * 多站点隔离 + 审计日志 + 凭据清理 + 进程重启持久化。
 *
 * 默认验证 SQLite 驱动（STORE_DRIVER=sqlite，隔离数据目录）；
 * 也可设 STORE_DRIVER=postgres 并传入 DATABASE_URL / PGSCHEMA（由 pg-e2e.mjs 调度）。
 * 结果写入 e2e/results/store-e2e-report.json（PostgreSQL 时为 pg-e2e-report.json）。
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createRequire } from 'node:module';
import { REPO_ROOT, waitFor, spawnNode, writeReport } from './lib/harness.mjs';

const API_PORT = 3114;
const API = `http://127.0.0.1:${API_PORT}`;
const TMP = path.join(os.tmpdir(), `df-store-e2e-${process.pid}`);
const DATA_DIR = path.join(TMP, 'data');
const DRIVER = (process.env.STORE_DRIVER || 'sqlite').toLowerCase();
const DRIVER_LABEL = DRIVER === 'postgres' ? 'PostgreSQL' : 'SQLite';
// 仅测试用：32 字节（64 位十六进制）凭据静态加密密钥
const CREDENTIAL_KEY = 'a1b2c3d4e5f60718'.repeat(4);
const REPORT_NAME =
  process.env.STORE_REPORT || (DRIVER === 'postgres' ? 'pg-e2e-report.json' : 'store-e2e-report.json');

const report = { startedAt: new Date().toISOString(), checks: [], errors: [] };
function check(name, ok, detail = '') {
  report.checks.push({ name, ok, detail, at: new Date().toISOString() });
  console.log(`[STORE] ${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' -> ' + detail : ''}`);
  if (!ok) throw new Error('CHECK FAILED: ' + name + ' ' + detail);
}

const ds = (id, extra = {}) => ({
  id,
  name: `网关 ${id}`,
  type: 'MQTT',
  connectConfig: {
    url: `wss://${id}.local:8084/mqtt`,
    topics: `heating/${id}/#`,
    options: { clientId: `hmi-${id}`, username: 'hmi_user', password: 'e2e-secret-pw', reconnectPeriod: 1000 },
  },
  dataPoints: [{ key: `TE-${id}`, name: '温度', type: 'float' }],
  enable: true,
  watchdog: { timeoutMs: 8000 },
  ...extra,
});

const makeData = (dsIds = ['plc']) => ({
  name: '站点图纸',
  datasources: dsIds.map((id) => ds(id)),
  pens: [{ id: 'T101', type: 0, x: 100, y: 100, width: 180, height: 60, text: '---' }],
});

const api = async (pathname, init = {}) => {
  const res = await fetch(`${API}${pathname}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init.headers || {}) },
  });
  const text = await res.text();
  let body = {};
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    body = { raw: text };
  }
  return { status: res.status, body };
};
const json = (body, headers = {}) => ({
  headers: { 'Content-Type': 'application/json', ...headers },
  body: JSON.stringify(body),
});

let backend;
function startBackend() {
  backend = spawnNode(path.join(REPO_ROOT, 'diagram-flow-server/server.mjs'), {
    cwd: path.join(REPO_ROOT, 'diagram-flow-server'),
    env: {
      PORT: String(API_PORT),
      DATA_DIR,
      STORE_DRIVER: DRIVER,
      CREDENTIAL_KEY,
      ...(process.env.DATABASE_URL ? { DATABASE_URL: process.env.DATABASE_URL } : {}),
      ...(process.env.PGSCHEMA ? { PGSCHEMA: process.env.PGSCHEMA } : {}),
    },
  });
  backend.stdout.on('data', (d) => {
    const s = String(d);
    if (s.includes('listening')) process.stdout.write('[api] ' + s);
  });
  backend.stderr.on('data', (d) => {
    const s = String(d);
    // node:sqlite 在 Node 22 会输出 ExperimentalWarning，非错误
    if (!s.includes('ExperimentalWarning') && !s.includes('--trace-warnings')) process.stderr.write('[api] ' + s);
  });
  return backend;
}
async function stopBackend() {
  if (!backend) return;
  const p = backend;
  backend = null;
  const exited = new Promise((r) => p.once('exit', r));
  p.kill('SIGTERM');
  await Promise.race([exited, new Promise((r) => setTimeout(r, 3000))]);
  if (p.exitCode === null) p.kill('SIGKILL');
}
async function waitHealth() {
  await waitFor(async () => (await fetch(`${API}/api/health`)).ok, 12000, 'backend ready');
}

/**
 * 绕过 HTTP 直接读取凭据的原始落盘内容，用于断言静态加密生效：
 * - SQLite：读取 DATA_DIR/diagram-flow.db 的 credentials.data 列；
 * - PostgreSQL：以独立连接按 PGSCHEMA 读取 credentials.data::text。
 */
const requireFromServer = createRequire(path.join(REPO_ROOT, 'diagram-flow-server/package.json'));
async function readRawCredentials() {
  if (DRIVER === 'postgres') {
    const { Client } = requireFromServer('pg');
    const schema = process.env.PGSCHEMA || '';
    const client = new Client({
      connectionString: process.env.DATABASE_URL,
      ...(schema ? { options: `-c search_path=${schema}` } : {}),
    });
    await client.connect();
    try {
      const { rows } = await client.query('SELECT data::text AS t FROM credentials ORDER BY ds_id');
      return rows.map((r) => r.t).join('\n');
    } finally {
      await client.end();
    }
  }
  const { DatabaseSync } = requireFromServer('node:sqlite');
  const db = new DatabaseSync(path.join(DATA_DIR, 'diagram-flow.db'), { readOnly: true });
  try {
    return db.prepare('SELECT data FROM credentials ORDER BY ds_id').all().map((r) => r.data).join('\n');
  } finally {
    db.close();
  }
}

try {
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.mkdirSync(DATA_DIR, { recursive: true });
  startBackend();
  await waitHealth();

  // 1. 存储驱动
  const health = (await api('/api/health')).body;
  check(`后端以 ${DRIVER_LABEL} 驱动启动（STORE_DRIVER=${DRIVER}）且凭据静态加密`, health.driver === DRIVER && health.credentials === 'encrypted', JSON.stringify(health));

  // 2. 多站点
  const a = (await api('/api/drawings', {
    method: 'POST', ...json({ name: 'A 站图纸', site: 'station-a', data: makeData(['plc', 'plc2']) }, { 'X-Actor': 'ops-a' }),
  })).body;
  const b = (await api('/api/drawings', {
    method: 'POST', ...json({ name: 'B 站图纸', site: 'station-b', data: makeData(['plc']) }, { 'X-Actor': 'ops-b' }),
  })).body;
  const dft = (await api('/api/drawings', {
    method: 'POST', ...json({ name: '默认站点图纸', data: makeData(['plc']) }, { 'X-Actor': 'ops-default' }),
  })).body;
  check('图纸记录带 site 归属', a.site === 'station-a' && b.site === 'station-b' && dft.site === 'default',
    `a=${a.site}, b=${b.site}, default=${dft.site}`);

  const listA = (await api('/api/drawings?site=station-a')).body;
  const listAll = (await api('/api/drawings')).body;
  check('列表按站点过滤', listA.items.length === 1 && listA.items[0].id === a.id && listAll.items.length === 3,
    `station-a=${listA.items.length}, all=${listAll.items.length}`);
  const sites = (await api('/api/sites')).body;
  check('站点汇总列出各站点图纸数',
    sites.items.length === 3 &&
      sites.items.find((s) => s.id === 'station-a')?.drawings === 1 &&
      sites.items.find((s) => s.id === 'station-b')?.drawings === 1,
    JSON.stringify(sites.items.map((s) => [s.id, s.drawings])));

  const crossRead = await api(`/api/drawings/${a.id}?site=station-b`);
  const crossMeta = await api(`/api/drawings/${a.id}/meta`, { headers: { 'X-Site': 'station-b' } });
  const crossWrite = await api(`/api/drawings/${a.id}`, { method: 'PUT', ...json({ data: makeData(['plc']), baseVersion: 1 }, { 'X-Site': 'station-b' }) });
  const crossRelease = await api(`/api/drawings/${a.id}/release`, { method: 'POST', ...json({}, { 'X-Site': 'station-b' }) });
  const crossDelete = await api(`/api/drawings/${a.id}`, { method: 'DELETE', headers: { 'X-Site': 'station-b' } });
  check('跨站点访问均返回 404', [crossRead, crossMeta, crossWrite, crossRelease, crossDelete].every((r) => r.status === 404),
    [crossRead, crossMeta, crossWrite, crossRelease, crossDelete].map((r) => r.status).join(','));
  const badSite = await api('/api/drawings', { method: 'POST', ...json({ name: 'bad', site: '../x', data: makeData() }) });
  check('非法站点 ID 被拒绝（400）', badSite.status === 400, `status=${badSite.status}`);

  // 3. 凭据清理
  await api(`/api/credentials/${a.id}/plc`, { method: 'PUT', ...json({ credentials: { username: 'hmi_user', password: 'e2e-secret-pw' } }, { 'X-Actor': 'ops-a' }) });
  await api(`/api/credentials/${a.id}/plc2`, { method: 'PUT', ...json({ credentials: { username: 'hmi_user', password: 'p2-secret' } }, { 'X-Actor': 'ops-a' }) });
  let credIds = (await api(`/api/credentials/${a.id}`)).body.dsIds;
  check('凭据独立存储（仅返回数据源 id 列表）', JSON.stringify(credIds) === JSON.stringify(['plc', 'plc2']), JSON.stringify(credIds));
  const rawCreds = await readRawCredentials();
  check('凭据密文落盘（原始存储无明文）',
    rawCreds.includes('enc:v1:') && !rawCreds.includes('e2e-secret-pw') && !rawCreds.includes('p2-secret') && !rawCreds.includes('hmi_user'),
    `driver=${DRIVER}, bytes=${rawCreds.length}`);

  const rel1 = await api(`/api/drawings/${a.id}/release`, { method: 'POST', ...json({ version: 1 }, { 'X-Actor': 'ops-a' }) });
  check('发布 v1', rel1.status === 200 && rel1.body.releaseVersion === 1, JSON.stringify(rel1.body));

  const u2 = await api(`/api/drawings/${a.id}`, {
    method: 'PUT', ...json({ data: makeData(['plc']), baseVersion: 1 }, { 'X-Actor': 'ops-a' }),
  });
  credIds = (await api(`/api/credentials/${a.id}`)).body.dsIds;
  check('删除数据源保存 v2：仍被发布版引用，plc2 凭据保留',
    u2.status === 200 && JSON.stringify(u2.body.prunedCredentials) === '[]' && JSON.stringify(credIds) === JSON.stringify(['plc', 'plc2']),
    `pruned=${JSON.stringify(u2.body.prunedCredentials)}, creds=${JSON.stringify(credIds)}`);

  const rel2 = await api(`/api/drawings/${a.id}/release`, { method: 'POST', ...json({}, { 'X-Actor': 'ops-a' }) });
  credIds = (await api(`/api/credentials/${a.id}`)).body.dsIds;
  const gone = await api(`/api/credentials/${a.id}/plc2`);
  const kept = await api(`/api/credentials/${a.id}/plc`);
  check('发布 v2 后清理孤儿凭据 plc2，保留在用凭据 plc',
    rel2.body.releaseVersion === 2 &&
      JSON.stringify(rel2.body.prunedCredentials) === JSON.stringify(['plc2']) &&
      JSON.stringify(credIds) === JSON.stringify(['plc']) &&
      gone.body.credentials === null &&
      kept.body.credentials?.password === 'e2e-secret-pw',
    `release=${JSON.stringify(rel2.body)}, creds=${JSON.stringify(credIds)}`);

  // 显式删除凭据接口（审计凭据删除）
  await api(`/api/credentials/${a.id}/ghost`, { method: 'PUT', ...json({ credentials: { token: 'ghost-token' } }, { 'X-Actor': 'ops-a' }) });
  const delCred = await api(`/api/credentials/${a.id}/ghost`, { method: 'DELETE', headers: { 'X-Actor': 'ops-a' } });
  credIds = (await api(`/api/credentials/${a.id}`)).body.dsIds;
  check('显式删除单条凭据生效', delCred.status === 200 && JSON.stringify(credIds) === JSON.stringify(['plc']), JSON.stringify(credIds));

  // 4. 审计
  const auditA = (await api(`/api/audit?drawingId=${a.id}`)).body;
  const acts = auditA.items.map((i) => i.action);
  const need = ['drawing.create', 'credentials.save', 'drawing.update', 'drawing.release', 'drawing.delete', 'credentials.delete'];
  const missing = need.filter((x) => acts.includes(x) === false && x !== 'drawing.delete');
  check('审计记录覆盖创建/保存凭据/更新/发布/删凭据',
    missing.length === 0 && auditA.items[0].action === 'credentials.delete',
    `actions=${[...new Set(acts)].join(',')}`);
  check('审计不包含凭据明文', !JSON.stringify(auditA).includes('e2e-secret-pw') && !JSON.stringify(auditA).includes('p2-secret') && !JSON.stringify(auditA).includes('ghost-token'));
  const createRec = auditA.items.find((i) => i.action === 'drawing.create');
  check('审计记录操作者、站点与元数据',
    createRec.actor === 'ops-a' && createRec.site === 'station-a' && createRec.detail?.strippedFields === 4,
    JSON.stringify({ actor: createRec.actor, site: createRec.site, detail: createRec.detail }));
  const auditB = (await api('/api/audit?site=station-b')).body;
  check('审计按站点过滤', auditB.items.length >= 1 && auditB.items.every((i) => i.site === 'station-b'), `n=${auditB.items.length}`);
  const limited = (await api('/api/audit?limit=2')).body;
  check('审计支持 limit 与总数', limited.items.length === 2 && limited.total > 2, `items=${limited.items.length}, total=${limited.total}`);

  // 5. 重启持久化
  const totalAuditBefore = limited.total;
  await stopBackend();
  startBackend();
  await waitHealth();
  const afterHealth = (await api('/api/health')).body;
  const afterA = (await api(`/api/drawings/${a.id}`)).body;
  const afterCreds = (await api(`/api/credentials/${a.id}`)).body.dsIds;
  const afterAudit = (await api(`/api/audit?limit=1`)).body;
  const afterARelease = (await api(`/api/drawings/${a.id}?release=1`)).body;
  check(`重启后 ${DRIVER_LABEL} 数据持久化：图纸版本/发布版/凭据列表/审计均在`,
    afterHealth.driver === DRIVER &&
      afterA.version === 2 && afterA.currentVersion === 2 && afterA.releaseVersion === 2 &&
      JSON.stringify(afterCreds) === JSON.stringify(['plc']) &&
      afterAudit.total === totalAuditBefore &&
      afterARelease.data?.datasources?.length === 1,
    `v=${afterA.version}, rel=${afterA.releaseVersion}, creds=${JSON.stringify(afterCreds)}, audit=${afterAudit.total}/${totalAuditBefore}`);

  // 重启后同密钥仍可解密凭据
  const afterCredVal = (await api(`/api/credentials/${a.id}/plc`)).body;
  check('重启后加密凭据仍可解密',
    afterHealth.credentials === 'encrypted' && afterCredVal.credentials?.password === 'e2e-secret-pw',
    `credentials=${afterHealth.credentials}, password=${afterCredVal.credentials?.password === 'e2e-secret-pw' ? 'ok' : 'missing'}`);

  // 6. 删除图纸清理全部凭据
  const del = await api(`/api/drawings/${a.id}`, { method: 'DELETE', headers: { 'X-Actor': 'ops-a' } });
  const afterDelCred = await api(`/api/credentials/${a.id}`);
  const auditAfterDel = (await api(`/api/audit?drawingId=${a.id}&action=drawing.delete`)).body;
  check('删除图纸清理全部凭据并记录审计',
    del.status === 200 && del.body.deleted === true && del.body.removedCredentials === 1 &&
      afterDelCred.status === 404 && auditAfterDel.items.length === 1,
    `removed=${del.body.removedCredentials}, credStatus=${afterDelCred.status}, audit=${auditAfterDel.items.length}`);

  report.passed = true;
} catch (err) {
  report.passed = false;
  report.errors.push(String(err?.stack || err));
  console.error('[STORE] ERROR', err);
} finally {
  await stopBackend();
  await new Promise((r) => setTimeout(r, 200));
  fs.rmSync(TMP, { recursive: true, force: true });
  report.finishedAt = new Date().toISOString();
  writeReport(REPORT_NAME, report);
  const passed = report.checks.filter((c) => c.ok).length;
  console.log(`[STORE] Summary: ${passed}/${report.checks.length} passed`);
  process.exit(report.passed ? 0 : 1);
}
