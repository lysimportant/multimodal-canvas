import { Button } from '@multimodal-canvas/ui';
import { Image as ImageIcon } from 'lucide-react';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { create } from 'zustand';

import {
  getAuthSessionGeneration,
  readStoredAuthSession,
  subscribeAuthSession,
} from '../auth-client';
import {
  prepareBackgroundImage,
  readBackgroundImage,
  writeBackgroundImage,
} from './CanvasBackgroundImageStorage';
import type { CanvasBackground } from './contracts';
import './CanvasBackgroundImage.css';

const currentUserId = () => readStoredAuthSession()?.user.id;

type ImageOperation = {
  userId: string;
  generation: number;
  busy: boolean;
  error?: string;
};

const useImageState = create<{ revision: number; operation?: ImageOperation }>(() => ({
  revision: 0,
}));

function useBackgroundImage() {
  const userId = useSyncExternalStore(subscribeAuthSession, currentUserId, currentUserId);
  const revision = useImageState((state) => state.revision);
  const [stored, setStored] = useState<{
    userId: string;
    image: Blob | null;
    error?: string;
  }>();
  useEffect(() => {
    if (!userId) {
      setStored(undefined);
      return;
    }
    let active = true;
    void readBackgroundImage(userId).then(
      (image) => {
        if (active) setStored({ userId, image });
      },
      () => {
        if (active) {
          setStored({ userId, image: null, error: '本机背景图片读取失败，可以重新选择图片' });
        }
      },
    );
    return () => {
      active = false;
    };
  }, [revision, userId]);
  return { userId, stored: stored?.userId === userId ? stored : undefined };
}

export function CanvasBackgroundImage() {
  const { userId, stored } = useBackgroundImage();
  const [source, setSource] = useState<{ userId: string; image: Blob; url: string }>();
  const image = stored?.image;
  useEffect(() => {
    if (!userId || !image) {
      setSource(undefined);
      return;
    }
    const url = URL.createObjectURL(image);
    setSource({ userId, image, url });
    return () => URL.revokeObjectURL(url);
  }, [image, userId]);

  if (!source || source.userId !== userId || source.image !== image) return null;
  return (
    <img
      className="canvas-background-image"
      data-testid="canvas-background-image"
      src={source.url}
      alt=""
      aria-hidden="true"
      draggable={false}
    />
  );
}

async function changeBackgroundImage(
  userId: string,
  generation: number,
  file: File | null,
  onCommit: () => void,
) {
  const isCurrent = () => currentUserId() === userId && getAuthSessionGeneration() === generation;
  if (!isCurrent()) return;
  const running = useImageState.getState().operation;
  if (running?.busy && running.userId === userId && running.generation === generation) return;
  const operation = { userId, generation, busy: true };
  useImageState.setState({ operation });
  let error: string | undefined;
  try {
    let image: Blob | null = null;
    if (file) {
      try {
        image = await prepareBackgroundImage(file);
      } catch (reason) {
        error = reason instanceof Error ? reason.message : '背景图片处理失败，请重试';
        return;
      }
    }
    if (!isCurrent()) return;
    await writeBackgroundImage(userId, image);
    useImageState.setState((state) => ({ revision: state.revision + 1 }));
    if (isCurrent()) onCommit();
  } catch {
    error = '本机背景图片保存失败，请重试';
  } finally {
    if (useImageState.getState().operation === operation) {
      useImageState.setState({
        operation: { userId, generation, busy: false, ...(error ? { error } : {}) },
      });
    }
  }
}

export function CanvasBackgroundImageControl({
  canvasBackground,
  onBackgroundChange,
}: {
  canvasBackground: CanvasBackground;
  onBackgroundChange: (background: CanvasBackground) => void;
}) {
  const { userId, stored } = useBackgroundImage();
  const operation = useImageState((state) => state.operation);
  const activeOperation =
    operation && operation.userId === userId && operation.generation === getAuthSessionGeneration()
      ? operation
      : undefined;
  const pickerHost = useRef<HTMLSpanElement>(null);
  const openPicker = useRef<() => void>(undefined);
  const hasImage = Boolean(stored?.image);
  const error = activeOperation?.error ?? stored?.error;

  useEffect(() => {
    const host = pickerHost.current;
    if (!host || !userId) return;
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/*';
    input.tabIndex = -1;
    input.className = 'canvas-background-image-input';
    input.setAttribute('aria-label', '选择背景图片');
    host.append(input);
    let mounted = true;
    let openedGeneration: number | undefined;
    const finish = () => {
      openedGeneration = undefined;
      input.value = '';
      if (mounted) host.append(input);
      else dispose();
    };
    const select = () => {
      const file = input.files?.[0];
      const generation = openedGeneration ?? getAuthSessionGeneration();
      finish();
      if (file)
        void changeBackgroundImage(userId, generation, file, () => onBackgroundChange('image'));
    };

    input.addEventListener('change', select);
    input.addEventListener('cancel', finish);
    const dispose = () => {
      input.removeEventListener('change', select);
      input.removeEventListener('cancel', finish);
      input.remove();
    };
    openPicker.current = () => {
      if (openedGeneration !== undefined) return;
      openedGeneration = getAuthSessionGeneration();
      // 原生选择器可能让外观浮层关闭。输入移到文档根后，结果仍交给发起选择的账户。
      document.body.append(input);
      input.click();
    };
    return () => {
      mounted = false;
      openPicker.current = undefined;
      if (openedGeneration === undefined) dispose();
    };
  }, [onBackgroundChange, userId]);

  return (
    <div className="canvas-background-image-control">
      <span className="canvas-background-image-input-host" ref={pickerHost} />
      <div className="canvas-background-image-actions">
        <Button
          type="button"
          variant="ghost"
          disabled={!userId || activeOperation?.busy}
          aria-pressed={hasImage ? canvasBackground === 'image' : undefined}
          onClick={() => (hasImage ? onBackgroundChange('image') : openPicker.current?.())}
        >
          <ImageIcon size={14} aria-hidden="true" />
          {hasImage ? '图片背景' : '选择图片'}
        </Button>
        {hasImage && (
          <>
            <Button
              type="button"
              variant="ghost"
              disabled={activeOperation?.busy}
              onClick={() => openPicker.current?.()}
            >
              更换图片
            </Button>
            <Button
              type="button"
              variant="ghost"
              disabled={activeOperation?.busy}
              onClick={() => {
                if (!userId) return;
                void changeBackgroundImage(userId, getAuthSessionGeneration(), null, () => {
                  if (canvasBackground === 'image') onBackgroundChange('dots');
                });
              }}
            >
              移除图片
            </Button>
          </>
        )}
      </div>
      {activeOperation?.busy ? <span role="status">正在更新背景图片…</span> : null}
      {error ? <span role="alert">{error}</span> : null}
    </div>
  );
}
