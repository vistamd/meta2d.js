import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { sanitizeDrawing } from './sanitize.mjs';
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
      if (baseVersion !== null && baseVersion !== undefined && Number(baseVersion) !== row.current_version) {
        throw httpError(409, `Version conflict: current=${row.current_version}, base=${baseVersion}`);
      }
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
}
