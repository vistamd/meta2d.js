import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../server.mjs';
import { DrawingStore } from '../lib/store.mjs';
import { SqliteStore } from '../lib/sqlite-store.mjs';
import { sanitizeDrawing, extractCredentials, injectCredentials } from '../lib/sanitize.mjs';

function sampleDrawing(password = 'super-secret-123') {
  return {
    name: '换热站监控',
    version: '2.0.1',
    datasources: [{
      id: 'plc',
      name: 'EMQX',
      type: 'MQTT',
      connectConfig: {
        url: 'wss://emqx.local:8084/mqtt',
        topics: 'heating/data/station/#',
        headers: { Authorization: 'Bearer token-abc' },
        options: {
          clientId: 'meta2d-hmi',
          username: 'hmi_user',
          password,
          reconnectPeriod: 1000,
        },
      },
      dataPoints: [{ key: 'TE101', name: '一次供水温度', type: 'float' }],
    }],
    pens: [{ id: 'T101', text: '---' }],
  };
}

async function withServer(fn, options = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'df-store-test-'));
  const store = options.sqlite ? new SqliteStore(dir) : new DrawingStore(dir);
  if (!options.sqlite) await store.init();
  const server = createServer({ store, ...options });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn({ base, store, dir });
  } finally {
    await new Promise((r) => server.close(r));
    store.close?.();
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test('sanitizeDrawing 剥离敏感字段且保留业务配置', () => {
  const { data, removed } = sanitizeDrawing(sampleDrawing());
  const ds = data.datasources[0];
  assert.equal(ds.connectConfig.url, 'wss://emqx.local:8084/mqtt');
  assert.equal(ds.connectConfig.topics, 'heating/data/station/#');
  assert.equal(ds.connectConfig.options.clientId, 'meta2d-hmi');
  assert.equal(ds.connectConfig.options.reconnectPeriod, 1000);
  assert.equal(ds.connectConfig.options.password, undefined);
  assert.equal(ds.connectConfig.options.username, undefined);
  assert.equal(ds.connectConfig.headers.Authorization, undefined);
  assert.equal(removed.length, 3);
  assert.ok(!JSON.stringify(data).includes('super-secret-123'));
  assert.ok(!JSON.stringify(data).includes('token-abc'));
});

test('extractCredentials / injectCredentials 往返', () => {
  const original = sampleDrawing();
  const creds = extractCredentials(original);
  assert.equal(creds.plc.password, 'super-secret-123');
  assert.equal(creds.plc.username, 'hmi_user');
  const clean = sanitizeDrawing(original).data;
  const injected = injectCredentials(clean, creds);
  assert.equal(injected.datasources[0].connectConfig.options.password, 'super-secret-123');
  assert.equal(injected.datasources[0].connectConfig.options.username, 'hmi_user');
});

test('图纸创建、读取默认强制脱敏，凭据独立存储', async () => {
  await withServer(async ({ base }) => {
    const res = await fetch(`${base}/api/drawings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '换热站', data: sampleDrawing() }),
    });
    assert.equal(res.status, 201);
    const created = await res.json();
    assert.equal(created.version, 1);
    assert.equal(created.strippedFields, 3);

    const got = await (await fetch(`${base}/api/drawings/${created.id}`)).json();
    assert.equal(got.data.name, '换热站监控');
    assert.ok(!JSON.stringify(got.data).includes('super-secret-123'));
    assert.equal(got.strippedFields, 0);

    const credRes = await fetch(`${base}/api/credentials/${created.id}/plc`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ credentials: { username: 'hmi_user', password: 'super-secret-123' } }),
    });
    assert.equal(credRes.status, 200);
    const credGot = await (await fetch(`${base}/api/credentials/${created.id}/plc`)).json();
    assert.equal(credGot.credentials.password, 'super-secret-123');
  });
});

test('版本递增、乐观锁冲突与发布版本', async () => {
  await withServer(async ({ base }) => {
    const c = await (await fetch(`${base}/api/drawings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'v1', data: sampleDrawing() }),
    })).json();

    const conflict = await fetch(`${base}/api/drawings/${c.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ data: sampleDrawing('x'), baseVersion: 99 }),
    });
    assert.equal(conflict.status, 409);

    const u = await fetch(`${base}/api/drawings/${c.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ data: { ...sampleDrawing('x'), name: 'v2' }, baseVersion: 1 }),
    });
    assert.equal(u.status, 200);
    assert.equal((await u.json()).version, 2);

    const rel = await fetch(`${base}/api/drawings/${c.id}/release`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ version: 1 }),
    });
    assert.equal(rel.status, 200);

    const released = await (await fetch(`${base}/api/drawings/${c.id}?release=1`)).json();
    assert.equal(released.version, 1);
    assert.equal(released.data.name, '换热站监控');

    const versions = await (await fetch(`${base}/api/drawings/${c.id}/versions`)).json();
    assert.equal(versions.versions.length, 2);
    assert.equal(versions.releaseVersion, 1);
  });
});

