/**
 * 收集提示词资源条可用的连线输入，并补齐生成结果的预览地址。
 */
import {
  defaultResourceDisplayName,
  portRoleSchema,
  promptDocumentSchema,
  type Asset,
  type PromptDocument,
  type PortRole,
} from '@multimodal-canvas/domain';

import type { AssetFlowNode, FlowEdge } from '../canvas-utils';
import { nodeEchoAssetVersion, resultAssetContentUrl } from './node-echo-text';
import { createPromptMentionId } from '../resource-mention-sync';

/** 提示词资源条使用的连线资源，至少要能预览。 */
export type ConnectedPromptAsset = Pick<Asset, 'id' | 'name' | 'mediaType'> &
  Partial<Pick<Asset, 'contentUrl' | 'mimeType' | 'status' | 'sizeBytes' | 'tags'>> & {
    /** 提供此连线资源的节点；写入引用时用于绑定来源，不作为资产版本。 */
    sourceNodeId?: string;
    /** 当前目标节点保存的引用别名，不修改资源库文件名。 */
    referenceName?: string;
    /** 无独立别名时视频引用条继承的节点标题；不用于持久化或执行。 */
    sourceDisplayName?: string;
    /** 目标引用或来源回显已确定的版本；不因资源目录更新而替换。 */
    assetVersion?: number;
    /** 尚未冻结的旧别名，仅用于只读恢复投影。 */
    referenceNeedsSync?: boolean;
    /** 来源版本未知或历史绑定存在歧义，不能借资源目录最新版建立引用。 */
    versionUnavailable?: boolean;
    /** 视频编号保留每条实际连线的角色与保存顺序，不受资源条去重影响。 */
    videoInputBindings?: readonly { nodeId: string; role: PortRole; sortOrder: number }[];
  };

/** 视频超分可使用独立附加、内联引用或连线中的现有视频。 */
export function hasVideoUpscaleInput(
  data: Pick<AssetFlowNode['data'], 'resourceRefs' | 'promptDocument'>,
  connectedAssets: readonly ConnectedPromptAsset[],
): boolean {
  return (
    connectedAssets.some(
      (asset) =>
        asset.mediaType === 'video' && !asset.versionUnavailable && asset.status !== 'archived',
    ) ||
    (data.resourceRefs?.some((ref) => ref.attached && ref.mediaType === 'video') ?? false) ||
    (data.promptDocument?.blocks.some(
      (block) =>
        block.type === 'mention' &&
        block.mediaType === 'video' &&
        !block.placeholder &&
        !block.placeholderReason,
    ) ??
      false)
  );
}

/** 对已合并的引用行名称应用来源标题，仅替换默认名，不覆盖独立别名。 */
export function promptResourceRowName(name: string, connected?: ConnectedPromptAsset): string {
  return connected?.sourceDisplayName &&
    name === (connected.referenceName ?? defaultResourceDisplayName(connected.name))
    ? connected.sourceDisplayName
    : name;
}

/** 来源绑定 ID 的保留前缀；旧 connected 别名不含此段。 */
const SOURCE_REFERENCE_PREFIX = 'connected:source:';

/**
 * 生成稳定的来源绑定 ID；排序仅在外层加 ordered:，版本仍只保存在 assetVersion。
 * @param sourceNodeId 提供资源的画布节点 ID，不使用节点名称。
 * @param assetId 真实资产 ID；同来源更换资产时属于另一条绑定。
 * @returns 未带排序标记的 ID；保存端仍须校验引用 ID 的长度上限。
 */
export function createConnectedResourceReferenceId(sourceNodeId: string, assetId: string): string {
  return `${SOURCE_REFERENCE_PREFIX}${encodeURIComponent(sourceNodeId)}:${encodeURIComponent(assetId)}`;
}

/** 只剥离排序标记，不改变别名 ID、来源或资产编码；兼容重复包装的旧值。 */
function referenceIdentity(id: string): string {
  return id.replace(/^(?:ordered:)+/, '');
}

/**
 * 收集可出现在提示词「引用资源」条里的上游资源。
 * 图生图原图已经在来源图预览里，不重复放进资源条。
 * @param nodeId 当前编辑的节点。
 * @param nodes 画布节点。
 * @param edges 画布边。
 * @param assets 项目资源目录。
 * @returns 去重后的连线资源；无法唯一恢复版本时标记 versionUnavailable，不回填最新版。
 */
