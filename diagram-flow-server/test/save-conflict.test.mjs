import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../server.mjs';
import { DrawingStore } from '../lib/store.mjs';
import { SqliteStore } from '../lib/sqlite-store.mjs';
import { PostgresStore } from '../lib/postgres-store.mjs';
import { summarizeDrawingDiff, isLinePen } from '../lib/drawing-diff.mjs';

/**
 * 保存冲突增强（0.7.0 M3）：
 * - 纯函数：按 pen id 对比的节点/连线增删改摘要（键序无关、样例上限）
 * - 三驱动 update 契约：baseVersion 过期 409 带 serverVersion + diff（基线版→当前版）；force 覆盖返回 overwrittenVersion
 * - HTTP：409 体透传摘要；force 覆盖写 drawing.save.overwrite 审计；operator 403；auth off 兼容
 */
const PG_URL = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || '';

const jsonInit = (body, headers = {}) => ({
  headers: { 'Content-Type': 'application/json', ...headers },
  body: JSON.stringify(body),
});

// v1（基线）：OLD 将被删除，S1 将被修改，S2/SL1 不变
const V1_DATA = {
  name: '冲突测试',
  pens: [
    { id: 'OLD', type: 'text', x: 1, y: 1 },
    { id: 'S1', type: 'text', x: 1, y: 1 },
    { id: 'S2', type: 'rectangle', x: 20, y: 20 },
    { id: 'SL1', type: 'line', anchors: [] },
  ],
};
// v2（服务端当前）：删 OLD、改 S1、增 NEWN(text) 与 NEWL(orthogonal)
const V2_DATA = {
  name: '冲突测试',
  pens: [
    { id: 'S1', type: 'text', x: 10, y: 10 },
    { id: 'S2', type: 'rectangle', x: 20, y: 20 },
    { id: 'SL1', type: 'line', anchors: [] },
    { id: 'NEWN', type: 'text', x: 30, y: 30 },
    { id: 'NEWL', type: 'orthogonal', anchors: [{ x: 1, y: 1 }] },
  ],
};
// 过期客户端提交的内容（仅用于触发 409 与 force 覆盖）
const MINE_DATA = {
  name: '冲突测试',
  pens: [{ id: 'S1', type: 'text', x: 5, y: 5 }],
};
// 摘要：v2 相对 v1 的改动（节点 增1/删1/改1；连线 增1/删0/改0）
const EXPECTED_DIFF = {
  nodes: { added: 1, removed: 1, modified: 1 },
  lines: { added: 1, removed: 0, modified: 0 },
  totals: { added: 2, removed: 1, modified: 1 },
};

test('drawing-diff: 节点/连线增删改计数、键序无关、样例上限', () => {
  const d = summarizeDrawingDiff(V2_DATA, V1_DATA);
  assert.deepEqual(d.nodes, EXPECTED_DIFF.nodes);
  assert.deepEqual(d.lines, EXPECTED_DIFF.lines);
  assert.deepEqual(d.totals, EXPECTED_DIFF.totals);
  assert.deepEqual(d.samples['nodes.modified'], ['S1']);
  assert.deepEqual(d.samples['nodes.added'], ['NEWN']);
  assert.deepEqual(d.samples['nodes.removed'], ['OLD']);
  assert.deepEqual(d.samples['lines.added'], ['NEWL']);

  // 键序不同但内容相同 → 不算修改
  const reordered = { pens: [{ y: 10, x: 10, type: 'text', id: 'S1' }] };
  const same = { pens: [{ id: 'S1', type: 'text', x: 10, y: 10 }] };
  const d2 = summarizeDrawingDiff(reordered, same);
  assert.equal(d2.totals.modified, 0);

  // 连线识别：按 type 判定（普通节点运行态带 anchors 不算连线）
  assert.equal(isLinePen({ type: 'polyline' }), true);
  assert.equal(isLinePen({ type: 'text', anchors: [{ x: 0, y: 0 }] }), false);
  assert.equal(isLinePen({ type: 'text' }), false);

  // 空数据不抛错
  const d3 = summarizeDrawingDiff({}, null);
  assert.deepEqual(d3.totals, { added: 0, removed: 0, modified: 0 });

  // 样例上限 5
  const many = { pens: Array.from({ length: 9 }, (_, i) => ({ id: 'N' + i, type: 'text' })) };
  const d4 = summarizeDrawingDiff(many, { pens: [] });
  assert.equal(d4.totals.added, 9);
  assert.equal(d4.samples['nodes.added'].length, 5);
});