test('发布元数据接口：releaseVersion 与 releasedAt 供运行页轮询', async () => {
  await withServer(async ({ base }) => {
    const c = await (await fetch(`${base}/api/drawings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'meta', data: sampleDrawing() }),
    })).json();

    const before = await (await fetch(`${base}/api/drawings/${c.id}/meta`)).json();
    assert.equal(before.releaseVersion, null);
    assert.equal(before.releasedAt, null);
    assert.equal(before.currentVersion, 1);
    assert.equal(before.data, undefined, 'meta 不携带图元数据');

    await fetch(`${base}/api/drawings/${c.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ data: { ...sampleDrawing(), name: 'meta-v2' }, baseVersion: 1 }),
    });
    const rel = await (await fetch(`${base}/api/drawings/${c.id}/release`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })).json();
    assert.equal(rel.releaseVersion, 2);
    assert.equal(typeof rel.releasedAt, 'number');

    const meta = await (await fetch(`${base}/api/drawings/${c.id}/meta`)).json();
    assert.equal(meta.releaseVersion, 2);
    assert.equal(meta.currentVersion, 2);
    assert.equal(meta.releasedAt, rel.releasedAt);

    const released = await (await fetch(`${base}/api/drawings/${c.id}?release=1`)).json();
    assert.equal(released.version, 2);
    assert.equal(released.releasedAt, rel.releasedAt);
  });
});

test('同图并发写入按 id 串行：乐观锁仅放行一个，版本不丢失', async () => {
  await withServer(async ({ base }) => {
    const c = await (await fetch(`${base}/api/drawings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'race', data: sampleDrawing() }),
    })).json();

    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        fetch(`${base}/api/drawings/${c.id}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ data: { ...sampleDrawing(), name: `race-${i}` }, baseVersion: 1 }),
        }).then(async (r) => ({ status: r.status, body: await r.json() }))
      )
    );
    const ok = results.filter((r) => r.status === 200);
    const conflict = results.filter((r) => r.status === 409);
    assert.equal(ok.length, 1, '并发 baseVersion=1 只允许一个成功');
    assert.equal(conflict.length, 5, '其余请求返回 409');
    assert.equal(ok[0].body.version, 2);

    const now = await (await fetch(`${base}/api/drawings/${c.id}/meta`)).json();
    assert.equal(now.currentVersion, 2, '版本号只递增一次，无覆盖丢写');
  });
});

test('非法 id 拒绝路径穿越，API_TOKEN 鉴权生效', async () => {
  await withServer(async ({ base }) => {
    const bad = await fetch(`${base}/api/drawings/..%2F..%2Fetc`, {
      headers: { 'X-API-Token': 'test-token-xyz' },
    });
    assert.equal(bad.status, 400);
  }, { apiToken: 'test-token-xyz' });

  await withServer(async ({ base }) => {
    const noAuth = await fetch(`${base}/api/drawings`);
    assert.equal(noAuth.status, 401);
    const ok = await fetch(`${base}/api/drawings`, { headers: { 'X-API-Token': 'test-token-xyz' } });
    assert.equal(ok.status, 200);
  }, { apiToken: 'test-token-xyz' });
});

const jsonInit = (body, headers = {}) => ({
  headers: { 'Content-Type': 'application/json', ...headers },
  body: JSON.stringify(body),
});

function sampleDrawingTwoDs() {
  const d = sampleDrawing();
  d.datasources.push({
    id: 'plc2',
    name: '备用网关',
    type: 'MQTT',
    connectConfig: { url: 'ws://plc2.local:8083/mqtt', topics: 'backup/#', options: { clientId: 'hmi-2' } },
    dataPoints: [{ key: 'PT102', name: '二次供水压力', type: 'float' }],
  });
  return d;
}

