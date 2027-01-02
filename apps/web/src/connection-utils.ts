import type { Connection } from '@xyflow/react';
import {
  isPortConnectionAllowed,
  mediaTypes,
  portRoles,
  targetPortRolesForNode,
  videoImageRolesForMode,
  type MediaType,
  type PortRole,
  type VideoMode,
} from '@multimodal-canvas/domain';

import {
  getNewNodeDimensions,
  wouldCreateCycle,
  type AssetFlowNode,
  type FlowEdge,
} from './canvas-utils';

export type CanvasConnectionRejection = 'invalid' | 'cycle' | 'duplicate';
export type CanvasConnectionValidation =
  { ok: true } | { ok: false; reason: CanvasConnectionRejection };

/**
 * Default semantic intent for a body-drop connection. Explicit handles still
 * win, while this table keeps common cross-media workflows predictable.
 */
const preferredTargetRoles: Record<MediaType, Record<MediaType, PortRole>> = {
  text: {
    text: 'content',
    image: 'prompt',
    audio: 'prompt',
    video: 'prompt',
  },
  image: {
    text: 'content',
    image: 'content',
    audio: 'content',
    video: 'firstFrame', // 可见左侧锚点，保证参考图连线落到圆点上
  },
  audio: {
    text: 'transcript',
    image: 'content',
    audio: 'content',
    video: 'audioTrack',
  },
  video: {
    text: 'content',
    image: 'content',
    audio: 'content',
    video: 'content',
  },
};

export function preferredConnectionTargetRole(
  sourceMediaType: MediaType,
  targetMediaType: MediaType,
): PortRole {
  return preferredTargetRoles[sourceMediaType][targetMediaType];
}

/**
 * 按视频模式给出主体投放的首选角色。
 * - `first_frame`：固定落入 `firstFrame`；
 * - `first_last_frame`：按次序自动填入 `firstFrame` → `lastFrame`；
 * - 旧节点无显式模式时返回 `firstFrame`（主流程由 `needsVideoImageRoleChoice` 弹出选择）。
 * @param sourceMediaType 上游媒体。
 * @param target 目标视频节点。
 * @param edges 当前画布连线，用于判断 `firstFrame` 槽位是否已占用。
 */
export function preferredVideoConnectionRole(
  sourceMediaType: MediaType,
  target: Pick<AssetFlowNode, 'id' | 'data'>,
  edges: readonly FlowEdge[] = [],
): PortRole | undefined {
  if (target.data.mediaType !== 'video' || target.data.mode === 'source') return undefined;
  const videoMode = target.data.videoMode;
  if (!videoMode) {
    if (sourceMediaType === 'image') return 'firstFrame';
    return undefined;
  }
  if (sourceMediaType === 'text') return 'prompt';
  if (videoMode === 'text_to_video') return undefined;
  if (videoMode === 'first_frame') return sourceMediaType === 'image' ? 'firstFrame' : undefined;
  if (videoMode === 'first_last_frame') {
    if (sourceMediaType !== 'image') return undefined;
    const hasFirstEdge = edges.some(
      (edge) => edge.target === target.id && edge.targetHandle === 'input:firstFrame',
    );
    const hasFirstRef = (target.data.resourceRefs ?? []).some(
      (ref) => ref.attached && ref.role === 'firstFrame',
    );
    return hasFirstEdge || hasFirstRef ? 'lastFrame' : 'firstFrame';
  }
  if (sourceMediaType === 'image') return 'referenceImage';
  if (sourceMediaType === 'video') return 'content';
  if (sourceMediaType === 'audio') return 'audioTrack';
  return undefined;
}

function isVideoBodyDropHandle(targetHandle: string | null | undefined): boolean {
  return !targetHandle || targetHandle === 'target' || targetHandle.startsWith('visual:');
}

/**
 * 判断这次连线是否是图片落到视频节点主体，因而必须先选角色。
 * 显式模式里：首尾帧才弹出首帧/尾帧；其他模式自动落到该模式的唯一图片口。
 * @param connection React Flow 连线。
 * @param nodes 当前画布节点。
 * @returns 需要弹出角色选择时为 true。
 */
export function needsVideoImageRoleChoice(connection: Connection, nodes: AssetFlowNode[]): boolean {
  return needsVideoImageRoleChoiceForNodes(
    connection,
    nodes.find((node) => node.id === connection.source),
    nodes.find((node) => node.id === connection.target),
  );
}

