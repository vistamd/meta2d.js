/**
 * E2E 公共脚手架：进程/路径、Chrome 探测与启动、CDP 客户端、轮询等待。
 * 供 e2e.mjs / delivery-e2e.mjs / link-e2e.mjs 共用，保证 Windows / macOS / Linux 行为一致。
 */
import WebSocket from 'ws';
import { spawn, spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const LIB_DIR = path.dirname(fileURLToPath(import.meta.url));
/** e2e 脚本与 broker/publisher/static-server 所在目录 */
export const HERE = path.resolve(LIB_DIR, '..');
/** 仓库根（df-src） */
export const REPO_ROOT = path.resolve(HERE, '..');
export const RESULTS_DIR = process.env.E2E_RESULTS_DIR || path.join(HERE, 'results');

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function assert(cond, msg) {
  if (!cond) throw new Error('ASSERT: ' + msg);
}

export async function waitFor(fn, timeoutMs, label) {
  const start = Date.now();
  let last;
  while (Date.now() - start < timeoutMs) {
    try {
      last = await fn();
      if (last) return last;
    } catch (e) {
      last = e?.message || e;
    }
    await sleep(150);
  }
  throw new Error(`TIMEOUT waiting for ${label} (last=${JSON.stringify(last)})`);
}

export class CDP {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.errors = [];
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      } else if (msg.method === 'Runtime.exceptionThrown') {
        this.errors.push(msg.params.exceptionDetails?.text || 'exception');
      } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
        this.errors.push(msg.params.args.map((a) => a.value || a.description).join(' '));
      }
    });
  }
  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++this.id;
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression) {
    const r = await this.send('Runtime.evaluate', {
      expression: `(() => { ${expression} })()`,
      returnByValue: true,
      awaitPromise: true,
    });
    if (r.exceptionDetails) {
      throw new Error('CDP eval: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    }
    return r.result.value;
  }
}

/** 解析 Chrome / Chromium 可执行文件：CHROME_PATH 优先，其次各平台默认安装位置与 PATH */
export function resolveChrome() {
  const fromEnv = process.env.CHROME_PATH;
  if (fromEnv) {
    if (fs.existsSync(fromEnv)) return fromEnv;
    console.warn(`[harness] CHROME_PATH 不存在：${fromEnv}，继续探测默认路径`);
  }
  const candidates = [];
  if (process.platform === 'win32') {
    const pf = process.env.ProgramFiles || 'C:\\Program Files';
    const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const local = process.env.LOCALAPPDATA || '';
    candidates.push(
      path.join(pf, 'Google/Chrome/Application/chrome.exe'),
      path.join(pf86, 'Google/Chrome/Application/chrome.exe'),
      local && path.join(local, 'Google/Chrome/Application/chrome.exe'),
      path.join(pf86, 'Microsoft/Edge/Application/msedge.exe'),
      path.join(pf, 'Microsoft/Edge/Application/msedge.exe')
    );
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'
    );
  } else {
    candidates.push(
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/snap/bin/chromium'
    );
  }
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  const names =
    process.platform === 'win32'
      ? ['chrome.exe', 'msedge.exe']
      : ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'];
  for (const name of names) {
    const r = spawnSync(process.platform === 'win32' ? 'where' : 'which', [name], { encoding: 'utf8' });
    const hit = r.status === 0 ? String(r.stdout || '').trim().split(/\r?\n/)[0] : '';
    if (hit && fs.existsSync(hit)) return hit;
  }
  throw new Error(
    '未找到 Chrome/Chromium。请安装 Chrome，或通过环境变量 CHROME_PATH 指定可执行文件路径'
  );
}

/** 启动无头 Chrome 并返回子进程 */
export function launchChrome({ port, userDir, extraArgs = [] }) {
  const chromePath = resolveChrome();
  fs.rmSync(userDir, { recursive: true, force: true });
  const proc = spawn(
    chromePath,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      '--disable-dev-shm-usage',
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${userDir}`,
      '--window-size=1440,900',
      ...extraArgs,
      'about:blank',
    ],
    { stdio: 'ignore' }
  );
  proc.on('error', (e) => console.error('[chrome] spawn error:', e.message));
  return proc;
}

/** 连接 CDP 页面目标，返回 CDP 实例 */
export async function connectCdp(port) {
  const target = await waitFor(async () => {
    const res = await fetch(`http://127.0.0.1:${port}/json`);
    return (await res.json()).find((t) => t.type === 'page');
  }, 20000, 'Chrome CDP target');
  const pageWs = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r, j) => {
    pageWs.once('open', r);
    pageWs.once('error', j);
  });
  const cdp = new CDP(pageWs);
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');
  return cdp;
}

/** 以子进程方式拉起本目录下的脚本（broker/static-server/backend 等） */
export function spawnNode(script, { cwd = HERE, env = {}, args = [], stdio = ['ignore', 'pipe', 'pipe'] } = {}) {
  const abs = path.isAbsolute(script) ? script : path.join(cwd, script);
  return spawn(process.execPath, [abs, ...args], {
    cwd,
    env: { ...process.env, ...env },
    stdio,
  });
}

export function ensureResultsDir() {
  fs.mkdirSync(RESULTS_DIR, { recursive: true });
  return RESULTS_DIR;
}

export function writeReport(name, report) {
  ensureResultsDir();
  fs.writeFileSync(path.join(RESULTS_DIR, name), JSON.stringify(report, null, 2));
}

export function saveScreenshot(cdp, name) {
  return cdp.send('Page.captureScreenshot', { format: 'png' }).then((shot) => {
    ensureResultsDir();
    fs.writeFileSync(path.join(RESULTS_DIR, name), Buffer.from(shot.data, 'base64'));
  });
}
