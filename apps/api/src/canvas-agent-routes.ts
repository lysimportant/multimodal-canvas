import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  applyCanvasOperations,
  canvasOperationsSchema,
  CanvasOperationError,
  type CanvasDocument,
  type PromptMention,
} from '@multimodal-canvas/domain';
import type { AuthPrincipal } from './auth';
import type { AuthenticatedSession } from './auth-service';
import type { AssetThumbnailService } from './asset-thumbnails';
import type { AssetStore } from './assets';
import { createAssetShareLink } from './asset-share-links';
import { isSameCanvasAssetBinding, ProjectStoreError, type ProjectStore } from './projects';
import { isRunAssetSource, latestRunsByTargetNode, type RunService } from './runs';
import {
  AgentAccessService,
  AgentAccessConnectionLimitError,
  type AgentAccessClaims,
} from './agent-access';
import type { AgentUrlConnections } from './agent-url-connections';
import { canvasAgentTools, executeCanvasTool } from './canvas-agent-tools';
import { registerCanvasMcp, CanvasMcpToolError } from './canvas-mcp';
import {
  LocalAgentConnections,
  LocalAgentConnectionLimitError,
  localAgentAvailability,
} from './local-agent-connections';

type Options = {
  access?: AgentAccessService;
  urlConnections?: AgentUrlConnections;
  projectStore: ProjectStore;
  assetStore: AssetStore;
  /** 生成缩略图预览；缺省时大图只能回退已持久化的衍生图或原图。 */
  thumbnails?: AssetThumbnailService;
  runService: RunService;
  principals: WeakMap<object, AuthPrincipal>;
  sessions: WeakMap<object, AuthenticatedSession>;
  assetSharing?: { secret?: string; webUrl?: string; allowLocalDefault?: boolean };
  validateMentions(
    canvas: CanvasDocument,
    mentions: ReadonlyMap<string, readonly PromptMention[]>,
    projectId: string,
    ownerId: string | undefined,
    requestId: string,
  ): Promise<void>;
};
type ProjectParams = { projectId: string };
const connectionSchema = z
  .object({
    allowGeneration: z.boolean().default(true),
    /** 省略时长期有效；仅兼容旧客户端显式申请 1–24 小时。 */
    expiresInHours: z.number().int().min(1).max(24).optional(),
  })
  .strict();
// Agent 只能执行已经过画布校验的配置，禁止借普通运行接口覆盖素材或提示词。
const agentRunSchema = z
  .object({
    projectId: z.string(),
    idempotencyKey: z.string().trim().min(1),
    canvasRevision: z.number().int().nonnegative(),
  })
  .strict();

const assetShareRequestSchema = z.object({}).strict();

/**
 * Agent 读图的原图直读上限。超过上限不再拒绝读取，而是回退缩略图预览，因此这里只控制
 * 单次传输体积，不是可用性限制；可用环境变量 AGENT_IMAGE_READ_LIMIT_BYTES 调整。
 * 默认 2MiB：Agent 侧视觉模型对大图的 base64 解码不稳定（超大字符串会触发调用栈溢出），
 * 而缩略图长边 640 像素、通常只有几十 KB，足以让 Agent 完成内容自检。
 */
const DEFAULT_AGENT_IMAGE_READ_LIMIT_BYTES = 2 * 1024 * 1024;
function agentImageReadLimitBytes(): number {
  const configured = Number(process.env.AGENT_IMAGE_READ_LIMIT_BYTES);
  return Number.isSafeInteger(configured) && configured > 0
    ? configured
    : DEFAULT_AGENT_IMAGE_READ_LIMIT_BYTES;
}

/** 令牌只授权固定画布业务路由；不能管理账号、凭据或另发连接令牌。 */
export async function isAgentRequestAllowed(
  request: FastifyRequest,
  claims: AgentAccessClaims,
  runs: RunService,
): Promise<boolean> {
  const url = new URL(request.url, 'http://canvas.local');
  const path = url.pathname;
  const projectPath = `/v1/projects/${encodeURIComponent(claims.projectId)}`;
  if (path === `${projectPath}/mcp`) return ['POST', 'GET', 'DELETE'].includes(request.method);
  if (path === `${projectPath}/canvas` || path === `${projectPath}/agent-assets`)
    return request.method === 'GET';
  if (
    path.startsWith(`${projectPath}/agent-assets/`) &&
    /^\/[^/]+\/versions\/\d+\/image$/.test(path.slice(`${projectPath}/agent-assets`.length))
  )
    return request.method === 'GET';
  if (
    path.startsWith(`${projectPath}/agent-assets/`) &&
    /^\/[^/]+\/versions\/\d+\/share$/.test(path.slice(`${projectPath}/agent-assets`.length))
  )
    return request.method === 'POST';
  if (path === `${projectPath}/canvas/operations`) return request.method === 'POST';
  // 项目运行历史只读：Agent 可以核对已有运行状态与错误，不需要为此新建节点或触发生成。
  if (path === `${projectPath}/runs`) return request.method === 'GET';
  if (path === '/v1/models') return request.method === 'GET';
  // 技能目录是账号级只读资源；连接令牌只能读取，不能创建、修改或删除技能。
  if (path === '/v1/prompt-skills') return request.method === 'GET';
  if (/^\/v1\/nodes\/[^/]+\/runs$/.test(path)) {
    const body = agentRunSchema.safeParse(request.body);
    return (
      request.method === 'POST' &&
      claims.allowGeneration &&
      body.success &&
      body.data.projectId === claims.projectId
    );
  }
  const runPath = /^\/v1\/runs\/([^/]+)(\/cancel)?$/.exec(path);
  if (runPath && request.method === (runPath[2] ? 'POST' : 'GET')) {
    let runId: string;
    try {
      runId = decodeURIComponent(runPath[1]!);
    } catch {
      return false;
    }
    return (await runs.get(runId))?.projectId === claims.projectId;
  }
  return false;
}

