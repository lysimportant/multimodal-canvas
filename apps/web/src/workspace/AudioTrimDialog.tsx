import { Slider } from 'antd';
import { Pause, Play, Scissors, X } from 'lucide-react';
import { useLayoutEffect, useRef, useState } from 'react';
import type { Asset } from '@multimodal-canvas/domain';
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  Input,
} from '@multimodal-canvas/ui';
import { isApiOriginUrl, resolveUploadUrl } from '../upload-utils';
import { API_BASE_URL } from './contracts';
import { fetchNodeAssetDownload } from './node-asset-download';
import { resultAssetContentUrl } from './node-echo-text';
import './AudioTrimDialog.css';

type TrimRange = { startMs: number; endMs: number };

type AudioTrimDialogProps = {
  asset: Asset;
  onCancel: () => void;
  onConfirm: (range: TrimRange, signal: AbortSignal) => Promise<void>;
};

type PreviewSession = { endMs: number; frame?: number };

type AudioSession = { load: AbortController; save?: AbortController; url?: string };

function audioTrimSource(asset: Asset): Asset {
  const source = resolveUploadUrl(asset.contentUrl, API_BASE_URL);
  const href = window.location.href;
  if (!isApiOriginUrl(source, API_BASE_URL, href)) return asset;
  const latest = new URL(resolveUploadUrl(resultAssetContentUrl(asset.id), API_BASE_URL), href);
  const parsed = new URL(source, href);
  if (parsed.pathname !== latest.pathname || parsed.username || parsed.password) return asset;
  if (!asset.latestVersion) throw new Error('音频版本不明确，请刷新素材后重试。');
  return { ...asset, contentUrl: resultAssetContentUrl(asset.id, asset.latestVersion) };
}

function seconds(ms: number): string {
  return String(ms / 1000);
}

/** 一个选段会话只对应当前回显的素材版本。 */
export function AudioTrimDialog(props: AudioTrimDialogProps) {
  const { asset } = props;
  return (
    <AudioTrimSession
      key={JSON.stringify([asset.id, asset.latestVersion, asset.contentUrl])}
      {...props}
    />
  );
}

