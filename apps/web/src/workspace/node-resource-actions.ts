/** 为当前节点添加、移除画布资源及保存引用顺序；纯计算，不触发上传或生成。 */
import {
  getEffectivePromptDocument,
  mentionDisplayName,
  nodeDataSchema,
  renderPromptDocument,
  uniqueResourceDisplayName,
  type Asset,
  type NodeResourceRef,
  type PromptDocument,
  type PromptMention,
  type VideoFrameRole,
} from '@multimodal-canvas/domain';

import { markDownstreamNodesStale, type AssetFlowNode, type FlowEdge } from '../canvas-utils';
import { validateResolvedCanvasConnection } from '../connection-utils';
import { projectConnectedPromptDocument } from '../resource-mention-sync';
import {
  collectConnectedPromptAssets,
  createConnectedResourceReferenceId,
  createSelectedNodesPromptDocument,
  type ConnectedPromptAsset,
} from './connected-prompt-assets';

/** 引用身份包含冻结版本；相同资产的不同版本不可在排序时合并。 */
export type NodeResourceIdentity = Pick<NodeResourceRef, 'assetId' | 'assetVersion'>;

/** 返回可用于去重和排序的版本化身份，不依赖名称或卡片序号。 */
function identity(
  resource: NodeResourceIdentity | Pick<ConnectedPromptAsset, 'id' | 'assetVersion'>,
): string {
  return JSON.stringify([
    'assetId' in resource ? resource.assetId : resource.id,
    resource.assetVersion,
  ]);
}

/** 返回带可选帧角色的版本化身份键，允许同一图片分别作为首帧和尾帧。 */
function roleIdentity(
  resource: Pick<NodeResourceRef, 'assetId' | 'assetVersion' | 'role'>,
): string {
  return resource.role
    ? JSON.stringify([resource.assetId, resource.assetVersion, resource.role])
    : identity(resource);
}

/** 保持首帧在尾帧之前，其余非帧参考保留原有顺序。 */
function orderFrameResourceRefs(refs: readonly NodeResourceRef[]): NodeResourceRef[] {
  const first = refs.filter((ref) => ref.role === 'firstFrame');
  const last = refs.filter((ref) => ref.role === 'lastFrame');
  if (first.length === 0 && last.length === 0) return [...refs];
  const others = refs.filter((ref) => ref.role !== 'firstFrame' && ref.role !== 'lastFrame');
  return [...first, ...last, ...others];
}

/**
 * 解析视频节点当前模式下应填充的下一个帧槽位：
 * - `first_frame` 始终为 `firstFrame`；
 * - `first_last_frame` 若 `firstFrame` 为空则优先填 `firstFrame`，否则填 `lastFrame`；
 * - 其他模式返回 `undefined`。
 */
export function resolveNextVideoFrameRole(
  target: Pick<AssetFlowNode, 'id' | 'data'>,
  edges: readonly FlowEdge[],
): VideoFrameRole | undefined {
  if (target.data.mediaType !== 'video') return undefined;
  if (target.data.videoMode === 'first_frame') return 'firstFrame';
  if (target.data.videoMode !== 'first_last_frame') return undefined;
  const hasFirstEdge = edges.some(
    (edge) => edge.target === target.id && edge.targetHandle === 'input:firstFrame',
  );
  const hasFirstRef = (target.data.resourceRefs ?? []).some(
    (ref) => ref.attached && ref.role === 'firstFrame',
  );
  return hasFirstEdge || hasFirstRef ? 'lastFrame' : 'firstFrame';
}

function readAssetVersionForFrame(asset: Asset): number {
  const version = asset.latestVersion ?? asset.metadata?.version;
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1)
    throw new Error('资源缺少明确版本，请重新上传或刷新后重试');
  if (asset.status === 'archived' || asset.archivedAt) throw new Error('资源已归档，不能设为帧图');
  return version;
}

/** 普通上传只填空槽。同版图片已占任一帧时，交由资料池按冻结身份去重。 */
export function resolveUploadedVideoFrameRole(
  target: AssetFlowNode,
  nodes: readonly AssetFlowNode[],
  edges: readonly FlowEdge[],
  assets: readonly Asset[],
  asset: Asset,
): VideoFrameRole | undefined {
  if (target.data.mediaType !== 'video' || asset.mediaType !== 'image') return undefined;
  const mode = target.data.videoMode;
  if (mode !== 'first_frame' && mode !== 'first_last_frame') return undefined;
  const version = readAssetVersionForFrame(asset);
  const frameRefs = (target.data.resourceRefs ?? []).filter(
    (ref) => ref.attached && (ref.role === 'firstFrame' || ref.role === 'lastFrame'),
  );
  const frameEdges = edges.filter(
    (edge) =>
      edge.target === target.id &&
      (edge.targetHandle === 'input:firstFrame' || edge.targetHandle === 'input:lastFrame'),
  );
  if (
    frameRefs.some((ref) => ref.assetId === asset.id && ref.assetVersion === version) ||
    collectConnectedPromptAssets(target.id, nodes, frameEdges, assets).some(
      (input) =>
        !input.versionUnavailable && input.id === asset.id && input.assetVersion === version,
    )
  )
    return undefined;
  const roles: VideoFrameRole[] =
    mode === 'first_frame' ? ['firstFrame'] : ['firstFrame', 'lastFrame'];
  return roles.find(
    (role) =>
      !frameRefs.some((ref) => ref.role === role) &&
      !frameEdges.some((edge) => edge.targetHandle === `input:${role}`),
  );
}

/** 绑定来源节点而非来源当前版本；旧 ID 迁移只保留已有的显式排序标记。 */
function bindReferenceSource(reference: NodeResourceRef, sourceNodeId: string): NodeResourceRef {
  const id = createConnectedResourceReferenceId(sourceNodeId, reference.assetId);
  return { ...reference, id: reference.id.startsWith('ordered:') ? 'ordered:' + id : id };
}

/**
 * 先恢复编辑器可见的未冻结别名投影，再合并正文和连线引用；不复活已解绑的冻结引用。
 * @returns 同一有效文档、引用池及是否需要写回投影；旧别名列表不声明资源排序。
 * @throws 旧别名有歧义、版本未知或投影文档超过限制时拒绝操作。
 */
