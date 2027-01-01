/// <reference types="vite/client" />

declare module '*.vue' {
  import type { DefineComponent } from 'vue';
  const component: DefineComponent<{}, {}, any>;
  export default component;
}

// 仅在运行期按 URL 注册的图形库，未声明为 package 依赖
declare module '@meta2d/uml';

// 由 vite.config.ts 的 define 注入（单一版本源 df-src/VERSION）
declare const __APP_VERSION__: string;
declare const __APP_BUILD__: string;
