<template>
  <div class="preview">
    <le5le-meta2d></le5le-meta2d>
    <LinkHud />
    <ReleaseBadge />
    <AlarmBar :drawing-id="currentDrawingId" />
    <TrendDialog :drawing-id="currentDrawingId" />
  </div>
</template>

<script lang="ts" setup>
import { onBeforeUnmount, onMounted, ref } from 'vue';
import { useRoute } from 'vue-router';
import { createMeta2d, Meta2d, Mode } from '@meta2d/core';
import { getFile } from '../../services/storage';
import { loadDrawingWithCredentials } from '../../services/storage/remote';
import { startLinkMonitor, stopLinkMonitor } from '../../services/linkMonitor';
import { startAlarmEngine, stopAlarmEngine } from '../../services/alarmEngine';
import { startHistoryRecorder, stopHistoryRecorder } from '../../services/historyRecorder';
import { startSymbolState, stopSymbolState } from '../../services/symbolState';
import {
  clampPollMs,
  startReleaseWatch,
  stopReleaseWatch,
} from '../../services/releaseWatcher';
import { hotSwapDrawing } from '../../services/hotSwap';
import LinkHud from './components/LinkHud.vue';
import ReleaseBadge from './components/ReleaseBadge.vue';
import AlarmBar from './components/AlarmBar.vue';
import TrendDialog from './components/TrendDialog.vue';
import { MessagePlugin } from 'tdesign-vue-next';
import { useI18n } from 'vue-i18n';

const { t } = useI18n();
const route = useRoute();

let meta2d: Meta2d;
/** 当前图纸 id（后端模式），供报警/趋势组件查询历史 */
const currentDrawingId = ref<string | null>(null);

const npmUrl = (pkg: string): string => {
  // 开发阶段：映射到源码
  if (import.meta.env.DEV) {
    pkg = pkg.replaceAll('@meta2d/', '');
    return `${import.meta.env.BASE_URL}npm/${pkg}/index.ts`;
  }

  // 生产阶段：单独编译打包到dist/npm目录下
  return `${import.meta.env.BASE_URL}npm/${'@meta2d/echarts'.replace(/\//g, '_')}.js`;
};

/** 热更新轮询间隔：URL ?poll=ms（便于联调/测试）优先，其次构建期 VITE_RELEASE_POLL_MS，默认 5000ms */
function resolvePollMs(): number {
  const fromQuery = route.query.poll;
  const fromEnv = (import.meta as any).env?.VITE_RELEASE_POLL_MS;
  return clampPollMs(fromQuery !== undefined ? fromQuery : fromEnv);
}

onMounted(async () => {
  createMeta2d();

  meta2d = document.querySelector('le5le-meta2d') as Meta2d;
  meta2d.setMode(Mode.Run); // 预览模式使用运行模式
  meta2d.setOptions({ rule: { enable: false } }); // 预览模式不显示标尺
  meta2d.register(npmUrl('@meta2d/echarts'));

  // 优先从后端图纸库加载已发布版本（?drawingId=xxx&release=1）
  const drawingId = route.query.drawingId as string;
  if (drawingId) {
    const useRelease = route.query.release === '1' || route.query.release === 'true';
    const pinnedVersion = route.query.version ? Number(route.query.version) : undefined;
    try {
      const rec = await loadDrawingWithCredentials(drawingId, {
        release: useRelease,
        version: pinnedVersion,
      });
      currentDrawingId.value = drawingId;
      meta2d.open(rec.data);
      startLinkMonitor(meta2d);
      startAlarmEngine(meta2d, { drawingId });
      startHistoryRecorder(meta2d, { drawingId });
      startSymbolState(meta2d);
      setTimeout(() => meta2d.fitView(true), 100);

      // 发布版运行页：监视发布变化，发布新版本后自动热切换（不整页刷新、保留视图与当前连接凭据注入流程）
      if (useRelease && !pinnedVersion) {
        startReleaseWatch({
          drawingId,
          version: rec.version,
          releasedAt: rec.releasedAt ?? null,
          pollMs: resolvePollMs(),
          onUpdate: async (meta) => {
            // 先完整拉取新发布版并注入凭据（内存），任何一步失败都保留旧画布继续运行
            const next = await loadDrawingWithCredentials(drawingId, { release: true });
            const swapped = hotSwapDrawing(meta2d, next.data, { preserveView: true });
            // open() 重建了数据源连接与触发器，链路监控需重新绑定到新图元的绑定索引
            startLinkMonitor(meta2d);
            startAlarmEngine(meta2d, { drawingId });
            startHistoryRecorder(meta2d, { drawingId });
            startSymbolState(meta2d);
            MessagePlugin.success?.(`已更新到发布版本 v${next.version}`);
            console.warn(
              `[release] 热更新完成 v${rec.version} -> v${next.version} (${meta.releaseVersion}), pens=${swapped.penCount}, viewPreserved=${swapped.preservedView}`
            );
          },
        });
      }
    } catch (error) {
      MessagePlugin.error(t('加载文件失败') + '：' + (error as Error).message);
    }
    return;
  }

  // 兼容本地 IndexedDB 文件名
  const name = route.query.name as string;
  if (name) {
    try {
      // 获取文件数据
      const fileData = await getFile(decodeURIComponent(name));
      if (fileData) {
        const data = JSON.parse(fileData);

        meta2d.open(data);
        startLinkMonitor(meta2d);
        startAlarmEngine(meta2d);
        startHistoryRecorder(meta2d);
        startSymbolState(meta2d);

        setTimeout(() => {
          meta2d.fitView(true); // 自适应视图，留20px边距
        }, 100);
      } else {
        MessagePlugin.error(t('文件不存在'));
      }
    } catch (error) {
      MessagePlugin.error(t('加载文件失败'));
      return;
    }
  }
});

onBeforeUnmount(() => {
  stopReleaseWatch();
  stopLinkMonitor();
  stopAlarmEngine();
  stopHistoryRecorder();
  stopSymbolState();
});
</script>
<style lang="postcss" scoped>
.preview {
  height: 100vh;
}
</style>
