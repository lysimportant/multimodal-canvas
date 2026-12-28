import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Asset } from '@multimodal-canvas/domain';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AssetPreview } from './AssetPreview';
import type { AudioTrimControls } from './AudioTrimSelection';

const source: Asset = {
  id: 'synthetic-audio',
  name: '合成音频',
  mediaType: 'audio',
  mimeType: 'audio/wav',
  contentUrl: '/v1/assets/synthetic-audio/versions/2/content',
  latestVersion: 2,
  sizeBytes: 5,
  status: 'ready',
  tags: [],
};

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function handlers() {
  return {
    onCancel: vi.fn(),
    onConfirm: vi.fn<AudioTrimControls['onConfirm']>().mockResolvedValue(undefined),
  };
}

function preview(asset: Asset, audioTrim?: AudioTrimControls) {
  return <AssetPreview asset={asset} mode="content" audioWaveform audioTrim={audioTrim} />;
}

function button(name: string) {
  return screen.getByRole('button', { name });
}

function input(name: string) {
  return screen.getByRole('spinbutton', { name });
}

function loadMetadata(container: HTMLElement, duration = 12.345) {
  const audio = container.querySelector('audio')!;
  Object.defineProperty(audio, 'duration', { configurable: true, value: duration });
  fireEvent.loadedMetadata(audio);
  return audio;
}

function setRange(start: string, end: string) {
  fireEvent.change(input('开始（秒）'), { target: { value: start } });
  fireEvent.change(input('结束（秒）'), { target: { value: end } });
}

