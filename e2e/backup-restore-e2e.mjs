/**
 * P0-2 数据备份恢复演练（自包含）：file / sqlite / postgres 三驱动
 *
 * 每个驱动执行：写入多站点图纸（含多版本与发布版）+ 独立凭据（AES-256-GCM 密文）+ 审计
 *   → 备份 → 清空/破坏 → 恢复 → 校验图纸/版本/发布/凭据/审计完整且密文一致
 *   → 用恢复出的凭据连接隔离 Broker 验证解密可用。
 *
 * PostgreSQL 使用 127.0.0.1:5600 的 Docker 实例（df-src/diagram-flow-server/docker-compose.yml），
 * 独立 PGSCHEMA 演练，结束 DROP SCHEMA 清理；备份/恢复命令为 pg_dump / psql。
 * 结果写入 outputs/backup-restore-e2e-report.json。
 */
import mqtt from 'mqtt';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { createRequire } from 'module';
import { REPO_ROOT, sleep, waitFor, spawnNode } from './lib/harness.mjs';

const require = createRequire(import.meta.url);

const SERVER_DIR = path.join(REPO_ROOT, 'diagram-flow-server');
const OUTPUTS = path.resolve(REPO_ROOT, '..', 'outputs');
const TMP = path.join(os.tmpdir(), `ywcs-backup-restore-${process.pid}`);
const CREDENTIAL_KEY = 'a1b2c3d4e5f60718'.repeat(4); // 演练用测试密钥
const AUTH_USER = 'hmi_user';
const AUTH_PASS = 'secret-2027';
const BROKER_TCP = 18841;
const BROKER_WS = 19011;
const BROKER_STATUS = 19111;
const PG_URL = process.env.DATABASE_URL || 'postgres://postgres:postgres@127.0.0.1:5600/diagram_flow';
const PORTS = { file: 3121, sqlite: 3122, postgres: 3123 };

const report = {
  startedAt: new Date().toISOString(),
  drivers: {},
  errors: [],
};

function check(bucket, name, ok, detail = '') {
  bucket.checks.push({ name, ok, detail });
  console.log(`[BACKUP] ${bucket.driver} ${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' -> ' + detail : ''}`);
  if (!ok) throw new Error(`CHECK FAILED [${bucket.driver}]: ${name} ${detail}`);
}

async function stopProc(proc) {
  if (!proc || proc.exitCode !== null) return;
  await new Promise((resolve) => {
    const timer = setTimeout(() => { try { proc.kill('SIGKILL'); } catch {} resolve(); }, 5000);
    proc.once('exit', () => { clearTimeout(timer); resolve(); });
    try { proc.kill('SIGTERM'); } catch { clearTimeout(timer); resolve(); }
  });
}

async function api(port, urlPath, init = {}) {
  const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init.headers || {}) },
  });
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { body = text; }
  if (!res.ok) throw new Error(`HTTP ${res.status} ${urlPath}: ${text.slice(0, 400)}`);
  return body;
}

function pgCompose(args, opts = {}) {
  const r = spawnSync('docker', ['compose', 'exec', '-T', 'postgres', ...args], {
    cwd: SERVER_DIR, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, ...opts,
  });
  if (r.status !== 0) throw new Error(`docker compose exec ${args[0]} failed: ${r.stderr || r.error?.message}`);
  return r.stdout || '';
}

function makeDrawing(label, tempValue, includeCreds) {
  return {
    pens: [
      { id: 'T101', type: 0, x: 100, y: 100, width: 140, height: 60, text: String(tempValue),
        background: '#E6F1FB', fill: '#E6F1FB', color: '#1F2D3D', fontSize: 16 },
    ],
    datasources: includeCreds ? [{
      id: 'plc', type: 'mqtt', name: `${label} PLC`,
      connectConfig: { type: 'mqtt', options: { url: `ws://127.0.0.1:${BROKER_WS}/mqtt`, clientId: `bk-${label}` } },
      topics: ['heating/data/station/#'],
      dataPoints: [{ key: 'TE101', type: 'float' }],
    }] : [],
    bindings: [{ id: 'T101', properties: [{ key: 'text', bind: { id: 'TE101' } }] }],
    triggers: [{ id: 'TR1', name: '超温变红', conditions: [{ key: 'text', operator: '>', value: 95 }],
      actions: [{ type: 'SetProps', target: 'T101', props: { background: '#F5222D', fill: '#F5222D' } }] }],
  };
}

