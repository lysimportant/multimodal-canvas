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
  it('按创建图片节点 -> 选模型（搜索/分组） -> 调参数 -> 生成 -> Ctrl+拖动多选 -> 空格聚焦顺序展示并持久化已读', () => {
    const onClose = vi.fn();
    const onDemoSpaceFocus = vi.fn(() => true);
    expect(hasCompletedCanvasOnboarding()).toBe(false);

    render(<CanvasOnboardingTour open onClose={onClose} onDemoSpaceFocus={onDemoSpaceFocus} />);
    expect(screen.getByText('第一步：点击新建图片节点')).toBeVisible();

    fireEvent.click(screen.getByRole('button', { name: '下一步' }));
    expect(screen.getByText('第二步：选择图片模型')).toBeVisible();

    fireEvent.click(screen.getByRole('button', { name: '下一步' }));
    expect(screen.getByText('第三步：调整生成参数')).toBeVisible();

    fireEvent.click(screen.getByRole('button', { name: '下一步' }));
    expect(screen.getByText('第四步：点击开始生成')).toBeVisible();

    fireEvent.click(screen.getByRole('button', { name: '下一步' }));
    expect(screen.getByText('第五步：按住 Ctrl + 鼠标拖动多选节点')).toBeVisible();

    fireEvent.click(screen.getByRole('button', { name: '下一步' }));
    expect(screen.getByText('第六步：点击节点后按空格自动聚焦')).toBeVisible();

    fireEvent.click(screen.getByRole('button', { name: '演示一遍' }));
    expect(onDemoSpaceFocus).toHaveBeenCalledOnce();
    expect(screen.getByText(/已演示：视口已自动居中聚焦到当前节点/)).toBeVisible();

    fireEvent.click(screen.getByRole('button', { name: '完成引导' }));
    expect(onClose).toHaveBeenCalledOnce();
    expect(hasCompletedCanvasOnboarding()).toBe(true);
  });

  it('画布暂无节点时点击空格聚焦演示会提示新建并单击节点后按 Space', () => {
    const onDemoSpaceFocus = vi.fn(() => false);
    render(<CanvasOnboardingTour open onClose={vi.fn()} onDemoSpaceFocus={onDemoSpaceFocus} />);

    for (let i = 0; i < 5; i += 1) {
      fireEvent.click(screen.getByRole('button', { name: '下一步' }));
    }

    expect(screen.getByText('第六步：点击节点后按空格自动聚焦')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '演示一遍' }));
    expect(onDemoSpaceFocus).toHaveBeenCalledOnce();
    expect(screen.getByText(/当前画布暂无节点；新建并单击任意节点/)).toBeVisible();
  });
});
