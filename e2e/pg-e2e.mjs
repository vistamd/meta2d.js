/**
 * PostgreSQL 端到端验证调度（自包含）：
 * - 未设置 DATABASE_URL / PG_TEST_URL 时，调用 lib/pg-temp.mjs 启动本机临时 PostgreSQL 实例；
 * - 设置后直接连接指定库（每次使用独立 PGSCHEMA，结束后清理）；
 * - 以 STORE_DRIVER=postgres 运行 store-e2e.mjs（多站点/审计/凭据清理/重启持久化，18 项），
 *   结果写入 e2e/results/pg-e2e-report.json。
 *
 * 用法：
 *   node pg-e2e.mjs
 *   DATABASE_URL=postgres://user:pass@host:5432/db node pg-e2e.mjs
 */
import crypto from 'crypto';
import path from 'path';
import { spawn, spawnSync } from 'child_process';
import { HERE, REPO_ROOT } from './lib/harness.mjs';
import { startTempPostgres } from './lib/pg-temp.mjs';

const externalUrl = process.env.DATABASE_URL || process.env.PG_TEST_URL || '';
const schema = `df_pg_e2e_${crypto.randomBytes(3).toString('hex')}`;
let temp = null;
let databaseUrl = externalUrl;

if (!databaseUrl) {
  console.log('[PG-E2E] 未设置 DATABASE_URL，启动本机临时 PostgreSQL 实例...');
  try {
    temp = await startTempPostgres();
  } catch (err) {
    console.error('[PG-E2E] 无法启动临时 PostgreSQL：' + err.message);
    process.exit(1);
  }
  databaseUrl = temp.databaseUrl;
  console.log(`[PG-E2E] 临时实例就绪：${databaseUrl}（schema=${schema}）`);
} else {
  console.log(`[PG-E2E] 使用外部 PostgreSQL：${externalUrl.replace(/\/\/[^@/]+@/, '//***@')}（schema=${schema}）`);
}

const code = await new Promise((resolve) => {
  const child = spawn(process.execPath, [path.join(HERE, 'store-e2e.mjs')], {
    cwd: HERE,
    stdio: 'inherit',
    env: {
      ...process.env,
      STORE_DRIVER: 'postgres',
      DATABASE_URL: databaseUrl,
      PGSCHEMA: schema,
      STORE_REPORT: 'pg-e2e-report.json',
    },
  });
  child.on('exit', (c) => resolve(c ?? 1));
  child.on('error', (e) => {
    console.error('[PG-E2E] spawn error:', e.message);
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
  if (r.status !== 0) console.error('[PG-E2E] 清理 schema 失败（可忽略）');
}

if (externalUrl) dropSchema();
if (temp) await temp.stop();
process.exit(code);
