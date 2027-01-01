import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { sanitizeDrawing } from './sanitize.mjs';
import {
  resolveCredentialCipher,
  encodeCredential,
  decodeCredential,
  isEncryptedPayload,
} from './credential-crypto.mjs';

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

export function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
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
      if (baseVersion !== null && baseVersion !== undefined && Number(baseVersion) !== rec.currentVersion) {
        throw httpError(409, `Version conflict: current=${rec.currentVersion}, base=${baseVersion}`);
      }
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
      // 清理该图纸的全部凭据
      const removed = await this.pruneCredentialsUnlocked(id, new Set());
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
}
