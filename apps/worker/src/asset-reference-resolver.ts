import { openAsBlob } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { GetObjectCommand, HeadObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { PrismaClient } from '@prisma/client';
import {
  imageEditReferencesRequirePublicUrl,
  imageEditSourceSchema,
  isVideoUpscaleModel,
  parseVideoReferenceCapability,
  runSnapshotSchema,
  VIDEO_FILE_MAX_BYTES,
  type FrozenPromptMention,
  type MediaType,
  type RunInputSnapshot,
  type RunSnapshot,
} from '@multimodal-canvas/domain';
import { normalizeProviderAssetEndpoint } from './startup-config.js';
import type { VideoUpscaleTemporaryFiles } from './video-upscale-temporary-files.js';
import {
  createProviderAssetUrlSignerFromEnvironment,
  type ProviderAssetUrlSigner,
} from './provider-asset-url.js';
import {
  createProviderAssetPreflight,
  type ProviderAssetPreflight,
} from './provider-asset-preflight.js';

const DEFAULT_MAX_BYTES = 50 * 1024 * 1024;
const PROVIDER_ASSET_URL_EXPIRES_SECONDS = 60 * 60;
const DATABASE_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type StoredAssetReference = {
  id: string;
  projectId: string | null;
  ownerId: string | null;
  mediaType: MediaType;
  mimeType: string;
  sizeBytes: bigint;
  contentKey: string;
  /** 资产当前状态；旧仓储适配器可省略，默认按可用处理。 */
  status?: 'ready' | 'archived';
  /** 生成资源保留期限；历史资源和手动上传可省略。 */
  metadata?: unknown;
};

export type StoredAssetVersionReference = {
  assetId: string;
  version: number;
  sizeBytes: bigint;
  contentKey: string;
  /** 选中不可变版本的正有限视频时长；不得从当前 Asset 元数据取得。 */
  durationSeconds?: number;
  /** 选中不可变版本的元数据（用于核实 hk-v1 香港 OSS 镜像等版本级标记）。 */
  metadata?: unknown;
};

/** 为已镜像到香港 OSS 私有桶的素材签发短期只读直链；对象缺失或校验失败返回 undefined。 */
export type HongKongMirrorUrlSigner = (
  key: string,
  options: {
    expiresIn: number;
    contentType: string;
    sizeBytes: number;
    mediaType: 'image' | 'video';
  },
) => Promise<string | undefined>;

export interface AssetReferenceRepository {
  findAsset(assetId: string): Promise<StoredAssetReference | undefined>;
  findVersion(assetId: string, version: number): Promise<StoredAssetVersionReference | undefined>;
}

export interface AssetReferenceBlobStore {
  get(key: string, readLimitBytes: number): Promise<Buffer | undefined>;
  /** 支持文件 Blob 的存储可避免把整个文件复制进内存。 */
  getBlob?(
    key: string,
    readLimitBytes: number,
    mimeType: string,
    signal?: AbortSignal,
    temporaryFiles?: VideoUpscaleTemporaryFiles,
  ): Promise<Blob | undefined>;
  /** 为 Provider 生成只读短期 URL；未配置公网对象端点的存储可省略。 */
  createProviderGetUrl?(
    key: string,
    options: { expiresIn: number; contentType: string },
  ): Promise<string>;
  close?(): Promise<void>;
}

export interface AssetReferenceResolver {
  resolve(snapshot: RunSnapshot, context?: AssetReferenceResolveContext): Promise<RunSnapshot>;
  /** 发送前复核已解析资源的当前归属与归档状态，不重新读取文件；旧注入实现可省略。 */
  assertAccessible?(snapshot: RunSnapshot, context?: { userId?: string }): Promise<void>;
}

type AssetReferenceResolveContext = {
  userId?: string;
  /** 当前超分提交的临时文件缓存，不能进入运行快照。 */
  upscaleFiles?: Map<string, Blob>;
  signal?: AbortSignal;
  temporaryFiles?: VideoUpscaleTemporaryFiles;
};

type ParsedAssetUrl = { assetId: string; version?: number };

/**
 * 将冻结素材解析为 Provider 可读的签名 URL、data URL 或独立缓存中的 Blob。
 * 可注入签名链接预检；返回快照不得跨越队列或持久化边界。
 */
export class StoredAssetReferenceResolver implements AssetReferenceResolver {
  private readonly maxBytes?: number;
  private readonly uploadLocalStore?: FileAssetReferenceBlobStore;
  private readonly providerAssetUrlSigner?: ProviderAssetUrlSigner;
  private readonly hongKongMirrorUrlSigner?: HongKongMirrorUrlSigner;
  /** 只检查本次可信签发的地址，不读取用户自带的外部 URL。 */
  private readonly providerAssetPreflight?: ProviderAssetPreflight;

  constructor(
    private readonly repository: AssetReferenceRepository,
    private readonly blobStore: AssetReferenceBlobStore,
    options: {
      maxBytes?: number;
      uploadLocalRoot?: string;
      providerAssetUrlSigner?: ProviderAssetUrlSigner;
      hongKongMirrorUrlSigner?: HongKongMirrorUrlSigner;
      providerAssetPreflight?: ProviderAssetPreflight;
    } = {},
  ) {
    this.maxBytes =
      options.maxBytes === undefined ? undefined : positiveByteLimit(options.maxBytes);
    if (options.uploadLocalRoot) {
      this.uploadLocalStore = new FileAssetReferenceBlobStore(
        resolve(options.uploadLocalRoot, 'objects'),
      );
    }
    this.providerAssetUrlSigner = options.providerAssetUrlSigner;
    this.hongKongMirrorUrlSigner = options.hongKongMirrorUrlSigner;
    this.providerAssetPreflight = options.providerAssetPreflight;
  }

  async resolve(
    snapshot: RunSnapshot,
    context: AssetReferenceResolveContext = {},
  ): Promise<RunSnapshot> {
    const cache = new Map<string, Promise<ResolvedAsset>>();
    const providerUrlCache = new Map<string, Promise<string>>();
    const upscaleFiles =
      context.upscaleFiles &&
      isVideoUpscaleModel(snapshot.modelAlias) &&
      snapshot.nodes.some(
        (node) => node.id === snapshot.targetNodeId && node.data.mediaType === 'video',
      )
        ? new Map<string, Blob>()
        : undefined;
    const resolveInput = (input: RunInputSnapshot) =>
      this.resolveInput(
        snapshot,
        context.userId,
        input,
        cache,
        providerUrlCache,
        upscaleFiles,
        context.signal,
        context.temporaryFiles,
      );
    const hydratedInputs = upscaleFiles ? [] : await Promise.all(snapshot.inputs.map(resolveInput));
    // 同一运行的媒体顺序读取，失败时不会留下其他并行读操作占用内存。
    if (upscaleFiles) {
      for (const input of snapshot.inputs) hydratedInputs.push(await resolveInput(input));
    }
    const hydratedNodes = new Map(
      hydratedInputs.map((input) => [input.nodeId, input.snapshot] as const),
    );
    const promptMentionNodes = await this.resolvePromptMentionNodes(
      snapshot,
      context.userId,
      cache,
      providerUrlCache,
      upscaleFiles,
      context.signal,
      context.temporaryFiles,
    );
    const imageEditSourceContents = await this.resolveImageEditSources(
      snapshot,
      context.userId,
      cache,
    );

    const parsedSnapshot = runSnapshotSchema.parse({
      ...snapshot,
      nodes: snapshot.nodes.map((node) => {
        const hydrated = hydratedNodes.get(node.id) ?? node;
        const imageEditContent = imageEditSourceContents.get(node.id);
        if (!imageEditContent) return hydrated;
        // 只读来源缩略图/审计字段在 Provider 进程内换成临时内容；
        // 冻结的 assetId/version 与队列快照都不受影响。
        return {
          ...hydrated,
          data: { ...hydrated.data, contentUrl: imageEditContent.contentUrl },
        };
      }),
      inputs: hydratedInputs,
    });

    // `promptMentionNodes` contains provider-only media fields. Inject them after
    // the durable schema parse so they cannot be serialized back into queue or
    // persistence payloads, while preserving any separately hydrated input
    // fields on a node that also owns inline mentions.
    const resolvedSnapshot: RunSnapshot = {
      ...parsedSnapshot,
      nodes: parsedSnapshot.nodes.map((node) => {
        const promptNode = promptMentionNodes.get(node.id);
        if (!promptNode) return node;
        return {
          ...node,
          ...promptNode,
          data: { ...node.data, ...promptNode.data },
        };
      }),
    };
    await this.assertAccessible(resolvedSnapshot, context);
    context.signal?.throwIfAborted();
    for (const [path, file] of upscaleFiles ?? []) context.upscaleFiles?.set(path, file);
    return resolvedSnapshot;
  }

  /**
   * 重新核验整次水合读取过的资源，避免读取后续资源期间前项已归档或权限已撤销。
   * @param snapshot 已水合的进程内快照；身份来自连线、冻结提及与图片编辑来源。
   * @param context 当前运行的用户身份，个人资源按同一身份复核。
   * @throws 任一资源消失、归档或归属不再匹配时阻止发送，不重读文件内容。
   */
  async assertAccessible(snapshot: RunSnapshot, context: { userId?: string } = {}): Promise<void> {
    const assetIds = new Set<string>();
    for (const input of snapshot.inputs) {
      const assetId = input.sourceAssetId ?? input.snapshot.data.assetId;
      if (assetId) assetIds.add(assetId);
    }
    for (const mention of snapshot.promptMentions ?? []) assetIds.add(mention.assetId);
    for (const node of snapshot.nodes) {
      const source = imageEditSourceSchema.safeParse(node.data.imageEditSource);
      if (source.success) assetIds.add(source.data.assetId);
    }
    for (const assetId of assetIds) {
      await this.requireAccessibleAsset(snapshot.projectId, context.userId, assetId);
    }
  }

  /**
   * 将冻结的内联提及解析为 Provider 进程内可读的临时内容。
   *
   * `RunSnapshot.promptMentions` 只保存资产身份和版本，不能依赖资产的
   * 最新版本。这里把对应版本编码为 data URL 写入临时节点文档；返回值
   * 只传给当前 Provider 调用，队列数据和持久化快照仍保持原样。
   */
  private async resolvePromptMentionNodes(
    snapshot: RunSnapshot,
    userId: string | undefined,
    cache: Map<string, Promise<ResolvedAsset>>,
    providerUrlCache: Map<string, Promise<string>>,
    upscaleFiles?: Map<string, Blob>,
    signal?: AbortSignal,
    temporaryFiles?: VideoUpscaleTemporaryFiles,
  ): Promise<Map<string, RunSnapshot['nodes'][number]>> {
    if (!snapshot.promptMentions || snapshot.promptMentions.length === 0) return new Map();

    const frozenByNode = new Map<string, Map<string, FrozenPromptMention>>();
    for (const mention of snapshot.promptMentions) {
      const nodeId = mention.nodeId ?? snapshot.targetNodeId;
      const byMention = frozenByNode.get(nodeId) ?? new Map<string, FrozenPromptMention>();
      if (byMention.has(mention.mentionId)) {
        throw new Error(`duplicate frozen prompt mention ${mention.mentionId} for node ${nodeId}`);
      }
      byMention.set(mention.mentionId, mention);
      frozenByNode.set(nodeId, byMention);
    }

    const hydrated = new Map<string, ResolvedAsset>();
    for (const [nodeId, mentions] of frozenByNode) {
      const node = snapshot.nodes.find((candidate) => candidate.id === nodeId);
      if (!node) throw new Error(`prompt mention references a missing node ${nodeId}`);
      const document = node.data.promptDocument;
      if (!document) {
        throw new Error(`prompt mention node ${nodeId} is missing promptDocument`);
      }
      const documentMentionIds = new Set(
        document.blocks.filter((block) => block.type === 'mention').map((block) => block.mentionId),
      );
      for (const [mentionId, mention] of mentions) {
        if (!documentMentionIds.has(mentionId)) {
          throw new Error(`frozen prompt mention ${mentionId} is missing from node ${nodeId}`);
        }
        const files = nodeId === snapshot.targetNodeId ? upscaleFiles : undefined;
        const key = assetReadCacheKey(mention.assetId, mention.assetVersion, files);
        const resolved = await cached(cache, key, () =>
          this.loadAsset(
            snapshot.projectId,
            userId,
            mention.assetId,
            mention.assetVersion,
            files,
            signal,
            temporaryFiles,
          ),
        );
        assertPromptMentionMetadata(mention, resolved, nodeId);
        hydrated.set(`${nodeId}\0${mentionId}`, {
          ...resolved,
          providerContentUrl: await this.providerContentUrl(
            snapshot,
            nodeId,
            resolved,
            providerUrlCache,
          ),
        });
      }
      for (const block of document.blocks) {
        if (block.type === 'mention' && !mentions.has(block.mentionId)) {
          throw new Error(`prompt mention ${block.mentionId} on node ${nodeId} is not frozen`);
        }
      }
    }

    const result = new Map<string, RunSnapshot['nodes'][number]>();
    for (const [nodeId, mentions] of frozenByNode) {
      const node = snapshot.nodes.find((candidate) => candidate.id === nodeId);
      if (!node?.data.promptDocument) continue;
      const document = node.data.promptDocument;
      const blocks = document.blocks.map((block) => {
        if (block.type !== 'mention') return block;
        const mention = mentions.get(block.mentionId);
        const resolved = hydrated.get(`${nodeId}\0${block.mentionId}`);
        if (!mention || !resolved) return block;
        // 这些水合字段仅传给 Provider，URL 与版本时长不写回持久化提及或运行结果。
        return {
          ...block,
          assetVersion: mention.assetVersion,
          contentUrl: resolved.providerContentUrl ?? resolved.contentUrl,
          mimeType: resolved.mimeType,
          sourceDurationSeconds: resolved.durationSeconds,
        };
      });
      result.set(nodeId, {
        ...node,
        data: {
          ...node.data,
          promptDocument: { ...document, blocks },
        },
      });
    }
    return result;
  }

  /**
   * 按冻结的 `imageEditSource.assetId/version` 读取图片编辑来源内容。
   *
   * 编辑节点上的来源引用只保存资产身份，这里用运行前冻结的版本号读取不可变
   * 内容，绝不使用未版本化的最新地址；读取失败时明确报错而不是继续请求。
   *
   * @param snapshot 当前运行快照。
   * @param userId 资源归属用户，用于个人资源库授权。
   * @param cache 同一资产版本的进程内缓存。
   * @returns 节点 ID 到已解析内容的映射。
   */
  private async resolveImageEditSources(
    snapshot: RunSnapshot,
    userId: string | undefined,
    cache: Map<string, Promise<ResolvedAsset>>,
  ): Promise<Map<string, ResolvedAsset>> {
    const contents = new Map<string, ResolvedAsset>();
    for (const node of snapshot.nodes) {
      const parsed = imageEditSourceSchema.safeParse(node.data.imageEditSource);
      if (!parsed.success) continue;
      const source = parsed.data;
      // 运行前 API 会把目标直连的生成节点投影成资产源，投影会截断快照的上游遍历，
      // 因此来源节点可能不在快照里；此时按节点上冻结的 assetId/version 读取，
      // 既保证版本不可变，也避免误报“来源节点缺失”。
      const sourceNode = snapshot.nodes.find((candidate) => candidate.id === source.sourceNodeId);
      let sourceVersion = source.version;
      if (sourceNode) {
        if (sourceNode.data.assetId !== source.assetId) {
          throw new Error(
            `image edit source asset does not match node ${source.sourceNodeId} for node ${node.id}`,
          );
        }
        if (sourceVersion === undefined) {
          const parsedUrl = parseRelativeAssetUrl(sourceNode.data.contentUrl);
          if (
            !parsedUrl ||
            parsedUrl.assetId !== source.assetId ||
            parsedUrl.version === undefined
          ) {
            throw new Error(
              `asset reference ${source.assetId} for node ${node.id} is missing an immutable version`,
            );
          }
          sourceVersion = parsedUrl.version;
        }
      } else if (sourceVersion === undefined) {
        throw new Error(
          `image edit source node ${source.sourceNodeId} for node ${node.id} is missing and no frozen version is recorded`,
        );
      }
      if (!DATABASE_UUID_PATTERN.test(source.assetId)) {
        throw new Error(`image edit source asset id is invalid for node ${node.id}`);
      }
      const frozenVersion = sourceVersion;
      const resolved = await cached(cache, `${source.assetId}:${frozenVersion}`, () =>
        this.loadAsset(snapshot.projectId, userId, source.assetId, frozenVersion),
      );
      if (resolved.mediaType !== 'image') {
        throw new Error(`image edit source for node ${node.id} is not an image asset`);
      }
      contents.set(node.id, resolved);
    }
    return contents;
  }

  private async resolveInput(
    snapshot: RunSnapshot,
    userId: string | undefined,
    input: RunInputSnapshot,
    cache: Map<string, Promise<ResolvedAsset>>,
    providerUrlCache: Map<string, Promise<string>>,
    upscaleFiles?: Map<string, Blob>,
    signal?: AbortSignal,
    temporaryFiles?: VideoUpscaleTemporaryFiles,
  ): Promise<RunInputSnapshot> {
    const inputContentUrl = input.snapshot.data.contentUrl;
    const parsedUrl = parseRelativeAssetUrl(inputContentUrl);
    if (isRelativeUrl(inputContentUrl) && !parsedUrl) {
      throw new Error(`asset reference URL is not supported for node ${input.nodeId}`);
    }

    const identifiers = [
      input.sourceAssetId,
      input.snapshot.data.assetId,
      parsedUrl?.assetId,
    ].filter((value): value is string => Boolean(value));
    if (identifiers.length === 0) {
      if (input.snapshot.data.mediaType === 'video' && isVideoUpscaleModel(snapshot.modelAlias)) {
        throw new Error(`视频超分的输入节点 ${input.nodeId} 缺少可读取的冻结视频资产`);
      }
      return input;
    }

    const assetId = identifiers[0];
    if (!assetId || identifiers.some((identifier) => identifier !== assetId)) {
      throw new Error(`asset reference identifiers do not match for node ${input.nodeId}`);
    }
    if (!DATABASE_UUID_PATTERN.test(assetId)) {
      throw new Error(`asset reference id is invalid for node ${input.nodeId}`);
    }

    if (parsedUrl?.version === undefined) {
      throw new Error(
        `asset reference ${assetId} for node ${input.nodeId} is missing an immutable version`,
      );
    }

    const version = parsedUrl.version;
    if (input.sourceAssetVersion !== undefined && input.sourceAssetVersion !== version) {
      throw new Error(`asset reference ${assetId} version does not match its frozen input`);
    }
    const cacheKey = assetReadCacheKey(assetId, version, upscaleFiles);
    const resolved = await cached(cache, cacheKey, () =>
      this.loadAsset(
        snapshot.projectId,
        userId,
        assetId,
        version,
        upscaleFiles,
        signal,
        temporaryFiles,
      ),
    );
    assertInputMetadata(input, resolved);
    const providerContentUrl = await this.providerContentUrl(
      snapshot,
      snapshot.targetNodeId,
      resolved,
      providerUrlCache,
    );

    const frozenDurationSeconds =
      input.sourceAssetVersion === version ? input.sourceDurationSeconds : undefined;
    const { sourceDurationSeconds: _staleDurationSeconds, ...inputWithoutDuration } = input;
    return {
      ...inputWithoutDuration,
      sourceAssetId: assetId,
      sourceAssetVersion: version,
      ...(frozenDurationSeconds !== undefined
        ? { sourceDurationSeconds: frozenDurationSeconds }
        : resolved.durationSeconds !== undefined
          ? { sourceDurationSeconds: resolved.durationSeconds }
          : {}),
      snapshot: {
        ...input.snapshot,
        data: {
          ...input.snapshot.data,
          assetId,
          mimeType: resolved.mimeType,
          contentUrl: providerContentUrl,
          ...(resolved.mediaType === 'text' ? { prompt: undefined } : {}),
        },
      },
    };
  }

  /**
   * 按模型和媒体类型选择短期 URL 或内存 data URL。preferred 仅在存储明确
   * 提供签名能力时使用 URL；required 缺少该能力时在 Provider 请求前失败。
   * 注入预检后，同一冻结素材的可信签名 URL 只检查一次，失败不会进入 Provider。
   */
  private async providerContentUrl(
    snapshot: RunSnapshot,
    consumerNodeId: string,
    resolved: ResolvedAsset,
    cache: Map<string, Promise<string>>,
  ): Promise<string> {
    const policy = providerAssetUrlPolicy(snapshot, consumerNodeId, resolved.mediaType);
    if (policy === 'data') return resolved.contentUrl;
    // 本站可以代理仍在本地的原件；S3 对象签名只用于已从 S3 读取的素材。
    const signer = resolved.fromLocalUpload ? undefined : this.blobStore.createProviderGetUrl;
    const canTryHongKongMirror =
      !resolved.fromLocalUpload &&
      resolved.hkMirrorEligible === true &&
      this.hongKongMirrorUrlSigner !== undefined &&
      (resolved.mediaType === 'image' || resolved.mediaType === 'video');
    if (!signer && (this.providerAssetUrlSigner || canTryHongKongMirror)) {
      return cached(cache, `${resolved.assetId}:${resolved.version}`, async () => {
        if (
          canTryHongKongMirror &&
          (resolved.mediaType === 'image' || resolved.mediaType === 'video')
        ) {
          try {
            const mirrorUrl = await this.hongKongMirrorUrlSigner!(resolved.contentKey, {
              expiresIn: PROVIDER_ASSET_URL_EXPIRES_SECONDS,
              contentType: resolved.mimeType,
              sizeBytes: resolved.sizeBytes,
              mediaType: resolved.mediaType,
            });
            if (mirrorUrl) {
              await this.providerAssetPreflight?.(mirrorUrl, resolved.mediaType);
              return mirrorUrl;
            }
          } catch {
            // 香港 OSS 镜像签发或预检失败时自动回落到本站 /v1/provider-assets/ 路由，不阻断正常生成。
          }
        }
        if (this.providerAssetUrlSigner) {
          const ownerId = resolved.ownerId;
          if (!ownerId) throw new Error('生成素材访问链接需要已确认的运行账号');
          const url = this.providerAssetUrlSigner({
            assetId: resolved.assetId,
            version: resolved.version,
            projectId: resolved.projectId,
            ownerId,
          });
          await this.providerAssetPreflight?.(url, resolved.mediaType);
          return url;
        }
        if (policy === 'preferred') return resolved.contentUrl;
        throw new Error(
          '参考素材需要公网 HTTPS 访问：部署后会自动使用网站域名；当前网站地址或签名密钥不可用。本机 localhost 无法被远端模型读取。',
        );
      });
    }
    if (!signer) {
      if (policy === 'preferred') return resolved.contentUrl;
      throw new Error(
        '参考素材需要公网 HTTPS 访问：部署后会自动使用网站域名；当前网站地址或签名密钥不可用。本机 localhost 无法被远端模型读取。',
      );
    }
    return cached(cache, resolved.contentKey, async () => {
      const url = await signer.call(this.blobStore, resolved.contentKey, {
        expiresIn: PROVIDER_ASSET_URL_EXPIRES_SECONDS,
        contentType: resolved.mimeType,
      });
      await this.providerAssetPreflight?.(url, resolved.mediaType);
      return url;
    });
  }

  private async loadAsset(
    projectId: string,
    userId: string | undefined,
    assetId: string,
    version: number,
    upscaleFiles?: Map<string, Blob>,
    signal?: AbortSignal,
    temporaryFiles?: VideoUpscaleTemporaryFiles,
  ): Promise<ResolvedAsset> {
    signal?.throwIfAborted();
    const asset = await this.requireAccessibleAsset(projectId, userId, assetId);
    assertMimeMatchesMediaType(asset.mimeType, asset.mediaType, assetId);

    const selected = await this.repository.findVersion(assetId, version);
    if (!selected) {
      throw new Error(`asset reference ${assetId} version ${version} was not found`);
    }
    if (selected.assetId !== assetId || selected.version !== version) {
      throw new Error(`asset reference ${assetId} returned an inconsistent version`);
    }
    const videoUpload = upscaleFiles !== undefined && asset.mediaType === 'video';
    const maxBytes = videoUpload
      ? Math.min(this.maxBytes ?? VIDEO_FILE_MAX_BYTES, VIDEO_FILE_MAX_BYTES)
      : (this.maxBytes ?? (asset.mediaType === 'video' ? VIDEO_FILE_MAX_BYTES : DEFAULT_MAX_BYTES));
    const expectedSize = selected.sizeBytes;
    if (expectedSize <= 0n) throw new Error(`asset reference ${assetId} is empty`);
    if (expectedSize > BigInt(maxBytes)) {
      throw new Error(`asset reference ${assetId} exceeds the ${maxBytes}-byte limit`);
    }

    const mimeType = normalizeMimeType(asset.mimeType);
    const readLimit = Number(expectedSize) + 1;
    signal?.throwIfAborted();
    const key = selected.contentKey;
    const localStore = isLocalUploadObjectKey(key) ? this.uploadLocalStore : undefined;
    const localContent =
      videoUpload && temporaryFiles
        ? await localStore?.stageBlob(key, readLimit, mimeType, temporaryFiles, signal)
        : await localStore?.get(key, readLimit);
    const content =
      localContent ??
      (videoUpload && this.blobStore.getBlob
        ? await this.blobStore.getBlob(
            key,
            readLimit,
            mimeType,
            signal,
            ...(temporaryFiles ? [temporaryFiles] : []),
          )
        : await this.blobStore.get(key, readLimit));
    signal?.throwIfAborted();
    if (!content) throw new Error(`asset reference ${assetId} content is missing`);
    const contentSize = BigInt(content instanceof Blob ? content.size : content.byteLength);
    if (contentSize > BigInt(maxBytes)) {
      throw new Error(`asset reference ${assetId} exceeds the ${maxBytes}-byte limit`);
    }
    if (contentSize !== expectedSize) {
      throw new Error(`asset reference ${assetId} content size does not match its metadata`);
    }
    let contentUrl: string;
    if (videoUpload) {
      contentUrl = `/v1/assets/${encodeURIComponent(assetId)}/versions/${version}/content`;
      const file =
        content instanceof Blob
          ? content
          : new Blob(
              [
                content.buffer instanceof ArrayBuffer
                  ? new Uint8Array(content.buffer, content.byteOffset, content.byteLength)
                  : Uint8Array.from(content),
              ],
              { type: mimeType },
            );
      if (file.type !== mimeType) {
        throw new Error(`asset reference ${assetId} content MIME type does not match its metadata`);
      }
      upscaleFiles.set(contentUrl, file);
    } else {
      if (content instanceof Blob) throw new Error('unexpected binary asset reference');
      if (asset.mediaType === 'text') assertUtf8Text(content, assetId);
      contentUrl = `data:${asset.mediaType === 'text' ? 'text/plain' : mimeType};base64,${content.toString('base64')}`;
    }
    return {
      assetId,
      version,
      projectId: asset.projectId,
      ownerId: userId,
      mediaType: asset.mediaType,
      mimeType,
      contentKey: key,
      fromLocalUpload: localContent !== undefined,
      hkMirrorEligible: hasHongKongMirror(
        asset.metadata,
        selected.metadata,
        version,
        asset.mediaType,
      ),
      sizeBytes: Number(expectedSize),
      contentUrl,
      ...((asset.mediaType === 'video' || asset.mediaType === 'audio') &&
      selected.durationSeconds !== undefined
        ? { durationSeconds: selected.durationSeconds }
        : {}),
    };
  }

  /** 按运行项目或个人归属校验资源仍存在且未归档，返回当前元数据供读取与发送前共用。 */
  private async requireAccessibleAsset(
    projectId: string,
    userId: string | undefined,
    assetId: string,
  ): Promise<StoredAssetReference> {
    const asset = await this.repository.findAsset(assetId);
    if (!asset) throw new Error(`asset reference ${assetId} was not found`);
    const sameProject = asset.projectId === projectId;
    const accessibleGlobalAsset =
      asset.projectId === null && userId !== undefined && asset.ownerId === userId;
    if (!sameProject && !accessibleGlobalAsset) {
      throw new Error(`asset reference ${assetId} does not belong to the run project`);
    }
    if (asset.status === 'archived') {
      throw new Error(`asset reference ${assetId} is archived`);
    }
    return asset;
  }
}

type ResolvedAsset = {
  assetId: string;
  version: number;
  projectId: string | null;
  ownerId?: string;
  mediaType: MediaType;
  mimeType: string;
  contentKey: string;
  fromLocalUpload: boolean;
  /** 选中不可变版本是否具备已确认的 hk-v1 香港 OSS 镜像标记。 */
  hkMirrorEligible?: boolean;
  /** 当前选中不可变版本的实际字节数，仅用于进程内模型限制复查。 */
  sizeBytes: number;
  contentUrl: string;
  durationSeconds?: number;
  providerContentUrl?: string;
};

function assetReadCacheKey(
  assetId: string,
  version: number,
  upscaleFiles?: ReadonlyMap<string, Blob>,
): string {
  return upscaleFiles ? `${assetId}:${version}:upscale` : `${assetId}:${version}`;
}

class PrismaAssetReferenceRepository implements AssetReferenceRepository {
  constructor(private readonly prisma: PrismaClient) {}

  async findAsset(assetId: string): Promise<StoredAssetReference | undefined> {
    const row = await this.prisma.asset.findUnique({
      where: { id: assetId },
      select: {
        id: true,
        projectId: true,
        ownerId: true,
        mediaType: true,
        mimeType: true,
        sizeBytes: true,
        contentKey: true,
        status: true,
        metadata: true,
      },
    });
    return row
      ? {
          ...row,
          status: row.status.toLowerCase() as 'ready' | 'archived',
          mediaType: row.mediaType.toLowerCase() as MediaType,
        }
      : undefined;
  }

  async findVersion(
    assetId: string,
    version: number,
  ): Promise<StoredAssetVersionReference | undefined> {
    const row = await this.prisma.assetVersion.findUnique({
      where: { assetId_version: { assetId, version } },
      select: { assetId: true, version: true, sizeBytes: true, contentKey: true, metadata: true },
    });
    if (!row) return undefined;
    const durationSeconds = assetVersionDurationSeconds(row.metadata);
    return {
      assetId: row.assetId,
      version: row.version,
      sizeBytes: row.sizeBytes,
      contentKey: row.contentKey,
      metadata: row.metadata,
      ...(durationSeconds !== undefined ? { durationSeconds } : {}),
    };
  }
}

class FileAssetReferenceBlobStore implements AssetReferenceBlobStore {
  private readonly root: string;

  constructor(rootDirectory: string) {
    if (!rootDirectory.trim()) throw new Error('asset storage root is required');
    this.root = resolve(rootDirectory);
  }

  async get(key: string, readLimitBytes: number): Promise<Buffer | undefined> {
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      handle = await open(this.pathFor(key), 'r');
      const buffer = Buffer.allocUnsafe(positiveByteLimit(readLimitBytes));
      const { bytesRead } = await handle.read(buffer, 0, buffer.byteLength, 0);
      return buffer.subarray(0, bytesRead);
    } catch (error) {
      if (isNodeError(error) && error.code === 'ENOENT') return undefined;
      throw error;
    } finally {
      await handle?.close();
    }
  }

  async getBlob(key: string, readLimitBytes: number, mimeType: string): Promise<Blob | undefined> {
    const target = this.pathFor(key);
    const limit = positiveByteLimit(readLimitBytes);
    try {
      const content = await openAsBlob(target, { type: mimeType });
      if (content.size > limit)
        throw new Error(`stored asset exceeds the ${limit}-byte read limit`);
      return content;
    } catch (error) {
      // openAsBlob 对不存在的文件也返回 ERR_INVALID_ARG_VALUE，复查以保持缺失语义。
      if (isNodeError(error) && error.code === 'ERR_INVALID_ARG_VALUE') {
        try {
          await stat(target);
        } catch (statError) {
          if (isNodeError(statError) && statError.code === 'ENOENT') return undefined;
          throw statError;
        }
      }
      throw error;
    }
  }

  async stageBlob(
    key: string,
    readLimitBytes: number,
    mimeType: string,
    temporaryFiles: VideoUpscaleTemporaryFiles,
    signal?: AbortSignal,
  ): Promise<Blob | undefined> {
    const limit = positiveByteLimit(readLimitBytes);
    signal?.throwIfAborted();
    const handle = await open(this.pathFor(key), 'r').catch((error: unknown) => {
      if (isNodeError(error) && error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (!handle) return undefined;
    try {
      // 通过已打开的句柄复制，原件在同步后移除也不会使待发送 Blob 失效。
      return await temporaryFiles.write(handle.createReadStream(), limit - 1, mimeType, signal);
    } finally {
      await handle.close();
    }
  }

  private pathFor(key: string): string {
    if (!key || isAbsolute(key)) throw new Error('blob key must be a relative path');
    const target = resolve(this.root, key);
    const fromRoot = relative(this.root, target);
    if (!fromRoot || fromRoot === '..' || fromRoot.startsWith(`..${sep}`)) {
      throw new Error('blob key escapes the storage root');
    }
    return target;
  }
}

/** S3 资源读取器；可用独立公网 endpoint 为 Provider 签发同一对象的短期 URL。 */
export class S3AssetReferenceBlobStore implements AssetReferenceBlobStore {
  private readonly client: S3Client;
  private readonly providerClient?: S3Client;
  /** 仅在配置公网 Provider endpoint 时暴露签名能力。 */
  readonly createProviderGetUrl?: (
    key: string,
    options: { expiresIn: number; contentType: string },
  ) => Promise<string>;

  constructor(
    private readonly bucket: string,
    options: {
      endpoint?: string;
      region?: string;
      accessKeyId?: string;
      secretAccessKey?: string;
      forcePathStyle?: boolean;
      responseChecksumValidation?: 'WHEN_REQUIRED';
      providerEndpoint?: string;
      providerForcePathStyle?: boolean;
    } = {},
  ) {
    if (!bucket.trim()) throw new Error('S3 bucket is required');
    const credentials =
      options.accessKeyId && options.secretAccessKey
        ? {
            credentials: {
              accessKeyId: options.accessKeyId,
              secretAccessKey: options.secretAccessKey,
            },
          }
        : {};
    const shared = {
      region: options.region ?? 'us-east-1',
      ...(options.forcePathStyle === undefined ? {} : { forcePathStyle: options.forcePathStyle }),
      ...credentials,
    };
    this.client = new S3Client({
      ...shared,
      ...(options.endpoint ? { endpoint: options.endpoint } : {}),
      ...(options.responseChecksumValidation
        ? { responseChecksumValidation: options.responseChecksumValidation }
        : {}),
    });
    const providerEndpoint = options.providerEndpoint
      ? normalizeProviderAssetEndpoint(options.providerEndpoint)
      : undefined;
    if (providerEndpoint) {
      const providerClient = new S3Client({
        ...shared,
        endpoint: providerEndpoint,
        ...(options.providerForcePathStyle === undefined
          ? {}
          : { forcePathStyle: options.providerForcePathStyle }),
      });
      this.providerClient = providerClient;
      this.createProviderGetUrl = async (key, signingOptions) =>
        getSignedUrl(
          providerClient,
          new GetObjectCommand({
            Bucket: this.bucket,
            Key: key,
            ResponseContentType: signingOptions.contentType,
          }),
          { expiresIn: signingOptions.expiresIn },
        );
    }
  }

  async get(key: string, readLimitBytes: number): Promise<Buffer | undefined> {
    const content = await this.getBytes(key, readLimitBytes);
    return content ? Buffer.from(content) : undefined;
  }

  async getBlob(
    key: string,
    readLimitBytes: number,
    mimeType: string,
    signal?: AbortSignal,
    temporaryFiles?: VideoUpscaleTemporaryFiles,
  ): Promise<Blob | undefined> {
    if (temporaryFiles) {
      const limit = positiveByteLimit(readLimitBytes);
      const response = await this.getObject(key, limit, signal);
      if (!response?.Body) return undefined;
      if (!(response.Body instanceof Readable)) {
        throw new Error('stored video response does not provide a readable stream');
      }
      // readLimit includes a one-byte guard for the frozen version.
      if (response.ContentLength !== undefined && response.ContentLength >= limit) {
        response.Body.destroy();
        throw new Error('stored video exceeds its frozen byte length');
      }
      return temporaryFiles.write(response.Body, limit - 1, mimeType, signal);
    }
    const content = await this.getBytes(key, readLimitBytes, signal);
    if (!content) return undefined;
    const bytes =
      content.buffer instanceof ArrayBuffer
        ? new Uint8Array(content.buffer, content.byteOffset, content.byteLength)
        : Uint8Array.from(content);
    return new Blob([bytes], { type: mimeType });
  }

  private async getBytes(
    key: string,
    readLimitBytes: number,
    signal?: AbortSignal,
  ): Promise<Uint8Array | undefined> {
    const limit = positiveByteLimit(readLimitBytes);
    const response = await this.getObject(key, limit, signal);
    if (!response?.Body) return undefined;
    if (response.ContentLength !== undefined && response.ContentLength > limit) {
      const body = response.Body as typeof response.Body & { destroy?: () => void };
      body.destroy?.();
      throw new Error(`stored asset exceeds the ${limit}-byte read limit`);
    }
    const content = await response.Body.transformToByteArray().catch((error: unknown) => {
      if (isS3NotFound(error)) return undefined;
      throw error;
    });
    if (!content) return undefined;
    if (content.byteLength > limit) {
      throw new Error(`stored asset exceeds the ${limit}-byte read limit`);
    }
    return content;
  }

  private async getObject(key: string, limit: number, signal?: AbortSignal) {
    try {
      const command = new GetObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Range: `bytes=0-${limit - 1}`,
      });
      return signal
        ? await this.client.send(command, { abortSignal: signal })
        : await this.client.send(command);
    } catch (error) {
      if (isS3NotFound(error)) return undefined;
      throw error;
    }
  }

  async close(): Promise<void> {
    this.client.destroy();
    this.providerClient?.destroy();
  }
}

/** 根据香港 OSS 只读配置创建镜像直链签发器；未启用或凭据不完整时返回空对象。 */
export function createHongKongMirrorUrlSignerFromEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): { sign?: HongKongMirrorUrlSigner; close?: () => void } {
  if (env.OSS_VIDEO_ENABLED !== 'true') return {};
  const bucket = env.OSS_VIDEO_BUCKET?.trim();
  const accessKeyId = env.OSS_VIDEO_READ_KEY?.trim();
  const secretAccessKey = env.OSS_VIDEO_READ_SECRET?.trim();
  if (
    !bucket ||
    !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket) ||
    !accessKeyId ||
    !secretAccessKey
  ) {
    return {};
  }
  const client = new S3Client({
    region: 'cn-hongkong',
    endpoint: 'https://s3.oss-cn-hongkong.aliyuncs.com',
    forcePathStyle: false,
    maxAttempts: 1,
    responseChecksumValidation: 'WHEN_REQUIRED',
    credentials: { accessKeyId, secretAccessKey },
  });
  const sign: HongKongMirrorUrlSigner = async (key, options) => {
    try {
      const head = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }), {
        abortSignal: AbortSignal.timeout(3500),
      });
      const contentType = head.ContentType?.split(';', 1)[0]?.trim().toLowerCase() ?? '';
      if (
        head.ContentLength !== options.sizeBytes ||
        !contentType.startsWith(`${options.mediaType}/`)
      ) {
        return undefined;
      }
      return await getSignedUrl(
        client,
        new GetObjectCommand({
          Bucket: bucket,
          Key: key,
        }),
        { expiresIn: options.expiresIn },
      );
    } catch {
      return undefined;
    }
  };
  return { sign, close: () => client.destroy() };
}