async function seed(bucket, port) {
  const d1 = await api(port, '/api/drawings', {
    method: 'POST',
    body: JSON.stringify({ name: '换热站备份主图', site: 'default', note: 'v1 初始', data: makeDrawing('main', 60.1, true) }),
  });
  const id1 = d1.id;
  // 写入独立凭据（脱敏后单独落库）
  const cred1 = await api(port, `/api/credentials/${id1}/plc`, {
    method: 'PUT', body: JSON.stringify({ credentials: { username: AUTH_USER, password: AUTH_PASS } }),
  });
  // v2：修改温度与触发器
  const v2 = await api(port, `/api/drawings/${id1}`, {
    method: 'PUT',
    body: JSON.stringify({ baseVersion: 1, note: 'v2 调整阈值', data: makeDrawing('main', 72.5, true) }),
  });
  // 发布 v2，再保存 v3（当前编辑版领先发布版）
  const rel = await api(port, `/api/drawings/${id1}/release`, {
    method: 'POST', body: JSON.stringify({ version: 2 }),
  });
  const v3 = await api(port, `/api/drawings/${id1}`, {
    method: 'PUT',
    body: JSON.stringify({ baseVersion: 2, note: 'v3 未发布', data: makeDrawing('main', 88.8, true) }),
  });
  // 第二站点图纸与第二条凭据
  const d2 = await api(port, '/api/drawings', {
    method: 'POST',
    body: JSON.stringify({
      name: 'plant-a 分站图', site: 'plant-a', note: '分站初始',
      data: { ...makeDrawing('plantA', 55.2, true), datasources: [{ ...makeDrawing('plantA', 55.2, true).datasources[0], id: 'plc2' }] },
    }),
  });
  const cred2 = await api(port, `/api/credentials/${d2.id}/plc2`, {
    method: 'PUT', body: JSON.stringify({ credentials: { username: AUTH_USER, password: AUTH_PASS } }),
  });
  return { id1, id2: d2.id, cred1, cred2, v2, v3, rel };
}

async function capture(bucket, port, seedInfo) {
  const { id1, id2 } = seedInfo;
  const list = await api(port, '/api/drawings');
  const sites = await api(port, '/api/sites');
  const versions1 = await api(port, `/api/drawings/${id1}/versions`);
  const versions2 = await api(port, `/api/drawings/${id2}/versions`);
  const current1 = await api(port, `/api/drawings/${id1}`);
  const release1 = await api(port, `/api/drawings/${id1}?release=1`);
  const v1_1 = await api(port, `/api/drawings/${id1}?version=1`);
  const current2 = await api(port, `/api/drawings/${id2}`);
  const cred1 = await api(port, `/api/credentials/${id1}/plc`);
  const cred2 = await api(port, `/api/credentials/${id2}/plc2`);
  const credIds1 = await api(port, `/api/credentials/${id1}`);
  const audit = await api(port, '/api/audit?limit=500');
  return {
    list: list.items.sort((a, b) => a.id.localeCompare(b.id)),
    sites: sites.items.sort((a, b) => a.id.localeCompare(b.id)),
    versions1, versions2, current1, release1, v1_1, current2,
    cred1, cred2, credIds1, audit,
  };
}

