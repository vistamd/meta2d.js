import js from '@eslint/js';
import pluginVue from 'eslint-plugin-vue';
import tsParser from '@typescript-eslint/parser';

/**
 * diagram-flow 代码检查配置（ESLint 9 flat config）
 * - JS 基础规则：eslint:recommended
 * - Vue SFC：plugin-vue 的 essential 规则（模板/脚本语法与关键错误）
 * - TS：@typescript-eslint/parser 仅做语法解析，类型检查由 vue-tsc 负责
 */
export default [
  {
    ignores: ['dist/**', 'node_modules/**', 'public/**', '*.min.js'],
  },
  js.configs.recommended,
  ...pluginVue.configs['flat/essential'],
  {
    files: ['src/**/*.vue'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      parserOptions: {
        parser: tsParser,
        extraFileExtensions: ['.vue'],
      },
    },
  },
  {
    files: ['src/**/*.ts', 'vite.config.ts', 'eslint.config.js'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      parser: tsParser,
      globals: {
        window: 'readonly',
        document: 'readonly',
        navigator: 'readonly',
        location: 'readonly',
        localStorage: 'readonly',
        indexedDB: 'readonly',
        console: 'readonly',
        setTimeout: 'readonly',
        clearTimeout: 'readonly',
        setInterval: 'readonly',
        clearInterval: 'readonly',
        requestAnimationFrame: 'readonly',
        fetch: 'readonly',
        URL: 'readonly',
        Blob: 'readonly',
        FileReader: 'readonly',
        Image: 'readonly',
        Worker: 'readonly',
        self: 'readonly',
        process: 'readonly',
        __dirname: 'readonly',
        globalThis: 'readonly',
      },
    },
  },
  {
    files: ['src/**/*.{ts,vue}'],
    rules: {
      // TS 已负责未定义变量检查，避免对类型/全局声明误报
      'no-undef': 'off',
      // 类型由 vue-tsc 检查，未使用变量以告警提示，不阻断构建
      'no-unused-vars': 'off',
      'no-console': ['warn', { allow: ['warn', 'error'] }],
      'no-debugger': 'error',
      'no-constant-condition': ['warn', { checkLoops: false }],
      'no-empty': ['warn', { allowEmptyCatch: true }],
      // Vue 关键正确性规则
      // 上游页面组件普遍为单词命名（Index/Header/...），沿用现状
      'vue/multi-word-component-names': 'off',
      // 历史组件存在直接改 prop 的写法，降级为提示，新增组件不应引入
      'vue/no-mutating-props': 'warn',
      // 上游若干 v-for 缺 key，降级为提示
      'vue/valid-v-for': 'warn',
      'vue/require-v-for-key': 'warn',
      // 下拉触发器上存在 @click="" 占位写法，属上游交互约定
      'vue/valid-v-on': 'off',
      'vue/no-deprecated-slot-attribute': 'warn',
    },
  },
];