function needsVideoImageRoleChoiceForNodes(
  connection: Connection,
  source: AssetFlowNode | undefined,
  target: AssetFlowNode | undefined,
): boolean {
  if (!connection.source || !connection.target || connection.source === connection.target) {
    return false;
  }
  if (!source || !target) return false;
  if (source.data.mediaType !== 'image' || target.data.mediaType !== 'video') return false;
  if (target.data.mode === 'source') return false;
  if (!isVideoBodyDropHandle(connection.targetHandle)) return false;
  if (target.data.videoMode === 'first_last_frame') return false;
  const roles = videoImageRolesForMode(target.data.videoMode);
  return roles.length > 1;
}

/** 图片落到视频主体时可选的规范角色，顺序与选择菜单一致。 */
export const videoImageRoleChoices: readonly PortRole[] = videoImageRolesForMode();

/**
 * 返回当前视频节点主体投放图片时应弹出的角色列表。
 * @param videoMode 目标节点的显式模式。
 */
export function videoImageRoleChoicesForMode(videoMode?: VideoMode): readonly PortRole[] {
  return videoImageRolesForMode(videoMode);
}

/**
 * Resolve a connection dropped on a node body (or on one of the visual
 * perimeter anchors) to a preferred compatible semantic input role.
 *
 * React Flow reports `targetHandle: null` when the pointer is released on the
 * node body. The persisted protocol always needs a concrete `input:*` handle,
 * so callers should pass this result to `validateCanvasConnection` and use the
 * returned connection when creating the edge. Explicit semantic handles are
 * preserved, including incompatible ones so the normal validator can reject
 * them instead of silently changing a deliberate user choice.
 */
export function resolveCanvasConnectionTargetHandle(
  connection: Connection,
  nodes: AssetFlowNode[],
  edges: readonly FlowEdge[] = [],
): Connection | undefined {
  return resolveTargetHandle(
    connection,
    nodes.find((node) => node.id === connection.source),
    nodes.find((node) => node.id === connection.target),
    edges,
  );
}

function resolveTargetHandle(
  connection: Connection,
  source: AssetFlowNode | undefined,
  target: AssetFlowNode | undefined,
  edges: readonly FlowEdge[] = [],
): Connection | undefined {
  if (!connection.source || !connection.target || connection.source === connection.target) {
    return undefined;
  }

  if (!source || !target) return undefined;

  const sourceHandle = connection.sourceHandle ?? `output:${source.data.mediaType}`;
  const targetHandle = connection.targetHandle;
  const needsAutoTarget =
    !targetHandle || targetHandle.startsWith('visual:') || targetHandle === 'target';

  if (!needsAutoTarget) {
    return { ...connection, sourceHandle, targetHandle };
  }

  if (needsVideoImageRoleChoiceForNodes(connection, source, target)) {
    return undefined;
  }

  const targetRoles = targetPortRolesForNode(target);
  const preferredRole =
    preferredVideoConnectionRole(source.data.mediaType, target, edges) ??
    preferredConnectionTargetRole(source.data.mediaType, target.data.mediaType);
  const role = [preferredRole, ...targetRoles].find(
    (candidate, index, candidates) =>
      candidates.indexOf(candidate) === index &&
      isPortConnectionAllowed(source, sourceHandle, target, `input:${candidate}`),
  );
  if (!role) return undefined;
  return { ...connection, sourceHandle, targetHandle: `input:${role}` };
}

/** 选区中同媒体的来源沿用指定角色，其他来源按节点主体投放规则分配角色。 */
export function resolveSelectionSourceConnection(
  source: AssetFlowNode,
  target: AssetFlowNode,
  existingSource: AssetFlowNode,
  selectedRole: PortRole,
  existingSourceHandle: string | null,
): Connection | undefined {
  const connection = resolveCanvasConnectionTargetHandle(
    {
      source: source.id,
      target: target.id,
      sourceHandle: source.id === existingSource.id ? existingSourceHandle : null,
      targetHandle:
        source.data.mediaType === existingSource.data.mediaType ? `input:${selectedRole}` : null,
    },
    [source, target],
  );
  if (
    !connection?.sourceHandle ||
    !connection.targetHandle ||
    !isPortConnectionAllowed(source, connection.sourceHandle, target, connection.targetHandle)
  ) {
    return undefined;
  }
  return connection;
}

