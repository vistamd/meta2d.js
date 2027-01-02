/**
 * 内置工业图库（YWCS 0.3.0）。
 * 每个符号 = { name, svg（面板缩略图）, data（拖入画布的 image 图元，data URL 内联，无外部资源依赖） }。
 * viewBox 统一 64x64；风格：浅蓝填充 + 深灰描边，适配浅色画布。
 */

const STROKE = '#4a5568';
const FILL = '#dbe7f5';
const FILL2 = '#f0f5fb';

/**
 * 状态化配色（YWCS 0.5.0）：状态符号的运行/故障变体由基础 SVG 换色生成。
 * run=绿色系、fault=红色系；stop 即默认浅灰蓝。对比度按 100px 画布尺寸校准。
 */
const RUN_FILL = '#95d7a5';
const RUN_FILL2 = '#dcf3e3';
const FAULT_FILL = '#f29696';
const FAULT_FILL2 = '#fbdede';

interface SymbolDef {
  name: string;
  svg: string;
  width?: number;
  height?: number;
  /** 状态变体（生成后填充）；有值即视为状态符号 */
  states?: { stop: string; run: string; fault: string };
}

function wrap(body: string, viewBox = '0 0 64 64'): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox}"><g stroke="${STROKE}" stroke-width="2" fill="none">${body}</g></svg>`;
}

/** 指示灯：灯珠颜色即状态（ off 灰 / run 绿 / fault 红），三态显式定义 */
function lampSvg(bulb: string): string {
  return wrap(
    `<circle cx="32" cy="28" r="12" fill="${bulb}" stroke="${STROKE}"/>
     <path d="M22 44 L42 44 M26 50 L38 50" />
     <path d="M26 20 Q32 14 38 20" stroke-width="1.4"/>`
  );
}