function referencedAssetIds(canvas: CanvasDocument): Set<string> {
  const ids = new Set<string>();
  for (const node of canvas.nodes) {
    if (node.data.assetId) ids.add(node.data.assetId);
    if (node.data.imageEditSource) ids.add(node.data.imageEditSource.assetId);
    for (const ref of node.data.resourceRefs ?? []) ids.add(ref.assetId);
    for (const block of node.data.promptDocument?.blocks ?? [])
      if (block.type === 'mention') ids.add(block.assetId);
  }
  return ids;
}

function mentionBindingKey(mention: PromptMention): string {
  return JSON.stringify([
    mention.mentionId,
    mention.assetId,
    mention.assetVersion,
    mention.mediaType,
    mention.semanticRole ?? mention.binding?.semanticRole,
    mention.entityName ?? mention.binding?.entityName,
    mention.scope ?? mention.binding?.scope,
    mention.placeholder,
    mention.placeholderReason,
    mention.inline,
    mention.executionOnly,
  ]);
}

function newPromptBindings(
  previous: CanvasDocument['nodes'][number]['data'] | undefined,
  next: CanvasDocument['nodes'][number]['data'],
): PromptMention[] {
  const oldMentions = new Set(
    previous?.promptDocument?.blocks.flatMap((block) =>
      block.type === 'mention' ? [mentionBindingKey(block)] : [],
    ),
  );
  const oldRefs = new Map(previous?.resourceRefs?.map((ref) => [ref.id, ref]));
  const changes =
    next.promptDocument?.blocks.filter(
      (block): block is PromptMention =>
        block.type === 'mention' && !oldMentions.has(mentionBindingKey(block)),
    ) ?? [];
  for (const ref of next.resourceRefs ?? []) {
    const old = oldRefs.get(ref.id);
    if (
      old?.assetId === ref.assetId &&
      old.assetVersion === ref.assetVersion &&
      old.mediaType === ref.mediaType &&
      Boolean(old.attached) === Boolean(ref.attached)
    )
      continue;
    changes.push({
      type: 'mention',
      mentionId: ref.id,
      assetId: ref.assetId,
      assetVersion: ref.assetVersion,
      mediaType: ref.mediaType,
      label: ref.name,
    });
  }
  return changes;
}

/** 输入素材换目标或用途时校验；只改显示顺序无需重新查图。 */
function edgeBindingKey(edge: CanvasDocument['edges'][number]): string {
  return JSON.stringify([
    edge.sourceNodeId,
    edge.sourceHandle,
    edge.targetNodeId,
    edge.targetHandle,
  ]);
}

function parsePinnedAssetVersion(contentUrl: string | undefined): number | undefined {
  const match = /\/versions\/(\d+)\/content$/.exec(contentUrl ?? '');
  return match ? Number(match[1]) : undefined;
}

function videoIncomingBindingSignature(canvas: CanvasDocument, targetNodeId: string): string {
  const nodes = new Map(canvas.nodes.map((node) => [node.id, node]));
  return JSON.stringify(
    canvas.edges
      .filter((edge) => edge.targetNodeId === targetNodeId)
      .map((edge) => {
        const source = nodes.get(edge.sourceNodeId);
        return [
          edge.sourceNodeId,
          edge.sourceHandle,
          edge.targetHandle,
          source?.data.enabled !== false,
          source?.data.mode ?? '',
          source?.data.assetId ?? '',
          source?.data.contentUrl ?? '',
        ];
      })
      .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right))),
  );
}

const TIMESTAMP_SEGMENT_LINE_RE = /^((?:\d{1,2}:\d{2}[–-]\d{1,2}:\d{2}|\d+[–-]\d+)\s*秒)/;
const TIMESTAMP_SEGMENT_RANGE_RE = /^((\d{1,2}:\d{2}|\d+)\s*[–-]\s*(\d{1,2}:\d{2}|\d+)\s*秒)/;

function parseTimestampSeconds(token: string): number {
  if (token.includes(':')) {
    const [minStr, secStr] = token.split(':');
    return Number(minStr) * 60 + Number(secStr);
  }
  return Number(token);
}

function parsePositiveDurationSeconds(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw;
  if (typeof raw === 'string') {
    const matched = /^\s*(\d+(?:\.\d+)?)\s*(?:s|sec|秒)?\s*$/i.exec(raw);
    if (matched) {
      const value = Number(matched[1]);
      if (Number.isFinite(value) && value > 0) return value;
    }
  }
  return undefined;
}

/** 校验视频节点时间轴：每个视频节点独立对应一次视频生成，若含时间段起止行，首个时间段必须从 00:00（0 秒）起算、单调递增，且不得超过节点配置的 duration。 */
function validateVideoSegmentTimeline(
  nodeId: string,
  text: string,
  declaredDuration: number | undefined,
): void {
  const segments: Array<{ header: string; start: number; end: number }> = [];
  for (const rawLine of text.split('\n')) {
    const matched = TIMESTAMP_SEGMENT_RANGE_RE.exec(rawLine.trimStart());
    if (!matched) continue;
    segments.push({
      header: matched[1]!,
      start: parseTimestampSeconds(matched[2]!),
      end: parseTimestampSeconds(matched[3]!),
    });
  }
  if (segments.length === 0) return;

  if (segments[0]!.start !== 0) {
    throw new CanvasOperationError(
      'invalid_operation',
      `视频节点 ${nodeId} 的首个时间段「${segments[0]!.header}」未从 00:00（0 秒）开始；每个视频节点独立对应一次视频生成，时间轴必须从 00:00 起算（如 00:00–00:30），禁止写入跨段或整集累计时间码`,
    );
  }

  let prevEnd = 0;
  for (const seg of segments) {
    if (seg.end <= seg.start) {
      throw new CanvasOperationError(
        'invalid_operation',
        `视频节点 ${nodeId} 的时间段「${seg.header}」结束时间必须大于开始时间`,
      );
    }
    if (seg.start < prevEnd) {
      throw new CanvasOperationError(
        'invalid_operation',
        `视频节点 ${nodeId} 的时间段「${seg.header}」与前一段重叠或倒退`,
      );
    }
    prevEnd = seg.end;
  }

  if (declaredDuration !== undefined && prevEnd > declaredDuration) {
    throw new CanvasOperationError(
      'invalid_operation',
      `视频节点 ${nodeId} 的时间段结束于 ${prevEnd} 秒，超过该节点单次生成时长 ${declaredDuration} 秒；每个视频节点时间轴必须从 00:00 起算且不超过本节点时长`,
    );
  }
}

