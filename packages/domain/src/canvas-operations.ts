import { z } from 'zod';

import {
  defaultCanvasNodeLayoutOrigin,
  placeCanvasNodeCard,
  placeCanvasNodesNearSources,
} from './canvas-node-placement.js';
import { resolveCanvasNodeCardSize } from './canvas-node-size.js';
import {
  canvasDocumentSchema,
  canvasEdgeSchema,
  canvasGroupSchema,
  canvasNodeSchema,
  getExecutionPromptDocument,
  nodeDataSchema,
  type CanvasDocument,
  type CanvasEdge,
  type CanvasGroup,
  type CanvasNode,
} from './index.js';

/** 延迟读取入口中的基础合同，支持从 index 重导出而不触发循环初始化。 */
function createOperationSchema() {
  /** Agent 仅能编辑创作输入，不能写入来源、运行状态或生成结果。 */
  const editableNodeDataSchema = nodeDataSchema.pick({
    label: true,
    prompt: true,
    promptDocument: true,
    resourceRefs: true,
    parameters: true,
    modelAlias: true,
    credentialId: true,
    videoMode: true,
    enabled: true,
    inferenceStrength: true,
    imageEditSource: true,
  });

  const nodeShape = canvasNodeSchema.innerType();
  const nodePositionSchema = nodeShape.shape.position
    .extend({ x: z.number().finite(), y: z.number().finite() })
    .strict();
  const createNodeSchema = nodeShape
    .extend({
      // 落点可以省略：服务端按已有卡片自动排布，避免一批新节点全部叠在同一坐标。
      position: nodePositionSchema.optional(),
      data: editableNodeDataSchema
        .extend({
          mediaType: nodeDataSchema.shape.mediaType,
          mode: nodeDataSchema.shape.mode,
          assetId: nodeDataSchema.shape.assetId.refine((assetId) => {
            if (assetId === undefined) return true;
            try {
              encodeURIComponent(assetId);
              return true;
            } catch {
              return false;
            }
          }, 'source assetId must be URL-encodable'),
        })
        .strict(),
    })
    .strict()
    .superRefine((node, context) => {
      // 省略落点时按占位坐标校验节点合同；真实坐标在 applyCanvasOperations 中排布。
      const result = canvasNodeSchema.safeParse({
        ...node,
        position: node.position ?? { x: 0, y: 0 },
      });
      if (!result.success) for (const issue of result.error.issues) context.addIssue(issue);
      if (node.type !== node.data.mediaType)
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['data', 'mediaType'],
          message: 'node type and mediaType must match',
        });
      if (node.data.mode !== 'source' && node.data.assetId !== undefined)
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['data', 'assetId'],
          message: 'only source nodes may bind an existing asset',
        });
    });

  const updateNodeDataSchema = editableNodeDataSchema
    .partial()
    .strict()
    .refine(
      (data) =>
        Object.keys(data).length > 0 && Object.values(data).every((value) => value !== undefined),
      { message: 'node update must contain defined fields' },
    );

  return z
    .discriminatedUnion('type', [
      z
        .object({
          type: z.literal('create_node'),
          node: createNodeSchema,
          /** 已有素材必须冻结正整数版本；规范 URL 由应用函数生成。 */
          assetVersion: z.number().int().positive().optional(),
        })
        .strict(),
      z
        .object({
          type: z.literal('update_node'),
          nodeId: nodeShape.shape.id,
          data: updateNodeDataSchema,
        })
        .strict(),
      z.object({ type: z.literal('connect_nodes'), edge: canvasEdgeSchema.strict() }).strict(),
      z.object({ type: z.literal('disconnect_edge'), edgeId: canvasEdgeSchema.shape.id }).strict(),
      z
        .object({
          type: z.literal('replace_edge'),
          edgeId: canvasEdgeSchema.shape.id,
          edge: canvasEdgeSchema.strict(),
        })
        .strict(),
      z
        .object({
          type: z.literal('move_node'),
          nodeId: nodeShape.shape.id,
          position: nodePositionSchema,
        })
        .strict(),
      z.object({ type: z.literal('delete_node'), nodeId: nodeShape.shape.id }).strict(),
      z.object({ type: z.literal('upsert_group'), group: canvasGroupSchema.strict() }).strict(),
    ])
    .superRefine((operation, context) => {
      if (operation.type !== 'create_node') return;
      if ((operation.node.data.assetId !== undefined) !== (operation.assetVersion !== undefined))
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['assetVersion'],
          message: 'source assetId and assetVersion must be provided together',
        });
    });
}

let operationSchema: ReturnType<typeof createOperationSchema> | undefined;