const defs: SymbolDef[] = [
  // ---- 泵与动力 ----
  {
    name: '离心泵',
    svg: wrap(
      `<circle cx="30" cy="34" r="16" fill="${FILL}"/><path d="M30 34 L30 22 L40 34 Z" fill="${STROKE}"/>
       <rect x="26" y="12" width="8" height="10" fill="${FILL2}"/><rect x="8" y="30" width="8" height="8" fill="${FILL2}"/>
       <rect x="44" y="30" width="8" height="8" fill="${FILL2}"/>`
    ),
  },
  {
    name: '管道泵',
    svg: wrap(
      `<rect x="10" y="24" width="40" height="16" rx="3" fill="${FILL}"/>
       <circle cx="30" cy="32" r="7" fill="${FILL2}"/><path d="M30 32 L30 27 L34 32 Z" fill="${STROKE}"/>
       <rect x="2" y="26" width="8" height="12" fill="${FILL2}"/><rect x="50" y="26" width="8" height="12" fill="${FILL2}"/>`
    ),
  },
  {
    name: '潜污泵',
    svg: wrap(
      `<path d="M14 34 A18 18 0 0 1 50 34 L50 50 L14 50 Z" fill="${FILL}"/>
       <circle cx="32" cy="40" r="8" fill="${FILL2}"/><path d="M32 40 L32 34 L37 40 Z" fill="${STROKE}"/>
       <path d="M12 14 L20 14 M44 14 L52 14 M24 18 L40 18"/>`
    ),
  },
  {
    name: '电机',
    svg: wrap(
      `<rect x="10" y="22" width="36" height="20" rx="4" fill="${FILL}"/>
       <path d="M16 22 L16 42 M22 22 L22 42 M28 22 L28 42" stroke-width="1.4"/>
       <rect x="46" y="26" width="10" height="12" fill="${FILL2}"/><rect x="2" y="26" width="8" height="12" fill="${FILL2}"/>
       <circle cx="30" cy="18" r="3" fill="${FILL2}"/>`
    ),
  },
  {
    name: '风机',
    svg: wrap(
      `<circle cx="32" cy="32" r="17" fill="${FILL}"/>
       <path d="M32 32 L32 16 A16 16 0 0 1 44 24 Z M32 32 L48 36 A16 16 0 0 1 36 48 Z M32 32 L18 42 A16 16 0 0 1 16 24 Z" fill="${FILL2}"/>
       <circle cx="32" cy="32" r="3" fill="${STROKE}"/>`
    ),
  },
  {
    name: '轴流风机',
    svg: wrap(
      `<circle cx="32" cy="32" r="18" fill="${FILL}"/>
       <path d="M32 32 L32 14 M32 32 L47 23 M32 32 L47 41 M32 32 L32 50 M32 32 L17 41 M32 32 L17 23" stroke-width="3"/>
       <circle cx="32" cy="32" r="4" fill="${STROKE}"/>`
    ),
  },
  {
    name: '空压机',
    svg: wrap(
      `<rect x="10" y="26" width="28" height="18" rx="3" fill="${FILL}"/>
       <circle cx="46" cy="30" r="7" fill="${FILL2}"/><circle cx="46" cy="42" r="5" fill="${FILL2}"/>
       <path d="M24 26 L24 16 M38 26 L38 20 M16 44 L16 50"/>`
    ),
  },
  {
    name: '搅拌器',
    svg: wrap(
      `<rect x="26" y="10" width="12" height="20" fill="${FILL2}"/>
       <path d="M32 30 L32 44 M32 44 L18 52 M32 44 L46 52 M32 40 L22 48 M32 40 L42 48" stroke-width="3"/>
       <path d="M14 54 L50 54"/>`
    ),
  },
  // ---- 阀门 ----
  {
    name: '闸阀',
    svg: wrap(
      `<polygon points="16,40 32,24 48,40" fill="${FILL}"/><line x1="12" y1="40" x2="52" y2="40"/>
       <line x1="32" y1="24" x2="32" y2="14"/><rect x="26" y="10" width="12" height="4" fill="${FILL2}"/>`
    ),
  },
  {
    name: '蝶阀',
    svg: wrap(
      `<rect x="14" y="22" width="36" height="20" rx="3" fill="${FILL}"/>
       <line x1="32" y1="22" x2="32" y2="42"/><line x1="32" y1="42" x2="32" y2="50"/><rect x="26" y="50" width="12" height="4" fill="${FILL2}"/>`
    ),
  },
  {
    name: '球阀',
    svg: wrap(
      `<circle cx="32" cy="34" r="10" fill="${FILL}"/><line x1="32" y1="26" x2="32" y2="42" stroke-width="3"/>
       <line x1="32" y1="24" x2="32" y2="14"/><rect x="26" y="10" width="12" height="4" fill="${FILL2}"/>
       <line x1="18" y1="34" x2="46" y2="34"/>`
    ),
  },
  {
    name: '止回阀',
    svg: wrap(
      `<rect x="14" y="22" width="36" height="20" rx="3" fill="${FILL}"/>
       <polygon points="26,28 26,40 38,34" fill="${STROKE}"/><line x1="42" y1="24" x2="42" y2="42" stroke-width="3"/>`
    ),
  },
  {
    name: '电磁阀',
    svg: wrap(
      `<rect x="16" y="26" width="32" height="16" rx="2" fill="${FILL}"/>
       <rect x="22" y="10" width="20" height="12" fill="${FILL2}"/><path d="M32 22 L32 26"/>
       <path d="M26 14 L26 18 M32 14 L32 18 M38 14 L38 18" stroke-width="1.4"/>`
    ),
  },
  {
    name: '电动调节阀',
    svg: wrap(
      `<polygon points="16,42 32,28 48,42" fill="${FILL}"/><line x1="12" y1="42" x2="52" y2="42"/>
       <rect x="24" y="10" width="16" height="14" rx="2" fill="${FILL2}"/><path d="M32 24 L32 28"/>
       <path d="M28 14 L36 14 M28 18 L36 18" stroke-width="1.4"/>`
    ),
  },
  {
    name: '安全阀',
    svg: wrap(
      `<path d="M18 40 L46 40" /><polygon points="28,34 40,34 34,24" fill="${FILL}"/>
       <line x1="34" y1="24" x2="34" y2="14"/><circle cx="34" cy="12" r="4" fill="${FILL2}"/>
       <path d="M44 10 L50 14 M44 16 L50 20" stroke-width="1.4"/>`
    ),
  },
  {
    name: '减压阀',
    svg: wrap(
      `<polygon points="16,42 32,28 48,42" fill="${FILL}"/><line x1="12" y1="42" x2="52" y2="42"/>
       <path d="M32 28 L32 18 M26 22 L38 22" stroke-width="1.6"/>
       <path d="M20 14 A4 4 0 1 1 28 14" stroke-width="1.4" fill="${FILL2}"/>`
    ),
  },
  // ---- 容器与换热 ----
  {
    name: '立式水箱',
    svg: wrap(
      `<ellipse cx="32" cy="14" rx="16" ry="5" fill="${FILL2}"/>
       <path d="M16 14 L16 50 A16 5 0 0 0 48 50 L48 14" fill="${FILL}"/>
       <path d="M20 24 Q32 30 44 24" stroke-width="1.4"/><path d="M20 34 Q32 40 44 34" stroke-width="1.4"/>
       <rect x="12" y="8" width="8" height="6" fill="${FILL2}"/>`
    ),
  },
  {
    name: '卧式水箱',
    svg: wrap(
      `<ellipse cx="18" cy="32" rx="6" ry="14" fill="${FILL2}"/>
       <ellipse cx="46" cy="32" rx="6" ry="14" fill="${FILL2}"/>
       <rect x="18" y="18" width="28" height="28" fill="${FILL}"/>
       <rect x="30" y="10" width="8" height="8" fill="${FILL2}"/>
       <path d="M24 26 Q32 30 40 26 M24 36 Q32 40 40 36" stroke-width="1.4"/>`
    ),
  },
  {
    name: '板式换热器',
    svg: wrap(
      `<rect x="18" y="14" width="28" height="36" rx="3" fill="${FILL}"/>
       <path d="M22 18 L22 46 M28 18 L28 46 M34 18 L34 46 M40 18 L40 46" stroke-width="1.4"/>
       <rect x="10" y="18" width="8" height="8" fill="${FILL2}"/><rect x="46" y="38" width="8" height="8" fill="${FILL2}"/>
       <rect x="10" y="38" width="8" height="8" fill="${FILL2}"/><rect x="46" y="18" width="8" height="8" fill="${FILL2}"/>`
    ),
  },
  {
    name: '管壳换热器',
    svg: wrap(
      `<rect x="10" y="24" width="44" height="16" rx="8" fill="${FILL}"/>
       <path d="M16 24 L16 40 M24 24 L24 40 M32 24 L32 40 M40 24 L40 40 M48 24 L48 40" stroke-width="1.4"/>
       <rect x="2" y="26" width="8" height="12" fill="${FILL2}"/><rect x="54" y="26" width="8" height="12" fill="${FILL2}"/>`
    ),
  },
  {
    name: '锅炉',
    svg: wrap(
      `<rect x="14" y="18" width="36" height="34" rx="4" fill="${FILL}"/>
       <path d="M20 30 L44 30 M20 38 L44 38 M20 46 L44 46" stroke-width="1.4"/>
       <rect x="26" y="8" width="12" height="10" fill="${FILL2}"/>
       <path d="M28 12 Q32 8 36 12 M30 10 L30 6 M34 10 L34 6" stroke-width="1.2"/>`
    ),
  },
  {
    name: '分集水器',
    svg: wrap(
      `<rect x="12" y="22" width="40" height="20" rx="10" fill="${FILL}"/>
       <rect x="8" y="26" width="6" height="5" fill="${FILL2}"/><rect x="8" y="33" width="6" height="5" fill="${FILL2}"/>
       <rect x="50" y="26" width="6" height="5" fill="${FILL2}"/><rect x="50" y="33" width="6" height="5" fill="${FILL2}"/>
       <path d="M20 22 L20 14 M28 22 L28 14 M36 22 L36 14 M44 22 L44 14" stroke-width="1.6"/>`
    ),
  },
  {
    name: '除污器',
    svg: wrap(
      `<path d="M14 26 L50 26 L44 44 L20 44 Z" fill="${FILL}"/>
       <path d="M24 30 L24 40 M30 30 L30 40 M36 30 L36 40 M42 30 L42 40" stroke-width="1.4"/>
       <rect x="24" y="14" width="16" height="8" fill="${FILL2}"/><path d="M28 18 L28 26 M36 18 L36 26"/>`
    ),
  },
  {
    name: '软化水箱',
    svg: wrap(
      `<path d="M16 16 L48 16 L48 50 L16 50 Z" fill="${FILL}"/>
       <path d="M16 30 L48 30 M16 40 L48 40" stroke-width="1.2"/>
       <rect x="28" y="8" width="8" height="8" fill="${FILL2}"/>
       <path d="M22 20 L22 26 M26 23 L32 23" stroke-width="1.4"/>`
    ),
  },
  // ---- 仪表 ----
  {
    name: '压力表',
    svg: wrap(
      `<circle cx="32" cy="32" r="17" fill="${FILL2}"/>
       <path d="M32 32 L42 22" stroke-width="2.4"/><circle cx="32" cy="32" r="2.4" fill="${STROKE}"/>
       <path d="M18 32 L16 32 M32 18 L32 16 M46 32 L48 32 M23 23 L21.5 21.5 M41 23 L42.5 21.5" stroke-width="1.4"/>
       <rect x="28" y="46" width="8" height="8" fill="${FILL}"/>`
    ),
  },
  {
    name: '温度计',
    svg: wrap(
      `<rect x="27" y="10" width="10" height="30" rx="5" fill="${FILL2}"/>
       <circle cx="32" cy="46" r="8" fill="${FILL}"/><circle cx="32" cy="46" r="4" fill="${STROKE}"/>
       <path d="M32 40 L32 18" stroke-width="3"/>
       <path d="M29 18 L35 18 M29 26 L35 26 M29 34 L35 34" stroke-width="1.4"/>`
    ),
  },
  {
    name: '流量计',
    svg: wrap(
      `<rect x="14" y="24" width="36" height="16" rx="3" fill="${FILL}"/>
       <circle cx="32" cy="32" r="9" fill="${FILL2}"/>
       <path d="M26 32 Q32 26 38 32 Q32 38 26 32" stroke-width="1.4"/>
       <rect x="2" y="26" width="8" height="12" fill="${FILL2}"/><rect x="54" y="26" width="8" height="12" fill="${FILL2}"/>`
    ),
  },
  {
    name: '液位计',
    svg: wrap(
      `<rect x="24" y="10" width="16" height="44" rx="2" fill="${FILL2}"/>
       <rect x="26" y="28" width="12" height="24" fill="${FILL}"/>
       <path d="M20 18 L44 18 M20 28 L44 28 M20 38 L44 38 M20 48 L44 48" stroke-width="1.2"/>`
    ),
  },
  {
    name: '热量表',
    svg: wrap(
      `<rect x="14" y="22" width="36" height="20" rx="3" fill="${FILL}"/>
       <rect x="20" y="26" width="16" height="12" rx="1" fill="${FILL2}"/>
       <path d="M22 29 L34 29 M22 33 L34 33 M22 35 L30 35" stroke-width="1.2"/>
       <circle cx="44" cy="32" r="5" fill="${FILL2}"/><path d="M44 32 L47 29" stroke-width="1.6"/>`
    ),
  },
  {
    name: '指示灯',
    svg: lampSvg('#e37318'),
    states: {
      stop: lampSvg('#9aa5b1'),
      run: lampSvg('#2eb872'),
      fault: lampSvg('#e13d3d'),
    },
  },
  {
    name: '三色灯柱',
    svg: wrap(
      `<rect x="28" y="44" width="8" height="12" fill="${FILL2}"/>
       <circle cx="32" cy="38" r="6" fill="#00a870" stroke="${STROKE}"/>
       <circle cx="32" cy="26" r="6" fill="#e37318" stroke="${STROKE}"/>
       <circle cx="32" cy="14" r="6" fill="#d54941" stroke="${STROKE}"/>`
    ),
  },
  // ---- 管道 ----
  {
    name: '水平管道',
    svg: wrap(
      `<rect x="4" y="26" width="56" height="12" fill="${FILL}"/>
       <path d="M4 30 L60 30 M4 34 L60 34" stroke-width="1"/>`
    ),
  },
  {
    name: '垂直管道',
    svg: wrap(
      `<rect x="26" y="4" width="12" height="56" fill="${FILL}"/>
       <path d="M30 4 L30 60 M34 4 L34 60" stroke-width="1"/>`
    ),
  },
];

