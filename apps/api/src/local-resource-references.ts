import {
  imageEditReferencesRequirePublicUrl,
  isVideoUpscaleModel,
  VIDEO_FILE_MAX_BYTES,
  type MediaType,
} from '@multimodal-canvas/domain';
import type { ProviderAssetUrlSigner } from '@multimodal-canvas/credential-crypto';
import type { ResolvedMention } from '@multimodal-canvas/providers';

import type { AssetScope, AssetStore } from './assets';
import type { ProjectStore } from './projects';
import type { RunExecutor, RunExecutorRequest } from './runs';

/** 本地图片编辑可读取的输入角色，与图片 Provider 映射保持一致。 */
const imageSourceRoles = new Set(['imageEdit', 'content', 'referenceImage']);

/** 视频使用共享上限，其他媒体沿用原配置范围和默认值。 */
export function resourceReferenceByteLimit(
  mediaType: MediaType,
  configuredMaxBytes?: number,
): number {
  const video = mediaType === 'video';
  const maxConfiguredBytes = video ? VIDEO_FILE_MAX_BYTES : 100 * 1024 * 1024;
  if (
    configuredMaxBytes !== undefined &&
    Number.isSafeInteger(configuredMaxBytes) &&
    configuredMaxBytes > 0 &&
    configuredMaxBytes <= maxConfiguredBytes
  ) {
    return configuredMaxBytes;
  }
  return video ? VIDEO_FILE_MAX_BYTES : 50 * 1024 * 1024;
}

/**
 * 为 API 内存运行读取文字、聊天多模态、图片编辑及已确认视频合同的冻结参考。
 * @param executor 已配置的真实 Provider 执行器，不在此重试或下载外部 URL。
 * @param assetStore 已套用项目归属策略的资产存储。
 * @param projectStore 项目存储，执行前重新确认项目未归档且用户仍有访问权。
 * @param configuredMaxBytes API 资源提及配置，缺省按媒体类型确定读取限制。
 * @param providerAssetUrlSigner 为已授权冻结版本签发本站公网 HTTPS 地址；Yuan 媒体必需。
 * @returns 将临时素材地址、已解析提及和超分文件交给 Provider 的执行器，不改写持久快照。
 * @throws 项目/资产不可访问、归档、版本不可用、格式或大小非法、运行已取消时停止请求。
 */