function referencePool(
  target: AssetFlowNode,
  nodes: readonly AssetFlowNode[],
  edges: readonly FlowEdge[],
  assets: readonly Asset[],
): { references: NodeResourceRef[]; document: PromptDocument; projected: boolean } {
  const references: NodeResourceRef[] = [];
  const savedReferences = target.data.resourceRefs ?? [];
  const seen = new Set<string>();
  const connected = collectConnectedPromptAssets(target.id, nodes, edges, assets);
  const promptDocument = projectConnectedPromptDocument(target.data, connected);
  const document = getEffectivePromptDocument({ ...target.data, promptDocument });
  const projected = promptDocument !== target.data.promptDocument;
  if (connected.some((input) => input.versionUnavailable)) {
    throw new Error('引用资源的来源绑定或版本不明确，请先确认来源连线');
  }
  const mentions = document.blocks.filter((block) => block.type === 'mention');
  const mentionKeys = new Set(mentions.map(identity));
  const connectedByKey = new Map(connected.map((input) => [identity(input), input]));
  /** 按冻结身份（含显式帧角色）去重，并把已解析的旧别名迁移到来源 ID，不改变已确认顺序。 */
  const add = (resource: NodeResourceRef, input?: ConnectedPromptAsset, promote = false) => {
    const key = roleIdentity(resource);
    const existingIndex = references.findIndex((item) => roleIdentity(item) === key);
    if (existingIndex >= 0) {
      if (promote && !references[existingIndex]!.attached)
        references[existingIndex] = { ...references[existingIndex]!, attached: true };
      return;
    }
    if (seen.has(key)) return;
    seen.add(key);
    const saved =
      savedReferences.find((item) => roleIdentity(item) === key) ??
      (resource.role
        ? undefined
        : savedReferences.find((item) => identity(item) === identity(resource))) ??
      (input?.referenceNeedsSync
        ? savedReferences.find(
            (item) =>
              item.assetId === resource.assetId &&
              item.assetVersion === undefined &&
              item.name === input.referenceName,
          )
        : undefined);
    const role = resource.role ?? saved?.role;
    const reference: NodeResourceRef = {
      ...resource,
      id: saved?.id ?? resource.id,
      name: saved?.name ?? resource.name,
      ...(saved?.attached ? { attached: true } : {}),
      ...(role ? { role } : {}),
    };
    const bound = input?.sourceNodeId
      ? bindReferenceSource(reference, input.sourceNodeId)
      : reference;
    references.push(promote ? { ...bound, attached: true } : bound);
  };
  // 先按已保存顺序恢复旧资料；正文删除不会复活未 attached 的旧引用，
  // 仍存在的连线则保留其卡片顺序和来源绑定。
  for (const resource of savedReferences) {
    const input =
      connectedByKey.get(identity(resource)) ??
      (resource.assetVersion === undefined
        ? connected.find(
            (item) =>
              item.referenceNeedsSync &&
              item.id === resource.assetId &&
              item.referenceName === resource.name,
          )
        : undefined);
    const resolved =
      input?.assetVersion !== undefined && resource.assetVersion === undefined
        ? { ...resource, assetVersion: input.assetVersion }
        : resource;
    const key = identity(resolved);
    if (!resource.attached && !mentionKeys.has(key) && !input) continue;
    add(resolved, input, Boolean(resource.attached || (mentionKeys.has(key) && !input)));
  }

  // 没有资料池的旧节点按编辑器原顺序恢复正文引用，再追加连线资料。
  for (const block of mentions) {
    const input = connectedByKey.get(identity(block));
    add(
      {
        id: `reference:${block.mentionId}`,
        assetId: block.assetId,
        mediaType: block.mediaType,
        name: input?.referenceName ?? mentionDisplayName(block),
        ...(block.assetVersion !== undefined ? { assetVersion: block.assetVersion } : {}),
      },
      input,
      !input,
    );
  }
  // 连线输入默认只是执行图输入，尤其不能把首尾帧转成 generic attached。
  const names = new Set(references.map((reference) => reference.name));
  for (const input of connected) {
    if (input.versionUnavailable || input.assetVersion === undefined) continue;
    if (references.some((reference) => identity(reference) === identity(input))) continue;
    const name = input.referenceName ?? uniqueResourceDisplayName(input.name, names);
    names.add(name);
    add(
      {
        id: `connected:${input.id}:${input.assetVersion ?? ''}`,
        assetId: input.id,
        mediaType: input.mediaType,
        name,
        ...(input.assetVersion !== undefined ? { assetVersion: input.assetVersion } : {}),
      },
      input,
    );
  }

  return { references, document, projected };
}

/**
 * 把已上传资源追加到节点独立资料池，不改正文或创建来源节点、连线。
 * @param target 接收上传结果的节点；调用方负责校验当前用户、忙碌状态和编辑会话。
 * @param nodes 当前画布节点，供既有资料池恢复冻结来源。
 * @param edges 当前连线；视频模式切换不得丢弃已有首尾帧输入。
 * @param assets 当前项目目录，只用于恢复已有引用的展示元数据。
 * @param asset 上传接口返回的资源，必须携带正整数版本。
 * @returns 待原子保存的数据及变更标志；重复身份沿用原别名、顺序和模式。
 * @throws 版本未知、资源归档或资料结构无效时整次拒绝。
 */
export function attachUploadedNodeResource(
  target: AssetFlowNode,
  nodes: readonly AssetFlowNode[],
  edges: readonly FlowEdge[],
  assets: readonly Asset[],
  asset: Asset,
): { data: AssetFlowNode['data']; changed: boolean } {
  const version = asset.latestVersion ?? asset.metadata?.version;
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1)
    throw new Error('上传资源缺少明确版本，请重新上传');
  if (asset.status === 'archived' || asset.archivedAt) throw new Error('上传资源已归档，不能添加');
  const { references } = referencePool(target, nodes, edges, assets);
  if (
    references.some(
      (reference) => reference.assetId === asset.id && reference.assetVersion === version,
    )
  )
    return { data: target.data, changed: false };
  const resourceRefs = [
    ...references,
    {
      id: `reference:uploaded:${encodeURIComponent(asset.id)}:${version}`,
      assetId: asset.id,
      assetVersion: version,
      mediaType: asset.mediaType,
      name: uniqueResourceDisplayName(
        asset.name,
        new Set(references.map((reference) => reference.name)),
      ),
      attached: true,
    },
  ];
  const data: AssetFlowNode['data'] = {
    ...target.data,
    resourceRefs,
    stale: true,
  };
  nodeDataSchema.parse(data);
  return { data, changed: true };
}

/**
 * 原子添加节点资料及来源连线，不改正文；重复点击同一身份不会重复添加。
 * @param targetId 保持选中的生成节点，不允许选择自身或无资源来源。
 * @param sourceId 被点击的画布节点；引用其当前已确定版本，不生成新资源。
 * @param options 正文 @ 关闭自动填帧，继续使用普通参考连线。
 * @returns 新图及 changed 标志；原数组和节点不变，成功变更可作为一个撤销步骤保存。
 * 素材/图片修改节点只保存独立资料，不添加输入边；其他节点原子添加连线。
 * 视频新资料按媒体保存参考角色；已有首尾帧继续使用原角色，不改用户选择的模式。
 * @throws 资源缺失、版本未知、循环、来源绑定歧义或数据结构无效时整次拒绝。
 */