async function withStore(driver, fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `df-conflict-${driver}-`));
  let store;
  if (driver === 'file') store = new DrawingStore(dir);
  else if (driver === 'sqlite') store = new SqliteStore(dir);
  else {
    const schema = `df_conflict_${crypto.randomBytes(3).toString('hex')}`;
    store = new PostgresStore({ databaseUrl: PG_URL, schema });
  }
  await store.init();
  try {
    await fn(store);
  } finally {
    await Promise.resolve(store.close?.()).catch(() => {});
    if (driver === 'postgres') {
      try {
        await store.pool.query(`DROP SCHEMA IF EXISTS "${store.schema}" CASCADE`);
      } catch {
        // 清理失败不掩盖断言
      }
    }
    await fs.rm(dir, { recursive: true, force: true });
  }
}

async function runConflictSuite(driver) {
  await withStore(driver, async (store) => {
    const created = await store.create('冲突图纸', V1_DATA);
    const id = created.id;
    assert.equal(created.version, 1);

    // v1 -> v2 正常保存
    const v2 = await store.update(id, V2_DATA, 1, 'v2');
    assert.equal(v2.version, 2);
    assert.equal(v2.overwrittenVersion, undefined);

    // 基于 v1 的过期保存 → 409 带 serverVersion + diff（v2 相对 v1）
    await assert.rejects(
      () => store.update(id, MINE_DATA, 1, 'stale'),
      (e) => {
        assert.equal(e.status, 409);
        assert.equal(e.details?.serverVersion, 2);
        assert.equal(e.details?.baseVersion, 1);
        assert.deepEqual(e.details?.diff?.nodes, EXPECTED_DIFF.nodes);
        assert.deepEqual(e.details?.diff?.lines, EXPECTED_DIFF.lines);
        assert.deepEqual(e.details?.diff?.totals, EXPECTED_DIFF.totals);
        return true;
      }
    );
    // 冲突不写版本
    assert.equal((await store.versions(id)).currentVersion, 2);

    // force 覆盖：允许越过 baseVersion，返回 overwrittenVersion
    const forced = await store.update(id, MINE_DATA, 1, 'overwrite', { force: true });
    assert.equal(forced.version, 3);
    assert.equal(forced.overwrittenVersion, 2);
    const rec = await store.get(id);
    assert.equal(rec.version, 3);
    assert.deepEqual(rec.data.pens.map((p) => p.id), ['S1']);

    // force 但 baseVersion 正好匹配 → 属普通保存，不标 overwrittenVersion
    const normal = await store.update(id, V2_DATA, 3, 'normal', { force: true });
    assert.equal(normal.version, 4);
    assert.equal(normal.overwrittenVersion, undefined);

    // 不带 baseVersion 的 legacy 调用仍可用
    const legacy = await store.update(id, V2_DATA, null, 'legacy');
    assert.equal(legacy.version, 5);
  });
}

test('save-conflict 契约: file', async () => runConflictSuite('file'));
test('save-conflict 契约: sqlite', async () => runConflictSuite('sqlite'));
(PG_URL ? test : test.skip)('save-conflict 契约: postgres', async () => runConflictSuite('postgres'));