/** 校验分时间段视频提示词：正文（首个时间段起，对白引号「…」之外的全部内容，含镜头首行、动作描写、说话人标注、【连续性】与声音行）中每一次出现已绑定固定资产名称（不含人物占位图），都必须紧贴前置对应的 inline mention（mention＋空格＋原名）。 */
function validateVideoSegmentInlineMentions(
  nodeId: string,
  blocks: NonNullable<CanvasDocument['nodes'][number]['data']['promptDocument']>['blocks'],
): void {
  const fixedEntitiesByLabel = new Map<string, Set<string>>();
  let inFixedAssets = false;
  let headerEnded = false;
  let atLineStart = true;

  let bodyStartBlockIdx = -1;
  let bodyStartCharIdx = -1;
  for (let bi = 0; bi < blocks.length; bi += 1) {
    const block = blocks[bi]!;
    if (block.type === 'mention') {
      if (block.mediaType !== 'text' && !block.placeholder && inFixedAssets && !headerEnded) {
        const label = block.label.trim();
        const role = block.semanticRole?.trim() ?? '';
        if (label.length >= 2 && !label.includes('占位图') && !role.includes('占位图')) {
          let ids = fixedEntitiesByLabel.get(label);
          if (!ids) {
            ids = new Set();
            fixedEntitiesByLabel.set(label, ids);
          }
          ids.add(block.assetId);
        }
      }
      atLineStart = false;
      continue;
    }

    const lines = block.text.split('\n');
    let offset = 0;
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? '';
      const trimmed = line.trimStart();
      const isLineStart = i > 0 || atLineStart;

      if (!headerEnded) {
        if (line.includes('【固定资产】')) inFixedAssets = true;
        if (line.includes('【视频生成风格类型】')) headerEnded = true;
      }

      if (isLineStart && TIMESTAMP_SEGMENT_LINE_RE.test(trimmed)) {
        headerEnded = true;
        bodyStartBlockIdx = bi;
        bodyStartCharIdx = offset;
        break;
      }
      offset += line.length + 1;
    }
    if (bodyStartBlockIdx !== -1) break;
    if (block.text.length > 0) atLineStart = block.text.endsWith('\n');
  }

  if (fixedEntitiesByLabel.size === 0 || bodyStartBlockIdx === -1) return;

  const sortedLabels = [...fixedEntitiesByLabel.keys()].sort((a, b) => b.length - a.length);
  let currentHeader = '';
  let inDialogueQuote = false;
  let prevMentionAssetId: string | null = null;
  let bodyAtLineStart = true;

  for (let bi = bodyStartBlockIdx; bi < blocks.length; bi += 1) {
    const block = blocks[bi]!;
    if (block.type === 'mention') {
      prevMentionAssetId = block.mediaType !== 'text' && !block.placeholder ? block.assetId : null;
      bodyAtLineStart = false;
      continue;
    }

    const startOffset = bi === bodyStartBlockIdx ? bodyStartCharIdx : 0;
    const text = startOffset > 0 ? block.text.slice(startOffset) : block.text;
    const blockPrecededByMention = startOffset === 0 ? prevMentionAssetId : null;
    prevMentionAssetId = null;

    let pos = 0;
    let lineStart = startOffset > 0 ? true : bodyAtLineStart;
    while (pos < text.length) {
      if (lineStart) {
        const lineEnd = text.indexOf('\n', pos);
        const line = (lineEnd === -1 ? text.slice(pos) : text.slice(pos, lineEnd)).trimStart();
        const segMatch = TIMESTAMP_SEGMENT_LINE_RE.exec(line);
        if (segMatch) currentHeader = segMatch[1]!;
      }

      const ch = text[pos]!;
      if (ch === '\n') {
        lineStart = true;
        pos += 1;
        continue;
      }
      if (ch === '「') {
        inDialogueQuote = true;
        lineStart = false;
        pos += 1;
        continue;
      }
      if (ch === '」') {
        inDialogueQuote = false;
        lineStart = false;
        pos += 1;
        continue;
      }

      if (!inDialogueQuote) {
        let matchedLabel: string | null = null;
        for (const label of sortedLabels) {
          if (text.startsWith(label, pos)) {
            matchedLabel = label;
            break;
          }
        }
        if (matchedLabel) {
          const validIds = fixedEntitiesByLabel.get(matchedLabel)!;
          const directlyMentioned =
            blockPrecededByMention !== null &&
            validIds.has(blockPrecededByMention) &&
            (pos === 0 || (pos === 1 && text[0] === ' '));
          if (!directlyMentioned) {
            const loc = currentHeader ? `时间段「${currentHeader}」` : '正文';
            throw new CanvasOperationError(
              'invalid_operation',
              `视频节点 ${nodeId} 的${loc}出现了未引用的已绑定固定资产名称「${matchedLabel}」；时间段正文中对白引号「…」之外每一次出现已绑定固定资产名称（含同段重复出现、说话人标注、【连续性】与声音行，不含人物占位图），都必须紧贴前置对应的「inline mention＋一个空格＋原名」`,
            );
          }
          lineStart = false;
          pos += matchedLabel.length;
          continue;
        }
      }

      lineStart = false;
      pos += 1;
    }

    if (text.length > 0) bodyAtLineStart = text.endsWith('\n');
  }
}

