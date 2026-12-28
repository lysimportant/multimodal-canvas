import { Pause, Play } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { Asset } from '@multimodal-canvas/domain';
import { useAudioTrimSelection, type AudioTrimControls } from './AudioTrimSelection';
import { fetchNodeAssetDownload } from './node-asset-download';
import './audio-waveform.css';

// 限制离线解码开销，不影响大文件的播放、定位或下载。
const MAX_WAVEFORM_BYTES = 16 * 1024 * 1024;
const MAX_WAVEFORM_SECONDS = 600;
const BARS = 64;

/** 每段用均方根反映持续音量，混入峰值保留短促重音。以数字满幅为基准，
 * 不把每个文件最响的一段都拉到同样高，也不让反相声道互相抵消。 */
export function waveformPath(buffer: AudioBuffer): string {
  const channels = Array.from({ length: buffer.numberOfChannels }, (_, i) =>
    buffer.getChannelData(i),
  );
  return Array.from({ length: BARS }, (_, i) => {
    const start = Math.floor((i * buffer.length) / BARS);
    const end = Math.floor(((i + 1) * buffer.length) / BARS);
    let energy = 0;
    let peak = 0;
    for (const samples of channels) {
      for (let j = start; j < end; j++) {
        const sample = samples[j];
        energy += sample * sample;
        peak = Math.max(peak, Math.abs(sample));
      }
    }
    const rms = Math.sqrt(energy / Math.max(1, (end - start) * channels.length));
    const level = Math.min(1, 0.8 * rms + 0.2 * peak);
    const height = Math.round(30 * Math.sqrt(level));
    return `M${i * 4 + 2} ${32 - height}v${height * 2 || 0.1}`;
  }).join('');
}

function clock(seconds: number) {
  return `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;
}

/** 波形是可选预览层。解码或衍生图不可用时保留可操作的进度轨，不阻断播放。 */
export function AudioWaveform({
  asset,
  src,
  waveformSrc,
  trim,
  playing,
  onPlayingChange,
  onReady,
  onError,
  onRetry,
}: {
  asset: Asset;
  src: string;
  /** null 表示正在等待衍生图授权；undefined 表示直接解码当前播放源。 */
  waveformSrc?: string | null;
  trim?: AudioTrimControls;
  playing: boolean;
  onPlayingChange: (playing: boolean) => void;
  onReady: () => void;
  onError: (code?: number) => void;
  onRetry: () => void;
}) {
  const audio = useRef<HTMLAudioElement>(null);
  const [duration, setDuration] = useState(0);
  const [metadataLoaded, setMetadataLoaded] = useState(false);
  const [time, setTime] = useState(0);
  const [playFailed, setPlayFailed] = useState(false);
  const [imageFailed, setImageFailed] = useState(false);
  const [path, setPath] = useState('');
  const image = imageFailed ? undefined : waveformSrc;
  const progress = duration > 0 ? Math.min(100, (time / duration) * 100) : 0;
  const selection = useAudioTrimSelection(trim, audio, duration, metadataLoaded, setTime, onRetry);

  useEffect(() => {
    if (
      image ||
      image === null ||
      !duration ||
      duration > MAX_WAVEFORM_SECONDS ||
      asset.sizeBytes > MAX_WAVEFORM_BYTES ||
      typeof OfflineAudioContext === 'undefined'
    )
      return;
    const controller = new AbortController();
    const { signal } = controller;
    const decode = async () => {
      const { blob } = await fetchNodeAssetDownload(
        { ...asset, contentUrl: src },
        signal,
        MAX_WAVEFORM_BYTES,
      );
      const bytes = await blob.arrayBuffer();
      signal.throwIfAborted();
      const buffer = await new OfflineAudioContext(1, 1, 8000).decodeAudioData(bytes);
      if (!signal.aborted) setPath(waveformPath(buffer));
    };
    void decode().catch(() => {
      /* 仅波形不可用，播放错误由 audio 单独上报。 */
    });
    return () => controller.abort();
  }, [asset.sizeBytes, duration, image, src]);

  const togglePlayback = async () => {
    const player = audio.current;
    if (!player) return;
    if (selection.playing) return selection.stopPreview();
    if (!player.paused) return player.pause();
    setPlayFailed(false);
    try {
      await player.play();
    } catch (error) {
      if (
        audio.current === player &&
        !(error instanceof DOMException && error.name === 'AbortError')
      ) {
        setPlayFailed(true);
      }
    }
  };
  const updateDuration = (value: number) =>
    setDuration(Number.isFinite(value) && value > 0 ? value : 0);
  const waveform = image ? (
    <img src={image} alt="" draggable={false} onError={() => setImageFailed(true)} />
  ) : path ? (
    <svg viewBox="0 0 256 64" preserveAspectRatio="none" aria-hidden="true">
      <path d={path} stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" />
    </svg>
  ) : (
    <span className="audio-waveform-track" />
  );
  return (
    <div className={trim ? 'audio-waveform is-trimming' : 'audio-waveform'}>
      <audio
        ref={audio}
        src={src}
        preload="metadata"
        onLoadedMetadata={(event) => {
          updateDuration(event.currentTarget.duration);
          setMetadataLoaded(true);
          onReady();
        }}
        onDurationChange={(event) => updateDuration(event.currentTarget.duration)}
        onTimeUpdate={(event) => {
          selection.checkPreviewEnd(event.currentTarget);
          setTime(event.currentTarget.currentTime);
        }}
        onPlay={() => {
          setPlayFailed(false);
          onPlayingChange(true);
        }}
        onPause={(event) => {
          if (event.currentTarget.paused) selection.stopPreview(false);
          onPlayingChange(false);
        }}
        onEnded={() => {
          selection.stopPreview(false);
          onPlayingChange(false);
        }}
        onError={(event) => {
          selection.stopPreview(false);
          onPlayingChange(false);
          onError(event.currentTarget.error?.code);
        }}
      />
      <button
        type="button"
        aria-label={playing ? '暂停音频' : '播放音频'}
        className="audio-waveform-play nodrag nopan nowheel"
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation();
          void togglePlayback();
        }}
      >
        {playing ? <Pause size={16} fill="currentColor" /> : <Play size={16} fill="currentColor" />}
      </button>
      <div className="audio-waveform-body">
        <div className="audio-waveform-shape" aria-hidden="true">
          {waveform}
        </div>
        <div
          className="audio-waveform-shape is-played"
          aria-hidden="true"
          style={{ clipPath: `inset(0 ${100 - progress}% 0 0)` }}
        >
          {waveform}
        </div>
        {progress > 0 && (
          <span className="audio-waveform-cursor" style={{ left: `${progress}%` }} />
        )}
        <input
          aria-label="音频播放进度"
          aria-valuetext={`${clock(time)} / ${clock(duration)}`}
          type="range"
          className="nodrag nopan nowheel"
          min={0}
          max={duration || 1}
          step={0.01}
          value={Math.min(time, duration)}
          disabled={!duration}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => event.stopPropagation()}
          onChange={(event) => {
            if (!audio.current || !duration) return;
            selection.stopPreview();
            const next = event.currentTarget.valueAsNumber;
            audio.current.currentTime = next;
            setTime(next);
          }}
        />
        {selection.overlay}
        <div className="audio-waveform-time" aria-hidden="true">
          <span>{clock(time)}</span>
          <span>{duration ? clock(duration) : '–:––'}</span>
        </div>
      </div>
      {selection.fields}
      {playFailed && (
        <span className="artifact-preview-playback-error" role="alert">
          播放失败，请点击播放按钮重试
        </span>
      )}
    </div>
  );
}
