import { Pause, Play, RotateCcw, X } from 'lucide-react';
import { useLayoutEffect, useRef, useState, type PointerEvent, type RefObject } from 'react';
import { Button, Input } from '@multimodal-canvas/ui';
import './AudioTrimSelection.css';

type TrimRange = { startMs: number; endMs: number };
type RangeDraft = { startText: string; endText: string; slider: [number, number] };
type PreviewSession = { player: HTMLAudioElement; endMs: number; frame?: number };

export type AudioTrimControls = {
  onCancel: () => void;
  onConfirm: (range: TrimRange, signal: AbortSignal) => Promise<void>;
};

function seconds(ms: number): string {
  return String(ms / 1000);
}

function readRange(start: string, end: string, durationMs: number): TrimRange | undefined {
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

/** 使用屏幕坐标和当前波形宽度换算毫秒，触摸与鼠标共享同一条拖动路径。 */
function AudioTrimRangeOverlay({
  durationMs,
  range,
  disabled,
  onChange,
}: {
  durationMs: number;
  range: [number, number];
  disabled: boolean;
  onChange: (startMs: number, endMs: number) => void;
}) {
  const trackRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{
    id: number;
    index: 0 | 1;
    startX: number;
    value: number;
    width: number;
  } | null>(null);
  const [start, end] = range;
  const percent = (value: number) => `${(value / durationMs) * 100}%`;

  function update(index: 0 | 1, value: number) {
    const min = index === 0 ? 0 : start + 1;
    const max = index === 0 ? end - 1 : durationMs;
    const next = Math.min(max, Math.max(min, Math.round(value)));
    if (index === 0 && next !== start) onChange(next, end);
    if (index === 1 && next !== end) onChange(start, next);
  }

  function move(event: PointerEvent<HTMLSpanElement>, index: 0 | 1) {
    const drag = dragRef.current;
    if (!drag || drag.id !== event.pointerId || drag.index !== index || disabled) return;
    event.stopPropagation();
    update(index, drag.value + ((event.clientX - drag.startX) / drag.width) * durationMs);
  }

  function finish(event: PointerEvent<HTMLSpanElement>) {
    if (dragRef.current?.id !== event.pointerId) return;
    event.stopPropagation();
    dragRef.current = null;
  }

  return (
    <div ref={trackRef} className="audio-trim-range nodrag nopan nowheel">
      <span
        className="audio-trim-range-fill"
        aria-hidden="true"
        style={{ left: percent(start), width: percent(end - start) }}
      />
      {([0, 1] as const).map((index) => {
        const value = range[index];
        const min = index === 0 ? 0 : start + 1;
        const max = index === 0 ? end - 1 : durationMs;
        return (
          <span
            key={index}
            className={`audio-trim-handle ${index === 0 ? 'is-start' : 'is-end'}`}
            style={{ left: percent(value) }}
            role="slider"
            tabIndex={disabled ? -1 : 0}
            aria-label={index === 0 ? '选段开始' : '选段结束'}
            aria-orientation="horizontal"
            aria-disabled={disabled}
            aria-valuemin={min}
            aria-valuemax={max}
            aria-valuenow={value}
            aria-valuetext={`${seconds(value)} 秒`}
            onPointerDown={(event) => {
              const width = trackRef.current?.getBoundingClientRect().width ?? 0;
              if (disabled || dragRef.current || event.button !== 0 || width <= 0) return;
              event.preventDefault();
              event.stopPropagation();
              event.currentTarget.focus({ preventScroll: true });
              dragRef.current = { id: event.pointerId, index, startX: event.clientX, value, width };
              event.currentTarget.setPointerCapture?.(event.pointerId);
            }}
            onPointerMove={(event) => move(event, index)}
            onPointerUp={(event) => {
              move(event, index);
              finish(event);
            }}
            onPointerCancel={finish}
            onLostPointerCapture={finish}
            onKeyDown={(event) => {
              if (disabled || event.nativeEvent.isComposing) return;
              const pageStep = Math.max(1, Math.round(durationMs / 10));
              const steps: Record<string, number> = {
                ArrowLeft: value - 1,
                ArrowDown: value - 1,
                ArrowRight: value + 1,
                ArrowUp: value + 1,
                PageDown: value - pageStep,
                PageUp: value + pageStep,
                Home: min,
                End: max,
              };
              const next = steps[event.key];
              if (typeof next !== 'number') return;
              event.preventDefault();
              event.stopPropagation();
              update(index, next);
            }}
          />
        );
      })}
    </div>
  );
}

/** 节点裁剪与正常播放共用当前播放器，选段保留为整数毫秒。 */
export function useAudioTrimSelection(
  controls: AudioTrimControls | undefined,
  audio: RefObject<HTMLAudioElement | null>,
  duration: number,
  metadataLoaded: boolean,
  onTimeChange: (seconds: number) => void,
  onRetry: () => void,
) {
  const previewRef = useRef<PreviewSession | null>(null);
  const saveRef = useRef<AbortController | null>(null);
  const [draft, setDraft] = useState<RangeDraft>();
  const [playing, setPlaying] = useState(false);
  const [saving, setSaving] = useState(false);
  const [actionError, setActionError] = useState<string>();
  const active = Boolean(controls);
  const durationMs = Math.floor(duration * 1000);
  const ready = Number.isSafeInteger(durationMs) && durationMs > 0;
  const { startText, endText, slider } = draft ?? {
    startText: '0',
    endText: seconds(durationMs),
    slider: [0, durationMs],
  };
  const range = ready ? readRange(startText, endText, durationMs) : undefined;
  const rangeError = ready && !range ? '开始必须小于结束，且起止时间必须在音频时长内。' : '';

  function stopPreview(pause = true) {
    const preview = previewRef.current;
    previewRef.current = null;
    if (!preview) return;
    if (preview.frame !== undefined) cancelAnimationFrame(preview.frame);
    if (pause) preview.player.pause();
    setPlaying(false);
  }

  useLayoutEffect(() => {
    setDraft(undefined);
    setActionError(undefined);
    setPlaying(false);
    setSaving(false);
    return () => {
      const preview = previewRef.current;
      previewRef.current = null;
      if (preview?.frame !== undefined) cancelAnimationFrame(preview.frame);
      preview?.player.pause();
      saveRef.current?.abort();
      saveRef.current = null;
    };
  }, [active]);

  function checkPreviewEnd(player: HTMLAudioElement) {
    const preview = previewRef.current;
    if (preview?.player === player && player.currentTime >= preview.endMs / 1000) {
      stopPreview();
      player.currentTime = preview.endMs / 1000;
    }
  }

  function selectRange(startMs: number, endMs: number) {
    stopPreview();
    setActionError(undefined);
    setDraft({ startText: seconds(startMs), endText: seconds(endMs), slider: [startMs, endMs] });
  }

  function editRange(start: string, end: string) {
    stopPreview();
    setActionError(undefined);
    const next = readRange(start, end, durationMs);
    setDraft({
      startText: start,
      endText: end,
      slider: next ? [next.startMs, next.endMs] : slider,
    });
  }

  async function togglePreview(next: TrimRange) {
    const player = audio.current;
    if (!player) return;
    if (previewRef.current) {
      stopPreview();
      return;
    }
    const preview: PreviewSession = { player, endMs: next.endMs };
    previewRef.current = preview;
    setPlaying(true);
    setActionError(undefined);
    try {
      player.currentTime = next.startMs / 1000;
      onTimeChange(player.currentTime);
      await player.play();
      function tick() {
        if (previewRef.current !== preview) return;
        checkPreviewEnd(preview.player);
        if (previewRef.current === preview) preview.frame = requestAnimationFrame(tick);
        else onTimeChange(preview.player.currentTime);
      }
      tick();
    } catch {
      if (previewRef.current !== preview) return;
      stopPreview();
      setActionError('无法试听音频，请重试。');
    }
  }

  async function save(next: TrimRange) {
    if (!controls || saveRef.current) return;
    const request = new AbortController();
    saveRef.current = request;
    stopPreview();
    setActionError(undefined);
    setSaving(true);
    try {
      await controls.onConfirm(next, request.signal);
      if (!request.signal.aborted) {
        saveRef.current = null;
        setSaving(false);
        controls.onCancel();
      }
    } catch (error) {
      if (!request.signal.aborted)
        setActionError(error instanceof Error ? error.message : '音频选段保存失败，请重试。');
    } finally {
      if (saveRef.current === request) {
        saveRef.current = null;
        setSaving(false);
      }
    }
  }

  const overlay = controls && ready && (
    <AudioTrimRangeOverlay
      durationMs={durationMs}
      range={[Math.min(slider[0], durationMs - 1), Math.min(slider[1], durationMs)]}
      disabled={saving}
      onChange={selectRange}
    />
  );

  const fields = controls && (
    <div className="audio-trim-selection nodrag nopan nowheel">
      <div className="audio-trim-time-fields">
        {ready ? (
          <>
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
          </>
        ) : metadataLoaded ? (
          <div className="audio-trim-loading">
            <p role="alert">无法读取有效的音频时长，请检查素材后重试。</p>
            <Button type="button" onClick={onRetry}>
              重新加载
            </Button>
          </div>
        ) : (
          <p className="audio-trim-loading" role="status">
            正在加载音频…
          </p>
        )}
        <Button
          type="button"
          size="icon"
          variant="ghost"
          aria-label="关闭音频裁剪"
          title="关闭音频裁剪"
          onClick={controls.onCancel}
        >
          <X size={15} aria-hidden="true" />
        </Button>
      </div>
      {ready && (
        <p className="audio-trim-length">
          选段时长 {range ? `${seconds(range.endMs - range.startMs)} 秒` : '—'}
        </p>
      )}
      {rangeError && <p role="alert">{rangeError}</p>}
      {actionError && <p role="alert">{actionError}</p>}
      {saving && <p role="status">正在保存音频选段…</p>}
      <footer className="audio-trim-footer">
        {ready && (
          <>
            <Button
              type="button"
              size="icon"
              aria-label={playing ? '停止试听' : '试听选段'}
              title={playing ? '停止试听' : '试听选段'}
              disabled={!range || saving}
              onClick={() => range && void togglePreview(range)}
            >
              {playing ? (
                <Pause size={15} aria-hidden="true" />
              ) : (
                <Play size={15} aria-hidden="true" />
              )}
            </Button>
            <Button
              type="button"
              size="icon"
              variant="ghost"
              aria-label="重置"
              title="重置"
              disabled={saving}
              onClick={() => selectRange(0, durationMs)}
            >
              <RotateCcw size={15} aria-hidden="true" />
            </Button>
          </>
        )}
        <Button type="button" onClick={controls.onCancel}>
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
    </div>
  );

  return { overlay, fields, stopPreview, checkPreviewEnd, playing };
}