test('多站点：site 归属、列表过滤、跨站点访问 404、非法 site 拒绝', async () => {
  await withServer(async ({ base }) => {
    const a = await (await fetch(`${base}/api/drawings`, {
      method: 'POST', ...jsonInit({ name: 'A 站', site: 'station-a', data: sampleDrawing() }),
    })).json();
    const b = await (await fetch(`${base}/api/drawings`, {
      method: 'POST', ...jsonInit({ name: 'B 站', site: 'station-b', data: sampleDrawing() }),
    })).json();
    const d = await (await fetch(`${base}/api/drawings`, {
      method: 'POST', ...jsonInit({ name: '默认站', data: sampleDrawing() }),
    })).json();
    assert.equal(a.site, 'station-a');
    assert.equal(b.site, 'station-b');
    assert.equal(d.site, 'default');

    const listA = await (await fetch(`${base}/api/drawings?site=station-a`)).json();
    assert.deepEqual(listA.items.map((i) => i.id), [a.id]);
    const listAll = await (await fetch(`${base}/api/drawings`)).json();
    assert.equal(listAll.items.length, 3);

    const sites = await (await fetch(`${base}/api/sites`)).json();
    assert.deepEqual(sites.items.map((s) => [s.id, s.drawings]), [
      ['default', 1],
      ['station-a', 1],
      ['station-b', 1],
    ]);

    // 跨站点读取 / 元数据 / 更新 / 发布 / 删除均 404
    assert.equal((await fetch(`${base}/api/drawings/${a.id}?site=station-b`)).status, 404);
    assert.equal((await fetch(`${base}/api/drawings/${a.id}/meta?site=station-b`)).status, 404);
    assert.equal((await fetch(`${base}/api/drawings/${a.id}/versions`, { headers: { 'X-Site': 'station-b' } })).status, 404);
    assert.equal((await fetch(`${base}/api/drawings/${a.id}`, {
      method: 'PUT', ...jsonInit({ data: sampleDrawing() }, { 'X-Site': 'station-b' }),
    })).status, 404);
    assert.equal((await fetch(`${base}/api/drawings/${a.id}/release`, {
      method: 'POST', ...jsonInit({}, { 'X-Site': 'station-b' }),
    })).status, 404);
    assert.equal((await fetch(`${base}/api/drawings/${a.id}`, {
      method: 'DELETE', headers: { 'X-Site': 'station-b' },
    })).status, 404);

    // 同站点可正常访问
    const gotA = await (await fetch(`${base}/api/drawings/${a.id}`, { headers: { 'X-Site': 'station-a' } })).json();
    assert.equal(gotA.site, 'station-a');
    assert.equal(gotA.name, 'A 站');

    // 非法 site
    const badSite = await fetch(`${base}/api/drawings`, {
      method: 'POST', ...jsonInit({ name: 'x', site: '../escape', data: sampleDrawing() }),
    });
    assert.equal(badSite.status, 400);
    assert.equal((await fetch(`${base}/api/drawings?site=..%2Fetc`)).status, 400);
  });
});

test('审计日志：记录操作元数据、可按图表/动作过滤、不含凭据明文', async () => {
  await withServer(async ({ base }) => {
    const created = await (await fetch(`${base}/api/drawings`, {
      method: 'POST', ...jsonInit({ name: '审计', site: 'station-a', data: sampleDrawing('audit-secret-pw') }, { 'X-Actor': 'alice' }),
    })).json();
    await fetch(`${base}/api/credentials/${created.id}/plc`, {
      method: 'PUT', ...jsonInit({ credentials: { username: 'hmi_user', password: 'audit-secret-pw' } }, { 'X-Actor': 'alice' }),
    });
    await fetch(`${base}/api/drawings/${created.id}`, {
      method: 'PUT', ...jsonInit({ data: { ...sampleDrawing('x'), name: '审计 v2' }, baseVersion: 1 }, { 'X-Actor': 'bob' }),
    });
    await fetch(`${base}/api/drawings/${created.id}/release`, {
      method: 'POST', ...jsonInit({}, { 'X-Actor': 'bob' }),
    });
    await fetch(`${base}/api/credentials/${created.id}/plc`, { method: 'DELETE', headers: { 'X-Actor': 'alice' } });
    await fetch(`${base}/api/drawings/${created.id}`, { method: 'DELETE', headers: { 'X-Actor': 'bob' } });

    const all = await (await fetch(`${base}/api/audit`)).json();
    const actions = all.items.map((i) => i.action);
    for (const act of ['drawing.create', 'credentials.save', 'drawing.update', 'drawing.release', 'credentials.delete', 'drawing.delete']) {
      assert.ok(actions.includes(act), `缺少审计动作 ${act}`);
    }
    assert.equal(all.items[0].action, 'drawing.delete', '倒序返回最新在前');
    assert.equal(all.total, 6);
    assert.ok(!JSON.stringify(all).includes('audit-secret-pw'), '审计不得包含凭据明文');

    const save = all.items.find((i) => i.action === 'credentials.save');
    assert.deepEqual(save.detail.keys.sort(), ['password', 'username']);
    assert.equal(save.actor, 'alice');
    assert.equal(save.site, 'station-a');
    assert.equal(save.drawingId, created.id);

    const onlyUpdate = await (await fetch(`${base}/api/audit?drawingId=${created.id}&action=drawing.update`)).json();
    assert.equal(onlyUpdate.items.length, 1);
    assert.equal(onlyUpdate.items[0].actor, 'bob');
    assert.equal(onlyUpdate.items[0].detail.version, 2);

    const bySite = await (await fetch(`${base}/api/audit?site=station-b`)).json();
    assert.equal(bySite.items.length, 0);

    const limited = await (await fetch(`${base}/api/audit?limit=2`)).json();
    assert.equal(limited.items.length, 2);
    assert.equal(limited.total, 6);
  });
});

