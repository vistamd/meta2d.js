<template>
  <div class="app-header">
    <!-- 编辑锁横幅（0.7.0 β）：他人持锁 → 软只读（禁保存/发布）+ 提示；admin 可接管 -->
    <div
      v-if="editLockState.state === 'other'"
      class="lock-banner"
      data-testid="lock-banner"
    >
      <span class="lock-text">🔒 {{ editLockState.lock?.holder || '其他用户' }} 正在编辑，保存/发布已禁用（改动不会被覆盖，保存前请协调）</span>
      <t-button v-if="canTakeover()" size="small" variant="outline" theme="warning" data-testid="lock-takeover" @click="onTakeover">
        接管编辑
      </t-button>
    </div>
    <div class="flex middle">
      <component
        :is="BRAND.url ? 'a' : 'div'"
        class="logo"
        :href="BRAND.url || undefined"
        :target="BRAND.url ? '_blank' : undefined"
        rel="noopener"
      >
        <BrandLogo :size="22" />
        <span>{{ BRAND.shortName }}</span>
      </component>
      <t-dropdown :minColumnWidth="200" :maxHeight="560">
        <a> {{ $t('文件') }} </a>
        <t-dropdown-menu>
          <t-dropdown-item @click="newFile">
            <a>{{ $t('新建文件') }}</a>
          </t-dropdown-item>
          <t-dropdown-item @click="loadSampleDrawing">
            <a>{{ $t('载入换热站示例') }}</a>
          </t-dropdown-item>
          <t-dropdown-item>
            <a @click="showFileListDialog">{{ $t('打开文件') }}</a>
          </t-dropdown-item>
          <t-dropdown-item>
            <a>{{ $t('打开最近文件') }}</a>
            <t-dropdown-menu>
              <t-dropdown-item v-for="(item, i) in recentMetadatas" :key="i" :value="i" @click="openFile(item.name)">
                {{ item.name }}
              </t-dropdown-item>
              <t-dropdown-item v-if="recentMetadatas.length > 0" :value="-1" @click="showFileListDialog">
                {{ $t('更多...') }}
              </t-dropdown-item>
              <t-dropdown-item v-else :value="-1" :disabled="true">
                {{ $t('暂无文件') }}
              </t-dropdown-item>
            </t-dropdown-menu>
          </t-dropdown-item>
          <t-dropdown-item divider="true">
            <a @click="openLocalFile">{{ $t('打开本地文件') }}</a>
          </t-dropdown-item>
          <t-dropdown-item>
            <a @click="save">{{ $t('保存') }}</a>
          </t-dropdown-item>
          <t-dropdown-item divider="true">
            <a @click="saveas">{{ $t('另存为...') }}</a>
          </t-dropdown-item>
          <t-dropdown-item>
            <a @click="download">{{ $t('下载文件') }}</a>
          </t-dropdown-item>
          <t-dropdown-item>
            <a @click="downloadPng">{{ $t('导出为PNG') }}</a>
          </t-dropdown-item>
          <t-dropdown-item divider="true">
            <a @click="saveRemote">{{ $t('保存到服务端') }}</a>
          </t-dropdown-item>
          <t-dropdown-item>
            <a @click="releaseRemote">{{ $t('发布当前版本') }}</a>
          </t-dropdown-item>
        </t-dropdown-menu>
      </t-dropdown>
      <t-dropdown :minColumnWidth="180" :maxHeight="500">
        <a> {{ $t('编辑') }} </a>
        <t-dropdown-menu>
          <t-dropdown-item>
            <a @click="undo">
              <div class="flex">{{ $t('撤销') }} <span class="flex-grow"></span> Ctrl + Z</div>
            </a>
          </t-dropdown-item>
          <t-dropdown-item divider="true">
            <a @click="redo">
              <div class="flex">{{ $t('重做') }} <span class="flex-grow"></span> Ctrl + Y</div>
            </a>
          </t-dropdown-item>
          <t-dropdown-item>
            <a @click="cut">
              <div class="flex">{{ $t('剪切') }} <span class="flex-grow"></span> Ctrl + X</div>
            </a>
          </t-dropdown-item>
          <t-dropdown-item>
            <a @click="copy">
              <div class="flex">{{ $t('复制') }} <span class="flex-grow"></span> Ctrl + C</div>
            </a>
          </t-dropdown-item>
          <t-dropdown-item divider="true">
            <a @click="paste">
              <div class="flex">{{ $t('粘贴') }} <span class="flex-grow"></span> Ctrl + V</div>
            </a>
          </t-dropdown-item>
          <t-dropdown-item>
            <a @click="selectAll">
              <div class="flex">{{ $t('全选') }} <span class="flex-grow"></span> Ctrl + A</div>
            </a>
          </t-dropdown-item>
          <t-dropdown-item>
            <a @click="del">
              <div class="flex">{{ $t('删除') }} <span class="flex-grow"></span> DELETE</div>
            </a>
          </t-dropdown-item>
        </t-dropdown-menu>
      </t-dropdown>
      <t-dropdown :minColumnWidth="180" :maxHeight="500">
        <a> {{ $t('工具') }} </a>
        <t-dropdown-menu>
          <t-dropdown-item>
            <a @click="fitWindowSize">{{ $t('窗口大小') }}</a>
          </t-dropdown-item>
          <t-dropdown-item>
            <a @click="scaleUp">{{ $t('放大') }}</a>
          </t-dropdown-item>
          <t-dropdown-item>
            <a @click="scaleDown">{{ $t('缩小') }}</a>
          </t-dropdown-item>
          <t-dropdown-item divider="true">
            <a @click="resetView">100%{{ $t('视图') }}</a>
          </t-dropdown-item>
          <t-dropdown-item>
            <a @click="toggleMiniMap">
              <div class="flex middle">
                {{ $t('小地图') }} <span class="flex-grow"></span>
                <check-icon v-show="minimap" />
              </div>
            </a>
          </t-dropdown-item>
          <t-dropdown-item>
            <a @click="toggleAutoAnchor">
              <div class="flex middle">
                {{ $t('鼠标移入显示锚点') }} <span class="flex-grow"></span>
                <check-icon v-show="autoAnchor" />
              </div>
            </a>
          </t-dropdown-item>

          <t-dropdown-item>
            <a @click="toggleEditAnchor">
              <div class="flex middle">
                {{ $t('编辑锚点') }} <span class="flex-grow"></span>
                <check-icon v-show="editAnchor" />
              </div>
            </a>
          </t-dropdown-item>
        </t-dropdown-menu>
      </t-dropdown>
      <t-dropdown :minColumnWidth="180" :maxHeight="500">
        <a> {{ $t('帮助') }} </a>
        <t-dropdown-menu>
          <t-dropdown-item>
            <a @click="shortcutsVisible = true">{{ $t('快捷键') }}</a>
          </t-dropdown-item>
          <t-dropdown-item>
            <a href="https://github.com/le5le-com/meta2d.js" target="_blank" rel="noopener">
              {{ $t('Meta2d.js 开源仓库') }}
            </a>
          </t-dropdown-item>
          <t-dropdown-item divider="true">
            <a @click="aboutVisible = true">{{ $t('关于') }}</a>
          </t-dropdown-item>
        </t-dropdown-menu>
      </t-dropdown>
    </div>

    <input v-model="filename" @change="onInputFilename($event)" />

    <div class="flex middle" style="justify-content: end">
      <t-dropdown :minColumnWidth="180" :maxHeight="500">
        <a style="margin-right: 0"> <Translate1Icon size="18" /></a>
        <t-dropdown-menu>
          <t-dropdown-item v-for="item in languages">
            <div @click="changeLanguage(item.value)">{{ item.name }}</div>
          </t-dropdown-item>
        </t-dropdown-menu>
      </t-dropdown>
      <a class="app mr-12" data-testid="account-btn" @click="onAccountClick">
        <span v-if="currentUser">👤 {{ currentUser.username }}（{{ ROLE_LABEL[currentUser.role] }}）</span>
        <span v-else>👤 {{ $t('登录') }}</span>
      </a>
      <a class="app mr-12" @click="aboutVisible = true">
        <InfoCircleIcon />
        {{ $t('关于') }}
      </a>
    </div>
  </div>
  <t-dialog v-model:visible="fileListDialogVisible" :title="$t('打开文件')" :footer="false" width="600px">
    <div class="file-list">
      <div v-for="(item, i) in currentPageMetadata" :key="i" class="file-item" @click="open(currentPageFiles[i]?.data)">
        <img :src="thumbnailUrls.get(item.name) || `${baseUrl}brand-logo.svg`" alt="file" class="file-thumbnail" />
        <div class="file-item-info">
          <span>{{ item.name }}</span>
          <span class="file-item-time">
            {{ new Date(item.updateTime).toLocaleDateString() }}<br />{{
              new Date(item.updateTime).toLocaleTimeString()
            }}
          </span>
        </div>
        <t-button theme="danger" size="small" variant="text" class="delete-button" @click.stop="delFile(item.name)">
          <template #icon><DeleteIcon /></template>
        </t-button>
      </div>
    </div>
    <div v-if="currentPageFiles.length === 0" class="empty-tip">
      {{ $t('暂无文件') }}
      <div class="empty-tip-action">
        <t-button size="small" theme="primary" variant="outline" @click="loadSampleDrawing">
          {{ $t('载入换热站示例') }}
        </t-button>
      </div>
    </div>
    <t-pagination
      v-model="pageConfig.current"
      :total="fileMetadatas.length"
      :page-size="pageConfig.pageSize"
      :show-jumper="false"
      :show-sizer="true"
      :page-size-options="[12, 24, 48, 96]"
      @page-size-change="pageConfig.pageSize = $event"
      style="margin-top: 16px; justify-content: center"
    />
  </t-dialog>

  <t-dialog v-model:visible="aboutVisible" :header="$t('关于')" :footer="false" width="560px">
    <div class="about">
      <div class="about-head">
        <BrandLogo :size="44" />
        <div>
          <div class="about-name">{{ BRAND.name }}</div>
          <div class="about-ver">v{{ appVersion }} · {{ appBuild }}<template v-if="BRAND.company"> · {{ BRAND.company }}</template></div>
        </div>
      </div>
      <p class="about-desc">
        面向工业现场的 2D 组态与数据绑定设计器：绘制工艺流程画面，绑定实时数据源（MQTT / WebSocket / HTTP / SSE / SQL）与条件告警规则，发布后在运行态监视。
      </p>
      <div class="about-block">
        <div class="about-title">开源归属与许可</div>
        <p>
          本产品基于
          <a :href="UPSTREAM.url" target="_blank" rel="noopener">{{ UPSTREAM.name }}</a>
          （{{ UPSTREAM.license }} License，{{ UPSTREAM.copyright }}）二次开发，并遵循其许可要求保留原始版权声明与许可文本。上游完整许可见仓库根目录
          <code>LICENSE</code>，前端运行依赖许可清单见 <code>THIRD-PARTY-NOTICES.md</code>。
        </p>
      </div>
      <div class="about-block" v-if="BRAND.url">
        <div class="about-title">官方网站</div>
        <p><a :href="BRAND.url" target="_blank" rel="noopener">{{ BRAND.url }}</a></p>
      </div>
    </div>
  </t-dialog>

  <t-dialog v-model:visible="shortcutsVisible" :header="$t('快捷键')" :footer="false" width="560px">
    <div class="shortcut-dialog">
      <div class="about-block">
        <div class="about-title">文件与运行</div>
        <div v-for="item in shortcutGroups.file" :key="item.keys" class="shortcut-row">
          <span>{{ $t(item.label) }}</span>
          <span class="shortcut-keys">
            <template v-for="(k, ki) in item.keys.split(' + ')" :key="k">
              <span v-if="ki > 0" class="shortcut-plus">+</span>
              <kbd>{{ k }}</kbd>
            </template>
          </span>
        </div>
      </div>
      <div class="about-block">
        <div class="about-title">编辑</div>
        <div v-for="item in shortcutGroups.edit" :key="item.keys" class="shortcut-row">
          <span>{{ $t(item.label) }}</span>
          <span class="shortcut-keys">
            <template v-for="(k, ki) in item.keys.split(' + ')" :key="k">
              <span v-if="ki > 0" class="shortcut-plus">+</span>
              <kbd>{{ k }}</kbd>
            </template>
          </span>
        </div>
      </div>
    </div>
  </t-dialog>

  <!-- 保存冲突（0.7.0-β2 M3）：409 响应带 serverVersion + 差异摘要 -->
  <t-dialog
    v-model:visible="conflict.visible"
    header="保存冲突"
    :footer="false"
    :close-on-overlay-click="false"
    width="520px"
  >
    <div class="conflict-body" data-testid="conflict-dialog">
      <p class="conflict-lead">
        该图纸在服务端已更新到 <b data-testid="conflict-server-version">v{{ conflict.serverVersion }}</b>，你基于
        <b>v{{ conflict.baseVersion }}</b> 的保存被拒绝，当前改动尚未写入。
      </p>
      <div v-if="conflict.diff" class="conflict-diff" data-testid="conflict-diff">
        <div class="conflict-diff-title">服务端在你基于的 v{{ conflict.baseVersion }} 之后有以下改动：</div>
        <div>图元：新增 {{ conflict.diff.nodes.added }}，修改 {{ conflict.diff.nodes.modified }}，删除 {{ conflict.diff.nodes.removed }}</div>
        <div>连线：新增 {{ conflict.diff.lines.added }}，修改 {{ conflict.diff.lines.modified }}，删除 {{ conflict.diff.lines.removed }}</div>
      </div>
      <div class="conflict-actions">
        <t-button
          variant="outline"
          :loading="conflict.busy === 'reload'"
          data-testid="conflict-reload"
          @click="onConflictReload"
        >
          拉取最新（放弃我的改动）
        </t-button>
        <t-button
          theme="danger"
          :loading="conflict.busy === 'overwrite'"
          data-testid="conflict-overwrite"
          @click="onConflictOverwrite"
        >
          以我的版本覆盖
        </t-button>
      </div>
      <div class="conflict-hint">
        「以我的版本覆盖」将丢弃服务端 v{{ conflict.serverVersion }} 相对 v{{ conflict.baseVersion }} 的上述改动，以你的版本生成新版本并写入审计（drawing.save.overwrite）。
      </div>
    </div>
  </t-dialog>
