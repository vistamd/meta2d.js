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
import { normalizeEditLock, lockAlive, editLockTtlMs } from '../lib/auth.mjs';

/**
 * 编辑锁与 Presence（0.7.0 β M2）：
 * - 纯函数：持有者规范化、有效期判定、TTL 环境变量
 * - 三驱动 edit_locks 契约（file / sqlite / postgres；PG 未配置时跳过）
 * - HTTP 路由：auth on 角色矩阵 + 409 holder + admin 接管审计；auth off 匿名兼容
 */
const PG_URL = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || '';

const jsonInit = (body, headers = {}) => ({
  headers: { 'Content-Type': 'application/json', ...headers },
  body: JSON.stringify(body),
});

test('edit-lock: 规范化与 TTL 判定', () => {
  const now = 1_700_000_000_000;
  const l = normalizeEditLock({ holder: ' alice ', role: 'Engineer' }, now, 120_000);
  assert.equal(l.holder, 'alice');
  assert.equal(l.role, 'engineer');
  assert.equal(l.acquiredAt, now);
  assert.equal(l.expiresAt, now + 120_000);
  assert.equal(normalizeEditLock({ holder: 'bad name' }, now), null);
  assert.equal(normalizeEditLock({ holder: '' }, now), null);
  assert.equal(normalizeEditLock(null, now), null);
  assert.equal(lockAlive(l, now + 119_999), true);
  assert.equal(lockAlive(l, now + 120_000), false);
  assert.equal(lockAlive(null, now), false);
  assert.equal(editLockTtlMs(), 120_000);
});