/**
 * Normalize a body-drop connection and run the regular graph/port checks in
 * one call. The normalized connection is returned only for valid connections;
 * this keeps edge creation from accidentally persisting a null target handle.
 */
export function validateResolvedCanvasConnection(
  connection: Connection,
  nodes: AssetFlowNode[],
  edges: FlowEdge[],
): { ok: true; connection: Connection } | { ok: false; reason: CanvasConnectionRejection } {
  return validateResolvedConnection(
    connection,
    nodes.find((node) => node.id === connection.source),
    nodes.find((node) => node.id === connection.target),
    (source, target, handle) => validateConnectionGraph(edges, source, target, handle),
    edges,
  );
}

/** Validate a React Flow connection before it is persisted in the canvas graph. */
export function validateCanvasConnection(
  connection: Connection,
  nodes: AssetFlowNode[],
  edges: FlowEdge[],
): CanvasConnectionValidation {
  return validateConnection(
    connection,
    nodes.find((node) => node.id === connection.source),
    nodes.find((node) => node.id === connection.target),
    (source, target, handle) => validateConnectionGraph(edges, source, target, handle),
  );
}

type ValidateConnectionGraph = (
  source: string,
  target: string,
  targetHandle: string,
) => CanvasConnectionValidation;

function validateResolvedConnection(
  connection: Connection,
  source: AssetFlowNode | undefined,
  target: AssetFlowNode | undefined,
  validateGraph: ValidateConnectionGraph,
  edges: readonly FlowEdge[] = [],
): { ok: true; connection: Connection } | { ok: false; reason: CanvasConnectionRejection } {
  const resolved = resolveTargetHandle(connection, source, target, edges);
  if (!resolved) return { ok: false, reason: 'invalid' };
  const validation = validateConnection(resolved, source, target, validateGraph);
  return validation.ok ? { ok: true, connection: resolved } : validation;
}

function validateConnection(
  connection: Connection,
  source: AssetFlowNode | undefined,
  target: AssetFlowNode | undefined,
  validateGraph: ValidateConnectionGraph,
): CanvasConnectionValidation {
  if (
    !connection.source ||
    !connection.target ||
    connection.source === connection.target ||
    !connection.sourceHandle ||
    !connection.targetHandle
  ) {
    return { ok: false, reason: 'invalid' };
  }

  if (
    !source ||
    !target ||
    !isPortConnectionAllowed(source, connection.sourceHandle, target, connection.targetHandle)
  ) {
    return { ok: false, reason: 'invalid' };
  }
  return validateGraph(connection.source, connection.target, connection.targetHandle);
}

function validateConnectionGraph(
  edges: FlowEdge[],
  source: string,
  target: string,
  targetHandle: string,
): CanvasConnectionValidation {
  if (wouldCreateCycle(edges, source, target)) {
    return { ok: false, reason: 'cycle' };
  }

  const duplicate = edges.some(
    (edge) =>
      edge.source === source && edge.target === target && edge.targetHandle === targetHandle,
  );
  if (duplicate) return { ok: false, reason: 'duplicate' };

  return { ok: true };
}

function createIndexedConnectionGraph(edges: FlowEdge[]): ValidateConnectionGraph {
  const outgoing = new Map<string, Map<string, Set<FlowEdge['targetHandle']>>>();
  for (const edge of edges) {
    let targets = outgoing.get(edge.source);
    if (!targets) {
      targets = new Map();
      outgoing.set(edge.source, targets);
    }
    let handles = targets.get(edge.target);
    if (!handles) {
      handles = new Set();
      targets.set(edge.target, handles);
    }
    handles.add(edge.targetHandle);
  }

  function reachesSource(source: string, target: string): boolean {
    const visited = new Set<string>();
    const pending = [target];
    while (pending.length > 0) {
      const current = pending.pop()!;
      if (!current || visited.has(current)) continue;
      if (current === source) return true;
      visited.add(current);
      for (const next of outgoing.get(current)?.keys() ?? []) pending.push(next);
    }
    return false;
  }

  const cycles = new Map<string, boolean>();
  return (source, target, targetHandle) => {
    const key = JSON.stringify([source, target]);
    let cycle = cycles.get(key);
    if (cycle === undefined) {
      cycle = reachesSource(source, target);
      cycles.set(key, cycle);
    }
    if (cycle) return { ok: false, reason: 'cycle' };
    if (outgoing.get(source)?.get(target)?.has(targetHandle)) {
      return { ok: false, reason: 'duplicate' };
    }
    return { ok: true };
  };
}