</template>

<script lang="ts" setup>
import { onMounted, onBeforeUnmount, ref, computed, reactive, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRouter, useRoute } from 'vue-router';
import { CheckIcon, Translate1Icon, InfoCircleIcon } from 'tdesign-icons-vue-next';
import { MessagePlugin } from 'tdesign-vue-next';
import { Meta2d, FitViewOrigin, AnchorMode, RuleStyle } from '@meta2d/core';
import { dataUpgrade } from '@meta2d/data-upgrade';
import saveAs from 'file-saver';
import { DeleteIcon } from 'tdesign-icons-vue-next';
import { addFile, existFile, getFile, listFile, updateFile, deleteFile, getMetadata } from '../../services/storage';
import {
  createRemoteDrawing,
  updateRemoteDrawing,
  releaseRemoteDrawing,
  saveRemoteCredentials,
  loadDrawingWithCredentials,
  type DrawingDiffSummary,
} from '../../services/storage/remote';
import { currentUser, ROLE_LABEL, openAccountDialog, openLoginDialog } from '../../services/auth';
import { sanitizeDrawing, extractCredentials } from '../../services/sanitize';
import { editLockState, acquireFor, releaseFor, takeoverFor, canTakeover } from '../../services/editLock';
import { readFile } from '../../services/file';
import { useSelection, SelectionMode } from './services/selections';
import { emitter } from './services/emitter';
import { createHeatStationDrawing, SAMPLE_DRAWING_NAME } from './services/sampleDrawing';
import BrandLogo from '../../components/BrandLogo.vue';
import { BRAND, UPSTREAM } from '../../brand';
const appVersion = __APP_VERSION__;
const appBuild = __APP_BUILD__;
const baseUrl = import.meta.env.BASE_URL;
const aboutVisible = ref(false);
const shortcutsVisible = ref(false);

