import { memo, useLayoutEffect, useState } from 'react';
import { useStoreApi, type NodeProps } from '@xyflow/react';
import type { AssetFlowNode } from '../canvas-utils';
import { NodeHandles } from '../NodeHandles';
import { AssetNode } from './AssetNode';

// 已经呈现的节点不降级。手势期间刚入屏的节点先显示名称和真实端口，
// 全量预览按帧恢复，选中、键盘及指针操作可直接取得完整控件。
const queues = new WeakMap<Element, { pending: Set<() => void>; frameId: number }>();
// 给 60 Hz 的正常帧间隔留一点余量。帧变慢时仍然恢复一个节点。
const smoothFrameIntervalMs = 20;

function createDetailsQueue(area: Element) {
  const pending = new Set<() => void>();
  let previousRevealFrame: number | undefined;

  function flush(frameTime: number) {
    if (area.classList.contains('is-viewport-moving')) {
      previousRevealFrame = undefined;
    } else {
      const smoothFrame =
        previousRevealFrame !== undefined &&
        frameTime - previousRevealFrame <= smoothFrameIntervalMs;
      let budget = smoothFrame ? 2 : 1;
      previousRevealFrame = frameTime;
      for (const reveal of pending) {
        pending.delete(reveal);
        reveal();
        if (--budget === 0) break;
      }
    }
    if (pending.size) queue.frameId = requestAnimationFrame(flush);
    else queues.delete(area);
  }

  const queue = { pending, frameId: requestAnimationFrame(flush) };
  queues.set(area, queue);
  return queue;
}

function deferDetails(area: Element, show: () => void) {
  const queue = queues.get(area) ?? createDetailsQueue(area);
  queue.pending.add(show);
  return () => {
    if (queue.pending.delete(show) && queue.pending.size === 0) {
      cancelAnimationFrame(queue.frameId);
      queues.delete(area);
    }
  };
}

const MotionNode = memo(function MotionNode(props: NodeProps<AssetFlowNode>) {
  const flow = useStoreApi();
  const [area] = useState(() =>
    flow.getState().domNode?.closest('.canvas-area.is-viewport-moving'),
  );
  const [ready, setReady] = useState(!area);
  useLayoutEffect(() => {
    if (!area || ready) return;
    if (props.selected || props.dragging) setReady(true);
    else return deferDetails(area, () => setReady(true));
  }, [area, ready, props.selected, props.dragging]);
  if (ready || props.selected || props.dragging) return <AssetNode {...props} />;
  const { data, id } = props;
  return (
    <div
      className="flow-asset-node canvas-motion-node"
      data-media-type={data.mediaType}
      onPointerEnter={() => setReady(true)}
      onFocusCapture={() => setReady(true)}
    >
      <span>{data.label}</span>
      <NodeHandles
        nodeId={id}
        mediaType={data.mediaType}
        mode={data.mode}
        videoMode={data.videoMode}
        modelAlias={data.modelAlias}
      />
    </div>
  );
});

export const motionNodeTypes = {
  text: MotionNode,
  image: MotionNode,
  video: MotionNode,
  audio: MotionNode,
};
