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

/**
 * 报警事件与历史点位：file / sqlite / postgres 三驱动同一 API 契约验证。
 * PostgreSQL 未配置 TEST_DATABASE_URL / DATABASE_URL 时自动跳过。
 */
const PG_URL = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || '';

function sampleDrawing() {
  return {
    name: '报警测试图纸',
    datasources: [
      { id: 'plc', name: 'EMQX', type: 'MQTT', dataPoints: [{ key: 'TE101', name: '供水温度', type: 'float' }] },
    ],
    pens: [{ id: 'T101', text: '---' }],
  };
}

const jsonInit = (body, headers = {}) => ({
  headers: { 'Content-Type': 'application/json', ...headers },
  body: JSON.stringify(body),
});

async function withServer(driver, fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `df-alarm-${driver}-`));
  let store;
  if (driver === 'file') store = new DrawingStore(dir);
  else if (driver === 'sqlite') store = new SqliteStore(dir);
  else {
    const schema = `df_alarm_${crypto.randomBytes(3).toString('hex')}`;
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

async function runAlarmSuite(driver) {
  await withServer(driver, async ({ base }) => {
    const created = await (
      await fetch(`${base}/api/drawings`, {
        method: 'POST',
        ...jsonInit({ name: '报警图纸', data: sampleDrawing() }),
      })
    ).json();
    const id = created.id;
    assert.ok(id);

    // 写入两条报警事件（缺 type / 非法 pointKey 的被拒）
    const bad = await fetch(`${base}/api/drawings/${id}/alarm-events`, {
      method: 'POST',
      ...jsonInit({ events: [{ dsId: 'plc', pointKey: 'TE101', type: 'bogus', level: 'critical' }] }),
    });
    assert.equal(bad.status, 400);

    const raised = await (
      await fetch(`${base}/api/drawings/${id}/alarm-events`, {
        method: 'POST',
        ...jsonInit({
          events: [
            {
              dsId: 'plc',
              dsName: 'EMQX',
              pointKey: 'TE101',
              pointName: '供水温度',
              type: 'high',
              level: 'critical',
              message: '温度超限',
              value: '85.5',
              startedAt: Date.now() - 1000,
            },
            {
              dsId: 'plc',
              pointKey: 'PT101',
              type: 'low',
              level: 'warning',
              message: '压力低',
              value: '0.05',
            },
          ],
        }),
      })
    ).json();
    assert.equal(raised.items.length, 2);
    const evHigh = raised.items.find((x) => x.pointKey === 'TE101');
    assert.ok(evHigh.id.startsWith('evt_'));
    assert.equal(evHigh.state, 'active');

    // 查询：状态过滤
    const active = await (await fetch(`${base}/api/drawings/${id}/alarm-events?status=active`)).json();
    assert.equal(active.total, 2);

    // 确认 + 审计
    const acked = await (
      await fetch(`${base}/api/drawings/${id}/alarm-events/ack`, {
        method: 'POST',
        ...jsonInit({ eventId: evHigh.id, by: 'operator-a' }, { 'X-Actor': 'op-a' }),
      })
    ).json();
    assert.ok(acked.ackAt);
    assert.equal(acked.ackBy, 'operator-a');
    // 幂等：二次确认不改变 ackAt
    const acked2 = await (
      await fetch(`${base}/api/drawings/${id}/alarm-events/ack`, {
        method: 'POST',
        ...jsonInit({ eventId: evHigh.id }),
      })
    ).json();
    assert.equal(acked2.ackAt, acked.ackAt);

    const audit = await (await fetch(`${base}/api/audit?action=alarm.ack`)).json();
    assert.ok(audit.items.some((x) => x.drawingId === id && x.action === 'alarm.ack'));

    // 未确认的 cleared（模拟恢复）
    const clearRes = await (
      await fetch(`${base}/api/drawings/${id}/alarm-events`, {
        method: 'POST',
        ...jsonInit({
          events: [
            {
              dsId: 'plc',
              pointKey: 'PT101',
              type: 'low',
              level: 'warning',
              message: '压力低恢复',
            },
          ],
        }),
      })
    ).json();
    const pt = clearRes.items[0];
    assert.ok(pt.id);

    const unacked = await (await fetch(`${base}/api/drawings/${id}/alarm-events?status=unacked`)).json();
    assert.ok(unacked.total >= 1);

    // 历史点位：写入 + 幂等覆盖 + 过滤
    const t0 = Date.now() - 60000;
    const saved = await (
      await fetch(`${base}/api/drawings/${id}/history`, {
        method: 'POST',
        ...jsonInit({
          points: [
            { key: 'TE101', t: t0, v: '82.1' },
            { key: 'TE101', t: t0 + 5000, v: '85.5' },
            { key: 'TE101', t: t0 + 5000, v: '85.6' }, // 同 (key,t) 幂等覆盖
            { key: 'PT101', t: t0 + 9000, v: '0.05' },
            { key: 'BAD\u0000KEY', t: t0, v: '1' }, // 非法 key 跳过
          ],
        }),
      })
    ).json();
    assert.equal(saved.saved, 4);

    const hist = await (
      await fetch(`${base}/api/drawings/${id}/history?key=TE101&limit=100`)
    ).json();
    assert.equal(hist.items.length, 2); // 同 (key,t) 覆盖后仅 2 条
    assert.equal(hist.items[0].v, '82.1');
    assert.equal(hist.items[1].v, '85.6');

    const histRange = await (
      await fetch(`${base}/api/drawings/${id}/history?from=${t0 + 6000}&to=${t0 + 20000}`)
    ).json();
    assert.equal(histRange.items.length, 1);
    assert.equal(histRange.items[0].key, 'PT101');

    // comm（数据源级通信故障）事件：类型合法、pointKey 用 dsId、可确认可恢复
    const commRes = await (
      await fetch(`${base}/api/drawings/${id}/alarm-events`, {
        method: 'POST',
        ...jsonInit({
          events: [
            {
              dsId: 'plc',
              dsName: 'EMQX',
              pointKey: 'plc',
              pointName: 'EMQX',
              type: 'comm',
              level: 'critical',
              message: '数据源通信中断',
            },
          ],
        }),
      })
    ).json();
    const commEv = commRes.items[0];
    assert.equal(commEv.type, 'comm');
    const commAck = await (
      await fetch(`${base}/api/drawings/${id}/alarm-events/ack`, {
        method: 'POST',
        ...jsonInit({ eventId: commEv.id, by: 'operator-a' }),
      })
    ).json();
    assert.ok(commAck.ackAt);
    const commClose = await (
      await fetch(`${base}/api/drawings/${id}/alarm-events/${commEv.id}`, {
        method: 'PATCH',
        ...jsonInit({ endedAt: Date.now() }),
      })
    ).json();
    assert.equal(commClose.state, 'cleared_acked');

    // 删除图纸：报警与历史同步清理
    await fetch(`${base}/api/drawings/${id}`, { method: 'DELETE' });
    const after = await fetch(`${base}/api/drawings/${id}/alarm-events`);
    assert.equal(after.status, 404);
  });
}

test('file 驱动：报警事件/确认/审计 + 历史点位契约', async () => {
  await runAlarmSuite('file');
});

test('sqlite 驱动：报警事件/确认/审计 + 历史点位契约', async () => {
  await runAlarmSuite('sqlite');
});

const pgSkip = PG_URL ? false : '未设置 TEST_DATABASE_URL / DATABASE_URL，跳过 PostgreSQL 测试';
test('postgres 驱动：报警事件/确认/审计 + 历史点位契约', { skip: pgSkip }, async () => {
  await runAlarmSuite('postgres');
});
