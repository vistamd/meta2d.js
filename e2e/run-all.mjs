/**
 * 顺序运行端到端套件：
 *   node run-all.mjs                      默认功能套件（e2e / delivery-e2e / link-e2e / hot-update-e2e / store-e2e / silent-e2e / usability-e2e / alarm-e2e）
 *   node run-all.mjs all                  含压测（stress）
 *   node run-all.mjs hot-update-e2e       只跑指定套件（可多个，顺序执行）
 */
import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import { HERE, REPO_ROOT } from './lib/harness.mjs';

const distDir = path.join(REPO_ROOT, 'diagram-flow/dist');
if (!fs.existsSync(path.join(distDir, 'index.html'))) {
  console.error(`[RUN-ALL] 未找到 ${distDir}/index.html，请先构建：pnpm --filter diagram-flow build`);
  process.exit(1);
}

const ALL_SUITES = ['e2e', 'delivery-e2e', 'link-e2e', 'hot-update-e2e', 'store-e2e', 'silent-e2e', 'usability-e2e', 'alarm-e2e', 'auth-e2e', 'lock-e2e', 'conflict-e2e', 'users-e2e', 'stress'];
const DEFAULT_SUITES = ['e2e', 'delivery-e2e', 'link-e2e', 'hot-update-e2e', 'store-e2e', 'silent-e2e', 'usability-e2e', 'alarm-e2e', 'auth-e2e', 'lock-e2e', 'conflict-e2e', 'users-e2e'];
const names = process.argv.slice(2).filter((a) => !a.startsWith('-'));
const suites = names.length
  ? names.flatMap((n) => (n === 'all' ? ALL_SUITES : [n]))
  : DEFAULT_SUITES;

const results = [];
for (const name of suites) {
  const script = name.endsWith('.mjs') ? name : `${name}.mjs`;
  console.log(`\n========== ${script} ==========`);
  const t0 = Date.now();
  const code = await new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(HERE, script)], {
      cwd: HERE,
      stdio: 'inherit',
      env: process.env,
    });
    child.on('exit', (c, signal) => resolve(c ?? (signal ? 1 : 0)));
    child.on('error', (e) => {
      console.error('[RUN-ALL] spawn error:', e.message);
      resolve(1);
    });
  });
  results.push({ suite: script, code, seconds: Number(((Date.now() - t0) / 1000).toFixed(1)) });
}

console.log('\n========== E2E SUMMARY ==========');
for (const r of results) {
  console.log(`${r.code === 0 ? 'PASS' : 'FAIL'}  ${r.suite}  (${r.seconds}s)`);
}
const failed = results.filter((r) => r.code !== 0);
process.exit(failed.length ? 1 : 0);
