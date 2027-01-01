/**
 * 规模压测（可复现）：50 张图纸 × 每张 200 个绑定点位。
 *
 * 覆盖两段：
 * A. 后端存储与接口：种子写入、列表、当前版/发布版读取、更新、发布、
 *    同图并发乐观锁、以及模拟 50 个运行页的发布元数据轮询（热更新探测）。
 * B. 浏览器运行态：打开 1 张 200 点位发布版图纸，测量加载耗时、MQTT 连接、
 *    200 点位 × 20Hz 突发推数后的全量收敛，以及 5 次单帧端到端延迟。
 *
 * 端口：Broker TCP 1887 / WS 9005 / status 9105；后端 3113；静态 5194；CDP 9227。
 * 结果写入 e2e/results/stress-report.json（STORE_DRIVER=sqlite 时为 stress-sqlite-report.json，
 * PostgreSQL 时为 stress-postgres-report.json）与 stress-screenshot.png；
 * 门槛（SLO）为宽松值，便于在 CI 共享机型上复现，超出即判定失败。
 */
import mqtt from 'mqtt';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  REPO_ROOT,
  sleep,
  waitFor,
  launchChrome,
  connectCdp,
  spawnNode,
  writeReport,
  saveScreenshot,
} from './lib/harness.mjs';

const DRAWINGS = Number(process.env.STRESS_DRAWINGS || 50);
const POINTS = Number(process.env.STRESS_POINTS || 200);
const CDP_PORT = 9227;
const API_PORT = 3113;
const STATIC_PORT = 5194;
const BROKER_TCP = 1887;
const BROKER_WS = 9005;
const BROKER_STATUS_PORT = 9105;
const API = `http://127.0.0.1:${API_PORT}`;
const STATIC = `http://127.0.0.1:${STATIC_PORT}`;
const VIEW_URL = `${STATIC}/view`;
const BROKER_STATUS = `http://127.0.0.1:${BROKER_STATUS_PORT}/status`;
const TMP = path.join(os.tmpdir(), `df-stress-${process.pid}`);
const USER_DIR = path.join(TMP, 'chrome');
const DATA_DIR = path.join(TMP, 'data');
/** 存储驱动：默认 file（既有基线）；sqlite / postgres（需 DATABASE_URL、PGSCHEMA）时另写报告 */
const DRIVER = (process.env.STORE_DRIVER || 'file').toLowerCase();
const REPORT_NAME =
  DRIVER === 'sqlite'
    ? 'stress-sqlite-report.json'
    : DRIVER === 'postgres'
      ? 'stress-postgres-report.json'
      : 'stress-report.json';

const SLO = {
  listP95Ms: 1500,
  getReleaseP95Ms: 800,
  metaP95Ms: 500,
  updateP95Ms: 800,
  releaseP95Ms: 800,
  browserLoadMs: 20000,
  burstSyncMs: 8000,
  e2eLatencyP95Ms: 1500,
};

const pad3 = (n) => String(n).padStart(3, '0');
const round = (n) => Math.round(n * 10) / 10;
const pointKey = (i) => `TE${pad3(i + 1)}`;
const penId = (i) => `T${pad3(i + 1)}`;
/** 帧 seq 下第 i 个点位的期望值（整数，避免浮点格式化差异） */
const expectedValue = (i, seq) => 1000 + i * 10 + seq;

const report = {
  startedAt: new Date().toISOString(),
  driver: DRIVER,
  env: { node: process.version, platform: process.platform, arch: process.arch },
  config: {
    drawings: DRAWINGS,
    pointsPerDrawing: POINTS,
    seedConcurrency: 10,
    readConcurrency: 10,
    metaPollConcurrency: 50,
    metaPollRounds: 10,
    burstFrames: 20,
    burstIntervalMs: 50,
    e2eSamples: 5,
  },
  thresholds: SLO,
  backend: {},
  browser: null,
  checks: [],
  errors: [],
};

function check(name, ok, detail = '') {
  report.checks.push({ name, ok, detail });
  console.log(`[STRESS] ${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' -> ' + detail : ''}`);
  return ok;
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return round(sorted[idx]);
}