export function addNodeResourceReference(
  nodes: readonly AssetFlowNode[],
  edges: readonly FlowEdge[],
  assets: readonly Asset[],
  targetId: string,
  sourceId: string,
  options?: { autoFillVideoFrames: boolean },
): { nodes: AssetFlowNode[]; edges: FlowEdge[]; changed: boolean } {
  const target = nodes.find((node) => node.id === targetId);
  const source = nodes.find((node) => node.id === sourceId);
  if (!target || !source) throw new Error('节点已不存在，请退出添加模式后重试');
  if (targetId === sourceId) throw new Error('不能把节点自身添加为参考资源');
  // 素材节点没有输入口；图片修改节点保留原图连线，额外资料独立保存到引用池。
  const referenceOnly = target.data.mode === 'source' || Boolean(target.data.imageEditSource);
  const currentSource = source.data.manualOutput
    ? { ...source, data: { ...source.data, resultAsset: undefined } }
    : source;
  const picked = createSelectedNodesPromptDocument([currentSource], assets).blocks.find(
    (block): block is PromptMention => block.type === 'mention',
  );
  if (!picked) throw new Error('来源节点没有可引用的资源');
  const { references: pool, document, projected } = referencePool(target, nodes, edges, assets);
  const existing = pool.find((item) => identity(item) === identity(picked));
  const name =
    existing?.name ??
    uniqueResourceDisplayName(picked.label, new Set(pool.map((item) => item.name)));
  const hasEdge = edges.some((edge) => edge.source === sourceId && edge.target === targetId);
  const hasFrameEdge = edges.some(
    (edge) =>
      edge.source === sourceId &&
      edge.target === targetId &&
      (edge.targetHandle === 'input:firstFrame' || edge.targetHandle === 'input:lastFrame'),
  );
  const reference = existing ?? {
    id: `reference:${picked.mentionId}`,
    assetId: picked.assetId,
    assetVersion: picked.assetVersion,
    mediaType: picked.mediaType,
    name,
  };
  const boundReference = referenceOnly
    ? reference
    : existing?.id.replace(/^(?:ordered:)+/, '').startsWith('connected:source:')
      ? existing
      : bindReferenceSource(reference, sourceId);
  if (
    pool.some(
      (item) =>
        item !== existing &&
        item.id.replace(/^(?:ordered:)+/, '') === boundReference.id.replace(/^(?:ordered:)+/, ''),
    )
  ) {
    throw new Error('该来源已绑定其他冻结版本，请先确认原引用；正文和连线未改变');
  }
  const resourceRefs = existing
    ? pool.map((item) =>
        item === existing
          ? { ...boundReference, ...(!hasFrameEdge ? { attached: true } : {}) }
          : item,
      )
    : [...pool, { ...boundReference, attached: true }];
  const unchangedReferences =
    resourceRefs.length === target.data.resourceRefs?.length &&
    resourceRefs.every((item, index) => {
      const saved = target.data.resourceRefs![index];
      return (
        item.id === saved.id &&
        identity(item) === identity(saved) &&
        item.name === saved.name &&
        item.attached === saved.attached &&
        item.mediaType === saved.mediaType
      );
    });
  if ((hasEdge || referenceOnly) && !projected && unchangedReferences)
    return { nodes: [...nodes], edges: [...edges], changed: false };
  // 资料引用保留用户模式与既有帧语义；模型是否支持由上游判断。
  const nextTarget: AssetFlowNode = {
    ...target,
    data: {
      ...target.data,
      ...nodeDataSchema.parse({
        ...target.data,
        ...(projected ? { promptDocument: document } : {}),
        resourceRefs,
        stale: true,
      }),
    },
  };
  const nextNodes = nodes.map((node) => (node.id === targetId ? nextTarget : node));
  const nextEdges = [...edges];
  if (!hasEdge && !referenceOnly) {
    const isAutoFrameMode =
      options?.autoFillVideoFrames !== false &&
      target.data.mediaType === 'video' &&
      picked.mediaType === 'image' &&
      (target.data.videoMode === 'first_frame' || target.data.videoMode === 'first_last_frame');
    if (isAutoFrameMode) {
      const frameRole = resolveNextVideoFrameRole(target, edges)!;
      const targetHandle = `input:${frameRole}`;
      const removedEdges = edges.filter(
        (edge) =>
          edge.target === targetId &&
          (edge.targetHandle === targetHandle ||
            (edge.source === sourceId && edge.targetHandle === 'input:referenceImage')),
      );
      const keptEdges = edges.filter((edge) => !removedEdges.includes(edge));
      const validation = validateResolvedCanvasConnection(
        {
          source: sourceId,
          target: targetId,
          sourceHandle: 'output:image',
          targetHandle,
        },
        [...nodes],
        keptEdges,
      );
      if (!validation.ok)
        throw new Error(
          validation.reason === 'cycle'
            ? '不能创建循环依赖'
            : '该资源类型无法连接当前节点，请检查生成模式',
        );
      const nextEdges = [
        ...keptEdges,
        {
          ...validation.connection,
          id: `edge_reference_${crypto.randomUUID()}`,
          animated: true,
        },
      ];
      const nextRefs = orderFrameResourceRefs(
        dropExclusiveEdgeRefs(
          (target.data.resourceRefs ?? []).filter(
            (ref) =>
              ref.role !== frameRole &&
              !(ref.attached && !ref.role && identity(ref) === identity(picked)),
          ),
          removedEdges,
          nextEdges,
          targetId,
          nodes,
          assets,
        ),
      );
      const frameTarget: AssetFlowNode = {
        ...target,
        data: {
          ...target.data,
          ...nodeDataSchema.parse({
            ...target.data,
            ...(projected ? { promptDocument: document } : {}),
            ...(target.data.resourceRefs || nextRefs.length ? { resourceRefs: nextRefs } : {}),
            stale: true,
          }),
        },
      };
      const frameNodes = nodes.map((node) => (node.id === targetId ? frameTarget : node));
      return {
        nodes: markDownstreamNodesStale(frameNodes, nextEdges, [targetId]),
        edges: nextEdges,
        changed: true,
      };
    }
    const videoReferenceRole =
      picked.mediaType === 'image'
        ? 'referenceImage'
        : picked.mediaType === 'audio'
          ? 'audioTrack'
          : picked.mediaType === 'video'
            ? 'content'
            : 'prompt';
    const validation = validateResolvedCanvasConnection(
      {
        source: sourceId,
        target: targetId,
        sourceHandle: null,
        targetHandle: target.data.mediaType === 'video' ? `input:${videoReferenceRole}` : null,
      },
      nextNodes,
      nextEdges,
    );
    if (!validation.ok)
      throw new Error(
        validation.reason === 'cycle'
          ? '不能创建循环依赖'
          : '该资源类型无法连接当前节点，请检查生成模式',
      );
    nextEdges.push({
      ...validation.connection,
      id: `edge_reference_${crypto.randomUUID()}`,
      animated: true,
    });
  }
  return {
    nodes: markDownstreamNodesStale(nextNodes, nextEdges, [targetId]),
    edges: nextEdges,
    changed: true,
  };
}

/**
 * 保存带 ordered: 标记的完整排列，保留正文、资产版本和来源连线身份。
 * @param resources 资源条拖拽后的全部版本化身份，不能缺项或重复。
 * @returns 待保存的目标节点数据；连线与提示词文字不移动。
 * @throws 引用池已变化、身份无效或超过引用数量限制时拒绝，不静默丢弃资源。
 */
export function reorderNodeResources(
  target: AssetFlowNode,
  nodes: readonly AssetFlowNode[],
  edges: readonly FlowEdge[],
  assets: readonly Asset[],
  resources: readonly NodeResourceIdentity[],
): AssetFlowNode['data'] {
  const { references: pool, document, projected } = referencePool(target, nodes, edges, assets);
  const byId = new Map(pool.map((item) => [identity(item), item]));
  const keys = resources.map(identity);
  if (
    keys.length !== pool.length ||
    new Set(keys).size !== pool.length ||
    keys.some((key) => !byId.has(key))
  ) {
    throw new Error('引用资源已变化，请重新拖动排序');
  }
  const resourceRefs = keys.map((key) => {
    const reference = byId.get(key)!;
    return {
      ...reference,
      id: reference.id.startsWith('ordered:') ? reference.id : 'ordered:' + reference.id,
    };
  });
  const data = { ...target.data, ...(projected ? { promptDocument: document } : {}), resourceRefs };
  nodeDataSchema.parse(data);
  return data;
}

