import { ViewportPortal } from '@xyflow/react';
import { memo, useEffect, useState } from 'react';
import { MAX_UPLOAD_SIZE_BYTES } from '../upload-utils';
import './canvas-upload-previews.css';

export type PendingCanvasUpload = {
  id: string;
  file: File;
  position: { x: number; y: number };
  width: number;
  height: number;
};

/** 预览随视口移动。File 和临时 URL 不写入真实节点、草稿或历史。 */
const UploadPreview = memo(function UploadPreview({ slot }: { slot: PendingCanvasUpload }) {
  const { file, position, width, height } = slot;
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    if (!/^image\/(png|jpe?g|webp|gif|avif|bmp)$/i.test(file.type)) return;
    if (!file.size || file.size > MAX_UPLOAD_SIZE_BYTES || !URL.createObjectURL) return;
    let preview: string;
    try {
      preview = URL.createObjectURL(file);
    } catch {
      return;
    }
    setUrl(preview);
    return () => URL.revokeObjectURL(preview);
  }, [file]);

  return (
    <div
      className="canvas-upload-preview"
      style={{ left: position.x, top: position.y, width, height }}
    >
      {url && (
        <img alt="" src={url} loading="lazy" decoding="async" onError={() => setUrl(undefined)} />
      )}
      <span role="status">正在上传 {file.name}</span>
    </div>
  );
});

export function CanvasUploadPreviews({ slots }: { slots: PendingCanvasUpload[] }) {
  return (
    <ViewportPortal>
      {slots.map((slot) => (
        <UploadPreview key={slot.id} slot={slot} />
      ))}
    </ViewportPortal>
  );
}