export function collectConnectedPromptAssets(
  nodeId: string,
  nodes: readonly AssetFlowNode[],
  edges: readonly FlowEdge[],
  assets: readonly Asset[] = [],
): ConnectedPromptAsset[] {
  const items: ConnectedPromptAsset[] = [];
  const seen = new Set<string>();
  const target = nodes.find((node) => node.id === nodeId);
  const references = target?.data.resourceRefs ?? [];
  const roleOrders = new Map<string, number>();
  for (const edge of edges) {
    if (edge.target !== nodeId) continue;
    const handle = edge.targetHandle ?? 'input:content';
    // 顺序按目标节点全局计数（跨输入口）：与持久化 edge.order、执行层 sortOrder 同一口径，
    // 否则不同输入口各自从 0 开始，会把占位图/场景排到角色前面，编号与【固定资产】行序错位。
    const sortOrder = roleOrders.get(nodeId) ?? 0;
    roleOrders.set(nodeId, sortOrder + 1);
    if (edge.targetHandle === 'input:imageEdit') continue;
    const source = nodes.find((node) => node.id === edge.source);
    if (!source || source.data.enabled === false) continue;
    const parsedRole = portRoleSchema.safeParse(handle.slice('input:'.length));
    const videoInputBindings =
      target?.data.mediaType === 'video'
        ? parsedRole.success
          ? [{ nodeId: source.id, role: parsedRole.data, sortOrder }]
          : []
        : undefined;
    const result = source.data.manualOutput ? undefined : source.data.resultAsset;
    const isManualUpload = source.data.mode === 'source' || Boolean(source.data.manualOutput);
    const assetId = result?.assetId ?? source.data.assetId;
    if (!assetId) continue;
    const catalog = assets.find((asset) => asset.id === assetId);
    const sourceVersion =
      nodeEchoAssetVersion(source) ??
      (isManualUpload && !result ? catalog?.latestVersion : undefined);
    const matchingReferences = references.filter((reference) => reference.assetId === assetId);
    const sourceReferenceId = createConnectedResourceReferenceId(source.id, assetId);
    const boundReferences = matchingReferences.filter(
      (item) => referenceIdentity(item.id) === sourceReferenceId,
    );
    const legacyReferences = matchingReferences.filter(
      (item) => !referenceIdentity(item.id).startsWith(SOURCE_REFERENCE_PREFIX),
    );
    const exactReferences = legacyReferences.filter(
      (item) => sourceVersion !== undefined && item.assetVersion === sourceVersion,
    );
    const connectedReferences = legacyReferences.filter(
      (item) => referenceIdentity(item.id) === `connected:${assetId}`,
    );
    // 保留来源精确匹配；没有匹配时，明确旧连线身份优先于同资产的导入别名。
    const candidates = boundReferences.length
      ? boundReferences
      : exactReferences.length
        ? exactReferences
        : connectedReferences.length
          ? connectedReferences
          : legacyReferences;
    // 同一优先级内仍须唯一确定冻结身份，不能借来源最新版覆盖历史版本。
    const bindingUnavailable =
      new Set(candidates.map((item) => item.assetVersion)).size > 1 ||
      (boundReferences.length > 0 && boundReferences[0].assetVersion === undefined);
    const reference = bindingUnavailable
      ? undefined
      : (candidates.find((item) => referenceIdentity(item.id) === `connected:${assetId}`) ??
        candidates[0]);
    // 旧手动边会在编辑正文或排序时顺带保存文件名。只识别已冻结、未独立添加的
    // 连线引用中可识别的默认文件名；旧的未冻结别名仍由原投影逻辑处理。
    const savedId = reference && referenceIdentity(reference.id);
    const hasFileNameSnapshot =
      reference?.assetVersion !== undefined &&
      !reference.attached &&
      catalog &&
      (savedId === sourceReferenceId ||
        savedId === `connected:${assetId}` ||
        savedId === `connected:${assetId}:${reference.assetVersion}`) &&
      (reference.name === catalog.name.slice(0, 160) ||
        reference.name === defaultResourceDisplayName(catalog.name));
    const sourceDisplayName =
      target?.data.mediaType === 'video' &&
      !bindingUnavailable &&
      (!reference || hasFileNameSnapshot)
        ? source.data.label.trim()
        : undefined;
    const assetVersion = bindingUnavailable
      ? undefined
      : (reference?.assetVersion ?? sourceVersion);
    const versionUnavailable =
      bindingUnavailable || (assetVersion === undefined && !isManualUpload);
    // 未知版本不能仅凭素材 ID 合并来源，否则会隐藏仍需确认的输入。
    const identity = JSON.stringify([assetId, assetVersion ?? source.id]);
    if (seen.has(identity)) {
      const previous = items.find(
        (item) => JSON.stringify([item.id, item.assetVersion ?? item.sourceNodeId]) === identity,
      );
      if (previous && videoInputBindings) {
        previous.videoInputBindings = [
          ...(previous.videoInputBindings ?? []),
          ...videoInputBindings,
        ];
      }
      continue;
    }
    seen.add(identity);
    const contentUrl =
      assetVersion !== undefined
        ? resultAssetContentUrl(assetId, assetVersion)
        : versionUnavailable
          ? undefined
          : (catalog?.contentUrl ??
            result?.contentUrl ??
            source.data.contentUrl ??
            resultAssetContentUrl(assetId));
    items.push({
      id: assetId,
      sourceNodeId: source.id,
      name: catalog?.name ?? source.data.label,
      ...(reference?.name ? { referenceName: reference.name } : {}),
      ...(sourceDisplayName ? { sourceDisplayName } : {}),
      ...(reference && reference.assetVersion === undefined ? { referenceNeedsSync: true } : {}),
      ...(assetVersion !== undefined ? { assetVersion } : {}),
      ...(versionUnavailable ? { versionUnavailable: true } : {}),
      ...(videoInputBindings ? { videoInputBindings } : {}),
      mediaType: source.data.mediaType,
      contentUrl,
      mimeType: catalog?.mimeType ?? result?.mimeType ?? source.data.mimeType ?? '',
      status: catalog?.status ?? 'ready',
      sizeBytes: catalog?.sizeBytes ?? result?.sizeBytes ?? 0,
      tags: catalog?.tags ?? [],
    });
  }
  return items;
}

