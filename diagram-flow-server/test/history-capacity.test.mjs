process.env.HISTORY_RETENTION_HOURS = '1'; // 保留 1 小时，便于断言过期清理
process.env.HISTORY_POINTS_CAP = '50'; // 小容量便于断言封顶

const { createServer } = await import('../server.mjs');
const { DrawingStore } = await import('../lib/store.mjs');
const { SqliteStore } = await import('../lib/sqlite-store.mjs');
const { PostgresStore } = await import('../lib/postgres-store.mjs');

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

/**
 * 历史容量与保留策略：三驱动统一契约。
 * - 过期点位（早于 HISTORY_RETENTION_HOURS）被清理；
 * - 写入超过 HISTORY_POINTS_CAP 后封顶（保留最新）；
 * - listHistory 返回 oldest/newest 数据边界。
 */
const PG_URL = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || '';

function sampleDrawing() {
  return {
    name: '历史容量测试图纸',
    datasources: [
      { id: 'plc', name: 'EMQX', type: 'MQTT', dataPoints: [{ key: 'TE101', name: '供水温度', type: 'float' }] },
    ],
    pens: [{ id: 'T101', text: '---' }],
  };
}

const jsonInit = (body) => ({
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

async function withServer(driver, fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `df-histcap-${driver}-`));
  let store;
  if (driver === 'file') store = new DrawingStore(dir);
  else if (driver === 'sqlite') store = new SqliteStore(dir);
  else {
    const schema = `df_histcap_${crypto.randomBytes(3).toString('hex')}`;
    store = new PostgresStore({ databaseUrl: PG_URL, schema });
  }
  await store.init();
  const server = createServer({ store });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn({ base, store });
  } finally {
    await new Promise((r) => server.close(r));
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

async function runSuite(driver) {
  await withServer(driver, async ({ base }) => {
    const created = await (
      await fetch(`${base}/api/drawings`, {
        method: 'POST',
        ...jsonInit({ name: sampleDrawing().name, data: sampleDrawing() }),
      })
    ).json();
    const id = created.id;
    const now = Date.now();

    // 批 A：过期点位（2h 前，超过 1h 保留期）
    const oldT = now - 2 * 3600000;
    const savedA = await (
      await fetch(`${base}/api/drawings/${id}/history`, {
        method: 'POST',
        ...jsonInit({ points: [{ key: 'TE101', t: oldT, v: '999' }] }),
      })
    ).json();
    assert.equal(savedA.saved, 1);

    // 批 B：60 个新点位（超过容量 50）
    const points = [];
    for (let i = 0; i < 60; i++) points.push({ key: 'TE101', t: now + i * 1000, v: String(i) });
    await fetch(`${base}/api/drawings/${id}/history`, { method: 'POST', ...jsonInit({ points }) });

    const hist = await (await fetch(`${base}/api/drawings/${id}/history?key=TE101&limit=1000`)).json();

    assert.ok(hist.total <= 50, `容量封顶：total=${hist.total} 应 <= 50`);
    assert.ok(!hist.items.some((p) => p.v === '999'), '过期点位（2h 前）应被保留期清理');
    assert.equal(hist.oldest, hist.items[0]?.t, 'oldest 应为数据最早时间');
    assert.equal(hist.newest, hist.items[hist.items.length - 1]?.t, 'newest 应为数据最晚时间');
    // 封顶保留最新：最早的 999 已清，剩余应包含最新写入的末尾值
    assert.ok(hist.items.some((p) => p.v === '59'), '封顶后应保留最新点位');
  });
}

test('历史容量与保留策略 - file', { timeout: 30000 }, async () => {
  await runSuite('file');
});

test('历史容量与保留策略 - sqlite', { timeout: 30000 }, async () => {
  await runSuite('sqlite');
});

test('历史容量与保留策略 - postgres', { timeout: 30000 }, { skip: PG_URL ? false : '未设置 TEST_DATABASE_URL / DATABASE_URL，跳过 PostgreSQL 测试' }, async () => {
  await runSuite('postgres');
});