function summarize(msList, errorCount = 0, extra = {}) {
  const arr = msList.filter((n) => Number.isFinite(n)).sort((a, b) => a - b);
  const total = msList.length;
  return {
    count: total,
    errors: errorCount,
    errorRate: total ? Math.round((errorCount / total) * 10000) / 10000 : 0,
    min: arr.length ? round(arr[0]) : 0,
    avg: arr.length ? round(arr.reduce((a, b) => a + b, 0) / arr.length) : 0,
    p50: percentile(arr, 0.5),
    p95: percentile(arr, 0.95),
    p99: percentile(arr, 0.99),
    max: arr.length ? round(arr[arr.length - 1]) : 0,
    ...extra,
  };
}

async function runPool(items, concurrency, worker) {
  const results = new Array(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const i = next++;
      if (i >= items.length) return;
      results[i] = await worker(items[i], i);
    }
  });
  await Promise.all(runners);
  return results;
}

async function timedFetch(url, init = {}) {
  const t0 = performance.now();
  try {
    const res = await fetch(url, init);
    const text = await res.text();
    return { ok: res.ok, status: res.status, ms: performance.now() - t0, bytes: Buffer.byteLength(text), text, error: '' };
  } catch (err) {
    return { ok: false, status: 0, ms: performance.now() - t0, bytes: 0, text: '', error: String(err?.message || err) };
  }
}

function makeStressDrawing(idx) {
  const dataPoints = [];
  const pens = [];
  for (let i = 0; i < POINTS; i++) {
    const key = pointKey(i);
    dataPoints.push({ key, name: `测点 ${key}`, type: 'float' });
    pens.push({
      id: penId(i),
      type: 0,
      x: 20 + (i % 20) * 150,
      y: 20 + Math.floor(i / 20) * 70,
      width: 130,
      height: 50,
      text: '--',
      background: '#E6F1FB',
      fill: '#E6F1FB',
      color: '#1F2D3D',
      fontSize: 12,
      properties: [{ key: 'text', label: key, type: 'float', bind: { id: key } }],
    });
  }
  return {
    name: `压测图纸-${pad3(idx + 1)}`,
    datasources: [
      {
        id: 'plc',
        name: `压测数据源-${idx + 1}`,
        type: 'MQTT',
        connectConfig: {
          url: `ws://127.0.0.1:${BROKER_WS}/mqtt`,
          topics: `stress/${idx}/#`,
          options: { clientId: `stress-${idx}`, reconnectPeriod: 1000 },
        },
        dataPoints,
        enable: true,
        watchdog: { timeoutMs: 10000 },
      },
    ],
    pens,
  };
}

async function waitForFast(fn, timeoutMs, label, intervalMs = 30) {
  const start = Date.now();
  let last;
  while (Date.now() - start < timeoutMs) {
    try {
      last = await fn();
      if (last) return last;
    } catch (e) {
      last = e?.message || e;
    }
    await sleep(intervalMs);
  }
  throw new Error(`TIMEOUT waiting for ${label} (last=${JSON.stringify(last)})`);
}

let broker, backend, staticSrv, chrome, pub;

