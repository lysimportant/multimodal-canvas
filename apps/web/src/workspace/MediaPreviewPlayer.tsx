import { Select, Typography } from 'antd';
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type SyntheticEvent,
} from 'react';
import { AudioLines, LoaderCircle, Pause, Play, Repeat2, RotateCcw } from 'lucide-react';

import { Button } from '@multimodal-canvas/ui';
import './media-preview-player.css';

/** Dialog 与公开分享的播放输入；组件只操作当前媒体元素，不读取账号或改写资源。 */
export type VideoPlaybackMode = 'preview' | 'original';
type VideoPlaybackTransition = { source: string; currentTime: number; wasPlaying: boolean };

export type MediaPreviewPlayerProps = {
  kind: 'video' | 'audio';
  src: string;
  name: string;
  /** 仅显式打开的 Dialog 启用自动播放；公开分享默认等待用户点击。 */
  autoPlay?: boolean;
  /** 仅限同一节点的放大预览。复用已授权的原生元素，避免两个播放器各自回源。 */
  sharedVideo?: HTMLVideoElement;
  /** 保持当前媒体元素跨源切换，以便在新源就绪后恢复播放位置。 */
  preserveSourceChanges?: boolean;
  playback?: VideoPlaybackMode;
  canSwitchPlayback?: boolean;
  playbackSwitchPending?: boolean;
  onPlaybackChange?: (playback: VideoPlaybackMode) => void;
  /** 分享页面保持跨域匿名读取，私有预览保持已有地址的访问方式。 */
  crossOrigin?: 'anonymous';
  className?: string;
  /** 读取或解码失败时通知父页面；错误码用于区分网络、解码和主动中止，分享页据此验证链接。 */
  onError?: (mediaErrorCode?: number) => boolean | void;
  /** 私有资源重试先重新申请签名；未传入时只重建当前媒体元素。 */
  onRetry?: () => void;
  /** 重播/播放前若签名已过期或临近过期，触发重新签发并返回 true；组件随后自动续播。 */
  onRefreshExpiredSource?: () => boolean;
  /** 解码尺寸交给 Dialog 的适配算法，不改变节点外框。 */
  onLoadedMetadata?: (event: SyntheticEvent<HTMLVideoElement | HTMLAudioElement>) => void;
  /** Dialog 将媒体放入可缩放舞台，播放工具栏仍在舞台外，避免被缩放或裁切。 */
  renderMedia?: (media: ReactNode) => ReactNode;
};

/**
 * 提供明确的播放操作、倍速与循环；进度、音量和视频全屏使用浏览器原生控件。
 * 切换源、重试和卸载时停止旧媒体；迟到的播放拒绝不会更新新资源状态。
 * @param props 已验证的媒体地址、展示名称及可选 Dialog 布局回调。
 * @returns 媒体舞台、播放工具栏与可重试的错误提示，不发起生成或授权请求。
 */
export function MediaPreviewPlayer({
  src,
  kind,
  preserveSourceChanges = false,
  sharedVideo,
  ...props
}: MediaPreviewPlayerProps) {
  // 普通资源换源仍隔离状态；质量切换或共享节点则保留同一会话与媒体元素。
  const sessionKey = `${kind}:${sharedVideo || preserveSourceChanges ? 'stable' : src}`;
  return (
    <MediaPlayerSession
      key={sessionKey}
      {...props}
      preserveSourceChanges={preserveSourceChanges}
      sharedVideo={sharedVideo}
      kind={kind}
      src={src}
    />
  );
}

