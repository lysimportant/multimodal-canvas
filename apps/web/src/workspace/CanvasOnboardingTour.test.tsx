import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CANVAS_ONBOARDING_STORAGE_KEY,
  CanvasOnboardingTour,
  hasCompletedCanvasOnboarding,
} from './CanvasOnboardingTour';

beforeEach(() => {
  window.localStorage.removeItem(CANVAS_ONBOARDING_STORAGE_KEY);
});

afterEach(() => {
  cleanup();
  window.localStorage.removeItem(CANVAS_ONBOARDING_STORAGE_KEY);
});

describe('CanvasOnboardingTour', () => {
  it('按创建图片节点 -> 选模型（搜索/分组） -> 调参数 -> 生成顺序展示并持久化已读', () => {
    const onClose = vi.fn();
    expect(hasCompletedCanvasOnboarding()).toBe(false);

    render(<CanvasOnboardingTour open onClose={onClose} />);
    expect(screen.getByText('第一步：点击新建图片节点')).toBeVisible();

    fireEvent.click(screen.getByRole('button', { name: '下一步' }));
    expect(screen.getByText('第二步：选择图片模型')).toBeVisible();

    fireEvent.click(screen.getByRole('button', { name: '下一步' }));
    expect(screen.getByText('第三步：调整生成参数')).toBeVisible();

    fireEvent.click(screen.getByRole('button', { name: '下一步' }));
    expect(screen.getByText('第四步：点击开始生成')).toBeVisible();

    fireEvent.click(screen.getByRole('button', { name: '完成引导' }));
    expect(onClose).toHaveBeenCalledOnce();
    expect(hasCompletedCanvasOnboarding()).toBe(true);
  });
});
