/** 静态服务 diagram-flow/dist，供端到端联调使用（readFileSync + try/catch，避免构建期文件竞争导致进程崩溃） */
import http from 'http';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = process.env.DIST_DIR
  ? path.resolve(process.env.DIST_DIR)
  : path.resolve(HERE, '../diagram-flow/dist');
const PORT = Number(process.env.STATIC_PORT || 5190);
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
};

const API_TARGET = process.env.API_TARGET || 'http://127.0.0.1:3100';

if (!fs.existsSync(ROOT)) {
  console.error(`[STATIC] dist not found: ${ROOT}，请先执行 diagram-flow 的 build`);
  process.exit(1);
}

http.createServer(async (req, res) => {
  try {
    // 同源代理后端图纸接口，避免构建期硬编码后端地址
    if ((req.url || '').startsWith('/api/')) {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const upstream = await fetch(`${API_TARGET}${req.url}`, {
        method: req.method,
        headers: { ...req.headers, host: new URL(API_TARGET).host },
        body: chunks.length ? Buffer.concat(chunks) : undefined,
      });
      res.writeHead(upstream.status, {
        'Content-Type': upstream.headers.get('content-type') || 'application/json; charset=utf-8',
      });
      res.end(Buffer.from(await upstream.arrayBuffer()));
      return;
    }
    const url = decodeURIComponent((req.url || '/').split('?')[0]);
    let file = path.join(ROOT, url === '/' ? 'index.html' : url);
    if (!file.startsWith(ROOT)) { res.writeHead(403); res.end(); return; }
    if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(ROOT, 'index.html');
    const ext = path.extname(file).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(fs.readFileSync(file));
  } catch (err) {
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(String(err));
    } else {
      res.destroy();
    }
  }
}).listen(PORT, '127.0.0.1', () => {
  console.log(`[STATIC] http://127.0.0.1:${PORT}/ -> ${ROOT}`);
});
