import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { sanitizeDrawing } from './sanitize.mjs';
import { summarizeDrawingDiff } from './drawing-diff.mjs';
import {
  resolveCredentialCipher,
  encodeCredential,
  decodeCredential,
  isEncryptedPayload,
} from './credential-crypto.mjs';
import {
  normalizeAlarmEvent,
  normalizeAlarmFilter,
  matchAlarmEvent,
  normalizeHistoryPoints,
  normalizeHistoryFilter,
  matchHistoryPoint,
  normalizeAlarmShelve,
  shelveItemKey,
  activeShelves,
  alarmStateOf,
  historyRetentionCutoff,
  ALARM_EVENTS_CAP,
  HISTORY_POINTS_CAP,
  HISTORY_COMPACT_BYTES,
} from './alarm-history.mjs';
import { normalizeUser, normalizeRole, normalizeUsername, sanitizeUser, normalizeEditLock, lockAlive, editLockTtlMs } from './auth.mjs';

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
export const DEFAULT_SITE = 'default';
export const AUDIT_MAX_LIMIT = 500;

export function assertSafeId(id, label = 'id') {
  if (typeof id !== 'string' || !ID_RE.test(id)) {
    const err = new Error(`Invalid ${label}`);
    err.status = 400;
    throw err;
  }
  return id;
}

export function httpError(status, message, details) {
  const err = new Error(message);
  err.status = status;
  if (details !== undefined) err.details = details;
  return err;
}

async function writeJsonAtomic(filePath, obj) {
  const tmp = `${filePath}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(obj, null, 2), 'utf8');
  await fs.rename(tmp, filePath);
}

async function writeTextAtomic(filePath, text) {
  const tmp = `${filePath}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  await fs.writeFile(tmp, text, 'utf8');
  await fs.rename(tmp, filePath);
}

/** 某个版本数据里引用到的数据源 id 集合 */
export function dsIdsOfData(data) {
  const dss = Array.isArray(data?.datasources) ? data.datasources : [];
  return new Set(dss.map((d) => d?.id).filter((x) => typeof x === 'string' && x));
}

/** 需要保留凭据的数据源：当前编辑版 ∪ 当前发布版（回滚/线上运行仍可能用到） */
export function retainedDsIdsOfVersions(versionsByNumber) {
  const keep = new Set();
  for (const data of versionsByNumber) {
    for (const id of dsIdsOfData(data)) keep.add(id);
  }
  return keep;
}

export function normalizeAuditFilter(filter = {}) {
  const limit = Math.max(1, Math.min(AUDIT_MAX_LIMIT, Number(filter.limit) || 100));
  return {
    site: filter.site ? String(filter.site) : null,
    drawingId: filter.drawingId ? String(filter.drawingId) : null,
    action: filter.action ? String(filter.action) : null,
    limit,
  };
}

function matchAudit(item, f) {
  if (f.site && item.site !== f.site) return false;
  if (f.drawingId && item.drawingId !== f.drawingId) return false;
  if (f.action && item.action !== f.action) return false;
  return true;
}

/**
 * 文件存储驱动（默认，零依赖）：每张图纸一个 JSON 文件，凭据独立目录，审计追加 JSONL。
 * 多站点通过记录上的 site 字段区分；同一图纸的写操作按 id 进程内串行。
 */
export class DrawingStore {
  constructor(dataDir, options = {}) {
    this.driver = 'file';
    this.dataDir = path.resolve(dataDir);
    this.drawingsDir = path.join(this.dataDir, 'drawings');
    this.credentialsDir = path.join(this.dataDir, 'credentials');
    this.alarmsDir = path.join(this.dataDir, 'alarms');
    this.shelvesDir = path.join(this.dataDir, 'shelves');
    this.historyDir = path.join(this.dataDir, 'history');
    this.usersPath = path.join(this.dataDir, 'users.json');
    this.locksDir = path.join(this.dataDir, 'locks');
    /** 每图纸历史惰性清理节流：drawingId -> 上次保留期清理时间 */
    this.historyPurgeAt = new Map();
    /** 每图纸压实后累计追加行数（估算容量触发压实） */
    this.historyAppended = new Map();
    this.auditPath = path.join(this.dataDir, 'audit.jsonl');
    this.cipher = resolveCredentialCipher(options);
    this.credentialsEncrypted = !!this.cipher;
    this.migratedCredentials = 0;
    /** 同一图纸的写入（更新/发布/删除）按 id 串行，避免 read-modify-write 互相覆盖 */
    this.writeLocks = new Map();
  }