/**
 * 移除目标资源的文字绑定、冻结引用和入边，保留全部提示词文字及源节点。
 * @param targetId 当前被编辑的节点 ID；不会操作同来源连接的其他目标。
 * @param resource 被点击卡片的资产及版本；未知版本只匹配未知版本卡片。
 * @param document 编辑器解除绑定后的文档；省略时将目标提及转换为普通文字。
 * @returns 新图及 changed 标志，供父层一次记录撤销和自动保存；不修改输入数据。
 * @throws 目标不存在、文档改变原文或数据不合法时拒绝整次操作。
 */
export function removeNodeResourceReference(
  nodes: readonly AssetFlowNode[],
  edges: readonly FlowEdge[],
  assets: readonly Asset[],
  targetId: string,
  resource: NodeResourceIdentity,
  document?: PromptDocument,
): { nodes: AssetFlowNode[]; edges: FlowEdge[]; changed: boolean } {
  const target = nodes.find((node) => node.id === targetId);
  if (!target) throw new Error('节点已不存在，请重新打开编辑器');
  const key = identity(resource);
  // 每条边独立解析，避免资源条去重后漏掉同资产同版本的其他来源。
  const removedInputs = edges.flatMap((edge) => {
    if (edge.target !== targetId || edge.targetHandle === 'input:imageEdit') return [];
    const input = collectConnectedPromptAssets(targetId, nodes, [edge], assets)[0];
    return input && identity({ assetId: input.id, assetVersion: input.assetVersion }) === key
      ? [{ edge, input }]
      : [];
  });
  const removedEdges = new Set(removedInputs.map(({ edge }) => edge.id));
  const references = target.data.resourceRefs;
  const resourceRefs = references?.filter((reference) => {
    if (identity(reference) === key) return false;
    if (reference.assetId !== resource.assetId || reference.assetVersion !== undefined) return true;
    const referenceId = reference.id.replace(/^(?:ordered:)+/, '');
    return !removedInputs.some(({ edge, input }) =>
      referenceId.startsWith('connected:source:')
        ? referenceId === createConnectedResourceReferenceId(edge.source, input.id)
        : input.referenceNeedsSync && input.referenceName === reference.name,
    );
  });
  const previousDocument = getEffectivePromptDocument(target.data);
  const hasMention = previousDocument.blocks.some(
    (block) => block.type === 'mention' && identity(block) === key,
  );
  if (!removedEdges.size && resourceRefs?.length === references?.length && !hasMention) {
    return { nodes: [...nodes], edges: [...edges], changed: false };
  }
  const blocks: PromptDocument['blocks'] = [];
  for (const block of (document ?? previousDocument).blocks) {
    const next =
      block.type === 'mention' && identity(block) === key
        ? { type: 'text' as const, text: block.inline ? '' : mentionDisplayName(block) }
        : block;
    const last = blocks.at(-1);
    if (next.type === 'text' && last?.type === 'text') {
      blocks[blocks.length - 1] = { type: 'text', text: last.text + next.text };
    } else blocks.push(next);
  }
  const nextDocument: PromptDocument = { ...(document ?? previousDocument), blocks };
  const prompt = renderPromptDocument(nextDocument);
  if (prompt !== renderPromptDocument(previousDocument)) {
    throw new Error('提示词已变化，请重新点击移除引用；当前文字未修改');
  }
  const data = {
    ...target.data,
    promptDocument: nextDocument,
    prompt,
    ...(references ? { resourceRefs } : {}),
    stale: true,
  };
  nodeDataSchema.parse(data);
  const nextEdges = edges.filter((edge) => !removedEdges.has(edge.id));
  const nextNodes = nodes.map((node) => (node.id === targetId ? { ...node, data } : node));
  return {
    nodes: markDownstreamNodesStale(nextNodes, nextEdges, [targetId]),
    edges: nextEdges,
    changed: true,
  };
}

/**
 * 断开明确指定的连线，并只清理其目标节点上最后一个同版本来源所绑定的引用。
 * 未知版本不会用于推断；提示词提及改为原显示文字，确保可见正文不变。
 */