/** 顶栏账户入口：未登录 → 登录弹窗；已登录 → 账户弹窗（改密 / 用户管理） */
const onAccountClick = () => {
  if (currentUser.value) openAccountDialog();
  else openLoginDialog();
};

// ---- 保存冲突状态（0.7.0-β2 M3）----
const conflict = reactive({
  visible: false,
  serverVersion: 0,
  baseVersion: 0,
  diff: null as DrawingDiffSummary | null,
  busy: '' as '' | 'reload' | 'overwrite',
});
/** 冲突弹窗待决策的本地改动（覆盖 / 拉取时使用） */
let pendingConflict: { id: string; data: any; raw: any; removed: any[]; version?: number } | null = null;
const shortcutGroups = {
  file: [
    { label: '保存', keys: 'Ctrl + S' },
    { label: '另存为', keys: 'Ctrl + Shift + S' },
    { label: '打开文件', keys: 'Ctrl + O' },
    { label: '运行（预览）', keys: 'Ctrl + Alt + Enter' },
    { label: '下载文件', keys: 'Ctrl + Shift + E' },
  ],
  edit: [
    { label: '撤销', keys: 'Ctrl + Z' },
    { label: '重做', keys: 'Ctrl + Y' },
    { label: '剪切', keys: 'Ctrl + X' },
    { label: '复制', keys: 'Ctrl + C' },
    { label: '粘贴', keys: 'Ctrl + V' },
    { label: '全选', keys: 'Ctrl + A' },
    { label: '删除', keys: 'Delete' },
    { label: '搜索图元', keys: 'Ctrl + F' },
    { label: '重命名图元', keys: 'Ctrl + R' },
    { label: '格式刷', keys: 'Ctrl + Shift + C' },
    { label: '展开全部图层', keys: 'Alt + L' },
  ],
};
const { selections } = useSelection();

