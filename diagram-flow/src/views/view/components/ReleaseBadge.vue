<template>
  <div
    v-if="releaseState.active"
    class="df-release-badge"
    :class="'is-' + releaseState.phase"
    :data-state="releaseState.phase"
    :data-version="releaseState.loadedVersion ?? ''"
    :data-latest="releaseState.latestReleaseVersion ?? ''"
    :title="tip"
  >
    <span class="dot"></span>
    <span class="text">{{ label }}</span>
  </div>
</template>

<script lang="ts" setup>
/**
 * 运行页发布版本徽标：展示当前加载的发布版与自动更新状态。
 * 状态机：watching（已是最新，持续轮询）→ updating（检测到新发布，正在拉取并热切换）
 *        → watching（切换完成）/ failed（拉取或切换失败，保留旧版本并按退避重试）。
 */
import { computed } from 'vue';
import { releaseState } from '../../../services/releaseWatcher';

const label = computed(() => {
  const loaded = releaseState.loadedVersion;
  const latest = releaseState.latestReleaseVersion;
  if (releaseState.phase === 'updating') return `正在更新到发布版 v${latest ?? '?'}…`;
  if (releaseState.phase === 'failed') {
    if (latest != null && latest !== loaded) return `更新 v${latest} 失败 · 保留 v${loaded ?? '?'}`;
    return `版本检查失败 · 保留 v${loaded ?? '?'}`;
  }
  return `发布版 v${loaded ?? '?'} · 自动更新`;
});

const tip = computed(() => {
  const parts = [`每 ${Math.round(releaseState.pollMs / 100) / 10}s 检查发布版本`];
  if (releaseState.lastCheckedAt) {
    parts.push(`最近检查 ${new Date(releaseState.lastCheckedAt).toLocaleTimeString()}`);
  }
  if (releaseState.lastUpdatedAt) {
    parts.push(`最近更新 ${new Date(releaseState.lastUpdatedAt).toLocaleTimeString()}`);
  }
  if (releaseState.lastError) parts.push(`错误：${releaseState.lastError}`);
  return parts.join('；');
});
</script>

<style lang="postcss" scoped>
.df-release-badge {
  position: fixed;
  right: 12px;
  top: 12px;
  z-index: 1000;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: calc(100vw - 24px);
  padding: 5px 10px;
  border-radius: 6px;
  background: rgba(17, 24, 39, 0.86);
  color: #f3f4f6;
  font-size: 12px;
  line-height: 1.2;
  box-shadow: 0 2px 10px rgba(0, 0, 0, 0.25);
  pointer-events: auto;
  user-select: none;

  .dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: #22c55e;
    flex: none;
  }
  &.is-updating {
    background: rgba(120, 72, 12, 0.9);
    .dot {
      background: #f59e0b;
    }
  }
  &.is-failed {
    background: rgba(127, 29, 29, 0.9);
    .dot {
      background: #ef4444;
    }
    .text {
      color: #fecaca;
    }
  }
}
</style>
