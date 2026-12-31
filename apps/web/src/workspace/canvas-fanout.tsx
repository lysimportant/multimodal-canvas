import { memo, useLayoutEffect, useRef, useMemo } from 'react';
import { Position, useStoreApi, type InternalNode } from '@xyflow/react';
import type { AssetFlowNode, FlowEdge } from '../canvas-utils';
import { getConnectionHandlePoint } from './FlowingCanvasEdge';
import { resolveEdgePath } from './canvas-edge-appearance';
import { restingNodeHandleInset, useNodeHandleInset } from './node-handle-motion';

const MIN_FANOUT = 64;

// 仅把未挂载目标的普通远端连线合到一层。目标首次测量后归还原生边，
// 输入摘要、焦点特效、已选边、框选和非标准边继续使用完整的 React Flow 交互。
function sameEdges(a: FlowEdge[] | undefined, b: FlowEdge[]) {
  return a?.length === b.length && b.every((edge, i) => edge === a[i]);
}

export function createFanoutProjector() {
  let previous:
    | {
        nodes: AssetFlowNode[];
        edges: FlowEdge[];
        native: FlowEdge[];
        groups: Map<string, FlowEdge[]>;
        sourceIds: Set<string>;
        targetIds: Set<string>;
      }
    | undefined;
  return (nodes: AssetFlowNode[], edges: FlowEdge[]) => {
    const cached = previous;
    // 拖动时未变化的节点保留引用，只检查被替换节点的端口和显示状态。
    if (cached?.edges === edges) {
      if (cached.nodes === nodes) return cached;
      if (
        cached.nodes.length === nodes.length &&
        nodes.every((node, index) => {
          const prior = cached.nodes[index]!;
          if (prior === node) return true;
          const { id } = node;
          if (prior.id !== id) return false;
          if (!cached.targetIds.has(id))
            return !cached.sourceIds.has(id) || Boolean(prior.hidden) === Boolean(node.hidden);
          return (
            prior.handles === node.handles &&
            Boolean(prior.measured) === Boolean(node.measured) &&
            Boolean(prior.hidden) === Boolean(node.hidden) &&
            Boolean(prior.selected) === Boolean(node.selected) &&
            Boolean(prior.dragging) === Boolean(node.dragging)
          );
        })
      ) {
        cached.nodes = nodes;
        return cached;
      }
    }
    const byId = new Map(nodes.map((node) => [node.id, node]));
    const counts = new Map<string, number>();
    const sourceIds = new Set<string>();
    const targetIds = new Set<string>();
    for (const edge of edges) {
      counts.set(edge.source, (counts.get(edge.source) ?? 0) + 1);
      sourceIds.add(edge.source);
      targetIds.add(edge.target);
    }
    const groups = new Map<string, FlowEdge[]>();
    const native: FlowEdge[] = [];
    for (const edge of edges) {
      const target = byId.get(edge.target);
      const source = byId.get(edge.source);
      if (
        (counts.get(edge.source) ?? 0) < MIN_FANOUT ||
        !target?.handles ||
        target.measured ||
        target.selected ||
        target.hidden ||
        target.dragging ||
        !source ||
        source.hidden ||
        !edge.sourceHandle ||
        !edge.targetHandle ||
        edge.selected ||
        edge.hidden ||
        edge.style ||
        edge.className ||
        edge.animated ||
        edge.markerStart ||
        edge.markerEnd ||
        edge.selectable === false ||
        edge.focusable === false ||
        edge.domAttributes ||
        (edge.type && edge.type !== 'default') ||
        !target.handles.some((h) => h.id === edge.targetHandle && h.type === 'target')
      ) {
        native.push(edge);
        continue;
      }
      let group = groups.get(edge.source);
      if (!group) groups.set(edge.source, (group = []));
      group.push(edge);
    }
    if (
      cached &&
      cached.groups.size === groups.size &&
      sameEdges(cached.native, native) &&
      [...groups].every(([id, group]) => sameEdges(cached.groups.get(id), group))
    ) {
      cached.nodes = nodes;
      cached.edges = edges;
      cached.sourceIds = sourceIds;
      cached.targetIds = targetIds;
      return cached;
    }
    previous = { nodes, edges, native: groups.size ? native : edges, groups, sourceIds, targetIds };
    return previous;
  };
}