const router = useRouter();
const route = useRoute();

const { locale, t } = useI18n();
const languages = [
  {
    name: '简体中文',
    value: 'zh',
  },
  {
    name: '繁体中文',
    value: 'zh_CHT',
  },
  {
    name: 'English',
    value: 'en',
  },
];

const autoAnchor = ref(false);
const editAnchor = ref(false);
const minimap = ref(false);

let meta2d: Meta2d;

onMounted(async () => {
  fileMetadatas.value = await getMetadata();
  const timer = setInterval(() => {
    meta2d = document.querySelector('le5le-meta2d') as Meta2d;
    if (meta2d) {
      clearInterval(timer);

      if (route.query.drawingId) {
        openRemoteDrawing(route.query.drawingId as string);
        acquireFor(route.query.drawingId as string).catch(() => {});
      } else if (route.query.name) {
        openFile(route.query.name as string);
      }
    }
  }, 50);

  // 页面卸载尽力释放锁（服务端 TTL 兜底）
  window.addEventListener('beforeunload', onBeforeUnload);

  emitter.on('new', newFile);
  emitter.on('save', save);
  emitter.on('undo', undo);
  emitter.on('redo', redo);
  emitter.on('resetView', resetView);
  emitter.on('openFile', showFileListDialog);
  emitter.on('downloadJson', download);
  emitter.on('saveas', saveas);
});

const lockedDrawingId = () => route.query.drawingId as string | undefined;
const onBeforeUnload = () => {
  const id = lockedDrawingId();
  if (id) releaseFor(id, true);
};

