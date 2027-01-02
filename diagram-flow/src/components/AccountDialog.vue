<template>
  <t-dialog
    v-model:visible="visible"
    header="账户"
    :footer="false"
    :close-on-overlay-click="!busy"
    width="640px"
  >
    <div class="account" data-testid="account-dialog">
      <template v-if="currentUser">
        <div class="account-head" data-testid="account-current">
          <span>当前用户：<b>{{ currentUser.username }}</b></span>
          <t-tag size="small" variant="light" data-testid="account-role">{{ ROLE_LABEL[currentUser.role] }}</t-tag>
        </div>

        <!-- 自助改密 -->
        <div class="section">
          <div class="section-title">修改我的密码</div>
          <div class="row">
            <t-input v-model="pwdNew" type="password" placeholder="新密码（至少 6 位）" data-testid="cp-new" />
            <t-input v-model="pwdConfirm" type="password" placeholder="确认新密码" data-testid="cp-confirm" />
            <t-button theme="primary" :loading="busy === 'cp'" data-testid="cp-submit" @click="onChangePassword">
              保存
            </t-button>
          </div>
          <div v-if="pwdError" class="error" data-testid="cp-error">{{ pwdError }}</div>
        </div>

        <!-- 用户管理（仅 admin） -->
        <div v-if="currentUser.role === 'admin'" class="section" data-testid="user-admin">
          <div class="section-title">用户管理</div>
          <div class="row">
            <t-input v-model="newUsername" placeholder="用户名（字母/数字/_.-）" data-testid="um-username" />
            <t-input v-model="newPassword" type="password" placeholder="初始密码（至少 6 位）" data-testid="um-password" />
            <t-select v-model="newRole" class="role-select" size="medium" data-testid="um-role">
              <t-option v-for="r in ROLES" :key="r" :value="r" :label="ROLE_LABEL[r]" />
            </t-select>
            <t-button theme="primary" :loading="busy === 'create'" data-testid="um-create" @click="onCreateUser">
              新建
            </t-button>
          </div>
          <div v-if="umError" class="error" data-testid="um-error">{{ umError }}</div>

          <table class="user-table" data-testid="um-table">
            <thead>
              <tr>
                <th>用户名</th>
                <th>角色</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="u in users" :key="u.username" :data-testid="'um-row-' + u.username">
                <td>
                  {{ u.username }}
                  <span v-if="u.username === currentUser.username" class="self">（我）</span>
                </td>
                <td>
                  <t-select
                    :value="u.role"
                    size="small"
                    class="role-select"
                    :data-testid="'um-role-' + u.username"
                    @change="(v: any) => onRoleChange(u, v as Role)"
                  >
                    <t-option v-for="r in ROLES" :key="r" :value="r" :label="ROLE_LABEL[r]" />
                  </t-select>
                </td>
                <td class="ops">
                  <t-button
                    size="small"
                    variant="text"
                    :data-testid="'um-reset-' + u.username"
                    @click="openReset(u.username)"
                  >
                    重置密码
                  </t-button>
                  <t-button
                    size="small"
                    variant="text"
                    theme="danger"
                    :data-testid="'um-del-' + u.username"
                    @click="askDelete(u.username)"
                  >
                    删除
                  </t-button>
                </td>
              </tr>
              <tr v-if="!users.length">
                <td colspan="3" class="empty-cell">暂无用户</td>
              </tr>
            </tbody>
          </table>

          <div v-if="resetTarget" class="row reset-row" data-testid="um-reset-row">
            <span class="reset-label">重置 <b>{{ resetTarget }}</b> 的密码：</span>
            <t-input v-model="resetPassword" type="password" placeholder="新密码（至少 6 位）" data-testid="um-reset-input" />
            <t-button size="small" theme="primary" :loading="busy === 'reset'" data-testid="um-reset-confirm" @click="onResetPassword">
              确定
            </t-button>
            <t-button size="small" variant="text" @click="resetTarget = ''">取消</t-button>
          </div>
        </div>
      </template>
      <div v-else class="empty">未登录</div>
    </div>
  </t-dialog>

  <!-- 删除确认（管理员） -->
  <t-dialog v-model:visible="confirmDel.visible" header="删除用户" :footer="false" width="380px">
    <div class="confirm-body">
      <p>确定删除用户 <b>{{ confirmDel.username }}</b>？该操作不可恢复。</p>
      <div class="confirm-actions">
        <t-button variant="outline" @click="confirmDel.visible = false">取消</t-button>
        <t-button theme="danger" :loading="busy === 'del'" data-testid="um-del-confirm" @click="onDeleteUser">
          删除
        </t-button>
      </div>
    </div>
  </t-dialog>
</template>

<script lang="ts" setup>
/**
 * 账户弹窗（0.7.0-β2）：自助改密 + admin 用户管理（列表/新建/改角色/重置密码/删除）。
 * 挂载于 App.vue；由编辑器顶栏账户入口或运行页操作员按钮唤起。
 * 所有变更走后端 /api/users 契约（最后 admin 保护等由服务端 409 返回）。
 */
import { reactive, ref, watch } from 'vue';
import { MessagePlugin } from 'tdesign-vue-next';
import {
  accountDialogVisible as visible,
  currentUser,
  ROLE_LABEL,
  type Role,
} from '../services/auth';
import {
  createUser,
  deleteUser,
  listUsers,
  setUserPassword,
  updateUserRole,
  type UserRecord,
} from '../services/users';

const ROLES: Role[] = ['operator', 'engineer', 'admin'];

const users = ref<UserRecord[]>([]);
const busy = ref<'' | 'cp' | 'create' | 'reset' | 'del' | 'role'>('');