async function withAuthServer(opts, fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `df-conflict-http-`));
  const store = new DrawingStore(dir);
  await store.init();
  const server = createServer({ store, auth: opts.auth });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn({ base });
  } finally {
    await new Promise((r) => server.close(r));
    await Promise.resolve(store.close?.()).catch(() => {});
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test('save-conflict http: 409 摘要 / force 覆盖审计 / 角色限制（auth on）', async () => {
  await withAuthServer({ auth: true }, async ({ base }) => {
    const login = async (username, password) => {
      const res = await fetch(`${base}/api/auth/login`, { method: 'POST', ...jsonInit({ username, password }) });
      const body = await res.json();
      assert.equal(res.status, 200, `${username} 登录`);
      return { Authorization: `Bearer ${body.token}` };
    };
    const adminTok = await login('admin', process.env.YWCS_ADMIN_PASSWORD || 'admin123');
    const mkUser = async (username, role) => {
      const res = await fetch(`${base}/api/users`, {
        method: 'POST',
        ...jsonInit({ username, password: 'pass-123456', role }, adminTok),
      });
      assert.equal(res.status, 201);
      return login(username, 'pass-123456');
    };
    const operTok = await mkUser('op1', 'operator');
    const engTok = await mkUser('eng1', 'engineer');

    const created = await (
      await fetch(`${base}/api/drawings`, {
        method: 'POST',
        ...jsonInit({ name: '冲突 Http', data: V1_DATA }, engTok),
      })
    ).json();
    const id = created.id;
    const url = `${base}/api/drawings/${id}`;

    // v1 -> v2
    const up2 = await fetch(url, { method: 'PUT', ...jsonInit({ data: V2_DATA, baseVersion: 1 }, engTok) });
    assert.equal(up2.status, 200);
    assert.equal((await up2.json()).version, 2);

    // 过期保存 → 409 响应体带 serverVersion 与 diff
    const stale = await fetch(url, { method: 'PUT', ...jsonInit({ data: MINE_DATA, baseVersion: 1 }, engTok) });
    assert.equal(stale.status, 409);
    const staleBody = await stale.json();
    assert.equal(staleBody.serverVersion, 2);
    assert.equal(staleBody.baseVersion, 1);
    assert.deepEqual(staleBody.diff.nodes, EXPECTED_DIFF.nodes);
    assert.deepEqual(staleBody.diff.lines, EXPECTED_DIFF.lines);
    assert.deepEqual(staleBody.diff.totals, EXPECTED_DIFF.totals);
    assert.match(staleBody.error, /Version conflict/);

    // operator 不能覆盖（403）
    const opForce = await fetch(url, { method: 'PUT', ...jsonInit({ data: MINE_DATA, baseVersion: 1, force: true }, operTok) });
    assert.equal(opForce.status, 403);

    // engineer force 覆盖 → 200 + overwrittenVersion + 审计 drawing.save.overwrite
    const forced = await fetch(url, { method: 'PUT', ...jsonInit({ data: MINE_DATA, baseVersion: 1, force: true }, engTok) });
    assert.equal(forced.status, 200);
    const forcedBody = await forced.json();
    assert.equal(forcedBody.version, 3);
    assert.equal(forcedBody.overwrittenVersion, 2);
    const audit = await (await fetch(`${base}/api/audit?drawingId=${id}&action=drawing.save.overwrite`)).json();
    const entry = audit.items.find((x) => x.action === 'drawing.save.overwrite');
    assert.equal(entry.actor, 'eng1');
    assert.equal(entry.detail.overwrittenVersion, 2);
    assert.equal(entry.detail.baseVersion, 1);
    assert.equal(entry.detail.version, 3);

    // 正常保存仍记 drawing.update（不写 overwrite 审计）
    const normal = await fetch(url, { method: 'PUT', ...jsonInit({ data: V2_DATA, baseVersion: 3 }, engTok) });
    assert.equal(normal.status, 200);
    const normalBody = await normal.json();
    assert.equal(normalBody.version, 4);
    assert.equal(normalBody.overwrittenVersion, undefined);
    const audits = await (await fetch(`${base}/api/audit?drawingId=${id}`)).json();
    assert.equal(audits.items.filter((x) => x.action === 'drawing.update').length, 2, 'v1->v2 与 v3->v4 两次正常保存');
    assert.equal(audits.items.filter((x) => x.action === 'drawing.save.overwrite').length, 1);
  });
});

test('save-conflict http: auth off 时 409 同样带摘要，force 覆盖可匿名使用', async () => {
  await withAuthServer({ auth: false }, async ({ base }) => {
    const created = await (
      await fetch(`${base}/api/drawings`, { method: 'POST', ...jsonInit({ name: '冲突 off', data: V1_DATA }) })
    ).json();
    const id = created.id;
    const url = `${base}/api/drawings/${id}`;
    const up2 = await fetch(url, { method: 'PUT', ...jsonInit({ data: V2_DATA, baseVersion: 1 }) });
    assert.equal(up2.status, 200);

    const stale = await fetch(url, { method: 'PUT', ...jsonInit({ data: MINE_DATA, baseVersion: 1 }) });
    assert.equal(stale.status, 409);
    const body = await stale.json();
    assert.equal(body.serverVersion, 2);
    assert.deepEqual(body.diff.totals, EXPECTED_DIFF.totals);

    const forced = await fetch(url, { method: 'PUT', ...jsonInit({ data: MINE_DATA, baseVersion: 1, force: true }) });
    assert.equal(forced.status, 200);
    assert.equal((await forced.json()).overwrittenVersion, 2);
  });
});