onBeforeUnmount(() => {
  window.removeEventListener('beforeunload', onBeforeUnload);
  const id = lockedDrawingId();
  if (id) releaseFor(id).catch(() => {});
  thumbnailUrls.value.forEach((url) => {
    URL.revokeObjectURL(url);
  });
  thumbnailUrls.value.clear();
});

/** 他人持锁时软只读：禁止保存/发布（防覆盖写由 baseVersion 乐观锁兜底） */
const lockedByOther = () => editLockState.value.state === 'other';
const onTakeover = async () => {
  const id = lockedDrawingId();
  if (!id) return;
  const ok = await takeoverFor(id);
  if (ok) MessagePlugin.success('已接管编辑锁');
  else MessagePlugin.error('接管失败：锁状态已变化，请刷新后重试');
};

const open = (text: string, local = false) => {
  if (!text) {
    MessagePlugin.error(t('文件内容为空'));
    return;
  }
  let data: any;
  try {
    data = JSON.parse(text);
    if (!data) {
      return;
    }
    filename.value = data.name || '未命名文件';
    if (data.version < '2.0.0') {
      dataUpgrade(data);
    }
  } catch (err) {
    MessagePlugin.error(t('打开文件错误：') + err.toString());
    return;
  }

  if (!meta2d) {
    MessagePlugin.error(t('编辑器还未加载'));
    return;
  }

  meta2d.open(data);
  selections.mode = SelectionMode.File;
  emitter.emit('open', data);

  router.replace({
    path: route.path,
    query: {
      name: local ? undefined : encodeURIComponent(filename.value),
    },
  });
};

const fileMetadatas = ref<any>([]); // 所有文件元数据 文件名和更新时间
const recentMetadatas = computed(() => {
  return fileMetadatas.value.slice(0, 10);
});
const currentPageMetadata = computed(() => {
  return fileMetadatas.value.slice(
    (pageConfig.current - 1) * pageConfig.pageSize,
    pageConfig.current * pageConfig.pageSize
  );
});
const currentPageFiles = ref<any[]>([]);
const fileListDialogVisible = ref(false); // 文件列表对话框是否显示
const pageConfig = reactive({
  current: 1,
  pageSize: 12,
});

const filename = ref('未命名文件');
const thumbnailUrls = ref<Map<string, string>>(new Map()); // 缓存缩略图的 Object URL

const showFileListDialog = () => {
  fileListDialogVisible.value = true;
};

const newFile = () => {
  router.replace({ path: route.path, query: {} });
  filename.value = '未命名文件';
  const meta2d = document.querySelector('le5le-meta2d') as Meta2d;
  if (!meta2d) {
    MessagePlugin.error(t('编辑器还未加载'));
    return;
  }

  meta2d.open({ name: filename.value, rule: { enable: true, style: RuleStyle.Simple } } as any);
  selections.mode = SelectionMode.File;

  router.replace({
    path: route.path,
    query: {},
  });
};

/** 一键载入内置换热站工艺示例（含 MQTT 数据源、点位、绑定与触发器，不覆盖已保存文件） */
const loadSampleDrawing = () => {
  const editor = document.querySelector('le5le-meta2d') as Meta2d | null;
  if (!editor) {
    MessagePlugin.error(t('编辑器还未加载'));
    return;
  }
  open(JSON.stringify(createHeatStationDrawing()), true);
  setTimeout(() => editor.fitView(true, 10), 0);
  MessagePlugin.success(
    t(`已载入「${SAMPLE_DRAWING_NAME}」：在「画布 → 数据」修改 MQTT 地址后重新打开图纸并切换运行模式即可联动`)
  );
};

const openFile = async (name: string) => {
  const text = await getFile(decodeURIComponent(name));
  open(text);
};

const openLocalFile = () => {
  const input = document.createElement('input');
  input.type = 'file';
  input.onchange = async (event) => {
    const elem = event.target as HTMLInputElement;
    if (elem.files && elem.files[0]) {
      const text = await readFile(elem.files[0]);
      open(text, true);
    }
  };
  input.click();
};

const delFile = async (name: string) => {
  deletaThumbnailUrl(name);
  await deleteFile(name);
  fileMetadatas.value = await getMetadata();
};

/** 凭据存入独立凭据库（图纸 JSON 不携带明文） */
const syncCredentials = async (drawingId: string, raw: any) => {
  const creds = extractCredentials(raw);
  await Promise.all(
    Object.entries(creds).map(([dsId, c]) => saveRemoteCredentials(drawingId, dsId, c))
  );
};

const save = async () => {
  const raw = meta2d.getData() as any;
  const { data, removed } = sanitizeDrawing(raw);
  data.name = filename.value;
  if (route.query.drawingId && removed.length) {
    try { await syncCredentials(route.query.drawingId as string, raw); } catch { /* 凭据同步失败不阻断本地保存 */ }
  }
  const thumbnail = await generateThumbnail();

  let err: string | void;
  if (route.query.name) {
    const oldName = decodeURIComponent(route.query.name as string);
    deletaThumbnailUrl(oldName);
    err = await updateFile(filename.value, JSON.stringify(data), oldName, thumbnail);
  } else {
    err = await addFile(filename.value, JSON.stringify(data), false, thumbnail);
  }

  if (err) {
    MessagePlugin.error(err);
    return;
  }

  router.replace({
    path: route.path,
    query: {
      name: encodeURIComponent(filename.value),
    },
  });

  fileMetadatas.value = await getMetadata();

  MessagePlugin.success(t('保存成功'));
};

