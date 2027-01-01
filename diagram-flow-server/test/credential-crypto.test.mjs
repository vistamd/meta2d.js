import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../server.mjs';
import { DrawingStore } from '../lib/store.mjs';
import { SqliteStore } from '../lib/sqlite-store.mjs';
import {
  createCredentialCipher,
  parseCredentialKey,
  isEncryptedPayload,
  encodeCredential,
  decodeCredential,
} from '../lib/credential-crypto.mjs';

const KEY_HEX = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const KEY_B64 = Buffer.from(KEY_HEX, 'hex').toString('base64');
const WRONG_HEX = 'ff'.repeat(32);
const SECRET = 'pw-secret-991';

function sampleData() {
  return {
    name: '换热站监控',
    datasources: [
      {
        id: 'plc',
        name: 'EMQX',
        type: 'MQTT',
        connectConfig: {
          url: 'wss://emqx.local:8084/mqtt',
          topics: 'heating/data/station/#',
          options: { clientId: 'hmi', username: 'hmi_user', password: SECRET },
        },
        dataPoints: [{ key: 'TE101', name: '一次供水温度', type: 'float' }],
      },
    ],
    pens: [{ id: 'T101', text: '---' }],
  };
}

const jsonInit = (body) => ({
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

async function withTmp(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'df-cred-crypto-'));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

async function listen(server) {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${server.address().port}`;
}

async function closeServer(server) {
  await new Promise((r) => server.close(r));
}

test('加密算法：AES-256-GCM 往返、随机 IV、篡改与错误密钥拒绝、密钥解析', () => {
  assert.equal(parseCredentialKey(''), null);
  assert.deepEqual(parseCredentialKey(KEY_HEX), Buffer.from(KEY_HEX, 'hex'));
  assert.deepEqual(parseCredentialKey(KEY_B64), Buffer.from(KEY_HEX, 'hex'));
  assert.deepEqual(parseCredentialKey(KEY_B64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')), Buffer.from(KEY_HEX, 'hex'));
  assert.throws(() => parseCredentialKey('too-short'), (e) => e.code === 'ERR_CREDENTIAL_KEY');
  assert.throws(() => parseCredentialKey('z'.repeat(64)), (e) => e.code === 'ERR_CREDENTIAL_KEY');
  assert.equal(createCredentialCipher(''), null);

  const cipher = createCredentialCipher(KEY_HEX);
  const obj = { username: 'hmi_user', password: SECRET };
  const a = cipher.encrypt(obj);
  const b = cipher.encrypt(obj);
  assert.ok(isEncryptedPayload(a));
  assert.match(a, /^enc:v1:[^:]+:[^:]+:[^:]+$/);
  assert.notEqual(a, b, '每次加密应使用随机 IV');
  assert.ok(!a.includes(SECRET) && !a.includes('hmi_user'));
  assert.deepEqual(cipher.decrypt(a), obj);

  // 篡改密文任意一段 → 认证失败
  const parts = a.split(':');
  const tampered = [parts[0], parts[1], parts[2], Buffer.from('tampered').toString('base64')].join(':');
  assert.throws(() => cipher.decrypt(tampered), (e) => e.status === 500 && /解密失败/.test(e.message));
  const flipped = a.slice(0, -2) + (a.endsWith('A') ? 'BB' : 'AA');
  assert.throws(() => cipher.decrypt(flipped), (e) => e.status === 500);
  // 错误密钥 → 认证失败
  const wrong = createCredentialCipher(WRONG_HEX);
  assert.throws(() => wrong.decrypt(a), (e) => e.status === 500 && /解密失败/.test(e.message));

  // 明文兼容与缺失密钥提示
  assert.equal(encodeCredential(null, obj), JSON.stringify(obj));
  assert.deepEqual(decodeCredential(null, JSON.stringify(obj)), obj);
  assert.deepEqual(decodeCredential(null, obj), obj);
  assert.throws(() => decodeCredential(null, a), (e) => e.status === 500 && e.code === 'ERR_CREDENTIAL_KEY_MISSING');
});

test('文件驱动：凭据落盘为 enc:v1 密文，HTTP 读取自动解密且审计无明文', async () => {
  await withTmp(async (dir) => {
    const store = new DrawingStore(dir, { credentialKey: KEY_HEX });
    await store.init();
    assert.equal(store.credentialsEncrypted, true);
    const server = createServer({ store });
    const base = await listen(server);
    try {
      const health = await (await fetch(`${base}/api/health`)).json();
      assert.equal(health.credentials, 'encrypted');

      const created = await (await fetch(`${base}/api/drawings`, {
        method: 'POST', ...jsonInit({ name: '加密图纸', data: sampleData() }),
      })).json();
      const put = await fetch(`${base}/api/credentials/${created.id}/plc`, {
        method: 'PUT', ...jsonInit({ credentials: { username: 'hmi_user', password: SECRET } }),
      });
      assert.equal(put.status, 200);

      const raw = (await fs.readFile(path.join(dir, 'credentials', `${created.id}__plc.json`), 'utf8')).trim();
      assert.ok(isEncryptedPayload(raw), '凭据文件应为 enc:v1 密文');
      assert.ok(!raw.includes(SECRET) && !raw.includes('hmi_user'));
      assert.throws(() => JSON.parse(raw), '密文文件不是可解析的明文 JSON 对象');

      const got = await (await fetch(`${base}/api/credentials/${created.id}/plc`)).json();
      assert.equal(got.credentials.password, SECRET);
      assert.equal(got.credentials.username, 'hmi_user');
      const ids = await (await fetch(`${base}/api/credentials/${created.id}`)).json();
      assert.deepEqual(ids.dsIds, ['plc']);

      // 凭据更新后仍为密文，且不复用旧密文/IV
      await fetch(`${base}/api/credentials/${created.id}/plc`, {
        method: 'PUT', ...jsonInit({ credentials: { username: 'hmi_user', password: 'pw-next-2' } }),
      });
      const raw2 = (await fs.readFile(path.join(dir, 'credentials', `${created.id}__plc.json`), 'utf8')).trim();
      assert.ok(isEncryptedPayload(raw2));
      assert.notEqual(raw2, raw);
      assert.ok(!raw2.includes('pw-next-2'));
      assert.equal((await (await fetch(`${base}/api/credentials/${created.id}/plc`)).json()).credentials.password, 'pw-next-2');

      const audit = await (await fetch(`${base}/api/audit?action=credentials.save`)).json();
      const auditText = JSON.stringify(audit);
      assert.ok(!auditText.includes(SECRET) && !auditText.includes('pw-next-2') && !auditText.includes('enc:v1:'));
    } finally {
      await closeServer(server);
    }
  });
});

test('SQLite 驱动：凭据列加密落盘，同密钥重启可解密，无密钥读取提示配置', async () => {
  await withTmp(async (dir) => {
    const store = new SqliteStore(dir, { credentialKey: KEY_B64 });
    assert.equal(store.credentialsEncrypted, true);
    const created = await store.create('加密图纸', sampleData());
    await store.saveCredentials(created.id, 'plc', { username: 'hmi_user', password: SECRET });
    const row = store.db.prepare('SELECT data FROM credentials WHERE drawing_id = ? AND ds_id = ?').get(created.id, 'plc');
    assert.ok(isEncryptedPayload(row.data), 'credentials.data 应为 enc:v1 密文');
    assert.ok(!row.data.includes(SECRET) && !row.data.includes('hmi_user'));
    assert.deepEqual(await store.getCredentials(created.id, 'plc'), { username: 'hmi_user', password: SECRET });
    assert.deepEqual(await store.listCredentialIds(created.id), ['plc']);
    store.close();

    // 同密钥重启：解密正常、无需迁移
    const store2 = new SqliteStore(dir, { credentialKey: KEY_HEX });
    assert.equal(store2.migratedCredentials, 0);
    assert.deepEqual(await store2.getCredentials(created.id, 'plc'), { username: 'hmi_user', password: SECRET });
    store2.close();

    // 未配置密钥：读取密文报 500 并明确提示
    const store3 = new SqliteStore(dir, { cipher: null });
    await assert.rejects(
      () => store3.getCredentials(created.id, 'plc'),
      (e) => e.status === 500 && /CREDENTIAL_KEY/.test(e.message)
    );
    store3.close();

    // 错误密钥：认证失败提示
    const store4 = new SqliteStore(dir, { credentialKey: WRONG_HEX });
    await assert.rejects(
      () => store4.getCredentials(created.id, 'plc'),
      (e) => e.status === 500 && /解密失败/.test(e.message)
    );
    store4.close();
  });
});

test('旧明文凭据在配置密钥后自动迁移（文件 + SQLite，幂等）', async () => {
  // 文件驱动
  await withTmp(async (dir) => {
    const legacy = new DrawingStore(dir, { cipher: null });
    await legacy.init();
    const created = await legacy.create('旧图纸', sampleData());
    await legacy.saveCredentials(created.id, 'plc', { username: 'hmi_user', password: SECRET });
    const file = path.join(dir, 'credentials', `${created.id}__plc.json`);
    const before = await fs.readFile(file, 'utf8');
    assert.ok(before.includes(SECRET), '迁移前为明文 JSON');

    const migrated = new DrawingStore(dir, { credentialKey: KEY_HEX });
    await migrated.init();
    assert.equal(migrated.migratedCredentials, 1);
    const after = (await fs.readFile(file, 'utf8')).trim();
    assert.ok(isEncryptedPayload(after));
    assert.ok(!after.includes(SECRET));
    assert.deepEqual(await migrated.getCredentials(created.id, 'plc'), { username: 'hmi_user', password: SECRET });

    const again = new DrawingStore(dir, { credentialKey: KEY_HEX });
    await again.init();
    assert.equal(again.migratedCredentials, 0, '重复启动不应重复加密');
    assert.deepEqual(await again.getCredentials(created.id, 'plc'), { username: 'hmi_user', password: SECRET });
  });

  // SQLite 驱动
  await withTmp(async (dir) => {
    const legacy = new SqliteStore(dir, { cipher: null });
    const created = await legacy.create('旧图纸', sampleData());
    await legacy.saveCredentials(created.id, 'plc', { username: 'hmi_user', password: SECRET });
    const before = legacy.db.prepare('SELECT data FROM credentials').get().data;
    assert.ok(before.includes(SECRET));
    legacy.close();

    const migrated = new SqliteStore(dir, { credentialKey: KEY_B64 });
    assert.equal(migrated.migratedCredentials, 1);
    const after = migrated.db.prepare('SELECT data FROM credentials').get().data;
    assert.ok(isEncryptedPayload(after));
    assert.ok(!after.includes(SECRET));
    assert.deepEqual(await migrated.getCredentials(created.id, 'plc'), { username: 'hmi_user', password: SECRET });
    migrated.close();

    const again = new SqliteStore(dir, { credentialKey: KEY_B64 });
    assert.equal(again.migratedCredentials, 0);
    again.close();
  });
});

test('HTTP：无密钥或错误密钥读取密文返回 500，health 反映加密状态', async () => {
  await withTmp(async (dir) => {
    const store = new DrawingStore(dir, { credentialKey: KEY_HEX });
    await store.init();
    const created = await store.create('图纸', sampleData());
    await store.saveCredentials(created.id, 'plc', { username: 'hmi_user', password: SECRET });

    const noKey = new DrawingStore(dir, { cipher: null });
    await noKey.init();
    const server1 = createServer({ store: noKey });
    const base1 = await listen(server1);
    try {
      const health = await (await fetch(`${base1}/api/health`)).json();
      assert.equal(health.credentials, 'plaintext');
      const res = await fetch(`${base1}/api/credentials/${created.id}/plc`);
      assert.equal(res.status, 500);
      const body = await res.json();
      assert.match(body.error, /CREDENTIAL_KEY/);
      assert.ok(!body.error.includes(SECRET));
    } finally {
      await closeServer(server1);
    }

    const wrong = new DrawingStore(dir, { credentialKey: WRONG_HEX });
    await wrong.init();
    const server2 = createServer({ store: wrong });
    const base2 = await listen(server2);
    try {
      const res = await fetch(`${base2}/api/credentials/${created.id}/plc`);
      assert.equal(res.status, 500);
      const body = await res.json();
      assert.match(body.error, /解密失败/);
      assert.ok(!body.error.includes(SECRET));
    } finally {
      await closeServer(server2);
    }
  });
});
