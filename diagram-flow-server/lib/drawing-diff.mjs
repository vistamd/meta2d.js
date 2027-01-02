// 保存冲突差异摘要（0.7.0 M3）：按 pen id 对比两个版本的图纸数据。
// 只输出节点 / 连线的增删改计数与少量标识样例，不做逐字段 diff，不携带图纸内容。
// 视角：summarizeDrawingDiff(newer, older)
//   added    = newer 有、older 没有的 pen
//   removed  = older 有、newer 没有的 pen
//   modified = 双方都有但内容不同的 pen
// 冲突响应（409）中取 newer=服务端当前版、older=用户打开的 baseVersion 版，
// 回答「服务端在你之后改了什么」；两侧都是服务端已脱敏落库数据，避免浏览器运行态
// 派生字段（anchors 等）造成未改动图元被误判为 modified。

const LINE_TYPES = new Set(['line', 'polyline', 'curve', 'bezier', 'orthogonal', 'mind']);
/** 样例上限：每类最多回传 5 个 pen id，控制 409 响应体大小 */
const SAMPLE_LIMIT = 5;

/** 连线判定：仅按连线类 type（注意：普通节点在编辑器运行态也会带 anchors 连接点，不能作为连线依据） */
export function isLinePen(pen) {
  if (!pen || typeof pen !== 'object') return false;
  return typeof pen.type === 'string' && LINE_TYPES.has(pen.type);
}

/** 键序无关的稳定序列化：同一内容不同键序不应被判为「修改」 */
function stableStringify(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v ?? null);
  if (Array.isArray(v)) return '[' + v.map(stableStringify).join(',') + ']';
  const keys = Object.keys(v).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableStringify(v[k])).join(',') + '}';
}

function indexPens(data) {
  const map = new Map();
  const pens = Array.isArray(data?.pens) ? data.pens : [];
  for (const pen of pens) {
    if (!pen || typeof pen !== 'object') continue;
    const rawId = pen.id !== undefined && pen.id !== null ? pen.id : pen.key;
    const id = rawId !== undefined && rawId !== null ? String(rawId) : '';
    if (!id) continue; // 无 id 的匿名图元无法按 id 对齐，不计入摘要
    if (!map.has(id)) map.set(id, pen);
  }
  return map;
}

function bucket() {
  return { nodes: { added: 0, removed: 0, modified: 0 }, lines: { added: 0, removed: 0, modified: 0 } };
}
function bump(target, pen, kind) {
  const g = isLinePen(pen) ? target.lines : target.nodes;
  g[kind] += 1;
}
function addSample(samples, bucketName, kind, id) {
  const key = `${bucketName}.${kind}`;
  if (!samples[key]) samples[key] = [];
  if (samples[key].length < SAMPLE_LIMIT) samples[key].push(id);
}

/**
 * 计算「我的版本相对服务端当前版」的差异摘要。
 * @param {any} clientData 本次提交的 data（已脱敏）
 * @param {any} serverData 服务端当前版本 data
 */
export function summarizeDrawingDiff(clientData, serverData) {
  const client = indexPens(clientData);
  const server = indexPens(serverData);
  const counts = bucket();
  const samples = {};

  for (const [id, pen] of client) {
    const older = server.get(id);
    if (!older) {
      bump(counts, pen, 'added');
      addSample(samples, isLinePen(pen) ? 'lines' : 'nodes', 'added', id);
    } else if (stableStringify(pen) !== stableStringify(older)) {
      bump(counts, pen, 'modified');
      addSample(samples, isLinePen(pen) ? 'lines' : 'nodes', 'modified', id);
    }
  }
  for (const [id, pen] of server) {
    if (!client.has(id)) {
      bump(counts, pen, 'removed');
      addSample(samples, isLinePen(pen) ? 'lines' : 'nodes', 'removed', id);
    }
  }

  const totals = {
    added: counts.nodes.added + counts.lines.added,
    removed: counts.nodes.removed + counts.lines.removed,
    modified: counts.nodes.modified + counts.lines.modified,
  };
  return { nodes: counts.nodes, lines: counts.lines, totals, samples };
}
