import {
  CANVAS_ASSISTANT_MAX_REFERENCES,
  CANVAS_ASSISTANT_MAX_SELECTION_NODES,
  type CanvasAssistantNodeCitation,
  type CanvasAssistantReference,
  type CanvasAssistantSelection,
} from '@multimodal-canvas/domain';

export type AssistantCanvasNodeSummary = {
  id: string;
  label?: string;
  type: 'text' | 'image' | 'audio' | 'video';
};

export type AssistantAssetCandidate = {
  assetId: string;
  name: string;
  version: number;
  mediaType: 'text' | 'image' | 'audio' | 'video';
};

export type AssistantSkillCandidate = {
  id: string;
  name: string;
  description?: string;
  enabled?: boolean;
};

export type AssistantMentionCandidate =
  | {
      kind: 'node';
      key: string;
      label: string;
      subtitle: string;
      reference: Extract<CanvasAssistantReference, { type: 'node' }>;
    }
  | {
      kind: 'asset';
      key: string;
      label: string;
      subtitle: string;
      reference: Extract<CanvasAssistantReference, { type: 'asset' }>;
    };

/** 冻结当前发送时刻的画布选区快照。 */
export function freezeCanvasSelection(
  revision: number,
  selectedNodeIds: readonly string[],
): CanvasAssistantSelection {
  const uniqueIds = [...new Set(selectedNodeIds.map((id) => id.trim()).filter(Boolean))];
  return {
    revision: Math.max(0, Math.trunc(revision)),
    nodeIds: uniqueIds.slice(0, CANVAS_ASSISTANT_MAX_SELECTION_NODES),
  };
}

/** 计算结构化引用的稳定去重键。 */
export function assistantReferenceKey(ref: CanvasAssistantReference): string {
  switch (ref.type) {
    case 'node':
      return `node:${ref.nodeId}`;
    case 'asset':
      return `asset:${ref.assetId}@${ref.version}:${ref.mediaType}`;
    case 'skill':
      return `skill:${ref.skillId}`;
  }
}

/** 合并并去重结构化引用，保持顺序并遵守协议上限。 */
export function mergeAssistantReferences(
  existing: readonly CanvasAssistantReference[],
  incoming: readonly CanvasAssistantReference[],
): CanvasAssistantReference[] {
  const result: CanvasAssistantReference[] = [];
  const seen = new Set<string>();
  for (const ref of [...existing, ...incoming]) {
    const key = assistantReferenceKey(ref);
    if (seen.has(key)) continue;
    if (result.length >= CANVAS_ASSISTANT_MAX_REFERENCES) break;
    seen.add(key);
    result.push(ref);
  }
  return result;
}

/** 按稳定键移除一条显式引用。 */
export function removeAssistantReference(
  existing: readonly CanvasAssistantReference[],
  targetKey: string,
): CanvasAssistantReference[] {
  return existing.filter((ref) => assistantReferenceKey(ref) !== targetKey);
}

/** `@` 选择器：从当前项目节点和固定版本素材中检索候选项。 */
export function searchMentionCandidates(input: {
  nodes: readonly AssistantCanvasNodeSummary[];
  assets: readonly AssistantAssetCandidate[];
  query: string;
}): AssistantMentionCandidate[] {
  const q = input.query.trim().toLowerCase();
  const candidates: AssistantMentionCandidate[] = [];

  for (const node of input.nodes) {
    const label = node.label?.trim() || node.id;
    const match = !q || label.toLowerCase().includes(q) || node.id.toLowerCase().includes(q);
    if (!match) continue;
    candidates.push({
      kind: 'node',
      key: `node:${node.id}`,
      label,
      subtitle: `节点 · ${node.type}`,
      reference: { type: 'node', nodeId: node.id },
    });
  }

  for (const asset of input.assets) {
    const match =
      !q || asset.name.toLowerCase().includes(q) || asset.assetId.toLowerCase().includes(q);
    if (!match) continue;
    candidates.push({
      kind: 'asset',
      key: `asset:${asset.assetId}@${asset.version}:${asset.mediaType}`,
      label: asset.name,
      subtitle: `素材 · v${asset.version} · ${asset.mediaType}`,
      reference: {
        type: 'asset',
        assetId: asset.assetId,
        version: asset.version,
        mediaType: asset.mediaType,
      },
    });
  }

  return candidates;
}

/** `/` 选择器：检索当前账号已启用的技能。 */
export function searchSkillCandidates(input: {
  skills: readonly AssistantSkillCandidate[];
  query: string;
}): AssistantSkillCandidate[] {
  const q = input.query.trim().toLowerCase();
  return input.skills.filter((skill) => {
    if (skill.enabled === false) return false;
    if (!q) return true;
    return (
      skill.name.toLowerCase().includes(q) ||
      skill.id.toLowerCase().includes(q) ||
      Boolean(skill.description?.toLowerCase().includes(q))
    );
  });
}

export type DropZoneRectLike = {
  left: number;
  right: number;
  top: number;
  bottom: number;
};

/** 判断指针释放坐标是否落在任一助手投放区矩形内。 */
export function isPointOverAssistantDropZone(
  clientX: number,
  clientY: number,
  rects: readonly DropZoneRectLike[],
): boolean {
  return rects.some(
    (rect) =>
      clientX >= rect.left &&
      clientX <= rect.right &&
      clientY >= rect.top &&
      clientY <= rect.bottom,
  );
}

/**
 * 节点拖到悬浮球/助手投放区守卫：
 * 拖动开始快照初始坐标；松手若命中助手投放区，返回复原坐标，避免产生位移、撤销记录或保存请求。
 */
export function createNodeDragDropAssistantGuard() {
  const startPositions = new Map<string, { x: number; y: number }>();

  return {
    onDragStart(nodeId: string, position: { x: number; y: number }) {
      startPositions.set(nodeId, { x: position.x, y: position.y });
    },
    onDragStop(
      nodeId: string,
      dropPoint: { clientX: number; clientY: number },
      dropZoneRects: readonly DropZoneRectLike[],
    ):
      | { droppedOnAssistant: true; nodeId: string; restorePosition: { x: number; y: number } }
      | { droppedOnAssistant: false } {
      const origin = startPositions.get(nodeId);
      startPositions.delete(nodeId);
      if (
        origin &&
        isPointOverAssistantDropZone(dropPoint.clientX, dropPoint.clientY, dropZoneRects)
      ) {
        return { droppedOnAssistant: true, nodeId, restorePosition: origin };
      }
      return { droppedOnAssistant: false };
    },
  };
}

/** 校验消息中的“定位节点”引用在当前画布上是否仍然存在。 */
export function resolveNodeCitationTarget(
  citation: CanvasAssistantNodeCitation,
  currentNodes: readonly AssistantCanvasNodeSummary[],
):
  | { found: true; nodeId: string; label: string }
  | { found: false; nodeId: string; message: string } {
  const found = currentNodes.find((node) => node.id === citation.nodeId);
  if (!found) {
    return {
      found: false,
      nodeId: citation.nodeId,
      message: '该节点已删除或不属于当前项目',
    };
  }
  return {
    found: true,
    nodeId: found.id,
    label: found.label?.trim() || citation.label?.trim() || found.id,
  };
}
