import type { CanvasGroup, MediaType } from '@multimodal-canvas/domain';
import { Handle, Position, useStore, useViewport } from '@xyflow/react';
import { Plus } from 'lucide-react';
import { createContext, useContext } from 'react';
import { createPortal } from 'react-dom';
import { nodesBoundingBox, type AssetFlowNode } from '../canvas-utils';
import './batch-output-handles.css';

type Point = { x: number; y: number };
type Output = Point & { count: number; group?: CanvasGroup; selection?: Point };
type Outputs = Map<string, Output[]>;
export const BatchOutputContext = createContext<Outputs | null>(null);

/** 仅借用一个可见成员的输出端启动手势。分组和选框都不进入节点、边或历史记录。 */
export function batchOutputs(nodes: readonly AssetFlowNode[], groups: readonly CanvasGroup[]) {
  const outputs: Outputs = new Map();
  const selected: AssetFlowNode[] = [];
  const groupByNode = new Map<string, CanvasGroup>();
  const groupOutputs = new Map<CanvasGroup, Output>();
  for (const group of groups) {
    for (const id of group.nodeIds) groupByNode.set(id, group);
  }
  for (const node of nodes) {
    if (node.hidden || node.connectable === false) continue;
    if (node.selected) selected.push(node);
    const group = groupByNode.get(node.id);
    if (!group) continue;
    const existing = groupOutputs.get(group);
    if (existing) {
      existing.count++;
      continue;
    }
    const output = {
      group,
      count: 1,
      x: group.position.x + group.width,
      y: group.position.y + group.height / 2,
    };
    groupOutputs.set(group, output);
    outputs.set(node.id, [output]);
  }
  if (selected.length > 1) {
    const bounds = nodesBoundingBox(selected);
    if (bounds) {
      const id = selected[0]!.id;
      const selection = {
        x: bounds.x + bounds.width,
        y: bounds.y + bounds.height / 2,
        count: selected.length,
      };
      for (const output of groupOutputs.values()) output.selection = selection;
      outputs.set(id, [...(outputs.get(id) ?? []), selection]);
    }
  }
  return outputs;
}

/** 在节点上下文内使用原生 Handle，但挂载到画布根层，避免影响成员端口测量与拖动。 */
export function BatchOutputHandles({
  nodeId,
  mediaType,
}: {
  nodeId: string;
  mediaType: MediaType;
}) {
  const outputs = useContext(BatchOutputContext)?.get(nodeId);
  return outputs ? <OutputLayer outputs={outputs} mediaType={mediaType} /> : null;
}

function OutputLayer({ outputs, mediaType }: { outputs: Output[]; mediaType: MediaType }) {
  const host = useStore((state) => state.domNode);
  const width = useStore((state) => state.width);
  const viewport = useViewport();
  if (!host) return null;
  // 仅收回仍在视口内的边框上的端口，平移出屏的分组不吸附到屏幕边缘。
  const screenX = (x: number, offset = 0) => {
    const edge = viewport.x + x * viewport.zoom;
    return edge >= 0 && edge <= width
      ? Math.max(16, Math.min(edge + offset, width - 16))
      : edge + offset;
  };
  return createPortal(
    <div
      className="canvas-batch-outputs nodrag nopan"
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      onPointerDown={(event) => event.stopPropagation()}
    >
      {outputs.map(({ x, y, count, group, selection }) => {
        const left = screenX(x, group ? 24 : 0);
        const top = viewport.y + y * viewport.zoom;
        const overlap =
          selection &&
          Math.abs(left - screenX(selection.x)) < 32 &&
          Math.abs(y - selection.y) * viewport.zoom < 32;
        const label = group
          ? `连接分组「${group.name}」中的 ${count} 个节点`
          : `连接选中的 ${count} 个节点`;
        return (
          <Handle
            key={group ? `group:${group.id}` : 'selection'}
            type="source"
            position={Position.Right}
            id={`output:${mediaType}`}
            isConnectableEnd={false}
            data-id={group ? `group-output:${group.id}` : 'selection-output'}
            data-batch-output={group ? 'group' : 'selection'}
            data-output-group={group?.id}
            data-leader={group && left - (viewport.x + x * viewport.zoom) >= 24 ? true : undefined}
            className="canvas-batch-output"
            style={{
              left,
              top: overlap ? top + (top >= 48 && y <= selection.y ? -32 : 32) : top,
            }}
            role="button"
            tabIndex={0}
            aria-label={label}
            title={`${label}，拖到其他节点或空白处`}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' && event.key !== ' ') return;
              event.preventDefault();
              event.stopPropagation();
              if (!event.repeat) event.currentTarget.click();
            }}
          >
            <Plus size={17} strokeWidth={2.5} aria-hidden="true" />
          </Handle>
        );
      })}
    </div>,
    host,
  );
}
