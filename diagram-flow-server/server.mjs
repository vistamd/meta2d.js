import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DrawingStore, assertSafeId } from './lib/store.mjs';
import { SqliteStore } from './lib/sqlite-store.mjs';
import { PostgresStore } from './lib/postgres-store.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VERSION_FILE = path.join(__dirname, '../VERSION');
// 与前端构建共用单一版本源 df-src/VERSION，缺失时回退后端包版本
const APP_VERSION = fs.existsSync(VERSION_FILE)
  ? fs.readFileSync(VERSION_FILE, 'utf8').trim()
  : JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8')).version;
const DEFAULT_DATA_DIR = path.join(__dirname, 'data');
const MAX_BODY = 10 * 1024 * 1024;

function send(res, status, body, headers = {}) {
  const payload = body === undefined ? '' : JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(payload);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        const e = new Error('Payload too large');
        e.status = 413;
        reject(e);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch {
        const e = new Error('Invalid JSON body');
        e.status = 400;
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

function tokenMatch(given, expected) {
  const a = Buffer.from(String(given || ''));
  const b = Buffer.from(String(expected));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** 审计操作者：优先 X-Actor 头；启用令牌时为令牌指纹前 8 位（不落令牌原文） */
function actorOf(req, apiToken) {
  const raw = req.headers['x-actor'];
  const val = Array.isArray(raw) ? raw[0] : raw;
  if (val && String(val).trim()) return String(val).trim().slice(0, 64);
  if (apiToken) {
    return 'token:' + crypto.createHash('sha256').update(String(apiToken)).digest('hex').slice(0, 8);
  }
  return 'anonymous';
}

/** 站点解析：?site= 优先，其次 X-Site 头；未提供返回 undefined（不校验站点） */
function resolveSite(url, req) {
  const q = url.searchParams.get('site');
  const h = req.headers['x-site'];
  const raw = q || (Array.isArray(h) ? h[0] : h);
  if (raw === undefined || raw === null || raw === '') return undefined;
  return assertSafeId(String(raw), 'site');
}

export function createStore(options = {}) {
  if (options.store) return options.store;
  const dataDir = options.dataDir || process.env.DATA_DIR || DEFAULT_DATA_DIR;
  const driver = String(options.driver ?? process.env.STORE_DRIVER ?? 'file').toLowerCase();
  if (driver === 'sqlite') return new SqliteStore(dataDir, options);
  if (driver === 'postgres' || driver === 'postgresql') return new PostgresStore(options);
  if (driver !== 'file') {
    throw new Error(`Unknown STORE_DRIVER: ${driver} (expected "file", "sqlite" or "postgres")`);
  }
  return new DrawingStore(dataDir, options);
}

export function createServer(options = {}) {
  const store = createStore(options);
  const apiToken = options.apiToken ?? process.env.API_TOKEN ?? '';
  const corsOrigins = options.corsOrigins ?? (process.env.CORS_ORIGIN
    ? process.env.CORS_ORIGIN.split(',').map((s) => s.trim()).filter(Boolean)
    : ['http://127.0.0.1:5190', 'http://localhost:5190', 'http://127.0.0.1:5173', 'http://localhost:5173']);

  const corsHeaders = (req) => {
    const origin = req.headers.origin;
    if (origin && (corsOrigins.includes('*') || corsOrigins.includes(origin))) {
      return {
        'Access-Control-Allow-Origin': origin,
        'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type,X-API-Token,X-Site,X-Actor',
        Vary: 'Origin',
      };
    }
    return {};
  };

  return http.createServer(async (req, res) => {
    const headers = corsHeaders(req);
    try {
      if (req.method === 'OPTIONS') {
        res.writeHead(204, headers);
        return res.end();
      }
      const url = new URL(req.url, 'http://localhost');
      const pathname = url.pathname;

      if (!pathname.startsWith('/api/')) {
        return send(res, 404, { error: 'Not found' }, headers);
      }
      if (apiToken && pathname !== '/api/health' && pathname !== '/api/version') {
        if (!tokenMatch(req.headers['x-api-token'], apiToken)) {
          return send(res, 401, { error: 'Unauthorized: invalid X-API-Token' }, headers);
        }
      }
      if (pathname === '/api/health' && req.method === 'GET') {
        return send(res, 200, {
          ok: true,
          service: 'diagram-flow-store',
          version: APP_VERSION,
          auth: !!apiToken,
          driver: store.driver || 'file',
          credentials: store.credentialsEncrypted ? 'encrypted' : 'plaintext',
        }, headers);
      }
      if (pathname === '/api/version' && req.method === 'GET') {
        return send(res, 200, {
          name: 'YWCS 组态设计器',
          version: APP_VERSION,
          service: 'diagram-flow-store',
        }, headers);
      }

      const actor = actorOf(req, apiToken);
      const ip = req.socket?.remoteAddress || null;
      /** 审计写入失败不阻断业务，但要留服务端日志 */
      const audit = async (entry) => {
        try {
          await store.addAudit({ ...entry, actor, ip });
        } catch (err) {
          console.error('[AUDIT-ERROR]', err.message);
        }
      };

      // 站点列表（由图纸归属推导）
      if (pathname === '/api/sites' && req.method === 'GET') {
        return send(res, 200, { items: await store.sites() }, headers);
      }

      // 审计日志查询
      if (pathname === '/api/audit' && req.method === 'GET') {
        const site = url.searchParams.get('site') || undefined;
        if (site) assertSafeId(site, 'site');
        const result = await store.listAudit({
          site,
          drawingId: url.searchParams.get('drawingId') || undefined,
          action: url.searchParams.get('action') || undefined,
          limit: url.searchParams.get('limit') || undefined,
        });
        return send(res, 200, result, headers);
      }

      // 图纸列表与创建
      if (pathname === '/api/drawings') {
        if (req.method === 'GET') {
          const site = resolveSite(url, req);
          return send(res, 200, { items: await store.list(site ? { site } : {}) }, headers);
        }
        if (req.method === 'POST') {
          const body = await readBody(req);
          const site = assertSafeId(String(body.site || 'default'), 'site');
          const created = await store.create(body.name, body.data, body.note, site);
          await audit({
            site: created.site,
            drawingId: created.id,
            action: 'drawing.create',
            detail: { name: created.name, version: created.version, strippedFields: created.strippedFields },
          });
          return send(res, 201, created, headers);
        }
      }

      // 凭据列表：/api/credentials/:drawingId（仅返回数据源 id，不返回值）
      const credListMatch = pathname.match(/^\/api\/credentials\/([^/]+)$/);
      if (credListMatch && req.method === 'GET') {
        const drawingId = decodeURIComponent(credListMatch[1]);
        assertSafeId(drawingId, 'drawingId');
        return send(res, 200, { drawingId, dsIds: await store.listCredentialIds(drawingId) }, headers);
      }

      // 凭据：/api/credentials/:drawingId/:dsId
      const credMatch = pathname.match(/^\/api\/credentials\/([^/]+)\/([^/]+)$/);
      if (credMatch) {
        const [, drawingId, dsId] = credMatch.map(decodeURIComponent);
        assertSafeId(drawingId, 'drawingId');
        assertSafeId(dsId, 'dsId');
        if (req.method === 'GET') {
          const creds = await store.getCredentials(drawingId, dsId);
          return send(res, 200, { drawingId, dsId, credentials: creds }, headers);
        }
        if (req.method === 'PUT') {
          const body = await readBody(req);
          const saved = await store.saveCredentials(drawingId, dsId, body.credentials ?? body);
          await audit({
            site: saved.site,
            drawingId,
            action: 'credentials.save',
            detail: { dsId, keys: saved.keys },
          });
          return send(res, 200, saved, headers);
        }
        if (req.method === 'DELETE') {
          const deleted = await store.deleteCredentials(drawingId, dsId);
          await audit({
            site: deleted.site,
            drawingId,
            action: 'credentials.delete',
            detail: { dsId },
          });
          return send(res, 200, deleted, headers);
        }
      }

      // 图纸元数据 / 版本列表 / 发布
      const versionMatch = pathname.match(/^\/api\/drawings\/([^/]+)\/(meta|versions|release)$/);
      if (versionMatch) {
        const [, id, action] = versionMatch.map(decodeURIComponent);
        assertSafeId(id, 'drawingId');
        const site = resolveSite(url, req);
        if (action === 'meta' && req.method === 'GET') {
          return send(res, 200, await store.releaseMeta(id, { site }), headers);
        }
        if (action === 'versions' && req.method === 'GET') {
          return send(res, 200, await store.versions(id, { site }), headers);
        }
        if (action === 'release' && req.method === 'POST') {
          const body = await readBody(req);
          const released = await store.release(id, body.version, { site });
          await audit({
            site: released.site,
            drawingId: id,
            action: 'drawing.release',
            detail: {
              releaseVersion: released.releaseVersion,
              prunedCredentials: released.prunedCredentials || [],
            },
          });
          return send(res, 200, released, headers);
        }
      }

      // 报警事件：/api/drawings/:id/alarm-events（含 /ack 与 /:eventId 恢复）
      const alarmCloseMatch = pathname.match(/^\/api\/drawings\/([^/]+)\/alarm-events\/([^/]+)$/);
      if (alarmCloseMatch && req.method === 'PATCH') {
        const id = decodeURIComponent(alarmCloseMatch[1]);
        assertSafeId(id, 'drawingId');
        const body = await readBody(req);
        const ev = await store.closeAlarmEvent(id, decodeURIComponent(alarmCloseMatch[2]), body.endedAt);
        return send(res, 200, ev, headers);
      }
      const alarmMatch = pathname.match(/^\/api\/drawings\/([^/]+)\/alarm-events(\/ack)?$/);
      if (alarmMatch) {
        const id = decodeURIComponent(alarmMatch[1]);
        const isAck = !!alarmMatch[2];
        assertSafeId(id, 'drawingId');
        if (req.method === 'POST' && !isAck) {
          const body = await readBody(req);
          const result = await store.addAlarmEvents(id, body.events ?? [body]);
          return send(res, 201, result, headers);
        }
        if (req.method === 'POST' && isAck) {
          const body = await readBody(req);
          if (!body.eventId) return send(res, 400, { error: 'eventId required' }, headers);
          const ev = await store.ackAlarmEvent(id, body.eventId, body.by ?? actor);
          await audit({
            site: ev.site,
            drawingId: id,
            action: 'alarm.ack',
            detail: { eventId: ev.id, pointKey: ev.pointKey, level: ev.level },
          });
          return send(res, 200, ev, headers);
        }
        if (req.method === 'GET' && !isAck) {
          const result = await store.listAlarmEvents(id, {
            status: url.searchParams.get('status') || undefined,
            level: url.searchParams.get('level') || undefined,
            key: url.searchParams.get('key') || undefined,
            from: url.searchParams.get('from') || undefined,
            to: url.searchParams.get('to') || undefined,
            limit: url.searchParams.get('limit') || undefined,
            offset: url.searchParams.get('offset') || undefined,
          });
          return send(res, 200, result, headers);
        }
      }

      // 报警搁置：/api/drawings/:id/alarm-shelves（ISA-18.2 shelve）
      const shelveMatch = pathname.match(/^\/api\/drawings\/([^/]+)\/alarm-shelves$/);
      if (shelveMatch) {
        const id = decodeURIComponent(shelveMatch[1]);
        assertSafeId(id, 'drawingId');
        if (req.method === 'GET') {
          return send(res, 200, await store.listAlarmShelves(id), headers);
        }
        if (req.method === 'POST') {
          const body = await readBody(req);
          if (!body.dsId || !body.pointKey) return send(res, 400, { error: 'dsId and pointKey required' }, headers);
          const result = await store.setAlarmShelve(id, { dsId: body.dsId, pointKey: body.pointKey, hours: body.hours, by: body.by ?? actor });
          await audit({
            site: result.site,
            drawingId: id,
            action: 'alarm.shelve',
            detail: { dsId: body.dsId, pointKey: body.pointKey, by: body.by ?? actor, hours: body.hours ?? null },
          });
          return send(res, 201, result, headers);
        }
      }
      const shelveDelMatch = pathname.match(/^\/api\/drawings\/([^/]+)\/alarm-shelves\/([^/]+)\/([^/]+)$/);
      if (shelveDelMatch && req.method === 'DELETE') {
        const id = decodeURIComponent(shelveDelMatch[1]);
        assertSafeId(id, 'drawingId');
        const dsId = decodeURIComponent(shelveDelMatch[2]);
        const pointKey = decodeURIComponent(shelveDelMatch[3]);
        const result = await store.removeAlarmShelve(id, dsId, pointKey);
        await audit({
          site: result.site,
          drawingId: id,
          action: 'alarm.unshelve',
          detail: { dsId, pointKey, by: actor },
        });
        return send(res, 200, result, headers);
      }

      // 历史点位：/api/drawings/:id/history
      const historyMatch = pathname.match(/^\/api\/drawings\/([^/]+)\/history$/);
      if (historyMatch) {
        const id = decodeURIComponent(historyMatch[1]);
        assertSafeId(id, 'drawingId');
        if (req.method === 'POST') {
          const body = await readBody(req);
          const result = await store.addHistoryPoints(id, body.points ?? body);
          return send(res, 201, result, headers);
        }
        if (req.method === 'GET') {
          const result = await store.listHistory(id, {
            key: url.searchParams.get('key') || undefined,
            from: url.searchParams.get('from') || undefined,
            to: url.searchParams.get('to') || undefined,
            limit: url.searchParams.get('limit') || undefined,
          });
          return send(res, 200, result, headers);
        }
      }

      // 单图纸 CRUD
      const drawMatch = pathname.match(/^\/api\/drawings\/([^/]+)$/);
      if (drawMatch) {
        const id = decodeURIComponent(drawMatch[1]);
        assertSafeId(id, 'drawingId');
        const site = resolveSite(url, req);
        if (req.method === 'GET') {
          return send(res, 200, await store.get(id, {
            site,
            release: url.searchParams.get('release') === '1' || url.searchParams.get('release') === 'true',
            version: url.searchParams.get('version'),
          }), headers);
        }
        if (req.method === 'PUT') {
          const body = await readBody(req);
          const updated = await store.update(id, body.data, body.baseVersion, body.note, { site });
          await audit({
            site: updated.site,
            drawingId: id,
            action: 'drawing.update',
            detail: {
              version: updated.version,
              strippedFields: updated.strippedFields,
              prunedCredentials: updated.prunedCredentials || [],
            },
          });
          return send(res, 200, updated, headers);
        }
        if (req.method === 'DELETE') {
          const removed = await store.remove(id, { site });
          await audit({
            site: removed.site,
            drawingId: id,
            action: 'drawing.delete',
            detail: { removedCredentials: removed.removedCredentials ?? 0 },
          });
          return send(res, 200, removed, headers);
        }
      }

      return send(res, 404, { error: 'Endpoint not found' }, headers);
    } catch (err) {
      const status = err.status || 500;
      if (status >= 500) console.error('[SERVER-ERROR]', err);
      return send(res, status, { error: err.message || 'Internal error' }, headers);
    }
  });
}

export async function start(options = {}) {
  const store = createStore(options);
  await store.init();
  const server = createServer({ ...options, store });
  const host = options.host ?? process.env.HOST ?? '127.0.0.1';
  const port = Number(options.port ?? process.env.PORT ?? 3100);
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, resolve);
    });
  } catch (err) {
    await Promise.resolve(store.close?.()).catch(() => {});
    throw err;
  }
  return { server, store, host, port };
}

