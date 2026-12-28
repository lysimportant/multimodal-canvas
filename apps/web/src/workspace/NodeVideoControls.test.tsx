import '@testing-library/jest-dom/vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { NodeVideoControls } from './NodeVideoControls';

it('按真实缓冲段绘制，拖动到空隙和换源不会把后段误计为连续可播时间', () => {
  const video = document.createElement('video');
  const ranges = [
    [0, 4],
    [8, 10],
  ];
  Object.defineProperty(video, 'buffered', {
    value: {
      length: 2,
      start: (i: number) => ranges[i]![0],
      end: (i: number) => ranges[i]![1],
    },
  });
  render(
    <NodeVideoControls
      videoRef={{ current: video }}
      playing
      focusPlayback={false}
      onTogglePlayback={vi.fn()}
    >
      {null}
    </NodeVideoControls>,
  );
  const slider = screen.getByRole('slider');
  expect(slider).toBeDisabled();
  expect(slider.style.getPropertyValue('--buffered')).toBe('none');
  Object.defineProperty(video, 'duration', { value: 10 });
  video.currentTime = 2;
  fireEvent.progress(video);
  expect(slider).toHaveAttribute('title', '当前位置已连续缓冲 2.0 秒');
  expect(slider.style.getPropertyValue('--buffered')).toContain(
    '0% 40%, transparent 40%, transparent 80%',
  );
  expect(slider.style.getPropertyValue('--buffered')).toContain('80% 100%');
  fireEvent.change(slider, { target: { value: '6' } });
  expect(video.currentTime).toBe(6);
  expect(slider).toHaveAttribute('title', '当前位置已连续缓冲 0.0 秒');
  ranges[1]![0] = 6;
  fireEvent.canPlay(video);
  expect(slider).toHaveAttribute('title', '当前位置已连续缓冲 4.0 秒');
  fireEvent.emptied(video);
  expect(slider).toBeDisabled();
  expect(slider.style.getPropertyValue('--buffered')).toBe('none');
});
