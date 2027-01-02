import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { sanitizeDrawing } from './sanitize.mjs';
import { summarizeDrawingDiff } from './drawing-diff.mjs';
import {
  resolveCredentialCipher,
  decodeCredential,
  isEncryptedPayload,
} from './credential-crypto.mjs';
import {
  DEFAULT_SITE,
  assertSafeId,
  httpError,
  dsIdsOfData,
  normalizeAuditFilter,
} from './store.mjs';
import {
  normalizeAlarmEvent,
  normalizeAlarmFilter,
  matchAlarmEvent,
  normalizeHistoryPoints,
  normalizeHistoryFilter,
  matchHistoryPoint,
  normalizeAlarmShelve,
  historyRetentionCutoff,
  HISTORY_POINTS_CAP,
  alarmStateOf,
  ALARM_EVENTS_CAP,
} from './alarm-history.mjs';
import { normalizeUser, normalizeRole, normalizeUsername, sanitizeUser, normalizeEditLock, lockAlive, editLockTtlMs } from './auth.mjs';

const require = createRequire(import.meta.url);

/** 允许的 schema 名（小写标识符，避免引号与注入问题） */
const SCHEMA_RE = /^[a-z_][a-z0-9_]{0,62}$/;
const SCHEMA_LOCK_KEY = 837492615;

function parseJsonColumn(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'string') {
    try {
      return JSON.parse(v);
    } catch {
      return v;
    }
  }
  return v;
}

function normalizeSchema(raw) {
  if (raw === undefined || raw === null || raw === '') return '';
  const s = String(raw);
  if (!SCHEMA_RE.test(s)) {
    throw new Error(`Invalid PGSCHEMA "${s}" (expected lowercase identifier, e.g. diagram_flow)`);
  }
  return s;
}

/**
 * PostgreSQL 存储驱动（依赖 pg；通过 STORE_DRIVER=postgres 启用）。
 * 与 DrawingStore / SqliteStore 提供相同接口；适用于多实例部署、集中式数据库与审计持久化。
 *
 * 配置：
 *   DATABASE_URL    例如 postgres://user:pass@host:5432/diagram_flow（推荐）
 *   或 PG* 环境变量（PGHOST/PGPORT/PGUSER/PGPASSWORD/PGDATABASE）
 *   PGSCHEMA        可选，独立 schema（自动创建；表全部位于该 schema 下）
 *   PGPOOL_MAX      可选，连接池上限（默认 10）
 *
 * 并发控制：update/release/remove 在事务内对 drawings 行加 FOR UPDATE 锁，
 * 同一图纸的写操作跨进程串行；乐观锁仍以 baseVersion 校验，冲突返回 409。
 */
export class PostgresStore {
  constructor(options = {}) {
    this.driver = 'postgres';
    this.cipher = resolveCredentialCipher(options);
    this.credentialsEncrypted = !!this.cipher;
    this.migratedCredentials = 0;
    this.historyPurgeAt = new Map();
    const pg = require('pg');
    this.pg = pg;

    const connectionString =
      options.databaseUrl || process.env.DATABASE_URL || process.env.PG_TEST_URL || '';
    const schema = normalizeSchema(options.schema ?? process.env.PGSCHEMA);
    this.schema = schema;

    const poolConfig = connectionString
      ? { connectionString }
      : {
          host: process.env.PGHOST || '127.0.0.1',
          port: Number(process.env.PGPORT || 5432),
          user: process.env.PGUSER || 'postgres',
          password: process.env.PGPASSWORD || undefined,
          database: process.env.PGDATABASE || 'postgres',
        };
    if (options.ssl !== undefined) poolConfig.ssl = options.ssl;
    poolConfig.max = Number(options.poolMax ?? process.env.PGPOOL_MAX ?? 10) || 10;
    poolConfig.idleTimeoutMillis = 30000;
    poolConfig.connectionTimeoutMillis = Number(
      options.connectionTimeoutMs ?? process.env.PG_CONNECT_TIMEOUT_MS ?? 10000
    );
    if (schema) {
      const existing = poolConfig.options ? `${poolConfig.options} ` : '';
      poolConfig.options = `${existing}-c search_path=${schema}`;
    }

    this.pool = new pg.Pool(poolConfig);
    this.pool.on('error', (err) => {
      console.error('[pg-pool] idle client error:', err.message);
    });
    this.ready = null;
    this.closed = false;
  }

  async init() {
    if (this.closed) throw new Error('PostgreSQL store is closed');
    if (!this.ready) {
      this.ready = this.ensureSchema().catch((err) => {
        this.ready = null;
        const e = new Error(
          `PostgreSQL init failed: ${err.message}（请检查 DATABASE_URL / PG* 以及数据库可达性）`
        );
        e.cause = err;
        throw e;
      });
    }
    return this.ready;
  }