try {
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.mkdirSync(USER_DIR, { recursive: true });
  fs.mkdirSync(DATA_DIR, { recursive: true });

  broker = spawnNode('broker.mjs', {
    env: {
      MQTT_TCP_PORT: String(BROKER_TCP),
      MQTT_WS_PORT: String(BROKER_WS),
      MQTT_STATUS_PORT: String(BROKER_STATUS_PORT),
    },
  });
  broker.stderr.on('data', (d) => process.stderr.write('[broker] ' + d));
  await waitFor(async () => (await fetch(BROKER_STATUS)).ok, 12000, 'broker ready');

  backend = spawnNode(path.join(REPO_ROOT, 'diagram-flow-server/server.mjs'), {
    cwd: path.join(REPO_ROOT, 'diagram-flow-server'),
    env: { PORT: String(API_PORT), DATA_DIR, STORE_DRIVER: DRIVER },
  });
  backend.stderr.on('data', (d) => process.stderr.write('[api] ' + d));
  await waitFor(async () => (await fetch(`${API}/api/health`)).ok, 12000, 'backend ready');

  staticSrv = spawnNode('static-server.mjs', {
    env: { STATIC_PORT: String(STATIC_PORT), API_TARGET: API },
  });
  staticSrv.stderr.on('data', (d) => process.stderr.write('[static] ' + d));
  await waitFor(async () => (await fetch(`${STATIC}/api/health`)).ok, 12000, 'static proxy ready');

  // ================= A. 后端：50 图 × 200 点位 =================

  // A1 种子写入（并发 10）
  console.log(`\n[STRESS] A1 种子写入 ${DRAWINGS} 张图纸 × ${POINTS} 点位 ...`);
  const seedStart = performance.now();
  const seeds = await runPool(Array.from({ length: DRAWINGS }, (_, i) => i), 10, async (i) => {
    const data = makeStressDrawing(i);
    const body = JSON.stringify({ name: data.name, data, note: 'stress-seed' });
    const r = await timedFetch(`${API}/api/drawings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
    });
    let parsed = null;
    try {
      parsed = r.text ? JSON.parse(r.text) : null;
    } catch {
      parsed = null;
    }
    return { i, ok: r.ok && parsed?.id, status: r.status, ms: r.ms, bytes: r.bytes, reqBytes: Buffer.byteLength(body), id: parsed?.id, version: parsed?.version, error: r.error || parsed?.error || '' };
  });
  const seedOk = seeds.filter((s) => s.ok);
  const drawings = seedOk.map((s) => ({ id: s.id, idx: s.i, version: 1 }));
  report.backend.seed = summarize(seeds.map((s) => s.ms), seeds.length - seedOk.length, {
    totalMs: round(performance.now() - seedStart),
    totalRequestBytes: seeds.reduce((a, s) => a + s.reqBytes, 0),
    avgRequestBytes: Math.round(seeds.reduce((a, s) => a + s.reqBytes, 0) / seeds.length),
    maxRequestBytes: Math.max(...seeds.map((s) => s.reqBytes)),
  });
  check('A1 种子写入全部成功', seedOk.length === DRAWINGS, `${seedOk.length}/${DRAWINGS}，总耗时 ${report.backend.seed.totalMs}ms，单图约 ${report.backend.seed.avgRequestBytes} B`);
  if (seedOk.length !== DRAWINGS) throw new Error('种子写入失败，压测无法继续');

  // A2 列表
  console.log('[STRESS] A2 图纸列表读取（20 次，并发 8）...');
  const listResults = await runPool(Array.from({ length: 20 }, (_, i) => i), 8, async () => {
    const r = await timedFetch(`${API}/api/drawings`);
    let n = 0;
    try {
      n = JSON.parse(r.text).items.length;
    } catch {
      n = -1;
    }
    return { ...r, n };
  });
  report.backend.list = summarize(listResults.map((r) => r.ms), listResults.filter((r) => !r.ok || r.n !== DRAWINGS).length, {
    listSize: listResults[0]?.n ?? 0,
    responseBytes: listResults[0]?.bytes ?? 0,
  });

  // A3 当前版读取（每图 3 次 = 150 次，并发 10）
  console.log('[STRESS] A3 图纸当前版读取（150 次，并发 10）...');
  const readItems = [];
  for (let round = 0; round < 3; round++) for (const d of drawings) readItems.push(d);
  const readResults = await runPool(readItems, 10, async (d) => {
    const r = await timedFetch(`${API}/api/drawings/${d.id}`);
    let ok = r.ok;
    let bytes = r.bytes;
    try {
      const j = JSON.parse(r.text);
      ok = ok && j.version === 1 && j.data?.pens?.length === POINTS && j.data?.datasources?.[0]?.dataPoints?.length === POINTS;
    } catch {
      ok = false;
    }
    return { ...r, ok, bytes };
  });
  report.backend.getCurrent = summarize(readResults.map((r) => r.ms), readResults.filter((r) => !r.ok).length, {
    responseBytes: readResults[0]?.bytes ?? 0,
  });

  // A4 更新（50 次，并发 10，每个图 1 次 → v2）
  console.log('[STRESS] A4 保存新版本（50 次，并发 10）...');
  const updResults = await runPool(drawings, 10, async (d) => {
    const data = makeStressDrawing(d.idx);
    const r = await timedFetch(`${API}/api/drawings/${d.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ data, baseVersion: 1, note: 'stress-v2' }),
    });
    let version = null;
    try {
      version = JSON.parse(r.text).version;
    } catch {
      version = null;
    }
    return { ...r, ok: r.ok && version === 2, version };
  });
  const updOk = updResults.filter((r) => r.ok).length;
  for (const d of drawings) d.version = 2;
  for (const d of drawings.slice(0, 6)) d.version = 3; // 下面冲突测试成功的 6 张
  report.backend.update = summarize(updResults.map((r) => r.ms), updResults.length - updOk, { okCount: updOk });
  check('A4 更新全部成功（50/50 → v2）', updOk === DRAWINGS, `errors=${updResults.length - updOk}`);

  // A5 同图并发乐观锁：6 张图 × 6 并发 PUT（相同 baseVersion=2），应各为 1×200 + 5×409
  console.log('[STRESS] A5 同图并发写入（6 图 × 6 并发，baseVersion=2）...');
  const conflictTargets = drawings.slice(0, 6);
  const conflictPer = await Promise.all(
    conflictTargets.map(async (d) => {
      const data = makeStressDrawing(d.idx);
      const body = JSON.stringify({ data, baseVersion: 2, note: 'stress-race' });
      const rs = await Promise.all(
        Array.from({ length: 6 }, () =>
          timedFetch(`${API}/api/drawings/${d.id}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body,
          })
        )
      );
      const meta = await (await fetch(`${API}/api/drawings/${d.id}/meta`)).json();
      return {
        id: d.id,
        statuses: rs.map((r) => r.status),
        ms: rs.map((r) => r.ms),
        finalVersion: meta.currentVersion,
      };
    })
  );
  const conflictOk = conflictPer.every(
    (c) =>
      c.statuses.filter((s) => s === 200).length === 1 &&
      c.statuses.filter((s) => s === 409).length === 5 &&
      c.finalVersion === 3
  );
  report.backend.updateConflict = {
    drawings: conflictTargets.length,
    attemptsPerDrawing: 6,
    allOk: conflictOk,
    samples: conflictPer.map((c) => ({ finalVersion: c.finalVersion, statuses: c.statuses.sort() })),
  };
  check('A5 同图并发写入无丢写（各 1×200 + 5×409，最终 v3）', conflictOk);

  // A6 发布（50 次，并发 10）
  console.log('[STRESS] A6 发布当前版本（50 次，并发 10）...');
  const relResults = await runPool(drawings, 10, async (d) => {
    const r = await timedFetch(`${API}/api/drawings/${d.id}/release`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    let releaseVersion = null;
    try {
      releaseVersion = JSON.parse(r.text).releaseVersion;
    } catch {
      releaseVersion = null;
    }
    return { ...r, ok: r.ok && releaseVersion === d.version, releaseVersion };
  });
  report.backend.release = summarize(relResults.map((r) => r.ms), relResults.filter((r) => !r.ok).length, {
    releaseVersionDistribution: {
      '2': relResults.filter((r) => r.releaseVersion === 2).length,
      '3': relResults.filter((r) => r.releaseVersion === 3).length,
    },
  });
  check('A6 发布全部成功且版本正确', relResults.every((r) => r.ok), `v3=${relResults.filter((r) => r.releaseVersion === 3).length}, v2=${relResults.filter((r) => r.releaseVersion === 2).length}`);

  // A7 发布版读取（每图 2 次 = 100 次，并发 10）
  console.log('[STRESS] A7 发布版读取（100 次，并发 10）...');
  const relReadItems = [];
  for (let round = 0; round < 2; round++) for (const d of drawings) relReadItems.push(d);
  const relReadResults = await runPool(relReadItems, 10, async (d) => {
    const r = await timedFetch(`${API}/api/drawings/${d.id}?release=1`);
    let ok = r.ok;
    try {
      const j = JSON.parse(r.text);
      ok = ok && j.version === d.version && j.releaseVersion === d.version && typeof j.releasedAt === 'number';
    } catch {
      ok = false;
    }
    return { ...r, ok };
  });
  report.backend.getRelease = summarize(relReadResults.map((r) => r.ms), relReadResults.filter((r) => !r.ok).length, {
    responseBytes: relReadResults[0]?.bytes ?? 0,
  });

  // A8 发布元数据轮询：50 图 × 10 轮 = 500 次，并发 50（模拟 50 个运行页同时探测热更新）
  console.log('[STRESS] A8 发布元数据轮询（50 图 × 10 轮 = 500 次，并发 50）...');
  const metaItems = [];
  for (let round = 0; round < 10; round++) for (const d of drawings) metaItems.push(d);
  const pollStart = performance.now();
  const metaResults = await runPool(metaItems, 50, async (d) => {
    const r = await timedFetch(`${API}/api/drawings/${d.id}/meta`);
    let ok = r.ok;
    try {
      const j = JSON.parse(r.text);
      ok = ok && j.releaseVersion === d.version && j.id === d.id && typeof j.releasedAt === 'number' && j.data === undefined;
    } catch {
      ok = false;
    }
    return { ...r, ok };
  });
  const pollElapsed = performance.now() - pollStart;
  report.backend.metaPoll = summarize(metaResults.map((r) => r.ms), metaResults.filter((r) => !r.ok).length, {
    concurrency: 50,
    totalRequests: metaResults.length,
    elapsedMs: round(pollElapsed),
    rps: round((metaResults.length / pollElapsed) * 1000),
    responseBytes: metaResults[0]?.bytes ?? 0,
  });
  console.log(
    `[STRESS] meta: p50=${report.backend.metaPoll.p50}ms p95=${report.backend.metaPoll.p95}ms p99=${report.backend.metaPoll.p99}ms rps=${report.backend.metaPoll.rps} bytes=${report.backend.metaPoll.responseBytes}`
  );

  check('A2 列表读取 p95 ≤ 阈值且无错误', report.backend.list.errors === 0 && report.backend.list.p95 <= SLO.listP95Ms, `p95=${report.backend.list.p95}ms`);
  check('A3 当前版读取 p95 ≤ 阈值且无错误', report.backend.getCurrent.errors === 0 && report.backend.getCurrent.p95 <= SLO.getReleaseP95Ms, `p95=${report.backend.getCurrent.p95}ms`);
  check('A4 保存新版本 p95 ≤ 阈值', report.backend.update.errors === 0 && report.backend.update.p95 <= SLO.updateP95Ms, `p95=${report.backend.update.p95}ms`);
  check('A6 发布 p95 ≤ 阈值', report.backend.release.errors === 0 && report.backend.release.p95 <= SLO.releaseP95Ms, `p95=${report.backend.release.p95}ms`);
  check('A7 发布版读取 p95 ≤ 阈值且版本正确', report.backend.getRelease.errors === 0 && report.backend.getRelease.p95 <= SLO.getReleaseP95Ms, `p95=${report.backend.getRelease.p95}ms`);
  check('A8 发布元数据轮询 500 次无错误且 p95 ≤ 阈值', report.backend.metaPoll.errors === 0 && report.backend.metaPoll.p95 <= SLO.metaP95Ms, `p95=${report.backend.metaPoll.p95}ms, rps=${report.backend.metaPoll.rps}`);

  // ================= B. 浏览器：单图 200 点位运行态 =================
  console.log('\n[STRESS] B 浏览器运行态：单图 200 点位加载与 MQTT 推数 ...');
  const target = drawings[0];
  chrome = launchChrome({ port: CDP_PORT, userDir: USER_DIR });
  const cdp = await connectCdp(CDP_PORT);
  const evalPage = (code) => cdp.eval(code);

  const navStart = performance.now();
  await cdp.send('Page.navigate', {
    url: `${VIEW_URL}?drawingId=${target.id}&release=1&poll=60000`,
  });
  await waitForFast(
    () => evalPage(`const m = document.querySelector('le5le-meta2d'); return !!m && m.penMap?.size === ${POINTS};`),
    30000,
    `${POINTS} pens loaded`
  );
  const loadMs = round(performance.now() - navStart);
  await sleep(300);
  const initial = await evalPage(`
    const m = document.querySelector('le5le-meta2d');
    return {
      pens: m.penMap.size,
      datasources: m.data.datasources?.length || 0,
      points: m.data.datasources?.[0]?.dataPoints?.length || 0,
      mode: m.options?.mode,
    };
  `);
  console.log(`[STRESS] 运行页加载 ${POINTS} 点位：${loadMs}ms`);

  await waitForFast(async () => {
    const s = await (await fetch(BROKER_STATUS)).json();
    return s.clients.some(([id]) => id === `stress-${target.idx}`);
  }, 15000, 'browser MQTT connected');
  const connectMs = round(performance.now() - navStart);
  check('B1 运行页 200 点位加载就绪', initial.pens === POINTS && initial.points === POINTS && initial.mode === 0 && loadMs <= SLO.browserLoadMs,
    `load=${loadMs}ms, pens=${initial.pens}, points=${initial.points}`);
  check('B2 浏览器 MQTT over WS 连接建立（200 点位数据源）', true, `connectMs=${connectMs}`);

  pub = await mqtt.connect(`mqtt://127.0.0.1:${BROKER_TCP}`, {
    clientId: 'stress-publisher',
    reconnectPeriod: 0,
  });
  await new Promise((resolve, reject) => { pub.once('connect', resolve); pub.once('error', reject); });
  const publishFrame = (seq) => {
    const payload = {};
    for (let i = 0; i < POINTS; i++) payload[pointKey(i)] = expectedValue(i, seq);
    return new Promise((resolve, reject) =>
      pub.publish(`stress/${target.idx}/telemetry`, JSON.stringify(payload), { qos: 0 }, (err) => (err ? reject(err) : resolve()))
    );
  };
  const checkAllPoints = (seq) =>
    evalPage(`
      const m = document.querySelector('le5le-meta2d');
      const bad = [];
      for (let i = 0; i < ${POINTS}; i++) {
        const id = 'T' + String(i + 1).padStart(3, '0');
        const pen = m.penMap.get(id);
        const exp = String(1000 + ${seq} + i * 10);
        if (!pen || String(pen.text) !== exp) bad.push({ id, got: pen ? String(pen.text) : null, exp });
      }
      return { total: ${POINTS}, matched: ${POINTS} - bad.length, bad: bad.slice(0, 5) };
    `);

  // B3 突发：20 帧 × 200 点位，每 50ms 一帧（约 4000 点位更新/秒）
  console.log(`[STRESS] B3 突发推数：20 帧 × ${POINTS} 点位 @ 50ms（约 ${Math.round(POINTS / 0.05).toLocaleString()} 点位/秒）...`);
  // 在页面内统计 valueUpdate 批次与图元更新项数量，验证突发期间不是只有最后一帧到达
  await evalPage(`
    const m = document.querySelector('le5le-meta2d');
    window.__stress = { batches: 0, penUpdates: 0 };
    window.__stressHandler = (vals) => {
      if (Array.isArray(vals)) {
        window.__stress.batches += 1;
        window.__stress.penUpdates += vals.length;
      }
    };
    m.on('valueUpdate', window.__stressHandler);
    return true;
  `);
  const burstFrames = 20;
  let sendAt = performance.now();
  for (let seq = 0; seq < burstFrames; seq++) {
    await publishFrame(seq);
    if (seq < burstFrames - 1) {
      const wait = 50 - (performance.now() - sendAt);
      if (wait > 0) await sleep(wait);
      sendAt = performance.now();
    }
  }
  const lastPublishDone = performance.now();
  const lastSeq = burstFrames - 1;
  const burstSync = await waitForFast(async () => {
    const r = await checkAllPoints(lastSeq);
    return r.matched === POINTS ? r : null;
  }, SLO.burstSyncMs, 'burst convergence');
  const burstSyncMs = round(performance.now() - lastPublishDone);
  const updateStats = await evalPage(`
    if (window.__stressHandler) document.querySelector('le5le-meta2d').off('valueUpdate', window.__stressHandler);
    return window.__stress;
  `);
  const expectedPenUpdates = burstFrames * POINTS;
  console.log(
    `[STRESS] 突发后全量收敛：${burstSyncMs}ms（${burstSync.matched}/${burstSync.total}）；valueUpdate 批次=${updateStats.batches}，图元更新项=${updateStats.penUpdates}（理论 ${expectedPenUpdates}）`
  );
  check(
    'B3 200 点位突发推数（20Hz × 1s）后全量收敛且无丢帧',
    burstSync.matched === POINTS &&
      burstSyncMs <= SLO.burstSyncMs &&
      updateStats.penUpdates >= expectedPenUpdates &&
      updateStats.batches >= burstFrames,
    `sync=${burstSyncMs}ms, matched=${burstSync.matched}/${burstSync.total}, batches=${updateStats.batches}, penUpdates=${updateStats.penUpdates}/${expectedPenUpdates}`
  );

  // B4 单帧端到端延迟：5 次独立发布，等待全部 200 点位更新为目标值
  const latencies = [];
  const latencyStartSeq = 100;
  for (let k = 0; k < 5; k++) {
    const seq = latencyStartSeq + k;
    await sleep(200);
    const t0 = performance.now();
    await publishFrame(seq);
    await waitForFast(async () => {
      const r = await checkAllPoints(seq);
      return r.matched === POINTS ? r : null;
    }, 5000, `e2e latency sample ${k}`);
    latencies.push(performance.now() - t0);
  }
  const e2e = summarize(latencies);
  console.log(`[STRESS] 单帧端到端延迟（200 点位全部到齐）：p50=${e2e.p50}ms p95=${e2e.p95}ms max=${e2e.max}ms`);
  check('B4 单帧 200 点位端到端延迟 p95 ≤ 阈值', e2e.p95 <= SLO.e2eLatencyP95Ms, `p50=${e2e.p50}ms, p95=${e2e.p95}ms, max=${e2e.max}ms`);

  // B5 链路 HUD 正常
  const hudText = await evalPage(`return document.querySelector('.df-link-bar')?.textContent?.trim() || '';`);
  check('B5 运行态链路 HUD 正常（200 点位数据源在线）', hudText.includes('实时链路正常'), hudText);

  report.browser = {
    drawingId: target.id,
    loadMs,
    connectMs,
    initial,
    burst: {
      frames: burstFrames,
      pointsPerFrame: POINTS,
      intervalMs: 50,
      pointsPerSecond: Math.round(POINTS / 0.05),
      syncMs: burstSyncMs,
      matched: burstSync.matched,
      total: burstSync.total,
      valueUpdateBatches: updateStats.batches,
      penUpdates: updateStats.penUpdates,
      expectedPenUpdates,
    },
    e2eLatency: e2e,
  };
  report.errors = cdp.errors;
  await saveScreenshot(cdp, 'stress-screenshot.png');

  const failed = report.checks.filter((c) => !c.ok);
  report.finishedAt = new Date().toISOString();
  report.passed = failed.length === 0;
  writeReport(REPORT_NAME, report);
  console.log(`\n[STRESS] ${report.passed ? 'ALL PASS' : 'FAILED'} (${report.checks.length - failed.length}/${report.checks.length} checks)`);
  if (failed.length) process.exitCode = 1;
} catch (err) {
  report.errors.push(String(err?.stack || err));
  report.finishedAt = new Date().toISOString();
  report.passed = false;
  writeReport(REPORT_NAME, report);
  console.error('[STRESS] FAILED:', err);
  process.exitCode = 1;
} finally {
  try { pub?.end(true); } catch {}
  try { chrome?.kill('SIGKILL'); } catch {}
  try { broker?.kill('SIGKILL'); } catch {}
  try { backend?.kill('SIGKILL'); } catch {}
  try { staticSrv?.kill('SIGKILL'); } catch {}
  await sleep(300);
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
}