/** 仅认可选中版本自身的 hk-v1 标记；v1 兼容回落到资产级 metadata。 */
function hasHongKongMirror(
  assetMetadata: unknown,
  versionMetadata: unknown,
  version: number,
  mediaType: MediaType,
): boolean {
  const field =
    mediaType === 'image' ? 'imageMirror' : mediaType === 'video' ? 'videoMirror' : undefined;
  if (!field) return false;
  if (
    versionMetadata &&
    typeof versionMetadata === 'object' &&
    !Array.isArray(versionMetadata) &&
    Reflect.get(versionMetadata, field) === 'hk-v1'
  ) {
    return true;
  }
  return (
    version === 1 &&
    assetMetadata !== null &&
    assetMetadata !== undefined &&
    typeof assetMetadata === 'object' &&
    !Array.isArray(assetMetadata) &&
    Reflect.get(assetMetadata, field) === 'hk-v1'
  );
}

/** 根据存储环境创建解析器；生产环境默认预检签名 URL，关闭时释放数据库与存储连接。 */
export function createAssetReferenceResolverFromEnvironment(sharedPrisma?: PrismaClient): {
  assetReferenceResolver?: AssetReferenceResolver;
  close?: () => Promise<void>;
} {
  if (!process.env.DATABASE_URL) return {};
  const configuredMaxBytes = process.env.RESULT_ASSET_MAX_BYTES;
  const maxBytes =
    configuredMaxBytes === undefined ? undefined : positiveByteLimit(Number(configuredMaxBytes));
  const bucket = process.env.S3_BUCKET;
  const endpoint = process.env.S3_ENDPOINT;
  const region = process.env.S3_REGION;
  const hongKongOss =
    region === 'cn-hongkong' &&
    /^https:\/\/s3\.oss-cn-hongkong(?:-internal)?\.aliyuncs\.com\/?$/i.test(endpoint ?? '');
  const accessKeyId = hongKongOss
    ? process.env.OSS_VIDEO_READ_KEY?.trim()
    : process.env.S3_ACCESS_KEY;
  const secretAccessKey = hongKongOss
    ? process.env.OSS_VIDEO_READ_SECRET?.trim()
    : process.env.S3_SECRET_KEY;
  if (bucket && hongKongOss && (!accessKeyId || !secretAccessKey)) {
    throw new Error('香港 OSS 主存储需要完整的读取凭据');
  }
  const prisma = sharedPrisma ?? new PrismaClient();
  const blobStore: AssetReferenceBlobStore = bucket
    ? new S3AssetReferenceBlobStore(bucket, {
        endpoint,
        region,
        accessKeyId,
        secretAccessKey,
        forcePathStyle: Boolean(endpoint) && !hongKongOss,
        ...(hongKongOss ? { responseChecksumValidation: 'WHEN_REQUIRED' } : {}),
        providerEndpoint: process.env.S3_PROVIDER_ENDPOINT?.trim() || undefined,
        providerForcePathStyle: Boolean(endpoint),
      })
    : new FileAssetReferenceBlobStore(process.env.ASSET_STORAGE_ROOT ?? '.data/assets');
  const hongKongMirror = createHongKongMirrorUrlSignerFromEnvironment(process.env);
  const resolver = new StoredAssetReferenceResolver(
    new PrismaAssetReferenceRepository(prisma),
    blobStore,
    {
      maxBytes,
      uploadLocalRoot: bucket ? process.env.UPLOAD_LOCAL_ROOT?.trim() : undefined,
      providerAssetUrlSigner: createProviderAssetUrlSignerFromEnvironment(),
      hongKongMirrorUrlSigner: hongKongMirror.sign,
      ...(process.env.NODE_ENV === 'production'
        ? { providerAssetPreflight: createProviderAssetPreflight() }
        : {}),
    },
  );

  return {
    assetReferenceResolver: resolver,
    close: async () => {
      const results = await Promise.allSettled([
        sharedPrisma ? undefined : prisma.$disconnect(),
        blobStore.close?.(),
        Promise.resolve().then(() => hongKongMirror.close?.()),
      ]);
      const failures = results
        .filter((result): result is PromiseRejectedResult => result.status === 'rejected')
        .map((result) => result.reason);
      if (failures.length > 0) throw new AggregateError(failures, 'asset resolver close failed');
    },
  };
}

