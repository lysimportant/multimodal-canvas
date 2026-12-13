import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { Asset } from '@multimodal-canvas/domain';
import { AssetPreview } from './AssetPreview';
import { waveformPath } from './AudioWaveform';
import * as downloads from './node-asset-download';

const asset: Asset = {
  id: 'test-audio',
  name: '合成录音',
  mediaType: 'audio',
  mimeType: 'audio/wav',
  contentUrl: '/v1/assets/test-audio/versions/2/content',
  sizeBytes: 128,
  status: 'ready',
  tags: [],
};

function samples(...channels: Float32Array[]) {
  return {
    numberOfChannels: channels.length,
    length: channels[0].length,
    getChannelData: (index: number) => channels[index],
  } as AudioBuffer;
}

function metadata(container: HTMLElement, duration = 12) {
  const player = container.querySelector('audio')!;
  Object.defineProperty(player, 'duration', { value: duration, configurable: true });
  fireEvent.loadedMetadata(player);
  return player;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('静音、轻声、瞬时重音和持续强音按绝对响度分层，反相声道不抵消', () => {
  const track = new Float32Array(640);
  track.fill(0.03, 10, 20);
  track[20] = 1;
  track.fill(1, 30, 40);
  const path = waveformPath(
    samples(
      track,
      track.map((sample) => -sample),
    ),
  );
  const heights = path
    .split('M')
    .slice(1)
    .map((entry) => Number(entry.split('v')[1]));
  expect(heights).toHaveLength(64);
  expect(heights[0]).toBe(0.1);
  expect(heights[1]).toBeGreaterThan(heights[0]);
  expect(heights[2]).toBeGreaterThan(heights[1]);
  expect(heights[3]).toBeGreaterThan(heights[2]);
  expect(waveformPath(samples(track.fill(0.03)))).toContain(
    `M2 ${32 - heights[1] / 2}v${heights[1]}`,
  );
});

it('只对当前地址使用衍生图，切换到冻结版本时从播放源读取并取消上一版加载', async () => {
  const download = vi
    .spyOn(downloads, 'fetchNodeAssetDownload')
    .mockImplementation(() => new Promise(() => {}));
  vi.stubGlobal('OfflineAudioContext', class {});
  const view = (contentUrl: string) => (
    <AssetPreview asset={{ ...asset, contentUrl }} mode="content" audioWaveform />
  );
  const { container, rerender } = render(view('/v1/assets/test-audio/content'));
  metadata(container);
  expect(container.querySelector('.audio-waveform img')?.getAttribute('src')).toMatch(
    /\/derivatives\/waveform$/,
  );
  expect(download).not.toHaveBeenCalled();
  rerender(view(asset.contentUrl));
  metadata(container);
  expect(container.querySelector('.audio-waveform img')).toBeNull();
  expect(download).toHaveBeenCalledTimes(1);
  const [request, signal] = download.mock.calls[0];
  expect(request.contentUrl).toBe(container.querySelector('audio')!.src);
  expect(request.contentUrl).toMatch(/\/versions\/2\/content$/);
  rerender(view('/v1/assets/test-audio/versions/3/content'));
  expect(signal?.aborted).toBe(true);
  expect(screen.getByRole('slider')).toBeDisabled();
  metadata(container, 700);
  expect(download).toHaveBeenCalledTimes(1);
  expect(screen.getByRole('slider')).toBeEnabled();
});

it('波形解码不可用时仍能播放和定位，播放被拒绝可重试，媒体失败保留重新加载', async () => {
  const play = vi
    .spyOn(HTMLMediaElement.prototype, 'play')
    .mockRejectedValueOnce(new Error('blocked'))
    .mockResolvedValue(undefined);
  const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  const onInteractionChange = vi.fn();
  const { container } = render(
    <AssetPreview
      asset={asset}
      mode="content"
      audioWaveform
      onInteractionChange={onInteractionChange}
    />,
  );
  const player = metadata(container);
  const button = screen.getByRole('button', { name: '播放音频' });
  fireEvent.click(button);
  expect(await screen.findByRole('alert')).toHaveTextContent('播放失败');
  fireEvent.click(button);
  expect(play).toHaveBeenCalledTimes(2);
  fireEvent.play(player);
  expect(onInteractionChange).toHaveBeenLastCalledWith(true);
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  const slider = screen.getByRole('slider', { name: '音频播放进度' });
  fireEvent.change(slider, { target: { value: '6' } });
  expect(player.currentTime).toBe(6);
  expect(slider).toHaveAttribute('aria-valuetext', '0:06 / 0:12');
  Object.defineProperty(player, 'paused', { value: false });
  fireEvent.click(screen.getByRole('button', { name: '暂停音频' }));
  expect(pause).toHaveBeenCalledOnce();
  fireEvent.pause(player);
  expect(onInteractionChange).toHaveBeenLastCalledWith(false);
  fireEvent.error(player);
  await waitFor(() => expect(screen.getByRole('button', { name: '重新加载' })).toBeEnabled());
});
