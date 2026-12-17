import { Tour, type TourProps, type TourStepProps } from 'antd';
import { useMemo } from 'react';

export const CANVAS_ONBOARDING_STORAGE_KEY = 'multimodal-canvas:onboarding-tour:v1';

/** 读取是否已完成新手引导；浏览器存储受限时安全回退为未完成。 */
export function hasCompletedCanvasOnboarding(): boolean {
  try {
    return window.localStorage.getItem(CANVAS_ONBOARDING_STORAGE_KEY) === 'done';
  } catch {
    return false;
  }
}

/** 标记新手引导已完成，后续进入画布不再自动弹出。 */
export function markCanvasOnboardingCompleted(): void {
  try {
    window.localStorage.setItem(CANVAS_ONBOARDING_STORAGE_KEY, 'done');
  } catch {
    // 忽略隐私模式或配额限制
  }
}

function tourTarget(selector: string): TourStepProps['target'] {
  return (() => {
    if (typeof document === 'undefined') return null;
    return document.querySelector<HTMLElement>(selector);
  }) as TourStepProps['target'];
}

export type CanvasOnboardingTourProps = {
  open: boolean;
  onClose: () => void;
};

/**
 * 画布新手引导：按实际创作顺序依次介绍创建图片节点、搜索与分组选模型、设置生成参数及点击生成。
 */
export function CanvasOnboardingTour({ open, onClose }: CanvasOnboardingTourProps) {
  const steps = useMemo<NonNullable<TourProps['steps']>>(
    () => [
      {
        title: '第一步：点击新建图片节点',
        description:
          '从底部工具栏点击「图片」图标即可新建图片生成节点（旁边也可随时新建文字、音频和视频节点，右侧按钮可自动适配画布缩放）。',
        target: tourTarget('.canvas-node-tools .media-icon-image, .canvas-node-tools'),
        nextButtonProps: { children: '下一步' },
      },
      {
        title: '第二步：选择图片模型',
        description:
          '点击模型下拉框可选择需要使用的模型；面板顶部支持按模型名称实时搜索，也可以通过右侧分组下拉按分组快速筛选。',
        target: tourTarget('.node-quick-editor-select-group'),
        prevButtonProps: { children: '上一步' },
        nextButtonProps: { children: '下一步' },
      },
      {
        title: '第三步：调整生成参数',
        description:
          '点击这里可以设置输出分辨率、画面比例、时长或 Midjourney 风格化/画质等生成参数，用来控制最终成片的规格与风格效果。',
        target: tourTarget('.node-quick-editor-summary-button'),
        prevButtonProps: { children: '上一步' },
        nextButtonProps: { children: '下一步' },
      },
      {
        title: '第四步：点击开始生成',
        description:
          '填好提示词后点击「生成」即可开始创作，结果会自动显示在节点内；之后可在右上角菜单随时重新打开本引导。',
        target: tourTarget('.node-quick-editor-run'),
        prevButtonProps: { children: '上一步' },
        nextButtonProps: { children: '完成引导' },
      },
    ],
    [],
  );

  const handleClose = () => {
    markCanvasOnboardingCompleted();
    onClose();
  };

  return <Tour open={open} onClose={handleClose} steps={steps} />;
}