function resolvePreviewConnection(
  connection: Connection,
  source: AssetFlowNode | undefined,
  target: AssetFlowNode | undefined,
  hiddenNodeIds: ReadonlySet<string>,
  validateGraph: ValidateConnectionGraph,
  edges: readonly FlowEdge[] = [],
): Connection | undefined {
  if (
    !source ||
    !target ||
    source.hidden ||
    target.hidden ||
    source.connectable === false ||
    target.connectable === false ||
    hiddenNodeIds.has(source.id) ||
    hiddenNodeIds.has(target.id)
  ) {
    return undefined;
  }
  const candidates = needsVideoImageRoleChoiceForNodes(connection, source, target)
    ? videoImageRolesForMode(target.data.videoMode).map((role) => ({
        ...connection,
        targetHandle: `input:${role}`,
      }))
    : [connection];
  for (const candidate of candidates) {
    const resolved = validateResolvedConnection(candidate, source, target, validateGraph, edges);
    if (resolved.ok) return resolved.connection;
  }
  return undefined;
}

/** 对当前完整图重新验证。多角色主体返回第一个合法候选，实际提交仍须选择。 */
export function resolveCanvasConnectionPreview(
  connection: Connection,
  nodes: AssetFlowNode[],
  edges: FlowEdge[],
  hiddenNodeIds: ReadonlySet<string>,
): Connection | undefined {
  return resolvePreviewConnection(
    connection,
    nodes.find((node) => node.id === connection.source),
    nodes.find((node) => node.id === connection.target),
    hiddenNodeIds,
    (source, target, handle) => validateConnectionGraph(edges, source, target, handle),
    edges,
  );
}

/** 单次手势内缓存合法和拒绝的候选；节点或边快照变化后重新校验。 */
export function createCanvasConnectionPreviewSession() {
  let lastNodes: AssetFlowNode[] | undefined;
  let lastEdges: FlowEdge[] | undefined;
  let lastHiddenNodeIds: ReadonlySet<string> | undefined;
  const nodesById = new Map<string, AssetFlowNode>();
  const results = new Map<string, Connection | undefined>();
  let graph: ValidateConnectionGraph | undefined;

  return (
    connection: Connection,
    nodes: AssetFlowNode[],
    edges: FlowEdge[],
    hiddenNodeIds: ReadonlySet<string>,
  ): Connection | undefined => {
    if (lastNodes !== nodes) {
      const previous = lastNodes;
      const nodesChanged =
        !previous ||
        previous.length !== nodes.length ||
        nodes.some((node, index) => {
          const prior = previous[index]!;
          return (
            prior.id !== node.id ||
            prior.data !== node.data ||
            prior.hidden !== node.hidden ||
            prior.connectable !== node.connectable
          );
        });
      if (nodesChanged) {
        nodesById.clear();
        for (const node of nodes) {
          if (!nodesById.has(node.id)) nodesById.set(node.id, node);
        }
        results.clear();
      }
      lastNodes = nodes;
    }
    if (lastEdges !== edges) {
      lastEdges = edges;
      graph = undefined;
      results.clear();
    }
    if (lastHiddenNodeIds !== hiddenNodeIds) {
      lastHiddenNodeIds = hiddenNodeIds;
      results.clear();
    }

    const key = JSON.stringify([
      connection.source,
      connection.sourceHandle,
      connection.target,
      connection.targetHandle,
    ]);
    if (results.has(key)) return results.get(key);

    const result = resolvePreviewConnection(
      connection,
      nodesById.get(connection.source),
      nodesById.get(connection.target),
      hiddenNodeIds,
      (source, target, handle) => {
        graph ??= createIndexedConnectionGraph(edges);
        return graph(source, target, handle);
      },
      edges,
    );
    results.set(key, result);
    return result;
  };
}

/** 悬空连线菜单中的单个创建选项。 */
export type ConnectionDropCreateOption = {
  /** 选项稳定 ID，便于测试和菜单 key。 */
  id: string;
  /** 新建生成节点的媒体类型。 */
  mediaType: MediaType;
  /** 新连线使用的目标输入角色。 */
  role: PortRole;
  /** 菜单主标题，例如「图生图」。 */
  label: string;
  /** 辅助说明，描述这条连线的语义。 */
  description: string;
  /** 新建视频节点时写入的显式生成模式。 */
  videoMode?: VideoMode;
};