/**
 * 收集画布上其他可用节点的资源，用于 `@` 搜索框在节点资源之后优先展示。
 * 生成节点缺少冻结版本时不借用目录最新版，避免误引用未确认版本。
 * @param excludeNodeId 当前正在编辑的目标节点 ID。
 * @param nodes 当前画布节点。
 * @param assets 当前已加载项目资源目录。
 * @returns 按画布节点顺序、以资产 ID + 冻结版本去重后的可用节点资源。
 */
export function collectCanvasPromptAssets(
  excludeNodeId: string,
  nodes: readonly AssetFlowNode[],
  assets: readonly Asset[] = [],
): ConnectedPromptAsset[] {
  const items: ConnectedPromptAsset[] = [];
  const seen = new Set<string>();
  for (const node of nodes) {
    if (node.id === excludeNodeId || node.data.enabled === false) continue;
    const result = node.data.manualOutput ? undefined : node.data.resultAsset;
    const assetId = result?.assetId ?? node.data.assetId;
    if (!assetId) continue;
    const catalog = assets.find((asset) => asset.id === assetId);
    if (catalog?.status === 'archived' || catalog?.archivedAt) continue;
    const isManualUpload = node.data.mode === 'source' || Boolean(node.data.manualOutput);
    const assetVersion =
      nodeEchoAssetVersion(node) ??
      (isManualUpload && !result ? catalog?.latestVersion : undefined);
    if (assetVersion === undefined && !isManualUpload) continue;
    const identity = JSON.stringify([assetId, assetVersion]);
    if (seen.has(identity)) continue;
    seen.add(identity);
    const label = node.data.label.trim();
    const contentUrl =
      assetVersion !== undefined
        ? resultAssetContentUrl(assetId, assetVersion)
        : (catalog?.contentUrl ??
          result?.contentUrl ??
          node.data.contentUrl ??
          resultAssetContentUrl(assetId));
    items.push({
      id: assetId,
      sourceNodeId: node.id,
      name: catalog?.name ?? node.data.label,
      ...(label ? { referenceName: label } : {}),
      ...(assetVersion !== undefined ? { assetVersion } : {}),
      mediaType: node.data.mediaType,
      contentUrl,
      mimeType: catalog?.mimeType ?? result?.mimeType ?? node.data.mimeType ?? '',
      status: catalog?.status ?? 'ready',
      ...(catalog?.sizeBytes !== undefined
        ? { sizeBytes: catalog.sizeBytes }
        : result?.sizeBytes !== undefined
          ? { sizeBytes: result.sizeBytes }
          : {}),
      tags: catalog?.tags ?? [],
    });
  }
  return items;
}

