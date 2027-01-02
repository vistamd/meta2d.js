import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { sanitizeDrawing } from './sanitize.mjs';
import { summarizeDrawingDiff } from './drawing-diff.mjs';
import {
  resolveCredentialCipher,
  encodeCredential,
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

/**
 * SQLite 存储驱动（node:sqlite，零第三方依赖；需要 Node >= 22.13 或带 --experimental-sqlite）。
 * 与 DrawingStore 提供相同接口，并支持多站点（drawings.site）、审计日志表（audit_log）与
 * 事务级乐观锁；适合多站点部署与需要持久化审计的生产环境。通过 STORE_DRIVER=sqlite 启用。
 *
 * 注意：node:sqlite 在实例化时才 require，避免 file 驱动启动时也触发 ExperimentalWarning。
 */
export class SqliteStore {
  constructor(dataDir, options = {}) {
    this.driver = 'sqlite';
    this.dataDir = path.resolve(dataDir);
    fs.mkdirSync(this.dataDir, { recursive: true });
    this.dbPath = path.join(this.dataDir, 'diagram-flow.db');
    this.historyPurgeAt = new Map();
    this.cipher = resolveCredentialCipher(options);
    this.credentialsEncrypted = !!this.cipher;
    const { DatabaseSync } = require('node:sqlite');
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec('PRAGMA synchronous = NORMAL');
    this.db.exec('PRAGMA busy_timeout = 5000');
    this.db.exec('PRAGMA foreign_keys = ON');
    this.ensureSchema();
    this.migratedCredentials = this.migrateCredentials();
  }

  /** 已配置 CREDENTIAL_KEY 时，把 credentials 表中遗留的明文行原地加密；返回迁移数量（幂等） */
  migrateCredentials() {
    if (!this.cipher) return 0;
    const rows = this.db
      .prepare('SELECT drawing_id, ds_id, data FROM credentials')
      .all();
    const upd = this.db.prepare(
      'UPDATE credentials SET data = ? WHERE drawing_id = ? AND ds_id = ?'
    );
    let migrated = 0;
    this.tx(() => {
      for (const r of rows) {
        const text = String(r.data ?? '').trim();
        if (isEncryptedPayload(text)) continue;
        let obj;
        try {
          obj = JSON.parse(text);
        } catch {
          continue; // 损坏数据不阻断启动
        }
        upd.run(this.cipher.encrypt(obj), r.drawing_id, r.ds_id);
        migrated += 1;
      }
    });
    return migrated;
  }

  ensureSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS drawings (
        id TEXT PRIMARY KEY,
        site TEXT NOT NULL DEFAULT 'default',
        name TEXT NOT NULL,
        current_version INTEGER NOT NULL,
        release_version INTEGER,
        released_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_drawings_site ON drawings(site);
      CREATE INDEX IF NOT EXISTS idx_drawings_updated ON drawings(updated_at DESC);
      CREATE TABLE IF NOT EXISTS drawing_versions (
        drawing_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        note TEXT NOT NULL DEFAULT '',
        data TEXT NOT NULL,
        PRIMARY KEY (drawing_id, version),
        FOREIGN KEY (drawing_id) REFERENCES drawings(id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS credentials (
        drawing_id TEXT NOT NULL,
        ds_id TEXT NOT NULL,
        data TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (drawing_id, ds_id),
        FOREIGN KEY (drawing_id) REFERENCES drawings(id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        site TEXT,
        drawing_id TEXT,
        action TEXT NOT NULL,
        actor TEXT,
        detail TEXT,
        ip TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit_log(ts DESC);
      CREATE INDEX IF NOT EXISTS idx_audit_drawing ON audit_log(drawing_id);
      CREATE TABLE IF NOT EXISTS alarm_events (
        id TEXT PRIMARY KEY,
        drawing_id TEXT NOT NULL,
        site TEXT,
        ds_id TEXT,
        ds_name TEXT,
        point_key TEXT NOT NULL,
        point_name TEXT,
        type TEXT NOT NULL,
        level TEXT NOT NULL,
        message TEXT,
        value TEXT,
        started_at INTEGER NOT NULL,
        ended_at INTEGER,
        ack_at INTEGER,
        ack_by TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_alarm_drawing ON alarm_events(drawing_id, started_at DESC);
      CREATE INDEX IF NOT EXISTS idx_alarm_key ON alarm_events(drawing_id, point_key);
      CREATE TABLE IF NOT EXISTS alarm_shelves (
        drawing_id TEXT NOT NULL,
        ds_id TEXT NOT NULL,
        point_key TEXT NOT NULL,
        until INTEGER NOT NULL,
        by TEXT,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (drawing_id, ds_id, point_key)
      );
      CREATE TABLE IF NOT EXISTS history_points (
        drawing_id TEXT NOT NULL,
        point_key TEXT NOT NULL,
        t INTEGER NOT NULL,
        v TEXT,
        PRIMARY KEY (drawing_id, point_key, t)
      );
      CREATE INDEX IF NOT EXISTS idx_history_t ON history_points(drawing_id, t);
      CREATE TABLE IF NOT EXISTS users (
        username TEXT PRIMARY KEY,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL,
        created_by TEXT,
        created_at INTEGER NOT NULL,
        updated_by TEXT,
        updated_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS edit_locks (
        drawing_id TEXT PRIMARY KEY REFERENCES drawings(id) ON DELETE CASCADE,
        holder TEXT NOT NULL,
        role TEXT,
        acquired_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
    `);
  }

  /** 兼容文件驱动的异步 init 接口 */
  async init() {
    this.ensureSchema();
  }

  close() {
    try {
      this.db.close();
    } catch {
      // 已关闭
    }
  }

  tx(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // 事务已回滚
      }
      throw err;
    }
  }

  readRow(id, site) {
    const row = this.db.prepare('SELECT * FROM drawings WHERE id = ?').get(id);
    if (!row || (site && row.site !== site)) throw httpError(404, 'Drawing not found');
    return row;
  }

  /** 版本数据里引用的数据源 id：当前编辑版 ∪ 发布版 */
  retainedDsIds(drawingId, currentVersion, releaseVersion) {
    const keep = new Set();
    const versions = new Set([currentVersion]);
    if (releaseVersion) versions.add(releaseVersion);
    const stmt = this.db.prepare('SELECT data FROM drawing_versions WHERE drawing_id = ? AND version = ?');
    for (const v of versions) {
      const row = stmt.get(drawingId, v);
      if (!row) continue;
      try {
        for (const dsId of dsIdsOfData(JSON.parse(row.data))) keep.add(dsId);
      } catch {
        // 损坏版本数据不参与保留判断
      }
    }
    return keep;
  }

  /** 删除不再被当前/发布版本引用的数据源凭据 */
  pruneCredentials(drawingId, keepIds) {
    const rows = this.db.prepare('SELECT ds_id FROM credentials WHERE drawing_id = ?').all(drawingId);
    const del = this.db.prepare('DELETE FROM credentials WHERE drawing_id = ? AND ds_id = ?');
    const removed = [];
    for (const r of rows) {
      if (!keepIds.has(r.ds_id)) {
        del.run(drawingId, r.ds_id);
        removed.push(r.ds_id);
      }
    }
    return removed.sort();
  }

  async list(filter = {}) {
    const rows = filter.site
      ? this.db
          .prepare(
            'SELECT id, site, name, current_version, release_version, created_at, updated_at FROM drawings WHERE site = ? ORDER BY updated_at DESC'
          )
          .all(filter.site)
      : this.db
          .prepare(
            'SELECT id, site, name, current_version, release_version, created_at, updated_at FROM drawings ORDER BY updated_at DESC'
          )
          .all();
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      site: r.site,
      currentVersion: r.current_version,
      releaseVersion: r.release_version ?? null,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }

  async sites() {
    const rows = this.db
      .prepare(
        'SELECT site AS id, COUNT(*) AS drawings, MAX(updated_at) AS updatedAt FROM drawings GROUP BY site ORDER BY site'
      )
      .all();
    return rows.map((r) => ({ id: r.id, name: r.id, drawings: r.drawings, updatedAt: r.updatedAt || 0 }));
  }

  async create(name, rawData, note = '', site = DEFAULT_SITE) {
    assertSafeId(site, 'site');
    const id = crypto.randomBytes(6).toString('hex');
    const { data, removed } = sanitizeDrawing(rawData);
    const now = Date.now();
    const finalName = String(name || data?.name || '未命名图纸');
    this.tx(() => {
      this.db
        .prepare(
          'INSERT INTO drawings (id, site, name, current_version, release_version, released_at, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)'
        )
        .run(id, site, finalName, 1, null, null, now, now);
      this.db
        .prepare('INSERT INTO drawing_versions (drawing_id, version, created_at, note, data) VALUES (?,?,?,?,?)')
        .run(id, 1, now, String(note || ''), JSON.stringify(data));
    });
    return { id, name: finalName, site, version: 1, updatedAt: now, strippedFields: removed.length };
  }

  async get(id, selector = {}) {
    const row = this.readRow(id, selector.site);
    let version = row.current_version;
    if (selector.release) {
      if (!row.release_version) throw httpError(404, 'No released version');
      version = row.release_version;
    } else if (selector.version !== null && selector.version !== undefined && selector.version !== '') {
      version = Number(selector.version);
    }
    const entry = this.db
      .prepare('SELECT * FROM drawing_versions WHERE drawing_id = ? AND version = ?')
      .get(id, version);
    if (!entry) throw httpError(404, `Version ${version} not found`);
    const { data, removed } = sanitizeDrawing(JSON.parse(entry.data));
    return {
      id: row.id,
      name: row.name,
      site: row.site,
      version: entry.version,
      currentVersion: row.current_version,
      releaseVersion: row.release_version ?? null,
      releasedAt: row.released_at ?? null,
      createdAt: entry.created_at,
      updatedAt: row.updated_at,
      note: entry.note,
      strippedFields: removed.length,
      data,
    };
  }

  async releaseMeta(id, opts = {}) {
    const row = this.readRow(id, opts.site);
    return {
      id: row.id,
      name: row.name,
      site: row.site,
      currentVersion: row.current_version,
      releaseVersion: row.release_version ?? null,
      releasedAt: row.released_at ?? null,
      updatedAt: row.updated_at,
    };
  }

  async update(id, rawData, baseVersion = null, note = '', opts = {}) {
    return this.tx(() => {
      const row = this.readRow(id, opts.site);
      const baseVer = baseVersion !== null && baseVersion !== undefined ? Number(baseVersion) : null;
      const mismatch = baseVer !== null && baseVer !== row.current_version;
      if (mismatch && !opts.force) {
        const cur = this.db
          .prepare('SELECT data FROM drawing_versions WHERE drawing_id = ? AND version = ?')
          .get(id, row.current_version);
        const baseEntry = baseVer !== null
          ? this.db.prepare('SELECT data FROM drawing_versions WHERE drawing_id = ? AND version = ?').get(id, baseVer)
          : null;
        const serverData = cur?.data ? JSON.parse(cur.data) : {};
        throw httpError(409, `Version conflict: current=${row.current_version}, base=${baseVersion}`, {
          serverVersion: row.current_version,
          baseVersion: baseVer,
          diff: baseEntry?.data ? summarizeDrawingDiff(serverData, JSON.parse(baseEntry.data)) : null,
        });
      }
      const overwrittenVersion = mismatch && opts.force ? row.current_version : undefined;
      const { data, removed } = sanitizeDrawing(rawData);
      const now = Date.now();
      const version = row.current_version + 1;
      const name = data?.name ? String(data.name) : row.name;
      this.db
        .prepare('INSERT INTO drawing_versions (drawing_id, version, created_at, note, data) VALUES (?,?,?,?,?)')
        .run(id, version, now, String(note || ''), JSON.stringify(data));
      this.db
        .prepare('UPDATE drawings SET name = ?, current_version = ?, updated_at = ? WHERE id = ?')
        .run(name, version, now, id);
      const keep = this.retainedDsIds(id, version, row.release_version);
      const prunedCredentials = this.pruneCredentials(id, keep);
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
    const row = this.readRow(id, opts.site);
    const versions = this.db
      .prepare('SELECT version, created_at, note FROM drawing_versions WHERE drawing_id = ? ORDER BY version ASC')
      .all(id);
    return {
      id: row.id,
      site: row.site,
      currentVersion: row.current_version,
      releaseVersion: row.release_version ?? null,
      versions: versions.map((v) => ({ version: v.version, createdAt: v.created_at, note: v.note })),
    };
  }

  async release(id, version = null, opts = {}) {
    return this.tx(() => {
      const row = this.readRow(id, opts.site);
      const target = version === null || version === undefined || version === '' ? row.current_version : Number(version);
      const exists = this.db
        .prepare('SELECT version FROM drawing_versions WHERE drawing_id = ? AND version = ?')
        .get(id, target);
      if (!exists) throw httpError(404, `Version ${target} not found`);
      const now = Date.now();
      this.db
        .prepare('UPDATE drawings SET release_version = ?, released_at = ?, updated_at = ? WHERE id = ?')
        .run(target, now, now, id);
      const keep = this.retainedDsIds(id, row.current_version, target);
      const prunedCredentials = this.pruneCredentials(id, keep);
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
    return this.tx(() => {
      const row = this.readRow(id, opts.site);
      const count = this.db
        .prepare('SELECT COUNT(*) AS c FROM credentials WHERE drawing_id = ?')
        .get(id).c;
      this.db.prepare('DELETE FROM credentials WHERE drawing_id = ?').run(id);
      this.db.prepare('DELETE FROM drawing_versions WHERE drawing_id = ?').run(id);
      this.db.prepare('DELETE FROM alarm_events WHERE drawing_id = ?').run(id);
      this.db.prepare('DELETE FROM history_points WHERE drawing_id = ?').run(id);
      this.db.prepare('DELETE FROM drawings WHERE id = ?').run(id);
      return { id, site: row.site, deleted: true, removedCredentials: count };
    });
  }

  async getCredentials(drawingId, dsId) {
    assertSafeId(drawingId, 'drawingId');
    assertSafeId(dsId, 'dsId');
    const row = this.db
      .prepare('SELECT data FROM credentials WHERE drawing_id = ? AND ds_id = ?')
      .get(drawingId, dsId);
    if (!row) return null;
    return decodeCredential(this.cipher, row.data);
  }

  async saveCredentials(drawingId, dsId, creds) {
    assertSafeId(drawingId, 'drawingId');
    assertSafeId(dsId, 'dsId');
    const row = this.readRow(drawingId);
    const out = {};
    for (const [k, v] of Object.entries(creds || {})) {
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') out[k] = v;
    }
    this.db
      .prepare(
        `INSERT INTO credentials (drawing_id, ds_id, data, updated_at) VALUES (?,?,?,?)
         ON CONFLICT(drawing_id, ds_id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`
      )
      .run(drawingId, dsId, encodeCredential(this.cipher, out), Date.now());
    return { drawingId, dsId, site: row.site, keys: Object.keys(out) };
  }

  async deleteCredentials(drawingId, dsId) {
    assertSafeId(drawingId, 'drawingId');
    assertSafeId(dsId, 'dsId');
    let site = DEFAULT_SITE;
    const row = this.db.prepare('SELECT site FROM drawings WHERE id = ?').get(drawingId);
    if (row) site = row.site;
    this.db.prepare('DELETE FROM credentials WHERE drawing_id = ? AND ds_id = ?').run(drawingId, dsId);
    return { drawingId, dsId, site, deleted: true };
  }

  async listCredentialIds(drawingId) {
    assertSafeId(drawingId, 'drawingId');
    this.readRow(drawingId);
    const rows = this.db
      .prepare('SELECT ds_id FROM credentials WHERE drawing_id = ? ORDER BY ds_id ASC')
      .all(drawingId);
    return rows.map((r) => r.ds_id);
  }

  async addAudit(entry = {}) {
    const detail = entry.detail === undefined ? null : JSON.stringify(entry.detail);
    const rec = {
      ts: entry.ts ?? Date.now(),
      site: entry.site || DEFAULT_SITE,
      drawingId: entry.drawingId || null,
      action: String(entry.action || ''),
      actor: entry.actor || 'anonymous',
      detail: entry.detail ?? null,
      ip: entry.ip || null,
    };
    const info = this.db
      .prepare('INSERT INTO audit_log (ts, site, drawing_id, action, actor, detail, ip) VALUES (?,?,?,?,?,?,?)')
      .run(rec.ts, rec.site, rec.drawingId, rec.action, rec.actor, detail, rec.ip);
    return { id: Number(info.lastInsertRowid), ...rec };
  }

  async listAudit(filter = {}) {
    const f = normalizeAuditFilter(filter);
    const where = [];
    const params = [];
    if (f.site) {
      where.push('site = ?');
      params.push(f.site);
    }
    if (f.drawingId) {
      where.push('drawing_id = ?');
      params.push(f.drawingId);
    }
    if (f.action) {
      where.push('action = ?');
      params.push(f.action);
    }
    const whereSql = where.length ? ` WHERE ${where.join(' AND ')}` : '';
    const total = this.db.prepare(`SELECT COUNT(*) AS c FROM audit_log${whereSql}`).get(...params).c;
    const rows = this.db
      .prepare(`SELECT * FROM audit_log${whereSql} ORDER BY id DESC LIMIT ?`)
      .all(...params, f.limit);
    const items = rows.map((r) => {
      let detail = null;
      if (r.detail) {
        try {
          detail = JSON.parse(r.detail);
        } catch {
          detail = r.detail;
        }
      }
      return {
        id: r.id,
        ts: r.ts,
        site: r.site,
        drawingId: r.drawing_id,
        action: r.action,
        actor: r.actor,
        detail,
        ip: r.ip,
      };
    });
    return { items, total };
  }

  // ---- 报警事件 ----

  async addAlarmEvents(drawingId, events) {
    this.readRow(drawingId);
    const norm = Array.isArray(events) ? events : [events];
    if (!norm.length) return { items: [] };
    const siteRow = this.db.prepare('SELECT site FROM drawings WHERE id = ?').get(drawingId);
    const site = siteRow?.site || DEFAULT_SITE;
    const items = [];
    return this.tx(() => {
      const cnt = this.db.prepare('SELECT COUNT(*) AS c FROM alarm_events WHERE drawing_id = ?').get(drawingId).c;
      let excess = Math.max(0, cnt + norm.length - ALARM_EVENTS_CAP);
      if (excess > 0) {
        this.db
          .prepare(
            `DELETE FROM alarm_events WHERE drawing_id = ? AND id IN (
               SELECT id FROM alarm_events WHERE drawing_id = ? ORDER BY started_at ASC LIMIT ?)`
          )
          .run(drawingId, drawingId, excess);
      }
      for (const raw of norm) {
        const ev = normalizeAlarmEvent(raw, { drawingId, site });
        ev.id = `evt_${crypto.randomBytes(6).toString('hex')}`;
        this.db
          .prepare(
            `INSERT INTO alarm_events (id, drawing_id, site, ds_id, ds_name, point_key, point_name, type, level, message, value, started_at, ended_at, ack_at, ack_by)
             VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
          )
          .run(
            ev.id, drawingId, site, ev.dsId, ev.dsName, ev.pointKey, ev.pointName, ev.type, ev.level,
            ev.message, ev.value, ev.startedAt, ev.endedAt, ev.ackAt, ev.ackBy
          );
        items.push({ ...ev, state: alarmStateOf(ev) });
      }
      return { items };
    });
  }

  async ackAlarmEvent(drawingId, eventId, by = null) {
    return this.tx(() => {
      const row = this.db.prepare('SELECT * FROM alarm_events WHERE drawing_id = ? AND id = ?').get(drawingId, eventId);
      if (!row) throw httpError(404, 'Alarm event not found');
      if (!row.ack_at) {
        const ts = Date.now();
        const ackBy = by ? String(by).slice(0, 64) : null;
        this.db
          .prepare('UPDATE alarm_events SET ack_at = ?, ack_by = ? WHERE id = ?')
          .run(ts, ackBy, eventId);
        row.ack_at = ts;
        row.ack_by = ackBy;
      }
      return this.alarmRowToEvent(row);
    });
  }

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
      startedAt: r.started_at,
      endedAt: r.ended_at ?? null,
      ackAt: r.ack_at ?? null,
      ackBy: r.ack_by ?? null,
    };
  }

  /** 恢复（关闭）报警事件：写 endedAt；幂等 */
  async closeAlarmEvent(drawingId, eventId, endedAt = null) {
    return this.tx(() => {
      this.readRow(drawingId);
      const ts = Number(endedAt) || Date.now();
      this.db
        .prepare('UPDATE alarm_events SET ended_at = ? WHERE drawing_id = ? AND id = ? AND ended_at IS NULL')
        .run(ts, drawingId, eventId);
      const row = this.db.prepare('SELECT * FROM alarm_events WHERE drawing_id = ? AND id = ?').get(drawingId, eventId);
      if (!row) throw httpError(404, 'Alarm event not found');
      return { ...this.alarmRowToEvent(row), state: alarmStateOf(this.alarmRowToEvent(row)) };
    });
  }

  async listAlarmEvents(drawingId, filter = {}) {
    this.readRow(drawingId);
    const f = normalizeAlarmFilter(filter);
    const rows = this.db
      .prepare('SELECT * FROM alarm_events WHERE drawing_id = ? ORDER BY started_at DESC LIMIT ?')
      .all(drawingId, ALARM_EVENTS_CAP);
    const all = rows.map((r) => this.alarmRowToEvent(r)).filter((ev) => matchAlarmEvent(ev, f));
    return { items: all.slice(f.offset, f.offset + f.limit), total: all.length };
  }

  // ---- 报警搁置（shelve）----

  /** 新增/刷新搁置（同 dsId+pointKey 覆盖）；返回 site 与当前全量有效搁置 */
  async setAlarmShelve(drawingId, item) {
    return this.tx(() => {
      const row = this.readRow(drawingId);
      const site = row?.site || null;
      const now = Date.now();
      const norm = normalizeAlarmShelve(item, now);
      if (!norm) {
        const e = new Error('dsId and pointKey are required');
        e.status = 400;
        throw e;
      }
      // 惰性清理过期
      this.db.prepare('DELETE FROM alarm_shelves WHERE drawing_id = ? AND until > 0 AND until <= ?').run(drawingId, now);
      this.db
        .prepare(
          `INSERT INTO alarm_shelves (drawing_id, ds_id, point_key, until, by, created_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(drawing_id, ds_id, point_key)
           DO UPDATE SET until = excluded.until, by = excluded.by, created_at = excluded.created_at`
        )
        .run(drawingId, norm.dsId, norm.pointKey, norm.until, norm.by, norm.createdAt);
      return { site, ...this.listShelvesUnlocked(drawingId, now) };
    });
  }

  /** 解除搁置；不存在时 404 */
  async removeAlarmShelve(drawingId, dsId, pointKey) {
    return this.tx(() => {
      const row = this.readRow(drawingId);
      const site = row?.site || null;
      const now = Date.now();
      const del = this.db
        .prepare('DELETE FROM alarm_shelves WHERE drawing_id = ? AND ds_id = ? AND point_key = ?')
        .run(drawingId, String(dsId), String(pointKey));
      if (!del.changes) throw httpError(404, 'Shelve not found');
      return { site, ...this.listShelvesUnlocked(drawingId, now) };
    });
  }

  /** 列出有效搁置（过期条目惰性剔除） */
  async listAlarmShelves(drawingId) {
    const row = this.readRow(drawingId);
    return { site: row?.site || null, ...this.listShelvesUnlocked(drawingId, Date.now()) };
  }

  listShelvesUnlocked(drawingId, now) {
    const before = this.db
      .prepare('SELECT COUNT(*) AS c FROM alarm_shelves WHERE drawing_id = ? AND until > 0 AND until <= ?')
      .get(drawingId, now).c;
    if (before > 0) {
      this.db.prepare('DELETE FROM alarm_shelves WHERE drawing_id = ? AND until > 0 AND until <= ?').run(drawingId, now);
    }
    const rows = this.db
      .prepare('SELECT ds_id, point_key, until, by, created_at FROM alarm_shelves WHERE drawing_id = ? ORDER BY created_at DESC')
      .all(drawingId);
    const items = rows.map((r) => ({ dsId: r.ds_id, pointKey: r.point_key, until: r.until, by: r.by, createdAt: r.created_at }));
    return { items, total: items.length };
  }

  // ---- 用户（auth，0.7.0 M1）----

  userRowToUser(r) {
    return {
      username: r.username,
      passwordHash: r.password_hash,
      role: r.role,
      createdAt: r.created_at,
      createdBy: r.created_by || 'system',
      ...(r.updated_at ? { updatedAt: r.updated_at, updatedBy: r.updated_by || undefined } : {}),
    };
  }

  async listUsers() {
    const rows = this.db.prepare('SELECT * FROM users ORDER BY created_at ASC').all();
    const items = rows.map((r) => sanitizeUser(this.userRowToUser(r)));
    return { items, total: items.length };
  }

  async getUserByUsername(username) {
    const key = normalizeUsername(username);
    if (!key) return null;
    const r = this.db.prepare('SELECT * FROM users WHERE username = ?').get(key);
    return r ? sanitizeUser(this.userRowToUser(r)) : null;
  }

  /** 登录校验用：返回含 passwordHash 的完整记录 */
  async getUserAuth(username) {
    const key = normalizeUsername(username);
    if (!key) return null;
    const r = this.db.prepare('SELECT * FROM users WHERE username = ?').get(key);
    return r ? this.userRowToUser(r) : null;
  }

  async createUser({ username, passwordHash, role, by } = {}) {
    const norm = normalizeUser({ username, passwordHash, role, createdBy: by });
    if (!norm) throw httpError(400, 'Invalid user input (username / role / passwordHash)');
    return this.tx(() => {
      const dup = this.db.prepare('SELECT 1 FROM users WHERE username = ?').get(norm.username);
      if (dup) throw httpError(409, 'User already exists');
      this.db
        .prepare('INSERT INTO users (username, password_hash, role, created_by, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(norm.username, norm.passwordHash, norm.role, norm.createdBy, norm.createdAt);
      return sanitizeUser(norm);
    });
  }

  async updateUserPassword(username, passwordHash, by) {
    const key = normalizeUsername(username);
    if (!key) throw httpError(400, 'Invalid username');
    if (typeof passwordHash !== 'string' || !passwordHash) throw httpError(400, 'passwordHash required');
    return this.tx(() => {
      const res = this.db
        .prepare('UPDATE users SET password_hash = ?, updated_by = ?, updated_at = ? WHERE username = ?')
        .run(passwordHash, String(by || 'system').slice(0, 64), Date.now(), key);
      if (!res.changes) throw httpError(404, 'User not found');
      return sanitizeUser(this.userRowToUser(this.db.prepare('SELECT * FROM users WHERE username = ?').get(key)));
    });
  }

  async updateUserRole(username, role, by) {
    const key = normalizeUsername(username);
    if (!key) throw httpError(400, 'Invalid username');
    const normRole = normalizeRole(role);
    if (!normRole) throw httpError(400, 'Invalid role');
    return this.tx(() => {
      const res = this.db
        .prepare('UPDATE users SET role = ?, updated_by = ?, updated_at = ? WHERE username = ?')
        .run(normRole, String(by || 'system').slice(0, 64), Date.now(), key);
      if (!res.changes) throw httpError(404, 'User not found');
      return sanitizeUser(this.userRowToUser(this.db.prepare('SELECT * FROM users WHERE username = ?').get(key)));
    });
  }

  async deleteUser(username) {
    const key = normalizeUsername(username);
    if (!key) throw httpError(400, 'Invalid username');
    return this.tx(() => {
      const del = this.db.prepare('DELETE FROM users WHERE username = ?').run(key);
      if (!del.changes) throw httpError(404, 'User not found');
      return { username: key, removed: true };
    });
  }

  // ---- 编辑锁（edit-lock，0.7.0 β）----

  lockRowToLock(r) {
    return { holder: r.holder, role: r.role || 'operator', acquiredAt: r.acquired_at, expiresAt: r.expires_at };
  }

  async getEditLock(drawingId) {
    const row = this.readRow(drawingId);
    const r = this.db.prepare('SELECT * FROM edit_locks WHERE drawing_id = ?').get(drawingId);
    const lock = r && lockAlive(this.lockRowToLock(r)) ? this.lockRowToLock(r) : null;
    return { site: row?.site || null, lock };
  }

  async acquireEditLock(drawingId, { holder, role, takeover = false } = {}) {
    return this.tx(() => {
      const row = this.readRow(drawingId);
      const site = row?.site || null;
      const now = Date.now();
      const norm = normalizeEditLock({ holder, role }, now, editLockTtlMs());
      if (!norm) throw httpError(400, 'Invalid lock holder');
      const current = this.db.prepare('SELECT * FROM edit_locks WHERE drawing_id = ?').get(drawingId);
      const currentLock = current && lockAlive(this.lockRowToLock(current)) ? this.lockRowToLock(current) : null;
      if (currentLock && currentLock.holder !== norm.holder) {
        if (!takeover) {
          const e = httpError(409, `Drawing is being edited by ${currentLock.holder}`);
          e.details = { holder: currentLock.holder, role: currentLock.role, acquiredAt: currentLock.acquiredAt };
          throw e;
        }
        const previous = { holder: currentLock.holder, role: currentLock.role };
        this.db
          .prepare(
            `INSERT INTO edit_locks (drawing_id, holder, role, acquired_at, expires_at)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(drawing_id) DO UPDATE SET holder = excluded.holder, role = excluded.role, acquired_at = excluded.acquired_at, expires_at = excluded.expires_at`
          )
          .run(drawingId, norm.holder, norm.role, norm.acquiredAt, norm.expiresAt);
        return { site, lock: norm, takeoverFrom: previous };
      }
      this.db
        .prepare(
          `INSERT INTO edit_locks (drawing_id, holder, role, acquired_at, expires_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(drawing_id) DO UPDATE SET holder = excluded.holder, role = excluded.role, acquired_at = excluded.acquired_at, expires_at = excluded.expires_at`
        )
        .run(drawingId, norm.holder, norm.role, norm.acquiredAt, norm.expiresAt);
      return { site, lock: norm, takeoverFrom: null };
    });
  }

  async renewEditLock(drawingId, holder) {
    return this.tx(() => {
      this.readRow(drawingId);
      const now = Date.now();
      const norm = normalizeEditLock({ holder }, now, editLockTtlMs());
      if (!norm) throw httpError(400, 'Invalid lock holder');
      const current = this.db.prepare('SELECT * FROM edit_locks WHERE drawing_id = ?').get(drawingId);
      const currentLock = current && lockAlive(this.lockRowToLock(current)) ? this.lockRowToLock(current) : null;
      if (!currentLock || currentLock.holder !== norm.holder) {
        throw httpError(404, 'Edit lock not held by you');
      }
      this.db.prepare('UPDATE edit_locks SET expires_at = ? WHERE drawing_id = ?').run(norm.expiresAt, drawingId);
      return { lock: { ...currentLock, expiresAt: norm.expiresAt } };
    });
  }

  async releaseEditLock(drawingId, holder) {
    return this.tx(() => {
      this.readRow(drawingId);
      const key = normalizeUsername(holder);
      const current = this.db.prepare('SELECT * FROM edit_locks WHERE drawing_id = ?').get(drawingId);
      const currentLock = current && lockAlive(this.lockRowToLock(current)) ? this.lockRowToLock(current) : null;
      if (!currentLock || currentLock.holder !== key) {
        throw httpError(404, 'Edit lock not held by you');
      }
      this.db.prepare('DELETE FROM edit_locks WHERE drawing_id = ?').run(drawingId);
      return { released: true };
    });
  }

  // ---- 历史点位 ----

  /** 惰性清理：保留期删除（每图纸 60s 节流）+ 容量封顶（超容量即执行） */
  purgeHistoryUnlocked(drawingId) {
    const now = Date.now();
    const cutoff = historyRetentionCutoff(now);
    const last = this.historyPurgeAt.get(drawingId) || 0;
    if (cutoff > 0 && now - last >= 60000) {
      this.historyPurgeAt.set(drawingId, now);
      this.db.prepare('DELETE FROM history_points WHERE drawing_id = ? AND t < ?').run(drawingId, cutoff);
    }
    const count = this.db.prepare('SELECT COUNT(*) AS c FROM history_points WHERE drawing_id = ?').get(drawingId).c;
    if (count > HISTORY_POINTS_CAP) {
      this.db
        .prepare(
          `DELETE FROM history_points WHERE drawing_id = ? AND rowid NOT IN (
             SELECT rowid FROM history_points WHERE drawing_id = ? ORDER BY t DESC LIMIT ?
           )`
        )
        .run(drawingId, drawingId, HISTORY_POINTS_CAP);
    }
  }

  async addHistoryPoints(drawingId, raw) {
    this.readRow(drawingId);
    const points = normalizeHistoryPoints(raw);
    if (!points.length) return { saved: 0 };
    return this.tx(() => {
      const stmt = this.db.prepare(
        `INSERT INTO history_points (drawing_id, point_key, t, v) VALUES (?,?,?,?)
         ON CONFLICT(drawing_id, point_key, t) DO UPDATE SET v = excluded.v`
      );
      for (const p of points) stmt.run(drawingId, p.key, p.t, p.v);
      this.purgeHistoryUnlocked(drawingId);
      return { saved: points.length };
    });
  }

  async listHistory(drawingId, filter = {}) {
    this.readRow(drawingId);
    const f = normalizeHistoryFilter(filter);
    const where = ['drawing_id = ?'];
    const params = [drawingId];
    if (f.key) {
      where.push('point_key = ?');
      params.push(f.key);
    }
    if (f.from !== undefined) {
      where.push('t >= ?');
      params.push(f.from);
    }
    if (f.to !== undefined) {
      where.push('t <= ?');
      params.push(f.to);
    }
    const whereSql = ` WHERE ${where.join(' AND ')}`;
    const total = this.db.prepare(`SELECT COUNT(*) AS c FROM history_points${whereSql}`).get(...params).c;
    const bounds = this.db
      .prepare(`SELECT MIN(t) AS oldest, MAX(t) AS newest FROM history_points${whereSql}`)
      .get(...params);
    const rows = this.db
      .prepare(`SELECT point_key, t, v FROM history_points${whereSql} ORDER BY t ASC LIMIT ?`)
      .all(...params, f.limit);
    return {
      items: rows.map((r) => ({ key: r.point_key, t: r.t, v: r.v })),
      total,
      oldest: total ? bounds.oldest : null,
      newest: total ? bounds.newest : null,
    };
  }
}