// 直接以 node server.mjs 启动时监听
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  start()
    .then(({ server, host, port, store }) => {
      console.log(`[diagram-flow-store] v${APP_VERSION} listening http://${host}:${port} (driver=${store.driver}, credentials=${store.credentialsEncrypted ? 'encrypted' : 'plaintext'})`);
      if (store.migratedCredentials) {
        console.log(`[diagram-flow-store] migrated ${store.migratedCredentials} legacy plaintext credential(s) to encrypted`);
      }
      if (!store.credentialsEncrypted) {
        console.warn('[diagram-flow-store] WARN: CREDENTIAL_KEY 未设置，凭据以明文存储；生产环境请设置 32 字节密钥（openssl rand -hex 32）');
      }
      let stopping = false;
      const shutdown = (signal) => {
        if (stopping) return;
        stopping = true;
        server.close(() => {
          Promise.resolve(store.close?.())
            .catch(() => {})
            .finally(() => process.exit(0));
        });
        // 关闭空闲 keep-alive 连接，避免 server.close 长时间等待
        server.closeIdleConnections?.();
        // 兜底：残留活动连接先强制关闭，再退出
        setTimeout(() => {
          server.closeAllConnections?.();
          process.exit(0);
        }, 2500).unref();
        if (signal) console.log(`[diagram-flow-store] ${signal} received, shutting down`);
      };
      process.once('SIGINT', () => shutdown('SIGINT'));
      process.once('SIGTERM', () => shutdown('SIGTERM'));
    })
    .catch((err) => {
      console.error('[diagram-flow-store] start failed:', err);
      process.exit(1);
    });
}