test('凭据清理：发布版引用保留、发布新版清理孤儿、删图清理全部', async () => {
  await withServer(async ({ base }) => {
    const c = await (await fetch(`${base}/api/drawings`, {
      method: 'POST', ...jsonInit({ name: 'cleanup', data: sampleDrawingTwoDs() }),
    })).json();
    await fetch(`${base}/api/credentials/${c.id}/plc`, { method: 'PUT', ...jsonInit({ credentials: { password: 'p1' } }) });
    await fetch(`${base}/api/credentials/${c.id}/plc2`, { method: 'PUT', ...jsonInit({ credentials: { password: 'p2' } }) });
    let ids = await (await fetch(`${base}/api/credentials/${c.id}`)).json();
    assert.deepEqual(ids.dsIds, ['plc', 'plc2']);

    // 发布 v1（含 plc + plc2）
    const rel1 = await fetch(`${base}/api/drawings/${c.id}/release`, { method: 'POST', ...jsonInit({ version: 1 }) });
    assert.equal(rel1.status, 200);

    // v2 只保留 plc：plc2 仍被发布版 v1 引用 → 凭据保留
    const u = await (await fetch(`${base}/api/drawings/${c.id}`, {
      method: 'PUT', ...jsonInit({ data: sampleDrawing(), baseVersion: 1 }),
    })).json();
    assert.equal(u.version, 2);
    assert.deepEqual(u.prunedCredentials, [], '发布版仍引用 plc2，不应清理');
    assert.deepEqual((await (await fetch(`${base}/api/credentials/${c.id}`)).json()).dsIds, ['plc', 'plc2']);

    // 发布 v2（只含 plc）→ plc2 不再被任何在线版本引用 → 清理
    const rel2 = await (await fetch(`${base}/api/drawings/${c.id}/release`, {
      method: 'POST', ...jsonInit({}),
    })).json();
    assert.equal(rel2.releaseVersion, 2);
    assert.deepEqual(rel2.prunedCredentials, ['plc2']);
    assert.deepEqual((await (await fetch(`${base}/api/credentials/${c.id}`)).json()).dsIds, ['plc']);
    const gone = await (await fetch(`${base}/api/credentials/${c.id}/plc2`)).json();
    assert.equal(gone.credentials, null);
    const kept = await (await fetch(`${base}/api/credentials/${c.id}/plc`)).json();
    assert.equal(kept.credentials.password, 'p1');

    // 删除图纸 → 清理全部凭据
    const del = await (await fetch(`${base}/api/drawings/${c.id}`, { method: 'DELETE' })).json();
    assert.equal(del.deleted, true);
    assert.equal(del.removedCredentials, 1);
    assert.equal((await fetch(`${base}/api/credentials/${c.id}`)).status, 404);

    // 图纸不存在时保存凭据 → 404
    const noDrawing = await fetch(`${base}/api/credentials/${c.id}/plc`, {
      method: 'PUT', ...jsonInit({ credentials: { password: 'x' } }),
    });
    assert.equal(noDrawing.status, 404);
  });
});
