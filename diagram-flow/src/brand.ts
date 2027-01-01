/**
 * 产品品牌配置。
 * 默认值为中性产品名，可在构建时通过环境变量覆盖（见 .env.example）：
 *   VITE_BRAND_NAME / VITE_BRAND_SHORT / VITE_BRAND_COMPANY / VITE_BRAND_URL
 * 仅影响界面展示（标题、Logo 旁名称、关于对话框），不改变任何数据格式与接口。
 */
const env = (import.meta as any).env || {};

export const BRAND = {
  /** 完整产品名，用于页面标题与关于对话框 */
  name: String(env.VITE_BRAND_NAME || 'YWCS 组态设计器'),
  /** 简称，用于 Logo 旁与窄栏 */
  shortName: String(env.VITE_BRAND_SHORT || 'YWCS'),
  /** 公司/团队署名，可留空 */
  company: String(env.VITE_BRAND_COMPANY || ''),
  /** 官网地址，可留空（为空时不渲染外链） */
  url: String(env.VITE_BRAND_URL || ''),
};

/** 上游开源项目（MIT 归属声明用） */
export const UPSTREAM = {
  name: 'Meta2d.js',
  author: 'le5le',
  url: 'https://github.com/le5le-com/meta2d.js',
  license: 'MIT',
  copyright: 'Copyright (c) le5le. http://le5le.com',
};
