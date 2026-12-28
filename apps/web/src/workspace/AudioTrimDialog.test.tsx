import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { Asset } from '@multimodal-canvas/domain';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AudioTrimDialog } from './AudioTrimDialog';
import * as downloads from './node-asset-download';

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
const audioFile = { blob: new Blob(['audio'], { type: 'audio/wav' }), filename: 'audio.wav' };
const createObjectURL = vi.fn();
const revokeObjectURL = vi.fn();

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function handlers() {
  return {
    onCancel: vi.fn(),
    onConfirm: vi
      .fn<(range: { startMs: number; endMs: number }, signal: AbortSignal) => Promise<void>>()
      .mockResolvedValue(undefined),
  };
}

function dialog() {
  return screen.getByRole('dialog', { name: '裁剪音频' });
}

function button(name: string) {
  return within(dialog()).getByRole('button', { name });
}

function input(name: string) {
  return within(dialog()).getByRole('spinbutton', { name });
}

async function loadMetadata(duration = 12.345) {
  await waitFor(() => {
    expect(dialog()).toBeVisible();
    expect(dialog().querySelector('audio')).not.toBeNull();
  });
  const audio = dialog().querySelector('audio')!;
  Object.defineProperty(audio, 'duration', { configurable: true, value: duration });
  fireEvent.loadedMetadata(audio);
  return audio;
}

function setRange(start: string, end: string) {
  fireEvent.change(input('开始（秒）'), { target: { value: start } });
  fireEvent.change(input('结束（秒）'), { target: { value: end } });
}

beforeEach(() => {
  createObjectURL.mockReset().mockReturnValue('blob:audio-trim-2');
  revokeObjectURL.mockReset();
  vi.stubGlobal(
    'URL',
    class extends URL {
      static createObjectURL = createObjectURL;
      static revokeObjectURL = revokeObjectURL;
    },
  );
  vi.spyOn(downloads, 'fetchNodeAssetDownload').mockResolvedValue(audioFile);
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('音频裁剪弹窗', () => {
  it('读取固定版本，将秒数转换为整数毫秒，保存只提交一次且成功后释放预览', async () => {
    const callbacks = handlers();
    const save = deferred<void>();
    callbacks.onConfirm.mockReturnValue(save.promise);
    render(<AudioTrimDialog asset={source} {...callbacks} />);
    expect(within(dialog()).getByRole('status')).toHaveTextContent('正在加载音频');
    expect(button('保存为新节点')).toBeDisabled();
    expect(await loadMetadata()).toHaveAttribute('src', 'blob:audio-trim-2');
    expect(downloads.fetchNodeAssetDownload).toHaveBeenCalledExactlyOnceWith(
      source,
      expect.any(AbortSignal),
    );
    setRange('1.234', '4.567');
    expect(within(dialog()).getByText('选段时长 3.333 秒')).toBeVisible();
    fireEvent.click(button('保存为新节点'));
    fireEvent.click(button('保存为新节点'));
    expect(callbacks.onConfirm).toHaveBeenCalledExactlyOnceWith(
      { startMs: 1234, endMs: 4567 },
      expect.any(AbortSignal),
    );
    const signal = callbacks.onConfirm.mock.calls[0][1];
    await act(async () => save.resolve(undefined));
    expect(callbacks.onCancel).toHaveBeenCalledOnce();
    expect(signal.aborted).toBe(false);
    expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:audio-trim-2');
  });

  it('提示无效范围并阻止试听和保存，重置恢复完整范围', async () => {
    const callbacks = handlers();
    render(<AudioTrimDialog asset={source} {...callbacks} />);
    await loadMetadata();
    for (const [start, end] of [
      ['3', '3'],
      ['4', '3'],
      ['-1', '1'],
      ['0', '13'],
      ['', '1'],
    ]) {
      setRange(start, end);
      expect(within(dialog()).getByRole('alert')).toHaveTextContent('开始必须小于结束');
      expect(button('试听选段')).toBeDisabled();
      expect(button('保存为新节点')).toBeDisabled();
    }
    expect(callbacks.onConfirm).not.toHaveBeenCalled();
    fireEvent.click(button('重置'));
    expect(input('开始（秒）')).toHaveValue(0);
    expect(input('结束（秒）')).toHaveValue(12.345);
    expect(within(dialog()).getByText('选段时长 12.345 秒')).toBeVisible();
    expect(within(dialog()).queryByRole('alert')).not.toBeInTheDocument();
  });

  it('从选段起点播放，在结束点暂停并归位', async () => {
    render(<AudioTrimDialog asset={source} {...handlers()} />);
    const audio = await loadMetadata();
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
  });

  it('取消时中止下载，忽略之后返回的文件且不创建预览 URL', async () => {
    const download = deferred<typeof audioFile>();
    const fetch = vi.mocked(downloads.fetchNodeAssetDownload).mockReturnValue(download.promise);
    const callbacks = handlers();
    render(<AudioTrimDialog asset={source} {...callbacks} />);
    const signal = fetch.mock.calls[0][1];
    fireEvent.click(button('取消'));
    expect(signal?.aborted).toBe(true);
    expect(callbacks.onCancel).toHaveBeenCalledOnce();
    expect(callbacks.onConfirm).not.toHaveBeenCalled();
    await act(async () => download.resolve(audioFile));
    expect(createObjectURL).not.toHaveBeenCalled();
  });

  it('加载失败可以重新下载，保存失败保留选段供重试', async () => {
    const fetch = vi.mocked(downloads.fetchNodeAssetDownload);
    fetch.mockRejectedValueOnce(new Error('模拟下载失败'));
    const callbacks = handlers();
    callbacks.onConfirm.mockRejectedValueOnce(new Error('模拟保存失败'));
    render(<AudioTrimDialog asset={source} {...callbacks} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('模拟下载失败');
    fireEvent.click(button('重新加载'));
    await loadMetadata();
    expect(fetch).toHaveBeenCalledTimes(2);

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

  it('切换版本时中止旧保存并释放旧预览，旧回包不会关闭新弹窗', async () => {
    createObjectURL.mockReturnValueOnce('blob:old-version').mockReturnValueOnce('blob:new-version');
    const callbacks = handlers();
    const save = deferred<void>();
    callbacks.onConfirm.mockReturnValue(save.promise);
    const view = render(<AudioTrimDialog asset={source} {...callbacks} />);
    await loadMetadata();
    fireEvent.click(button('保存为新节点'));
    const signal = callbacks.onConfirm.mock.calls[0][1];
    const next = {
      ...source,
      latestVersion: 3,
      contentUrl: '/v1/assets/synthetic-audio/versions/3/content',
    };
    view.rerender(<AudioTrimDialog asset={next} {...callbacks} />);
    expect(signal.aborted).toBe(true);
    expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:old-version');
    expect(await loadMetadata(8)).toHaveAttribute('src', 'blob:new-version');
    expect(downloads.fetchNodeAssetDownload).toHaveBeenLastCalledWith(
      next,
      expect.any(AbortSignal),
    );
    await act(async () => save.resolve(undefined));
    expect(callbacks.onCancel).not.toHaveBeenCalled();
    expect(input('结束（秒）')).toHaveValue(8);
    view.unmount();
    expect(revokeObjectURL.mock.calls).toEqual([['blob:old-version'], ['blob:new-version']]);
  });
});
