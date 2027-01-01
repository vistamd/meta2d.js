import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createServer, start } from '../server.mjs';
import { PostgresStore } from '../lib/postgres-store.mjs';

/**
 * PostgreSQL 驱动单元测试。
 * 需要真实 PostgreSQL：设置 TEST_DATABASE_URL 或 DATABASE_URL，
 * 例如 TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/diagram_flow
 * 未设置时自动跳过（不阻断 file/sqlite 驱动的测试）。
 * 每次运行使用独立随机 schema，结束后 DROP SCHEMA ... CASCADE，不污染目标库。
 */
const PG_URL = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || '';
const skip = PG_URL ? false : '未设置 TEST_DATABASE_URL / DATABASE_URL，跳过 PostgreSQL 测试';

function randomSchema(tag) {
  return `df_test_${tag}_${crypto.randomBytes(3).toString('hex')}`;
}

async function dropSchema(store, schema) {
  try {
    await store.pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  } catch {
    // 清理失败不掩盖断言错误
  }
}

function sampleDrawing(password = 'pg-secret-pw') {
  return {
    name: '换热站监控',
    version: '2.0.1',
    datasources: [
      {
        id: 'plc',
        name: 'EMQX',
        type: 'MQTT',
        connectConfig: {
          url: 'wss://emqx.local:8084/mqtt',
          topics: 'heating/data/station/#',
          options: { clientId: 'meta2d-hmi', username: 'hmi_user', password, reconnectPeriod: 1000 },
        },
        dataPoints: [{ key: 'TE101', name: '一次供水温度', type: 'float' }],
      },
    ],
    pens: [{ id: 'T101', text: '---' }],
  };
}

const jsonInit = (body, headers = {}) => ({
  headers: { 'Content-Type': 'application/json', ...headers },
  body: JSON.stringify(body),
});

async function withPgServer(fn, tag = 'srv') {
  const schema = randomSchema(tag);
  const store = new PostgresStore({ databaseUrl: PG_URL, schema });
  await store.init();
  const server = createServer({ store });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn({ base, store, schema });
  } finally {
    await new Promise((r) => server.close(r));
    await dropSchema(store, schema);
    await store.close();
  }
}

