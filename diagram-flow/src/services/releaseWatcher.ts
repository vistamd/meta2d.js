/**
 * 运行页发布热更新监视（轮询轻量发布元数据）。
 *
 * 设计约束：
 * - 只轮询 GET /api/drawings/:id/meta（百字节级），不拉取图元数据；发现发布指纹变化后才拉完整发布版；
 * - 比较「releaseVersion + releasedAt」而非仅版本号：支持回滚到旧版本与重复发布同一版本；
 * - 页面不可见时暂停请求，重新可见时立即检查一次；
 * - 请求失败或切换失败按指数退避重试，且不清空当前画布（保留旧版本继续运行）；
 * - 本模块不直接操作画布，由 onUpdate 回调完成「拉取新发布版 → 注入凭据 → 热切换」。
 */
import { reactive } from 'vue';
import { getRemoteReleaseMeta, type RemoteReleaseMeta } from './storage/remote';

export const RELEASE_POLL_DEFAULT_MS = 5000;
export const RELEASE_POLL_MIN_MS = 500;
export const RELEASE_POLL_MAX_MS = 60000;
const BACKOFF_MAX_MS = 30000;

export type ReleaseWatchPhase = 'idle' | 'watching' | 'updating' | 'failed';

export interface ReleaseWatchState {
  active: boolean;
  drawingId: string;
  /** 当前画布正在展示的发布版本 */
  loadedVersion: number | null;
  loadedReleasedAt: number | null;
  /** 最近一次探测到的服务端发布版本 */
  latestReleaseVersion: number | null;
  pollMs: number;
  phase: ReleaseWatchPhase;
  lastCheckedAt: number;
  lastUpdatedAt: number;
  lastError: string;
  failures: number;
}

export const releaseState = reactive<ReleaseWatchState>({
  active: false,
  drawingId: '',
  loadedVersion: null,
  loadedReleasedAt: null,
  latestReleaseVersion: null,
  pollMs: RELEASE_POLL_DEFAULT_MS,
  phase: 'idle',
  lastCheckedAt: 0,
  lastUpdatedAt: 0,
  lastError: '',
  failures: 0,
});

export interface ReleaseWatchOptions {
  drawingId: string;
  /** 当前页面加载的版本号 */
  version: number;
  releasedAt?: number | null;
  pollMs?: number;
  onUpdate: (meta: RemoteReleaseMeta) => Promise<void> | void;
}

export function clampPollMs(input: unknown): number {
  const n = Number(input);
  if (!Number.isFinite(n) || n <= 0) return RELEASE_POLL_DEFAULT_MS;
  return Math.min(RELEASE_POLL_MAX_MS, Math.max(RELEASE_POLL_MIN_MS, Math.round(n)));
}

export function releaseFingerprint(version: number | null | undefined, releasedAt: number | null | undefined): string {
  return version == null ? '' : `${version}:${releasedAt ?? 0}`;
}

let timer: ReturnType<typeof setTimeout> | undefined;
let active = false;
let checking = false;
let loadedKey = '';
let currentId = '';
let currentPollMs = RELEASE_POLL_DEFAULT_MS;
let onUpdateCb: ReleaseWatchOptions['onUpdate'] | null = null;
let visibilityBound = false;

function backoffMs(): number {
  const exp = Math.min(releaseState.failures, 6);
  return Math.min(BACKOFF_MAX_MS, currentPollMs * 2 ** exp);
}

function schedule(delay: number): void {
  if (!active) return;
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    timer = undefined;
    void check();
  }, delay);
}

async function check(): Promise<void> {
  if (!active || checking) return;
  if (typeof document !== 'undefined' && document.hidden) {
    schedule(currentPollMs);
    return;
  }
  checking = true;
  try {
    const meta = await getRemoteReleaseMeta(currentId);
    if (!active) return;
    releaseState.lastCheckedAt = Date.now();
    releaseState.failures = 0;
    releaseState.latestReleaseVersion = meta.releaseVersion ?? null;
    releaseState.lastError = '';

    const incoming = releaseFingerprint(meta.releaseVersion, meta.releasedAt);
    if (meta.releaseVersion != null && incoming && incoming !== loadedKey) {
      releaseState.phase = 'updating';
      try {
        await onUpdateCb?.(meta);
        if (!active) return;
        loadedKey = incoming;
        releaseState.loadedVersion = meta.releaseVersion;
        releaseState.loadedReleasedAt = meta.releasedAt ?? null;
        releaseState.lastUpdatedAt = Date.now();
      } catch (err) {
        // 保留旧版本画布；下一个周期继续尝试（仍按当前指纹判定为待更新）
        releaseState.failures += 1;
        releaseState.phase = 'failed';
        releaseState.lastError = String((err as Error)?.message || err);
        schedule(backoffMs());
        return;
      }
    }
    releaseState.phase = 'watching';
    schedule(currentPollMs);
  } catch (err) {
    releaseState.failures += 1;
    releaseState.lastError = String((err as Error)?.message || err);
    releaseState.phase = 'failed';
    schedule(backoffMs());
  } finally {
    checking = false;
  }
}

function onVisibilityChange(): void {
  if (!active) return;
  if (document.hidden) {
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
    return;
  }
  if (timer) {
    clearTimeout(timer);
    timer = undefined;
  }
  void check();
}

export function startReleaseWatch(opts: ReleaseWatchOptions): void {
  stopReleaseWatch();
  active = true;
  checking = false;
  currentId = opts.drawingId;
  currentPollMs = clampPollMs(opts.pollMs);
  loadedKey = releaseFingerprint(opts.version, opts.releasedAt ?? null);
  onUpdateCb = opts.onUpdate;

  releaseState.active = true;
  releaseState.drawingId = currentId;
  releaseState.loadedVersion = opts.version;
  releaseState.loadedReleasedAt = opts.releasedAt ?? null;
  releaseState.latestReleaseVersion = opts.version;
  releaseState.pollMs = currentPollMs;
  releaseState.phase = 'watching';
  releaseState.lastCheckedAt = 0;
  releaseState.lastUpdatedAt = 0;
  releaseState.lastError = '';
  releaseState.failures = 0;

  if (typeof document !== 'undefined' && !visibilityBound) {
    document.addEventListener('visibilitychange', onVisibilityChange);
    visibilityBound = true;
  }
  schedule(currentPollMs);
}

export function stopReleaseWatch(): void {
  active = false;
  checking = false;
  if (timer) {
    clearTimeout(timer);
    timer = undefined;
  }
  if (visibilityBound && typeof document !== 'undefined') {
    document.removeEventListener('visibilitychange', onVisibilityChange);
    visibilityBound = false;
  }
  onUpdateCb = null;
  currentId = '';
  loadedKey = '';
  releaseState.active = false;
  releaseState.drawingId = '';
  releaseState.phase = 'idle';
  releaseState.latestReleaseVersion = null;
  releaseState.loadedVersion = null;
  releaseState.loadedReleasedAt = null;
  releaseState.lastError = '';
  releaseState.failures = 0;
  releaseState.lastCheckedAt = 0;
  releaseState.lastUpdatedAt = 0;
}

/** 供测试或诊断：当前是否正在监视 */
export function isReleaseWatchActive(): boolean {
  return active;
}