  async ensureSchema() {
    const client = await this.pool.connect();
    try {
      await client.query('SELECT pg_advisory_lock($1::bigint)', [SCHEMA_LOCK_KEY]);
      if (this.schema) {
        // 创建 schema 必须在设置 search_path 的连接上执行；search_path 指向尚不存在的 schema 不影响 CREATE SCHEMA
        await client.query(`CREATE SCHEMA IF NOT EXISTS "${this.schema}"`);
      }
      await client.query(`
        CREATE TABLE IF NOT EXISTS drawings (
          id TEXT PRIMARY KEY,
          site TEXT NOT NULL DEFAULT 'default',
          name TEXT NOT NULL,
          current_version INTEGER NOT NULL,
          release_version INTEGER,
          released_at BIGINT,
          created_at BIGINT NOT NULL,
          updated_at BIGINT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_drawings_site ON drawings(site);
        CREATE INDEX IF NOT EXISTS idx_drawings_updated ON drawings(updated_at DESC);
        CREATE TABLE IF NOT EXISTS drawing_versions (
          drawing_id TEXT NOT NULL REFERENCES drawings(id) ON DELETE CASCADE,
          version INTEGER NOT NULL,
          created_at BIGINT NOT NULL,
          note TEXT NOT NULL DEFAULT '',
          data JSONB NOT NULL,
          PRIMARY KEY (drawing_id, version)
        );
        CREATE TABLE IF NOT EXISTS credentials (
          drawing_id TEXT NOT NULL REFERENCES drawings(id) ON DELETE CASCADE,
          ds_id TEXT NOT NULL,
          data JSONB NOT NULL,
          updated_at BIGINT NOT NULL,
          PRIMARY KEY (drawing_id, ds_id)
        );
        CREATE TABLE IF NOT EXISTS audit_log (
          id BIGSERIAL PRIMARY KEY,
          ts BIGINT NOT NULL,
          site TEXT,
          drawing_id TEXT,
          action TEXT NOT NULL,
          actor TEXT,
          detail JSONB,
          ip TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit_log(ts DESC);
        CREATE INDEX IF NOT EXISTS idx_audit_drawing ON audit_log(drawing_id);
        CREATE INDEX IF NOT EXISTS idx_audit_site ON audit_log(site);
        CREATE TABLE IF NOT EXISTS alarm_events (
          id TEXT PRIMARY KEY,
          drawing_id TEXT NOT NULL REFERENCES drawings(id) ON DELETE CASCADE,
          site TEXT,
          ds_id TEXT,
          ds_name TEXT,
          point_key TEXT NOT NULL,
          point_name TEXT,
          type TEXT NOT NULL,
          level TEXT NOT NULL,
          message TEXT,
          value TEXT,
          started_at BIGINT NOT NULL,
          ended_at BIGINT,
          ack_at BIGINT,
          ack_by TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_alarm_drawing ON alarm_events(drawing_id, started_at DESC);
        CREATE INDEX IF NOT EXISTS idx_alarm_key ON alarm_events(drawing_id, point_key);
        CREATE TABLE IF NOT EXISTS alarm_shelves (
          drawing_id TEXT NOT NULL REFERENCES drawings(id) ON DELETE CASCADE,
          ds_id TEXT NOT NULL,
          point_key TEXT NOT NULL,
          until BIGINT NOT NULL,
          by TEXT,
          created_at BIGINT NOT NULL,
          PRIMARY KEY (drawing_id, ds_id, point_key)
        );
        CREATE TABLE IF NOT EXISTS history_points (
          drawing_id TEXT NOT NULL REFERENCES drawings(id) ON DELETE CASCADE,
          point_key TEXT NOT NULL,
          t BIGINT NOT NULL,
          v TEXT,
          PRIMARY KEY (drawing_id, point_key, t)
        );
        CREATE INDEX IF NOT EXISTS idx_history_t ON history_points(drawing_id, t);
        CREATE TABLE IF NOT EXISTS users (
          username TEXT PRIMARY KEY,
          password_hash TEXT NOT NULL,
          role TEXT NOT NULL,
          created_by TEXT,
          created_at BIGINT NOT NULL,
          updated_by TEXT,
          updated_at BIGINT
        );
        CREATE TABLE IF NOT EXISTS edit_locks (
          drawing_id TEXT PRIMARY KEY REFERENCES drawings(id) ON DELETE CASCADE,
          holder TEXT NOT NULL,
          role TEXT,
          acquired_at BIGINT NOT NULL,
          expires_at BIGINT NOT NULL
        );
      `);
      if (this.cipher) {
        // 已配置 CREDENTIAL_KEY：把遗留明文凭据行原地加密（幂等；advisory lock 内串行，多实例启动安全）
        let migrated = 0;
        const { rows } = await client.query('SELECT drawing_id, ds_id, data FROM credentials');
        for (const r of rows) {
          const val = parseJsonColumn(r.data);
          if (isEncryptedPayload(val)) continue;
          const obj = val && typeof val === 'object' ? val : {};
          await client.query(
            'UPDATE credentials SET data = $1::jsonb WHERE drawing_id = $2 AND ds_id = $3',
            [JSON.stringify(this.cipher.encrypt(obj)), r.drawing_id, r.ds_id]
          );
          migrated += 1;
        }
        this.migratedCredentials = migrated;
      }
    } catch (err) {
      this.ready = null;
      throw err;
    } finally {
      try {
        await client.query('SELECT pg_advisory_unlock($1::bigint)', [SCHEMA_LOCK_KEY]);
      } catch {
        // 连接已失效时忽略，由 release 回收
      }
      client.release();
    }
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    try {
      await this.pool.end();
    } catch {
      // 已关闭
    }
  }