const saveas = async () => {
  let name = filename.value;
  if (await existFile(name)) {
    name = filename.value + '（副本）';
    if (await existFile(name)) {
      MessagePlugin.error('存在同名文件：' + name);
      return;
    }
  }
  const { data } = sanitizeDrawing(meta2d.getData() as any);
  data.name = name;

  const thumbnail = await generateThumbnail();
  const err = await addFile(name, JSON.stringify(data), false, thumbnail);
  if (err) {
    MessagePlugin.error(err);
    return;
  }

  filename.value = name;
  router.replace({
    path: route.path,
    query: {
      name: encodeURIComponent(filename.value),
    },
  });

  fileMetadatas.value = await getMetadata();

  MessagePlugin.success(t('保存成功'));
};

watch(currentPageMetadata, async () => {
  currentPageFiles.value = await listFile(currentPageMetadata.value);
  getThumbnailUrl();
});

const deletaThumbnailUrl = (name: string) => {
  const url = thumbnailUrls.value.get(name);
  if (url) {
    URL.revokeObjectURL(url);
    thumbnailUrls.value.delete(name);
  }
};

const getThumbnailUrl = () => {
  currentPageFiles.value.forEach((item: any, index: number) => {
    if (!item || !item.thumbnail) {
      return `${baseUrl}brand-logo.svg`;
    }
    const name = currentPageMetadata.value[index].name;
    if (thumbnailUrls.value.has(name)) {
      return thumbnailUrls.value.get(name)!;
    }
    const url = URL.createObjectURL(item.thumbnail);
    thumbnailUrls.value.set(name, url);
  });
};

const generateThumbnail = (): Promise<Blob | null> => {
  return new Promise((resolve) => {
    if (!meta2d) {
      resolve(null);
      return;
    }

    meta2d.toPng(
      {
        maxWidth: 200,
        padding: 2,
      },
      (buffer: ArrayBuffer) => {
        if (buffer) {
          const blob = new Blob([buffer], { type: 'image/png' });
          resolve(blob);
        } else {
          resolve(null);
        }
      }
    );
  });
};

const download = () => {
  const { data, removed } = sanitizeDrawing(meta2d.getData() as any);

  saveAs(
    new Blob([JSON.stringify(data)], {
      type: 'text/plain;charset=utf-8',
    }),
    `${filename.value || data.name || 'meta2d'}.json`
  );
  if (removed.length) {
    MessagePlugin.success(`已导出脱敏图纸（移除 ${removed.length} 处连接凭据）`);
  } else {
    MessagePlugin.success(t('下载成功'));
  }
};

/** 保存成功后的统一收尾：同步凭据、刷新路由版本、提示 */
const finishRemoteSave = async (res: any, raw: any, removed: any[], overwritten = false) => {
  await syncCredentials(res.id, raw);
  await router.replace({
    path: route.path,
    query: { drawingId: res.id, version: String(res.version) },
  });
  const pruned = res.prunedCredentials?.length ? `，已清理 ${res.prunedCredentials.length} 项失效凭据` : '';
  const over = overwritten && res.overwrittenVersion !== undefined ? `（已覆盖服务端 v${res.overwrittenVersion}）` : '';
  MessagePlugin.success(
    `已保存到服务端 v${res.version}${over}${removed.length ? `，凭据已独立存储（脱敏 ${removed.length} 处）` : ''}${pruned}`
  );
};

/** 保存到后端图纸库，凭据分离到独立凭据库 */
const saveRemote = async () => {
  if (!meta2d) {
    MessagePlugin.error(t('编辑器还未加载'));
    return;
  }
  if (lockedByOther()) {
    MessagePlugin.warning(`他人正在编辑（${editLockState.value.lock?.holder || ''}），保存已禁用；如需编辑请协调或由管理员接管`);
    return;
  }
  const raw = meta2d.getData() as any;
  const { data, removed } = sanitizeDrawing(raw);
  data.name = filename.value;
  try {
    const id = route.query.drawingId as string | undefined;
    const version = route.query.version ? Number(route.query.version) : undefined;
    const res = id
      ? await updateRemoteDrawing(id, data, version)
      : await createRemoteDrawing(filename.value, data);
    await finishRemoteSave(res, raw, removed);
  } catch (err: any) {
    // 0.7.0-β2 M3：baseVersion 过期（409）→ 弹出冲突决策（拉取最新 / 以我的版本覆盖）
    const id = route.query.drawingId as string | undefined;
    if (err?.status === 409 && id && err?.body?.serverVersion !== undefined) {
      pendingConflict = { id, data, raw, removed, version: route.query.version ? Number(route.query.version) : undefined };
      conflict.serverVersion = Number(err.body.serverVersion);
      conflict.baseVersion = Number(err.body.baseVersion ?? pendingConflict.version ?? 0);
      conflict.diff = (err.body.diff as DrawingDiffSummary) || null;
      conflict.visible = true;
      return;
    }
    MessagePlugin.error('服务端保存失败：' + err.message);
  }
};

