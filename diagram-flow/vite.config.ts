import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import vueJsx from '@vitejs/plugin-vue-jsx';
import * as path from 'path';
import * as fs from 'node:fs';
import { spawnSync } from 'node:child_process';

// 单一版本源：df-src/VERSION（由 scripts/version.mjs 同步三包与 CHANGELOG）
const ROOT = path.resolve(__dirname, '..');
const APP_VERSION = fs.readFileSync(path.join(ROOT, 'VERSION'), 'utf8').trim();
const GIT_SHA = spawnSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT, encoding: 'utf8' });
const APP_SHA = GIT_SHA.status === 0 ? String(GIT_SHA.stdout || '').trim() || 'unknown' : 'unknown';
const APP_BUILD = `${new Date().toISOString().slice(0, 10)} · ${APP_SHA}`;

// https://vitejs.dev/config/
export default defineConfig({
  // 子路径部署时通过 VITE_BASE_PATH 覆盖，例如 /hmi/
  base: process.env.VITE_BASE_PATH || '/',
  define: {
    __APP_VERSION__: JSON.stringify(APP_VERSION),
    __APP_BUILD__: JSON.stringify(APP_BUILD),
  },
  plugins: [
    (() => {
      let outDir = path.resolve(__dirname, 'dist');
      return {
        name: 'ywcs-version-manifest',
        configResolved(config: { build: { outDir: string } }) {
          outDir = path.resolve(__dirname, config.build.outDir);
        },
        closeBundle() {
          fs.mkdirSync(outDir, { recursive: true });
          fs.writeFileSync(
            path.join(outDir, 'version.json'),
            JSON.stringify({ name: 'YWCS 组态设计器', version: APP_VERSION, build: APP_BUILD, gitSha: APP_SHA }, null, 2) + '\n'
          );
        },
      };
    })(),
    vue({
      template: {
        compilerOptions: {
          isCustomElement: (tag) => tag === 'le5le-meta2d',
        },
      },
    }),
    vueJsx(),
  ],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src/'),
      '@meta2d': path.resolve(__dirname, '../packages'),
      // 本地开发时把动态加载的'/npm/包'映射到源码
      '/npm/': path.resolve('../packages') + '/',
    },
  },
  server: {
    proxy: {
      '/api': {
        target: process.env.VITE_DRAWING_API || 'http://127.0.0.1:3100',
        changeOrigin: true,
      },
    },
  },
  build: {
    rollupOptions: {
      external: [],
      output: {
        // 生产环境：把需要动态加载的npm包单独chunk
        chunkFileNames: ({ name }) => {
          if (name === '@meta2d/echarts') {
            return 'npm/@meta2d_echarts.js'; // 固定名
          } else if (name === '@meta2d/uml') {
            return 'npm/@meta2d_uml.js'; // 固定名
          }
          // 其余保持默认
          return '[name]-[hash].js';
        },
        manualChunks(id) {
          if (id.includes('packages/echarts')) {
            return '@meta2d/echarts';
          } else if (id.includes('packages/uml')) {
            return '@meta2d/uml';
          }
        },
      },
    },
  },
});