export function disconnectCanvasEdges(
  nodes: readonly AssetFlowNode[],
  edges: readonly FlowEdge[],
  assets: readonly Asset[],
  removedEdgeIds: ReadonlySet<string>,
): { nodes: AssetFlowNode[]; edges: FlowEdge[]; changed: boolean } {
  const removedEdges = edges.filter((edge) => removedEdgeIds.has(edge.id));
  if (!removedEdges.length) return { nodes: [...nodes], edges: [...edges], changed: false };

  const nextEdges = edges.filter((edge) => !removedEdgeIds.has(edge.id));
  const removedSourceIds = new Set(removedEdges.map((edge) => edge.source));
  // 停用的来源节点仍可能已在目标节点上留下引用或提及；仅在解析被移除边时临时视作可用，
  // remainingByTarget 继续使用原始 nodes，避免把其他停用来源误算成有效剩余输入。
  const nodesForRemovedEdges = nodes.some(
    (node) => removedSourceIds.has(node.id) && node.data.enabled === false,
  )
    ? nodes.map((node) =>
        removedSourceIds.has(node.id) && node.data.enabled === false
          ? { ...node, data: { ...node.data, enabled: true } }
          : node,
      )
    : nodes;
  const targetIds = new Set<string>();
  const detachedByTarget = new Map<
    string,
    Map<string, { assetId: string; assetVersion: number; inputs: ConnectedPromptAsset[] }>
  >();

  for (const edge of removedEdges) {
    targetIds.add(edge.target);
    if (edge.targetHandle === 'input:imageEdit') continue;
    const input = collectConnectedPromptAssets(
      edge.target,
      nodesForRemovedEdges,
      [edge],
      assets,
    )[0];
    if (!input || input.versionUnavailable || input.assetVersion === undefined) continue;

    const key = identity({ assetId: input.id, assetVersion: input.assetVersion });
    const byIdentity = detachedByTarget.get(edge.target) ?? new Map();
    const group = byIdentity.get(key) ?? {
      assetId: input.id,
      assetVersion: input.assetVersion,
      inputs: [],
    };
    group.inputs.push(input);
    byIdentity.set(key, group);
    detachedByTarget.set(edge.target, byIdentity);
  }

  const remainingByTarget = new Map<string, Map<string, ConnectedPromptAsset[]>>();
  for (const edge of nextEdges) {
    if (!targetIds.has(edge.target) || edge.targetHandle === 'input:imageEdit') continue;
    const input = collectConnectedPromptAssets(edge.target, nodes, [edge], assets)[0];
    if (!input || input.versionUnavailable || input.assetVersion === undefined) continue;
    const key = identity({ assetId: input.id, assetVersion: input.assetVersion });
    const byIdentity = remainingByTarget.get(edge.target) ?? new Map();
    const inputs = byIdentity.get(key) ?? [];
    inputs.push(input);
    byIdentity.set(key, inputs);
    remainingByTarget.set(edge.target, byIdentity);
  }

  const nextNodes = nodes.map((node) => {
    if (!targetIds.has(node.id)) return node;
    const previousDocument = getEffectivePromptDocument(node.data);
    let resourceRefs = node.data.resourceRefs;
    const mentionKeysToClear = new Set<string>();

    for (const [key, group] of detachedByTarget.get(node.id) ?? []) {
      const remainingInputs = remainingByTarget.get(node.id)?.get(key) ?? [];
      const removedSourceIds = new Set(
        group.inputs.flatMap((input) => (input.sourceNodeId ? [input.sourceNodeId] : [])),
      );
      const remainingSourceIds = new Set(
        remainingInputs.flatMap((input) => (input.sourceNodeId ? [input.sourceNodeId] : [])),
      );
      const references = resourceRefs ?? [];
      const referenceId = (id: string) => id.replace(/^(?:ordered:)+/, '');
      const hasRemainingBoundReference = references.some((reference) =>
        [...remainingSourceIds].some(
          (sourceId) =>
            identity(reference) === key &&
            referenceId(reference.id) ===
              createConnectedResourceReferenceId(sourceId, group.assetId),
        ),
      );
      let rebound = false;
      const retainedRefs = references.flatMap((reference) => {
        if (identity(reference) === key) {
          const boundToRemovedSource = [...removedSourceIds].some(
            (sourceId) =>
              referenceId(reference.id) ===
              createConnectedResourceReferenceId(sourceId, group.assetId),
          );
          if (boundToRemovedSource) {
            const sameSourceRemains = [...remainingSourceIds].some(
              (sourceId) =>
                referenceId(reference.id) ===
                createConnectedResourceReferenceId(sourceId, group.assetId),
            );
            if (sameSourceRemains) return [reference];
            if (!remainingInputs.length || hasRemainingBoundReference) return [];
            if (!rebound) {
              const sourceId = remainingInputs.find((input) => input.sourceNodeId)?.sourceNodeId;
              if (sourceId) {
                rebound = true;
                const orderPrefix = reference.id.match(/^(?:ordered:)+/)?.[0] ?? '';
                return [
                  {
                    ...reference,
                    id: `${orderPrefix}${createConnectedResourceReferenceId(sourceId, group.assetId)}`,
                  },
                ];
              }
            }
            return [];
          }
          if (
            !remainingInputs.length &&
            (!reference.attached ||
              referenceId(reference.id) === `connected:${group.assetId}` ||
              referenceId(reference.id) === `connected:${group.assetId}:${group.assetVersion}`)
          )
            return [];
        }

        const isUnfrozenConnectedAlias =
          reference.assetId === group.assetId &&
          reference.assetVersion === undefined &&
          group.inputs.some(
            (input) => input.referenceNeedsSync && input.referenceName === reference.name,
          );
        if (!remainingInputs.length && isUnfrozenConnectedAlias) return [];
        return [reference];
      });
      if (
        retainedRefs.length !== references.length ||
        retainedRefs.some((ref, index) => ref !== references[index])
      ) {
        resourceRefs = retainedRefs;
      }

      if (!remainingInputs.length) {
        const hasPreservedReference = (resourceRefs ?? []).some(
          (reference) =>
            reference.assetId === group.assetId &&
            (reference.assetVersion === group.assetVersion || reference.assetVersion === undefined),
        );
        if (!hasPreservedReference) mentionKeysToClear.add(key);
      }
    }

    let promptDocument: PromptDocument | undefined;
    let prompt: string | undefined;
    if (mentionKeysToClear.size) {
      const blocks: PromptDocument['blocks'] = [];
      for (const block of previousDocument.blocks) {
        const key =
          block.type === 'mention' && block.assetVersion !== undefined
            ? identity({ assetId: block.assetId, assetVersion: block.assetVersion })
            : undefined;
        const next =
          block.type === 'mention' && key && mentionKeysToClear.has(key)
            ? { type: 'text' as const, text: block.inline ? '' : mentionDisplayName(block) }
            : block;
        const last = blocks.at(-1);
        if (next.type === 'text' && last?.type === 'text') {
          blocks[blocks.length - 1] = { type: 'text', text: last.text + next.text };
        } else blocks.push(next);
      }
      const nextDocument: PromptDocument = { ...previousDocument, blocks };
      const previousPrompt = renderPromptDocument(previousDocument);
      const nextPrompt = renderPromptDocument(nextDocument);
      if (nextPrompt !== previousPrompt) {
        throw new Error('提示词已变化，请重新断开连线；当前文字未修改');
      }
      promptDocument = nextDocument;
      prompt = nextPrompt;
    }

    const data = {
      ...node.data,
      ...(promptDocument ? { promptDocument, prompt } : {}),
      ...(node.data.resourceRefs ? { resourceRefs } : {}),
      stale: true,
    };
    nodeDataSchema.parse(data);
    return { ...node, data };
  });

  return {
    nodes: markDownstreamNodesStale(nextNodes, nextEdges, targetIds),
    edges: nextEdges,
    changed: true,
  };
}

/** 筛选出不再被其他入边引用的边专属元数据引用，保留正文提及和独立附加帧。 */
function dropExclusiveEdgeRefs(
  refs: readonly NodeResourceRef[],
  removedEdges: readonly FlowEdge[],
  remainingEdges: readonly FlowEdge[],
  targetId: string,
  nodes: readonly AssetFlowNode[],
  assets: readonly Asset[],
): NodeResourceRef[] {
  if (removedEdges.length === 0) return [...refs];
  const removedKeys = new Set<string>();
  const removedSourceIds = new Set<string>();
  for (const edge of removedEdges) {
    removedSourceIds.add(edge.source);
    const input = collectConnectedPromptAssets(targetId, nodes, [edge], assets)[0];
    if (input && !input.versionUnavailable && input.assetVersion !== undefined) {
      removedKeys.add(identity({ assetId: input.id, assetVersion: input.assetVersion }));
    }
  }
  const remainingKeys = new Set<string>();
  for (const edge of remainingEdges) {
    if (edge.target !== targetId || edge.targetHandle === 'input:imageEdit') continue;
    const input = collectConnectedPromptAssets(targetId, nodes, [edge], assets)[0];
    if (input && !input.versionUnavailable && input.assetVersion !== undefined) {
      remainingKeys.add(identity({ assetId: input.id, assetVersion: input.assetVersion }));
    }
  }
  const stripOrder = (id: string) => id.replace(/^(?:ordered:)+/, '');
  return refs.filter((ref) => {
    if (ref.attached) return true;
    const key = identity(ref);
    if (!removedKeys.has(key) || remainingKeys.has(key)) return true;
    const stripped = stripOrder(ref.id);
    return ![...removedSourceIds].some(
      (sourceId) => stripped === createConnectedResourceReferenceId(sourceId, ref.assetId),
    );
  });
}

/**
 * 为视频节点显式设置首帧或尾帧图片槽位，并同步替换该槽位原有的入边或独立引用。
 * 同一资产版本允许同时占据首帧与尾帧，不修改提示词正文或另一槽位。
 */