test('PostgreSQL 驱动：健康检查、创建脱敏、凭据、版本/乐观锁/发布', { skip }, async () => {
  await withPgServer(async ({ base, store, schema }) => {
    const health = await (await fetch(`${base}/api/health`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.driver, 'postgres');
    assert.equal(store.schema, schema);

    const created = await (await fetch(`${base}/api/drawings`, {
      method: 'POST', ...jsonInit({ name: 'PG 图纸', data: sampleDrawing() }),
    })).json();
    assert.equal(created.version, 1);
    assert.equal(created.strippedFields, 2);

    const got = await (await fetch(`${base}/api/drawings/${created.id}`)).json();
    assert.equal(got.data.name, '换热站监控');
    assert.ok(!JSON.stringify(got.data).includes('pg-secret-pw'));
    assert.equal(got.site, 'default');
    assert.equal(typeof got.createdAt, 'number');

    await fetch(`${base}/api/credentials/${created.id}/plc`, {
      method: 'PUT', ...jsonInit({ credentials: { username: 'hmi_user', password: 'pg-secret-pw' } }),
    });
    const cred = await (await fetch(`${base}/api/credentials/${created.id}/plc`)).json();
    assert.equal(cred.credentials.password, 'pg-secret-pw');
    const credIds = await (await fetch(`${base}/api/credentials/${created.id}`)).json();
    assert.deepEqual(credIds.dsIds, ['plc']);

    const conflict = await fetch(`${base}/api/drawings/${created.id}`, {
      method: 'PUT', ...jsonInit({ data: sampleDrawing('x'), baseVersion: 99 }),
    });
    assert.equal(conflict.status, 409);

    const u = await (await fetch(`${base}/api/drawings/${created.id}`, {
      method: 'PUT', ...jsonInit({ data: { ...sampleDrawing('x'), name: 'v2' }, baseVersion: 1 }),
    })).json();
    assert.equal(u.version, 2);
    assert.equal(u.name, 'v2');

    const rel = await fetch(`${base}/api/drawings/${created.id}/release`, {
      method: 'POST', ...jsonInit({ version: 1 }),
    });
    assert.equal(rel.status, 200);

    const released = await (await fetch(`${base}/api/drawings/${created.id}?release=1`)).json();
    assert.equal(released.version, 1);
    assert.equal(released.data.name, '换热站监控');

    const meta = await (await fetch(`${base}/api/drawings/${created.id}/meta`)).json();
    assert.equal(meta.currentVersion, 2);
    assert.equal(meta.releaseVersion, 1);
    assert.equal(typeof meta.releasedAt, 'number');
    assert.equal(meta.data, undefined);

    const versions = await (await fetch(`${base}/api/drawings/${created.id}/versions`)).json();
    assert.equal(versions.versions.length, 2);
    assert.equal(versions.versions[0].version, 1);
    assert.equal(typeof versions.versions[0].createdAt, 'number');

    const missing = await fetch(`${base}/api/drawings/notexist123`);
    assert.equal(missing.status, 404);
  });
});

test('PostgreSQL 驱动：多站点隔离、审计日志与凭据清理', { skip }, async () => {
  await withPgServer(async ({ base }) => {
    const a = await (await fetch(`${base}/api/drawings`, {
      method: 'POST', ...jsonInit({ name: 'A 站', site: 'station-a', data: sampleDrawing() }, { 'X-Actor': 'alice' }),
    })).json();
    const b = await (await fetch(`${base}/api/drawings`, {
      method: 'POST', ...jsonInit({ name: 'B 站', site: 'station-b', data: sampleDrawing() }, { 'X-Actor': 'alice' }),
    })).json();

    const listA = await (await fetch(`${base}/api/drawings?site=station-a`)).json();
    assert.deepEqual(listA.items.map((i) => i.id), [a.id]);
    const sites = await (await fetch(`${base}/api/sites`)).json();
    assert.deepEqual(sites.items.map((s) => [s.id, s.drawings]), [['station-a', 1], ['station-b', 1]]);
    assert.equal((await fetch(`${base}/api/drawings/${a.id}?site=station-b`)).status, 404);
    assert.equal((await fetch(`${base}/api/drawings/${a.id}`, {
      method: 'DELETE', headers: { 'X-Site': 'station-b' },
    })).status, 404);

    const twoDs = sampleDrawing();
    twoDs.datasources.push({
      id: 'plc2',
      name: '备用',
      type: 'MQTT',
      connectConfig: { url: 'ws://plc2.local/mqtt', topics: 'backup/#', options: { clientId: 'c2' } },
      dataPoints: [],
    });
    const c = await (await fetch(`${base}/api/drawings`, {
      method: 'POST', ...jsonInit({ name: 'cleanup', site: 'station-a', data: twoDs }, { 'X-Actor': 'bob' }),
    })).json();
    await fetch(`${base}/api/credentials/${c.id}/plc`, { method: 'PUT', ...jsonInit({ credentials: { password: 'p1' } }, { 'X-Actor': 'bob' }) });
    await fetch(`${base}/api/credentials/${c.id}/plc2`, { method: 'PUT', ...jsonInit({ credentials: { password: 'p2' } }, { 'X-Actor': 'bob' }) });
    await fetch(`${base}/api/drawings/${c.id}/release`, { method: 'POST', ...jsonInit({ version: 1 }, { 'X-Actor': 'bob' }) });

    const u = await (await fetch(`${base}/api/drawings/${c.id}`, {
      method: 'PUT', ...jsonInit({ data: sampleDrawing(), baseVersion: 1 }, { 'X-Actor': 'bob' }),
    })).json();
    assert.deepEqual(u.prunedCredentials, []);
    assert.deepEqual((await (await fetch(`${base}/api/credentials/${c.id}`)).json()).dsIds, ['plc', 'plc2']);

    const rel2 = await (await fetch(`${base}/api/drawings/${c.id}/release`, {
      method: 'POST', ...jsonInit({}, { 'X-Actor': 'bob' }),
    })).json();
    assert.deepEqual(rel2.prunedCredentials, ['plc2']);
    assert.deepEqual((await (await fetch(`${base}/api/credentials/${c.id}`)).json()).dsIds, ['plc']);

    const audit = await (await fetch(`${base}/api/audit?drawingId=${c.id}`)).json();
    const actions = audit.items.map((i) => i.action);
    assert.ok(actions.includes('drawing.create'));
    assert.ok(actions.includes('credentials.save'));
    assert.ok(actions.includes('drawing.release'));
    assert.ok(!JSON.stringify(audit).includes('p1'), '审计不记录凭据值');
    assert.equal(audit.items[0].action, 'drawing.release');
    assert.equal(audit.items[0].actor, 'bob');
    assert.equal(audit.items[0].site, 'station-a');
    assert.equal(typeof audit.items[0].id, 'number');
    assert.equal(typeof audit.items[0].ts, 'number');
    const bySite = await (await fetch(`${base}/api/audit?site=station-a`)).json();
    assert.equal(bySite.items.every((i) => i.site === 'station-a'), true);
    const byAction = await (await fetch(`${base}/api/audit?action=credentials.save`)).json();
    assert.equal(byAction.items.length, 2);
    assert.equal(bySite.total, bySite.items.length);
  });
});

test('PostgreSQL 驱动：同图 6 并发写入仅 1 个成功，版本只递增一次', { skip }, async () => {
  await withPgServer(async ({ base }) => {
    const c = await (await fetch(`${base}/api/drawings`, {
      method: 'POST', ...jsonInit({ name: 'race', data: sampleDrawing() }),
    })).json();
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        fetch(`${base}/api/drawings/${c.id}`, {
          method: 'PUT', ...jsonInit({ data: { ...sampleDrawing(), name: `race-${i}` }, baseVersion: 1 }),
        }).then(async (r) => ({ status: r.status, body: await r.json() }))
      )
    );
    assert.equal(results.filter((r) => r.status === 200).length, 1);
    assert.equal(results.filter((r) => r.status === 409).length, 5);
    const meta = await (await fetch(`${base}/api/drawings/${c.id}/meta`)).json();
    assert.equal(meta.currentVersion, 2);
  }, 'race');
});

