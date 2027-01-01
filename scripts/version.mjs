#!/usr/bin/env node
/**
 * YWCS 版本号管理（单一版本源：df-src/VERSION）
 *
 * 用法：
 *   node scripts/version.mjs show                       查看版本与一致性状态
 *   node scripts/version.mjs check                      校验 VERSION/三包/CHANGELOG 一致（CI 用）
 *   node scripts/version.mjs set <semver> [--note "..."] [--dry-run] [--force]
 *   node scripts/version.mjs bump <major|minor|patch|prerelease> [--note "..."] [--dry-run]
 *   node scripts/version.mjs tag                        创建 annotated tag ywcs-v<version>（不 push）
 *
 * 同步范围：VERSION → diagram-flow / diagram-flow-server / e2e 的 package.json + CHANGELOG.md。
 * 不触碰根 package.json（上游 meta2d.js 版本）与 pnpm-lock.yaml。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VERSION_FILE = path.join(ROOT, 'VERSION');
const CHANGELOG_FILE = path.join(ROOT, 'CHANGELOG.md');
const PACKAGES = [
  'diagram-flow/package.json',
  'diagram-flow-server/package.json',
  'e2e/package.json',
];
const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;
const TAG_PREFIX = 'ywcs-v';

function readVersion() {
  const v = fs.readFileSync(VERSION_FILE, 'utf8').trim();
  if (!SEMVER.test(v)) throw new Error(`VERSION 非法（需 SemVer）：${v}`);
  return v;
}

function pkgPath(rel) {
  return path.join(ROOT, rel);
}

function pkgVersion(rel) {
  return JSON.parse(fs.readFileSync(pkgPath(rel), 'utf8')).version;
}

function git(args) {
  const r = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' });
  return r.status === 0 ? String(r.stdout || '').trim() : '';
}

function cmpSemver(a, b) {
  const pa = SEMVER.exec(a);
  const pb = SEMVER.exec(b);
  if (!pa || !pb) throw new Error(`SemVer 比较失败: ${a} / ${b}`);
  for (let i = 1; i <= 3; i++) {
    const d = Number(pa[i]) - Number(pb[i]);
    if (d !== 0) return d;
  }
  const ra = pa[4] || '';
  const rb = pb[4] || '';
  if (!ra && !rb) return 0;
  if (!ra) return 1;
  if (!rb) return -1;
  return ra.localeCompare(rb);
}

function bumpVersion(cur, kind) {
  const m = SEMVER.exec(cur);
  if (!m) throw new Error(`当前版本非法：${cur}`);
  const major = Number(m[1]);
  const minor = Number(m[2]);
  const patch = Number(m[3]);
  const pre = m[4];
  if (kind === 'major') return `${major + 1}.0.0`;
  if (kind === 'minor') return `${major}.${minor + 1}.0`;
  if (kind === 'patch') return `${major}.${minor}.${patch + 1}`;
  if (kind === 'prerelease') {
    const num = /^rc\.(\d+)$/.exec(pre || '');
    return num ? `${major}.${minor}.${patch}-rc.${Number(num[1]) + 1}` : `${major}.${minor}.${patch + 1}-rc.1`;
  }
  throw new Error(`未知 bump 类型：${kind}（支持 major / minor / patch / prerelease）`);
}

function writePkgVersion(rel, version) {
  const file = pkgPath(rel);
  const text = fs.readFileSync(file, 'utf8');
  const next = text.replace(/^(\s*"version"\s*:\s*)"[^"]*"/m, `$1"${version}"`);
  if (next === text) throw new Error(`未找到 version 字段：${rel}`);
  fs.writeFileSync(file, next);
}

function changelogHas(version) {
  if (!fs.existsSync(CHANGELOG_FILE)) return false;
  return fs.readFileSync(CHANGELOG_FILE, 'utf8').includes(`## [${version}]`);
}

function insertChangelog(version, note) {
  if (!fs.existsSync(CHANGELOG_FILE)) {
    fs.writeFileSync(CHANGELOG_FILE, `# Changelog\n\n所有重要变更记录在此，格式遵循 Keep a Changelog，版本号遵循 SemVer。\n\n## [${version}] - ${new Date().toISOString().slice(0, 10)}\n\n${note || '- 版本发布。'}\n\n`);
    return;
  }
  if (changelogHas(version)) return;
  const text = fs.readFileSync(CHANGELOG_FILE, 'utf8');
  const entry = `## [${version}] - ${new Date().toISOString().slice(0, 10)}\n\n${note || '- 版本发布。'}\n\n`;
  const marker = '## [Unreleased]\n\n';
  const idx = text.indexOf(marker);
  if (idx >= 0) {
    const pos = idx + marker.length;
    fs.writeFileSync(CHANGELOG_FILE, text.slice(0, pos) + entry + text.slice(pos));
    return;
  }
  const lines = text.split('\n');
  const headEnd = lines.findIndex((l) => l.startsWith('# '));
  if (headEnd < 0) throw new Error('CHANGELOG.md 缺少一级标题');
  lines.splice(headEnd + 1, 0, '', entry.trimEnd());
  fs.writeFileSync(CHANGELOG_FILE, lines.join('\n') + '\n');
}

function status() {
  const version = readVersion();
  const pkgs = PACKAGES.map((rel) => ({ rel, version: pkgVersion(rel) }));
  return {
    version,
    pkgs,
    consistent: pkgs.every((p) => p.version === version),
    changelog: changelogHas(version),
    tag: `${TAG_PREFIX}${version}`,
    tagExists: !!git(['tag', '-l', `${TAG_PREFIX}${version}`]),
    gitSha: git(['rev-parse', '--short', 'HEAD']) || 'unknown',
  };
}

function show() {
  const s = status();
  console.log(`VERSION: ${s.version}`);
  for (const p of s.pkgs) console.log(`  ${p.rel}: ${p.version}${p.version === s.version ? ' OK' : ' MISMATCH'}`);
  console.log(`CHANGELOG [${s.version}]: ${s.changelog ? 'OK' : 'MISSING'}`);
  console.log(`Git tag ${s.tag}: ${s.tagExists ? 'EXISTS' : 'NOT FOUND'}`);
  console.log(`Git HEAD: ${s.gitSha}`);
  return s;
}

function check() {
  const s = status();
  const problems = [];
  for (const p of s.pkgs) {
    if (p.version !== s.version) problems.push(`${p.rel} version=${p.version} != VERSION=${s.version}`);
  }
  if (!s.changelog) problems.push(`CHANGELOG.md 缺少 ## [${s.version}] 条目`);
  if (problems.length) {
    console.error('[VERSION] CHECK FAILED:');
    for (const p of problems) console.error('  - ' + p);
    process.exitCode = 1;
    return false;
  }
  console.log(`[VERSION] CHECK PASS ${s.version}（三包一致，CHANGELOG 已记录）`);
  return true;
}

function applyVersion(next, note, { dryRun = false, force = false } = {}) {
  if (!SEMVER.test(next)) throw new Error(`目标版本非法（需 SemVer）：${next}`);
  const cur = readVersion();
  if (!force && cmpSemver(next, cur) < 0) {
    throw new Error(`目标版本 ${next} 低于当前版本 ${cur}；如确需回退请追加 --force`);
  }
  console.log(`[VERSION] ${cur} -> ${next}${dryRun ? ' (dry-run)' : ''}`);
  for (const rel of PACKAGES) {
    console.log(`  ${rel}: ${pkgVersion(rel)} -> ${next}`);
    if (!dryRun) writePkgVersion(rel, next);
  }
  if (!dryRun) {
    fs.writeFileSync(VERSION_FILE, next + '\n');
    insertChangelog(next, note);
  }
  console.log(`  CHANGELOG.md: ${!dryRun && changelogHas(next) ? '已写入' : '将写入'} ## [${next}]`);
  console.log('  提示：执行 pnpm --filter diagram-flow build 与重启后端后，运行时版本同步生效。');
}

function createTag() {
  if (!check()) throw new Error('版本一致性校验失败，未创建 tag');
  const tag = `${TAG_PREFIX}${readVersion()}`;
  if (git(['tag', '-l', tag])) {
    console.log(`[VERSION] tag ${tag} 已存在`);
    return;
  }
  const r = spawnSync('git', ['tag', '-a', tag, '-m', `YWCS ${readVersion()}`], { cwd: ROOT, encoding: 'utf8' });
  if (r.status !== 0) throw new Error('创建 tag 失败: ' + (r.stderr || r.stdout));
  console.log(`[VERSION] 已创建 tag ${tag}（未 push；如需推送请执行 git push origin ${tag}）`);
}

const [cmd, ...args] = process.argv.slice(2);
const opt = (name) => args.includes(name);
const noteIdx = args.indexOf('--note');
const note = noteIdx >= 0 ? args[noteIdx + 1] : '';
const dryRun = opt('--dry-run');
const force = opt('--force');

try {
  if (cmd === 'show') show();
  else if (cmd === 'check') check();
  else if (cmd === 'set') {
    const target = args.find((a) => !a.startsWith('-') && a !== note);
    if (!target) throw new Error('用法：version.mjs set <semver> [--note "..."] [--dry-run] [--force]');
    applyVersion(target, note, { dryRun, force });
  } else if (cmd === 'bump') {
    const kind = args.find((a) => !a.startsWith('-') && a !== note);
    applyVersion(bumpVersion(readVersion(), kind), note, { dryRun, force });
  } else if (cmd === 'tag') createTag();
  else {
    console.log('YWCS 版本号管理');
    console.log('  show                           查看版本与一致性状态');
    console.log('  check                          校验 VERSION / 三包 / CHANGELOG 一致');
    console.log('  set <semver> [--note "..."]    设置指定版本并同步三包与 CHANGELOG');
    console.log('  bump <major|minor|patch|prerelease>  按 SemVer 递增');
    console.log('  tag                            创建 annotated tag ywcs-v<version>（不 push）');
    console.log('  通用参数：--dry-run / --force');
  }
} catch (err) {
  console.error('[VERSION] ERROR', err.message);
  process.exitCode = 1;
}
