/**
 * PostgreSQL 压测调度（自包含）：
 * - 未设置 DATABASE_URL / PG_TEST_URL 时启动本机临时 PostgreSQL 实例；
 * - 以 STORE_DRIVER=postgres 运行 stress.mjs（50 图 × 200 点位 + 单图浏览器运行态，15 项），
 *   结果写入 e2e/results/stress-postgres-report.json 与 stress-screenshot.png。
 *
 * 用法：
 *   node pg-stress.mjs
 *   DATABASE_URL=postgres://user:pass@host:5432/db node pg-stress.mjs
 */
import crypto from 'crypto';
import path from 'path';
import { spawn, spawnSync } from 'child_process';
import { HERE, REPO_ROOT } from './lib/harness.mjs';
import { startTempPostgres } from './lib/pg-temp.mjs';

const externalUrl = process.env.DATABASE_URL || process.env.PG_TEST_URL || '';
const schema = `df_pg_stress_${crypto.randomBytes(3).toString('hex')}`;
let temp = null;
let databaseUrl = externalUrl;

if (!databaseUrl) {
  console.log('[PG-STRESS] 未设置 DATABASE_URL，启动本机临时 PostgreSQL 实例...');
  try {
    temp = await startTempPostgres();
  } catch (err) {
    console.error('[PG-STRESS] 无法启动临时 PostgreSQL：' + err.message);
    process.exit(1);
  }
  databaseUrl = temp.databaseUrl;
  console.log(`[PG-STRESS] 临时实例就绪：${databaseUrl}（schema=${schema}）`);
} else {
  console.log(`[PG-STRESS] 使用外部 PostgreSQL：${externalUrl.replace(/\/\/[^@/]+@/, '//***@')}（schema=${schema}）`);
}

const code = await new Promise((resolve) => {
  const child = spawn(process.execPath, [path.join(HERE, 'stress.mjs')], {
    cwd: HERE,
    stdio: 'inherit',
    env: {
      ...process.env,
      STORE_DRIVER: 'postgres',
      DATABASE_URL: databaseUrl,
      PGSCHEMA: schema,
    },
  });
  child.on('exit', (c) => resolve(c ?? 1));
  child.on('error', (e) => {
    console.error('[PG-STRESS] spawn error:', e.message);
    resolve(1);
  });
});

function dropSchema() {
  const script =
    'const {Client}=require("pg");(async()=>{const c=new Client({connectionString:process.argv[1]});' +
    'await c.connect();await c.query(`DROP SCHEMA IF EXISTS "' +
    schema +
    '" CASCADE`);await c.end();})().catch((e)=>{console.error(e.message);process.exit(1)})';
  const r = spawnSync(process.execPath, ['-e', script, databaseUrl], {
    cwd: path.join(REPO_ROOT, 'diagram-flow-server'),
    stdio: 'inherit',
  });
  if (r.status !== 0) console.error('[PG-STRESS] 清理 schema 失败（可忽略）');
}

if (externalUrl) dropSchema();
if (temp) await temp.stop();
process.exit(code);