/** 校验本次修改提示词或入边的视频节点：所有非文本媒体 mention 均须有对应的有效来源入边（直连已成功生成的原节点或已有固定 source 节点均可）。 */
async function validateVideoMentionEdges(
  previous: CanvasDocument,
  next: CanvasDocument,
  projectId: string,
  runService: Pick<RunService, 'listByProject'>,
): Promise<void> {
  const previousNodes = new Map(previous.nodes.map((node) => [node.id, node]));
  const nextNodes = new Map(next.nodes.map((node) => [node.id, node]));
  let latestRuns: Map<string, Awaited<ReturnType<RunService['listByProject']>>[number]> | undefined;

  for (const node of next.nodes) {
    if (node.type !== 'video' || node.data.mode !== 'generate') continue;
    const prevNode = previousNodes.get(node.id);
    const promptChanged =
      JSON.stringify(prevNode?.data.promptDocument ?? null) !==
        JSON.stringify(node.data.promptDocument ?? null) ||
      (prevNode?.data.prompt ?? '') !== (node.data.prompt ?? '');
    const incomingChanged =
      videoIncomingBindingSignature(previous, node.id) !==
      videoIncomingBindingSignature(next, node.id);
    if (!promptChanged && !incomingChanged) continue;

    if (promptChanged) {
      const timelineText = node.data.promptDocument?.blocks
        ? node.data.promptDocument.blocks
            .map((block) => (block.type === 'text' ? block.text : ''))
            .join('')
        : (node.data.prompt ?? '');
      validateVideoSegmentTimeline(
        node.id,
        timelineText,
        parsePositiveDurationSeconds(node.data.parameters?.duration),
      );
    }

    const mediaMentions = (node.data.promptDocument?.blocks ?? []).filter(
      (block): block is PromptMention =>
        block.type === 'mention' && block.mediaType !== 'text' && !block.placeholder,
    );
    if (mediaMentions.length === 0) continue;

    const incomingSources = next.edges
      .filter((edge) => edge.targetNodeId === node.id)
      .map((edge) => nextNodes.get(edge.sourceNodeId))
      .filter((source): source is CanvasDocument['nodes'][number] =>
        Boolean(source && source.data.enabled !== false),
      );

    if (
      latestRuns === undefined &&
      incomingSources.some((source) => source.data.mode === 'generate' && !source.data.manualOutput)
    ) {
      latestRuns = latestRunsByTargetNode(await runService.listByProject(projectId), projectId);
    }

    const linkedSources: Array<{ assetId: string; version?: number }> = [];
    for (const source of incomingSources) {
      if (source.data.mode === 'source' && source.data.assetId) {
        linkedSources.push({
          assetId: source.data.assetId,
          version: parsePinnedAssetVersion(source.data.contentUrl),
        });
      } else if (source.data.mode === 'generate' && !source.data.manualOutput) {
        const latest = latestRuns?.get(source.id);
        const output = latest?.status === 'succeeded' ? latest.result?.asset : undefined;
        if (output?.assetId) {
          linkedSources.push({
            assetId: output.assetId,
            version: output.version,
          });
        }
      }
    }

    for (const mention of mediaMentions) {
      const matched = linkedSources.some(
        (source) =>
          source.assetId === mention.assetId &&
          (mention.assetVersion === undefined ||
            source.version === undefined ||
            source.version === mention.assetVersion),
      );
      if (!matched) {
        const versionTag = mention.assetVersion === undefined ? '' : `@${mention.assetVersion}`;
        throw new CanvasOperationError(
          'invalid_operation',
          `视频节点 ${node.id} 的提示词引用了「${mention.label}」（${mention.assetId}${versionTag}），但缺少对应的有效来源入边或版本不匹配；请通过 connect_nodes / replace_edge 直接连接已成功生成的原图片节点（或已有固定 source 节点），不要另建重复的 mode=source 节点，或同步移除无效引用`,
        );
      }
    }

    if (promptChanged && node.data.promptDocument?.blocks) {
      validateVideoSegmentInlineMentions(node.id, node.data.promptDocument.blocks);
    }
  }
}

