import type { Asset } from '@multimodal-canvas/domain';
import { useEffect, useState, useSyncExternalStore } from 'react';
import {
  apiFetch,
  getAuthSessionGeneration,
  readAuthSession,
  subscribeAuthSession,
} from '../auth-client';
import { isApiOriginUrl, resolveUploadUrl } from '../upload-utils';
import { API_BASE_URL } from './contracts';
import { withAssetReadTimeout } from './asset-read-timeout';

const MAX_ORIGINAL_ENTRIES = 24;
const MAX_ORIGINAL_IDLE_BYTES = 96 * 1024 * 1024;
const MAX_SINGLE_ORIGINAL_BYTES = 32 * 1024 * 1024;
const ORIGINAL_IMAGE_TIMEOUT_MS = 90_000;

type OriginalEntry = {
  promise: Promise<string>;
  abort: AbortController;
  refs: number;
  bytes: number;
  objectUrl?: string;
  usedAt: number;
};

const liveEntries = new Set<OriginalEntry>();
const cache = new Map<string, OriginalEntry>();
let generation = getAuthSessionGeneration();
let unsubscribeAuth: (() => void) | undefined;

function dispose(entry: OriginalEntry): void {
  liveEntries.delete(entry);
  entry.abort.abort();
  if (entry.objectUrl) {
    URL.revokeObjectURL(entry.objectUrl);
    entry.objectUrl = undefined;
  }
}

export function clearOriginalImageCache(): void {
  generation = getAuthSessionGeneration();
  cache.clear();
  for (const entry of [...liveEntries]) dispose(entry);
}

function prune(): void {
  let totalBytes = [...liveEntries].reduce((sum, entry) => sum + entry.bytes, 0);
  const idle = [...cache.entries()]
    .filter(([, entry]) => entry.refs === 0 && entry.objectUrl)
    .sort((a, b) => a[1].usedAt - b[1].usedAt);
  for (const [key, entry] of idle) {
    if (cache.size <= MAX_ORIGINAL_ENTRIES && totalBytes <= MAX_ORIGINAL_IDLE_BYTES) break;
    totalBytes -= entry.bytes;
    cache.delete(key);
    dispose(entry);
  }
}

/** 仅对同源固定版本图片启用直连与会话级原图缓存；外部 URL 或未固定版本保持原签名路径。 */
export function getVersionedOriginalImageUrl(asset: Asset): string | null {
  if (asset.mediaType !== 'image' || !asset.contentUrl || !readAuthSession()) return null;
  const resolved = resolveUploadUrl(asset.contentUrl, API_BASE_URL);
  if (!isApiOriginUrl(resolved, API_BASE_URL, window.location.href)) return null;
  const { pathname } = new URL(resolved, window.location.href);
  const match = /^\/v1\/assets\/([^/]+)\/versions\/([1-9]\d*)\/content$/.exec(pathname);
  if (!match || match[1] !== encodeURIComponent(asset.id)) return null;
  return resolved;
}

function acquireOriginalImage(
  url: string,
  reloadKey = 0,
): { promise: Promise<string>; release: () => void } {
  if (!unsubscribeAuth) {
    unsubscribeAuth = subscribeAuthSession(() => {
      if (generation !== getAuthSessionGeneration()) clearOriginalImageCache();
    });
  }
  if (generation !== getAuthSessionGeneration()) clearOriginalImageCache();
  const key = `${url}:${reloadKey}`;
  let entry = cache.get(key);
  if (!entry) {
    const currentGeneration = generation;
    const next: OriginalEntry = {
      abort: new AbortController(),
      refs: 0,
      bytes: 0,
      usedAt: Date.now(),
      promise: Promise.resolve(''),
    };
    liveEntries.add(next);
    next.promise = withAssetReadTimeout(
      next.abort,
      ORIGINAL_IMAGE_TIMEOUT_MS,
      '原图加载超时',
      async (signal) => {
        const response = await apiFetch(url, {
          signal,
          cache: reloadKey > 0 ? 'reload' : 'force-cache',
        });
        signal.throwIfAborted();
        if (!response.ok) throw new Error(`原图加载失败（${response.status}）`);
        const blob = await response.blob();
        if (
          !blob.type.startsWith('image/') ||
          blob.size === 0 ||
          blob.size > MAX_SINGLE_ORIGINAL_BYTES
        ) {
          throw new Error('原图内容无效或超过缓存上限');
        }
        if (next.abort.signal.aborted || currentGeneration !== getAuthSessionGeneration()) {
          throw new DOMException('原图加载已取消', 'AbortError');
        }
        next.objectUrl = URL.createObjectURL(blob);
        next.bytes = blob.size;
        next.usedAt = Date.now();
        prune();
        return next.objectUrl;
      },
    ).catch((error: unknown) => {
      if (cache.get(key) === next) cache.delete(key);
      dispose(next);
      throw error;
    });
    cache.set(key, next);
    entry = next;
  }
  entry.refs++;
  entry.usedAt = Date.now();
  let released = false;
  const leased = entry;
  return {
    promise: leased.promise,
    release: () => {
      if (released) return;
      released = true;
      leased.refs--;
      leased.usedAt = Date.now();
      if (leased.refs !== 0) return;
      if (leased.objectUrl) {
        prune();
        return;
      }
      // 预热交给对话框和 StrictMode 重挂都可能在同一轮释放后重新获取。
      queueMicrotask(() => {
        if (leased.refs !== 0 || leased.objectUrl || cache.get(key) !== leased) return;
        cache.delete(key);
        dispose(leased);
      });
    },
  };
}

/** 预热固定版本原图，返回释放当前悬停或聚焦引用的函数。 */
export function prefetchOriginalImage(asset: Asset): (() => void) | undefined {
  const url = getVersionedOriginalImageUrl(asset);
  if (!url) return;
  const lease = acquireOriginalImage(url, 0);
  void lease.promise.catch(() => undefined).finally(() => lease.release());
  return lease.release;
}

/** 为大图预览对话框提供会话隔离的固定版本原图 Blob 缓存，失败时允许外层平滑回退到签名地址。 */
export function useCachedOriginalImage(
  asset: Asset,
  enabled: boolean,
  reloadKey: number,
): { eligible: boolean; loading: boolean; url?: string; failed: boolean } {
  const currentGen = useSyncExternalStore(
    subscribeAuthSession,
    getAuthSessionGeneration,
    getAuthSessionGeneration,
  );
  const sourceUrl = enabled ? getVersionedOriginalImageUrl(asset) : null;
  const identity = sourceUrl ? `${currentGen}:${sourceUrl}:${reloadKey}` : '';
  const [state, setState] = useState<{ identity: string; url?: string; failed?: boolean }>();

  useEffect(() => {
    if (!sourceUrl) return;
    let active = true;
    const lease = acquireOriginalImage(sourceUrl, reloadKey);
    void lease.promise
      .then((objectUrl) => {
        if (active) setState({ identity, url: objectUrl });
      })
      .catch(() => {
        if (active) setState({ identity, failed: true });
      });
    return () => {
      active = false;
      lease.release();
    };
  }, [identity, reloadKey, sourceUrl]);

  if (!sourceUrl) {
    return { eligible: false, loading: false, url: undefined, failed: false };
  }
  const settled = state?.identity === identity;
  return {
    eligible: true,
    loading: !settled,
    url: settled ? state.url : undefined,
    failed: Boolean(settled && state.failed),
  };
}