/**
 * 原子画布编辑批次；操作按顺序执行，前序新建节点可供后续操作引用。
 * data 按字段浅合并，parameters 显式出现时整体替换，不提供隐式删除或 null 清除。
 */
export const canvasOperationsSchema = z
  .object({
    revision: z.number().int().nonnegative(),
    operations: z
      .array(z.lazy(() => (operationSchema ??= createOperationSchema())))
      .min(1)
      .max(100),
  })
  .strict();

export type CanvasOperations = z.infer<typeof canvasOperationsSchema>;

/** 调用方按 code 映射 409/400；revision 仅在版本冲突时返回当前版本。 */
export class CanvasOperationError extends Error {
  constructor(
    public readonly code: 'revision_conflict' | 'invalid_operation',
    message: string,
    public readonly revision?: number,
  ) {
    super(message);
    this.name = 'CanvasOperationError';
  }
}

/** 仅相同端点、用途和顺序才是重试；不同顺序不能隐式合并。 */
function isSameConnection(left: CanvasEdge, right: CanvasEdge): boolean {
  return (
    left.sourceNodeId === right.sourceNodeId &&
    left.sourceHandle === right.sourceHandle &&
    left.targetNodeId === right.targetNodeId &&
    left.targetHandle === right.targetHandle &&
    left.order === right.order
  );
}

/** 收集节点引用的资产 ID（用于无显式连线时定位来源节点）。 */
function collectReferencedAssetIds(data: {
  promptDocument?: CanvasNode['data']['promptDocument'];
  resourceRefs?: CanvasNode['data']['resourceRefs'];
}): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  const add = (assetId: string | undefined) => {
    if (!assetId || seen.has(assetId)) return;
    seen.add(assetId);
    ids.push(assetId);
  };
  if (data.promptDocument) {
    for (const block of data.promptDocument.blocks) {
      if (block.type === 'mention') add(block.assetId);
    }
  }
  if (data.resourceRefs) {
    for (const ref of data.resourceRefs) add(ref.assetId);
  }
  return ids;
}

/** 按连线、图片编辑源或资源引用解析新建节点关联的已有源节点。 */
function resolvePlacementSources(
  nodeId: string,
  nodeData: {
    imageEditSource?: CanvasNode['data']['imageEditSource'];
    promptDocument?: CanvasNode['data']['promptDocument'];
    resourceRefs?: CanvasNode['data']['resourceRefs'];
  },
  edgeSourcesByTarget: ReadonlyMap<string, readonly string[]>,
  existingNodes: readonly CanvasNode[],
): CanvasNode[] {
  const byId = new Map(existingNodes.map((candidate) => [candidate.id, candidate]));
  const pickByIds = (ids: readonly string[] | undefined): CanvasNode[] => {
    if (!ids || ids.length === 0) return [];
    const picked: CanvasNode[] = [];
    const seen = new Set<string>();
    for (const id of ids) {
      if (id === nodeId || seen.has(id)) continue;
      const found = byId.get(id);
      if (!found) continue;
      seen.add(id);
      picked.push(found);
    }
    return picked;
  };

  const fromEdges = pickByIds(edgeSourcesByTarget.get(nodeId));
  if (fromEdges.length > 0) return fromEdges;

  const editSourceId = nodeData.imageEditSource?.sourceNodeId;
  if (editSourceId) {
    const fromEdit = pickByIds([editSourceId]);
    if (fromEdit.length > 0) return fromEdit;
  }

  const assetIds = collectReferencedAssetIds(nodeData);
  if (assetIds.length === 0) return [];
  const matched: CanvasNode[] = [];
  const seen = new Set<string>();
  for (const assetId of assetIds) {
    const owner = existingNodes.find(
      (candidate) =>
        candidate.id !== nodeId && !seen.has(candidate.id) && candidate.data.assetId === assetId,
    );
    if (owner) {
      seen.add(owner.id);
      matched.push(owner);
    }
  }
  return matched;
}

function sourceGroupKey(sources: readonly CanvasNode[]): string {
  return sources
    .map((source) => source.id)
    .sort()
    .join('\0');
}

/**
 * 在内存中原子应用编辑；不修改输入、不启动生成、不读取资产或凭据。
 * 成功结果保留当前 revision，由存储层以相同 revision 做并发校验并递增。
 * 资产/凭据归属仍须由服务层校验，结构合法不代表调用者拥有访问权限。
 * @throws CanvasOperationError 批次、节点、端口、引用、DAG 或 revision 无效。
 */