/** 按目标媒体类型分组后的悬空连线创建选项。 */
export type ConnectionDropCreateGroup = {
  /** 分组对应的媒体类型。 */
  mediaType: MediaType;
  /** 分组标题，例如「视频节点」。 */
  label: string;
  /** 该分组下可创建的连线选项。 */
  options: ConnectionDropCreateOption[];
};

/** 从悬空连线创建新节点并立刻连上的请求。 */
export type ConnectedGenerateNodeRequest = {
  /** 新建生成节点的媒体类型。 */
  mediaType: MediaType;
  /** 新节点左上角的画布坐标，单位为像素。 */
  position: { x: number; y: number };
  /** 拖线起点所在的已有节点 ID。 */
  existingNodeId: string;
  /** 拖线起点句柄类型。 */
  handleType: 'source' | 'target';
  /** 拖线起点句柄 ID；缺失时按媒体类型补齐。 */
  handleId: string | null;
  /** 拖出选区或分组创建下游节点时的全部来源 ID，按画布顺序排列。 */
  selectedSourceIds?: readonly string[];
  /** 新连线使用的目标输入角色。 */
  role: PortRole;
  /** 成功提示使用的短标题。 */
  label: string;
  /** 新建视频节点时写入的显式生成模式。 */
  videoMode?: VideoMode;
};

/** 计算悬空连线创建选项时所需的起点信息。 */
export type ConnectionDropCreateSource = {
  /** 拖线起点节点。 */
  node: AssetFlowNode;
  /** 拖线起点句柄类型；缺失时按输出句柄处理。 */
  handleType: 'source' | 'target';
  /** 拖线起点句柄 ID。 */
  handleId: string | null;
  /** 从选区或分组的输出端起拖时，按画布顺序快照的来源。 */
  selectedSources?: readonly AssetFlowNode[];
};

type DropCreateSeed = {
  mediaType: MediaType;
  role: PortRole;
  label: string;
  description: string;
  videoMode?: VideoMode;
};

const mediaTypeGroupLabels: Record<MediaType, string> = {
  text: '文字节点',
  image: '图片节点',
  audio: '音频节点',
  video: '视频节点',
};

const portRoleLabels: Record<PortRole, string> = {
  prompt: '提示词',
  negativePrompt: '负面提示词',
  content: '内容',
  style: '风格',
  character: '角色',
  referenceImage: '参考图',
  firstFrame: '首帧',
  lastFrame: '尾帧',
  audioTrack: '音轨',
  transcript: '转录',
  mask: '遮罩',
  imageEdit: '要修改的原图',
};

/**
 * 从输出句柄拖到空白画布时的常用工作流。
 * 只列出高频路径，完整端口仍可通过连到已有节点使用。
 */
const downstreamDropCreateCatalog: Record<MediaType, readonly DropCreateSeed[]> = {
  image: [
    {
      mediaType: 'image',
      role: 'content',
      label: '图生图',
      description: '创建图片节点，并以当前输出作为要编辑的原图',
    },
  ],
  text: [
    {
      mediaType: 'image',
      role: 'prompt',
      label: '文生图',
      description: '创建图片节点，并以这段文字作为提示词',
    },
    {
      mediaType: 'audio',
      role: 'prompt',
      label: '文生音频',
      description: '创建音频节点，并以这段文字作为提示词',
    },
    {
      mediaType: 'text',
      role: 'content',
      label: '文生文',
      description: '创建文字节点，并以当前输出作为内容',
    },
  ],
  audio: [
    {
      mediaType: 'text',
      role: 'transcript',
      label: '语音转写',
      description: '创建文字节点，并以当前输出作为转录',
    },
    {
      mediaType: 'audio',
      role: 'content',
      label: '音频处理',
      description: '创建音频节点，并以当前输出作为内容',
    },
  ],
  video: [
    {
      mediaType: 'image',
      role: 'content',
      label: '视频生图',
      description: '创建图片节点，并以当前输出作为内容',
    },
  ],
};

/**
 * 构造仅用于端口探测的临时节点。
 * @param mediaType 探测用媒体类型。
 * @param mode 节点模式，默认生成节点。
 * @returns 满足端口校验所需的最小节点。
 */