export function setNodeVideoFrameResource(
  nodes: readonly AssetFlowNode[],
  edges: readonly FlowEdge[],
  assets: readonly Asset[],
  targetId: string,
  frameRole: VideoFrameRole,
  asset: Asset,
): { nodes: AssetFlowNode[]; edges: FlowEdge[]; changed: boolean } {
  const target = nodes.find((node) => node.id === targetId);
  if (!target) throw new Error('节点已不存在，请重新打开编辑器');
  if (target.data.mediaType !== 'video') throw new Error('仅视频节点支持设置首帧或尾帧');
  if (asset.mediaType !== 'image') throw new Error('首帧和尾帧仅支持图片素材');
  const version = readAssetVersionForFrame(asset);
  const targetHandle = `input:${frameRole}`;
  const currentEdges = edges.filter(
    (edge) => edge.target === targetId && edge.targetHandle === targetHandle,
  );
  const currentRefs = target.data.resourceRefs ?? [];
  const existingFrameRef = currentRefs.find((ref) => ref.attached && ref.role === frameRole);
  const existingEdgeMatches =
    currentEdges.length === 1 &&
    (() => {
      const input = collectConnectedPromptAssets(targetId, nodes, currentEdges, assets)[0];
      return Boolean(input && input.id === asset.id && input.assetVersion === version);
    })();
  if (!existingFrameRef && existingEdgeMatches) {
    return { nodes: [...nodes], edges: [...edges], changed: false };
  }
  if (
    currentEdges.length === 0 &&
    existingFrameRef?.assetId === asset.id &&
    existingFrameRef.assetVersion === version
  ) {
    return { nodes: [...nodes], edges: [...edges], changed: false };
  }

  const isFrameMode =
    target.data.videoMode === 'first_frame' || target.data.videoMode === 'first_last_frame';
  const removedEdges = edges.filter((edge) => {
    if (edge.target !== targetId) return false;
    if (edge.targetHandle === targetHandle) return true;
    if (!isFrameMode || edge.targetHandle !== 'input:referenceImage') return false;
    const input = collectConnectedPromptAssets(targetId, nodes, [edge], assets)[0];
    return Boolean(input && input.id === asset.id && input.assetVersion === version);
  });
  const nextEdges = edges.filter((edge) => !removedEdges.includes(edge));
  const withoutReplacedRole = dropExclusiveEdgeRefs(
    currentRefs.filter(
      (ref) =>
        ref.role !== frameRole &&
        !(
          isFrameMode &&
          ref.attached &&
          !ref.role &&
          ref.assetId === asset.id &&
          ref.assetVersion === version
        ),
    ),
    removedEdges,
    nextEdges,
    targetId,
    nodes,
    assets,
  );
  const knownAssets = assets.some((entry) => entry.id === asset.id) ? assets : [...assets, asset];
  let matchedEdge: FlowEdge | undefined;
  for (const candidate of nodes) {
    if (
      candidate.id === targetId ||
      candidate.data.enabled === false ||
      candidate.data.mediaType !== 'image'
    ) {
      continue;
    }
    const currentCandidate = candidate.data.manualOutput
      ? { ...candidate, data: { ...candidate.data, resultAsset: undefined } }
      : candidate;
    const picked = createSelectedNodesPromptDocument([currentCandidate], knownAssets).blocks.find(
      (block): block is PromptMention => block.type === 'mention',
    );
    if (!picked || picked.assetId !== asset.id || picked.assetVersion !== version) continue;
    const validation = validateResolvedCanvasConnection(
      {
        source: candidate.id,
        target: targetId,
        sourceHandle: 'output:image',
        targetHandle,
      },
      [...nodes],
      nextEdges,
    );
    if (validation.ok) {
      matchedEdge = {
        ...validation.connection,
        id: `edge_reference_${crypto.randomUUID()}`,
        animated: true,
      };
      break;
    }
  }
  const finalEdges = matchedEdge ? [...nextEdges, matchedEdge] : nextEdges;
  const usedNames = new Set(withoutReplacedRole.map((ref) => ref.name));
  const resourceRefs = orderFrameResourceRefs(
    matchedEdge
      ? withoutReplacedRole
      : [
          ...withoutReplacedRole,
          {
            id: `reference:frame:${frameRole}:${encodeURIComponent(asset.id)}:${version}`,
            assetId: asset.id,
            assetVersion: version,
            mediaType: 'image',
            name: uniqueResourceDisplayName(asset.name, usedNames),
            attached: true,
            role: frameRole,
          },
        ],
  );
  const data: AssetFlowNode['data'] = {
    ...target.data,
    ...nodeDataSchema.parse({
      ...target.data,
      resourceRefs,
      stale: true,
    }),
  };
  const nextNodes = nodes.map((node) => (node.id === targetId ? { ...node, data } : node));
  return {
    nodes: markDownstreamNodesStale(nextNodes, finalEdges, [targetId]),
    edges: finalEdges,
    changed: true,
  };
}

/**
 * 清除视频节点指定帧槽位的入边与独立引用，不影响提示词正文和另一槽位。
 */
export function clearNodeVideoFrameResource(
  nodes: readonly AssetFlowNode[],
  edges: readonly FlowEdge[],
  assets: readonly Asset[],
  targetId: string,
  frameRole: VideoFrameRole,
): { nodes: AssetFlowNode[]; edges: FlowEdge[]; changed: boolean } {
  const target = nodes.find((node) => node.id === targetId);
  if (!target) throw new Error('节点已不存在，请重新打开编辑器');
  const targetHandle = `input:${frameRole}`;
  const removedEdges = edges.filter(
    (edge) => edge.target === targetId && edge.targetHandle === targetHandle,
  );
  const currentRefs = target.data.resourceRefs ?? [];
  const hasFrameRef = currentRefs.some((ref) => ref.role === frameRole);
  if (removedEdges.length === 0 && !hasFrameRef) {
    return { nodes: [...nodes], edges: [...edges], changed: false };
  }
  const nextEdges = edges.filter(
    (edge) => !(edge.target === targetId && edge.targetHandle === targetHandle),
  );
  const nextRefs = dropExclusiveEdgeRefs(
    currentRefs.filter((ref) => ref.role !== frameRole),
    removedEdges,
    nextEdges,
    targetId,
    nodes,
    assets,
  );
  const data: AssetFlowNode['data'] = {
    ...target.data,
    ...nodeDataSchema.parse({
      ...target.data,
      ...(target.data.resourceRefs ? { resourceRefs: nextRefs } : {}),
      stale: true,
    }),
  };
  const nextNodes = nodes.map((node) => (node.id === targetId ? { ...node, data } : node));
  return {
    nodes: markDownstreamNodesStale(nextNodes, nextEdges, [targetId]),
    edges: nextEdges,
    changed: true,
  };
}

/**
 * 原子互换视频节点的首帧与尾帧（同时兼容连线与独立上传引用，单槽有值时移动到另一槽位）。
 */
