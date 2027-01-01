/**
 * 临时 PostgreSQL 实例（仅用于端到端验证）：
 * 在系统临时目录 initdb 一个 trust 认证的独立集群，随机空闲端口启动，
 * 进程退出/调用 stop() 时停止并删除目录，不影响本机已有 PostgreSQL 服务。
 *
 * 优先使用环境变量 PG_BIN（含 initdb / postgres 的 bin 目录），
 * 否则探测各平台常见安装位置；找不到时抛出可读错误（可改用 DATABASE_URL 连接外部库）。
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import net from 'net';
import { spawn, spawnSync } from 'child_process';

const EXE = process.platform === 'win32' ? '.exe' : '';

function exists(p) {
  try {
    return fs.existsSync(p);
  } catch {
    return false;
  }
}

function findPgBin() {
  const candidates = [];
  if (process.env.PG_BIN) candidates.push(process.env.PG_BIN);
  if (process.platform === 'win32') {
    for (const base of ['C:/Program Files/PostgreSQL', 'C:/Program Files (x86)/PostgreSQL']) {
      if (!exists(base)) continue;
      const versions = fs
        .readdirSync(base)
        .filter((v) => /^\d+/.test(v))
        .sort((a, b) => parseFloat(b) - parseFloat(a));
      for (const v of versions) candidates.push(path.join(base, v, 'bin'));
    }
  } else if (process.platform === 'darwin') {
    for (const base of ['/opt/homebrew/opt', '/usr/local/opt']) {
      if (!exists(base)) continue;
      for (const d of fs.readdirSync(base)) {
        if (d.startsWith('postgresql')) candidates.push(path.join(base, d, 'bin'));
      }
    }
    candidates.push('/Applications/Postgres.app/Contents/Versions/latest/bin');
  } else {
    const base = '/usr/lib/postgresql';
    if (exists(base)) {
      const versions = fs
        .readdirSync(base)
        .filter((v) => /^\d+/.test(v))
        .sort((a, b) => parseFloat(b) - parseFloat(a));
      for (const v of versions) candidates.push(path.join(base, v, 'bin'));
    }
  }
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (dir) candidates.push(dir);
  }
  for (const dir of candidates) {
    if (exists(path.join(dir, `initdb${EXE}`)) && exists(path.join(dir, `postgres${EXE}`))) {
      return dir;
    }
  }
  return null;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

function waitPort(port, timeoutMs, child, stderrRef) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const attempt = () => {
      if (child.exitCode !== null) {
        return reject(new Error(`临时 PostgreSQL 提前退出（code=${child.exitCode}）：${stderrRef.text.slice(-500)}`));
      }
      const socket = net.connect({ host: '127.0.0.1', port });
      socket.setTimeout(1000);
      const retry = () => {
        socket.destroy();
        if (Date.now() - start > timeoutMs) {
          return reject(new Error(`等待临时 PostgreSQL 端口 ${port} 超时：${stderrRef.text.slice(-500)}`));
        }
        setTimeout(attempt, 200);
      };
      socket.once('connect', () => {
        socket.end();
        resolve();
      });
      socket.once('error', retry);
      socket.once('timeout', retry);
    };
    attempt();
  });
}

export async function startTempPostgres(options = {}) {
  const bin = findPgBin();
  if (!bin) {
    throw new Error(
      '未找到本机 PostgreSQL 程序（initdb / postgres）。请设置 PG_BIN 指向 PostgreSQL 的 bin 目录，或设置 DATABASE_URL 连接已有 PostgreSQL。'
    );
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-pg-temp-'));
  const dataDir = path.join(dir, 'data');
  const logPath = path.join(dir, 'postgres.log');

  const init = spawnSync(
    path.join(bin, `initdb${EXE}`),
    ['-D', dataDir, '-U', 'postgres', '-A', 'trust', '-E', 'UTF8', '--no-locale'],
    { encoding: 'utf8', windowsHide: true }
  );
  if (init.status !== 0) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
    } catch {
      // 清理失败忽略
    }
    throw new Error(`initdb 失败（code=${init.status}）：${(init.stderr || init.stdout || '').slice(-800)}`);
  }

  const port = options.port || (await freePort());
  const stderrRef = { text: '' };
  const logStream = fs.createWriteStream(logPath, { flags: 'a' });
  const child = spawn(
    path.join(bin, `postgres${EXE}`),
    [
      '-D',
      dataDir,
      '-p',
      String(port),
      '-c',
      'listen_addresses=127.0.0.1',
      '-c',
      'fsync=off',
      '-c',
      'synchronous_commit=off',
      '-c',
      'full_page_writes=off',
      '-c',
      'max_connections=100',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true }
  );
  child.stderr.on('data', (d) => {
    const s = String(d);
    stderrRef.text += s;
    if (stderrRef.text.length > 4000) stderrRef.text = stderrRef.text.slice(-4000);
    logStream.write(s);
  });

  try {
    await waitPort(port, options.timeoutMs || 20000, child, stderrRef);
  } catch (err) {
    try {
      child.kill();
    } catch {
      // 忽略
    }
    logStream.end();
    throw err;
  }

  let stopped = false;
  async function stop() {
    if (stopped) return;
    stopped = true;
    try {
      if (child.exitCode === null) {
        const exited = new Promise((resolve) => child.once('exit', resolve));
        child.kill();
        await Promise.race([exited, new Promise((r) => setTimeout(r, 4000))]);
        if (child.exitCode === null) child.kill('SIGKILL');
      }
    } catch {
      // 忽略
    }
    try {
      logStream.end();
    } catch {
      // 忽略
    }
    // Windows 下退出后文件句柄可能短暂占用，重试删除
    for (let i = 0; i < 5; i++) {
      try {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 300));
      }
    }
  }

  return {
    databaseUrl: `postgres://postgres@127.0.0.1:${port}/postgres`,
    host: '127.0.0.1',
    port,
    dir,
    logPath,
    stop,
  };
}
