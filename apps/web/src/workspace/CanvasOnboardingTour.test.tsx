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
  it('展示分步新手引导并在完成时持久化已读标记', () => {
    const onClose = vi.fn();
    expect(hasCompletedCanvasOnboarding()).toBe(false);

    render(<CanvasOnboardingTour open onClose={onClose} />);
    expect(screen.getByText('欢迎使用多模态创作画布')).toBeVisible();

    fireEvent.click(screen.getByRole('button', { name: '开始了解' }));
    expect(screen.getByText('选择模型与生成参数')).toBeVisible();

    fireEvent.click(screen.getByRole('button', { name: '下一步' }));
    expect(screen.getByText('输入提示词与参考素材')).toBeVisible();

    fireEvent.click(screen.getByRole('button', { name: '下一步' }));
    expect(screen.getByText('一键生成内容')).toBeVisible();

    fireEvent.click(screen.getByRole('button', { name: '下一步' }));
    expect(screen.getByText('画布工具栏')).toBeVisible();

    fireEvent.click(screen.getByRole('button', { name: '完成引导' }));
    expect(onClose).toHaveBeenCalledOnce();
    expect(hasCompletedCanvasOnboarding()).toBe(true);
  });
});
