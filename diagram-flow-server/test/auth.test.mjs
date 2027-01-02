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
import {
  hashPassword,
  verifyPassword,
  passwordPolicyError,
  normalizeUsername,
  normalizeRole,
  SessionManager,
  ROLE_RANK,
  bootstrapAdmin,
} from '../lib/auth.mjs';

/**
 * 用户体系与强认证（0.7.0 M1）：
 * - 纯函数：scrypt 哈希、规范化、会话 TTL/滑动续期、角色序
 * - 三驱动 users 表契约（file / sqlite / postgres；PG 未配置时跳过）
 * - HTTP 鉴权流：401/403/审计 actor=会话身份/用户管理/注销
 */
const PG_URL = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || '';

const jsonInit = (body, headers = {}) => ({
  headers: { 'Content-Type': 'application/json', ...headers },
  body: JSON.stringify(body),
});

// ---- 纯函数 ----

test('auth: scrypt 哈希往返与格式', () => {
  const h = hashPassword('s3cret-pass');
  const parts = h.split(':');
  assert.equal(parts[0], 'scrypt');
  assert.equal(parts.length, 6);
  assert.ok(verifyPassword('s3cret-pass', h));
  assert.equal(verifyPassword('wrong-pass', h), false);
  // 同密码两次哈希盐不同
  assert.notEqual(hashPassword('same'), hashPassword('same'));
});

test('auth: 未知哈希格式抛 500 而非静默放行', () => {
  assert.throws(() => verifyPassword('x', 'md5:abc'), (e) => e.status === 500);
  assert.throws(() => verifyPassword('x', undefined), (e) => e.status === 500);
});

test('auth: 用户名/角色/密码策略规范化', () => {
  assert.equal(normalizeUsername(' alice_01 '), 'alice_01');
  assert.equal(normalizeUsername('bad name!'), null);
  assert.equal(normalizeUsername('a'.repeat(65)), null);
  assert.equal(normalizeRole('Admin'), 'admin');
  assert.equal(normalizeRole('root'), null);
  assert.equal(passwordPolicyError('12345'), 'password must be at least 6 characters');
  assert.equal(passwordPolicyError('x'.repeat(129)).includes('128'), true);
  assert.equal(passwordPolicyError('good-pass'), null);
  assert.ok(ROLE_RANK.operator < ROLE_RANK.engineer && ROLE_RANK.engineer < ROLE_RANK.admin);
});

test('auth: 会话 TTL 与滑动续期', async () => {
  const s = new SessionManager({ ttlMs: 50 });
  const token = s.create({ username: 'u1', role: 'operator' });
  const got = s.get(token);
  assert.equal(got.username, 'u1');
  await new Promise((r) => setTimeout(r, 25));
  assert.ok(s.get(token), '滑动续期内仍有效');
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(s.get(token), null, '续期后超时应失效');
  const t2 = s.create({ username: 'u2', role: 'admin' });
  assert.equal(s.revoke(t2), true);
  assert.equal(s.get(t2), null);
  assert.equal(s.get('nonexistent'), null);
  assert.equal(s.get(''), null);
});

// ---- 三驱动 users 契约 ----