function portProbeNode(
  mediaType: MediaType,
  mode: AssetFlowNode['data']['mode'] = 'generate',
): AssetFlowNode {
  return {
    id: `probe_${mediaType}_${mode}`,
    type: mediaType,
    position: { x: 0, y: 0 },
    data: { label: mediaType, mediaType, mode },
  } as AssetFlowNode;
}

/**
 * 判断指定输出媒体能否连到目标节点的某个输入角色。
 * @param sourceMediaType 输出媒体类型。
 * @param target 目标节点。
 * @param role 目标输入角色。
 * @returns 端口契约允许时为 true。
 */
function canConnectMediaToRole(
  sourceMediaType: MediaType,
  target: AssetFlowNode,
  role: PortRole,
): boolean {
  return isPortConnectionAllowed(
    portProbeNode(sourceMediaType),
    `output:${sourceMediaType}`,
    target,
    `input:${role}`,
  );
}

/**
 * 从输入句柄 ID 解析规范角色。
 * @param handleId React Flow 句柄 ID。
 * @returns 合法 PortRole；无法识别时返回 undefined。
 */
function parseInputPortRole(handleId: string | null): PortRole | undefined {
  if (!handleId?.startsWith('input:')) return undefined;
  const role = handleId.slice('input:'.length);
  return portRoles.includes(role as PortRole) ? (role as PortRole) : undefined;
}

/**
 * 输入句柄缺失时的回退角色，与可见左侧锚点保持一致。
 * @param node 拖线起点节点。
 * @returns 该媒体类型的默认输入角色。
 */
function fallbackInputRole(node: AssetFlowNode): PortRole {
  if (node.data.mediaType !== 'video') return 'content';
  if (node.data.videoMode === 'omni_reference') return 'referenceImage';
  if (node.data.videoMode === 'text_to_video') return 'prompt';
  return 'firstFrame';
}

/**
 * 把悬空连线松手点转成新节点左上角，让输入或输出边靠近落点。
 * @param dropPosition 松手处的画布坐标，单位为像素。
 * @param mediaType 即将创建的节点媒体类型。
 * @param handleType 拖线起点句柄类型。
 * @returns 新节点左上角坐标。
 */
export function getConnectionDropNodePosition(
  dropPosition: { x: number; y: number },
  mediaType: MediaType,
  handleType: 'source' | 'target',
): { x: number; y: number } {
  const { width, height } = getNewNodeDimensions(mediaType);
  const y = dropPosition.y - height / 2;
  if (handleType === 'target') {
    return { x: dropPosition.x - width, y };
  }
  return { x: dropPosition.x, y };
}

/**
 * 生成悬空连线松手后可创建的节点选项。
 * 从输出拖出给出下游工作流；从输入拖出则按该角色反推可用的上游媒体。
 * @param source 拖线起点节点和句柄。
 * @returns 已按媒体类型分组且经过端口校验的选项。
 */