async function withStore(driver, fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `df-lock-${driver}-`));
  let store;
  if (driver === 'file') store = new DrawingStore(dir);
  else if (driver === 'sqlite') store = new SqliteStore(dir);
  else {
    const schema = `df_lock_${crypto.randomBytes(3).toString('hex')}`;
    store = new PostgresStore({ databaseUrl: PG_URL, schema });
  }
  await store.init();
  try {
    const rec = await store.create('锁测试图纸', { pens: [] });
    await fn(store, rec.id);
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

async function runLockSuite(driver) {
  await withStore(driver, async (store, id) => {
    // 初始无锁
    assert.equal((await store.getEditLock(id)).lock, null);

    // 获取 / 自持续期 / 他人 409 返回 holder
    const a1 = await store.acquireEditLock(id, { holder: 'alice', role: 'engineer' });
    assert.equal(a1.lock.holder, 'alice');
    assert.equal(a1.lock.role, 'engineer');
    assert.equal(a1.takeoverFrom, null);
    assert.equal((await store.getEditLock(id)).lock.holder, 'alice');

    await assert.rejects(
      () => store.acquireEditLock(id, { holder: 'bob', role: 'engineer' }),
      (e) => e.status === 409 && e.details?.holder === 'alice'
    );

    const a2 = await store.acquireEditLock(id, { holder: 'alice', role: 'engineer' });
    assert.equal(a2.lock.holder, 'alice', '同 holder 重复获取视为续期');
    assert.ok(a2.lock.expiresAt >= a1.lock.expiresAt);

    const renewed = await store.renewEditLock(id, 'alice');
    assert.equal(renewed.lock.holder, 'alice');
    assert.ok(renewed.lock.expiresAt >= a2.lock.expiresAt);
    await assert.rejects(() => store.renewEditLock(id, 'bob'), (e) => e.status === 404);
    await assert.rejects(() => store.acquireEditLock(id, { holder: 'bad name' }), (e) => e.status === 400);

    // 非本人释放 404；本人释放成功
    await assert.rejects(() => store.releaseEditLock(id, 'bob'), (e) => e.status === 404);
    assert.equal((await store.releaseEditLock(id, 'alice')).released, true);
    assert.equal((await store.getEditLock(id)).lock, null);

    // 过期自动失效：他人可直接获取
    const prev = process.env.EDIT_LOCK_TTL_SECONDS;
    process.env.EDIT_LOCK_TTL_SECONDS = '1';
    try {
      await store.acquireEditLock(id, { holder: 'alice', role: 'engineer' });
      await new Promise((r) => setTimeout(r, 1150));
      assert.equal((await store.getEditLock(id)).lock, null, '过期锁惰性清理');
      const b1 = await store.acquireEditLock(id, { holder: 'bob', role: 'engineer' });
      assert.equal(b1.lock.holder, 'bob', '过期后他人可获取');
    } finally {
      if (prev === undefined) delete process.env.EDIT_LOCK_TTL_SECONDS;
      else process.env.EDIT_LOCK_TTL_SECONDS = prev;
    }

    // 强制接管
    const takeover = await store.acquireEditLock(id, { holder: 'admin', role: 'admin', takeover: true });
    assert.equal(takeover.lock.holder, 'admin');
    assert.equal(takeover.takeoverFrom.holder, 'bob');
  });
}

test('edit-lock 契约: file', async () => runLockSuite('file'));
test('edit-lock 契约: sqlite', async () => runLockSuite('sqlite'));
(PG_URL ? test : test.skip)('edit-lock 契约: postgres', async () => runLockSuite('postgres'));

async function withAuthServer(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `df-lock-http-`));
  const store = new DrawingStore(dir);
  await store.init();
  const server = createServer({ store, auth: true });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn({ base, store });
  } finally {
    await new Promise((r) => server.close(r));
    await Promise.resolve(store.close?.()).catch(() => {});
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test('edit-lock http: 角色矩阵 / 409 holder / admin 接管审计 / 释放', async () => {
  await withAuthServer(async ({ base }) => {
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
    const eng2Tok = await mkUser('eng2', 'engineer');

    const created = await (
      await fetch(`${base}/api/drawings`, {
        method: 'POST',
        ...jsonInit({ name: '锁 Http', data: { pens: [] } }, adminTok),
      })
    ).json();
    const id = created.id;
    const url = `${base}/api/drawings/${id}/edit-lock`;

    // GET 放开；未登录 POST 401
    assert.equal((await fetch(url)).status, 200);
    assert.equal((await fetch(url, { method: 'POST', ...jsonInit({}) })).status, 401);

    // operator 403
    assert.equal((await fetch(url, { method: 'POST', ...jsonInit({}, operTok) })).status, 403);

    // engineer 获取 201
    const acq = await fetch(url, { method: 'POST', ...jsonInit({}, engTok) });
    assert.equal(acq.status, 201);
    assert.equal((await acq.json()).lock.holder, 'eng1');

    // 另一 engineer 409 + holder
    const conflict = await fetch(url, { method: 'POST', ...jsonInit({}, eng2Tok) });
    assert.equal(conflict.status, 409);
    assert.equal((await conflict.json()).holder, 'eng1');

    // engineer 不能 takeover
    assert.equal((await fetch(url, { method: 'POST', ...jsonInit({ takeover: true }, eng2Tok) })).status, 403);

    // admin 接管 200 + 审计
    const taken = await fetch(url, { method: 'POST', ...jsonInit({ takeover: true }, adminTok) });
    assert.equal(taken.status, 200);
    assert.equal((await taken.json()).lock.holder, 'admin');
    const audit = await (await fetch(`${base}/api/audit?drawingId=${id}&action=drawing.lock.takeover`)).json();
    const entry = audit.items.find((x) => x.action === 'drawing.lock.takeover');
    assert.equal(entry.actor, 'admin');
    assert.equal(entry.detail.from, 'eng1');

    // 非本人释放 404；本人释放 200
    assert.equal((await fetch(url, { method: 'DELETE', headers: engTok })).status, 404);
    assert.equal((await fetch(url, { method: 'DELETE', headers: adminTok })).status, 200);
    assert.equal((await (await fetch(url)).json()).lock, null);
  });
});

test('edit-lock http: YWCS_AUTH 关闭时匿名锁空转，不阻断写', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `df-lock-off-`));
  const store = new DrawingStore(dir);
  await store.init();
  const server = createServer({ store, auth: false });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const created = await (
      await fetch(`${base}/api/drawings`, { method: 'POST', ...jsonInit({ name: 'off', data: {} }) })
    ).json();
    const url = `${base}/api/drawings/${created.id}/edit-lock`;
    const first = await fetch(url, { method: 'POST', ...jsonInit({}) });
    assert.equal(first.status, 201);
    assert.equal((await first.json()).lock.holder, 'anonymous');
    // 另一匿名会话不会 409
    const second = await fetch(url, { method: 'POST', ...jsonInit({}) });
    assert.equal(second.status, 201);
    assert.equal((await fetch(url, { method: 'DELETE' })).status, 200);
  } finally {
    await new Promise((r) => server.close(r));
    await Promise.resolve(store.close?.()).catch(() => {});
    await fs.rm(dir, { recursive: true, force: true });
  }
});