/**
 * 将可见选区转换为已有资源提及，不复制提示词、读取正文或创建素材。
 * @param sources 调用方按当前批次投影筛选出的选中节点，顺序沿用画布。
 * @param assets 当前已加载资源目录；只为上传来源补齐已知版本。
 * @returns 同资产同版本去重后的提示词文档，不同版本各保留一次。
 * @throws 选区为空、任一节点没有真实资产/明确版本、资源不可用或协议校验失败。
 */
export function createSelectedNodesPromptDocument(
  sources: readonly AssetFlowNode[],
  assets: readonly Asset[],
): PromptDocument {
  if (sources.length === 0) throw new Error('请先选择可见的资源节点');
  const blocks: PromptDocument['blocks'] = [];
  const seen = new Set<string>();
  const mentionIds = new Set<string>();
  for (const source of sources) {
    const result = source.data.manualOutput ? undefined : source.data.resultAsset;
    const assetId = result?.assetId ?? source.data.assetId;
    if (!assetId) throw new Error('「' + source.data.label + '」尚无资源，请先上传或保存内容');
    const asset = assets.find((item) => item.id === assetId);
    if (
      asset &&
      (asset.status !== 'ready' || asset.archivedAt || asset.mediaType !== source.data.mediaType)
    )
      throw new Error('「' + source.data.label + '」的资源不可用，请检查资源状态');
    const isManualUpload = source.data.mode === 'source' || Boolean(source.data.manualOutput);
    const assetVersion =
      nodeEchoAssetVersion(source) ??
      (isManualUpload && !result ? asset?.latestVersion : undefined);
    if (assetVersion === undefined)
      throw new Error('「' + source.data.label + '」的资源版本未知，请先确认当前素材');
    const identity = JSON.stringify([assetId, assetVersion]);
    if (seen.has(identity)) continue;
    seen.add(identity);
    const mentionId = createPromptMentionId(mentionIds);
    mentionIds.add(mentionId);
    if (blocks.length > 0) blocks.push({ type: 'text', text: ' ' });
    blocks.push({
      type: 'mention',
      mentionId,
      assetId,
      assetVersion,
      mediaType: source.data.mediaType,
      label: source.data.label,
    });
  }
  return promptDocumentSchema.parse({ version: 1, blocks });
}

/** 引用来源前仍需向服务端补齐最新版本的素材，按资产去重。 */
export type ReferenceAssetVersionTarget = {
  sourceNodeId: string;
  assetId: string;
  label: string;
};

/**
 * 找出引用时仍无法确定版本、但可由资源目录最新版补齐的来源。
 * 只覆盖画布上传来源（mode=source）且没有冻结结果版本的情况；
 * 生成结果或历史绑定歧义不能借最新版覆盖，因此不返回。
 * @param sources 要加入引用的来源节点。
 * @param assets 当前已加载资源目录。
 * @returns 需要补齐 latestVersion 的来源；已能确定版本时为空。
 */
export function missingReferenceAssetVersions(
  sources: readonly AssetFlowNode[],
  assets: readonly Asset[],
): ReferenceAssetVersionTarget[] {
  const missing = new Map<string, ReferenceAssetVersionTarget>();
  for (const source of sources) {
    const result = source.data.manualOutput ? undefined : source.data.resultAsset;
    const assetId = result?.assetId ?? source.data.assetId;
    if (!assetId) continue;
    if (nodeEchoAssetVersion(source) !== undefined) continue;
    // 生成结果的版本必须来自冻结回显，不能用资源目录最新版替代。
    const isManualUpload = source.data.mode === 'source' || Boolean(source.data.manualOutput);
    if (!isManualUpload || result) continue;
    missing.set(assetId, { sourceNodeId: source.id, assetId, label: source.data.label });
  }

  if (missing.size <= 1) {
    const target = missing.values().next().value;
    if (!target || assets.find((asset) => asset.id === target.assetId)?.latestVersion !== undefined)
      return [];
    return [target];
  }

  // 每个目标仅检查目录里首次出现的条目，目录之外的目标继续保留。
  const unchecked = new Set(missing.keys());
  for (const asset of assets) {
    const { id } = asset;
    if (!unchecked.delete(id)) continue;
    if (asset.latestVersion !== undefined) missing.delete(id);
    if (unchecked.size === 0) break;
  }
  return [...missing.values()];
}
