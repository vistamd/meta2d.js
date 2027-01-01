import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../server.mjs';
import { SqliteStore } from '../lib/sqlite-store.mjs';

function sampleDrawing(password = 'sqlite-secret-pw') {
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

async function withSqliteServer(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'df-sqlite-test-'));
  const store = new SqliteStore(dir);
  const server = createServer({ store });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn({ base, store, dir });
  } finally {
    await new Promise((r) => server.close(r));
    store.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test('SQLite 驱动：健康检查、创建脱敏、凭据、版本/乐观锁/发布', async () => {
  await withSqliteServer(async ({ base }) => {
    const health = await (await fetch(`${base}/api/health`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.driver, 'sqlite');

    const created = await (await fetch(`${base}/api/drawings`, {
      method: 'POST', ...jsonInit({ name: 'SQLite 图纸', data: sampleDrawing() }),
    })).json();
    assert.equal(created.version, 1);
    assert.equal(created.strippedFields, 2);

    const got = await (await fetch(`${base}/api/drawings/${created.id}`)).json();
    assert.equal(got.data.name, '换热站监控');
    assert.ok(!JSON.stringify(got.data).includes('sqlite-secret-pw'));
    assert.equal(got.site, 'default');

    await fetch(`${base}/api/credentials/${created.id}/plc`, {
      method: 'PUT', ...jsonInit({ credentials: { username: 'hmi_user', password: 'sqlite-secret-pw' } }),
    });
    const cred = await (await fetch(`${base}/api/credentials/${created.id}/plc`)).json();
    assert.equal(cred.credentials.password, 'sqlite-secret-pw');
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
  });
});

test('SQLite 驱动：多站点隔离、审计日志与凭据清理', async () => {
  await withSqliteServer(async ({ base }) => {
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

    // 凭据清理：v1 含 plc + plc2，发布 v1；v2 只留 plc（保留 plc2 凭据）；发布 v2 后清理 plc2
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
    assert.ok(!JSON.stringify(audit).includes('"p1"'), '审计不记录凭据值');
    assert.equal(audit.items[0].action, 'drawing.release');
    assert.equal(audit.items[0].actor, 'bob');
    assert.equal(audit.items[0].site, 'station-a');
    const bySite = await (await fetch(`${base}/api/audit?site=station-a`)).json();
    assert.equal(bySite.items.every((i) => i.site === 'station-a'), true);
    const byAction = await (await fetch(`${base}/api/audit?action=credentials.save`)).json();
    assert.equal(byAction.items.length, 2);
  });
});

test('SQLite 驱动：同图 6 并发写入仅 1 个成功，版本只递增一次', async () => {
  await withSqliteServer(async ({ base }) => {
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
  });
});

test('SQLite 驱动：文件落盘，重启后图纸、版本、凭据、审计仍在', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'df-sqlite-restart-'));
  try {
    const store1 = new SqliteStore(dir);
    await store1.init();
    const created = await store1.create('持久化', sampleDrawing(), '', 'station-a');
    await store1.update(created.id, { ...sampleDrawing(), name: '持久化 v2' }, 1, 'note');
    await store1.release(created.id, 2);
    await store1.saveCredentials(created.id, 'plc', { password: 'pw' });
    await store1.addAudit({ site: 'station-a', drawingId: created.id, action: 'drawing.create', actor: 'tester', detail: { version: 1 } });
    store1.close();

    const store2 = new SqliteStore(dir);
    try {
      const got = await store2.get(created.id);
      assert.equal(got.name, '持久化 v2');
      assert.equal(got.currentVersion, 2);
      assert.equal(got.releaseVersion, 2);
      assert.equal(got.data.name, '持久化 v2');
      assert.equal((await store2.getCredentials(created.id, 'plc')).password, 'pw');
      const audit = await store2.listAudit({ drawingId: created.id });
      assert.equal(audit.items.length, 1);
      assert.equal(audit.items[0].actor, 'tester');
      assert.equal((await store2.list({ site: 'station-a' })).length, 1);
      // 删除图纸时清理凭据
      const removed = await store2.remove(created.id);
      assert.equal(removed.removedCredentials, 1);
      assert.equal(await store2.getCredentials(created.id, 'plc'), null);
    } finally {
      store2.close();
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('createServer 支持按 STORE_DRIVER=sqlite 直接创建存储（无外部 store）', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'df-sqlite-driver-'));
  const server = createServer({ driver: 'sqlite', dataDir: dir });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const health = await (await fetch(`${base}/api/health`)).json();
    assert.equal(health.driver, 'sqlite');
    const created = await (await fetch(`${base}/api/drawings`, {
      method: 'POST', ...jsonInit({ name: 'driver', data: sampleDrawing() }),
    })).json();
    assert.equal(created.version, 1);
  } finally {
    await new Promise((r) => server.close(r));
    // server 内部创建的 store 未暴露 close；删除目录在 Windows 上可能因 WAL 占用失败，忽略后置清理
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});