function isLocalUploadObjectKey(key: string): boolean {
  return (
    !/[\\:\x00-\x1f]/.test(key) &&
    key.split('/').every((part) => part && part !== '.' && part !== '..')
  );
}

function parseRelativeAssetUrl(value: string | undefined): ParsedAssetUrl | undefined {
  if (!isRelativeUrl(value)) return undefined;
  let pathname: string;
  try {
    pathname = new URL(value.trim(), 'https://worker.invalid').pathname;
  } catch {
    return undefined;
  }
  const match = /^\/v1\/assets\/([^/]+)\/(?:versions\/(\d+)\/)?content\/?$/.exec(pathname);
  if (!match?.[1]) return undefined;
  let assetId: string;
  try {
    assetId = decodeURIComponent(match[1]);
  } catch {
    return undefined;
  }
  if (!assetId) return undefined;
  if (!match[2]) return { assetId };
  const version = Number(match[2]);
  return Number.isSafeInteger(version) && version > 0 ? { assetId, version } : undefined;
}

function isRelativeUrl(value: string | undefined): value is string {
  return typeof value === 'string' && value.trim().startsWith('/');
}

/**
 * 返回冻结媒体的上游传输策略。官方模型优先短期签名 URL；其中已确认不接受
 * data URL 的组合保持强制签名。文字内容始终留在进程内，不扩大外部可读面。
 */