  /**
   * 进程内按图纸 id 的互斥队列。文件存储是「整文件读-改-写」，并发 PUT 若不在读之前排队，
   * 两个请求会各自基于同一 baseVersion 通过校验并互相覆盖，最终版本号少一次递增。
   */
  async withLock(id, fn) {
    const prev = this.writeLocks.get(id) || Promise.resolve();
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    const tail = prev.then(() => gate);
    this.writeLocks.set(id, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.writeLocks.get(id) === tail) this.writeLocks.delete(id);
    }
  }

  async init() {
    await fs.mkdir(this.drawingsDir, { recursive: true });
    await fs.mkdir(this.credentialsDir, { recursive: true });
    await fs.mkdir(this.alarmsDir, { recursive: true });
    await fs.mkdir(this.shelvesDir, { recursive: true });
    await fs.mkdir(this.historyDir, { recursive: true });
    await fs.mkdir(this.locksDir, { recursive: true });
    this.migratedCredentials = await this.migrateCredentials();
  }

  /** 已配置 CREDENTIAL_KEY 时，把目录中遗留的明文凭据文件原地加密；返回迁移数量（幂等） */
  async migrateCredentials() {
    if (!this.cipher) return 0;
    let migrated = 0;
    const files = await fs.readdir(this.credentialsDir);
    for (const f of files) {
      if (!f.endsWith('.json')) continue;
      const file = path.join(this.credentialsDir, f);
      const text = (await fs.readFile(file, 'utf8')).trim();
      if (isEncryptedPayload(text)) continue;
      let obj;
      try {
        obj = JSON.parse(text);
      } catch {
        continue; // 损坏文件不阻断启动
      }
      await writeTextAtomic(file, this.cipher.encrypt(obj));
      try {
        await fs.chmod(file, 0o600);
      } catch {
        // Windows 下 chmod 可能无效，忽略
      }
      migrated += 1;
    }
    return migrated;
  }

  drawingPath(id) {
    return path.join(this.drawingsDir, `${assertSafeId(id, 'drawingId')}.json`);
  }

  credentialPath(drawingId, dsId) {
    assertSafeId(drawingId, 'drawingId');
    assertSafeId(dsId, 'dsId');
    return path.join(this.credentialsDir, `${drawingId}__${dsId}.json`);
  }

  alarmPath(drawingId) {
    return path.join(this.alarmsDir, `${assertSafeId(drawingId, 'drawingId')}.json`);
  }

  shelfPath(drawingId) {
    return path.join(this.shelvesDir, `${assertSafeId(drawingId, 'drawingId')}.json`);
  }

  historyPath(drawingId) {
    return path.join(this.historyDir, `${assertSafeId(drawingId, 'drawingId')}.json`);
  }

  async readRecord(id) {
    try {
      const rec = JSON.parse(await fs.readFile(this.drawingPath(id), 'utf8'));
      if (!rec.site) rec.site = DEFAULT_SITE;
      return rec;
    } catch (err) {
      if (err.code === 'ENOENT') {
        throw httpError(404, 'Drawing not found');
      }
      throw err;
    }
  }

  async list(filter = {}) {
    const files = (await fs.readdir(this.drawingsDir)).filter((f) => f.endsWith('.json'));
    const items = await Promise.all(
      files.map(async (f) => {
        try {
          const rec = JSON.parse(await fs.readFile(path.join(this.drawingsDir, f), 'utf8'));
          return {
            id: rec.id,
            name: rec.name,
            site: rec.site || DEFAULT_SITE,
            currentVersion: rec.currentVersion,
            releaseVersion: rec.releaseVersion ?? null,
            createdAt: rec.createdAt,
            updatedAt: rec.updatedAt,
          };
        } catch {
          return null;
        }
      })
    );
    const site = filter.site;
    return items
      .filter(Boolean)
      .filter((it) => !site || it.site === site)
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  }

  /** 站点汇总（由图纸记录推导，站点 ID 即 site 字段） */
  async sites() {
    const items = await this.list();
    const map = new Map();
    for (const it of items) {
      const s = map.get(it.site) || { id: it.site, name: it.site, drawings: 0, updatedAt: 0 };
      s.drawings += 1;
      s.updatedAt = Math.max(s.updatedAt, it.updatedAt || 0);
      map.set(it.site, s);
    }
    return Array.from(map.values()).sort((a, b) => a.id.localeCompare(b.id));
  }

  async create(name, rawData, note = '', site = DEFAULT_SITE) {
    assertSafeId(site, 'site');
    const id = crypto.randomBytes(6).toString('hex');
    const { data, removed } = sanitizeDrawing(rawData);
    const now = Date.now();
    const rec = {
      id,
      name: String(name || data?.name || '未命名图纸'),
      site,
      createdAt: now,
      updatedAt: now,
      currentVersion: 1,
      releaseVersion: null,
      releasedAt: null,
      versions: [{ version: 1, createdAt: now, note: String(note || ''), data }],
    };
    await writeJsonAtomic(this.drawingPath(id), rec);
    return { id, name: rec.name, site, version: 1, updatedAt: now, strippedFields: removed.length };
  }

  assertSite(rec, site) {
    if (site && rec.site !== site) throw httpError(404, 'Drawing not found');
  }

  async get(id, selector = {}) {
    const rec = await this.readRecord(id);
    this.assertSite(rec, selector.site);
    let version = rec.currentVersion;
    if (selector.release) {
      if (!rec.releaseVersion) throw httpError(404, 'No released version');
      version = rec.releaseVersion;
    } else if (selector.version !== null && selector.version !== undefined && selector.version !== '') {
      version = Number(selector.version);
    }
    const entry = rec.versions.find((v) => v.version === version);
    if (!entry) throw httpError(404, `Version ${version} not found`);
    const { data, removed } = sanitizeDrawing(entry.data);
    return {
      id: rec.id,
      name: rec.name,
      site: rec.site,
      version: entry.version,
      currentVersion: rec.currentVersion,
      releaseVersion: rec.releaseVersion ?? null,
      releasedAt: rec.releasedAt ?? null,
      createdAt: entry.createdAt,
      updatedAt: rec.updatedAt,
      note: entry.note,
      strippedFields: removed.length,
      data,
    };
  }

  /** 发布元数据（轻量，不含图元数据）：供运行页轮询判断是否需要热更新 */
  async releaseMeta(id, opts = {}) {
    const rec = await this.readRecord(id);
    this.assertSite(rec, opts.site);
    return {
      id: rec.id,
      name: rec.name,
      site: rec.site,
      currentVersion: rec.currentVersion,
      releaseVersion: rec.releaseVersion ?? null,
      releasedAt: rec.releasedAt ?? null,
      updatedAt: rec.updatedAt,
    };
  }

  retainedDsIds(rec) {
    const versions = [rec.currentVersion];
    if (rec.releaseVersion) versions.push(rec.releaseVersion);
    const datas = versions
      .map((v) => rec.versions.find((x) => x.version === v)?.data)
      .filter(Boolean);
    return retainedDsIdsOfVersions(datas);
  }

  /** 删除不再被当前/发布版本引用的数据源凭据，返回被清理的 dsId 列表 */
  async pruneCredentialsUnlocked(id, keepIds) {
    const prefix = `${id}__`;
    const files = await fs.readdir(this.credentialsDir);
    const removed = [];
    for (const f of files) {
      if (!f.startsWith(prefix) || !f.endsWith('.json')) continue;
      const dsId = f.slice(prefix.length, -'.json'.length);
      if (!keepIds.has(dsId)) {
        await fs.unlink(path.join(this.credentialsDir, f));
        removed.push(dsId);
      }
    }
    return removed.sort();
  }

  async update(id, rawData, baseVersion = null, note = '', opts = {}) {
    return this.withLock(id, async () => {
      const rec = await this.readRecord(id);
      this.assertSite(rec, opts.site);
      const baseVer = baseVersion !== null && baseVersion !== undefined ? Number(baseVersion) : null;
      const mismatch = baseVer !== null && baseVer !== rec.currentVersion;
      if (mismatch && !opts.force) {
        const current = rec.versions.find((v) => v.version === rec.currentVersion) || rec.versions[rec.versions.length - 1];
        const baseEntry = rec.versions.find((v) => v.version === baseVer);
        throw httpError(409, `Version conflict: current=${rec.currentVersion}, base=${baseVersion}`, {
          serverVersion: rec.currentVersion,
          baseVersion: baseVer,
          diff: baseEntry ? summarizeDrawingDiff(current?.data ?? {}, baseEntry.data) : null,
        });
      }
      const overwrittenVersion = mismatch && opts.force ? rec.currentVersion : undefined;
      const { data, removed } = sanitizeDrawing(rawData);
      const now = Date.now();
      const version = rec.currentVersion + 1;
      rec.currentVersion = version;
      rec.updatedAt = now;
      if (data?.name) rec.name = String(data.name);
      rec.versions.push({ version, createdAt: now, note: String(note || ''), data });
      const prunedCredentials = await this.pruneCredentialsUnlocked(id, this.retainedDsIds(rec));
      await writeJsonAtomic(this.drawingPath(id), rec);
      return {
        id,
        name: rec.name,
        site: rec.site,
        version,
        updatedAt: now,
        strippedFields: removed.length,
        prunedCredentials,
        ...(overwrittenVersion !== undefined ? { overwrittenVersion } : {}),
      };
    });
  }

  async versions(id, opts = {}) {
    const rec = await this.readRecord(id);
    this.assertSite(rec, opts.site);
    return {
      id: rec.id,
      site: rec.site,
      currentVersion: rec.currentVersion,
      releaseVersion: rec.releaseVersion ?? null,
      versions: rec.versions.map((v) => ({ version: v.version, createdAt: v.createdAt, note: v.note })),
    };
  }

  async release(id, version = null, opts = {}) {
    return this.withLock(id, async () => {
      const rec = await this.readRecord(id);
      this.assertSite(rec, opts.site);
      const target = version === null || version === undefined || version === '' ? rec.currentVersion : Number(version);
      if (!rec.versions.some((v) => v.version === target)) {
        throw httpError(404, `Version ${target} not found`);
      }
      const now = Date.now();
      rec.releaseVersion = target;
      rec.releasedAt = now;
      rec.updatedAt = now;
      const prunedCredentials = await this.pruneCredentialsUnlocked(id, this.retainedDsIds(rec));
      await writeJsonAtomic(this.drawingPath(id), rec);
      return {
        id,
        site: rec.site,
        releaseVersion: target,
        releasedAt: now,
        updatedAt: now,
        prunedCredentials,
      };
    });
  }

  async remove(id, opts = {}) {
    return this.withLock(id, async () => {
      const rec = await this.readRecord(id);
      this.assertSite(rec, opts.site);
      await fs.unlink(this.drawingPath(id));
      // 清理该图纸的全部凭据与报警/历史数据
      const removed = await this.pruneCredentialsUnlocked(id, new Set());
      for (const file of [this.alarmPath(id), this.historyPath(id), this.shelfPath(id)]) {
        await fs.unlink(file).catch((err) => {
          if (err.code !== 'ENOENT') throw err;
        });
      }
      return { id, site: rec.site, deleted: true, removedCredentials: removed.length };
    });
  }

  async getCredentials(drawingId, dsId) {
    let text;
    try {
      text = (await fs.readFile(this.credentialPath(drawingId, dsId), 'utf8')).trim();
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw err;
    }
    if (isEncryptedPayload(text)) return decodeCredential(this.cipher, text);
    let obj;
    try {
      obj = JSON.parse(text);
    } catch {
      return null;
    }
    return decodeCredential(this.cipher, obj);
  }

  async saveCredentials(drawingId, dsId, creds) {
    const rec = await this.readRecord(drawingId);
    const out = {};
    for (const [k, v] of Object.entries(creds || {})) {
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') out[k] = v;
    }
    const file = this.credentialPath(drawingId, dsId);
    if (this.cipher) {
      await writeTextAtomic(file, encodeCredential(this.cipher, out));
    } else {
      await writeJsonAtomic(file, out);
    }
    try {
      await fs.chmod(file, 0o600);
    } catch {
      // Windows 下 chmod 可能无效，忽略
    }
    return { drawingId, dsId, site: rec.site, keys: Object.keys(out) };
  }

  async deleteCredentials(drawingId, dsId) {
    let site = DEFAULT_SITE;
    try {
      site = (await this.readRecord(drawingId)).site;
    } catch {
      // 图纸已不存在时仍允许清理残留凭据
    }
    try {
      await fs.unlink(this.credentialPath(drawingId, dsId));
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    return { drawingId, dsId, site, deleted: true };
  }

  /** 该图纸当前存有凭据的数据源 id 列表（不返回值） */
  async listCredentialIds(drawingId) {
    await this.readRecord(drawingId);
    const prefix = `${drawingId}__`;
    const files = await fs.readdir(this.credentialsDir);
    return files
      .filter((f) => f.startsWith(prefix) && f.endsWith('.json'))
      .map((f) => f.slice(prefix.length, -'.json'.length))
      .sort();
  }

  async addAudit(entry = {}) {
    const record = {
      ts: entry.ts ?? Date.now(),
      site: entry.site || DEFAULT_SITE,
      drawingId: entry.drawingId || null,
      action: String(entry.action || ''),
      actor: entry.actor || 'anonymous',
      detail: entry.detail ?? null,
      ip: entry.ip || null,
    };
    await fs.appendFile(this.auditPath, `${JSON.stringify(record)}\n`, 'utf8');
    return record;
  }

  async listAudit(filter = {}) {
    const f = normalizeAuditFilter(filter);
    let text = '';
    try {
      text = await fs.readFile(this.auditPath, 'utf8');
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    const all = text
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .filter(Boolean)
      .filter((it) => matchAudit(it, f));
    return { items: all.slice(-f.limit).reverse(), total: all.length };
  }

  // ---- 报警事件（文件驱动：每图纸一个 JSON 数组，容量封顶） ----

  async addAlarmEvents(drawingId, events) {
    return this.withLock(`alarms:${drawingId}`, async () => {
      const rec = await this.readRecord(drawingId);
      this.assertSite(rec, undefined);
      const norm = Array.isArray(events) ? events : [events];
      if (!norm.length) return { items: [] };
      let list = [];
      try {
        const parsed = JSON.parse(await fs.readFile(this.alarmPath(drawingId), 'utf8'));
        if (Array.isArray(parsed)) list = parsed;
      } catch (err) {
        if (err.code !== 'ENOENT') throw err;
      }
      const items = norm.map((raw) => {
        const ev = normalizeAlarmEvent(raw, { drawingId, site: rec.site });
        ev.id = `evt_${crypto.randomBytes(6).toString('hex')}`;
        return { ...ev, state: alarmStateOf(ev) };
      });
      list.push(...items);
      if (list.length > ALARM_EVENTS_CAP) list = list.slice(-ALARM_EVENTS_CAP);
      await writeJsonAtomic(this.alarmPath(drawingId), list);
      return { items };
    });
  }

  async ackAlarmEvent(drawingId, eventId, by = null) {
    return this.withLock(`alarms:${drawingId}`, async () => {
      const rec = await this.readRecord(drawingId);
      const list = JSON.parse(await fs.readFile(this.alarmPath(drawingId), 'utf8'));
      const ev = list.find((x) => x?.id === eventId);
      if (!ev) throw httpError(404, 'Alarm event not found');
      if (!ev.ackAt) {
        ev.ackAt = Date.now();
        ev.ackBy = by ? String(by).slice(0, 64) : null;
        await writeJsonAtomic(this.alarmPath(drawingId), list);
      }
      return ev;
    });
  }

  /** 恢复（关闭）报警事件：写 endedAt；幂等 */
  async closeAlarmEvent(drawingId, eventId, endedAt = null) {
    return this.withLock(`alarms:${drawingId}`, async () => {
      await this.readRecord(drawingId);
      const list = JSON.parse(await fs.readFile(this.alarmPath(drawingId), 'utf8'));
      const ev = list.find((x) => x?.id === eventId);
      if (!ev) throw httpError(404, 'Alarm event not found');
      if (ev.endedAt === null || ev.endedAt === undefined) {
        ev.endedAt = Number(endedAt) || Date.now();
        await writeJsonAtomic(this.alarmPath(drawingId), list);
      }
      return { ...ev, state: alarmStateOf(ev) };
    });
  }

  async listAlarmEvents(drawingId, filter = {}) {
    await this.readRecord(drawingId);
    const f = normalizeAlarmFilter(filter);
    let list = [];
    try {
      const parsed = JSON.parse(await fs.readFile(this.alarmPath(drawingId), 'utf8'));
      if (Array.isArray(parsed)) list = parsed;
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    // 与 sqlite/pg 口径一致：startedAt DESC + offset 切片（SQL ORDER BY 同款）
    const all = list
      .filter((it) => it && matchAlarmEvent(it, f))
      .sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
    return { items: all.slice(f.offset, f.offset + f.limit), total: all.length };
  }

  // ---- 报警搁置（shelve）----

  /** 新增/刷新搁置（同 dsId+pointKey 覆盖）；返回 site 与当前全量有效搁置 */
  async setAlarmShelve(drawingId, item) {
    return this.withLock(`shelves:${drawingId}`, async () => {
      const rec = await this.readRecord(drawingId);
      const now = Date.now();
      const norm = normalizeAlarmShelve(item, now);
      if (!norm) {
        const e = new Error('dsId and pointKey are required');
        e.status = 400;
        throw e;
      }
      let list = [];
      try {
        const parsed = JSON.parse(await fs.readFile(this.shelfPath(drawingId), 'utf8'));
        if (Array.isArray(parsed)) list = parsed;
      } catch (err) {
        if (err.code !== 'ENOENT') throw err;
      }
      const k = shelveItemKey(norm);
      list = activeShelves(list, now).filter((s) => shelveItemKey(s) !== k);
      list.push(norm);
      await writeJsonAtomic(this.shelfPath(drawingId), list);
      return { site: rec.site, items: list, total: list.length };
    });
  }

  /** 解除搁置；不存在时 404 */
  async removeAlarmShelve(drawingId, dsId, pointKey) {
    return this.withLock(`shelves:${drawingId}`, async () => {
      const rec = await this.readRecord(drawingId);
      const now = Date.now();
      let list = [];
      try {
        const parsed = JSON.parse(await fs.readFile(this.shelfPath(drawingId), 'utf8'));
        if (Array.isArray(parsed)) list = parsed;
      } catch (err) {
        if (err.code !== 'ENOENT') throw err;
      }
      const k = shelveItemKey({ dsId, pointKey });
      const next = activeShelves(list, now).filter((s) => shelveItemKey(s) !== k);
      if (next.length === activeShelves(list, now).length) throw httpError(404, 'Shelve not found');
      await writeJsonAtomic(this.shelfPath(drawingId), next);
      return { site: rec.site, items: next, total: next.length };
    });
  }

  /** 列出有效搁置（过期条目惰性剔除） */
  async listAlarmShelves(drawingId) {
    const rec = await this.readRecord(drawingId);
    const now = Date.now();
    let list = [];
    try {
      const parsed = JSON.parse(await fs.readFile(this.shelfPath(drawingId), 'utf8'));
      if (Array.isArray(parsed)) list = parsed;
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    const active = activeShelves(list, now);
    if (active.length !== list.length) {
      await writeJsonAtomic(this.shelfPath(drawingId), active).catch(() => {});
    }
    return { site: rec.site, items: active, total: active.length };
  }

  // ---- 用户（auth，0.7.0 M1）：data/users.json，withLock 串行 ----

  async readUsersUnlocked() {
    try {
      const parsed = JSON.parse(await fs.readFile(this.usersPath, 'utf8'));
      return Array.isArray(parsed) ? parsed : [];
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      return [];
    }
  }

  async listUsers() {
    const items = (await this.readUsersUnlocked()).map(sanitizeUser);
    return { items, total: items.length };
  }

  /** 对外查询（脱敏）；不存在返回 null */
  async getUserByUsername(username) {
    const key = normalizeUsername(username);
    if (!key) return null;
    const u = (await this.readUsersUnlocked()).find((x) => x?.username === key);
    return u ? sanitizeUser(u) : null;
  }

  /** 登录校验用：返回含 passwordHash 的完整记录（不越出存储层对外输出） */
  async getUserAuth(username) {
    const key = normalizeUsername(username);
    if (!key) return null;
    return (await this.readUsersUnlocked()).find((x) => x?.username === key) || null;
  }

  async createUser({ username, passwordHash, role, by } = {}) {
    return this.withLock('users', async () => {
      const norm = normalizeUser({ username, passwordHash, role, createdBy: by });
      if (!norm) throw httpError(400, 'Invalid user input (username / role / passwordHash)');
      const list = await this.readUsersUnlocked();
      if (list.some((x) => x?.username === norm.username)) throw httpError(409, 'User already exists');
      list.push(norm);
      await writeJsonAtomic(this.usersPath, list);
      return sanitizeUser(norm);
    });
  }

  async updateUserPassword(username, passwordHash, by) {
    return this.withLock('users', async () => {
      const key = normalizeUsername(username);
      if (!key) throw httpError(400, 'Invalid username');
      if (typeof passwordHash !== 'string' || !passwordHash) throw httpError(400, 'passwordHash required');
      const list = await this.readUsersUnlocked();
      const u = list.find((x) => x?.username === key);
      if (!u) throw httpError(404, 'User not found');
      u.passwordHash = passwordHash;
      u.updatedBy = String(by || 'system').slice(0, 64);
      u.updatedAt = Date.now();
      await writeJsonAtomic(this.usersPath, list);
      return sanitizeUser(u);
    });
  }

  async updateUserRole(username, role, by) {
    return this.withLock('users', async () => {
      const key = normalizeUsername(username);
      if (!key) throw httpError(400, 'Invalid username');
      const norm = normalizeRole(role);
      if (!norm) throw httpError(400, 'Invalid role');
      const list = await this.readUsersUnlocked();
      const u = list.find((x) => x?.username === key);
      if (!u) throw httpError(404, 'User not found');
      u.role = norm;
      u.updatedBy = String(by || 'system').slice(0, 64);
      u.updatedAt = Date.now();
      await writeJsonAtomic(this.usersPath, list);
      return sanitizeUser(u);
    });
  }

  async deleteUser(username) {
    return this.withLock('users', async () => {
      const key = normalizeUsername(username);
      if (!key) throw httpError(400, 'Invalid username');
      const list = await this.readUsersUnlocked();
      const next = list.filter((x) => x?.username !== key);
      if (next.length === list.length) throw httpError(404, 'User not found');
      await writeJsonAtomic(this.usersPath, next);
      return { username: key, removed: true };
    });
  }

  // ---- 编辑锁（edit-lock，0.7.0 β）：data/locks/{drawingId}.json，心跳续期、超时自动失效 ----

  lockPath(drawingId) {
    return path.join(this.locksDir, `${drawingId}.json`);
  }

  async readLockUnlocked(drawingId) {
    try {
      const parsed = JSON.parse(await fs.readFile(this.lockPath(drawingId), 'utf8'));
      return lockAlive(parsed) ? parsed : null;
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      return null;
    }
  }

  async getEditLock(drawingId) {
    const rec = await this.readRecord(drawingId);
    const lock = await this.readLockUnlocked(drawingId);
    return { site: rec.site, lock };
  }

  /** 获取/续期锁；他人持有且未 takeover 时 409（error 携带 holder 信息） */
  async acquireEditLock(drawingId, { holder, role, takeover = false } = {}) {
    return this.withLock(`lock:${drawingId}`, async () => {
      const rec = await this.readRecord(drawingId);
      const now = Date.now();
      const norm = normalizeEditLock({ holder, role }, now, editLockTtlMs());
      if (!norm) throw httpError(400, 'Invalid lock holder');
      const current = await this.readLockUnlocked(drawingId);
      if (current && current.holder !== norm.holder) {
        if (!takeover) {
          const e = httpError(409, `Drawing is being edited by ${current.holder}`);
          e.details = { holder: current.holder, role: current.role, acquiredAt: current.acquiredAt };
          throw e;
        }
        const previous = { holder: current.holder, role: current.role };
        await writeJsonAtomic(this.lockPath(drawingId), norm);
        return { site: rec.site, lock: norm, takeoverFrom: previous };
      }
      await writeJsonAtomic(this.lockPath(drawingId), norm);
      return { site: rec.site, lock: norm, takeoverFrom: null };
    });
  }

  /** 心跳续期；非本人持锁（被接管/过期重取）时 404 */
  async renewEditLock(drawingId, holder) {
    return this.withLock(`lock:${drawingId}`, async () => {
      await this.readRecord(drawingId);
      const now = Date.now();
      const norm = normalizeEditLock({ holder }, now, editLockTtlMs());
      if (!norm) throw httpError(400, 'Invalid lock holder');
      const current = await this.readLockUnlocked(drawingId);
      if (!current || current.holder !== norm.holder) {
        throw httpError(404, 'Edit lock not held by you');
      }
      current.expiresAt = norm.expiresAt;
      await writeJsonAtomic(this.lockPath(drawingId), current);
      return { lock: current };
    });
  }

  /** 释放锁；非本人持锁时 404（admin 接管走 acquire takeover，不在此处） */
  async releaseEditLock(drawingId, holder) {
    return this.withLock(`lock:${drawingId}`, async () => {
      await this.readRecord(drawingId);
      const current = await this.readLockUnlocked(drawingId);
      if (!current || current.holder !== normalizeUsername(holder)) {
        throw httpError(404, 'Edit lock not held by you');
      }
      await fs.rm(this.lockPath(drawingId), { force: true });
      return { released: true };
    });
  }

  // ---- 历史点位（文件驱动：JSONL 追加写 + 惰性压实；同 (key,t) 后写胜出；容量/保留统一口径） ----

  /** 压实：去重（同 key+t 保留最后一条）、按保留期过滤、按容量封顶 */
  compactHistoryLines(lines) {
    const map = new Map();
    for (const p of lines) {
      if (p && p.key !== undefined && Number.isFinite(p.t)) map.set(`${p.key}\u0000${p.t}`, p);
    }
    let list = Array.from(map.values()).sort((a, b) => a.t - b.t);
    const cutoff = historyRetentionCutoff();
    if (cutoff > 0) list = list.filter((p) => p.t >= cutoff);
    if (list.length > HISTORY_POINTS_CAP) list = list.slice(-HISTORY_POINTS_CAP);
    return list;
  }

  async addHistoryPoints(drawingId, raw) {
    return this.withLock(`history:${drawingId}`, async () => {
      await this.readRecord(drawingId);
      const points = normalizeHistoryPoints(raw);
      if (!points.length) return { saved: 0 };
      const file = this.historyPath(drawingId);
      const text = points.map((p) => JSON.stringify(p)).join('\n') + '\n';
      await fs.appendFile(file, text, 'utf8');
      // 惰性压实：文件超阈值 / 到达保留清理周期 / 累计追加超过容量估算
      const appended = (this.historyAppended.get(drawingId) || 0) + points.length;
      this.historyAppended.set(drawingId, appended);
      const cutoff = historyRetentionCutoff();
      const stat = await fs.stat(file).catch(() => null);
      const size = stat?.size ?? 0;
      const lastPurge = this.historyPurgeAt.get(drawingId) || 0;
      const purgeDue = cutoff > 0 && Date.now() - lastPurge > 60000;
      if (size > HISTORY_COMPACT_BYTES || purgeDue || appended > HISTORY_POINTS_CAP) {
        this.historyPurgeAt.set(drawingId, Date.now());
        this.historyAppended.set(drawingId, 0);
        const lines = [];
        try {
          const raw = await fs.readFile(file, 'utf8');
          for (const line of raw.split('\n')) {
            if (!line) continue;
            try {
              lines.push(JSON.parse(line));
            } catch {
              // 跳过损坏行
            }
          }
        } catch (err) {
          if (err.code !== 'ENOENT') throw err;
        }
        const compacted = this.compactHistoryLines(lines);
        if (compacted.length) {
          const text = compacted.map((p) => JSON.stringify(p)).join('\n') + '\n';
          await writeTextAtomic(file, text);
        } else {
          await fs.rm(file, { force: true });
        }
      }
      return { saved: points.length };
    });
  }

  async listHistory(drawingId, filter = {}) {
    await this.readRecord(drawingId);
    const f = normalizeHistoryFilter(filter);
    let lines = [];
    try {
      const raw = await fs.readFile(this.historyPath(drawingId), 'utf8');
      // JSON 数组（历史格式或压实产物临时形态）与 JSONL 兼容读取
      if (raw.trimStart().startsWith('[')) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) lines = parsed;
      } else {
        for (const line of raw.split('\n')) {
          if (!line) continue;
          try {
            lines.push(JSON.parse(line));
          } catch {
            // 跳过损坏行
          }
        }
      }
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    const map = new Map();
    for (const p of lines) {
      if (p && p.key !== undefined && Number.isFinite(p.t)) map.set(`${p.key}\u0000${p.t}`, p);
    }
    const all = Array.from(map.values()).sort((a, b) => a.t - b.t).filter((p) => matchHistoryPoint(p, f));
    const items = all.slice(-f.limit);
    return {
      items,
      total: all.length,
      oldest: all.length ? all[0].t : null,
      newest: all.length ? all[all.length - 1].t : null,
    };
  }
}