test('PostgreSQL 驱动：跨实例持久化（新连接/新实例仍可读取），删除图纸清理凭据', { skip }, async () => {
  const schema = randomSchema('persist');
  const store1 = new PostgresStore({ databaseUrl: PG_URL, schema });
  let created;
  try {
    await store1.init();
    created = await store1.create('持久化', sampleDrawing(), '', 'station-a');
    const u = await store1.update(created.id, { ...sampleDrawing(), name: '持久化 v2' }, 1, 'note');
    assert.equal(u.version, 2);
    await store1.release(created.id, 2);
    await store1.saveCredentials(created.id, 'plc', { password: 'pw' });
    await store1.addAudit({ site: 'station-a', drawingId: created.id, action: 'drawing.create', actor: 'tester', detail: { version: 1 } });
  } finally {
    await store1.close();
  }

  const store2 = new PostgresStore({ databaseUrl: PG_URL, schema });
  try {
    await store2.init();
    const got = await store2.get(created.id);
    assert.equal(got.name, '持久化 v2');
    assert.equal(got.currentVersion, 2);
    assert.equal(got.releaseVersion, 2);
    assert.equal(got.data.name, '持久化 v2');
    assert.equal((await store2.getCredentials(created.id, 'plc')).password, 'pw');
    const audit = await store2.listAudit({ drawingId: created.id });
    assert.equal(audit.items.length, 1);
    assert.equal(audit.items[0].actor, 'tester');
    assert.deepEqual(audit.items[0].detail, { version: 1 });
    assert.equal((await store2.list({ site: 'station-a' })).length, 1);
    const removed = await store2.remove(created.id);
    assert.equal(removed.removedCredentials, 1);
    assert.equal(await store2.getCredentials(created.id, 'plc'), null);
  } finally {
    await dropSchema(store2, schema);
    await store2.close();
  }
});