function providerAssetUrlPolicy(
  snapshot: RunSnapshot,
  consumerNodeId: string,
  mediaType: MediaType,
): 'data' | 'preferred' | 'required' {
  const consumer = snapshot.nodes.find((node) => node.id === consumerNodeId);
  if (consumer?.data.mediaType === 'image' && mediaType !== 'text') {
    // 上游明确拒绝 base64 与文件字节：拿不到签名能力时必须在请求前失败，而不是内联转发。
    return imageEditReferencesRequirePublicUrl(snapshot, consumerNodeId) ? 'required' : 'data';
  }
  const binding = snapshot.executionBindings?.[consumerNodeId];
  const modelAlias =
    consumerNodeId === snapshot.targetNodeId ? snapshot.modelAlias : consumer?.data.modelAlias;
  if (
    consumer?.data.mediaType === 'video' &&
    mediaType === 'video' &&
    isVideoUpscaleModel(modelAlias)
  )
    return 'data';
  if (
    consumer?.data.mediaType === 'video' &&
    mediaType !== 'text' &&
    binding?.mediaType === 'video' &&
    binding.provider !== 'globalstore' &&
    binding.modelAlias === modelAlias &&
    binding.contract === 'newapi-video-v1' &&
    parseVideoReferenceCapability(binding.videoReferences)
  )
    return 'required';
  return consumer?.data.mediaType === 'video' && mediaType !== 'text' ? 'preferred' : 'data';
}