export function swapNodeVideoFrameResources(
  nodes: readonly AssetFlowNode[],
  edges: readonly FlowEdge[],
  _assets: readonly Asset[],
  targetId: string,
): { nodes: AssetFlowNode[]; edges: FlowEdge[]; changed: boolean } {
  const target = nodes.find((node) => node.id === targetId);
  if (!target) throw new Error('节点已不存在，请重新打开编辑器');
  const hasFrameEdge = edges.some(
    (edge) =>
      edge.target === targetId &&
      (edge.targetHandle === 'input:firstFrame' || edge.targetHandle === 'input:lastFrame'),
  );
  const currentRefs = target.data.resourceRefs ?? [];
  const hasFrameRef = currentRefs.some(
    (ref) => ref.role === 'firstFrame' || ref.role === 'lastFrame',
  );
  if (!hasFrameEdge && !hasFrameRef) {
    return { nodes: [...nodes], edges: [...edges], changed: false };
  }
  const nextEdges = edges.map((edge) => {
    if (edge.target !== targetId) return edge;
    if (edge.targetHandle === 'input:firstFrame') {
      return { ...edge, targetHandle: 'input:lastFrame' };
    }
    if (edge.targetHandle === 'input:lastFrame') {
      return { ...edge, targetHandle: 'input:firstFrame' };
    }
    return edge;
  });
  const swappedRefs = orderFrameResourceRefs(
    currentRefs.map((ref) => {
      if (ref.role === 'firstFrame') {
        return {
          ...ref,
          id: ref.id.startsWith('reference:frame:firstFrame:')
            ? ref.id.replace('reference:frame:firstFrame:', 'reference:frame:lastFrame:')
            : ref.id,
          role: 'lastFrame' as const,
        };
      }
      if (ref.role === 'lastFrame') {
        return {
          ...ref,
          id: ref.id.startsWith('reference:frame:lastFrame:')
            ? ref.id.replace('reference:frame:lastFrame:', 'reference:frame:firstFrame:')
            : ref.id,
          role: 'firstFrame' as const,
        };
      }
      return ref;
    }),
  );
  const data: AssetFlowNode['data'] = {
    ...target.data,
    ...nodeDataSchema.parse({
      ...target.data,
      ...(target.data.resourceRefs ? { resourceRefs: swappedRefs } : {}),
      stale: true,
    }),
  };
  const nextNodes = nodes.map((node) => (node.id === targetId ? { ...node, data } : node));
  return {
    nodes: markDownstreamNodesStale(nextNodes, nextEdges, [targetId]),
    edges: nextEdges,
    changed: true,
  };
}

/**
 * 提交新连线时，若写入视频节点的 `input:firstFrame` / `input:lastFrame` 槽位：
 * - 替换同槽位旧入边与旧独立附加帧；
 * - 清理同来源残留的 `input:referenceImage` 边及同资产无角色独立缩略图，避免槽外占位。
 */
export function applyVideoFrameConnectionChanges(
  nodes: readonly AssetFlowNode[],
  edges: readonly FlowEdge[],
  assets: readonly Asset[],
  additions: readonly FlowEdge[],
): { nodes: AssetFlowNode[]; edges: FlowEdge[]; nodesChanged: boolean } {
  const frameAdditions = additions.filter(
    (edge) => edge.targetHandle === 'input:firstFrame' || edge.targetHandle === 'input:lastFrame',
  );
  if (frameAdditions.length === 0) {
    return { nodes: [...nodes], edges: [...edges, ...additions], nodesChanged: false };
  }
  const latestBySlot = new Map<string, FlowEdge>();
  for (const edge of frameAdditions) {
    latestBySlot.set(`${edge.target}\0${edge.targetHandle}`, edge);
  }
  const keptAdditions = additions.filter(
    (edge) =>
      !(edge.targetHandle === 'input:firstFrame' || edge.targetHandle === 'input:lastFrame') ||
      latestBySlot.get(`${edge.target}\0${edge.targetHandle}`) === edge,
  );
  const slotRolesByTarget = new Map<string, Set<VideoFrameRole>>();
  const sourceIdsByTarget = new Map<string, Set<string>>();
  for (const edge of latestBySlot.values()) {
    const role: VideoFrameRole =
      edge.targetHandle === 'input:lastFrame' ? 'lastFrame' : 'firstFrame';
    let roles = slotRolesByTarget.get(edge.target);
    if (!roles) {
      roles = new Set();
      slotRolesByTarget.set(edge.target, roles);
    }
    roles.add(role);
    let sources = sourceIdsByTarget.get(edge.target);
    if (!sources) {
      sources = new Set();
      sourceIdsByTarget.set(edge.target, sources);
    }
    sources.add(edge.source);
  }
  const removedEdgesByTarget = new Map<string, FlowEdge[]>();
  const remainingExisting = edges.filter((edge) => {
    const target = nodes.find((node) => node.id === edge.target);
    if (!target || target.data.mediaType !== 'video') return true;
    const replacedRoles = slotRolesByTarget.get(edge.target);
    if (!replacedRoles) return true;
    const isReplacedSlot =
      (edge.targetHandle === 'input:firstFrame' && replacedRoles.has('firstFrame')) ||
      (edge.targetHandle === 'input:lastFrame' && replacedRoles.has('lastFrame'));
    const isFrameMode =
      target.data.videoMode === 'first_frame' || target.data.videoMode === 'first_last_frame';
    const isStrayRefEdge =
      isFrameMode &&
      edge.targetHandle === 'input:referenceImage' &&
      Boolean(sourceIdsByTarget.get(edge.target)?.has(edge.source));
    if (!isReplacedSlot && !isStrayRefEdge) return true;
    let list = removedEdgesByTarget.get(edge.target);
    if (!list) {
      list = [];
      removedEdgesByTarget.set(edge.target, list);
    }
    list.push(edge);
    return false;
  });
  const nextEdges = [...remainingExisting, ...keptAdditions];
  const affectedTargets: string[] = [];
  let nodesChanged = false;
  const nextNodes = nodes.map((node) => {
    const replacedRoles = slotRolesByTarget.get(node.id);
    if (!replacedRoles || node.data.mediaType !== 'video') return node;
    const currentRefs = node.data.resourceRefs;
    if (!currentRefs) return node;
    const frameMode =
      node.data.videoMode === 'first_frame' || node.data.videoMode === 'first_last_frame';
    const addedKeys = new Set<string>();
    if (frameMode) {
      for (const edge of latestBySlot.values()) {
        if (edge.target !== node.id) continue;
        const input = collectConnectedPromptAssets(node.id, nodes, [edge], assets)[0];
        if (input && !input.versionUnavailable && input.assetVersion !== undefined) {
          addedKeys.add(identity({ assetId: input.id, assetVersion: input.assetVersion }));
        }
      }
    }
    const filtered = currentRefs.filter(
      (ref) =>
        !(ref.role && replacedRoles.has(ref.role)) &&
        !(frameMode && ref.attached && !ref.role && addedKeys.has(identity(ref))),
    );
    const nextRefs = orderFrameResourceRefs(
      dropExclusiveEdgeRefs(
        filtered,
        removedEdgesByTarget.get(node.id) ?? [],
        nextEdges,
        node.id,
        nodes,
        assets,
      ),
    );
    const unchanged =
      nextRefs.length === currentRefs.length &&
      nextRefs.every((ref, index) => ref === currentRefs[index]);
    if (unchanged) return node;
    nodesChanged = true;
    affectedTargets.push(node.id);
    return {
      ...node,
      data: {
        ...node.data,
        ...nodeDataSchema.parse({
          ...node.data,
          resourceRefs: nextRefs,
          stale: true,
        }),
      },
    };
  });
  return {
    nodes:
      affectedTargets.length > 0
        ? markDownstreamNodesStale(nextNodes, nextEdges, affectedTargets)
        : nextNodes,
    edges: nextEdges,
    nodesChanged,
  };
}