test('createServer / start 支持按 STORE_DRIVER=postgres 直接创建存储（无外部 store）', { skip }, async () => {
  const schema = randomSchema('drv');
  const started = await start({ driver: 'postgres', databaseUrl: PG_URL, schema, host: '127.0.0.1', port: 0 });
  const port = started.server.address().port;
  const base = `http://127.0.0.1:${port}`;
  try {
    const health = await (await fetch(`${base}/api/health`)).json();
    assert.equal(health.driver, 'postgres');
    const created = await (await fetch(`${base}/api/drawings`, {
      method: 'POST', ...jsonInit({ name: 'driver', data: sampleDrawing() }),
    })).json();
    assert.equal(created.version, 1);
  } finally {
    await new Promise((r) => started.server.close(r));
    await dropSchema(started.store, schema);
    await started.store.close();
  }
});

test('PostgreSQL 驱动：凭据静态加密、旧明文自动迁移与重启解密', { skip }, async () => {
  const schema = randomSchema('crypt');
  const KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  const plain = new PostgresStore({ databaseUrl: PG_URL, schema, cipher: null });
  let created;
  try {
    await plain.init();
    created = await plain.create('加密图纸', sampleDrawing('pg-plain-pw'));
    await plain.saveCredentials(created.id, 'plc', { username: 'hmi_user', password: 'pg-plain-pw' });
    const raw = await plain.pool.query(
      'SELECT data FROM credentials WHERE drawing_id = $1 AND ds_id = $2',
      [created.id, 'plc']
    );
    assert.equal(typeof raw.rows[0].data, 'object', '未配置密钥时保持原明文 JSONB 格式');
    assert.equal(raw.rows[0].data.password, 'pg-plain-pw');
  } finally {
    await plain.close();
  }

  // 配置密钥后首次启动：旧明文行自动迁移为密文 JSONB 字符串
  const encrypted = new PostgresStore({ databaseUrl: PG_URL, schema, credentialKey: KEY });
  try {
    await encrypted.init();
    assert.equal(encrypted.credentialsEncrypted, true);
    assert.equal(encrypted.migratedCredentials, 1);
    const raw = await encrypted.pool.query(
      'SELECT data::text AS t, jsonb_typeof(data) AS kind FROM credentials WHERE drawing_id = $1 AND ds_id = $2',
      [created.id, 'plc']
    );
    assert.equal(raw.rows[0].kind, 'string');
    assert.ok(raw.rows[0].t.startsWith('"enc:v1:'));
    assert.ok(!raw.rows[0].t.includes('pg-plain-pw'));
    assert.deepEqual(await encrypted.getCredentials(created.id, 'plc'), {
      username: 'hmi_user',
      password: 'pg-plain-pw',
    });
  } finally {
    await encrypted.close();
  }

  // 重启：同密钥解密正常，不重复迁移；新写入凭据为密文
  const reopened = new PostgresStore({ databaseUrl: PG_URL, schema, credentialKey: KEY });
  try {
    await reopened.init();
    assert.equal(reopened.migratedCredentials, 0);
    assert.deepEqual(await reopened.getCredentials(created.id, 'plc'), {
      username: 'hmi_user',
      password: 'pg-plain-pw',
    });
    await reopened.saveCredentials(created.id, 'plc2', { token: 'pg-new-token' });
    const raw = await reopened.pool.query(
      'SELECT data, jsonb_typeof(data) AS kind FROM credentials WHERE drawing_id = $1 AND ds_id = $2',
      [created.id, 'plc2']
    );
    assert.equal(raw.rows[0].kind, 'string');
    assert.ok(String(raw.rows[0].data).startsWith('enc:v1:'));
    assert.ok(!JSON.stringify(raw.rows[0].data).includes('pg-new-token'));
  } finally {
    await reopened.close();
  }

  // 无密钥实例：health 显示 plaintext；读取密文 500 并提示配置，不泄露明文
  const noKey = new PostgresStore({ databaseUrl: PG_URL, schema, cipher: null });
  const server = createServer({ store: noKey });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const health = await (await fetch(`${base}/api/health`)).json();
    assert.equal(health.credentials, 'plaintext');
    const res = await fetch(`${base}/api/credentials/${created.id}/plc`);
    assert.equal(res.status, 500);
    const body = await res.json();
    assert.match(body.error, /CREDENTIAL_KEY/);
    assert.ok(!body.error.includes('pg-plain-pw'));
  } finally {
    await new Promise((r) => server.close(r));
    await dropSchema(noKey, schema);
    await noKey.close();
  }
});
