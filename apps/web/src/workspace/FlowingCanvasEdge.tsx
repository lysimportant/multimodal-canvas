import { memo, useMemo } from 'react';
import {
  BaseEdge,
  Position,
  type ConnectionLineComponentProps,
  type EdgeProps,
  type InternalNode,
} from '@xyflow/react';

import {
  resolveEdgePath,
  useCanvasEdgeAppearance,
  useCanvasEdgeSelectionEmphasis,
  type CanvasEdgeEffect,
  type CanvasEdgePathStyle,
} from './canvas-edge-appearance';
import { CanvasEdgeEffectOverlay } from './CanvasEdgeEffectOverlay';
import { useNodeHandleInset } from './node-handle-motion';

/** 与透明端口 CSS 命中区域直径保持一致，用于把落定连线从外沿收到圆心。 */
export const FLOW_HANDLE_SIZE = 18;

/**
 * 读取 React Flow 已测量的端口圆心，主体吸附与落定连线使用相同的语义端口。
 * @param node 端口所属的内部节点，位置与尺寸单位均为画布像素。
 * @param type 输入或输出端口类型。
 * @param handleId 已解析的语义端口 ID。
 * @returns 圆心与端口所在边；节点隐藏、不可连接或端口尚未测量时返回 undefined。
 */
export function getConnectionHandlePoint(
  node: InternalNode | undefined,
  type: 'source' | 'target',
  handleId: string | null,
) {
  if (!node || node.hidden || node.connectable === false || !handleId) return undefined;
  const handle = node.internals.handleBounds?.[type]?.find((item) => item.id === handleId);
  if (!handle) return undefined;
  return {
    x: node.internals.positionAbsolute.x + handle.x + handle.width / 2,
    y: node.internals.positionAbsolute.y + handle.y + handle.height / 2,
    position: handle.position,
  };
}

/**
 * 把 React Flow 给出的端口外沿坐标收到透明命中区域的圆心。
 *
 * xyflow 的 `getHandlePosition(..., center = false)` 对上/右/下/左分别取外沿，
 * 18px 端口会让线停在命中区域外侧 9px。四类媒体节点共用同一套端口尺寸和居中样式，
 * 因此同一套内收对 text/image/audio/video 都成立。
 *
 * @param x 当前端点 X，单位为画布坐标。
 * @param y 当前端点 Y，单位为画布坐标。
 * @param position 锚点所在边。
 * @returns 圆心坐标。
 */
export function centerHandlePoint(x: number, y: number, position: Position) {
  const inset = FLOW_HANDLE_SIZE / 2;
  switch (position) {
    case Position.Left:
      return { x: x + inset, y };
    case Position.Right:
      return { x: x - inset, y };
    case Position.Top:
      return { x, y: y + inset };
    case Position.Bottom:
      return { x, y: y - inset };
    default:
      return { x, y };
  }
}

/** 透明热区留在边界，可见锚点沿水平方向向节点内移动。 */
function insetHandleX(x: number, position: Position, inset: number) {
  if (position === Position.Left) return x + inset;
  if (position === Position.Right) return x - inset;
  return x;
}

/** 基础路径的类名；`marching` 直接改造基础路径，因此把动画类名挂在同一元素上。 */
function baseEdgeClassName(
  effect: CanvasEdgeEffect,
  selected: boolean,
  connectedSelected = false,
): string {
  const marching = effect === 'marching' ? ' canvas-edge-effect-marching' : '';
  const emphasis = connectedSelected ? ' is-connected-selected' : '';
  return `canvas-flow-edge-path${marching}${selected ? ' is-selected' : ''}${emphasis}`;
}

/**
 * 画布默认连线：四类节点的路径都对准锚点圆心，并按当前偏好叠加特效。
 * 路径形态与特效来自 `CanvasEdgeAppearanceProvider`，缺少 Provider 时使用默认值。
 * @param props React Flow 边渲染参数。
 * @returns 主路径与可选的特效叠加路径。
 */