async function withStore(driver, fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `df-auth-${driver}-`));
  let store;
  if (driver === 'file') store = new DrawingStore(dir);
  else if (driver === 'sqlite') store = new SqliteStore(dir);
  else {
    const schema = `df_auth_${crypto.randomBytes(3).toString('hex')}`;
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

async function runUserSuite(driver) {
  await withStore(driver, async (store) => {
    const h = hashPassword('pass-123456');

    // 创建 / 列表 / 查询
    const u1 = await store.createUser({ username: 'alice', passwordHash: h, role: 'engineer', by: 't' });
    assert.equal(u1.username, 'alice');
    assert.equal(u1.role, 'engineer');
    assert.equal(u1.passwordHash, undefined, '对外输出不含哈希');
    await store.createUser({ username: 'bob', passwordHash: h, role: 'operator', by: 't' });
    const list = await store.listUsers();
    assert.equal(list.total, 2);
    assert.deepEqual(list.items.map((x) => x.username).sort(), ['alice', 'bob']);

    // 重名 409 / 非法输入 400
    await assert.rejects(
      () => store.createUser({ username: 'alice', passwordHash: h, role: 'operator', by: 't' }),
      (e) => e.status === 409
    );
    await assert.rejects(
      () => store.createUser({ username: 'bad name', passwordHash: h, role: 'operator', by: 't' }),
      (e) => e.status === 400
    );
    await assert.rejects(
      () => store.createUser({ username: 'carol', passwordHash: h, role: 'root', by: 't' }),
      (e) => e.status === 400
    );

    // 查询：脱敏版与登录版
    const pub = await store.getUserByUsername('alice');
    assert.equal(pub.passwordHash, undefined);
    const auth = await store.getUserAuth('alice');
    assert.equal(auth.passwordHash, h);
    assert.equal(await store.getUserByUsername('ghost'), null);
    assert.equal(await store.getUserAuth('bad name!'), null);

    // 改密 / 改角色 / 删除
    const h2 = hashPassword('new-pass-456');
    const upd = await store.updateUserPassword('alice', h2, 'admin');
    assert.equal((await store.getUserAuth('alice')).passwordHash, h2);
    assert.ok(upd.updatedAt);
    const r = await store.updateUserRole('bob', 'engineer', 'admin');
    assert.equal(r.role, 'engineer');
    await assert.rejects(() => store.updateUserPassword('ghost', h2, 'admin'), (e) => e.status === 404);
    await assert.rejects(() => store.updateUserRole('bob', 'root', 'admin'), (e) => e.status === 400);
    const del = await store.deleteUser('bob');
    assert.equal(del.removed, true);
    await assert.rejects(() => store.deleteUser('ghost'), (e) => e.status === 404);
    assert.equal((await store.listUsers()).total, 1);
  });
}

test('auth users 契约: file', async () => runUserSuite('file'));
test('auth users 契约: sqlite', async () => runUserSuite('sqlite'));
(PG_URL ? test : test.skip)('auth users 契约: postgres', async () => runUserSuite('postgres'));

test('auth: bootstrapAdmin 幂等且不覆盖既有用户', async () => {
  await withStore('file', async (store) => {
    const first = await bootstrapAdmin(store);
    assert.equal(first.username, 'admin');
    assert.equal(first.role, 'admin');
    const again = await bootstrapAdmin(store);
    assert.equal(again, null, '已有用户时不再引导');
    // 引导密码可登录
    const rec = await store.getUserAuth('admin');
    assert.ok(verifyPassword(process.env.YWCS_ADMIN_PASSWORD || 'admin123', rec.passwordHash));
  });
});

// ---- HTTP 鉴权流（file 驱动；守卫逻辑与驱动无关）----

async function withAuthServer(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'df-auth-http-'));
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