beforeEach(() => {
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('音频波形选段', () => {
  it('复用固定版本播放器，将秒数转换为整数毫秒并防止重复保存', async () => {
    const callbacks = handlers();
    const save = deferred();
    callbacks.onConfirm.mockReturnValue(save.promise);
    const view = render(preview(source));
    const audio = loadMetadata(view.container);
    view.rerender(preview(source, callbacks));
    expect(view.container.querySelectorAll('audio')).toHaveLength(1);
    expect(view.container.querySelector('audio')).toBe(audio);
    expect(audio.src).toMatch(/\/versions\/2\/content$/);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    setRange('1.234', '4.567');
    expect(screen.getByText('选段时长 3.333 秒')).toBeVisible();
    fireEvent.click(button('保存为新节点'));
    fireEvent.click(button('保存为新节点'));
    expect(callbacks.onConfirm).toHaveBeenCalledExactlyOnceWith(
      { startMs: 1234, endMs: 4567 },
      expect.any(AbortSignal),
    );
    const signal = callbacks.onConfirm.mock.calls[0][1];
    await act(async () => save.resolve());
    expect(callbacks.onCancel).toHaveBeenCalledOnce();
    expect(signal.aborted).toBe(false);
  });

  it('起止把手在同一波形上独立用键盘调整，拒绝交叉且同步输入框', async () => {
    const user = userEvent.setup();
    const view = render(preview(source, handlers()));
    loadMetadata(view.container);
    const waveform = within(view.container.querySelector<HTMLElement>('.audio-waveform-body')!);
    const start = waveform.getByRole('slider', { name: '选段开始' });
    const end = waveform.getByRole('slider', { name: '选段结束' });
    expect(start).toHaveAttribute('aria-valuetext', '0 秒');
    expect(end).toHaveAttribute('aria-valuetext', '12.345 秒');
    start.focus();
    await user.keyboard('{ArrowRight}');
    expect(input('开始（秒）')).toHaveValue(0.001);
    end.focus();
    await user.keyboard('{ArrowLeft}');
    expect(input('结束（秒）')).toHaveValue(12.344);

    setRange('2', '2.001');
    start.focus();
    await user.keyboard('{ArrowRight}');
    expect(start).toHaveAttribute('aria-valuenow', '2000');
    expect(end).toHaveAttribute('aria-valuenow', '2001');
    expect(screen.getByText('选段时长 0.001 秒')).toBeVisible();
  });

  it.each(['touch', 'mouse'])('%s 拖动按缩放后的屏幕距离独立更新起止把手', (pointerType) => {
    const view = render(preview(source, handlers()));
    loadMetadata(view.container, 10);
    const start = screen.getByRole('slider', { name: '选段开始' });
    const end = screen.getByRole('slider', { name: '选段结束' });
    const track = start.closest('.audio-trim-range')!;
    vi.spyOn(track, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 20, 120, 34));
    const capture = vi.fn();
    Object.defineProperty(start, 'setPointerCapture', { value: capture });
    const pointer = (target: HTMLElement, type: string, clientX: number, pointerId = 1) => {
      const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX, button: 0 });
      Object.defineProperties(event, {
        pointerType: { value: pointerType },
        pointerId: { value: pointerId },
      });
      fireEvent(target, event);
    };

    pointer(start, 'pointerdown', 20);
    expect(capture).toHaveBeenCalledExactlyOnceWith(1);
    pointer(start, 'pointermove', 44, 2);
    expect(start).toHaveAttribute('aria-valuenow', '0');
    pointer(start, 'pointermove', 44);
    pointer(start, 'pointerup', 44);
    expect(input('开始（秒）')).toHaveValue(2);
    expect(input('结束（秒）')).toHaveValue(10);

    pointer(end, 'pointerdown', 140);
    pointer(end, 'pointermove', 104);
    pointer(end, 'pointercancel', 104);
    pointer(end, 'pointermove', 68);
    expect(input('开始（秒）')).toHaveValue(2);
    expect(input('结束（秒）')).toHaveValue(7);
  });

  it('提示无效范围并阻止试听和保存，重置恢复完整范围', () => {
    const callbacks = handlers();
    const view = render(preview(source, callbacks));
    loadMetadata(view.container);
    for (const [start, end] of [
      ['3', '3'],
      ['4', '3'],
      ['-1', '1'],
      ['0', '13'],
      ['', '1'],
    ]) {
      setRange(start, end);
      expect(screen.getByRole('alert')).toHaveTextContent('开始必须小于结束');
      expect(button('试听选段')).toBeDisabled();
      expect(button('保存为新节点')).toBeDisabled();
    }
    expect(callbacks.onConfirm).not.toHaveBeenCalled();
    fireEvent.click(button('重置'));
    expect(input('开始（秒）')).toHaveValue(0);
    expect(input('结束（秒）')).toHaveValue(12.345);
    expect(screen.getByText('选段时长 12.345 秒')).toBeVisible();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('从选段起点播放，在结束点暂停并归位，原播放进度仍可定位', async () => {
    const view = render(preview(source, handlers()));
    const audio = loadMetadata(view.container);
    setRange('1.25', '2.75');
    await act(async () => fireEvent.click(button('试听选段')));
    expect(audio.currentTime).toBe(1.25);
    expect(audio.play).toHaveBeenCalledOnce();
    audio.currentTime = 2.749;
    fireEvent.timeUpdate(audio);
    expect(audio.pause).not.toHaveBeenCalled();
    expect(button('停止试听')).toBeVisible();
    audio.currentTime = 2.8;
    fireEvent.timeUpdate(audio);
    expect(audio.pause).toHaveBeenCalledOnce();
    expect(audio.currentTime).toBe(2.75);
    expect(button('试听选段')).toBeVisible();
    fireEvent.change(screen.getByRole('slider', { name: '音频播放进度' }), {
      target: { value: '6' },
    });
    expect(audio.currentTime).toBe(6);
  });

  it('播放源失败仍提供重新加载，保存失败保留选段供重试', async () => {
    const callbacks = handlers();
    callbacks.onConfirm.mockRejectedValueOnce(new Error('模拟保存失败'));
    const view = render(preview(source, callbacks));
    expect(screen.getByRole('status')).toHaveTextContent('正在加载音频');
    expect(button('保存为新节点')).toBeDisabled();
    const failedAudio = view.container.querySelector('audio')!;
    fireEvent.error(failedAudio);
    fireEvent.click(await screen.findByRole('button', { name: '重新加载' }));
    expect(loadMetadata(view.container)).not.toBe(failedAudio);
    setRange('0.5', '5.125');
    fireEvent.click(button('保存为新节点'));
    expect(await screen.findByRole('alert')).toHaveTextContent('模拟保存失败');
    expect(callbacks.onCancel).not.toHaveBeenCalled();
    expect(input('开始（秒）')).toHaveValue(0.5);
    expect(input('结束（秒）')).toHaveValue(5.125);
    fireEvent.click(button('保存为新节点'));
    await waitFor(() => expect(callbacks.onCancel).toHaveBeenCalledOnce());
    expect(callbacks.onConfirm.mock.calls.map(([range]) => range)).toEqual([
      { startMs: 500, endMs: 5125 },
      { startMs: 500, endMs: 5125 },
    ]);
  });

  it('无有效时长时禁用裁剪并提供重新加载', () => {
    const view = render(preview(source, handlers()));
    const failedAudio = loadMetadata(view.container, Infinity);
    expect(screen.getByRole('alert')).toHaveTextContent('无法读取有效的音频时长');
    expect(button('保存为新节点')).toBeDisabled();
    fireEvent.click(button('重新加载'));
    expect(loadMetadata(view.container)).not.toBe(failedAudio);
    expect(button('保存为新节点')).toBeEnabled();
  });

  it('切换版本中止旧保存且不会让迟到结果关闭新选段', async () => {
    const callbacks = handlers();
    const save = deferred();
    callbacks.onConfirm.mockReturnValue(save.promise);
    const view = render(preview(source, callbacks));
    loadMetadata(view.container);
    fireEvent.click(button('保存为新节点'));
    const signal = callbacks.onConfirm.mock.calls[0][1];
    const next = {
      ...source,
      latestVersion: 3,
      contentUrl: '/v1/assets/synthetic-audio/versions/3/content',
    };
    view.rerender(preview(next, callbacks));
    expect(signal.aborted).toBe(true);
    expect(loadMetadata(view.container, 8).src).toMatch(/\/versions\/3\/content$/);
    await act(async () => save.resolve());
    expect(callbacks.onCancel).not.toHaveBeenCalled();
    expect(input('结束（秒）')).toHaveValue(8);
  });

  it('取消中止保存，关闭选段后原播放器继续存在', async () => {
    const callbacks = handlers();
    const save = deferred();
    callbacks.onConfirm.mockReturnValue(save.promise);
    const view = render(preview(source, callbacks));
    const audio = loadMetadata(view.container);
    fireEvent.click(button('保存为新节点'));
    const signal = callbacks.onConfirm.mock.calls[0][1];
    fireEvent.click(button('取消'));
    expect(callbacks.onCancel).toHaveBeenCalledOnce();
    view.rerender(preview(source));
    expect(signal.aborted).toBe(true);
    await act(async () => save.resolve());
    expect(callbacks.onCancel).toHaveBeenCalledOnce();
    expect(view.container.querySelector('audio')).toBe(audio);
    expect(button('播放音频')).toBeEnabled();
    expect(screen.queryByRole('slider', { name: '选段开始' })).not.toBeInTheDocument();
  });
});
