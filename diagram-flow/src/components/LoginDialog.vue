<template>
  <t-dialog
    v-model:visible="visible"
    header="登录 YWCS"
    :footer="false"
    :close-on-overlay-click="!loading"
    width="360px"
  >
    <div class="login-form">
      <template v-if="!currentUser">
        <t-input v-model="username" placeholder="用户名" data-testid="login-username" @enter="submit" />
        <t-input
          v-model="password"
          type="password"
          placeholder="密码"
          data-testid="login-password"
          @enter="submit"
        />
        <div v-if="error" class="login-error" data-testid="login-error">{{ error }}</div>
        <t-button block theme="primary" :loading="loading" data-testid="login-submit" @click="submit">
          登录
        </t-button>
        <div class="login-hint">首次启动默认管理员 admin / admin123，请登录后尽快修改密码</div>
      </template>
      <template v-else>
        <div class="login-current" data-testid="login-current">
          当前用户：<b>{{ currentUser.username }}</b>（{{ ROLE_LABEL[currentUser.role] }}）
        </div>
        <t-button block variant="outline" data-testid="logout-btn" :loading="loading" @click="doLogout">
          退出登录
        </t-button>
      </template>
    </div>
  </t-dialog>
</template>

<script lang="ts" setup>
/**
 * 全局登录弹窗（0.7.0 M1）：任何页面收到 API 401 自动弹出；登录/注销/会话展示。
 * 挂载于 App.vue，配合 services/auth.ts 使用。
 */
import { onBeforeUnmount, onMounted, ref } from 'vue';
import { MessagePlugin } from 'tdesign-vue-next';
import {
  currentUser,
  ROLE_LABEL,
  login,
  logout,
  fetchMe,
  onUnauthorized,
  loginDialogVisible as visible,
} from '../services/auth';

const username = ref('');
const password = ref('');
const error = ref('');
const loading = ref(false);

const offUnauthorized = onUnauthorized(() => {
  visible.value = true;
});

onMounted(() => {
  // 启动时校验缓存会话（服务关闭认证时静默返回 null）
  fetchMe();
});
onBeforeUnmount(() => offUnauthorized());

async function submit() {
  if (loading.value) return;
  error.value = '';
  if (!username.value.trim() || !password.value) {
    error.value = '请输入用户名与密码';
    return;
  }
  loading.value = true;
  try {
    await login(username.value.trim(), password.value);
    visible.value = false;
    password.value = '';
    MessagePlugin.success(`已登录：${currentUser.value?.username || ''}`);
  } catch (err: any) {
    error.value = err?.message || '登录失败';
  } finally {
    loading.value = false;
  }
}

async function doLogout() {
  loading.value = true;
  try {
    await logout();
    visible.value = false;
    MessagePlugin.success('已退出登录');
  } finally {
    loading.value = false;
  }
}
</script>

<style lang="postcss" scoped>
.login-form {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.login-error {
  color: var(--td-error-color, #d54941);
  font-size: 12px;
}
.login-hint {
  color: var(--td-text-color-placeholder, #a8a8a8);
  font-size: 12px;
}
.login-current {
  font-size: 14px;
}
</style>