export function applyCanvasOperations(
  document: CanvasDocument,
  batch: CanvasOperations,
): CanvasDocument {
  const parsed = canvasOperationsSchema.safeParse(batch);
  if (!parsed.success)
    throw new CanvasOperationError('invalid_operation', 'canvas operations batch is invalid');
  if (!canvasDocumentSchema.safeParse(document).success)
    throw new CanvasOperationError('invalid_operation', 'existing canvas document is invalid');
  if (parsed.data.revision !== document.revision)
    throw new CanvasOperationError(
      'revision_conflict',
      'canvas revision is stale',
      document.revision,
    );

  const next: CanvasDocument & { groups: CanvasGroup[] } = {
    ...document,
    nodes: [...document.nodes],
    edges: [...document.edges],
    groups: [...(document.groups ?? [])],
  };
  const nodeIds = new Set(next.nodes.map((node) => node.id));
  const edgeIds = new Set(next.edges.map((edge) => edge.id));

  // 预扫描本批次的连线与省略坐标的新建节点，使同一源节点派生出的 1 对 N 新节点
  // 能按思维导图对称扇出就近落位（例如 1 对 3：上、正对、下），不再统一扔到全图最底部。
  const edgeSourcesByTarget = new Map<string, string[]>();
  for (const operation of parsed.data.operations) {
    if (operation.type !== 'connect_nodes' && operation.type !== 'replace_edge') continue;
    const { sourceNodeId, targetNodeId } = operation.edge;
    const list = edgeSourcesByTarget.get(targetNodeId) ?? [];
    if (!list.includes(sourceNodeId)) list.push(sourceNodeId);
    edgeSourcesByTarget.set(targetNodeId, list);
  }
  const autoPlacedCreates = parsed.data.operations
    .filter(
      (
        operation,
      ): operation is Extract<CanvasOperations['operations'][number], { type: 'create_node' }> =>
        operation.type === 'create_node' && operation.node.position === undefined,
    )
    .map((operation) => ({
      id: operation.node.id,
      data: operation.node.data,
      size: resolveCanvasNodeCardSize({
        mediaType: operation.node.data.mediaType,
        parameters: operation.node.data.parameters,
        width: operation.node.width,
        height: operation.node.height,
      }),
    }));
  const precomputedPositions = new Map<string, { x: number; y: number }>();

  for (const operation of parsed.data.operations) {
    if (operation.type === 'create_node') {
      if (nodeIds.has(operation.node.id))
        throw new CanvasOperationError('invalid_operation', 'node id already exists');
      const { node } = operation;
      // 新建节点没有显式尺寸时按创作参数补齐，避免继续落成 230×216 的近方形默认卡；
      // 显式给出的宽/高保持原值，旧画布恢复不受影响。
      const size = resolveCanvasNodeCardSize({
        mediaType: node.data.mediaType,
        parameters: node.data.parameters,
        width: node.width,
        height: node.height,
      });
      let position: { x: number; y: number };
      if (node.position !== undefined) {
        position = placeCanvasNodeCard({
          position: node.position,
          width: size.width,
          height: size.height,
          existing: next.nodes,
        });
      } else if (precomputedPositions.has(node.id)) {
        position = precomputedPositions.get(node.id)!;
      } else {
        const sources = resolvePlacementSources(
          node.id,
          node.data,
          edgeSourcesByTarget,
          next.nodes,
        );
        if (sources.length > 0) {
          const groupKey = sourceGroupKey(sources);
          // 收集同批中尚未落地、共享同一组源节点的兄弟节点，整体按思维导图对称分布。
          const siblings = autoPlacedCreates.filter((candidate) => {
            if (nodeIds.has(candidate.id) || precomputedPositions.has(candidate.id)) return false;
            if (candidate.id === node.id) return true;
            const candidateSources = resolvePlacementSources(
              candidate.id,
              candidate.data,
              edgeSourcesByTarget,
              next.nodes,
            );
            return candidateSources.length > 0 && sourceGroupKey(candidateSources) === groupKey;
          });
          const batchPositions = placeCanvasNodesNearSources({
            sources,
            cards: siblings.map((sibling) => sibling.size),
            existing: next.nodes,
          });
          siblings.forEach((sibling, index) => {
            precomputedPositions.set(sibling.id, batchPositions[index]!);
          });
          position = precomputedPositions.get(node.id)!;
        } else {
          position = placeCanvasNodeCard({
            width: size.width,
            height: size.height,
            existing: next.nodes,
            origin: defaultCanvasNodeLayoutOrigin(document.nodes, size),
          });
        }
      }
      const sizedNode = { ...node, ...size, position };
      next.nodes.push(
        node.data.assetId === undefined
          ? sizedNode
          : {
              ...sizedNode,
              data: {
                ...sizedNode.data,
                contentUrl: `/v1/assets/${encodeURIComponent(node.data.assetId)}/versions/${operation.assetVersion}/content`,
              },
            },
      );
      nodeIds.add(operation.node.id);
    } else if (operation.type === 'connect_nodes') {
      const sameId = next.edges.find((edge) => edge.id === operation.edge.id);
      if (sameId && !isSameConnection(sameId, operation.edge))
        throw new CanvasOperationError('invalid_operation', 'edge id already exists');
      if (!nodeIds.has(operation.edge.sourceNodeId) || !nodeIds.has(operation.edge.targetNodeId))
        throw new CanvasOperationError('invalid_operation', 'edge references a missing node');
      // 重试可能生成新 ID；保留已存边的身份，不再累加一条相同的引用。
      if (next.edges.some((edge) => isSameConnection(edge, operation.edge))) continue;
      next.edges.push(operation.edge);
      edgeIds.add(operation.edge.id);
    } else if (operation.type === 'disconnect_edge' || operation.type === 'replace_edge') {
      const index = next.edges.findIndex((edge) => edge.id === operation.edgeId);
      if (index === -1)
        throw new CanvasOperationError('invalid_operation', 'operation references a missing edge');
      if (operation.type === 'disconnect_edge') {
        next.edges.splice(index, 1);
        edgeIds.delete(operation.edgeId);
      } else {
        const replacement = operation.edge;
        if (replacement.id !== operation.edgeId && edgeIds.has(replacement.id))
          throw new CanvasOperationError('invalid_operation', 'edge id already exists');
        if (!nodeIds.has(replacement.sourceNodeId) || !nodeIds.has(replacement.targetNodeId))
          throw new CanvasOperationError('invalid_operation', 'edge references a missing node');
        // 替换只改变精确指定的边；不能顺带吞掉另一条既有边。
        if (
          next.edges.some(
            (edge, edgeIndex) => edgeIndex !== index && isSameConnection(edge, replacement),
          )
        )
          throw new CanvasOperationError(
            'invalid_operation',
            'replacement connection already exists',
          );
        next.edges[index] = replacement;
        edgeIds.delete(operation.edgeId);
        edgeIds.add(replacement.id);
      }
    } else if (operation.type === 'delete_node') {
      const index = next.nodes.findIndex((node) => node.id === operation.nodeId);
      if (index === -1)
        throw new CanvasOperationError('invalid_operation', 'operation references a missing node');
      next.nodes.splice(index, 1);
      nodeIds.delete(operation.nodeId);
      // 删节点必须同时清掉它的所有连线，避免留下悬空边。
      next.edges = next.edges.filter((edge) => {
        const incident =
          edge.sourceNodeId === operation.nodeId || edge.targetNodeId === operation.nodeId;
        if (incident) edgeIds.delete(edge.id);
        return !incident;
      });
      next.groups = next.groups
        .map((group) => ({
          ...group,
          nodeIds: group.nodeIds.filter((nodeId) => nodeId !== operation.nodeId),
        }))
        .filter((group) => group.nodeIds.length > 0);
    } else if (operation.type === 'upsert_group') {
      for (const nodeId of operation.group.nodeIds) {
        if (!nodeIds.has(nodeId))
          throw new CanvasOperationError('invalid_operation', 'group references a missing node');
      }
      const index = next.groups.findIndex((group) => group.id === operation.group.id);
      next.groups =
        index === -1
          ? [...next.groups, operation.group]
          : next.groups.map((group, groupIndex) =>
              groupIndex === index ? operation.group : group,
            );
    } else {
      const index = next.nodes.findIndex((node) => node.id === operation.nodeId);
      if (index === -1)
        throw new CanvasOperationError('invalid_operation', 'operation references a missing node');
      const node = next.nodes[index]!;
      if (operation.type === 'move_node')
        next.nodes[index] = { ...node, position: operation.position };
      else {
        const data = { ...node.data, ...operation.data };
        if (operation.data.prompt !== undefined && operation.data.promptDocument === undefined)
          delete data.promptDocument;
        next.nodes[index] = { ...node, data };
      }
    }
  }

  if (!canvasDocumentSchema.safeParse(next).success)
    throw new CanvasOperationError('invalid_operation', 'canvas graph or node data is invalid');
  try {
    for (const node of next.nodes) getExecutionPromptDocument(node.data);
  } catch {
    throw new CanvasOperationError('invalid_operation', 'canvas prompt references are invalid');
  }
  return next;
}