export const FlowingCanvasEdge = memo(function FlowingCanvasEdge({
  id,
  source,
  target,
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  style,
  markerEnd,
  selected,
}: EdgeProps) {
  const { pathStyle, effect, effectMode = 'always' } = useCanvasEdgeAppearance();
  const connectedSelected = useCanvasEdgeSelectionEmphasis(source, target);
  const activeEffect: CanvasEdgeEffect =
    effectMode === 'off'
      ? 'none'
      : effectMode === 'focus' && !connectedSelected && !selected
        ? 'none'
        : effect;
  const sourceInset = useNodeHandleInset(source);
  const targetInset = useNodeHandleInset(target);
  /** 选择、颜色或特效改变不影响几何，只在端点或路径形态改变时重新求解。 */
  const { path, minLength } = useMemo(() => {
    const start = centerHandlePoint(sourceX, sourceY, sourcePosition);
    const end = centerHandlePoint(targetX, targetY, targetPosition);
    const startX = insetHandleX(start.x, sourcePosition, sourceInset);
    const endX = insetHandleX(end.x, targetPosition, targetInset);
    return {
      path: resolveEdgePath(pathStyle, {
        sourceX: startX,
        sourceY: start.y,
        targetX: endX,
        targetY: end.y,
        sourcePosition,
        targetPosition,
      }),
      minLength: Math.hypot(endX - startX, end.y - start.y),
    };
  }, [
    pathStyle,
    sourceX,
    sourceY,
    targetX,
    targetY,
    sourcePosition,
    targetPosition,
    sourceInset,
    targetInset,
  ]);

  return (
    <>
      <BaseEdge
        id={id}
        path={path}
        style={style}
        markerEnd={markerEnd}
        className={baseEdgeClassName(activeEffect, Boolean(selected), connectedSelected)}
      />
      <CanvasEdgeEffectOverlay
        path={path}
        effect={activeEffect}
        emphasized={connectedSelected}
        minLength={minLength}
      />
    </>
  );
});

/**
 * 拖拽连线预览。xyflow 已经提供起点热区圆心，吸附圆心由调用方提供。
 * 只偏移属于节点的端点，使路径跟随可见锚点；未吸附的端点跟随鼠标。
 * 路径形态与特效由调用方注入；从输入端反向拖线时交换端点，仍保持源到目标的方向。
 * @param props React Flow 连接线参数与当前连接线外观。
 * @param props.fromHandle 拖线起点锚点；未传时按源端拖线处理，传入 target 时反转几何方向。
 * @returns 预览路径与可选的特效叠加路径。
 */
export function FlowingConnectionLine({
  fromX,
  fromY,
  toX,
  toY,
  fromPosition,
  toPosition,
  fromHandle,
  fromNodeId,
  toNodeId,
  pathStyle,
  effect,
}: Pick<
  ConnectionLineComponentProps,
  'fromX' | 'fromY' | 'toX' | 'toY' | 'fromPosition' | 'toPosition'
> &
  Partial<Pick<ConnectionLineComponentProps, 'fromHandle'>> & {
    fromNodeId?: string;
    toNodeId?: string;
    pathStyle: CanvasEdgePathStyle;
    effect: CanvasEdgeEffect;
  }) {
  const fromTarget = fromHandle?.type === 'target';
  const fromInset = useNodeHandleInset(fromNodeId);
  const toInset = useNodeHandleInset(toNodeId);
  const fromAnchorX = insetHandleX(fromX, fromPosition, fromInset);
  const toAnchorX = insetHandleX(toX, toPosition, toInset);
  const path = resolveEdgePath(pathStyle, {
    sourceX: fromTarget ? toAnchorX : fromAnchorX,
    sourceY: fromTarget ? toY : fromY,
    targetX: fromTarget ? fromAnchorX : toAnchorX,
    targetY: fromTarget ? fromY : toY,
    sourcePosition: fromTarget ? toPosition : fromPosition,
    targetPosition: fromTarget ? fromPosition : toPosition,
  });
  return (
    <g>
      <path d={path} fill="none" className={baseEdgeClassName(effect, false)} />
      <CanvasEdgeEffectOverlay path={path} effect={effect} />
    </g>
  );
}
