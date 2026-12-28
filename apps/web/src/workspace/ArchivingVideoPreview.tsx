import { Play, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { apiFetch, getAuthSessionGeneration, subscribeAuthSession } from '../auth-client';
import { API_BASE_URL } from './contracts';
import { prepareVideoReplay, registerRunPreview } from './video-replay';

// 归档状态可能比 Worker 收到首块视频更早到达。无票据时保留原有进度卡和停止入口。
const delays = [800, 1600, 3200, 6400, 12000, 20000];

/** 由父节点按 runId 隔离，本地只持有不透明的播放路径。 */
export function ArchivingVideoPreview({ runId, archiving }: { runId: string; archiving: boolean }) {
  const anchor = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  const [path, setPath] = useState<string>();
  const [watching, setWatching] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const enabled = !unavailable && (archiving || watching);

  useEffect(() => {
    const host = anchor.current;
    if (!host || !enabled) return;
    let onScreen = typeof IntersectionObserver === 'undefined';
    const update = () => {
      const show = onScreen && !document.hidden;
      setVisible(show);
      if (!show) setWatching(false);
    };
    const observer =
      typeof IntersectionObserver === 'undefined'
        ? undefined
        : new IntersectionObserver((entries) => {
            onScreen = Boolean(entries.at(-1)?.isIntersecting);
            update();
          });
    observer?.observe(host);
    update();
    document.addEventListener('visibilitychange', update);
    const generation = getAuthSessionGeneration();
    const unsubscribe = subscribeAuthSession(() => {
      if (generation !== getAuthSessionGeneration()) setUnavailable(true);
    });
    return () => {
      unsubscribe();
      observer?.disconnect();
      document.removeEventListener('visibilitychange', update);
    };
  }, [enabled]);

  useEffect(() => {
    if (!enabled || !visible) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout>;
    const request = async (attempt: number) => {
      try {
        if (signal.aborted) return;
        const response = await apiFetch(
          `${API_BASE_URL}/v1/runs/${encodeURIComponent(runId)}/video-preview`,
          {
            method: 'POST',
            cache: 'no-store',
            signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
          },
        );
        if (signal.aborted) return;
        if (!response.ok) {
          if (response.status !== 404 && response.status < 500) return;
        } else {
          const result = await response.json();
          if (
            signal.aborted ||
            result?.source !== 'upstream' ||
            typeof result.url !== 'string' ||
            typeof result.expiresAt !== 'string'
          )
            return;
          const expiresAt = Date.parse(result.expiresAt);
          const route = registerRunPreview(result.url, expiresAt, signal);
          if (!route) return;
          setPath(route);
          timer = setTimeout(() => setUnavailable(true), Math.min(120000, expiresAt - Date.now()));
          return;
        }
      } catch {
        // 可选预览失败不影响正式归档，也不显示上游地址或原始异常。
      }
      const delay = delays[attempt];
      if (!signal.aborted && delay !== undefined)
        timer = setTimeout(() => void request(attempt + 1), delay);
    };
    void prepareVideoReplay().then((ready) => {
      if (ready) void request(0);
    });
    return () => {
      controller.abort();
      clearTimeout(timer);
      setPath(undefined);
    };
  }, [enabled, visible, runId]);

  if (!enabled) return null;
  return (
    <div
      ref={anchor}
      className="archive-video-layer"
      data-watching={watching || undefined}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.stopPropagation()}
    >
      {visible &&
        path &&
        (watching ? (
          <>
            <video
              src={path}
              aria-label="视频临时预览"
              autoPlay
              playsInline
              muted
              controls
              preload="auto"
              className="nodrag nopan nowheel"
              controlsList="nodownload"
              disablePictureInPicture
              onEnded={() => setWatching(false)}
              onError={() => setUnavailable(true)}
            />
            <button
              type="button"
              aria-label="关闭临时预览"
              className="nodrag nopan"
              onClick={() => setWatching(false)}
            >
              {archiving ? '归档中' : '已归档'} <X size={14} aria-hidden="true" />
            </button>
          </>
        ) : (
          <button type="button" className="nodrag nopan" onClick={() => setWatching(true)}>
            <Play size={14} aria-hidden="true" /> 提前播放
          </button>
        ))}
    </div>
  );
}