/** 单份媒体的播放状态；资源身份由外层 key 隔离，重试保留用户选择的倍速与循环。 */
function MediaPlayerSession({
  kind,
  src,
  name,
  autoPlay = false,
  sharedVideo,
  preserveSourceChanges = false,
  playback = 'original',
  canSwitchPlayback = false,
  playbackSwitchPending = false,
  onPlaybackChange,
  crossOrigin,
  className = '',
  onError,
  onRetry,
  onRefreshExpiredSource,
  onLoadedMetadata,
  renderMedia,
}: MediaPreviewPlayerProps) {
  const mediaRef = useRef<HTMLVideoElement | HTMLAudioElement>(null);
  const [manualSourceSwitch, setManualSourceSwitch] = useState(false);
  const sourceTransitionRef = useRef<VideoPlaybackTransition | undefined>(undefined);
  const pendingReplayRef = useRef(false);
  const onLoadedMetadataRef = useRef(onLoadedMetadata);
  const onErrorRef = useRef(onError);
  const onRefreshExpiredSourceRef = useRef(onRefreshExpiredSource);
  const srcRef = useRef(src);
  const requestId = useRef(0);
  const [attempt, setAttempt] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [ended, setEnded] = useState(false);
  const [ready, setReady] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const [failed, setFailed] = useState(false);
  const [error, setError] = useState<string>();
  const [rate, setRate] = useState(1);
  const [loop, setLoop] = useState(false);
  const rateRef = useRef(rate);
  onLoadedMetadataRef.current = onLoadedMetadata;
  onErrorRef.current = onError;
  onRefreshExpiredSourceRef.current = onRefreshExpiredSource;
  srcRef.current = src;
  rateRef.current = rate;
  const label = kind === 'video' ? '视频' : '音频';
  const beginPlaybackSwitch = (next: VideoPlaybackMode) => {
    const media = mediaRef.current;
    if (kind === 'video' && media) {
      setManualSourceSwitch(true);
      sourceTransitionRef.current = {
        source: media.getAttribute('src') ?? '',
        currentTime: Number.isFinite(media.currentTime) ? media.currentTime : 0,
        wasPlaying: !media.paused && !media.ended,
      };
    }
    onPlaybackChange?.(next);
  };
  const restoreSourcePosition = (media: HTMLVideoElement | HTMLAudioElement) => {
    const transition = sourceTransitionRef.current;
    const nextSource = media.getAttribute('src');
    if (
      !transition ||
      !nextSource ||
      nextSource === transition.source ||
      (media.currentSrc && media.currentSrc !== media.src)
    )
      return;
    sourceTransitionRef.current = undefined;
    try {
      const maxTime = Number.isFinite(media.duration)
        ? Math.max(0, media.duration - 0.05)
        : transition.currentTime;
      media.currentTime = Math.min(transition.currentTime, maxTime);
    } catch {
      // Metadata may not yet expose a seekable range; retain the browser's current position.
    }
    if (transition.wasPlaying) void media.play()?.catch(() => {});
  };

  useEffect(() => {
    const media = mediaRef.current;
    return () => {
      requestId.current += 1;
      media?.pause();
    };
  }, [attempt]);

  useLayoutEffect(() => {
    requestId.current += 1;
    const media = mediaRef.current;
    setReady(Boolean(src && media && media.readyState >= 1));
    setFailed(false);
    setWaiting(false);
    setError(undefined);
  }, [src]);

  const attemptPlay = async (
    media: HTMLVideoElement | HTMLAudioElement,
    identity: number,
    atEnd: boolean,
    duration?: number,
  ) => {
    try {
      await media.play();
      const stillStuckAtEnd =
        atEnd &&
        requestId.current === identity &&
        mediaRef.current === media &&
        !media.error &&
        media.paused &&
        (media.ended || (duration !== undefined && media.currentTime >= duration - 0.05));
      if (stillStuckAtEnd && typeof media.load === 'function') {
        setWaiting(true);
        media.load();
        await media.play();
      }
    } catch (reason) {
      if (requestId.current !== identity || mediaRef.current !== media || media.error) return;
      if (reason instanceof DOMException && reason.name === 'AbortError' && !atEnd) return;
      setWaiting(false);
      setError(
        `${label}播放失败：${reason instanceof Error ? reason.message : '浏览器未能开始播放'}。请重试。`,
      );
    }
  };

  /** 播放成功由媒体事件确认；HTTP 200 无 Range 时回退 load 重播，签名过期则自动续签。 */
  const togglePlayback = async () => {
    const media = mediaRef.current;
    if (!media || !src || failed) return;
    const identity = ++requestId.current;
    setError(undefined);
    const duration =
      Number.isFinite(media.duration) && media.duration > 0 ? media.duration : undefined;
    const atEnd = media.ended || (duration !== undefined && media.currentTime >= duration - 0.05);
    if (!media.paused && !atEnd) {
      media.pause();
      return;
    }
    if (onRefreshExpiredSourceRef.current?.()) {
      pendingReplayRef.current = true;
      setWaiting(true);
      return;
    }
    if (atEnd) {
      const beforeTime = media.currentTime;
      try {
        media.currentTime = 0;
      } catch {
        // Seek may fail on non-range 200 streams; reload below to restart cleanly.
      }
      const seekIgnored = beforeTime > 0.1 && media.currentTime > 0.1 && !media.seeking;
      if (seekIgnored && typeof media.load === 'function') {
        media.load();
      }
      if (seekIgnored || media.seeking || media.readyState < 3) {
        setWaiting(true);
      }
    }
    await attemptPlay(media, identity, atEnd, duration);
  };

  const handleMediaError = (media: HTMLMediaElement) => {
    requestId.current += 1;
    setPlaying(false);
    setWaiting(false);
    if (onErrorRef.current?.(media.error?.code) === true) return;
    setFailed(true);
    setError(`${label}加载失败，请重新加载预览`);
  };

  const attributes = {
    preload: 'metadata' as const,
    src: src || undefined,
    controls: true,
    autoPlay: autoPlay && !manualSourceSwitch,
    crossOrigin,
    loop,
    'aria-label': name,
    onLoadedMetadata: (event: SyntheticEvent<HTMLVideoElement | HTMLAudioElement>) => {
      setReady(true);
      event.currentTarget.playbackRate = rate;
      restoreSourcePosition(event.currentTarget);
      if (pendingReplayRef.current) {
        pendingReplayRef.current = false;
        const identity = ++requestId.current;
        try {
          event.currentTarget.currentTime = 0;
        } catch {
          // Ignore seek errors on freshly loaded sources.
        }
        void attemptPlay(event.currentTarget, identity, false);
      }
      onLoadedMetadata?.(event);
    },
    onPlay: () => {
      setPlaying(true);
      setEnded(false);
      setError(undefined);
    },
    onPlaying: () => setWaiting(false),
    onWaiting: () => setWaiting(true),
    onCanPlay: () => setWaiting(false),
    onPause: () => {
      setPlaying(false);
      setWaiting(false);
    },
    onEnded: () => {
      setPlaying(false);
      setEnded(true);
    },
    onRateChange: (event: SyntheticEvent<HTMLVideoElement | HTMLAudioElement>) =>
      setRate(event.currentTarget.playbackRate),
    onError: (event: SyntheticEvent<HTMLVideoElement | HTMLAudioElement>) => {
      if (src) handleMediaError(event.currentTarget);
    },
  };
  const stage = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!sharedVideo || !stage.current || !sharedVideo.parentNode) return;
    const video = sharedVideo;
    const parent = sharedVideo.parentNode;
    const anchor = document.createComment('inline-video');
    const saved = {
      controls: video.controls,
      muted: video.muted,
      loop: video.loop,
      playbackRate: video.playbackRate,
      className: video.className,
    };
    // 只在同一文档中临时换位，绝不改写 src 或调用 load()，关闭时原位归还。
    parent.insertBefore(anchor, video);
    stage.current.prepend(video);
    video.className = '';
    video.controls = true;
    video.muted = false;
    mediaRef.current = video;
    const update = (event?: Event) => {
      if (event?.type === 'loadedmetadata') {
        video.playbackRate = rateRef.current;
        restoreSourcePosition(video);
        if (pendingReplayRef.current) {
          pendingReplayRef.current = false;
          const identity = ++requestId.current;
          try {
            video.currentTime = 0;
          } catch {
            // Ignore seek errors on freshly loaded sources.
          }
          void attemptPlay(video, identity, false);
        }
        onLoadedMetadataRef.current?.(event as unknown as SyntheticEvent<HTMLVideoElement>);
      }
      setReady(video.readyState >= 1);
      setPlaying(!video.paused && !video.ended);
      setEnded(video.ended);
      setRate(video.playbackRate);
      setWaiting(!video.paused && video.readyState < 3);
      if (event?.type === 'error' && srcRef.current) handleMediaError(video);
      if (event?.type === 'playing') setError(undefined);
    };
    const events = [
      'loadedmetadata',
      'play',
      'playing',
      'pause',
      'waiting',
      'canplay',
      'ended',
      'ratechange',
      'error',
    ];
    events.forEach((event) => video.addEventListener(event, update));
    update();
    if (video.error && srcRef.current) handleMediaError(video);
    return () => {
      events.forEach((event) => video.removeEventListener(event, update));
      video.pause();
      Object.assign(video, saved);
      anchor.replaceWith(video);
      mediaRef.current = null;
    };
    // Listener closures use refs for changing transition/callback state to avoid moving the node on updates.
  }, [sharedVideo]);
  useLayoutEffect(() => {
    const video = sharedVideo;
    if (!video || !src || document.hidden || sourceTransitionRef.current) return;
    if (pendingReplayRef.current && video.readyState >= 1) {
      pendingReplayRef.current = false;
      const identity = ++requestId.current;
      try {
        video.currentTime = 0;
      } catch {
        // Ignore seek errors on freshly refreshed sources.
      }
      void attemptPlay(video, identity, false);
      return;
    }
    if (!autoPlay || !video.paused || pendingReplayRef.current) return;
    const identity = ++requestId.current;
    void video.play()?.catch((reason: unknown) => {
      if (
        requestId.current === identity &&
        mediaRef.current === video &&
        video.paused &&
        !video.error &&
        !(reason instanceof DOMException && reason.name === 'AbortError')
      )
        setError('请点击播放视频继续播放');
    });
  }, [sharedVideo, src, autoPlay]);
  useEffect(() => {
    if (sharedVideo) sharedVideo.loop = loop;
  }, [sharedVideo, loop]);

  const media = (
    <div ref={stage} className={`media-preview-player-stage is-${kind}`}>
      {sharedVideo ? null : kind === 'video' ? (
        <video
          key={attempt}
          ref={(element) => {
            mediaRef.current = element;
          }}
          {...attributes}
          playsInline
        />
      ) : (
        <>
          <AudioLines size={44} aria-hidden="true" className="media-preview-player-audio-icon" />
          <audio
            key={attempt}
            ref={(element) => {
              mediaRef.current = element;
            }}
            {...attributes}
          />
        </>
      )}
      {kind === 'video' && ready && !playing && !failed && (
        <Button
          type="button"
          className="media-preview-player-overlay"
          aria-label={ended ? '重播视频' : '播放视频'}
          onClick={(event) => {
            event.stopPropagation();
            void togglePlayback();
          }}
        >
          {ended ? (
            <RotateCcw size={28} aria-hidden="true" />
          ) : (
            <Play size={28} aria-hidden="true" />
          )}
        </Button>
      )}
    </div>
  );

  return (
    <div className={`media-preview-player ${className}`}>
      {renderMedia ? renderMedia(media) : media}
      <div className="media-preview-player-tools" role="group" aria-label={`${label}播放控制`}>
        <Button
          type="button"
          aria-label={`${playing ? '暂停' : ended ? '重播' : '播放'}${label}`}
          disabled={failed || !src}
          onClick={() => void togglePlayback()}
        >
          {playing ? (
            <Pause size={16} aria-hidden="true" />
          ) : ended ? (
            <RotateCcw size={16} aria-hidden="true" />
          ) : (
            <Play size={16} aria-hidden="true" />
          )}
          {playing ? '暂停' : ended ? '重播' : '播放'}
        </Button>
        <label>
          倍速
          <Select
            aria-label="播放速度"
            value={rate}
            size="small"
            style={{ minWidth: 76 }}
            styles={{ popup: { root: { pointerEvents: 'auto' } } }}
            getPopupContainer={(trigger: HTMLElement) =>
              trigger.closest<HTMLElement>('[role="dialog"]') ?? document.body
            }
            options={[0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2].map((value) => ({
              value,
              label: `${value}×`,
            }))}
            onChange={(value) => {
              if (mediaRef.current) mediaRef.current.playbackRate = value;
              setRate(value);
            }}
          />
        </label>
        {kind === 'video' && canSwitchPlayback && onPlaybackChange && (
          <Button
            type="button"
            className="media-preview-player-quality"
            aria-label={playback === 'preview' ? '切换原画' : '切换轻量预览'}
            disabled={playbackSwitchPending}
            onClick={() => beginPlaybackSwitch(playback === 'preview' ? 'original' : 'preview')}
          >
            {playbackSwitchPending
              ? `正在切换至${playback === 'preview' ? '原画' : '轻量预览'}…`
              : playback === 'preview'
                ? '切换原画'
                : '切换轻量预览'}
          </Button>
        )}
        <Button
          type="button"
          aria-label="循环播放"
          aria-pressed={loop}
          onClick={() => setLoop((value) => !value)}
        >
          <Repeat2 size={16} aria-hidden="true" />
          循环
        </Button>
        {!failed && (!ready || waiting) && (
          <span role="status">
            <LoaderCircle size={14} className="spin" aria-hidden="true" />
            {ready ? '正在缓冲…' : '正在加载…'}
          </span>
        )}
        {error && (
          <Typography.Text type="danger" role="alert" className="media-preview-player-error">
            {error}
          </Typography.Text>
        )}
        {failed && (
          <Button
            type="button"
            onClick={() => {
              setReady(false);
              setFailed(false);
              setEnded(false);
              setError(undefined);
              setAttempt((value) => value + 1);
              onRetry?.();
            }}
          >
            重新加载预览
          </Button>
        )}
      </div>
    </div>
  );
}