test('auth http: 登录/401/403/审计 actor/用户管理/注销 全链', async () => {
  await withAuthServer(async ({ base, store }) => {
    const login = async (username, password) => {
      const res = await fetch(`${base}/api/auth/login`, { method: 'POST', ...jsonInit({ username, password }) });
      const body = await res.json();
      return { status: res.status, body };
    };

    // 错密码 401 + 失败审计（并触发 bootstrap）
    const bad = await login('admin', 'wrong-pass');
    assert.equal(bad.status, 401);
    const admin = await login('admin', process.env.YWCS_ADMIN_PASSWORD || 'admin123');
    assert.equal(admin.status, 200);
    assert.equal(admin.body.user.role, 'admin');
    const adminTok = { Authorization: `Bearer ${admin.body.token}` };

    // me
    const me = await fetch(`${base}/api/auth/me`, { headers: adminTok });
    assert.equal(me.status, 200);
    assert.equal((await me.json()).user.username, 'admin');

    // 无 token 写操作 401（读 GET 放开）
    const noTok = await fetch(`${base}/api/drawings`, {
      method: 'POST',
      ...jsonInit({ name: 'x', data: { pens: [] } }),
    });
    assert.equal(noTok.status, 401);
    assert.equal((await fetch(`${base}/api/drawings`)).status, 200);

    // admin 建图（engineer+ 权限含 admin）
    const created = await (
      await fetch(`${base}/api/drawings`, { method: 'POST', ...jsonInit({ name: '鉴权图纸', data: { pens: [] } }, adminTok) })
    ).json();
    const drawingId = created.id;

    // 建 operator 与 engineer
    const mkUser = async (username, role) => {
      const res = await fetch(`${base}/api/users`, {
        method: 'POST',
        ...jsonInit({ username, password: 'pass-123456', role }, adminTok),
      });
      assert.equal(res.status, 201, `${username} 创建`);
      const lg = await login(username, 'pass-123456');
      assert.equal(lg.status, 200);
      return { token: lg.body.token, role: lg.body.user.role };
    };
    const oper = await mkUser('op1', 'operator');
    const eng = await mkUser('eng1', 'engineer');
    const operTok = { Authorization: `Bearer ${oper.token}` };
    const engTok = { Authorization: `Bearer ${eng.token}` };

    // operator 建图 403；用户管理 403
    assert.equal(
      (await fetch(`${base}/api/drawings`, { method: 'POST', ...jsonInit({ name: 'x', data: {} }, operTok) })).status,
      403
    );
    assert.equal((await fetch(`${base}/api/users`, { headers: operTok })).status, 403);

    // engineer 建图 OK；读历史 OK
    const engCreate = await fetch(`${base}/api/drawings`, {
      method: 'POST',
      ...jsonInit({ name: '工程图纸', data: { pens: [] } }, engTok),
    });
    assert.equal(engCreate.status, 201);

    // 写入报警事件（ingest 需 operator+）→ operator 确认 → 审计 actor=op1
    const evRes = await fetch(`${base}/api/drawings/${drawingId}/alarm-events`, {
      method: 'POST',
      ...jsonInit({ events: [{ dsId: 'ds', pointKey: 'P1', type: 'digital', level: 'critical' }] }, adminTok),
    });
    assert.equal(evRes.status, 201);
    const ev = (await evRes.json()).items[0];
    assert.equal(ev.id !== undefined || ev !== undefined, true);
    const evId = ev.id ?? ev?.items?.[0]?.id;
    const ackRes = await fetch(`${base}/api/drawings/${drawingId}/alarm-events/ack`, {
      method: 'POST',
      ...jsonInit({ eventId: evId, by: 'fake-override' }, operTok),
    });
    assert.equal(ackRes.status, 200);
    assert.equal((await ackRes.json()).ackBy, 'op1', 'body.by 不可覆盖会话身份');
    const audit = await (await fetch(`${base}/api/audit?drawingId=${drawingId}&action=alarm.ack`)).json();
    const ackEntry = audit.items.find((x) => x.action === 'alarm.ack');
    assert.equal(ackEntry.actor, 'op1');

    // operator 搁置 OK；engineer 改密本人 OK，改他人 403
    const shelve = await fetch(`${base}/api/drawings/${drawingId}/alarm-shelves`, {
      method: 'POST',
      ...jsonInit({ dsId: 'ds', pointKey: 'P1', hours: 1 }, operTok),
    });
    assert.equal(shelve.status, 201);
    const selfPw = await fetch(`${base}/api/users/op1/password`, {
      method: 'POST',
      ...jsonInit({ password: 'pass-654321' }, operTok),
    });
    assert.equal(selfPw.status, 200);
    const otherPw = await fetch(`${base}/api/users/eng1/password`, {
      method: 'POST',
      ...jsonInit({ password: 'pass-654321' }, operTok),
    });
    assert.equal(otherPw.status, 403);

    // 最后一个 admin 不可删除/降级
    assert.equal(
      (await fetch(`${base}/api/users/admin`, { method: 'DELETE', headers: adminTok })).status,
      409
    );
    assert.equal(
      (
        await fetch(`${base}/api/users/admin/role`, {
          method: 'POST',
          ...jsonInit({ role: 'operator' }, adminTok),
        })
      ).status,
      409
    );

    // 注销后会话失效
    assert.equal((await fetch(`${base}/api/auth/logout`, { method: 'POST', headers: operTok })).status, 200);
    assert.equal((await fetch(`${base}/api/auth/me`, { headers: operTok })).status, 401);
    assert.equal(
      (
        await fetch(`${base}/api/drawings/${drawingId}/alarm-events/ack`, {
          method: 'POST',
          ...jsonInit({ eventId: evId }, operTok),
        })
      ).status,
      401
    );

    // eng1 删除：admin 操作 OK
    assert.equal(
      (await fetch(`${base}/api/users/eng1`, { method: 'DELETE', headers: adminTok })).status,
      200
    );
  });
});

test('auth http: YWCS_AUTH 关闭时全部接口保持开放', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'df-auth-off-'));
  const store = new DrawingStore(dir);
  await store.init();
  const server = createServer({ store, auth: false });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const created = await (
      await fetch(`${base}/api/drawings`, { method: 'POST', ...jsonInit({ name: 'off', data: {} }) })
    ).json();
    assert.ok(created.id, 'auth off 时无需令牌可写');
    assert.equal((await fetch(`${base}/api/auth/me`)).status, 200, 'auth off 时 me 返回匿名态');
    const meOff = await (await fetch(`${base}/api/auth/me`)).json();
    assert.equal(meOff.user, null);
    const health = await (await fetch(`${base}/api/health`)).json();
    assert.equal(health.userAuth, 'off');
  } finally {
    await new Promise((r) => server.close(r));
    await Promise.resolve(store.close?.()).catch(() => {});
    await fs.rm(dir, { recursive: true, force: true });
  }
});