export function getConnectionDropCreateGroups(
  source: ConnectionDropCreateSource,
): ConnectionDropCreateGroup[] {
  const options: ConnectionDropCreateOption[] = [];
  const selectedSources = source.selectedSources ?? [];
  const hasMultipleSources =
    source.handleType === 'source' &&
    selectedSources.length > 1 &&
    selectedSources.some((node) => node.id === source.node.id);

  if (source.handleType === 'target') {
    const role = parseInputPortRole(source.handleId) ?? fallbackInputRole(source.node);
    for (const mediaType of mediaTypes) {
      if (!canConnectMediaToRole(mediaType, source.node, role)) continue;
      const isVideo = mediaType === 'video';
      options.push({
        id: `upstream:${mediaType}:${role}`,
        mediaType,
        role,
        label: isVideo ? '全能参考' : `创建${mediaTypeGroupLabels[mediaType]}`,
        description: isVideo
          ? `创建全能参考视频节点，并连接到${portRoleLabels[role]}`
          : `连接到${portRoleLabels[role]}`,
        ...(isVideo ? { videoMode: 'omni_reference' as const } : {}),
      });
    }
  } else {
    const sources = hasMultipleSources ? selectedSources : [source.node];
    const sourceIds = new Set(sources.map((node) => node.id));
    const canConnectSources = (target: AssetFlowNode, role: PortRole) => {
      let probeId = target.id;
      while (sourceIds.has(probeId)) probeId += '_';
      const probe = { ...target, id: probeId };
      return sources.every((node) =>
        resolveSelectionSourceConnection(node, probe, source.node, role, source.handleId),
      );
    };
    for (const seed of downstreamDropCreateCatalog[source.node.data.mediaType]) {
      if (!canConnectSources(portProbeNode(seed.mediaType), seed.role)) continue;
      options.push({
        id: `downstream:${seed.mediaType}:${seed.role}`,
        ...seed,
        description: hasMultipleSources
          ? `${seed.description}。同时连接其余 ${selectedSources.length - 1} 个来源`
          : seed.description,
      });
    }

    const videoTarget = portProbeNode('video');
    videoTarget.data = { ...videoTarget.data, videoMode: 'omni_reference' };
    const videoRole = preferredVideoConnectionRole(source.node.data.mediaType, videoTarget);
    if (videoRole !== undefined && canConnectSources(videoTarget, videoRole)) {
      options.push({
        id: hasMultipleSources
          ? 'downstream:video:omni_reference_selection'
          : `downstream:video:${videoRole}`,
        mediaType: 'video',
        role: videoRole,
        label: hasMultipleSources ? `全能参考（${selectedSources.length} 个来源）` : '全能参考',
        description: hasMultipleSources
          ? `创建全能参考视频节点，并连接全部 ${selectedSources.length} 个来源`
          : `创建全能参考视频节点，并将当前输出作为${portRoleLabels[videoRole]}`,
        videoMode: 'omni_reference',
      });
    }

    if (!hasMultipleSources) {
      if (source.node.data.mediaType === 'image') {
        const frameShortcuts: readonly DropCreateSeed[] = [
          {
            mediaType: 'video',
            role: 'firstFrame',
            label: '视频首帧',
            description: '创建首帧模式视频节点，并以当前输出作为起始画面',
            videoMode: 'first_frame',
          },
          {
            mediaType: 'video',
            role: 'lastFrame',
            label: '视频尾帧',
            description: '创建首尾帧模式视频节点，并以当前输出作为结束画面',
            videoMode: 'first_last_frame',
          },
        ];
        for (const seed of frameShortcuts) {
          const target = portProbeNode('video');
          target.data = { ...target.data, videoMode: seed.videoMode };
          if (!canConnectSources(target, seed.role)) continue;
          options.push({
            id: `downstream:video:${seed.role}`,
            ...seed,
          });
        }
      } else if (source.node.data.mediaType === 'text') {
        const target = portProbeNode('video');
        target.data = { ...target.data, videoMode: 'text_to_video' };
        if (canConnectSources(target, 'prompt')) {
          options.push({
            id: 'downstream:video:text_to_video',
            mediaType: 'video',
            role: 'prompt',
            label: '文生视频',
            description: '创建文生视频节点，并以这段文字作为提示词',
            videoMode: 'text_to_video',
          });
        }
      }
    }
  }

  const groupOrder = hasMultipleSources
    ? (['video', ...mediaTypes.filter((mediaType) => mediaType !== 'video')] as MediaType[])
    : mediaTypes;
  return groupOrder.flatMap((mediaType) => {
    const grouped = options.filter((option) => option.mediaType === mediaType);
    if (grouped.length === 0) return [];
    return [
      {
        mediaType,
        label: mediaTypeGroupLabels[mediaType],
        options: grouped,
      },
    ];
  });
}

/**
 * 根据悬空创建请求拼出一条可交给校验器的连线。
 * @param request 创建并连线请求。
 * @param newNodeId 新建节点 ID。
 * @param existingNode 拖线起点的已有节点。
 * @returns 尚未写入画布的 React Flow 连线。
 */
export function buildConnectedGenerateNodeConnection(
  request: ConnectedGenerateNodeRequest,
  newNodeId: string,
  existingNode: Pick<AssetFlowNode, 'id' | 'data'>,
): Connection {
  if (request.handleType === 'target') {
    return {
      source: newNodeId,
      sourceHandle: `output:${request.mediaType}`,
      target: existingNode.id,
      targetHandle: request.handleId ?? `input:${request.role}`,
    };
  }
  return {
    source: existingNode.id,
    sourceHandle: request.handleId ?? `output:${existingNode.data.mediaType}`,
    target: newNodeId,
    targetHandle: `input:${request.role}`,
  };
}
