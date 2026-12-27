import { useMemo, useRef, useState } from 'react';
import { Copy, Eye, X } from 'lucide-react';
import { Button, Dialog, DialogClose, DialogContent, DialogTitle } from '@multimodal-canvas/ui';
import type { NodeResourceRef, PromptDocument } from '@multimodal-canvas/domain';
import type { ConnectedPromptAsset } from './connected-prompt-assets';
import type { VideoPromptReferenceContext } from './video-prompt-reference-labels';
import { previewVideoPrompt } from './video-prompt-preview';
import './video-prompt-preview.css';

function selectPromptText(body: HTMLPreElement) {
  const selection = body.ownerDocument.getSelection();
  if (!selection) return false;
  const range = body.ownerDocument.createRange();
  range.selectNodeContents(body);
  selection.removeAllRanges();
  selection.addRange(range);
  return true;
}

function PromptPreviewBody({ text }: { text: string }) {
  const bodyRef = useRef<HTMLPreElement>(null);
  const copyAttempt = useRef(0);
  const [feedback, setFeedback] = useState('');

  const copy = async () => {
    const body = bodyRef.current;
    if (!body) return;
    const attempt = ++copyAttempt.current;
    const isCurrent = () => bodyRef.current === body && copyAttempt.current === attempt;
    setFeedback('');
    try {
      if (!navigator.clipboard?.writeText) throw new Error('剪贴板不可用');
      await navigator.clipboard.writeText(text);
      if (isCurrent()) setFeedback('已复制完整提示词。');
    } catch {
      if (!isCurrent()) return;
      body.focus({ preventScroll: true });
      setFeedback(
        selectPromptText(body)
          ? '已选中正文，请按 Ctrl+C 或 ⌘C 手动复制。'
          : '自动复制失败，请选择正文后手动复制。',
      );
    }
  };

  return (
    <>
      <div className="video-prompt-preview-actions">
        <Button type="button" onClick={() => void copy()}>
          <Copy size={14} aria-hidden="true" />
          复制完整提示词
        </Button>
        <span className="video-prompt-preview-copy-feedback" role="status">
          {feedback}
        </span>
      </div>
      <pre
        ref={bodyRef}
        className="video-prompt-preview-text"
        tabIndex={0}
        aria-label="真实提示词正文"
        onKeyDown={(event) => {
          if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return;
          if (event.key.toLowerCase() !== 'a') return;
          event.preventDefault();
          event.stopPropagation();
          selectPromptText(event.currentTarget);
        }}
      >
        {text}
      </pre>
    </>
  );
}

/** 视频输入框中的只读提交正文预览，始终读取当前本地草稿。 */
export function VideoPromptPreview({
  document,
  context,
  connectedAssets,
  resourceRefs,
  projectionError,
}: {
  document: PromptDocument;
  context: VideoPromptReferenceContext;
  connectedAssets?: readonly ConnectedPromptAsset[];
  resourceRefs?: readonly NodeResourceRef[];
  projectionError?: string;
}) {
  const [open, setOpen] = useState(false);
  const preview = useMemo(() => {
    if (!open) return {};
    try {
      if (projectionError) throw new Error(projectionError);
      return { text: previewVideoPrompt(document, context, connectedAssets, resourceRefs) };
    } catch (error) {
      return { error: error instanceof Error ? error.message : '提示词转换失败，请检查引用资源。' };
    }
  }, [open, document, context, connectedAssets, resourceRefs, projectionError]);
  return (
    <>
      <Button
        type="button"
        className="video-prompt-preview-trigger"
        onClick={() => setOpen(true)}
        aria-label="真提示词"
        title="真提示词"
      >
        <Eye size={14} aria-hidden="true" />
        <span>真提示词</span>
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent
          className="video-prompt-preview-dialog nodrag nopan nowheel"
          aria-describedby={undefined}
          onPointerDown={(event) => event.stopPropagation()}
          onWheel={(event) => event.stopPropagation()}
        >
          <div className="video-prompt-preview-header">
            <DialogTitle>真实提示词</DialogTitle>
            <DialogClose asChild>
              <Button type="button" aria-label="关闭真实提示词">
                <X size={16} aria-hidden="true" />
              </Button>
            </DialogClose>
          </div>
          <p className="video-prompt-preview-description">
            按当前模型和资源顺序，将输入框中的 @引用转换为提交正文。
          </p>
          {preview.error ? (
            <p role="alert">{preview.error}</p>
          ) : preview.text?.trim() ? (
            <PromptPreviewBody key={preview.text} text={preview.text} />
          ) : (
            <p role="status">输入框中暂无提示词。</p>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