/** 冲突处置一：拉取服务端最新版本，放弃本地未保存改动 */
const onConflictReload = async () => {
  const pending = pendingConflict;
  if (!pending || conflict.busy) return;
  conflict.busy = 'reload';
  try {
    conflict.visible = false;
    pendingConflict = null;
    await openRemoteDrawing(pending.id);
    MessagePlugin.success('已拉取服务端最新版本，本地未保存改动已放弃');
  } finally {
    conflict.busy = '';
  }
};

/** 冲突处置二：以我的版本强制覆盖（服务端写 drawing.save.overwrite 审计） */
const onConflictOverwrite = async () => {
  const pending = pendingConflict;
  if (!pending || conflict.busy) return;
  conflict.busy = 'overwrite';
  try {
    const res = await updateRemoteDrawing(pending.id, pending.data, pending.version, '', { force: true });
    conflict.visible = false;
    pendingConflict = null;
    await finishRemoteSave(res, pending.raw, pending.removed, true);
  } catch (err: any) {
    MessagePlugin.error('覆盖保存失败：' + err.message);
  } finally {
    conflict.busy = '';
  }
};

/** 发布当前服务端版本（运行页按 release=1 加载） */
const releaseRemote = async () => {
  if (lockedByOther()) {
    MessagePlugin.warning(`他人正在编辑（${editLockState.value.lock?.holder || ''}），发布已禁用`);
    return;
  }
  const id = route.query.drawingId as string | undefined;
  if (!id) {
    MessagePlugin.warning('请先执行「保存到服务端」');
    return;
  }
  try {
    const res = await releaseRemoteDrawing(id);
    const pruned = res.prunedCredentials?.length ? `，已清理 ${res.prunedCredentials.length} 项失效凭据` : '';
    MessagePlugin.success(`已发布 v${res.releaseVersion} 为运行版本${pruned}`);
  } catch (err: any) {
    MessagePlugin.error('发布失败：' + err.message);
  }
};

/** 从服务端加载图纸并注入内存凭据 */
const openRemoteDrawing = async (id: string) => {
  try {
    const rec = await loadDrawingWithCredentials(id, {
      release: route.query.release === '1',
    });
    filename.value = rec.name;
    open(JSON.stringify(rec.data), true);
    await router.replace({
      path: route.path,
      query: {
        drawingId: rec.id,
        version: String(rec.version),
        ...(route.query.release ? { release: route.query.release } : {}),
      },
    });
  } catch (err: any) {
    MessagePlugin.error('加载服务端图纸失败：' + err.message);
  }
};

const downloadPng = () => {
  meta2d.toPng();
};

const undo = () => {
  meta2d.undo();
};

const redo = () => {
  meta2d.redo();
};

const cut = async () => {
  if (!meta2d.activePens || !meta2d.activePens.length) {
    MessagePlugin.warning(t('请先选择要剪切的图元'));
    return;
  }
  meta2d.onCut();
};

const copy = async () => {
  if (!meta2d.activePens || !meta2d.activePens.length) {
    MessagePlugin.warning(t('请先选择要复制的图元'));
    return;
  }
  meta2d.onCopy();
};

const paste = async () => {
  meta2d.onPaste();
};

const selectAll = () => {
  meta2d.topElement.dispatchEvent(new KeyboardEvent('keydown', {
    key: 'a',
    code: 'A',
    ctrlKey: true,
  }));
};

const del = async () => {
  if (!meta2d.activePens || !meta2d.activePens.length) {
    MessagePlugin.warning(t('请先选择要删除的对象'));
    return;
  }
  await meta2d.deletePens(meta2d.activePens);
};

const fitWindowSize = () => {
  meta2d.fitView(true, 10);
};

const scaleUp = () => {
  meta2d.scale(meta2d.data.scale + 0.1);
};

const scaleDown = () => {
  meta2d.scale(meta2d.data.scale - 0.1);
};

const resetView = () => {
  meta2d.fitView(1, 10, FitViewOrigin.Left);
};

const toggleMiniMap = () => {
  minimap.value = !minimap.value;
};

const toggleAutoAnchor = () => {
  autoAnchor.value = !autoAnchor.value;
  meta2d.setOptions({ anchorMode: autoAnchor.value ? AnchorMode.Hover : AnchorMode.Hidden });
};

const toggleEditAnchor = () => {
  editAnchor.value = !editAnchor.value;
};

const onInputFilename = (event: Event) => {
  const target = event.target as HTMLInputElement;
  filename.value = target.value;
};

