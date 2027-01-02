/**
 * 点位表 CSV 导入解析与写回。
 *
 * 约定列：key,type,name（表头可选，兼容中文表头「点位/类型/名称」）。
 * - type 允许 float / integer / bool / string / object / array，缺省或非法回退 float；
 * - 同一个 CSV 内重复 key 去重，追加模式下与现有点位重复的 key 跳过；
 * - 点位表变更不需要重建连接（needReload=false），仅刷新绑定映射。
 */
import type { Datasource, DataPoint } from '@meta2d/core';
import { saveDatasource, recalcBindings } from './datasources';

export const POINT_TYPES = ['float', 'integer', 'bool', 'string', 'object', 'array'] as const;
export type PointType = (typeof POINT_TYPES)[number];

export const POINT_CSV_TEMPLATE = [
  'key,type,name',
  'TE101,float,一次供水温度',
  'PT101,float,一次供水压力',
  'LT101,float,补水箱液位',
  'P101_STATE,bool,循环泵运行状态',
].join('\n');

export interface CsvImportPreview {
  rows: DataPoint[];
  totalRows: number;
  duplicateKeys: string[];
  invalidKeys: number;
  fallbackTypeRows: number;
  ignoredHeader: boolean;
}

export type PointImportMode = 'append' | 'replace' | 'merge';

export interface PointImportResult {
  added: number;
  updated: number;
  skipped: number;
  total: number;
}

const KEY_HEADERS = new Set(['key', 'id', 'tag', '点位', '点名', '数据点', '点位key', '数据点key', '标签']);
const TYPE_HEADERS = new Set(['type', '类型', '数据类型', '点位类型']);
const NAME_HEADERS = new Set(['name', '名称', '描述', '说明', '备注', 'comment', 'label']);

/** 支持引号字段、转义双引号、CRLF/LF 与 BOM 的 RFC4180 风格行解析 */
export function parseCsvRows(text: string, delimiter?: string): string[][] {
  const clean = String(text || '').replace(/^\uFEFF/, '');
  const sep = delimiter || guessDelimiter(clean);
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (quoted) {
      if (ch === '"') {
        if (clean[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          quoted = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === sep) {
      row.push(field.trim());
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && clean[i + 1] === '\n') i++;
      row.push(field.trim());
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  if (field !== '' || row.length) {
    row.push(field.trim());
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => c !== ''));
}

function guessDelimiter(text: string): string {
  const line = text.split(/\r?\n/).find((l) => l.trim()) || '';
  const candidates = [',', ';', '\t'];
  let best = ',';
  let count = -1;
  for (const sep of candidates) {
    const n = line.split(sep).length - 1;
    if (n > count) {
      count = n;
      best = sep;
    }
  }
  return best;
}

function normalizeHeader(h: string): string {
  return h.trim().toLowerCase().replace(/[\s()（）]/g, '');
}

/** 解析并校验点位表 CSV；不产生副作用，先预览再导入。 */
export function parsePointCsv(text: string): CsvImportPreview {
  const rows = parseCsvRows(text);
  const preview: CsvImportPreview = {
    rows: [],
    totalRows: 0,
    duplicateKeys: [],
    invalidKeys: 0,
    fallbackTypeRows: 0,
    ignoredHeader: false,
  };
  if (!rows.length) return preview;

  let keyIdx = 0;
  let typeIdx = 1;
  let nameIdx = 2;
  const first = rows[0].map(normalizeHeader);
  if (first.some((h) => KEY_HEADERS.has(h) || TYPE_HEADERS.has(h) || NAME_HEADERS.has(h))) {
    preview.ignoredHeader = true;
    keyIdx = Math.max(0, first.findIndex((h) => KEY_HEADERS.has(h)));
    typeIdx = first.findIndex((h) => TYPE_HEADERS.has(h));
    nameIdx = first.findIndex((h) => NAME_HEADERS.has(h));
  }

  const seen = new Set<string>();
  for (let i = preview.ignoredHeader ? 1 : 0; i < rows.length; i++) {
    const cols = rows[i];
    const key = String(cols[keyIdx] ?? '').trim();
    preview.totalRows++;
    if (!key || /\s/.test(key)) {
      preview.invalidKeys++;
      continue;
    }
    if (seen.has(key)) {
      preview.duplicateKeys.push(key);
      continue;
    }
    seen.add(key);
    const rawType = typeIdx >= 0 ? String(cols[typeIdx] ?? '').trim().toLowerCase() : '';
    const type = (POINT_TYPES as readonly string[]).includes(rawType) ? (rawType as PointType) : 'float';
    if (rawType && type !== rawType) preview.fallbackTypeRows++;
    const name = nameIdx >= 0 ? String(cols[nameIdx] ?? '').trim() : '';
    const point: DataPoint = { key, type };
    if (name) point.name = name;
    preview.rows.push(point);
  }
  return preview;
}

/** 将预览点位写回指定数据源，并返回增删改统计。 */
export function applyPointImport(
  ds: Datasource,
  preview: CsvImportPreview,
  mode: PointImportMode = 'append',
): PointImportResult {
  const existing = Array.isArray(ds.dataPoints) ? ds.dataPoints.slice() : [];
  const result: PointImportResult = { added: 0, updated: 0, skipped: 0, total: 0 };

  if (mode === 'replace') {
    ds.dataPoints = preview.rows.map((p) => ({ ...p }));
    result.added = ds.dataPoints.length;
    result.total = ds.dataPoints.length;
  } else {
    const byKey = new Map<string, DataPoint>(existing.map((p) => [p.key, p]));
    for (const p of preview.rows) {
      if (!byKey.has(p.key)) {
        byKey.set(p.key, { ...p });
        result.added++;
      } else if (mode === 'merge') {
        const old = byKey.get(p.key)!;
        byKey.set(p.key, { ...old, ...p });
        result.updated++;
      } else {
        result.skipped++;
      }
    }
    ds.dataPoints = Array.from(byKey.values());
    result.total = ds.dataPoints.length;
  }
  saveDatasource(ds, false);
  recalcBindings();
  return result;
}

/** 浏览器下载 CSV 模板 */
export function downloadPointCsvTemplate(): void {
  const blob = new Blob(['\uFEFF' + POINT_CSV_TEMPLATE + '\n'], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'ywcs-points-template.csv';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