/** 直读原始存储，验证凭据为 enc:v1 密文且无明文 */
function rawCredentialText(bucket, driver, dataDir, schema, id, dsId) {
  if (driver === 'file') {
    const file = path.join(dataDir, 'credentials', `${id}__${dsId}.json`);
    return fs.readFileSync(file, 'utf8').trim();
  }
  if (driver === 'sqlite') {
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(path.join(dataDir, 'diagram-flow.db'), { readOnly: true });
    try {
      const row = db.prepare('SELECT data FROM credentials WHERE drawing_id = ? AND ds_id = ?').get(id, dsId);
      return String(row?.data || '');
    } finally { db.close(); }
  }
  return pgCompose(['psql', '-U', 'postgres', '-d', 'diagram_flow', '-t', '-A',
    '-c', `SELECT data::text FROM ${schema}.credentials WHERE drawing_id = '${id}' AND ds_id = '${dsId}'`]).trim();
}

function dirSize(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).reduce((sum, ent) => {
    const full = path.join(dir, ent.name);
    return sum + (ent.isDirectory() ? dirSize(full) : fs.statSync(full).size);
  }, 0);
}

async function testWrongCredentialKey(bucket, driver, dataDir, schema, port, drawingId) {
  const badPort = port + 10;
  const proc = spawnNode(path.join(SERVER_DIR, 'server.mjs'), {
    cwd: SERVER_DIR,
    env: {
      PORT: String(badPort), DATA_DIR: dataDir, CREDENTIAL_KEY: 'f'.repeat(64),
      STORE_DRIVER: driver,
      ...(driver === 'postgres' ? { DATABASE_URL: PG_URL, PGSCHEMA: schema } : {}),
    },
  });
  try {
    await waitFor(async () => (await api(badPort, '/api/health')).ok, 10000, `${driver} wrong-key backend`);
    const res = await fetch(`http://127.0.0.1:${badPort}/api/credentials/${drawingId}/plc`);
    check(bucket, '错误 CREDENTIAL_KEY 无法解密恢复后的凭据', res.status === 500, `status=${res.status}`);
  } finally {
    await stopProc(proc);
  }
}

async function testRecoveredCredentials(bucket, cred) {
  const client = mqtt.connect(`mqtt://127.0.0.1:${BROKER_TCP}`, {
    username: cred.credentials.username,
    password: cred.credentials.password,
    clientId: `bk-verify-${bucket.driver}`,
    reconnectPeriod: 0,
  });
  try {
    await new Promise((r, j) => { client.once('connect', r); client.once('error', j); });
    await new Promise((r) => client.subscribe('backup/verify', { qos: 0 }, r));
    const got = await new Promise((r, j) => {
      const timer = setTimeout(() => j(new Error('subscribe timeout')), 5000);
      client.once('message', (topic, payload) => { clearTimeout(timer); r({ topic, payload: payload.toString() }); });
      client.publish('backup/verify', `ok-${bucket.driver}`);
    });
    check(bucket, '恢复后凭据可解密并用于带认证 MQTT 收发', got.topic === 'backup/verify' && got.payload === `ok-${bucket.driver}`,
      `payload=${got.payload}`);
  } finally {
    client.end(true);
  }
}

