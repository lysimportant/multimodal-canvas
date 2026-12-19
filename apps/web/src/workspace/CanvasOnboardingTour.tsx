import { Button, Tour, type TourProps, type TourStepProps } from 'antd';
import { useCallback, useMemo, useState } from 'react';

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

const kbdStyle = {
  display: 'inline-block',
  padding: '1px 6px',
  borderRadius: 4,
  border: '1px solid var(--mc-border)',
  background: 'var(--mc-surface-soft)',
  color: 'var(--mc-text)',
  fontSize: 12,
  fontWeight: 600,
  lineHeight: 1.4,
} as const;

export type CanvasOnboardingTourProps = {
  open: boolean;
  onClose: () => void;
  /** 可选演示回调：由画布尝试聚焦一个示例节点，返回是否已演示。 */
  onDemoSpaceFocus?: () => boolean;
};

/**
 * 画布新手引导：按实际创作顺序依次介绍创建图片节点、搜索与分组选模型、设置生成参数、
 * 点击开始生成、按住 Ctrl + 鼠标拖动多选节点，以及点击节点后按空格自动聚焦。
 */
export function CanvasOnboardingTour({
  open,
  onClose,
  onDemoSpaceFocus,
}: CanvasOnboardingTourProps) {
  const [demoFeedback, setDemoFeedback] = useState<string | null>(null);

  const handleDemoSpaceFocus = useCallback(() => {
    const focused = onDemoSpaceFocus?.() ?? false;
    setDemoFeedback(
      focused
        ? '已演示：视口已自动居中聚焦到当前节点（自动聚焦最高放大至 90%）。'
        : '当前画布暂无节点；新建并选中任意节点（提示词框未聚焦时），按 Space 空格键即可体验。',
    );
  }, [onDemoSpaceFocus]);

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
        nextButtonProps: { children: '下一步' },
      },
      {
        title: '第五步：按住 Ctrl + 鼠标拖动多选节点',
        description: (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div>
              在画布空白处按住 <kbd style={kbdStyle}>Ctrl</kbd>（macOS 为{' '}
              <kbd style={kbdStyle}>Cmd</kbd>
              ）并拖动鼠标左键即可框选多个节点，选中后可在上方批量操作条一键新建分组、整体拖动或删除。
            </div>
            <div style={{ fontSize: 12, color: 'var(--mc-text-muted)' }}>
              提示：按住 <kbd style={kbdStyle}>Ctrl</kbd> + 鼠标左键拖动
              即可快速选多，松开鼠标自动恢复画布平移。
            </div>
          </div>
        ),
        target: tourTarget('.react-flow__pane, .canvas-area'),
        prevButtonProps: { children: '上一步' },
        nextButtonProps: { children: '下一步' },
      },
      {
        title: '第六步：选中节点后按空格自动聚焦',
        description: (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div>
              选中节点且下方提示词输入框未聚焦时，随时按下 <kbd style={kbdStyle}>Space</kbd>
              （空格键）即可自动居中并适度放大聚焦到该节点（自动聚焦最高放大至 90%，不会过大）。
            </div>
            <div style={{ fontSize: 12, color: 'var(--mc-text-muted)' }}>
              ① 选中节点（提示词框未聚焦） → ② 按 <kbd style={kbdStyle}>Space</kbd> 空格 → ③
              自动聚焦（≤ 90%）
            </div>
            <div style={{ fontSize: 12, color: 'var(--mc-text-muted)' }}>
              光标在提示词输入框内打字时按空格保持正常输入；点击节点切回节点焦点后，可随时再次按空格聚焦。
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <Button size="small" type="primary" ghost onClick={handleDemoSpaceFocus}>
                演示一遍
              </Button>
              {demoFeedback && (
                <span style={{ fontSize: 12, color: 'var(--mc-text)' }}>{demoFeedback}</span>
              )}
            </div>
          </div>
        ),
        target: tourTarget('.react-flow__node, .canvas-area'),
        prevButtonProps: { children: '上一步' },
        nextButtonProps: { children: '完成引导' },
      },
    ],
    [demoFeedback, handleDemoSpaceFocus],
  );

  const handleClose = () => {
    setDemoFeedback(null);
    markCanvasOnboardingCompleted();
    onClose();
  };

  return (
    <Tour open={open} onClose={handleClose} onChange={() => setDemoFeedback(null)} steps={steps} />
  );
}
