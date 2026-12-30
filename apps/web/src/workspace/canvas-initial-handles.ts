import { Position, type NodeHandle } from '@xyflow/react';

import type { AssetFlowNode } from '../canvas-utils';
import { getNodeHandleLayout } from '../NodeHandles';
import { FLOW_HANDLE_SIZE } from './FlowingCanvasEdge';
import { restingNodeHandleInset } from './node-handle-motion';

// Match the card minimum width in index.css and the full-height handle rule in asset-node.css.
const MIN_CARD_WIDTH = 180;
const HANDLE_VERTICAL_GAP = 16;
const MIN_CONNECTABLE_HANDLE_HEIGHT = 36;

function withInitialHandles(node: AssetFlowNode): AssetFlowNode {
  const { width, height, data } = node;
  if (
    !node.type ||
    node.hidden ||
    node.measured ||
    node.handles ||
    typeof width !== 'number' ||
    typeof height !== 'number' ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return node;
  }

  const { visible, semanticInputRoles } = getNodeHandleLayout(data.mediaType, data.mode, {
    videoMode: data.videoMode,
    modelAlias: data.modelAlias,
  });
  // Preview fitting can shift the layout after media loads. The DOM observer then supplies bounds.
  const leftX = -restingNodeHandleInset - FLOW_HANDLE_SIZE / 2;
  const rightX = Math.max(MIN_CARD_WIDTH, width) + restingNodeHandleInset - FLOW_HANDLE_SIZE / 2;
  const handles = visible.map(({ id, type, side, isConnectable }): NodeHandle => {
    const handleHeight = isConnectable
      ? Math.max(MIN_CONNECTABLE_HANDLE_HEIGHT, height - HANDLE_VERTICAL_GAP)
      : FLOW_HANDLE_SIZE;
    return {
      id,
      type,
      position: side === 'left' ? Position.Left : Position.Right,
      x: side === 'left' ? leftX : rightX,
      y: (height - handleHeight) / 2,
      width: FLOW_HANDLE_SIZE,
      height: handleHeight,
    };
  });
  for (const role of semanticInputRoles) {
    handles.push({
      id: `input:${role}`,
      type: 'target',
      position: Position.Left,
      x: leftX,
      y: (height - FLOW_HANDLE_SIZE) / 2,
      width: FLOW_HANDLE_SIZE,
      height: FLOW_HANDLE_SIZE,
    });
  }
  return { ...node, handles };
}

/** Seed React Flow's viewport culling until the mounted node reports its measured geometry. */
export function createInitialHandleProjector() {
  const cache = new WeakMap<AssetFlowNode, AssetFlowNode>();
  let previous: { input: AssetFlowNode[]; output: AssetFlowNode[] } | undefined;

  return (nodes: AssetFlowNode[]): AssetFlowNode[] => {
    if (previous?.input === nodes) return previous.output;

    let output = nodes;
    nodes.forEach((node, index) => {
      let projected = cache.get(node);
      if (!projected) {
        projected = withInitialHandles(node);
        cache.set(node, projected);
      }
      if (projected !== node) {
        if (output === nodes) output = nodes.slice();
        output[index] = projected;
      }
    });
    previous = { input: nodes, output };
    return output;
  };
}