function setFanoutPathData(path: SVGPathElement, data: string | undefined) {
  if (path.getAttribute('d') === (data ?? null)) return false;
  if (data === undefined) path.removeAttribute('d');
  else path.setAttribute('d', data);
  return true;
}

// 每个源节点只订阅一次端口动画，拖动时更新同一组路径，松手时同步命中区。
export const CanvasFanout = memo(function CanvasFanout({
  source,
  edges,
  emphasized,
  dragging,
  enabled,
  selected,
}: {
  source: string;
  edges: FlowEdge[];
  emphasized: boolean;
  dragging: boolean;
  enabled: boolean;
  selected: ReadonlySet<string>;
}) {
  const flow = useStoreApi();
  const inset = useNodeHandleInset(source);
  const svg = useRef<SVGSVGElement>(null);
  const paths = useRef<{ visible: SVGPathElement; hit: SVGPathElement }[]>([]);
  const previousSelection = useRef<
    { edges: FlowEdge[]; selected: ReadonlySet<string> } | undefined
  >(undefined);
  const previousDragging = useRef(dragging);
  const revealTimer = useRef<number | undefined>(undefined);
  const pathIndexesByTarget = useMemo(() => {
    const indexes = new Map<string, number[]>();
    edges.forEach((edge, index) => {
      const targetIndexes = indexes.get(edge.target);
      if (targetIndexes) targetIndexes.push(index);
      else indexes.set(edge.target, [index]);
    });
    return indexes;
  }, [edges]);

  useLayoutEffect(() => {
    const root = svg.current;
    if (!root) return;
    const visible = root.querySelectorAll<SVGPathElement>('.canvas-flow-edge-path');
    const hits = root.querySelectorAll<SVGPathElement>('.react-flow__edge-interaction');
    paths.current = Array.from(visible, (path, index) => ({ visible: path, hit: hits[index]! }));
  }, [edges]);

  useLayoutEffect(() => {
    const initial = flow.getState();
    const update = (nodeLookup: typeof initial.nodeLookup, from: InternalNode | undefined) => {
      const starts = new Map<string, ReturnType<typeof getConnectionHandlePoint>>();
      let changed = false;
      edges.forEach((edge, i) => {
        const path = paths.current[i];
        if (!path) return;
        const sourceHandle = edge.sourceHandle!;
        if (!starts.has(sourceHandle))
          starts.set(sourceHandle, getConnectionHandlePoint(from, 'source', sourceHandle));
        const start = starts.get(sourceHandle);
        const end = getConnectionHandlePoint(
          nodeLookup.get(edge.target),
          'target',
          edge.targetHandle!,
        );
        const d =
          start && end
            ? resolveEdgePath('bezier', {
                sourceX: start.x - inset,
                sourceY: start.y,
                sourcePosition: Position.Right,
                targetX: end.x + restingNodeHandleInset,
                targetY: end.y,
                targetPosition: Position.Left,
              })
            : undefined;
        if (setFanoutPathData(path.visible, d)) changed = true;
        if (!dragging && setFanoutPathData(path.hit, d)) changed = true;
      });
      return changed;
    };
    const root = svg.current;
    const wasDragging = previousDragging.current;
    previousDragging.current = dragging;
    if (dragging) {
      if (revealTimer.current !== undefined) window.clearTimeout(revealTimer.current);
      revealTimer.current = undefined;
      root?.removeAttribute('data-updating');
    }
    let previous = initial.nodeLookup.get(source);
    let previousX = previous?.internals.positionAbsolute.x;
    let previousY = previous?.internals.positionAbsolute.y;
    if (wasDragging && !dragging) root?.setAttribute('data-updating', 'true');
    const changed = update(initial.nodeLookup, previous);
    if (wasDragging && !dragging && root) {
      if (changed) {
        revealTimer.current = window.setTimeout(() => {
          root.removeAttribute('data-updating');
          revealTimer.current = undefined;
        }, 34);
      } else root.removeAttribute('data-updating');
    }
    return flow.subscribe((state, prev) => {
      const node = state.nodeLookup.get(source);
      const position = node?.internals.positionAbsolute;
      if (
        node !== previous ||
        position?.x !== previousX ||
        position?.y !== previousY ||
        (!dragging && state.nodes !== prev.nodes)
      ) {
        previous = node;
        previousX = position?.x;
        previousY = position?.y;
        update(state.nodeLookup, node);
      }
    });
  }, [dragging, edges, flow, inset, source]);

  useLayoutEffect(
    () => () => {
      if (revealTimer.current !== undefined) window.clearTimeout(revealTimer.current);
      revealTimer.current = undefined;
      svg.current?.removeAttribute('data-updating');
    },
    [],
  );

  // Select a high-fanout source with one SVG group attribute.
  useLayoutEffect(() => {
    const root = svg.current;
    if (!root) return;
    root.toggleAttribute('data-emphasized', emphasized);
    const previous = previousSelection.current;
    if (!previous || previous.edges !== edges) {
      edges.forEach((edge, index) => {
        paths.current[index]?.visible.classList.toggle(
          'is-connected-selected',
          selected.has(edge.target),
        );
      });
    } else if (previous.selected !== selected) {
      const updateTarget = (target: string, isSelected: boolean) => {
        for (const index of pathIndexesByTarget.get(target) ?? [])
          paths.current[index]?.visible.classList.toggle('is-connected-selected', isSelected);
      };
      for (const target of previous.selected)
        if (!selected.has(target)) updateTarget(target, false);
      for (const target of selected) if (!previous.selected.has(target)) updateTarget(target, true);
    }
    previousSelection.current = { edges, selected };
  }, [edges, emphasized, pathIndexesByTarget, selected]);

  const select = (id: string) => {
    const state = flow.getState();
    if (!enabled || !state.elementsSelectable) return;
    if (!state.multiSelectionActive) state.unselectNodesAndEdges();
    state.triggerEdgeChanges([{ type: 'select', id, selected: true }]);
  };
  const children = useMemo(
    () =>
      edges.map((edge) => (
        <g
          key={edge.id}
          className="react-flow__edge react-flow__edge-default nopan selectable"
          data-id={edge.id}
          data-testid={`rf__edge-${edge.id}`}
          tabIndex={enabled && (edge.focusable ?? flow.getState().edgesFocusable) ? 0 : -1}
          role={enabled ? 'group' : 'img'}
          aria-roledescription="edge"
          aria-label={edge.ariaLabel ?? `Edge from ${source} to ${edge.target}`}
        >
          <path className="react-flow__edge-path canvas-flow-edge-path" fill="none" d="" />
          <path
            className="react-flow__edge-interaction"
            fill="none"
            stroke="transparent"
            strokeWidth={20}
            pointerEvents="stroke"
            d=""
          />
        </g>
      )),
    [edges, enabled, flow],
  );
  return (
    <svg
      ref={svg}
      className="canvas-fanout"
      data-dragging={dragging || undefined}
      data-emphasized={emphasized || undefined}
      onClick={(event) => {
        const id = (event.target as Element).closest<SVGGElement>('g[data-id]')?.dataset.id;
        if (id) select(id);
      }}
      onKeyDown={(event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        const id = (event.target as SVGGElement).dataset.id;
        if (id) {
          event.preventDefault();
          select(id);
        }
      }}
    >
      {children}
    </svg>
  );
});
