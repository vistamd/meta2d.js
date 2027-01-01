import { createApp } from 'vue';
import TDesign from 'tdesign-vue-next';
import App from './App.vue';
import router from './router';
import i18n from './i18n';

import dayjs from 'dayjs';
import relativeTime from 'dayjs/plugin/relativeTime';
import zh from 'dayjs/locale/zh-cn';

import { deepClone } from '@meta2d/core/src/utils';
import { BRAND } from './brand';

import './styles/index.css';

// 页面标题随构建时品牌变量联动（C3：VITE_BRAND_NAME）
document.title = BRAND.name;

dayjs.extend(relativeTime);
dayjs.locale(zh.name);

if (typeof structuredClone === 'undefined') {
  globalThis.structuredClone = deepClone;
}

const app = createApp(App).use(router).use(TDesign).use(i18n);
app.mount('#app');
