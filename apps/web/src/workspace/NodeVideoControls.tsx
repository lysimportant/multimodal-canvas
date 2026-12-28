import { Pause, Play, Volume2, VolumeX } from 'lucide-react';
import {
  useLayoutEffect,
  useState,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from 'react';
import { Button } from '@multimodal-canvas/ui';

const videoControlEvents = [
  'loadedmetadata',
  'durationchange',
  'timeupdate',
  'progress',
  'seeking',
  'waiting',
  'canplay',
  'seeked',
  'volumechange',
  'emptied',
  'ended',
];

function formatVideoTime(seconds: number): string {
  return `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;
}

/** seekable 只代表可跳转。只能用包含播放头的那一段估计还能连续播放多久。 */
export function videoBuffer(video: HTMLVideoElement) {
  const { duration, currentTime, buffered } = video;
  const stops: string[] = [];
  let ahead = 0;
  if (Number.isFinite(duration) && duration > 0) {
    for (let i = 0; i < buffered.length; i++) {
      const start = Math.max(0, buffered.start(i));
      const end = Math.min(duration, buffered.end(i));
      if (!(end > start)) continue;
      if (start <= currentTime && currentTime < end) ahead = end - currentTime;
      const from = (start / duration) * 100 + '%';
      const to = (end / duration) * 100 + '%';
      stops.push(`transparent ${from}, var(--video-buffer-color) ${from} ${to}, transparent ${to}`);
    }
  }
  return { ahead, track: stops.length ? `linear-gradient(to right, ${stops.join(', ')})` : 'none' };
}

/** 只订阅同一节点的原生播放器，避免进度刷新触发整张画布重渲染。 */
export function NodeVideoControls({
  videoRef,
  playing,
  focusPlayback,
  onTogglePlayback,
  children,
}: {
  videoRef: RefObject<HTMLVideoElement | null>;
  playing: boolean;
  focusPlayback: boolean;
  onTogglePlayback: () => void;
  children: ReactNode;
}) {
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [muted, setMuted] = useState(true);
  const [buffer, setBuffer] = useState({ ahead: 0, track: 'none' });

  useLayoutEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const sync = (event?: Event) => {
      if (event?.type === 'emptied') {
        setTime(0);
        setDuration(0);
        setBuffer({ ahead: 0, track: 'none' });
        return;
      }
      const next = videoBuffer(video);
      setBuffer((prev) => (prev.ahead === next.ahead && prev.track === next.track ? prev : next));
      setTime(Number.isFinite(video.currentTime) ? Math.max(0, video.currentTime) : 0);
      setDuration(Number.isFinite(video.duration) ? Math.max(0, video.duration) : 0);
      setMuted(video.muted);
    };
    sync();
    videoControlEvents.forEach((event) => video.addEventListener(event, sync));
    return () => videoControlEvents.forEach((event) => video.removeEventListener(event, sync));
  }, [videoRef]);

  const seek = (time: number) => {
    const video = videoRef.current;
    if (!video || duration <= 0) return;
    try {
      video.currentTime = Math.min(duration, Math.max(0, time));
      setTime(video.currentTime);
      setBuffer(videoBuffer(video));
    } catch {
      // 某些流在元数据可用后仍暂时不支持跳转，保留当前位置。
    }
  };
  const toggleMute = () => {
    const video = videoRef.current;
    if (!video) return;
    video.muted = !video.muted;
    setMuted(video.muted);
  };

  const progress = duration > 0 ? (Math.min(duration, time) / duration) * 100 : 0;
  const playbackLabel = playing ? '暂停视频' : '播放视频';
  const muteLabel = muted ? '取消静音' : '静音';

  return (
    <div
      className="node-video-controls nodrag nopan nowheel"
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
      onWheel={(event) => event.stopPropagation()}
    >
      <input
        className="node-video-seek"
        type="range"
        min={0}
        max={duration}
        step={0.1}
        value={Math.min(time, duration)}
        disabled={duration <= 0}
        aria-label="视频播放进度"
        aria-valuetext={`${formatVideoTime(time)} / ${formatVideoTime(duration)}`}
        title={`当前位置已连续缓冲 ${(Math.floor(buffer.ahead * 10) / 10).toFixed(1)} 秒`}
        style={{ '--played': `${progress}%`, '--buffered': buffer.track } as CSSProperties}
        onChange={(event) => seek(event.currentTarget.valueAsNumber)}
      />
      <div className="node-video-actions">
        <Button
          type="button"
          aria-label={playbackLabel}
          title={playbackLabel}
          autoFocus={focusPlayback}
          onClick={onTogglePlayback}
        >
          {playing ? <Pause size={16} aria-hidden="true" /> : <Play size={16} aria-hidden="true" />}
        </Button>
        <span className="node-video-time">
          {formatVideoTime(time)} / {formatVideoTime(duration)}
        </span>
        <Button
          type="button"
          className="node-video-mute"
          aria-label={muteLabel}
          title={muteLabel}
          onClick={toggleMute}
        >
          {muted ? (
            <VolumeX size={16} aria-hidden="true" />
          ) : (
            <Volume2 size={16} aria-hidden="true" />
          )}
        </Button>
        {children}
      </div>
    </div>
  );
}