export function withLocalResourceReferences(
  executor: RunExecutor,
  assetStore: AssetStore,
  projectStore: ProjectStore,
  configuredMaxBytes?: number,
  providerAssetUrlSigner?: ProviderAssetUrlSigner,
): RunExecutor {
  return async (request: RunExecutorRequest) => {
    const target = request.snapshot.nodes.find((node) => node.id === request.snapshot.targetNodeId);
    if (!target || target.data.mode !== 'generate') {
      return typeof executor === 'function' ? executor(request) : executor.execute(request);
    }
    const videoTarget = target.data.mediaType === 'video';
    const videoUpscale = videoTarget && isVideoUpscaleModel(request.snapshot.modelAlias);
    // 视频超分需要固定版本字节。图片目标仅在目录要求公网参考图时签发地址。
    const publicUrlTarget = videoTarget
      ? !videoUpscale
      : target.data.mediaType === 'image' &&
        imageEditReferencesRequirePublicUrl(request.snapshot, target.id);
    // 已有公共任务只查询结果，不能因原图后来失效阻断恢复。
    if (videoTarget && request.providerJob?.platformJobId) {
      return typeof executor === 'function' ? executor(request) : executor.execute(request);
    }
    const resourceInputs = request.snapshot.inputs.filter((input) => {
      const mediaType = input.snapshot.data.mediaType;
      if (videoUpscale && mediaType === 'video') return true;
      if (mediaType === 'text') {
        return ['prompt', 'content', 'transcript', 'negativePrompt'].includes(input.role);
      }
      // 文字目标通过 content 端口消费非文本素材（图片/视频/音频），与
      // domain 中 targetRoleMediaTypes.content 的能力声明保持一致。
      if (target.data.mediaType === 'text') return input.role === 'content';
      if (videoTarget) {
        return [
          'firstFrame',
          'lastFrame',
          'referenceImage',
          'character',
          'style',
          'content',
          'audioTrack',
        ].includes(input.role);
      }
      return (
        target.data.mediaType === 'image' &&
        mediaType === 'image' &&
        imageSourceRoles.has(input.role)
      );
    });
    const frozenMentions = (request.snapshot.promptMentions ?? []).filter(
      (mention) =>
        (mention.nodeId ?? request.snapshot.targetNodeId) === target.id &&
        (target.data.mediaType === 'text' ||
          videoTarget ||
          (target.data.mediaType === 'image' && mention.mediaType === 'image')),
    );
    if (!videoUpscale && resourceInputs.length === 0 && frozenMentions.length === 0) {
      return typeof executor === 'function' ? executor(request) : executor.execute(request);
    }

    /** 水合前后与发送前检查取消，避免读取期间取消后仍发送外部请求。 */
    const assertActive = () => {
      if (request.isCancelled?.()) throw new Error('资源运行已取消，未发送 Provider 请求');
    };
    assertActive();
    /** 读取前后重新核验项目，防止排队或读取期间撤销归属后继续发送。 */
    const assertProjectAccessible = async () => {
      const project = await projectStore.get(
        request.snapshot.projectId,
        request.userId ? { ownerId: request.userId } : undefined,
      );
      if (!project || project.archivedAt) throw new Error('资源运行的项目已不可访问或已归档');
    };
    await assertProjectAccessible();

    const readAssets: Array<{ assetId: string; scope: AssetScope; mediaType: MediaType }> = [];
    const providerUrls = new Map<string, string>();
    const upscaleFiles = videoUpscale ? new Map<string, Blob>() : undefined;
    // 视频只读取已冻结的对象，避免在大小检查和复查归属时下载当前版本。
    const readAsset = (assetId: string, scope: AssetScope, mediaType: MediaType) =>
      mediaType === 'video' && assetStore.getMetadata
        ? assetStore.getMetadata(assetId, scope)
        : assetStore.get(assetId, scope);
    /** 后续资源读取或请求说明落库期间，先前已读资源也可能被撤销。只复查元数据。 */
    const assertReadAssetsAccessible = async () => {
      for (const { assetId, scope, mediaType } of readAssets) {
        const asset = await readAsset(assetId, scope, mediaType);
        if (!asset || asset.status === 'archived') {
          throw new Error(`资源 ${assetId} 已不可访问或已归档`);
        }
      }
    };

    /** 按冻结版本读取资源；媒体、MIME、权限与实际字节必须与该输入一致。 */
    const loadResource = async (
      assetId: string,
      version: number,
      mediaType: MediaType,
      declaredMimeType?: string,
    ): Promise<ResolvedMention['source']> => {
      const projectScope: AssetScope = {
        projectId: request.snapshot.projectId,
        ...(request.userId ? { ownerId: request.userId } : {}),
      };
      const globalScope: AssetScope = {
        projectId: null,
        ...(request.userId ? { ownerId: request.userId } : {}),
      };
      const projectAsset = await readAsset(assetId, projectScope, mediaType);
      const scope = projectAsset ? projectScope : globalScope;
      const asset = projectAsset ?? (await readAsset(assetId, globalScope, mediaType));
      if (!asset || asset.status === 'archived')
        throw new Error(`资源 ${assetId} 已不可访问或已归档`);
      const mimeType = resourceMimeType(asset.mimeType, mediaType, assetId);
      if (
        asset.mediaType !== mediaType ||
        (declaredMimeType && resourceMimeType(declaredMimeType, mediaType, assetId) !== mimeType)
      ) {
        throw new Error(`资源 ${assetId} 的媒体类型或格式与冻结输入不一致`);
      }
      if (
        target.data.mediaType === 'image' &&
        mediaType === 'image' &&
        !/^image\/(?:png|jpeg|webp)$/.test(mimeType)
      ) {
        throw new Error(`图片资产 ${assetId} 的格式不支持编辑`);
      }
      const selected = (await assetStore.listVersions(assetId, scope)).find(
        (candidate) => candidate.version === version,
      );
      if (!selected) throw new Error(`资源 ${assetId} 的冻结版本 ${version} 已不可用`);
      const readLimitBytes = resourceReferenceByteLimit(mediaType, configuredMaxBytes);
      if (selected.sizeBytes <= 0 || selected.sizeBytes > readLimitBytes)
        throw new Error(`资源 ${assetId} 的冻结版本超出大小限制`);
      const upscalePath =
        upscaleFiles && mediaType === 'video'
          ? `/v1/assets/${encodeURIComponent(assetId)}/versions/${version}/content`
          : undefined;
      const alreadyRead = upscalePath ? upscaleFiles?.get(upscalePath) : undefined;
      if (upscalePath && alreadyRead) {
        if (alreadyRead.size !== selected.sizeBytes || alreadyRead.type !== mimeType) {
          throw new Error(`资源 ${assetId} 的冻结视频与重复引用的元数据不一致`);
        }
        readAssets.push({ assetId, scope, mediaType });
        assertActive();
        return { kind: 'upscale-file', mimeType, path: upscalePath };
      }
      const content = await assetStore.getVersionContent(assetId, version, scope);
      if (!content) throw new Error(`资源 ${assetId} 的冻结版本 ${version} 内容不可用`);
      if (
        content.byteLength === 0 ||
        content.byteLength > readLimitBytes ||
        content.byteLength !== selected.sizeBytes
      ) {
        throw new Error(`资源 ${assetId} 的冻结版本内容大小不符合记录`);
      }
      if (mediaType === 'text') {
        try {
          new TextDecoder('utf-8', { fatal: true }).decode(content);
        } catch {
          throw new Error(`资源 ${assetId} 的内容不是有效 UTF-8 文本`);
        }
      }
      const current = await readAsset(assetId, scope, mediaType);
      if (!current || current.status === 'archived')
        throw new Error(`资源 ${assetId} 已不可访问或已归档`);
      readAssets.push({ assetId, scope, mediaType });
      assertActive();
      if (upscalePath && upscaleFiles) {
        const bytes =
          content.buffer instanceof ArrayBuffer
            ? new Uint8Array(content.buffer, content.byteOffset, content.length)
            : new Uint8Array(content);
        upscaleFiles.set(upscalePath, new Blob([bytes], { type: mimeType }));
        return { kind: 'upscale-file', mimeType, path: upscalePath };
      }
      if (publicUrlTarget && mediaType !== 'text') {
        if (!providerAssetUrlSigner) {
          throw new Error(
            '参考素材需要公网 HTTPS 访问：部署后会自动使用网站域名；当前网站地址或签名密钥不可用。本机 localhost 无法被远端模型读取。',
          );
        }
        const ownerId = request.userId;
        if (!ownerId) throw new Error('生成素材访问链接需要已确认的运行账号');
        const ownership = await assetStore.getOwnership?.(assetId);
        if (
          !ownership ||
          ownership.projectId !== scope.projectId ||
          (ownership.ownerId !== null && ownership.ownerId !== ownerId)
        ) {
          throw new Error(`资源 ${assetId} 的归属与运行账号不一致，不能签发访问链接`);
        }
        const key = `${assetId}:${version}`;
        let url = providerUrls.get(key);
        if (!url) {
          url = providerAssetUrlSigner({
            assetId,
            version,
            projectId: ownership.projectId,
            ownerId,
          });
          providerUrls.set(key, url);
        }
        return { kind: 'remote-url', mimeType, url };
      }
      return {
        kind: 'data-url',
        mimeType,
        dataUrl: `data:${mediaType === 'text' ? 'text/plain' : mimeType};base64,${content.toString('base64')}`,
      };
    };

    const hydratedNodes = new Map<string, RunExecutorRequest['snapshot']['nodes'][number]>();
    const inputs = [...request.snapshot.inputs];
    for (const input of resourceInputs) {
      const assetId = input.sourceAssetId ?? input.snapshot.data.assetId;
      if (!assetId) {
        if (videoUpscale && input.snapshot.data.mediaType === 'video') {
          throw new Error(`视频超分的输入节点 ${input.nodeId} 缺少可读取的冻结视频资产`);
        }
        continue;
      }
      const matched = /^\/v1\/assets\/([^/]+)\/versions\/([1-9]\d*)\/content$/.exec(
        input.snapshot.data.contentUrl ?? '',
      );
      if (
        !matched ||
        decodeURIComponent(matched[1]!) !== assetId ||
        !Number.isSafeInteger(Number(matched[2]))
      ) {
        throw new Error(`资源输入 ${input.nodeId} 缺少有效冻结版本，不能使用当前版本或外部地址`);
      }
      if (input.snapshot.data.assetId && input.snapshot.data.assetId !== assetId) {
        throw new Error(`资源输入 ${input.nodeId} 的资产身份与冻结输入不一致`);
      }
      if (
        input.sourceAssetVersion !== undefined &&
        input.sourceAssetVersion !== Number(matched[2])
      ) {
        throw new Error(`资源输入 ${input.nodeId} 的资产版本与冻结地址不一致`);
      }
      const source = await loadResource(
        assetId,
        Number(matched[2]),
        input.snapshot.data.mediaType,
        input.snapshot.data.mimeType,
      );
      const node = {
        ...input.snapshot,
        data: {
          ...input.snapshot.data,
          contentUrl:
            source.kind === 'upscale-file'
              ? source.path
              : source.kind === 'data-url'
                ? source.dataUrl
                : source.url,
          mimeType: source.mimeType,
          ...(input.snapshot.data.mediaType === 'text' ? { prompt: undefined } : {}),
        },
      };
      hydratedNodes.set(input.nodeId, node);
      inputs[inputs.indexOf(input)] = {
        ...input,
        sourceAssetId: assetId,
        sourceAssetVersion: Number(matched[2]),
        snapshot: node,
      };
    }
    const resolvedMentions: ResolvedMention[] = [];
    for (const mention of frozenMentions) {
      resolvedMentions.push({
        ...mention,
        nodeId: target.id,
        source: await loadResource(mention.assetId, mention.assetVersion, mention.mediaType),
      });
    }
    await assertProjectAccessible();
    await assertReadAssetsAccessible();
    assertActive();
    const prepared: RunExecutorRequest = {
      ...request,
      snapshot: {
        ...request.snapshot,
        inputs,
        nodes: request.snapshot.nodes.map((node) => hydratedNodes.get(node.id) ?? node),
      },
      ...(videoUpscale || resolvedMentions.length ? { resolvedMentions } : {}),
      ...(upscaleFiles ? { upscaleFiles } : {}),
      onRequestPrompt: async (record) => {
        assertActive();
        await request.onRequestPrompt?.(record);
        await assertProjectAccessible();
        await assertReadAssetsAccessible();
        assertActive();
      },
    };
    try {
      return await (typeof executor === 'function'
        ? executor(prepared)
        : executor.execute(prepared));
    } finally {
      upscaleFiles?.clear();
    }
  };
}

/** 规范化并核验资源 MIME，文本只接受已有聊天映射可解码的 UTF-8 文档类型。 */
function resourceMimeType(value: string, mediaType: MediaType, assetId: string): string {
  const normalized = value.split(';', 1)[0]?.trim().toLowerCase();
  if (!normalized || !/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(normalized)) {
    throw new Error(`资源 ${assetId} 的 MIME 类型无效`);
  }
  const compatible =
    mediaType === 'text'
      ? normalized.startsWith('text/') ||
        normalized === 'application/json' ||
        normalized === 'application/xml'
      : normalized.startsWith(`${mediaType}/`);
  if (!compatible) throw new Error(`资源 ${assetId} 的 MIME 类型与媒体类型不一致`);
  return normalized;
}
