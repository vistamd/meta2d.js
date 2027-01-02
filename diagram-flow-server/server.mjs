import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DrawingStore, assertSafeId, httpError } from './lib/store.mjs';
import { SqliteStore } from './lib/sqlite-store.mjs';
import { PostgresStore } from './lib/postgres-store.mjs';
import {
  SessionManager,
  ROLE_RANK,
  bearerToken,
  bootstrapAdmin,
  hashPassword,
  normalizeRole,
  normalizeUsername,
  passwordPolicyError,
  verifyPassword,
} from './lib/auth.mjs';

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
  /** 用户认证开关（0.7.0 M1）：YWCS_AUTH=on 开启；本批次默认 off，默认翻转排后续批次 */
  const authEnabled = options.auth ?? String(process.env.YWCS_AUTH || '').toLowerCase() === 'on';
  const sessions = new SessionManager(options.session);
  const corsOrigins = options.corsOrigins ?? (process.env.CORS_ORIGIN
    ? process.env.CORS_ORIGIN.split(',').map((s) => s.trim()).filter(Boolean)
    : ['http://127.0.0.1:5190', 'http://localhost:5190', 'http://127.0.0.1:5173', 'http://localhost:5173']);

  const corsHeaders = (req) => {
    const origin = req.headers.origin;
    if (origin && (corsOrigins.includes('*') || corsOrigins.includes(origin))) {
      return {
        'Access-Control-Allow-Origin': origin,
        'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type,X-API-Token,X-Site,X-Actor,Authorization',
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
          userAuth: authEnabled ? 'on' : 'off',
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

      // ---- 用户会话解析（auth 开启时）：会话身份优先于 X-Actor ----
      const sessionUser = authEnabled ? sessions.get(bearerToken(req)) : null;
      /** 路由守卫：auth 关闭时恒通过；开启时 401（未登录）/403（角色不足） */
      const requireAuth = (minRole) => {
        if (!authEnabled) return null;
        if (!sessionUser) throw httpError(401, 'Unauthorized: login required');
        if (minRole && ROLE_RANK[sessionUser.role] < ROLE_RANK[minRole]) {
          throw httpError(403, `Forbidden: requires ${minRole} role`);
        }
        return sessionUser;
      };
      /** 首次登录前引导 admin（惰性、单次） */
      let bootstrapPromise = null;
      const ensureBootstrap = () => {
        if (!authEnabled) return Promise.resolve(null);
        if (!bootstrapPromise) {
          bootstrapPromise = bootstrapAdmin(store)
            .then((u) => {
              if (u) {
                console.log(`[auth] bootstrap admin created: ${u.username} (set YWCS_ADMIN_PASSWORD to override default password)`);
              }
              return u;
            })
            .catch((err) => {
              bootstrapPromise = null;
              throw err;
            });
        }
        return bootstrapPromise;
      };

      const actor = sessionUser ? sessionUser.username : actorOf(req, apiToken);
      /** 审计 by：auth on 时恒为会话身份（不可由 body.by / X-Actor 伪造）；off 时保留 legacy 口径（body.by 优先） */
      const byOf = (b) => (sessionUser ? actor : (b?.by ?? actor));
      const ip = req.socket?.remoteAddress || null;
      /** 审计写入失败不阻断业务，但要留服务端日志 */
      const audit = async (entry) => {
        try {
          await store.addAudit({ ...entry, actor, ip });
        } catch (err) {
          console.error('[AUDIT-ERROR]', err.message);
        }
      };

      // ---- 认证路由（login 公开；logout/me 需会话）----
      if (pathname === '/api/auth/login' && req.method === 'POST') {
        await ensureBootstrap();
        const body = await readBody(req);
        const username = normalizeUsername(body.username);
        if (!username || typeof body.password !== 'string') {
          return send(res, 401, { error: 'Invalid username or password' }, headers);
        }
        const rec = await store.getUserAuth(username);
        let ok = false;
        try {
          ok = !!rec && verifyPassword(body.password, rec.passwordHash);
        } catch (err) {
          console.error('[AUTH-ERROR]', err.message);
          ok = false;
        }
        if (!ok) {
          await audit({ action: 'auth.login.failed', detail: { username } });
          return send(res, 401, { error: 'Invalid username or password' }, headers);
        }
        const token = sessions.create(rec);
        await audit({ action: 'auth.login', detail: { username: rec.username, role: rec.role } });
        return send(res, 200, { token, user: { username: rec.username, role: rec.role } }, headers);
      }
      if (pathname === '/api/auth/logout' && req.method === 'POST') {
        requireAuth();
        const t = bearerToken(req);
        sessions.revoke(t);
        await audit({ action: 'auth.logout', detail: { username: sessionUser.username } });
        return send(res, 200, { ok: true }, headers);
      }
      if (pathname === '/api/auth/me' && req.method === 'GET') {
        if (!authEnabled) return send(res, 200, { user: null }, headers); // 匿名态探测
        const user = requireAuth();
        return send(res, 200, { user }, headers);
      }

      // ---- 用户管理（admin；改密允许本人）----
      if (pathname === '/api/users') {
        const user = requireAuth('admin');
        if (req.method === 'GET') {
          return send(res, 200, await store.listUsers(), headers);
        }
        if (req.method === 'POST') {
          const body = await readBody(req);
          const policy = passwordPolicyError(body.password);
          if (policy) return send(res, 400, { error: policy }, headers);
          const created = await store.createUser({
            username: body.username,
            passwordHash: hashPassword(body.password),
            role: normalizeRole(body.role) || 'operator',
            by: user.username,
          });
          await audit({ action: 'user.create', detail: { username: created.username, role: created.role } });
          return send(res, 201, created, headers);
        }
      }
      const userMatch = pathname.match(/^\/api\/users\/([^/]+)(\/password|\/role)?$/);
      if (userMatch) {
        const user = requireAuth();
        const target = decodeURIComponent(userMatch[1]);
        const sub = userMatch[2] || '';
        const isAdmin = user.role === 'admin';
        if (!sub && req.method === 'DELETE') {
          if (!isAdmin) throw httpError(403, 'Forbidden: requires admin role');
          const admins = (await store.listUsers()).items.filter((u) => u.role === 'admin');
          if (admins.length <= 1 && admins.some((u) => u.username === target)) {
            return send(res, 409, { error: 'Cannot delete the last admin' }, headers);
          }
          const removed = await store.deleteUser(target);
          await audit({ action: 'user.delete', detail: { username: target } });
          return send(res, 200, removed, headers);
        }
        if (sub === '/password' && req.method === 'POST') {
          if (!isAdmin && user.username !== target) {
            throw httpError(403, 'Forbidden: only self or admin can change password');
          }
          const body = await readBody(req);
          const policy = passwordPolicyError(body.password);
          if (policy) return send(res, 400, { error: policy }, headers);
          const updated = await store.updateUserPassword(target, hashPassword(body.password), user.username);
          await audit({ action: 'user.password.change', detail: { username: target } });
          return send(res, 200, updated, headers);
        }
        if (sub === '/role' && req.method === 'POST') {
          if (!isAdmin) throw httpError(403, 'Forbidden: requires admin role');
          const body = await readBody(req);
          const admins = (await store.listUsers()).items.filter((u) => u.role === 'admin');
          const targetIsAdmin = admins.some((u) => u.username === target);
          if (targetIsAdmin && normalizeRole(body.role) !== 'admin' && admins.length <= 1) {
            return send(res, 409, { error: 'Cannot demote the last admin' }, headers);
          }
          const updated = await store.updateUserRole(target, body.role, user.username);
          await audit({ action: 'user.role.change', detail: { username: target, role: updated.role } });
          return send(res, 200, updated, headers);
        }
      }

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
          requireAuth('engineer');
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
          requireAuth('engineer');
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
          requireAuth('engineer');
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
          requireAuth('engineer');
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
        requireAuth('operator');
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
          requireAuth('operator');
          const body = await readBody(req);
          const result = await store.addAlarmEvents(id, body.events ?? [body]);
          return send(res, 201, result, headers);
        }
        if (req.method === 'POST' && isAck) {
          requireAuth('operator');
          const body = await readBody(req);
          if (!body.eventId) return send(res, 400, { error: 'eventId required' }, headers);
          const ev = await store.ackAlarmEvent(id, body.eventId, byOf(body));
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
          requireAuth('operator');
          const body = await readBody(req);
          if (!body.dsId || !body.pointKey) return send(res, 400, { error: 'dsId and pointKey required' }, headers);
          const result = await store.setAlarmShelve(id, { dsId: body.dsId, pointKey: body.pointKey, hours: body.hours, by: byOf(body) });
          await audit({
            site: result.site,
            drawingId: id,
            action: 'alarm.shelve',
            detail: { dsId: body.dsId, pointKey: body.pointKey, by: byOf(body), hours: body.hours ?? null },
          });
          return send(res, 201, result, headers);
        }
      }
      const shelveDelMatch = pathname.match(/^\/api\/drawings\/([^/]+)\/alarm-shelves\/([^/]+)\/([^/]+)$/);
      if (shelveDelMatch && req.method === 'DELETE') {
        requireAuth('operator');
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

      // 编辑锁：/api/drawings/:id/edit-lock（0.7.0 β；仅编辑器加锁，运行页不加锁）
      // auth on：acquire/续期/释放限 engineer+，takeover 限 admin；auth off：匿名 holder（锁空转降级，不阻断）
      const lockMatch = pathname.match(/^\/api\/drawings\/([^/]+)\/edit-lock$/);
      if (lockMatch) {
        const id = decodeURIComponent(lockMatch[1]);
        assertSafeId(id, 'drawingId');
        if (req.method === 'GET') {
          return send(res, 200, await store.getEditLock(id), headers);
        }
        if (req.method === 'POST') {
          if (authEnabled) {
            requireAuth('engineer');
            const preBody = await readBody(req);
            if (preBody.takeover) requireAuth('admin');
            const result = await store.acquireEditLock(id, {
              holder: sessionUser.username,
              role: sessionUser.role,
              takeover: !!preBody.takeover,
            });
            if (result.takeoverFrom) {
              await audit({
                site: result.site,
                drawingId: id,
                action: 'drawing.lock.takeover',
                detail: { holder: sessionUser.username, from: result.takeoverFrom.holder },
              });
            }
            return send(res, result.takeoverFrom ? 200 : 201, result, headers);
          }
          const body = await readBody(req);
          const holder = actorOf(req, apiToken);
          const result = await store.acquireEditLock(id, { holder, role: null, takeover: !!body.takeover });
          return send(res, result.takeoverFrom ? 200 : 201, result, headers);
        }
        if (req.method === 'DELETE') {
          const holder = sessionUser ? sessionUser.username : actorOf(req, apiToken);
          const result = await store.releaseEditLock(id, holder);
          return send(res, 200, result, headers);
        }
      }

      // 历史点位：/api/drawings/:id/history
      const historyMatch = pathname.match(/^\/api\/drawings\/([^/]+)\/history$/);
      if (historyMatch) {
        const id = decodeURIComponent(historyMatch[1]);
        assertSafeId(id, 'drawingId');
        if (req.method === 'POST') {
          requireAuth('operator');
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
          requireAuth('engineer');
          const body = await readBody(req);
          // force=true：忽略 baseVersion 不一致强制覆盖（0.7.0 M3），仅在实际覆盖更高版本时写 overwrite 审计
          const force = body.force === true;
          const updated = await store.update(id, body.data, body.baseVersion, body.note, { site, force });
          const overwritten = updated.overwrittenVersion !== undefined;
          await audit({
            site: updated.site,
            drawingId: id,
            action: overwritten ? 'drawing.save.overwrite' : 'drawing.update',
            detail: {
              version: updated.version,
              strippedFields: updated.strippedFields,
              prunedCredentials: updated.prunedCredentials || [],
              ...(overwritten
                ? { overwrittenVersion: updated.overwrittenVersion, baseVersion: body.baseVersion ?? null }
                : {}),
            },
          });
          return send(res, 200, updated, headers);
        }
        if (req.method === 'DELETE') {
          requireAuth('engineer');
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
      return send(res, status, { error: err.message || 'Internal error', ...(err.details || {}) }, headers);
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
      const userAuth = String(process.env.YWCS_AUTH || '').toLowerCase() === 'on' ? 'on' : 'off';
      console.log(`[diagram-flow-store] v${APP_VERSION} listening http://${host}:${port} (driver=${store.driver}, credentials=${store.credentialsEncrypted ? 'encrypted' : 'plaintext'}, userAuth=${userAuth})`);
      if (userAuth === 'on') {
        console.log('[auth] 用户认证已开启（admin 引导在首次登录时执行；默认密码 admin123，可用 YWCS_ADMIN_PASSWORD 覆盖）');
      }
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
