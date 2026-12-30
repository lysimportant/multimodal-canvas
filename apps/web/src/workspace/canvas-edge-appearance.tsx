import { getBezierPath, getSmoothStepPath, getStraightPath, Position } from '@xyflow/react';
import {
  createContext,
  useContext,
  useLayoutEffect,
  useRef,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { NodeHandleMotionProvider } from './node-handle-motion';

/** 连接线路径形态；只影响几何，不改变画布边的 ID、顺序、端口和 DAG。 */
export type CanvasEdgePathStyle = 'bezier' | 'smoothstep' | 'straight';
/** 连接线动态特效；`none` 表示保留静态基础路径。 */
export type CanvasEdgeEffect = 'meteor' | 'marching' | 'breathe' | 'none';
/** 连线特效触发模式：`focus` 仅选中/聚焦节点时播放，`always` 始终播放，`off` 关闭特效。 */
export type CanvasEdgeEffectMode = 'focus' | 'always' | 'off';

/** 连接线外观偏好；由 `edgePathStyle`、`edgeEffect` 与 `effectMode` 组成。 */
export type CanvasEdgeAppearance = {
  /** 路径形态。 */
  pathStyle: CanvasEdgePathStyle;
  /** 动态特效。 */
  effect: CanvasEdgeEffect;
  /** 特效触发时机；省略时按既有 `always` 行为兼容独立边渲染与单测。 */
  effectMode?: CanvasEdgeEffectMode;
};

/** 连接线外观默认值：标准曲线 + 流星鎏光，升级后保持原来的观感。 */
export const canvasEdgeAppearanceDefaults: CanvasEdgeAppearance = {
  pathStyle: 'bezier',
  effect: 'meteor',
};

/** 圆角折线的转角半径，单位为像素；xyflow 默认 5 在 2.5px 线宽下几乎看不出圆角。 */
export const FLOW_SMOOTH_STEP_RADIUS = 12;

/** 路径求解入参，坐标单位为画布坐标。 */
export type CanvasEdgePathParams = {
  /** 起点 X。 */
  sourceX: number;
  /** 起点 Y。 */
  sourceY: number;
  /** 终点 X。 */
  targetX: number;
  /** 终点 Y。 */
  targetY: number;
  /** 起点锚点所在边。 */
  sourcePosition: Position;
  /** 终点锚点所在边。 */
  targetPosition: Position;
};

/**
 * 按路径形态求解 SVG `d`，落定连线与拖拽预览共用同一套策略。
 *
 * 只调用 React Flow 自己的路径工具，保证几何与 xyflow 内建边一致：
 * `bezier` 用 `getBezierPath`，`smoothstep` 用 `getSmoothStepPath` 的圆角配置，
 * `straight` 用 `getStraightPath`。
 *
 * @param pathStyle 路径形态。
 * @param params 两端坐标与锚点方向。
 * @returns 可直接用于 `<path d>` 的路径字符串。
 */
export function resolveEdgePath(
  pathStyle: CanvasEdgePathStyle,
  params: CanvasEdgePathParams,
): string {
  const { sourcePosition, targetPosition } = params;
  if (pathStyle === 'straight') {
    return getStraightPath(params)[0];
  }
  if (pathStyle === 'smoothstep') {
    return getSmoothStepPath({
      ...params,
      sourcePosition,
      targetPosition,
      borderRadius: FLOW_SMOOTH_STEP_RADIUS,
    })[0];
  }
  return getBezierPath({ ...params, sourcePosition, targetPosition })[0];
}

/** 需要额外叠加层的特效；`marching` 直接改造基础路径，`none` 完全静止。 */
const overlayEffects = new Set<CanvasEdgeEffect>(['meteor', 'breathe']);

/**
 * 特效叠加层的类名，`none` 没有叠加层。
 * @param effect 动态特效。
 * @returns 形如 `canvas-edge-effect-meteor` 的类名；无叠加层时返回 null。
 */
export function edgeEffectOverlayClassName(effect: CanvasEdgeEffect): string | null {
  return overlayEffects.has(effect) ? `canvas-edge-effect-${effect}` : null;
}

/**
 * 外观选项的小预览使用的固定几何，单位为 SVG 用户单位。
 *
 * 两端锚点对向（右->左）并保留 14 个单位的纵向落差，这样圆角折线会产生可见的
 * 竖直走线段，能与直线直接分辨。
 */
const PREVIEW_GEOMETRY: CanvasEdgePathParams = {
  sourceX: 4,
  sourceY: 6,
  targetX: 64,
  targetY: 20,
  sourcePosition: Position.Right,
  targetPosition: Position.Left,
};
/** 外观选项的小预览视框，宽高比与展示尺寸一致，避免缩放变形。 */
export const CANVAS_EDGE_PREVIEW_VIEW_BOX = '0 0 68 26';
/**
 * 外观面板小预览的固定路径；与画布使用同一套路径求解，预览即最终形态。
 * @param pathStyle 路径形态。
 * @returns 位于 `CANVAS_EDGE_PREVIEW_VIEW_BOX` 坐标系内的路径字符串。
 */
export function canvasEdgePreviewPath(pathStyle: CanvasEdgePathStyle): string {
  return resolveEdgePath(pathStyle, PREVIEW_GEOMETRY);
}

type EdgeSelectedNodesStore = {
  getSelected: () => ReadonlySet<string>;
  subscribe: (listener: () => void) => () => void;
  setSelected: (next: ReadonlySet<string>) => void;
};

function createEdgeSelectedNodesStore(initial: ReadonlySet<string>): EdgeSelectedNodesStore {
  let current = initial;
  const listeners = new Set<() => void>();
  return {
    getSelected: () => current,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    setSelected: (next) => {
      if (current === next) return;
      current = next;
      for (const listener of listeners) listener();
    },
  };
}

const EMPTY_SELECTED_NODE_IDS: ReadonlySet<string> = new Set();
const EMPTY_SELECTED_STORE = createEdgeSelectedNodesStore(EMPTY_SELECTED_NODE_IDS);

const CanvasEdgeAppearanceContext = createContext<CanvasEdgeAppearance>(
  canvasEdgeAppearanceDefaults,
);
const CanvasEdgeSelectedNodesStoreContext =
  createContext<EdgeSelectedNodesStore>(EMPTY_SELECTED_STORE);

/**
 * 向画布内所有边提供当前路径形态与动态特效。
 * 选区集合通过独立外部存储下发，使每条边仅订阅自己是否相邻，切换选中节点时不会重渲染无关连线。
 */
export function CanvasEdgeAppearanceProvider({
  appearance,
  selectedNodeIds,
  children,
}: {
  appearance: CanvasEdgeAppearance;
  /** 已选节点的 ID，用于突出显示直接相连的边。 */
  selectedNodeIds?: ReadonlySet<string>;
  children: ReactNode;
}) {
  const resolvedSelected = selectedNodeIds ?? EMPTY_SELECTED_NODE_IDS;
  const storeRef = useRef<EdgeSelectedNodesStore | null>(null);
  if (!storeRef.current) {
    storeRef.current = createEdgeSelectedNodesStore(resolvedSelected);
  }
  const store = storeRef.current;
  useLayoutEffect(() => {
    store.setSelected(resolvedSelected);
  }, [store, resolvedSelected]);

  return (
    <CanvasEdgeAppearanceContext.Provider value={appearance}>
      <CanvasEdgeSelectedNodesStoreContext.Provider value={store}>
        <NodeHandleMotionProvider>{children}</NodeHandleMotionProvider>
      </CanvasEdgeSelectedNodesStoreContext.Provider>
    </CanvasEdgeAppearanceContext.Provider>
  );
}

/**
 * 读取当前连接线外观。没有 Provider 时返回默认值，便于单独渲染与测试边组件。
 * @returns 当前路径形态与动态特效。
 */
export function useCanvasEdgeAppearance(): CanvasEdgeAppearance {
  return useContext(CanvasEdgeAppearanceContext);
}

/**
 * 检查连接线是否接到已选节点上；仅当该边自身的强调布尔值翻转时触发重渲染。
 * @param source 起点节点 ID。
 * @param target 终点节点 ID。
 * @returns 是否应强调该连接线。
 */
export function useCanvasEdgeSelectionEmphasis(source: string, target: string): boolean {
  const store = useContext(CanvasEdgeSelectedNodesStoreContext);
  return useSyncExternalStore(
    store.subscribe,
    () => {
      const selected = store.getSelected();
      return selected.has(source) || selected.has(target);
    },
    () => {
      const selected = store.getSelected();
      return selected.has(source) || selected.has(target);
    },
  );
}
