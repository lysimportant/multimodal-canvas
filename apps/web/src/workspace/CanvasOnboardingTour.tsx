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
 * 画布首次使用新手引导：分步介绍模型选择、提示词与参考素材、生成按钮及画布工具栏。
 * 目标区域未挂载时自动退化为居中卡片，不阻断正常操作。
 */
export function CanvasOnboardingTour({ open, onClose }: CanvasOnboardingTourProps) {
  const steps = useMemo<NonNullable<TourProps['steps']>>(
    () => [
      {
        title: '欢迎使用多模态创作画布',
        description:
          '空画布会为你默认准备好一个图片生成节点。你可以自由添加文字、图片、音频和视频节点，并用连线把素材串联起来。',
        target: null,
        nextButtonProps: { children: '开始了解' },
      },
      {
        title: '选择模型与生成参数',
        description:
          '新建节点会自动为你选中一个可用模型；点开下拉框可按名称或分组搜索，点击右侧参数按钮可调整分辨率、比例、时长与生成数量。',
        target: tourTarget('.node-quick-editor-select-group'),
        prevButtonProps: { children: '上一步' },
        nextButtonProps: { children: '下一步' },
      },
      {
        title: '输入提示词与参考素材',
        description:
          '可点击工具按钮上传本地素材、从画布选取或拍照引用，并在提示词中使用 @ 引用素材；使用 Midjourney 模型时，每次粘贴包含 --ar、--s 等参数的提示词都会自动同步到参数面板。',
        target: tourTarget('.resource-mention-editor'),
        prevButtonProps: { children: '上一步' },
        nextButtonProps: { children: '下一步' },
      },
      {
        title: '一键生成内容',
        description:
          '点击「生成」把结果直接写回当前节点；已有结果时也可点击「新节点」保留原结果并分叉生成新版本。',
        target: tourTarget('.node-quick-editor-run'),
        prevButtonProps: { children: '上一步' },
        nextButtonProps: { children: '下一步' },
      },
      {
        title: '画布工具栏',
        description:
          '随时从底部工具栏新建文字、图片、音频或视频节点，或点击「自动适配缩放」快速整理视野。后续可在右上角菜单随时重新打开本引导。',
        target: tourTarget('.canvas-node-tools'),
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