/**
 * 状态符号清单：基础 SVG 的 FILL/FILL2 换色即得 run/fault 变体（stop = 原图）。
 * 覆盖动力设备、阀门、锅炉与指示灯——运行状态语义明确、交付验收高频符号。
 * 阀门语义映射：0=关闭（stop 默认色）、1=开启（run 绿）、2=故障（fault 红）。
 */
const STATEABLE = new Set([
  '离心泵', '管道泵', '潜污泵', '电机', '风机', '轴流风机', '空压机', '搅拌器',
  '闸阀', '蝶阀', '球阀', '止回阀', '电磁阀', '电动调节阀', '安全阀', '减压阀',
  '锅炉', '指示灯',
]);

// 为可状态化符号（除指示灯已显式定义）自动生成换色变体
for (const d of defs) {
  if (d.states || !STATEABLE.has(d.name)) continue;
  d.states = {
    stop: d.svg,
    run: d.svg
      .split(`fill="${FILL}"`).join(`fill="${RUN_FILL}"`)
      .split(`fill="${FILL2}"`).join(`fill="${RUN_FILL2}"`),
    fault: d.svg
      .split(`fill="${FILL}"`).join(`fill="${FAULT_FILL}"`)
      .split(`fill="${FILL2}"`).join(`fill="${FAULT_FILL2}"`),
  };
}