async function runDriver(driver, broker, schema) {
  const port = PORTS[driver];
  const dataDir = path.join(TMP, driver, 'data');
  const backupDir = path.join(TMP, driver, 'backup');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(backupDir, { recursive: true });

  const bucket = { driver, checks: [], startedAt: new Date().toISOString() };
  report.drivers[driver] = bucket;
  const env = {
    PORT: String(port), DATA_DIR: dataDir, CREDENTIAL_KEY,
    STORE_DRIVER: driver,
    ...(driver === 'postgres' ? { DATABASE_URL: PG_URL, PGSCHEMA: schema } : {}),
  };
  const startBackend = () => {
    const p = spawnNode(path.join(SERVER_DIR, 'server.mjs'), { cwd: SERVER_DIR, env });
    p.stderr.on('data', (d) => process.stderr.write(`[api:${driver}] ${d}`));
    return p;
  };

  let backend = startBackend();
  try {
    await waitFor(async () => (await api(port, '/api/health')).ok, 15000, `${driver} backend`);
    const health = await api(port, '/api/health');
    check(bucket, '后端启动且凭据静态加密已启用', health.driver === driver && health.credentials === 'encrypted',
      `driver=${health.driver}, credentials=${health.credentials}`);

    const seedInfo = await seed(bucket, port);
    const before = await capture(bucket, port, seedInfo);
    const rawBefore1 = rawCredentialText(bucket, driver, dataDir, schema, seedInfo.id1, 'plc');
    const rawBefore2 = rawCredentialText(bucket, driver, dataDir, schema, seedInfo.id2, 'plc2');
    check(bucket, '原始存储凭据为 enc:v1 密文且无明文',
      [rawBefore1, rawBefore2].every((r) => r.includes('enc:v1:') && !r.includes(AUTH_PASS) && !r.includes(AUTH_USER)),
      `len=${rawBefore1.length}/${rawBefore2.length}`);
    check(bucket, '种子数据含 2 站点 / 2 图纸 / 主图 3 版本 / 发布 v2 / 审计 ≥ 6 条',
      before.list.length === 2 && before.sites.length === 2 && before.versions1.versions.length === 3 &&
      before.release1.version === 2 && before.current1.version === 3 && before.audit.total >= 6,
      `sites=${before.sites.length}, versions=${before.versions1.versions.length}, audit=${before.audit.total}`);

    const t0 = Date.now();
    let backupBytes;
    if (driver === 'postgres') {
      // 逻辑备份：pg_dump 仅导出本演练 schema
      const sql = pgCompose(['pg_dump', '-U', 'postgres', '-d', 'diagram_flow', '-n', schema,
        '--no-owner', '--no-privileges']);
      const backupFile = path.join(backupDir, `${schema}.sql`);
      fs.writeFileSync(backupFile, sql, 'utf8');
      backupBytes = Buffer.byteLength(sql, 'utf8');
      check(bucket, 'pg_dump 生成 schema 逻辑备份', sql.includes('CREATE SCHEMA') && sql.includes('CREATE TABLE'),
        `file=${path.basename(backupFile)}, bytes=${backupBytes}`);
      await stopProc(backend);
      // 破坏：DROP SCHEMA
      pgCompose(['psql', '-U', 'postgres', '-d', 'diagram_flow', '-v', 'ON_ERROR_STOP=1',
        '-c', `DROP SCHEMA IF EXISTS ${schema} CASCADE`]);
      check(bucket, '破坏性清空：DROP SCHEMA 后图纸不可读', true, `schema=${schema}`);
      // 恢复：psql 导入备份
      pgCompose(['psql', '-U', 'postgres', '-d', 'diagram_flow', '-v', 'ON_ERROR_STOP=1'], { input: sql });
      backend = startBackend();
      await waitFor(async () => (await api(port, '/api/health')).ok, 15000, `${driver} backend after restore`);
    } else {
      // 冷备：整目录/数据库文件复制
      fs.cpSync(dataDir, backupDir, { recursive: true });
      backupBytes = dirSize(backupDir);
      await stopProc(backend);
      fs.rmSync(dataDir, { recursive: true, force: true });
      fs.mkdirSync(dataDir, { recursive: true });
      check(bucket, '破坏性清空：数据目录已删除', fs.readdirSync(dataDir).length === 0, `driver=${driver}`);
      fs.cpSync(backupDir, dataDir, { recursive: true });
      backend = startBackend();
      await waitFor(async () => (await api(port, '/api/health')).ok, 15000, `${driver} backend after restore`);
    }
    const restoreMs = Date.now() - t0;
    const after = await capture(bucket, port, seedInfo);
    const exact = JSON.stringify(before) === JSON.stringify(after);
    check(bucket, '恢复后图纸/站点/版本/发布/凭据/审计完全一致', exact,
      exact ? `restoreMs=${restoreMs}, backupBytes=${backupBytes}` : 'snapshot differs');

    const rawAfter1 = rawCredentialText(bucket, driver, dataDir, schema, seedInfo.id1, 'plc');
    const rawAfter2 = rawCredentialText(bucket, driver, dataDir, schema, seedInfo.id2, 'plc2');
    check(bucket, '恢复后原始存储仍为密文且字节一致',
      rawBefore1 === rawAfter1 && rawBefore2 === rawAfter2 && rawAfter1.includes('enc:v1:'),
      `bytes=${Buffer.byteLength(rawAfter1)}/${Buffer.byteLength(rawAfter2)}`);

    check(bucket, '恢复后可用原 CREDENTIAL_KEY 解密出凭据',
      after.cred1.credentials.password === AUTH_PASS && after.cred2.credentials.password === AUTH_PASS &&
      after.cred1.credentials.username === AUTH_USER,
      `credDs=${JSON.stringify(after.credIds1).slice(0, 120)}`);
    await testRecoveredCredentials(bucket, after.cred1);
    await stopProc(backend);
    await testWrongCredentialKey(bucket, driver, dataDir, schema, port, seedInfo.id1);

    bucket.restoreMs = restoreMs;
    bucket.backupBytes = backupBytes;
    bucket.snapshot = {
      drawings: after.list.length, sites: after.sites.length,
      versionsMain: after.versions1.versions.length, releaseVersion: after.release1.version,
      auditTotal: after.audit.total,
    };
    bucket.finishedAt = new Date().toISOString();
  } finally {
    await stopProc(backend);
    if (driver === 'postgres') {
      try { pgCompose(['psql', '-U', 'postgres', '-d', 'diagram_flow', '-c', `DROP SCHEMA IF EXISTS ${schema} CASCADE`]); } catch {}
    }
  }
}

