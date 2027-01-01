/**
 * C3 环境变量覆盖品牌实测：
 * 以 VITE_BRAND_NAME 构建到临时目录 → 真实浏览器检查页面标题与关于对话框 → 输出报告。
 * 运行：node e2e/c3-brand-check.mjs
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import {
  HERE,
  REPO_ROOT,
  sleep,
  waitFor,
  launchChrome,
  connectCdp,
  spawnNode,
} from './lib/harness.mjs';

const BRAND_NAME = 'YWCS 品牌覆盖预检';
const STATIC_PORT = 5197;
const CDP_PORT = 9230;
const TMP = path.join(os.tmpdir(), `ywcs-c3-${process.pid}`);
const DIST_DIR = path.join(TMP, 'dist');
const USER_DIR = path.join(TMP, 'chrome');
const OUTPUTS = path.join(REPO_ROOT, '..', 'outputs');
const EDITOR_URL = `http://127.0.0.1:${STATIC_PORT}/`;

const report = { startedAt: new Date().toISOString(), brandName: BRAND_NAME, checks: [], errors: [] };
function check(name, ok, detail = '') {
  report.checks.push({ name, ok, detail });
  console.log(`[C3] ${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' -> ' + detail : ''}`);
  if (!ok) throw new Error('C3 CHECK FAILED: ' + name + ' ' + detail);
}

let staticSrv, chrome;
try {
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.mkdirSync(USER_DIR, { recursive: true });

  const appDir = path.join(REPO_ROOT, 'diagram-flow');
  const viteBin = path.join(appDir, 'node_modules/vite/bin/vite.js');
  const build = spawnSync(process.execPath, [viteBin, 'build', '--outDir', DIST_DIR], {
    cwd: appDir,
    env: { ...process.env, VITE_BRAND_NAME: BRAND_NAME },
    encoding: 'utf8',
  });
  if (build.status !== 0) throw new Error('vite build failed: ' + (build.stderr || build.stdout));
  check('自定义品牌构建成功', fs.existsSync(path.join(DIST_DIR, 'index.html')),
    `VITE_BRAND_NAME=${BRAND_NAME}`);

  staticSrv = spawnNode('static-server.mjs', {
    env: { STATIC_PORT: String(STATIC_PORT), DIST_DIR },
  });
  staticSrv.stderr.on('data', (d) => process.stderr.write('[static] ' + d));
  await waitFor(async () => (await fetch(EDITOR_URL)).ok, 12000, 'brand dist server ready');

  chrome = launchChrome({ port: CDP_PORT, userDir: USER_DIR });
  const cdp = await connectCdp(CDP_PORT);
  await cdp.send('Page.navigate', { url: EDITOR_URL });
  await waitFor(() => cdp.eval(`return !!document.querySelector('le5le-meta2d')?.setMode;`), 30000, 'editor ready');
  await sleep(400);

  const title = await cdp.eval(`return document.title;`);
  check('页面标题显示新品牌', title === BRAND_NAME, `title=${title}`);

  await cdp.eval(`
    (() => {
      const a = Array.from(document.querySelectorAll('a')).find(e => e.textContent.trim() === '关于');
      if (!a) throw new Error('about link not found');
      a.click();
    })()
  `);
  await waitFor(() => cdp.eval(`return !!document.querySelector('.about');`), 5000, 'about dialog');
  const aboutName = await cdp.eval(`return (document.querySelector('.about .about-name')?.textContent || '').trim();`);
  check('关于对话框显示新品牌', aboutName === BRAND_NAME, `about-name=${aboutName}`);

  report.finishedAt = new Date().toISOString();
  report.summary = { passed: report.checks.filter((c) => c.ok).length, total: report.checks.length };
  fs.writeFileSync(path.join(OUTPUTS, 'c3-brand-check-report.json'), JSON.stringify(report, null, 2));
} catch (err) {
  report.errors.push(String(err?.stack || err));
  report.finishedAt = new Date().toISOString();
  fs.writeFileSync(path.join(OUTPUTS, 'c3-brand-check-report.json'), JSON.stringify(report, null, 2));
  console.error('[C3] FAILED', err);
  process.exitCode = 1;
} finally {
  for (const p of [chrome, staticSrv]) {
    try { p?.kill('SIGTERM'); } catch {}
  }
  await sleep(200);
}