const toDataUrl = (svg: string) => 'data:image/svg+xml;utf8,' + encodeURIComponent(svg);

export interface SymbolItem {
  name: string;
  svg: string;
  /** 拖入画布的 image 图元 */
  data: {
    type: 'image';
    image: string;
    width: number;
    height: number;
    name: string;
    /** 状态符号专属：三态图（data URL），运行态服务据此换图 */
    symbolStates?: { stop: string; run: string; fault: string };
    /** 状态符号专属：预置 symbolState 绑定槽（DataPanel 中选点位即完成绑定） */
    properties?: Array<{ key: string; label: string; type: string }>;
  };
}

export const industrialSymbols: SymbolItem[] = defs.map((d) => {
  const data: SymbolItem['data'] = {
    type: 'image' as const,
    image: toDataUrl(d.svg),
    width: d.width ?? 100,
    height: d.height ?? 100,
    name: d.name,
  };
  if (d.states) {
    data.symbolStates = {
      stop: toDataUrl(d.states.stop),
      run: toDataUrl(d.states.run),
      fault: toDataUrl(d.states.fault),
    };
    data.properties = [
      { key: 'symbolState', label: '状态值 0停/1运/2故', type: 'integer' },
    ];
  }
  return { name: d.name, svg: d.svg, data };
});

export const SYMBOL_LIBRARY_NAME = '工业图库';
export const SYMBOL_COUNT = industrialSymbols.length;
export const STATE_SYMBOL_COUNT = industrialSymbols.filter((s) => s.data.symbolStates).length;