const pwdNew = ref('');
const pwdConfirm = ref('');
const pwdError = ref('');

const newUsername = ref('');
const newPassword = ref('');
const newRole = ref<Role>('operator');
const umError = ref('');

const resetTarget = ref('');
const resetPassword = ref('');
const confirmDel = reactive({ visible: false, username: '' });

function errText(err: any, fallback: string): string {
  return err?.message || fallback;
}

async function refreshUsers() {
  if (currentUser.value?.role !== 'admin') {
    users.value = [];
    return;
  }
  try {
    const res = await listUsers();
    users.value = Array.isArray(res.items) ? res.items : [];
  } catch (err: any) {
    umError.value = errText(err, '加载用户列表失败');
  }
}

watch(visible, (open) => {
  if (!open) {
    resetTarget.value = '';
    resetPassword.value = '';
    return;
  }
  pwdNew.value = '';
  pwdConfirm.value = '';
  pwdError.value = '';
  newUsername.value = '';
  newPassword.value = '';
  newRole.value = 'operator';
  umError.value = '';
  void refreshUsers();
});

async function onChangePassword() {
  const me = currentUser.value;
  if (!me || busy.value) return;
  pwdError.value = '';
  if (!pwdNew.value || pwdNew.value.length < 6) {
    pwdError.value = '新密码至少 6 位';
    return;
  }
  if (pwdNew.value !== pwdConfirm.value) {
    pwdError.value = '两次输入的新密码不一致';
    return;
  }
  busy.value = 'cp';
  try {
    await setUserPassword(me.username, pwdNew.value);
    pwdNew.value = '';
    pwdConfirm.value = '';
    MessagePlugin.success('密码已修改，下次登录请使用新密码');
  } catch (err: any) {
    pwdError.value = errText(err, '修改密码失败');
  } finally {
    busy.value = '';
  }
}

async function onCreateUser() {
  if (busy.value) return;
  umError.value = '';
  const username = newUsername.value.trim();
  if (!username || !newPassword.value) {
    umError.value = '请输入用户名与初始密码';
    return;
  }
  busy.value = 'create';
  try {
    const created = await createUser({ username, password: newPassword.value, role: newRole.value });
    MessagePlugin.success(`已创建用户 ${created.username}（${ROLE_LABEL[created.role]}）`);
    newUsername.value = '';
    newPassword.value = '';
    await refreshUsers();
  } catch (err: any) {
    umError.value = errText(err, '创建用户失败');
  } finally {
    busy.value = '';
  }
}

async function onRoleChange(u: UserRecord, role: Role) {
  if (busy.value || role === u.role) return;
  umError.value = '';
  busy.value = 'role';
  try {
    const updated = await updateUserRole(u.username, role);
    MessagePlugin.success(`已将 ${updated.username} 的角色改为${ROLE_LABEL[updated.role]}`);
  } catch (err: any) {
    umError.value = errText(err, '修改角色失败');
  } finally {
    busy.value = '';
    await refreshUsers();
  }
}

function openReset(username: string) {
  resetTarget.value = username;
  resetPassword.value = '';
  umError.value = '';
}

async function onResetPassword() {
  if (busy.value || !resetTarget.value) return;
  umError.value = '';
  if (!resetPassword.value || resetPassword.value.length < 6) {
    umError.value = '新密码至少 6 位';
    return;
  }
  busy.value = 'reset';
  const target = resetTarget.value;
  try {
    await setUserPassword(target, resetPassword.value);
    MessagePlugin.success(`已重置 ${target} 的密码`);
    resetTarget.value = '';
    resetPassword.value = '';
  } catch (err: any) {
    umError.value = errText(err, '重置密码失败');
  } finally {
    busy.value = '';
  }
}

function askDelete(username: string) {
  umError.value = '';
  confirmDel.username = username;
  confirmDel.visible = true;
}

async function onDeleteUser() {
  if (busy.value || !confirmDel.username) return;
  busy.value = 'del';
  const target = confirmDel.username;
  try {
    await deleteUser(target);
    confirmDel.visible = false;
    MessagePlugin.success(`已删除用户 ${target}`);
    await refreshUsers();
  } catch (err: any) {
    confirmDel.visible = false;
    umError.value = errText(err, '删除用户失败');
    await refreshUsers();
  } finally {
    busy.value = '';
  }
}
</script>

<style lang="postcss" scoped>
.account {
  display: flex;
  flex-direction: column;
  gap: 16px;
}
.account-head {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 14px;
}
.section {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.section-title {
  font-weight: 600;
  font-size: 13px;
  color: var(--td-text-color-primary, #222);
}
.row {
  display: flex;
  align-items: center;
  gap: 8px;
}
.role-select {
  min-width: 110px;
}
.error {
  color: var(--td-error-color, #d54941);
  font-size: 12px;
  word-break: break-word;
}
.user-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 13px;
}
.user-table th,
.user-table td {
  padding: 6px 8px;
  border-bottom: 1px solid var(--td-component-border, #e7e7e7);
  text-align: left;
}
.user-table th {
  color: var(--td-text-color-secondary, #666);
  font-weight: 500;
}
.self {
  color: var(--td-text-color-placeholder, #999);
}
.ops {
  white-space: nowrap;
}
.empty-cell {
  color: var(--td-text-color-placeholder, #999);
  text-align: center;
}
.reset-row {
  flex-wrap: wrap;
}
.reset-label {
  font-size: 13px;
}
.confirm-body p {
  margin: 0 0 16px;
  font-size: 14px;
}
.confirm-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}
</style>