/** 只读取选中 AssetVersion 元数据中的正有限时长。 */
function assetVersionDurationSeconds(metadata: unknown): number | undefined {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return undefined;
  const durationSeconds = Reflect.get(metadata, 'durationSeconds');
  return typeof durationSeconds === 'number' &&
    Number.isFinite(durationSeconds) &&
    durationSeconds > 0
    ? durationSeconds
    : undefined;
}

function assertInputMetadata(input: RunInputSnapshot, resolved: ResolvedAsset): void {
  if (input.snapshot.data.mediaType !== resolved.mediaType) {
    throw new Error(
      `asset reference ${resolved.assetId} media type does not match node ${input.nodeId}`,
    );
  }
  const declaredMimeType = input.snapshot.data.mimeType;
  if (declaredMimeType) {
    const normalizedDeclaredMimeType = normalizeMimeType(declaredMimeType);
    // 历史快照可能只保存通用二进制占位；实际发送仍使用同资产可信 MIME。
    if (
      normalizedDeclaredMimeType !== 'application/octet-stream' &&
      normalizedDeclaredMimeType !== resolved.mimeType
    ) {
      throw new Error(`asset reference ${resolved.assetId} MIME type does not match its snapshot`);
    }
  }
}

function assertPromptMentionMetadata(
  mention: FrozenPromptMention,
  resolved: ResolvedAsset,
  nodeId: string,
): void {
  if (mention.assetId !== resolved.assetId) {
    throw new Error(
      `prompt mention ${mention.mentionId} asset identity does not match node ${nodeId}`,
    );
  }
  if (mention.assetVersion !== resolved.version) {
    throw new Error(
      `prompt mention ${mention.mentionId} asset version does not match node ${nodeId}`,
    );
  }
  if (mention.mediaType !== resolved.mediaType) {
    throw new Error(
      `prompt mention ${mention.mentionId} media type does not match asset ${mention.assetId}`,
    );
  }
}