  async withTx(fn) {
    await this.init();
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const out = await fn(client);
      await client.query('COMMIT');
      return out;
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // 事务已回滚
      }
      throw err;
    } finally {
      client.release();
    }
  }

  mapDrawing(row) {
    return {
      id: row.id,
      name: row.name,
      site: row.site,
      currentVersion: Number(row.current_version),
      releaseVersion: row.release_version === null ? null : Number(row.release_version),
      releasedAt: row.released_at === null ? null : Number(row.released_at),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  async readRow(client, id, site, forUpdate = false) {
    const sql = `SELECT * FROM drawings WHERE id = $1${forUpdate ? ' FOR UPDATE' : ''}`;
    const { rows } = await client.query(sql, [id]);
    const row = rows[0];
    if (!row || (site && row.site !== site)) throw httpError(404, 'Drawing not found');
    return row;
  }

  /** 版本数据里引用的数据源 id：当前编辑版 ∪ 发布版 */
  async retainedDsIds(client, drawingId, currentVersion, releaseVersion) {
    const keep = new Set();
    const versions = new Set([currentVersion]);
    if (releaseVersion) versions.add(releaseVersion);
    const nums = Array.from(versions).map((v) => Number(v));
    const { rows } = await client.query(
      'SELECT data FROM drawing_versions WHERE drawing_id = $1 AND version = ANY($2::int[])',
      [drawingId, nums]
    );
    for (const row of rows) {
      const data = parseJsonColumn(row.data);
      if (!data) continue;
      for (const dsId of dsIdsOfData(data)) keep.add(dsId);
    }
    return keep;
  }

  /** 删除不再被当前/发布版本引用的数据源凭据 */
  async pruneCredentials(client, drawingId, keepIds) {
    const { rows } = await client.query(
      'SELECT ds_id FROM credentials WHERE drawing_id = $1',
      [drawingId]
    );
    const removed = [];
    for (const r of rows) {
      if (!keepIds.has(r.ds_id)) {
        await client.query('DELETE FROM credentials WHERE drawing_id = $1 AND ds_id = $2', [
          drawingId,
          r.ds_id,
        ]);
        removed.push(r.ds_id);
      }
    }
    return removed.sort();
  }

  async list(filter = {}) {
    await this.init();
    const { rows } = filter.site
      ? await this.pool.query(
          'SELECT id, site, name, current_version, release_version, created_at, updated_at FROM drawings WHERE site = $1 ORDER BY updated_at DESC',
          [filter.site]
        )
      : await this.pool.query(
          'SELECT id, site, name, current_version, release_version, created_at, updated_at FROM drawings ORDER BY updated_at DESC'
        );
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      site: r.site,
      currentVersion: Number(r.current_version),
      releaseVersion: r.release_version === null ? null : Number(r.release_version),
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    }));
  }

  async sites() {
    await this.init();
    const { rows } = await this.pool.query(
      'SELECT site AS id, COUNT(*)::int AS drawings, MAX(updated_at) AS updated_at FROM drawings GROUP BY site ORDER BY site'
    );
    return rows.map((r) => ({
      id: r.id,
      name: r.id,
      drawings: Number(r.drawings),
      updatedAt: r.updated_at === null ? 0 : Number(r.updated_at),
    }));
  }

  async create(name, rawData, note = '', site = DEFAULT_SITE) {
    assertSafeId(site, 'site');
    await this.init();
    const id = crypto.randomBytes(6).toString('hex');
    const { data, removed } = sanitizeDrawing(rawData);
    const now = Date.now();
    const finalName = String(name || data?.name || '未命名图纸');
    await this.withTx(async (client) => {
      await client.query(
        'INSERT INTO drawings (id, site, name, current_version, release_version, released_at, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
        [id, site, finalName, 1, null, null, now, now]
      );
      await client.query(
        'INSERT INTO drawing_versions (drawing_id, version, created_at, note, data) VALUES ($1,$2,$3,$4,$5::jsonb)',
        [id, 1, now, String(note || ''), JSON.stringify(data)]
      );
    });
    return { id, name: finalName, site, version: 1, updatedAt: now, strippedFields: removed.length };
  }

  async get(id, selector = {}) {
    await this.init();
    const client = await this.pool.connect();
    try {
      const row = await this.readRow(client, id, selector.site);
      let version = Number(row.current_version);
      if (selector.release) {
        if (!row.release_version) throw httpError(404, 'No released version');
        version = Number(row.release_version);
      } else if (selector.version !== null && selector.version !== undefined && selector.version !== '') {
        version = Number(selector.version);
      }
      const { rows } = await client.query(
        'SELECT * FROM drawing_versions WHERE drawing_id = $1 AND version = $2',
        [id, version]
      );
      const entry = rows[0];
      if (!entry) throw httpError(404, `Version ${version} not found`);
      const { data, removed } = sanitizeDrawing(parseJsonColumn(entry.data));
      return {
        id: row.id,
        name: row.name,
        site: row.site,
        version: Number(entry.version),
        currentVersion: Number(row.current_version),
        releaseVersion: row.release_version === null ? null : Number(row.release_version),
        releasedAt: row.released_at === null ? null : Number(row.released_at),
        createdAt: Number(entry.created_at),
        updatedAt: Number(row.updated_at),
        note: entry.note,
        strippedFields: removed.length,
        data,
      };
    } finally {
      client.release();
    }
  }

  async releaseMeta(id, opts = {}) {
    await this.init();
    const client = await this.pool.connect();
    try {
      const row = await this.readRow(client, id, opts.site);
      return {
        id: row.id,
        name: row.name,
        site: row.site,
        currentVersion: Number(row.current_version),
        releaseVersion: row.release_version === null ? null : Number(row.release_version),
        releasedAt: row.released_at === null ? null : Number(row.released_at),
        updatedAt: Number(row.updated_at),
      };
    } finally {
      client.release();
    }
  }

  async update(id, rawData, baseVersion = null, note = '', opts = {}) {
    return this.withTx(async (client) => {
      const row = await this.readRow(client, id, opts.site, true);
      const current = Number(row.current_version);
      const baseVer = baseVersion !== null && baseVersion !== undefined ? Number(baseVersion) : null;
      const mismatch = baseVer !== null && baseVer !== current;
      if (mismatch && !opts.force) {
        const { rows: curRows } = await client.query(
          'SELECT data FROM drawing_versions WHERE drawing_id = $1 AND version = $2',
          [id, current]
        );
        const raw = curRows[0]?.data;
        const serverData = typeof raw === 'string' ? JSON.parse(raw) : raw || {};
        let baseData = null;
        if (baseVer !== null) {
          const { rows: baseRows } = await client.query(
            'SELECT data FROM drawing_versions WHERE drawing_id = $1 AND version = $2',
            [id, baseVer]
          );
          const braw = baseRows[0]?.data;
          baseData = typeof braw === 'string' ? JSON.parse(braw) : braw || null;
        }
        throw httpError(409, `Version conflict: current=${current}, base=${baseVersion}`, {
          serverVersion: current,
          baseVersion: baseVer,
          diff: baseData ? summarizeDrawingDiff(serverData, baseData) : null,
        });
      }
      const overwrittenVersion = mismatch && opts.force ? current : undefined;
      const { data, removed } = sanitizeDrawing(rawData);
      const now = Date.now();
      const version = current + 1;
      const name = data?.name ? String(data.name) : row.name;
      await client.query(
        'INSERT INTO drawing_versions (drawing_id, version, created_at, note, data) VALUES ($1,$2,$3,$4,$5::jsonb)',
        [id, version, now, String(note || ''), JSON.stringify(data)]
      );
      await client.query(
        'UPDATE drawings SET name = $1, current_version = $2, updated_at = $3 WHERE id = $4',
        [name, version, now, id]
      );
      const keep = await this.retainedDsIds(client, id, version, row.release_version);
      const prunedCredentials = await this.pruneCredentials(client, id, keep);
      return {
        id,
        name,
        site: row.site,
        version,
        updatedAt: now,
        strippedFields: removed.length,
        prunedCredentials,
        ...(overwrittenVersion !== undefined ? { overwrittenVersion } : {}),
      };
    });
  }

  async versions(id, opts = {}) {
    await this.init();
    const client = await this.pool.connect();
    try {
      const row = await this.readRow(client, id, opts.site);
      const { rows } = await client.query(
        'SELECT version, created_at, note FROM drawing_versions WHERE drawing_id = $1 ORDER BY version ASC',
        [id]
      );
      return {
        id: row.id,
        site: row.site,
        currentVersion: Number(row.current_version),
        releaseVersion: row.release_version === null ? null : Number(row.release_version),
        versions: rows.map((v) => ({
          version: Number(v.version),
          createdAt: Number(v.created_at),
          note: v.note,
        })),
      };
    } finally {
      client.release();
    }
  }

  async release(id, version = null, opts = {}) {
    return this.withTx(async (client) => {
      const row = await this.readRow(client, id, opts.site, true);
      const current = Number(row.current_version);
      const target =
        version === null || version === undefined || version === '' ? current : Number(version);
      const exists = await client.query(
        'SELECT version FROM drawing_versions WHERE drawing_id = $1 AND version = $2',
        [id, target]
      );
      if (!exists.rows.length) throw httpError(404, `Version ${target} not found`);
      const now = Date.now();
      await client.query(
        'UPDATE drawings SET release_version = $1, released_at = $2, updated_at = $3 WHERE id = $4',
        [target, now, now, id]
      );
      const keep = await this.retainedDsIds(client, id, current, target);
      const prunedCredentials = await this.pruneCredentials(client, id, keep);
      return {
        id,
        site: row.site,
        releaseVersion: target,
        releasedAt: now,
        updatedAt: now,
        prunedCredentials,
      };
    });
  }

  async remove(id, opts = {}) {
    return this.withTx(async (client) => {
      const row = await this.readRow(client, id, opts.site, true);
      const countRes = await client.query(
        'SELECT COUNT(*)::int AS c FROM credentials WHERE drawing_id = $1',
        [id]
      );
      const count = Number(countRes.rows[0].c);
      await client.query('DELETE FROM credentials WHERE drawing_id = $1', [id]);
      await client.query('DELETE FROM drawing_versions WHERE drawing_id = $1', [id]);
      await client.query('DELETE FROM drawings WHERE id = $1', [id]);
      return { id, site: row.site, deleted: true, removedCredentials: count };
    });
  }

  async getCredentials(drawingId, dsId) {
    assertSafeId(drawingId, 'drawingId');
    assertSafeId(dsId, 'dsId');
    await this.init();
    const { rows } = await this.pool.query(
      'SELECT data FROM credentials WHERE drawing_id = $1 AND ds_id = $2',
      [drawingId, dsId]
    );
    if (!rows[0]) return null;
    return decodeCredential(this.cipher, parseJsonColumn(rows[0].data));
  }

  async saveCredentials(drawingId, dsId, creds) {
    assertSafeId(drawingId, 'drawingId');
    assertSafeId(dsId, 'dsId');
    await this.init();
    const client = await this.pool.connect();
    try {
      const row = await this.readRow(client, drawingId);
      const out = {};
      for (const [k, v] of Object.entries(creds || {})) {
        if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') out[k] = v;
      }
      await client.query(
        `INSERT INTO credentials (drawing_id, ds_id, data, updated_at) VALUES ($1,$2,$3::jsonb,$4)
         ON CONFLICT (drawing_id, ds_id) DO UPDATE SET data = EXCLUDED.data, updated_at = EXCLUDED.updated_at`,
        [
          drawingId,
          dsId,
          this.cipher ? JSON.stringify(this.cipher.encrypt(out)) : JSON.stringify(out),
          Date.now(),
        ]
      );
      return { drawingId, dsId, site: row.site, keys: Object.keys(out) };
    } finally {
      client.release();
    }
  }

  async deleteCredentials(drawingId, dsId) {
    assertSafeId(drawingId, 'drawingId');
    assertSafeId(dsId, 'dsId');
    await this.init();
    let site = DEFAULT_SITE;
    const { rows } = await this.pool.query('SELECT site FROM drawings WHERE id = $1', [drawingId]);
    if (rows[0]) site = rows[0].site;
    await this.pool.query('DELETE FROM credentials WHERE drawing_id = $1 AND ds_id = $2', [
      drawingId,
      dsId,
    ]);
    return { drawingId, dsId, site, deleted: true };
  }

  async listCredentialIds(drawingId) {
    assertSafeId(drawingId, 'drawingId');
    await this.init();
    const client = await this.pool.connect();
    try {
      await this.readRow(client, drawingId);
      const { rows } = await client.query(
        'SELECT ds_id FROM credentials WHERE drawing_id = $1 ORDER BY ds_id ASC',
        [drawingId]
      );
      return rows.map((r) => r.ds_id);
    } finally {
      client.release();
    }
  }

  async addAudit(entry = {}) {
    await this.init();
    const rec = {
      ts: entry.ts ?? Date.now(),
      site: entry.site || DEFAULT_SITE,
      drawingId: entry.drawingId || null,
      action: String(entry.action || ''),
      actor: entry.actor || 'anonymous',
      detail: entry.detail ?? null,
      ip: entry.ip || null,
    };
    const { rows } = await this.pool.query(
      'INSERT INTO audit_log (ts, site, drawing_id, action, actor, detail, ip) VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7) RETURNING id',
      [
        rec.ts,
        rec.site,
        rec.drawingId,
        rec.action,
        rec.actor,
        rec.detail === null ? null : JSON.stringify(rec.detail),
        rec.ip,
      ]
    );
    return { id: Number(rows[0].id), ...rec };
  }

  async listAudit(filter = {}) {
    await this.init();
    const f = normalizeAuditFilter(filter);
    const where = [];
    const params = [];
    const add = (sql, value) => {
      params.push(value);
      where.push(sql.replace('$?', `$${params.length}`));
    };
    if (f.site) add('site = $?', f.site);
    if (f.drawingId) add('drawing_id = $?', f.drawingId);
    if (f.action) add('action = $?', f.action);
    const whereSql = where.length ? ` WHERE ${where.join(' AND ')}` : '';
    const countRes = await this.pool.query(
      `SELECT COUNT(*)::int AS c FROM audit_log${whereSql}`,
      params
    );
    const total = Number(countRes.rows[0].c);
    const limitIdx = params.length + 1;
    const { rows } = await this.pool.query(
      `SELECT * FROM audit_log${whereSql} ORDER BY id DESC LIMIT $${limitIdx}`,
      [...params, f.limit]
    );
    const items = rows.map((r) => ({
      id: Number(r.id),
      ts: Number(r.ts),
      site: r.site,
      drawingId: r.drawing_id,
      action: r.action,
      actor: r.actor,
      detail: parseJsonColumn(r.detail),
      ip: r.ip,
    }));
    return { items, total };
  }

  // ---- 报警事件 ----

  alarmRowToEvent(r) {
    return {
      id: r.id,
      site: r.site,
      drawingId: r.drawing_id,
      dsId: r.ds_id,
      dsName: r.ds_name,
      pointKey: r.point_key,
      pointName: r.point_name,
      type: r.type,
      level: r.level,
      message: r.message,
      value: r.value,
      startedAt: Number(r.started_at),
      endedAt: r.ended_at === null || r.ended_at === undefined ? null : Number(r.ended_at),
      ackAt: r.ack_at === null || r.ack_at === undefined ? null : Number(r.ack_at),
      ackBy: r.ack_by ?? null,
    };
  }

  async addAlarmEvents(drawingId, events) {
    await this.init();
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // 行锁防并发覆盖（与图纸写锁同口径），同时校验图纸存在
      await client.query('SELECT id FROM drawings WHERE id = $1 FOR UPDATE', [drawingId]);
      const siteRes = await client.query('SELECT site FROM drawings WHERE id = $1', [drawingId]);
      if (!siteRes.rows.length) throw httpError(404, 'Drawing not found');
      const site = siteRes.rows[0].site || DEFAULT_SITE;
      const norm = Array.isArray(events) ? events : [events];
      const items = [];
      for (const raw of norm) {
        const ev = normalizeAlarmEvent(raw, { drawingId, site });
        ev.id = `evt_${crypto.randomBytes(6).toString('hex')}`;
        await client.query(
          `INSERT INTO alarm_events (id, drawing_id, site, ds_id, ds_name, point_key, point_name, type, level, message, value, started_at, ended_at, ack_at, ack_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
          [
            ev.id, drawingId, site, ev.dsId, ev.dsName, ev.pointKey, ev.pointName, ev.type, ev.level,
            ev.message, ev.value, ev.startedAt, ev.endedAt, ev.ackAt, ev.ackBy,
          ]
        );
        items.push({ ...ev, state: alarmStateOf(ev) });
      }
      // 容量封顶：保留最近 ALARM_EVENTS_CAP 条
      await client.query(
        `DELETE FROM alarm_events WHERE drawing_id = $1 AND id IN (
           SELECT id FROM alarm_events WHERE drawing_id = $1 ORDER BY started_at ASC
           OFFSET $2)`,
        [drawingId, ALARM_EVENTS_CAP]
      );
      await client.query('COMMIT');
      return { items };
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // 连接已失效
      }
      throw err;
    } finally {
      client.release();
    }
  }

  async ackAlarmEvent(drawingId, eventId, by = null) {
    await this.init();
    const { rows } = await this.pool.query(
      `UPDATE alarm_events SET ack_at = $3, ack_by = $4
       WHERE drawing_id = $1 AND id = $2 AND ack_at IS NULL
       RETURNING *`,
      [drawingId, eventId, Date.now(), by ? String(by).slice(0, 64) : null]
    );
    if (rows.length) return this.alarmRowToEvent(rows[0]);
    // 未更新：事件不存在，或已确认（幂等返回现有记录）
    const exist = await this.pool.query('SELECT * FROM alarm_events WHERE drawing_id = $1 AND id = $2', [
      drawingId,
      eventId,
    ]);
    if (!exist.rows.length) throw httpError(404, 'Alarm event not found');
    return this.alarmRowToEvent(exist.rows[0]);
  }

  async assertDrawingExists(drawingId) {
    const { rows } = await this.pool.query('SELECT id FROM drawings WHERE id = $1', [drawingId]);
    if (!rows.length) throw httpError(404, 'Drawing not found');
  }

  /** 恢复（关闭）报警事件：写 endedAt；幂等 */
  async closeAlarmEvent(drawingId, eventId, endedAt = null) {
    await this.init();
    await this.assertDrawingExists(drawingId);
    const ts = Number(endedAt) || Date.now();
    const upd = await this.pool.query(
      'UPDATE alarm_events SET ended_at = $3 WHERE drawing_id = $1 AND id = $2 AND ended_at IS NULL RETURNING *',
      [drawingId, eventId, ts]
    );
    if (upd.rows.length) return { ...this.alarmRowToEvent(upd.rows[0]), state: alarmStateOf(this.alarmRowToEvent(upd.rows[0])) };
    const exist = await this.pool.query('SELECT * FROM alarm_events WHERE drawing_id = $1 AND id = $2', [drawingId, eventId]);
    if (!exist.rows.length) throw httpError(404, 'Alarm event not found');
    return { ...this.alarmRowToEvent(exist.rows[0]), state: alarmStateOf(this.alarmRowToEvent(exist.rows[0])) };
  }

  async listAlarmEvents(drawingId, filter = {}) {
    await this.init();
    await this.assertDrawingExists(drawingId);
    const f = normalizeAlarmFilter(filter);
    const where = ['drawing_id = $1'];
    const params = [drawingId];
    const add = (sql, value) => {
      params.push(value);
      where.push(sql.replace('$?', `$${params.length}`));
    };
    if (f.level) add('level = $?', f.level);
    if (f.key) add('point_key = $?', f.key);
    if (f.from !== undefined) add('started_at >= $?', f.from);
    if (f.to !== undefined) add('started_at <= $?', f.to);
    const whereSql = ` WHERE ${where.join(' AND ')}`;
    const countRes = await this.pool.query(
      `SELECT COUNT(*)::int AS c FROM alarm_events${whereSql}`,
      params
    );
    const total = Number(countRes.rows[0].c);
    const limitIdx = params.length + 1;
    const rowsAll = await this.pool.query(
      `SELECT * FROM alarm_events${whereSql} ORDER BY started_at DESC LIMIT $${limitIdx}`,
      [...params, ALARM_EVENTS_CAP]
    );
    const all = rowsAll.rows.map((r) => this.alarmRowToEvent(r)).filter((ev) => matchAlarmEvent(ev, f));
    return { items: all.slice(f.offset, f.offset + f.limit), total };
  }

  // ---- 报警搁置（shelve）----

  /** 新增/刷新搁置（同 dsId+pointKey 覆盖）；返回当前全量有效搁置 */
  async setAlarmShelve(drawingId, item) {
    await this.init();
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // 行锁防并发覆盖（与报警写入同口径），同时校验图纸存在
      const own = await client.query('SELECT id, site FROM drawings WHERE id = $1 FOR UPDATE', [drawingId]);
      if (!own.rows.length) throw httpError(404, 'Drawing not found');
      const site = own.rows[0].site || null;
      const now = Date.now();
      const norm = normalizeAlarmShelve(item, now);
      if (!norm) {
        const e = new Error('dsId and pointKey are required');
        e.status = 400;
        throw e;
      }
      // 惰性清理过期
      await client.query('DELETE FROM alarm_shelves WHERE drawing_id = $1 AND until > 0 AND until <= $2', [drawingId, now]);
      await client.query(
        `INSERT INTO alarm_shelves (drawing_id, ds_id, point_key, until, by, created_at)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (drawing_id, ds_id, point_key)
         DO UPDATE SET until = EXCLUDED.until, by = EXCLUDED.by, created_at = EXCLUDED.created_at`,
        [drawingId, norm.dsId, norm.pointKey, norm.until, norm.by, norm.createdAt]
      );
      const result = await this.listShelvesUnlocked(drawingId, now, client);
      await client.query('COMMIT');
      return { site, ...result };
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch { /* 忽略回滚失败 */ }
      throw err;
    } finally {
      client.release();
    }
  }

  /** 解除搁置；不存在时 404 */
  async removeAlarmShelve(drawingId, dsId, pointKey) {
    await this.init();
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const own = await client.query('SELECT id, site FROM drawings WHERE id = $1 FOR UPDATE', [drawingId]);
      if (!own.rows.length) throw httpError(404, 'Drawing not found');
      const site = own.rows[0].site || null;
      const now = Date.now();
      const del = await client.query(
        'DELETE FROM alarm_shelves WHERE drawing_id = $1 AND ds_id = $2 AND point_key = $3',
        [drawingId, String(dsId), String(pointKey)]
      );
      if (!del.rowCount) throw httpError(404, 'Shelve not found');
      const result = await this.listShelvesUnlocked(drawingId, now, client);
      await client.query('COMMIT');
      return { site, ...result };
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch { /* 忽略回滚失败 */ }
      throw err;
    } finally {
      client.release();
    }
  }

  /** 列出有效搁置（过期条目惰性剔除） */
  async listAlarmShelves(drawingId) {
    await this.init();
    const siteRes = await this.pool.query('SELECT site FROM drawings WHERE id = $1', [drawingId]);
    if (!siteRes.rows.length) throw httpError(404, 'Drawing not found');
    const result = await this.listShelvesUnlocked(drawingId, Date.now());
    return { site: siteRes.rows[0].site || null, ...result };
  }

  async listShelvesUnlocked(drawingId, now, client = null) {
    const q = (sql, params) => (client ? client.query(sql, params) : this.pool.query(sql, params));
    await q('DELETE FROM alarm_shelves WHERE drawing_id = $1 AND until > 0 AND until <= $2', [drawingId, now]);
    const { rows } = await q(
      'SELECT ds_id, point_key, until, by, created_at FROM alarm_shelves WHERE drawing_id = $1 ORDER BY created_at DESC',
      [drawingId]
    );
    const items = rows.map((r) => ({ dsId: r.ds_id, pointKey: r.point_key, until: Number(r.until), by: r.by, createdAt: Number(r.created_at) }));
    return { items, total: items.length };
  }

  // ---- 用户（auth，0.7.0 M1）----

  userRowToUser(r) {
    return {
      username: r.username,
      passwordHash: r.password_hash,
      role: r.role,
      createdAt: Number(r.created_at),
      createdBy: r.created_by || 'system',
      ...(r.updated_at ? { updatedAt: Number(r.updated_at), updatedBy: r.updated_by || undefined } : {}),
    };
  }

  async listUsers() {
    await this.init();
    const { rows } = await this.pool.query('SELECT * FROM users ORDER BY created_at ASC');
    const items = rows.map((r) => sanitizeUser(this.userRowToUser(r)));
    return { items, total: items.length };
  }

  async getUserByUsername(username) {
    await this.init();
    const key = normalizeUsername(username);
    if (!key) return null;
    const { rows } = await this.pool.query('SELECT * FROM users WHERE username = $1', [key]);
    return rows.length ? sanitizeUser(this.userRowToUser(rows[0])) : null;
  }

  /** 登录校验用：返回含 passwordHash 的完整记录 */
  async getUserAuth(username) {
    await this.init();
    const key = normalizeUsername(username);
    if (!key) return null;
    const { rows } = await this.pool.query('SELECT * FROM users WHERE username = $1', [key]);
    return rows.length ? this.userRowToUser(rows[0]) : null;
  }

  async createUser({ username, passwordHash, role, by } = {}) {
    await this.init();
    const norm = normalizeUser({ username, passwordHash, role, createdBy: by });
    if (!norm) throw httpError(400, 'Invalid user input (username / role / passwordHash)');
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const dup = await client.query('SELECT 1 FROM users WHERE username = $1', [norm.username]);
      if (dup.rows.length) throw httpError(409, 'User already exists');
      await client.query(
        'INSERT INTO users (username, password_hash, role, created_by, created_at) VALUES ($1, $2, $3, $4, $5)',
        [norm.username, norm.passwordHash, norm.role, norm.createdBy, norm.createdAt]
      );
      await client.query('COMMIT');
      return sanitizeUser(norm);
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch { /* 忽略回滚失败 */ }
      throw err;
    } finally {
      client.release();
    }
  }

  async updateUserPassword(username, passwordHash, by) {
    await this.init();
    const key = normalizeUsername(username);
    if (!key) throw httpError(400, 'Invalid username');
    if (typeof passwordHash !== 'string' || !passwordHash) throw httpError(400, 'passwordHash required');
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const res = await client.query(
        'UPDATE users SET password_hash = $1, updated_by = $2, updated_at = $3 WHERE username = $4',
        [passwordHash, String(by || 'system').slice(0, 64), Date.now(), key]
      );
      if (!res.rowCount) throw httpError(404, 'User not found');
      const { rows } = await client.query('SELECT * FROM users WHERE username = $1', [key]);
      await client.query('COMMIT');
      return sanitizeUser(this.userRowToUser(rows[0]));
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch { /* 忽略回滚失败 */ }
      throw err;
    } finally {
      client.release();
    }
  }

  async updateUserRole(username, role, by) {
    await this.init();
    const key = normalizeUsername(username);
    if (!key) throw httpError(400, 'Invalid username');
    const normRole = normalizeRole(role);
    if (!normRole) throw httpError(400, 'Invalid role');
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const res = await client.query(
        'UPDATE users SET role = $1, updated_by = $2, updated_at = $3 WHERE username = $4',
        [normRole, String(by || 'system').slice(0, 64), Date.now(), key]
      );
      if (!res.rowCount) throw httpError(404, 'User not found');
      const { rows } = await client.query('SELECT * FROM users WHERE username = $1', [key]);
      await client.query('COMMIT');
      return sanitizeUser(this.userRowToUser(rows[0]));
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch { /* 忽略回滚失败 */ }
      throw err;
    } finally {
      client.release();
    }
  }

  async deleteUser(username) {
    await this.init();
    const key = normalizeUsername(username);
    if (!key) throw httpError(400, 'Invalid username');
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const del = await client.query('DELETE FROM users WHERE username = $1', [key]);
      if (!del.rowCount) throw httpError(404, 'User not found');
      await client.query('COMMIT');
      return { username: key, removed: true };
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch { /* 忽略回滚失败 */ }
      throw err;
    } finally {
      client.release();
    }
  }

  // ---- 编辑锁（edit-lock，0.7.0 β）：事务内行锁保证跨实例原子获取/接管 ----

  lockRowToLock(r) {
    return { holder: r.holder, role: r.role || 'operator', acquiredAt: Number(r.acquired_at), expiresAt: Number(r.expires_at) };
  }

  async getEditLock(drawingId) {
    await this.init();
    const siteRes = await this.pool.query('SELECT site FROM drawings WHERE id = $1', [drawingId]);
    if (!siteRes.rows.length) throw httpError(404, 'Drawing not found');
    const { rows } = await this.pool.query('SELECT * FROM edit_locks WHERE drawing_id = $1', [drawingId]);
    const lock = rows.length && lockAlive(this.lockRowToLock(rows[0])) ? this.lockRowToLock(rows[0]) : null;
    return { site: siteRes.rows[0].site || null, lock };
  }

  async acquireEditLock(drawingId, { holder, role, takeover = false } = {}) {
    await this.init();
    const norm = normalizeEditLock({ holder, role }, Date.now(), editLockTtlMs());
    if (!norm) throw httpError(400, 'Invalid lock holder');
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const own = await client.query('SELECT id, site FROM drawings WHERE id = $1 FOR UPDATE', [drawingId]);
      if (!own.rows.length) throw httpError(404, 'Drawing not found');
      const site = own.rows[0].site || null;
      const currentRes = await client.query('SELECT * FROM edit_locks WHERE drawing_id = $1 FOR UPDATE', [drawingId]);
      const currentLock = currentRes.rows.length && lockAlive(this.lockRowToLock(currentRes.rows[0]))
        ? this.lockRowToLock(currentRes.rows[0])
        : null;
      let takeoverFrom = null;
      if (currentLock && currentLock.holder !== norm.holder) {
        if (!takeover) {
          const e = httpError(409, `Drawing is being edited by ${currentLock.holder}`);
          e.details = { holder: currentLock.holder, role: currentLock.role, acquiredAt: currentLock.acquiredAt };
          throw e;
        }
        takeoverFrom = { holder: currentLock.holder, role: currentLock.role };
      }
      await client.query(
        `INSERT INTO edit_locks (drawing_id, holder, role, acquired_at, expires_at)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (drawing_id)
         DO UPDATE SET holder = EXCLUDED.holder, role = EXCLUDED.role, acquired_at = EXCLUDED.acquired_at, expires_at = EXCLUDED.expires_at`,
        [drawingId, norm.holder, norm.role, norm.acquiredAt, norm.expiresAt]
      );
      await client.query('COMMIT');
      return { site, lock: norm, takeoverFrom };
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch { /* 忽略回滚失败 */ }
      throw err;
    } finally {
      client.release();
    }
  }

  async renewEditLock(drawingId, holder) {
    await this.init();
    const norm = normalizeEditLock({ holder }, Date.now(), editLockTtlMs());
    if (!norm) throw httpError(400, 'Invalid lock holder');
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const own = await client.query('SELECT id FROM drawings WHERE id = $1 FOR UPDATE', [drawingId]);
      if (!own.rows.length) throw httpError(404, 'Drawing not found');
      const currentRes = await client.query('SELECT * FROM edit_locks WHERE drawing_id = $1 FOR UPDATE', [drawingId]);
      const currentLock = currentRes.rows.length && lockAlive(this.lockRowToLock(currentRes.rows[0]))
        ? this.lockRowToLock(currentRes.rows[0])
        : null;
      if (!currentLock || currentLock.holder !== norm.holder) {
        throw httpError(404, 'Edit lock not held by you');
      }
      await client.query('UPDATE edit_locks SET expires_at = $1 WHERE drawing_id = $2', [norm.expiresAt, drawingId]);
      await client.query('COMMIT');
      return { lock: { ...currentLock, expiresAt: norm.expiresAt } };
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch { /* 忽略回滚失败 */ }
      throw err;
    } finally {
      client.release();
    }
  }

  async releaseEditLock(drawingId, holder) {
    await this.init();
    const key = normalizeUsername(holder);
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const own = await client.query('SELECT id FROM drawings WHERE id = $1 FOR UPDATE', [drawingId]);
      if (!own.rows.length) throw httpError(404, 'Drawing not found');
      const currentRes = await client.query('SELECT * FROM edit_locks WHERE drawing_id = $1 FOR UPDATE', [drawingId]);
      const currentLock = currentRes.rows.length && lockAlive(this.lockRowToLock(currentRes.rows[0]))
        ? this.lockRowToLock(currentRes.rows[0])
        : null;
      if (!currentLock || currentLock.holder !== key) {
        throw httpError(404, 'Edit lock not held by you');
      }
      await client.query('DELETE FROM edit_locks WHERE drawing_id = $1', [drawingId]);
      await client.query('COMMIT');
      return { released: true };
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch { /* 忽略回滚失败 */ }
      throw err;
    } finally {
      client.release();
    }
  }

  // ---- 历史点位 ----

  /** 惰性清理：保留期删除（每图纸 60s 节流）+ 容量封顶（超容量即执行） */
  async purgeHistoryThrottled(drawingId, client) {
    const now = Date.now();
    const cutoff = historyRetentionCutoff(now);
    const last = this.historyPurgeAt.get(drawingId) || 0;
    if (cutoff > 0 && now - last >= 60000) {
      this.historyPurgeAt.set(drawingId, now);
      await client.query('DELETE FROM history_points WHERE drawing_id = $1 AND t < $2', [drawingId, cutoff]);
    }
    const countRes = await client.query(
      'SELECT COUNT(*)::int AS c FROM history_points WHERE drawing_id = $1',
      [drawingId]
    );
    if (Number(countRes.rows[0].c) > HISTORY_POINTS_CAP) {
      await client.query(
        `DELETE FROM history_points WHERE drawing_id = $1 AND ctid NOT IN (
           SELECT ctid FROM history_points WHERE drawing_id = $1 ORDER BY t DESC LIMIT $2
         )`,
        [drawingId, HISTORY_POINTS_CAP]
      );
    }
  }

  async addHistoryPoints(drawingId, raw) {
    await this.init();
    await this.assertDrawingExists(drawingId);
    const points = normalizeHistoryPoints(raw);
    if (!points.length) return { saved: 0 };
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      for (const p of points) {
        await client.query(
          `INSERT INTO history_points (drawing_id, point_key, t, v) VALUES ($1,$2,$3,$4)
           ON CONFLICT (drawing_id, point_key, t) DO UPDATE SET v = excluded.v`,
          [drawingId, p.key, p.t, p.v]
        );
      }
      await this.purgeHistoryThrottled(drawingId, client);
      await client.query('COMMIT');
      return { saved: points.length };
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // 连接已失效
      }
      throw err;
    } finally {
      client.release();
    }
  }

  async listHistory(drawingId, filter = {}) {
    await this.init();
    await this.assertDrawingExists(drawingId);
    const f = normalizeHistoryFilter(filter);
    const where = ['drawing_id = $1'];
    const params = [drawingId];
    const add = (sql, value) => {
      params.push(value);
      where.push(sql.replace('$?', `$${params.length}`));
    };
    if (f.key) add('point_key = $?', f.key);
    if (f.from !== undefined) add('t >= $?', f.from);
    if (f.to !== undefined) add('t <= $?', f.to);
    const whereSql = ` WHERE ${where.join(' AND ')}`;
    const aggRes = await this.pool.query(
      `SELECT COUNT(*)::int AS c, MIN(t) AS oldest, MAX(t) AS newest FROM history_points${whereSql}`,
      params
    );
    const total = Number(aggRes.rows[0].c);
    const limitIdx = params.length + 1;
    const { rows } = await this.pool.query(
      `SELECT point_key, t, v FROM history_points${whereSql} ORDER BY t ASC LIMIT $${limitIdx}`,
      [...params, f.limit]
    );
    return {
      items: rows.map((r) => ({ key: r.point_key, t: Number(r.t), v: r.v })),
      total,
      oldest: total ? Number(aggRes.rows[0].oldest) : null,
      newest: total ? Number(aggRes.rows[0].newest) : null,
    };
  }
}