function changeLanguage(v) {
  locale.value = v;
  localStorage.setItem('i18n', v);
}
</script>
<style lang="postcss" scoped>
.lock-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 6px 16px;
  background: var(--color-warning-bg, #fff7e6);
  border-bottom: 1px solid var(--color-warning-border, #ffd591);
  color: var(--color-warning, #d46b08);
  font-size: 12px;
  line-height: 1.5;
  .lock-text {
    flex: 1;
  }
}
.conflict-body {
  display: flex;
  flex-direction: column;
  gap: 12px;
  font-size: 13px;
}
.conflict-lead {
  margin: 0;
  line-height: 1.6;
}
.conflict-diff {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 8px 12px;
  border-radius: 4px;
  background: var(--td-bg-color-secondarycontainer, #f3f3f3);
  font-size: 13px;
  line-height: 1.6;
}
.conflict-diff-title {
  color: var(--td-text-color-secondary, #666);
  font-size: 12px;
}
.conflict-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}
.conflict-hint {
  color: var(--td-text-color-placeholder, #999);
  font-size: 12px;
  line-height: 1.5;
}
.app-header {
  display: grid;
  grid-template-columns: 1fr 2fr 1fr;
  height: 40px;
  border-bottom: 1px solid var(--color-border);
  position: relative;
  z-index: 2;

  .logo {
    display: flex;
    padding: 0 16px;
    align-items: center;
    font-size: 15px;
    font-weight: 500;
    margin-top: -2px;
    white-space: nowrap;
    img {
      height: 22px;
      margin-right: 6px;
    }
  }

  a {
    display: flex;
    height: 40px;
    padding: 0 10px;
    align-items: center;
    color: var(--color);
    text-decoration: none;
    white-space: nowrap;

    &:hover {
      color: var(--color-primary);
    }

    svg {
      font-size: 15px;
      margin: 2px 4px 0 0;
    }

    &.active {
      background-color: var(--color-primary);
      color: #ffffff;
    }
  }

  input {
    font-size: 14px;
    flex: 1 1 0;
    min-width: 100px;
    background: none;
    outline: none;
    border: none;
    text-align: center;
    color: var(--color-title);
  }

  .app {
    background-color: var(--color-primary);
    color: #ffffff !important;
    height: 30px;
    border-radius: 5px;
    &:hover {
      background-color: var(--color-primary-hover);
    }
  }
}
.file-list {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  grid-auto-rows: min-content;
  gap: 10px;
  height: 50vh;
  overflow: auto;
  .file-item {
    padding: 10px;
    border: 1px solid var(--color-border);
    border-radius: 5px;
    cursor: pointer;
    position: relative;
    .file-thumbnail {
      width: 100%;
      height: 150px;
      object-fit: contain;
      margin-bottom: 8px;
      border-radius: 5px;
    }
    &-info {
      display: flex;
      justify-content: space-between;
      gap: 5px;
      font-size: 12px;
      span:first-child {
        width: 80px;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .file-item-time {
        text-align: center;
      }
    }
  }
  .delete-button {
    position: absolute;
    right: 10px;
    top: 10px;
  }
}
.empty-tip {
  height: 20vh;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 12px;
  color: var(--color-gray);
}
.empty-tip-action {
  display: flex;
  justify-content: center;
}
.shortcut-dialog {
  font-size: 13px;
  line-height: 1.7;
  color: var(--color-darkgray, #333);
  .about-block {
    margin-top: 12px;
  }
  .about-title {
    font-weight: 600;
    margin-bottom: 6px;
  }
  .shortcut-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 5px 0;
    border-bottom: 1px solid rgba(128, 128, 128, 0.12);
  }
  kbd {
    display: inline-block;
    min-width: 24px;
    padding: 1px 7px;
    margin-left: 4px;
    border: 1px solid rgba(128, 128, 128, 0.35);
    border-bottom-width: 2px;
    border-radius: 4px;
    background: #f5f7fa;
    font-family: inherit;
    font-size: 12px;
    text-align: center;
    color: var(--color-darkgray, #333);
  }
  .shortcut-keys {
    display: inline-flex;
    align-items: center;
    gap: 4px;
  }
  .shortcut-plus {
    color: var(--color-gray, #888);
    font-size: 12px;
  }
}
.about {
  font-size: 13px;
  line-height: 1.7;
  color: var(--color-darkgray, #333);
  .about-head {
    display: flex;
    gap: 12px;
    align-items: center;
    margin-bottom: 12px;
  }
  .about-name {
    font-size: 16px;
    font-weight: 600;
  }
  .about-ver {
    font-size: 12px;
    color: var(--color-gray, #888);
  }
  .about-desc {
    margin: 0 0 12px;
  }
  .about-block {
    margin-top: 12px;
  }
  .about-title {
    font-weight: 600;
    margin-bottom: 4px;
  }
  p {
    margin: 0;
  }
  code {
    background: #f3f5f8;
    padding: 1px 5px;
    border-radius: 3px;
    font-size: 12px;
  }
  a {
    color: #2f6bff;
  }
}
</style>
