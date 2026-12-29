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
  const video = useRef<HTMLVideoElement>(null);
  const resumeAt = useRef(0);
  const retry = useRef<() => void>(undefined);
  const retryBackoff = useRef(0);
  const archivingRef = useRef(archiving);
  archivingRef.current = archiving;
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
    const generation = getAuthSessionGeneration();
    let timer: ReturnType<typeof setTimeout>;
    let ticketController: AbortController | undefined;
    const schedule = () => {
      clearTimeout(timer);
      const delay = delays[Math.min(retryBackoff.current, delays.length - 1)];
      retryBackoff.current++;
      if (!signal.aborted) timer = setTimeout(() => void request(), delay);
    };
    const refresh = () => {
      resumeAt.current = video.current?.currentTime ?? resumeAt.current;
      ticketController?.abort();
      setPath(undefined);
      if (archivingRef.current) schedule();
      else setWatching(false);
    };
    retry.current = refresh;
    const request = async () => {
      try {
        if (signal.aborted) return;
        const response = await apiFetch(
          `${API_BASE_URL}/v1/runs/${encodeURIComponent(runId)}/video-preview`,
          {
            method: 'POST',
            cache: 'no-store',
            signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
          },
          { expectedAuthGeneration: generation },
        );
        if (signal.aborted) return;
        if (!response.ok) {
          if (
            response.status !== 404 &&
            response.status !== 408 &&
            response.status !== 429 &&
            response.status < 500
          ) {
            setUnavailable(true);
            return;
          }
        } else {
          const result = await response.json();
          if (
            !signal.aborted &&
            result?.source === 'upstream' &&
            typeof result.url === 'string' &&
            typeof result.expiresAt === 'string'
          ) {
            const expiresAt = Date.parse(result.expiresAt);
            const nextTicket = new AbortController();
            const route = registerRunPreview(result.url, expiresAt, nextTicket.signal);
            if (route) {
              ticketController = nextTicket;
              setPath(route);
              timer = setTimeout(refresh, expiresAt - Date.now());
              return;
            }
          }
        }
      } catch {
        // 可选预览失败不影响正式归档，也不显示上游地址或原始异常。
      }
      schedule();
    };
    void prepareVideoReplay().then((ready) => {
      if (ready) void request();
    });
    return () => {
      controller.abort();
      ticketController?.abort();
      clearTimeout(timer);
      retry.current = undefined;
      retryBackoff.current = 0;
      resumeAt.current = 0;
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
        (watching ? (
          <>
            {path && (
              <video
                ref={video}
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
                onLoadedMetadata={({ currentTarget }) => {
                  if (resumeAt.current > 0 && resumeAt.current < currentTarget.duration)
                    currentTarget.currentTime = resumeAt.current;
                }}
                onPlaying={() => {
                  retryBackoff.current = 0;
                }}
                onEnded={() => setWatching(false)}
                onError={() => retry.current?.()}
              />
            )}
            <button
              type="button"
              aria-label="关闭临时预览"
              className="nodrag nopan"
              onClick={() => setWatching(false)}
            >
              {path ? (archiving ? '归档中' : '已归档') : '正在恢复预览'}{' '}
              <X size={14} aria-hidden="true" />
            </button>
          </>
        ) : (
          path && (
            <button
              type="button"
              className="nodrag nopan"
              onClick={() => {
                resumeAt.current = 0;
                setWatching(true);
              }}
            >
              <Play size={14} aria-hidden="true" /> 提前播放
            </button>
          )
        ))}
    </div>
  );
}