function assertMimeMatchesMediaType(mimeType: string, mediaType: MediaType, assetId: string): void {
  const normalized = normalizeMimeType(mimeType);
  const compatible =
    mediaType === 'text'
      ? normalized.startsWith('text/') ||
        normalized === 'application/json' ||
        normalized === 'application/xml'
      : normalized.startsWith(`${mediaType}/`);
  if (!compatible) {
    throw new Error(`asset reference ${assetId} MIME type does not match its media type`);
  }
}

function assertUtf8Text(content: Buffer, assetId: string): void {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(content);
  } catch {
    throw new Error(`asset reference ${assetId} is not valid UTF-8 text`);
  }
}

function normalizeMimeType(value: string): string {
  const normalized = value.split(';', 1)[0]?.trim().toLowerCase();
  if (!normalized || !/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(normalized)) {
    throw new Error('asset reference has an invalid MIME type');
  }
  return normalized;
}

async function cached<T>(
  cache: Map<string, Promise<T>>,
  key: string,
  load: () => Promise<T>,
): Promise<T> {
  const existing = cache.get(key);
  if (existing) return existing;
  const pending = load();
  cache.set(key, pending);
  return pending;
}

function positiveByteLimit(value: number): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error('asset reference byte limit must be a positive safe integer');
  }
  return value;
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error;
}

function isS3NotFound(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { name?: unknown; $metadata?: { httpStatusCode?: unknown } };
  return (
    candidate.name === 'NoSuchKey' ||
    candidate.name === 'NotFound' ||
    candidate.$metadata?.httpStatusCode === 404
  );
}