/** 注册项目连接与共用画布操作 API；连接默认长期有效，显式限时连接受当前登录授权期限约束。 */
export function registerCanvasAgentRoutes(app: FastifyInstance, options: Options): void {
  const { projectStore, assetStore, access } = options;
  const localConnections = access ? new LocalAgentConnections(app, access) : undefined;
  app.addHook('preClose', async () => localConnections?.close());
  const mcpPath = (projectId: string) => `/v1/projects/${encodeURIComponent(projectId)}/mcp`;
  const scopeOf = (request: FastifyRequest) => ({
    ownerId: options.principals.get(request)?.userId,
  });
  const projectExists = async (
    request: FastifyRequest<{ Params: ProjectParams }>,
    reply: FastifyReply,
  ) => {
    if (!(await projectStore.get(request.params.projectId, scopeOf(request)))) {
      reply.code(404).send({ error: 'project not found' });
      return false;
    }
    return true;
  };
  const requireSession = async (
    request: FastifyRequest<{ Params: ProjectParams }>,
    reply: FastifyReply,
  ) => {
    const session = options.sessions.get(request);
    if (!access || !session) {
      reply.code(401).send({ code: 'session_required', error: '请登录后创建或管理 Agent 连接' });
      return undefined;
    }
    return (await projectExists(request, reply)) ? session : undefined;
  };

  app.get<{ Params: ProjectParams }>(
    '/v1/projects/:projectId/agent-url-connections',
    async (request, reply) => {
      const session = await requireSession(request, reply);
      if (!session) return;
      return reply.header('cache-control', 'no-store').send({
        available: true,
        connections: await options.urlConnections!.list(session.user.id, request.params.projectId),
      });
    },
  );
  app.post<{ Params: ProjectParams }>(
    '/v1/projects/:projectId/agent-url-connections',
    async (request, reply) => {
      const session = await requireSession(request, reply);
      if (!session) return;
      reply.header('cache-control', 'no-store');
      const parsed = connectionSchema.safeParse(request.body);
      if (!parsed.success)
        return reply.code(400).send({ code: 'invalid_input', error: '连接权限或有效期无效' });
      try {
        const connection = await options.urlConnections!.create({
          ...parsed.data,
          userId: session.user.id,
          projectId: request.params.projectId,
          authorizedUntil: session.session.absoluteExpiresAt ?? session.session.expiresAt,
        });
        return reply.code(201).send({ connection });
      } catch (error) {
        if (error instanceof AgentAccessConnectionLimitError)
          return reply.code(409).send({
            code: 'connection_limit',
            error: 'Agent 连接数量已达上限，请先撤销不用的连接',
          });
        request.log.warn({ code: 'agent_url_create_failed' }, '创建 Agent 连接地址失败');
        return reply.code(503).send({
          code: 'agent_connection_unavailable',
          error: '无法创建 Agent 连接地址，请稍后重试',
        });
      }
    },
  );
  app.delete<{ Params: ProjectParams & { connectionId: string } }>(
    '/v1/projects/:projectId/agent-url-connections/:connectionId',
    async (request, reply) => {
      const session = await requireSession(request, reply);
      if (!session) return;
      reply.header('cache-control', 'no-store');
      if (
        !z.string().uuid().safeParse(request.params.connectionId).success ||
        !(await options.urlConnections!.revoke(
          session.user.id,
          request.params.projectId,
          request.params.connectionId,
        ))
      )
        return reply.code(404).send({ error: 'connection not found' });
      return reply.code(204).send();
    },
  );

  app.get<{ Params: ProjectParams }>(
    '/v1/projects/:projectId/local-agent-connections',
    async (request, reply) => {
      const session = await requireSession(request, reply);
      if (!session) return;
      reply.header('cache-control', 'no-store');
      const availability = localAgentAvailability(app, request);
      return {
        ...availability,
        connections: availability.available
          ? await localConnections!.list(session.user.id, request.params.projectId)
          : [],
      };
    },
  );
  app.post<{ Params: ProjectParams }>(
    '/v1/projects/:projectId/local-agent-connections',
    async (request, reply) => {
      const session = await requireSession(request, reply);
      if (!session) return;
      reply.header('cache-control', 'no-store');
      const availability = localAgentAvailability(app, request);
      if (!availability.available)
        return reply
          .code(403)
          .send({ code: 'local_connection_unavailable', error: availability.reason });
      const parsed = connectionSchema.safeParse(request.body);
      if (!parsed.success)
        return reply.code(400).send({ code: 'invalid_input', error: '连接权限或有效期无效' });
      await localConnections!.list(session.user.id, request.params.projectId);
      if ((await access!.list(session.user.id, request.params.projectId)).length >= 20)
        return reply.code(409).send({
          code: 'connection_limit',
          error: '当前项目最多保留20个有效连接，请先撤销不用的连接',
        });
      try {
        const connection = await localConnections!.create({
          ...parsed.data,
          userId: session.user.id,
          projectId: request.params.projectId,
          authorizedUntil: session.session.absoluteExpiresAt ?? session.session.expiresAt,
        });
        return reply.code(201).send({ connection });
      } catch (error) {
        if (
          error instanceof LocalAgentConnectionLimitError ||
          error instanceof AgentAccessConnectionLimitError
        )
          return reply
            .code(409)
            .send({ code: 'connection_limit', error: '本地连接数量已达上限，请先撤销不用的连接' });
        request.log.warn({ code: 'local_mcp_create_failed' }, '创建本地 Agent 连接失败');
        return reply.code(503).send({
          code: 'local_connection_unavailable',
          error: '无法启动本机 MCP 服务，请稍后重试',
        });
      }
    },
  );
  app.delete<{ Params: ProjectParams & { connectionId: string } }>(
    '/v1/projects/:projectId/local-agent-connections/:connectionId',
    async (request, reply) => {
      const session = await requireSession(request, reply);
      if (!session) return;
      reply.header('cache-control', 'no-store');
      const availability = localAgentAvailability(app, request);
      if (!availability.available)
        return reply
          .code(403)
          .send({ code: 'local_connection_unavailable', error: availability.reason });
      if (
        !z.string().uuid().safeParse(request.params.connectionId).success ||
        !(await localConnections!.revoke(
          session.user.id,
          request.params.projectId,
          request.params.connectionId,
        ))
      )
        return reply.code(404).send({ error: 'connection not found' });
      return reply.code(204).send();
    },
  );

  app.get<{ Params: ProjectParams }>(
    '/v1/projects/:projectId/agent-connections',
    async (request, reply) => {
      const session = await requireSession(request, reply);
      if (!session) return;
      reply.header('cache-control', 'no-store');
      return {
        connections: await access!.list(session.user.id, request.params.projectId),
        mcpPath: mcpPath(request.params.projectId),
      };
    },
  );
  app.post<{ Params: ProjectParams }>(
    '/v1/projects/:projectId/agent-connections',
    async (request, reply) => {
      const session = await requireSession(request, reply);
      if (!session) return;
      const parsed = connectionSchema.safeParse(request.body);
      if (!parsed.success)
        return reply.code(400).send({ code: 'invalid_input', error: '连接权限或有效期无效' });
      if ((await access!.list(session.user.id, request.params.projectId)).length >= 20)
        return reply.code(409).send({
          code: 'connection_limit',
          error: '当前项目最多保留20个有效连接，请先撤销不用的连接',
        });
      const result = await access!.issue({
        ...parsed.data,
        userId: session.user.id,
        projectId: request.params.projectId,
        authorizedUntil: session.session.absoluteExpiresAt ?? session.session.expiresAt,
      });
      return reply
        .header('cache-control', 'no-store')
        .code(201)
        .send({ ...result, mcpPath: mcpPath(request.params.projectId) });
    },
  );
  app.delete<{ Params: ProjectParams & { connectionId: string } }>(
    '/v1/projects/:projectId/agent-connections/:connectionId',
    async (request, reply) => {
      const session = await requireSession(request, reply);
      if (!session) return;
      if (
        !z.string().uuid().safeParse(request.params.connectionId).success ||
        !(await access!.revoke(
          session.user.id,
          request.params.projectId,
          request.params.connectionId,
        ))
      )
        return reply.code(404).send({ error: 'connection not found' });
      return reply.code(204).send();
    },
  );

  app.get<{ Params: ProjectParams }>(
    '/v1/projects/:projectId/agent-assets',
    async (request, reply) => {
      const { projectId } = request.params;
      const canvas = await projectStore.getCanvas(projectId, scopeOf(request));
      if (!canvas) return reply.code(404).send({ error: 'project not found' });
      const parsed = z
        .object({
          page: z.coerce.number().int().min(1).default(1),
          pageSize: z.coerce.number().int().min(1).max(50).default(20),
        })
        .strict()
        .safeParse(request.query);
      if (!parsed.success) return reply.code(400).send({ error: 'invalid asset query' });
      const latestRuns = latestRunsByTargetNode(
        canvas.nodes.some((node) => !isRunAssetSource(node))
          ? await options.runService.listByProject(projectId)
          : [],
        projectId,
      );
      const bindings = new Map<
        string,
        Array<{ nodeId: string; label: string; version?: number }>
      >();
      for (const node of canvas.nodes) {
        const run = latestRuns.get(node.id);
        const output = !isRunAssetSource(node) && run ? run.result?.asset : undefined;
        if (!isRunAssetSource(node) && run && (run.status !== 'succeeded' || !output)) continue;
        const assetId = output?.assetId ?? node.data.assetId;
        if (!assetId) continue;
        const prefix = `/v1/assets/${encodeURIComponent(assetId)}/versions/`;
        const match = node.data.contentUrl?.startsWith(prefix)
          ? /^([1-9]\d*)\/content$/.exec(node.data.contentUrl.slice(prefix.length))
          : null;
        const version = output?.version ?? (match ? Number(match[1]) : undefined);
        const nodes = bindings.get(assetId) ?? [];
        nodes.push({ nodeId: node.id, label: node.data.label, version });
        bindings.set(assetId, nodes);
      }
      // 只按画布中实际输出的 ID 定点读元数据；不枚举侧栏项目资源或个人资源库。
      const read = assetStore.getMetadata?.bind(assetStore) ?? assetStore.get.bind(assetStore);
      const candidates = await Promise.all(
        [...bindings].map(async ([assetId, nodes]) => {
          const ownerId = scopeOf(request).ownerId;
          let scope: { projectId: string | null; ownerId?: string } = { projectId };
          let asset = await read(assetId, scope);
          if (!asset && ownerId) {
            scope = { projectId: null, ownerId };
            asset = await read(assetId, scope);
          }
          if (!asset || asset.status !== 'ready') return null;
          const versions = await assetStore.listVersions(assetId, scope);
          const latestVersion = versions.reduce(
            (latest, entry) => Math.max(latest, entry.version),
            0,
          );
          const boundNodes = nodes
            .map((node) => ({ ...node, version: node.version ?? latestVersion }))
            .filter((node) => versions.some((entry) => entry.version === node.version));
          if (boundNodes.length === 0) return null;
          const boundVersions = new Set(boundNodes.map((node) => node.version));
          return {
            id: asset.id,
            name: asset.name,
            mediaType: asset.mediaType,
            mimeType: asset.mimeType,
            nodes: boundNodes,
            versions: versions
              .filter((version) => boundVersions.has(version.version))
              .map((version) => ({
                version: version.version,
                sizeBytes: version.sizeBytes,
                contentUrl: `/v1/assets/${encodeURIComponent(asset.id)}/versions/${version.version}/content`,
              })),
          };
        }),
      );
      const results = candidates.filter((asset) => asset !== null);
      const offset = (parsed.data.page - 1) * parsed.data.pageSize;
      return {
        assets: results.slice(offset, offset + parsed.data.pageSize),
        ...parsed.data,
        hasMore: offset + parsed.data.pageSize < results.length,
      };
    },
  );

  app.post<{ Params: ProjectParams }>(
    '/v1/projects/:projectId/canvas/operations',
    async (request, reply) => {
      const { projectId } = request.params;
      const scope = scopeOf(request);
      const canvas = await projectStore.getCanvas(projectId, scope);
      if (!canvas) return reply.code(404).send({ error: 'project not found' });
      try {
        const batch = canvasOperationsSchema.safeParse(request.body);
        if (!batch.success)
          return reply.code(400).send({ code: 'invalid_operation', error: '画布操作参数无效' });
        const next = applyCanvasOperations(canvas, batch.data);
        const oldNodes = new Map(canvas.nodes.map((node) => [node.id, node.data]));
        const oldEdges = new Set(canvas.edges.map(edgeBindingKey));
        const reboundSourceIds = new Set(
          next.edges
            .filter((edge) => !oldEdges.has(edgeBindingKey(edge)))
            .map((edge) => edge.sourceNodeId),
        );
        const mentions = new Map<string, PromptMention[]>();
        const read = assetStore.getMetadata?.bind(assetStore) ?? assetStore.get.bind(assetStore);
        const verified = new Map<
          string,
          {
            asset: NonNullable<Awaited<ReturnType<typeof read>>>;
            scope: { projectId: string | null; ownerId?: string };
          }
        >();
        let existing: Set<string> | undefined;
        // 项目资源优先按 ID 查；个人素材只能沿用已绑定至当前画布的资源。
        const verifyAsset = async (assetId: string) => {
          const cached = verified.get(assetId);
          if (cached) return cached;
          let assetScope: { projectId: string | null; ownerId?: string } = { projectId };
          let asset = await read(assetId, assetScope);
          if (!asset && scope.ownerId && (existing ??= referencedAssetIds(canvas)).has(assetId)) {
            assetScope = { projectId: null, ownerId: scope.ownerId };
            asset = await read(assetId, assetScope);
          }
          if (!asset || asset.status === 'archived')
            throw new ProjectStoreError('invalid_asset', '素材不属于当前项目或已不可用');
          const result = { asset, scope: assetScope };
          verified.set(assetId, result);
          return result;
        };
        for (const node of next.nodes) {
          const data = node.data;
          const old = oldNodes.get(node.id);
          const changed = !isSameCanvasAssetBinding(old, data);
          if (data.assetId && (changed || reboundSourceIds.has(node.id))) {
            const { asset, scope: assetScope } = await verifyAsset(data.assetId);
            const match = /\/versions\/(\d+)\/content$/.exec(data.contentUrl ?? '');
            const versions = await assetStore.listVersions(data.assetId, assetScope);
            if (
              !(match
                ? versions.some((entry) => entry.version === Number(match[1]))
                : !changed && versions.length > 0)
            )
              throw new ProjectStoreError('invalid_asset', '素材版本不存在，请重新读取可用素材');
            if (asset.mediaType !== data.mediaType)
              throw new ProjectStoreError('invalid_asset', '素材类型与节点不一致');
            if (changed) node.data = { ...data, mimeType: asset.mimeType };
          }
          const editSource = data.imageEditSource;
          const oldEdit = old?.imageEditSource;
          if (
            editSource &&
            (oldEdit?.assetId !== editSource.assetId ||
              oldEdit.version !== editSource.version ||
              oldEdit.sourceNodeId !== editSource.sourceNodeId ||
              oldEdit.sourceKind !== editSource.sourceKind)
          ) {
            const { asset, scope: assetScope } = await verifyAsset(editSource.assetId);
            if (asset.mediaType !== 'image')
              throw new ProjectStoreError('invalid_asset', '图片编辑来源必须为图片');
            const versions = await assetStore.listVersions(editSource.assetId, assetScope);
            if (
              !versions.some(
                (entry) => editSource.version === undefined || entry.version === editSource.version,
              )
            )
              throw new ProjectStoreError('invalid_asset', '素材版本不存在，请重新读取可用素材');
          }
          const bindings = newPromptBindings(old, data);
          if (bindings.length > 0) {
            for (const binding of bindings) await verifyAsset(binding.assetId);
            mentions.set(node.id, bindings);
          }
        }
        if (mentions.size > 0)
          await options.validateMentions(next, mentions, projectId, scope.ownerId, request.id);
        await validateVideoMentionEdges(canvas, next, projectId, options.runService);
        return {
          canvas: await projectStore.updateCanvas(projectId, next, scope, undefined, {
            assetValidation: 'changed',
          }),
        };
      } catch (error) {
        if (error instanceof CanvasOperationError || error instanceof ProjectStoreError)
          return reply
            .code(error.code === 'revision_conflict' ? 409 : error.code === 'not_found' ? 404 : 400)
            .send({
              code: error.code,
              error: error.message,
              ...(error.revision === undefined ? {} : { revision: error.revision }),
            });
        throw error;
      }
    },
  );

  app.post<{ Params: ProjectParams & { assetId: string; version: string } }>(
    '/v1/projects/:projectId/agent-assets/:assetId/versions/:version/share',
    async (request, reply) => {
      reply.header('cache-control', 'no-store');
      if (!(await projectExists(request, reply))) return;
      const ownerId = scopeOf(request).ownerId;
      if (!ownerId)
        return reply.code(403).send({ code: 'user_authentication_required', error: '请先登录' });
      if (!assetShareRequestSchema.safeParse(request.body ?? {}).success)
        return reply.code(400).send({ code: 'invalid_arguments', error: '分享参数无效' });
      const { projectId, assetId, version: rawVersion } = request.params;
      if (
        !/^\d+$/.test(rawVersion) ||
        !Number.isSafeInteger(Number(rawVersion)) ||
        Number(rawVersion) < 1
      )
        return reply.code(400).send({ code: 'invalid_asset_version', error: '素材版本无效' });
      const read = assetStore.getMetadata?.bind(assetStore) ?? assetStore.get.bind(assetStore);
      let scope: { projectId: string | null; ownerId: string } = { projectId, ownerId };
      let asset = await read(assetId, scope);
      if (!asset) {
        const canvas = await projectStore.getCanvas(projectId, scopeOf(request));
        if (canvas && referencedAssetIds(canvas).has(assetId)) {
          scope = { ownerId, projectId: null };
          asset = await read(assetId, scope);
        }
      }
      if (!asset || asset.status !== 'ready')
        return reply
          .code(404)
          .send({ code: 'asset_not_found', error: '素材不可用或不属于当前项目' });
      const version = (await assetStore.listVersions(assetId, scope)).find(
        (entry) => entry.version === Number(rawVersion),
      );
      const exists =
        version &&
        (assetStore.hasContent
          ? await assetStore.hasContent(assetId, { version: version.version }, scope)
          : Boolean(await assetStore.getVersionContent(assetId, version.version, scope)));
      if (!version || !exists)
        return reply
          .code(404)
          .send({ code: 'asset_version_not_found', error: '素材固定版本不可用' });
      const share = createAssetShareLink(
        { assetId, ownerId, version: version.version },
        options.assetSharing ?? {},
      );
      if (!share)
        return reply.code(503).send({
          code: 'asset_sharing_unavailable',
          error: '请检查分享密钥和 CANVAS_WEB_URL 部署地址配置',
        });
      return {
        assetId,
        version: share.version,
        mediaType: asset.mediaType,
        mimeType: asset.mimeType,
        sizeBytes: version.sizeBytes,
        url: share.url,
        expiresAt: share.expiresAt,
      };
    },
  );

  app.get<{
    Params: ProjectParams & { assetId: string; version: string };
    Querystring: { variant?: string };
  }>(
    '/v1/projects/:projectId/agent-assets/:assetId/versions/:version/image',
    async (request, reply) => {
      if (!(await projectExists(request, reply))) return;
      if (
        request.query.variant !== undefined &&
        !['preview', 'original'].includes(request.query.variant)
      )
        return reply.code(400).send({ code: 'invalid_image_variant', error: '图片读取类型无效' });
      const { projectId, assetId, version: rawVersion } = request.params;
      if (
        !/^\d+$/.test(rawVersion) ||
        !Number.isSafeInteger(Number(rawVersion)) ||
        Number(rawVersion) < 1
      )
        return reply.code(400).send({ error: 'invalid asset version' });
      const read = assetStore.getMetadata?.bind(assetStore) ?? assetStore.get.bind(assetStore);
      let scope: { projectId: string | null; ownerId?: string } = { projectId };
      let asset = await read(assetId, scope);
      if (!asset) {
        const canvas = await projectStore.getCanvas(projectId, scopeOf(request));
        const ownerId = scopeOf(request).ownerId;
        if (ownerId && canvas && referencedAssetIds(canvas).has(assetId)) {
          scope = { ownerId, projectId: null };
          asset = await read(assetId, scope);
        }
      }
      if (!asset || asset.status === 'archived')
        return reply.code(404).send({ error: 'image not found' });
      if (
        asset.mediaType !== 'image' ||
        !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(asset.mimeType)
      )
        return reply.code(400).send({ code: 'unsupported_image', error: '此素材不能作为图片读取' });
      const versions = await assetStore.listVersions(assetId, scope);
      const version = versions.find((entry) => entry.version === Number(rawVersion));
      if (!version) return reply.code(404).send({ error: 'image version not found' });
      // 体积上限只决定返回原图还是缩略图预览，不再以 413 拒绝读取。
      if (request.query.variant === 'original' || version.sizeBytes <= agentImageReadLimitBytes()) {
        const content = await assetStore.getVersionContent(assetId, version.version, scope);
        if (!content) return reply.code(404).send({ error: 'image version not found' });
        return reply.header('cache-control', 'no-store').send({
          image: {
            data: content.toString('base64'),
            mimeType: asset.mimeType,
            ...(request.query.variant === 'original'
              ? {
                  sourceSizeBytes: content.byteLength,
                  sourceSha256: createHash('sha256').update(content).digest('hex'),
                }
              : {}),
          },
        });
      }
      // 已持久化的缩略图可直接复用；缺失时按需生成，避免为一次预览下载整张原图。
      // 无版本衍生图只在唯一 V1 时可用；不能用最新缩略图冒充指定历史版本。
      let storedThumbnail =
        versions.length === 1 && version.version === 1
          ? await assetStore.getDerivative(assetId, 'thumbnail', scope).catch(() => undefined)
          : undefined;
      if (storedThumbnail) {
        const currentVersions = await assetStore.listVersions(assetId, scope);
        if (currentVersions.length !== 1 || currentVersions[0]?.version !== 1)
          storedThumbnail = undefined;
      }
      if (storedThumbnail && storedThumbnail.content.byteLength > 0)
        return reply.header('cache-control', 'no-store').send({
          image: {
            data: storedThumbnail.content.toString('base64'),
            mimeType: storedThumbnail.mimeType,
            derivative: 'thumbnail',
          },
        });
      const generatedThumbnail = options.thumbnails
        ? await options.thumbnails
            .get({ assetId, scope, version: version.version })
            .catch(() => undefined)
        : undefined;
      if (generatedThumbnail && generatedThumbnail.content.byteLength > 0)
        return reply.header('cache-control', 'no-store').send({
          image: {
            data: generatedThumbnail.content.toString('base64'),
            mimeType: generatedThumbnail.mimeType,
            derivative: 'thumbnail',
          },
        });
      const content = await assetStore.getVersionContent(assetId, version.version, scope);
      if (!content) return reply.code(404).send({ error: 'image version not found' });
      return reply
        .header('cache-control', 'no-store')
        .send({ image: { data: content.toString('base64'), mimeType: asset.mimeType } });
    },
  );

  registerCanvasMcp(app, {
    tools: canvasAgentTools(),
    execute: async (request, name, args) => {
      const projectId = (request.params as ProjectParams).projectId;
      if (!options.sessions.has(request) || !(await projectStore.get(projectId, scopeOf(request))))
        throw new CanvasMcpToolError(403, 'project_access_denied', '当前连接无法访问此项目');
      return executeCanvasTool(name, args, {
        projectId,
        readBaselineVersion: async (assetId, version) => {
          const scope = { projectId };
          const asset = await assetStore.getMetadata?.(assetId, scope);
          if (asset?.status !== 'ready' || asset.mediaType !== 'image') return undefined;
          const pinned = (await assetStore.listVersions(assetId, scope)).find(
            (entry) => entry.version === version,
          );
          return (
            pinned && {
              assetId: asset.id,
              mediaType: asset.mediaType,
              version: pinned.version,
              sizeBytes: pinned.sizeBytes,
            }
          );
        },
        invoke: async (method, url, payload) => {
          // 固定内部路由仍经过完整认证、账户状态、限流、模型权限和提交校验。
          const result = await app.inject({
            method,
            url,
            headers: {
              authorization: request.headers.authorization!,
              ...(payload === undefined ? {} : { 'content-type': 'application/json' }),
            },
            ...(payload === undefined ? {} : { payload: JSON.stringify(payload) }),
          });
          const body = result.json<Record<string, unknown>>();
          if (result.statusCode >= 400)
            throw new CanvasMcpToolError(
              result.statusCode,
              typeof body.code === 'string' ? body.code : 'canvas_request_failed',
              result.statusCode === 503 &&
                body.code === 'upstream_unavailable' &&
                typeof body.error === 'string'
                ? body.error
                : result.statusCode >= 500
                  ? '画布服务暂不可用，请稍后重试'
                  : typeof body.error === 'string'
                    ? body.error
                    : '画布操作失败',
              typeof body.revision === 'number' ? { revision: body.revision } : undefined,
            );
          return body;
        },
      });
    },
  });
}