/**
 * 切换到 `first_frame` 或 `first_last_frame` 时，将现有图片入边和无角色附加图片按次序移入首/尾帧槽位，
 * 移除多余图片占位，并原样保留所有非图片连线与引用（例如 `input:prompt` 文本）。
 */
export function promoteNodeVideoFrameResources(
  nodes: readonly AssetFlowNode[],
  edges: readonly FlowEdge[],
  assets: readonly Asset[],
  targetId: string,
  videoMode: 'first_frame' | 'first_last_frame',
): { nodes: AssetFlowNode[]; edges: FlowEdge[]; changed: boolean } {
  const target = nodes.find((node) => node.id === targetId);
  if (!target || target.data.mediaType !== 'video') {
    return { nodes: [...nodes], edges: [...edges], changed: false };
  }
  const slots: VideoFrameRole[] =
    videoMode === 'first_frame' ? ['firstFrame'] : ['firstFrame', 'lastFrame'];
  const nodeById = new Map(nodes.map((node) => [node.id, node]));
  const imageHandles = new Set([
    'input:firstFrame',
    'input:lastFrame',
    'input:referenceImage',
    'input:content',
    'input:character',
    'input:style',
  ]);
  const incomingImageEdges = edges.filter((edge) => {
    if (edge.target !== targetId || !edge.targetHandle || !imageHandles.has(edge.targetHandle)) {
      return false;
    }
    if (edge.targetHandle === 'input:firstFrame' || edge.targetHandle === 'input:lastFrame') {
      return true;
    }
    return nodeById.get(edge.source)?.data.mediaType === 'image';
  });
  const currentRefs = target.data.resourceRefs ?? [];
  const attachedImageRefs = currentRefs.filter((ref) => ref.attached && ref.mediaType === 'image');

  type Candidate =
    | { kind: 'edge'; edge: FlowEdge; key: string }
    | { kind: 'ref'; ref: NodeResourceRef; key: string };

  const edgeKey = (edge: FlowEdge): string => {
    const input = collectConnectedPromptAssets(targetId, nodes, [edge], assets)[0];
    if (input && !input.versionUnavailable && input.assetVersion !== undefined) {
      return identity({ assetId: input.id, assetVersion: input.assetVersion });
    }
    return `source:${edge.source}`;
  };

  const candidates: Candidate[] = [];
  const seenKeys = new Set<string>();
  const pushCandidate = (candidate: Candidate) => {
    if (seenKeys.has(candidate.key)) return;
    seenKeys.add(candidate.key);
    candidates.push(candidate);
  };

  const firstEdge = incomingImageEdges.find((edge) => edge.targetHandle === 'input:firstFrame');
  const firstRef = attachedImageRefs.find((ref) => ref.role === 'firstFrame');
  if (firstEdge) pushCandidate({ kind: 'edge', edge: firstEdge, key: edgeKey(firstEdge) });
  else if (firstRef) pushCandidate({ kind: 'ref', ref: firstRef, key: identity(firstRef) });

  if (videoMode === 'first_last_frame') {
    const lastEdge = incomingImageEdges.find((edge) => edge.targetHandle === 'input:lastFrame');
    const lastRef = attachedImageRefs.find((ref) => ref.role === 'lastFrame');
    if (lastEdge) {
      candidates.push({ kind: 'edge', edge: lastEdge, key: edgeKey(lastEdge) });
      seenKeys.add(edgeKey(lastEdge));
    } else if (lastRef) {
      candidates.push({ kind: 'ref', ref: lastRef, key: identity(lastRef) });
      seenKeys.add(identity(lastRef));
    }
  }

  for (const edge of incomingImageEdges) {
    if (edge.targetHandle === 'input:firstFrame' || edge.targetHandle === 'input:lastFrame') {
      continue;
    }
    pushCandidate({ kind: 'edge', edge, key: edgeKey(edge) });
  }
  for (const ref of attachedImageRefs) {
    if (ref.role === 'firstFrame' || ref.role === 'lastFrame') continue;
    pushCandidate({ kind: 'ref', ref, key: identity(ref) });
  }

  const assignedEdgeRoles = new Map<string, VideoFrameRole>();
  const assignedRefRoles = new Map<NodeResourceRef, VideoFrameRole>();
  slots.forEach((slotRole, index) => {
    const candidate = candidates[index];
    if (!candidate) return;
    if (candidate.kind === 'edge') assignedEdgeRoles.set(candidate.edge.id, slotRole);
    else assignedRefRoles.set(candidate.ref, slotRole);
  });

  const removedEdges: FlowEdge[] = [];
  let edgesChanged = false;
  const nextEdges: FlowEdge[] = [];
  const incomingImageEdgeIds = new Set(incomingImageEdges.map((edge) => edge.id));
  for (const edge of edges) {
    if (!incomingImageEdgeIds.has(edge.id)) {
      nextEdges.push(edge);
      continue;
    }
    const assignedRole = assignedEdgeRoles.get(edge.id);
    if (!assignedRole) {
      removedEdges.push(edge);
      edgesChanged = true;
      continue;
    }
    const nextHandle = `input:${assignedRole}`;
    if (edge.targetHandle !== nextHandle) {
      edgesChanged = true;
      nextEdges.push({ ...edge, targetHandle: nextHandle });
    } else {
      nextEdges.push(edge);
    }
  }

  const promotedRefs: NodeResourceRef[] = [];
  let refsChanged = false;
  for (const ref of currentRefs) {
    if (ref.attached && ref.mediaType === 'image') {
      const assignedRole = assignedRefRoles.get(ref);
      if (!assignedRole) {
        refsChanged = true;
        continue;
      }
      const nextId = `reference:frame:${assignedRole}:${encodeURIComponent(ref.assetId)}:${ref.assetVersion ?? 1}`;
      if (ref.role !== assignedRole || ref.id !== nextId) {
        refsChanged = true;
        promotedRefs.push({ ...ref, id: nextId, role: assignedRole });
      } else {
        promotedRefs.push(ref);
      }
    } else {
      promotedRefs.push(ref);
    }
  }
  const nextRefs = orderFrameResourceRefs(
    dropExclusiveEdgeRefs(promotedRefs, removedEdges, nextEdges, targetId, nodes, assets),
  );
  if (
    nextRefs.length !== currentRefs.length ||
    nextRefs.some((ref, index) => ref !== currentRefs[index])
  ) {
    refsChanged = true;
  }

  if (!edgesChanged && !refsChanged) {
    return { nodes: [...nodes], edges: [...edges], changed: false };
  }
  const nextTarget: AssetFlowNode = {
    ...target,
    data: {
      ...target.data,
      ...nodeDataSchema.parse({
        ...target.data,
        ...(target.data.resourceRefs || nextRefs.length ? { resourceRefs: nextRefs } : {}),
        stale: true,
      }),
    },
  };
  const nextNodes = nodes.map((node) => (node.id === targetId ? nextTarget : node));
  return {
    nodes: markDownstreamNodesStale(nextNodes, nextEdges, [targetId]),
    edges: nextEdges,
    changed: true,
  };
}