function AudioTrimSession({ asset, onCancel, onConfirm }: AudioTrimDialogProps) {
  const sourceAsset = useRef(asset).current;
  const audioRef = useRef<HTMLAudioElement>(null);
  const sessionRef = useRef<AudioSession | null>(null);
  const previewRef = useRef<PreviewSession | null>(null);
  const closedRef = useRef(false);
  const [open, setOpen] = useState(true);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [audioUrl, setAudioUrl] = useState<string>();
  const [durationMs, setDurationMs] = useState(0);
  const [startText, setStartText] = useState('0');
  const [endText, setEndText] = useState('');
  const [sliderValue, setSliderValue] = useState<[number, number]>([0, 0]);
  const [playing, setPlaying] = useState(false);
  const [saving, setSaving] = useState(false);
  const [loadError, setLoadError] = useState<string>();
  const [actionError, setActionError] = useState<string>();

  function clearPreview() {
    const preview = previewRef.current;
    previewRef.current = null;
    if (preview?.frame !== undefined) cancelAnimationFrame(preview.frame);
    if (preview) audioRef.current?.pause();
  }

  function stopPreview() {
    clearPreview();
    setPlaying(false);
  }

  function dispose(session: AudioSession) {
    session.load.abort();
    session.save?.abort();
    if (session.url) URL.revokeObjectURL(session.url);
    session.url = undefined;
    if (sessionRef.current === session) sessionRef.current = null;
  }

  useLayoutEffect(() => {
    const session: AudioSession = { load: new AbortController() };
    sessionRef.current = session;
    const { signal } = session.load;
    void (async () => {
      try {
        const { blob } = await fetchNodeAssetDownload(audioTrimSource(sourceAsset), signal);
        if (signal.aborted) return;
        session.url = URL.createObjectURL(blob);
        setAudioUrl(session.url);
      } catch (error) {
        if (!signal.aborted) {
          setLoadError(error instanceof Error ? error.message : '音频加载失败，请重试。');
        }
      }
    })();
    return () => {
      clearPreview();
      dispose(session);
    };
  }, [loadAttempt, sourceAsset]);

  function close() {
    if (closedRef.current) return;
    closedRef.current = true;
    stopPreview();
    if (sessionRef.current) dispose(sessionRef.current);
    setOpen(false);
    onCancel();
  }

  function retryLoad() {
    setAudioUrl(undefined);
    setDurationMs(0);
    setLoadError(undefined);
    setActionError(undefined);
    setLoadAttempt((attempt) => attempt + 1);
  }

  function selectRange(startMs: number, endMs: number) {
    stopPreview();
    setActionError(undefined);
    setStartText(seconds(startMs));
    setEndText(seconds(endMs));
    setSliderValue([startMs, endMs]);
  }

  function handleMetadata(duration: number) {
    const length = Math.floor(duration * 1000);
    if (!Number.isSafeInteger(length) || length < 1) {
      setLoadError('无法读取有效的音频时长，请检查素材后重试。');
      return;
    }
    setDurationMs(length);
    selectRange(0, length);
  }

  function readRange(start: string, end: string): TrimRange | undefined {
    if (!start.trim() || !end.trim()) return undefined;
    const startSeconds = Number(start);
    const endSeconds = Number(end);
    const startMs = Math.round(startSeconds * 1000);
    const endMs = Math.round(endSeconds * 1000);
    if (
      !Number.isSafeInteger(startMs) ||
      !Number.isSafeInteger(endMs) ||
      startSeconds < 0 ||
      endSeconds > durationMs / 1000 ||
      startMs >= endMs
    ) {
      return undefined;
    }
    return { startMs, endMs };
  }

  function editRange(start: string, end: string) {
    stopPreview();
    setActionError(undefined);
    setStartText(start);
    setEndText(end);
    const next = readRange(start, end);
    if (next) setSliderValue([next.startMs, next.endMs]);
  }

  function checkPreviewEnd(player: HTMLAudioElement) {
    const preview = previewRef.current;
    if (preview && player.currentTime >= preview.endMs / 1000) {
      stopPreview();
      player.currentTime = preview.endMs / 1000;
    }
  }

  async function togglePreview(range: TrimRange) {
    const player = audioRef.current;
    if (!player) return;
    if (previewRef.current) {
      stopPreview();
      return;
    }
    const preview: PreviewSession = { endMs: range.endMs };
    previewRef.current = preview;
    setPlaying(true);
    setActionError(undefined);
    try {
      player.currentTime = range.startMs / 1000;
      await player.play();
      function tick() {
        if (previewRef.current !== preview || !player) return;
        checkPreviewEnd(player);
        if (previewRef.current === preview) preview.frame = requestAnimationFrame(tick);
      }
      tick();
    } catch {
      if (previewRef.current !== preview) return;
      stopPreview();
      setActionError('无法试听音频，请重试。');
    }
  }

  async function save(range: TrimRange) {
    const session = sessionRef.current;
    if (!session || session.save || session.load.signal.aborted) return;
    const request = new AbortController();
    session.save = request;
    stopPreview();
    setActionError(undefined);
    setSaving(true);
    try {
      await onConfirm(range, request.signal);
      if (!request.signal.aborted) {
        session.save = undefined;
        close();
      }
    } catch (error) {
      if (!request.signal.aborted) {
        setActionError(error instanceof Error ? error.message : '音频选段保存失败，请重试。');
      }
    } finally {
      if (sessionRef.current === session) {
        session.save = undefined;
        setSaving(false);
      }
    }
  }

  const ready = durationMs > 0 && !loadError;
  const range = ready ? readRange(startText, endText) : undefined;
  const rangeError = ready && !range ? '开始必须小于结束，且起止时间必须在音频时长内。' : '';

  return (
    <Dialog open={open} onOpenChange={(nextOpen) => !nextOpen && close()}>
      <DialogContent
        className="audio-trim-dialog"
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && !event.nativeEvent.isComposing) close();
          if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
            event.preventDefault();
          }
          event.stopPropagation();
        }}
      >
        <header className="audio-trim-header">
          <DialogTitle>
            <Scissors size={18} aria-hidden="true" />
            裁剪音频
          </DialogTitle>
          <Button
            type="button"
            size="icon"
            variant="ghost"
            aria-label="关闭音频裁剪"
            onClick={close}
          >
            <X size={18} aria-hidden="true" />
          </Button>
        </header>
        <DialogDescription className="audio-trim-description">{asset.name}</DialogDescription>
        {open && audioUrl && (
          <audio
            ref={audioRef}
            src={audioUrl}
            preload="metadata"
            onLoadedMetadata={(event) => handleMetadata(event.currentTarget.duration)}
            onTimeUpdate={(event) => checkPreviewEnd(event.currentTarget)}
            onPause={(event) => {
              if (event.currentTarget.paused && previewRef.current) stopPreview();
            }}
            onEnded={stopPreview}
            onError={() => {
              stopPreview();
              setLoadError('当前音频无法播放，请检查文件后重试。');
            }}
          />
        )}
        {!ready && !loadError && <p role="status">正在加载音频…</p>}
        {loadError && (
          <div className="audio-trim-load-error">
            <p role="alert">{loadError}</p>
            <Button type="button" onClick={retryLoad}>
              重新加载
            </Button>
          </div>
        )}
        {ready && (
          <section className="audio-trim-selection" aria-label="音频选段">
            <div className="audio-trim-timeline">
              <Slider
                range
                min={0}
                max={durationMs}
                step={1}
                value={sliderValue}
                disabled={saving}
                tooltip={{ open: false }}
                ariaLabelForHandle={['选段开始', '选段结束']}
                ariaValueTextFormatterForHandle={[
                  (value) => `${seconds(value)} 秒`,
                  (value) => `${seconds(value)} 秒`,
                ]}
                onChange={([start, end]) => {
                  if (start < end) selectRange(start, end);
                }}
              />
              <div className="audio-trim-timeline-labels">
                <span>0 秒</span>
                <span>{seconds(durationMs)} 秒</span>
              </div>
            </div>
            <div className="audio-trim-time-fields">
              <label>
                开始（秒）
                <Input
                  type="number"
                  inputMode="decimal"
                  min={0}
                  step={0.001}
                  max={seconds(durationMs)}
                  value={startText}
                  disabled={saving}
                  aria-invalid={Boolean(rangeError)}
                  onChange={(event) => editRange(event.currentTarget.value, endText)}
                />
              </label>
              <label>
                结束（秒）
                <Input
                  type="number"
                  inputMode="decimal"
                  min={0}
                  step={0.001}
                  max={seconds(durationMs)}
                  value={endText}
                  disabled={saving}
                  aria-invalid={Boolean(rangeError)}
                  onChange={(event) => editRange(startText, event.currentTarget.value)}
                />
              </label>
            </div>
            <p className="audio-trim-length">
              选段时长 {range ? `${seconds(range.endMs - range.startMs)} 秒` : '—'}
            </p>
            {rangeError && (
              <p className="audio-trim-error" role="alert">
                {rangeError}
              </p>
            )}
            <div className="audio-trim-preview-actions">
              <Button
                type="button"
                disabled={!range || saving}
                onClick={() => range && void togglePreview(range)}
              >
                {playing ? (
                  <Pause size={15} aria-hidden="true" />
                ) : (
                  <Play size={15} aria-hidden="true" />
                )}
                {playing ? '停止试听' : '试听选段'}
              </Button>
              <Button
                type="button"
                variant="ghost"
                disabled={saving}
                onClick={() => selectRange(0, durationMs)}
              >
                重置
              </Button>
            </div>
          </section>
        )}
        {actionError && (
          <p className="audio-trim-error" role="alert">
            {actionError}
          </p>
        )}
        <footer className="audio-trim-footer">
          {saving && <span role="status">正在保存音频选段…</span>}
          <Button type="button" onClick={close}>
            取消
          </Button>
          <Button
            type="button"
            variant="default"
            disabled={!range || saving}
            onClick={() => range && void save(range)}
          >
            保存为新节点
          </Button>
        </footer>
      </DialogContent>
    </Dialog>
  );
}