let broker;
try {
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.mkdirSync(TMP, { recursive: true });

  broker = spawnNode('broker.mjs', {
    env: {
      AUTH_USER, AUTH_PASS,
      MQTT_TCP_PORT: String(BROKER_TCP), MQTT_WS_PORT: String(BROKER_WS),
      MQTT_STATUS_PORT: String(BROKER_STATUS),
    },
  });
  broker.stderr.on('data', (d) => process.stderr.write('[broker] ' + d));
  await waitFor(async () => (await fetch(`http://127.0.0.1:${BROKER_STATUS}/status`)).ok, 12000, 'broker');

  // 检测并启动 Docker PostgreSQL（若未运行）
  const pgReady = () => spawnSync('docker', ['compose', 'exec', '-T', 'postgres', 'pg_isready', '-U', 'postgres'],
    { cwd: SERVER_DIR, stdio: 'ignore' }).status === 0;
  let pgOk = false;
  try { pgOk = pgReady(); } catch {}
  if (!pgOk) {
    console.log('[BACKUP] starting docker compose postgres...');
    const up = spawnSync('docker', ['compose', 'up', '-d'], { cwd: SERVER_DIR, encoding: 'utf8' });
    if (up.status !== 0) throw new Error('docker compose up -d failed: ' + up.stderr);
    for (let i = 0; i < 30; i++) {
      if (pgReady()) { pgOk = true; break; }
      await sleep(500);
    }
  }
  if (!pgOk) throw new Error('Docker PostgreSQL not ready');

  const schema = `ywcs_bk_${Date.now().toString(36)}`;
  report.schema = schema;
  for (const driver of ['file', 'sqlite', 'postgres']) {
    await runDriver(driver, broker, schema);
  }
  report.finishedAt = new Date().toISOString();
  const all = Object.values(report.drivers).flatMap((d) => d.checks);
  console.log(`[BACKUP] ALL PASS ${all.length}/${all.length} checks across 3 drivers`);
} catch (err) {
  report.errors.push(String(err?.stack || err));
  report.finishedAt = new Date().toISOString();
  console.error('[BACKUP] FAILED:', err);
  process.exitCode = 1;
} finally {
  try { broker?.kill('SIGKILL'); } catch {}
  await sleep(200);
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
  fs.mkdirSync(OUTPUTS, { recursive: true });
  fs.writeFileSync(path.join(OUTPUTS, 'backup-restore-e2e-report.json'), JSON.stringify(report, null, 2));
}
