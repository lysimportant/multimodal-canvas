import { ViewportPortal } from '@xyflow/react';
import { memo, useEffect, useState } from 'react';
import { getAuthSessionGeneration } from '../auth-client';
import type { UploadImagePreview } from './upload-image-preview-codec';
import {
  canPreviewUploadImage,
  prepareUploadImage,
  releasePreparedUploadImage,
} from './upload-image-preview';
import { useThumbnailVisibility } from './use-thumbnail-visibility';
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
  const eligible = canPreviewUploadImage(file);
  const { pending, placeholder } = useThumbnailVisibility(eligible ? slot.id : undefined);
  useEffect(() => {
    if (!eligible || pending || !URL.createObjectURL) return;
    const abort = new AbortController();
    const generation = getAuthSessionGeneration();
    let objectUrl: string | undefined;
    let prepared: UploadImagePreview | undefined;
    void prepareUploadImage(file, generation, abort.signal)
      .then((image) => {
        if (!image) return;
        if (abort.signal.aborted || generation !== getAuthSessionGeneration()) {
          releasePreparedUploadImage(file, image);
          return;
        }
        prepared = image;
        objectUrl = URL.createObjectURL(image.blob);
        setUrl(objectUrl);
      })
      .catch(() => {
        // 尚未生成预览时保留文件名和上传状态。
      });
    return () => {
      abort.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      if (prepared) releasePreparedUploadImage(file, prepared);
    };
  }, [eligible, file, pending]);

  return (
    <div
      className="canvas-upload-preview"
      ref={placeholder}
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
