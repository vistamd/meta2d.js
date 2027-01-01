/**
 * 生成 THIRD-PARTY-NOTICES.md：递归收集 diagram-flow 生产依赖（含传递依赖）的版本、许可与版权行。
 * 用法：node scripts/generate-notices.mjs
 * 说明：依赖解析基于 pnpm 的 node_modules 布局；新增/升级依赖后需重新生成并提交。
 */
import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

const queue = Object.keys(pkg.dependencies || {}).map((name) => ({ name, from: ROOT }));
const pkgs = new Map(); // key `${name}@${version}` -> entry
const unresolved = new Set();

function findPackageJson(name, from) {
  // 1) 标准解析（依赖自身 node_modules）
  try {
    const req = createRequire(path.join(from, 'noop.js'));
    return req.resolve(`${name}/package.json`);
  } catch {
    /* 包 exports 可能未暴露 package.json，回退到路径拼接 */
  }
  // 2) 自底向上查找 node_modules/<name>/package.json
  let dir = from;
  for (let i = 0; i < 8; i++) {
    const p = path.join(dir, 'node_modules', name, 'package.json');
    if (fs.existsSync(p)) return p;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/** package.json 未声明 license 时，从 LICENSE 文件文本粗略识别 */
function sniffLicense(dir) {
  const files = ['LICENSE', 'LICENSE.md', 'LICENSE.txt', 'LICENCE', 'COPYING'];
  for (const f of files) {
    const p = path.join(dir, f);
    if (!fs.existsSync(p)) continue;
    try {
      const text = fs.readFileSync(p, 'utf8').slice(0, 3000);
      if (/MIT License|Permission is hereby granted, free of charge/i.test(text)) return 'MIT';
      if (/Apache License/i.test(text)) return 'Apache-2.0';
      if (/ISC License|Permission to use, copy, modify, and\/or distribute/i.test(text)) return 'ISC';
      if (/Redistribution and use in source and binary forms/i.test(text)) {
        return /Neither the name|may not be used to endorse/i.test(text) ? 'BSD-3-Clause' : 'BSD-2-Clause';
      }
    } catch {
      /* ignore */
    }
  }
  return '';
}

function readCopyright(dir) {
  let files = [];
  try {
    files = fs.readdirSync(dir).filter((f) => /^(licen[cs]e|copying)/i.test(f));
  } catch {
    return '';
  }
  for (const f of files) {
    try {
      const text = fs.readFileSync(path.join(dir, f), 'utf8').slice(0, 4000);
      const line = text.split(/\r?\n/).find((l) => /copyright/i.test(l));
      if (line) return line.replace(/\s+/g, ' ').trim().replace(/[*/#]/g, '').trim().slice(0, 140);
    } catch {
      /* ignore */
    }
  }
  return '';
}

while (queue.length) {
  const { name, from } = queue.shift();
  const pj = findPackageJson(name, from);
  if (!pj || !fs.existsSync(pj)) {
    unresolved.add(`${name} (from ${path.relative(ROOT, from) || '.'})`);
    continue;
  }
  const dir = path.dirname(pj);
  let p;
  try {
    p = JSON.parse(fs.readFileSync(pj, 'utf8'));
  } catch {
    unresolved.add(`${name} (invalid package.json)`);
    continue;
  }
  const key = `${p.name || name}@${p.version || '?'}`;
  if (pkgs.has(key)) continue;
  let license =
    (typeof p.license === 'string' && p.license) ||
    (p.license && p.license.type) ||
    (Array.isArray(p.licenses) && p.licenses.map((l) => l.type).join(' OR ')) ||
    '';
  if (!license) license = sniffLicense(dir) || 'UNKNOWN';
  pkgs.set(key, {
    name: p.name || name,
    version: p.version || '?',
    license,
    copyright: readCopyright(dir),
    dir,
  });
  for (const dep of Object.keys(p.dependencies || {})) {
    if (dep === p.name) continue;
    queue.push({ name: dep, from: dir });
  }
  // 可选依赖同样可能被打入产物
  for (const dep of Object.keys(p.optionalDependencies || {})) {
    // 跳过原生二进制/平台相关包，它们不进入前端产物
    if (/^(canvas|fsevents|bufferutil|utf-8-validate|@parcel|lightningcss|esbuild|@rollup)/.test(dep)) continue;
    queue.push({ name: dep, from: dir });
  }
}

const entries = [...pkgs.values()].sort((a, b) =>
  a.license === b.license ? a.name.localeCompare(b.name) : a.license.localeCompare(b.license)
);

const lines = [];
lines.push('# 第三方开源软件许可清单（diagram-flow）');
lines.push('');
lines.push('> 本文件由 `node scripts/generate-notices.mjs` 自动生成，请勿手工编辑。');
lines.push('> 统计范围：`diagram-flow/package.json` 的 `dependencies` 及其传递依赖（共 ' + entries.length + ' 个包）。');
lines.push('> 构建工具链（`devDependencies`）不随产品分发，未列入。');
lines.push('');
lines.push('## 上游归属');
lines.push('');
lines.push('- **Meta2d.js**：MIT License，Copyright (c) le5le. http://le5le.com');
lines.push('  本产品基于 Meta2d.js 开源仓库（https://github.com/le5le-com/meta2d.js）二次开发，');
lines.push('  依 MIT 许可要求在仓库根目录保留原始 `LICENSE` 全文，并在界面「关于」对话框注明归属。');
lines.push('  Meta2d.js 的商标（名称、Logo）不随 MIT 许可授予，本产品已替换为自有品牌标识。');
lines.push('');
lines.push('## 许可分布');
lines.push('');
const byLicense = new Map();
for (const e of entries) {
  if (!byLicense.has(e.license)) byLicense.set(e.license, []);
  byLicense.get(e.license).push(e);
}
for (const [lic, list] of [...byLicense.entries()].sort((a, b) => b[1].length - a[1].length)) {
  lines.push(`- ${lic}：${list.length} 个`);
}
lines.push('');
lines.push('## 明细');
lines.push('');
lines.push('| 组件 | 版本 | 许可 | 版权声明 |');
lines.push('| --- | --- | --- | --- |');
for (const e of entries) {
  lines.push(`| ${e.name} | ${e.version} | ${e.license} | ${e.copyright || '—'} |`);
}
lines.push('');
if (unresolved.size) {
  lines.push('## 未能解析的依赖（请检查安装是否完整）');
  lines.push('');
  for (const u of [...unresolved].sort()) lines.push(`- ${u}`);
  lines.push('');
}
lines.push('> 完整许可文本随各依赖包发布于 `node_modules/<包名>/LICENSE*`。若分发二进制产物，请同时保留本清单与仓库根目录 `LICENSE`。');
lines.push('');

fs.writeFileSync(path.join(ROOT, 'THIRD-PARTY-NOTICES.md'), lines.join('\n'));
console.log(
  `[notices] wrote THIRD-PARTY-NOTICES.md: ${entries.length} packages, ${byLicense.size} license types` +
    (unresolved.size ? `, ${unresolved.size} unresolved` : '')
);
for (const u of unresolved) console.log('  unresolved:', u);
