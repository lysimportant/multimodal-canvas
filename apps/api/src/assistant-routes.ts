import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  ASSISTANT_SKILL_TEXT_LIMIT,
  assistantInstructionSettingsSchema,
  assistantTurnRequestFingerprintMaterial,
  canvasAssistantRequestIdSchema,
  canvasAssistantTurnRequestSchema,
  type CanvasAssistantStreamEvent,
  type CanvasDocument,
} from '@multimodal-canvas/domain';
import type { StreamFn } from '@earendil-works/pi-agent-core';
import type { AuthPrincipal } from './auth';
import type { AuthenticatedSession } from './auth-service';
import type { AssetStore } from './assets';
import type { ProjectStore } from './projects';
import type { PromptSkillStore } from './prompt-skill-store';
import type { AssistantInstructionStore } from './assistant-instruction-store';
import { NewApiAccountError } from './newapi-account-client';
import {
  AssistantNetworkError,
  AssistantNetworkService,
  MemoryAssistantNetworkAccessStore,
  type AssistantNetworkAccessStore,
} from './assistant-network';
import type { AiSettingsStoreLike } from './settings';
import {
  AssistantUpstreamError,
  createNewApiAssistantModel,
  createNewApiChatStreamFn,
  fetchNewApiCanvasReceipt,
  resolveAssistantModelTarget,
  type ResolvedAssistantModelTarget,
} from './assistant-newapi-adapter';
import { runCanvasAssistantTurn } from './assistant-pi-runner';
import {
  AssistantTurnStoreUnavailableError,
  toPublicAssistantTurnStatus,
  type AssistantTurnStore,
} from './assistant-turn-store';
import { CanvasMcpToolError } from './canvas-mcp';

type ProjectParams = { projectId: string };
type TurnParams = { projectId: string; turnId: string };
type ReceiptParams = { projectId: string; requestId: string };

export type CanvasAssistantStreamFnFactory = (input: {
  target: ResolvedAssistantModelTarget;
  onStepResponse: (info: { step: number; status: number; requestId?: string }) => void;
}) => StreamFn;

export type CanvasAssistantRouteOptions = {
  enabled?: boolean;
  instructionStore: AssistantInstructionStore;
  networkAccessStore?: AssistantNetworkAccessStore;
  networkService?: AssistantNetworkService;
  turnStore: AssistantTurnStore;
  projectStore: ProjectStore;
  assetStore: AssetStore;
  promptSkillStore: PromptSkillStore;
  settingsStore: AiSettingsStoreLike;
  principals: WeakMap<object, AuthPrincipal>;
  sessions: WeakMap<object, AuthenticatedSession>;
  requireSession?: boolean;
  maxSteps?: number;
  turnTimeoutMs?: number;
  fetchImpl?: typeof globalThis.fetch;
  streamFnFactory?: CanvasAssistantStreamFnFactory;
};

function sendAssistantError(reply: FastifyReply, status: number, code: string, error: string) {
  return reply.header('cache-control', 'no-store').code(status).send({ code, error });
}

function sha256Hex(material: string): string {
  return createHash('sha256').update(material, 'utf8').digest('hex');
}

/**
 * 注册项目级画布内置助手路由：
 * - POST /v1/projects/:projectId/assistant/turns（NDJSON 流式）
 * - GET  /v1/projects/:projectId/assistant/turns/:turnId（只读状态恢复）
 * - GET  /v1/projects/:projectId/assistant/receipts/:requestId（只读回执代查）
 */
export function registerCanvasAssistantRoutes(
  app: FastifyInstance,
  options: CanvasAssistantRouteOptions,
): void {
  const isEnabled = () => options.enabled ?? process.env.CANVAS_ASSISTANT_ENABLED !== 'false';
  const networkAccessStore = options.networkAccessStore ?? new MemoryAssistantNetworkAccessStore();
  const networkService =
    options.networkService ?? new AssistantNetworkService({ fetchImpl: options.fetchImpl });

  const networkUpdate = z
    .object({ enabled: z.boolean(), expectedRevision: z.number().int().nonnegative().safe() })
    .strict();
  const networkAccount = (request: FastifyRequest): string | undefined =>
    options.sessions.get(request)?.user.id ?? options.principals.get(request)?.userId;
  const networkError = (reply: FastifyReply, error: unknown) => {
    if (error instanceof AssistantNetworkError)
      return sendAssistantError(reply, error.status, error.code, error.message);
    return sendAssistantError(reply, 502, 'network_fetch_failed', '外部网络请求失败');
  };
  const networkSettingsError = (reply: FastifyReply, error: unknown) => {
    if (error instanceof NewApiAccountError && [401, 403, 409].includes(error.status)) {
      return sendAssistantError(reply, error.status, error.code, error.message);
    }
    return sendAssistantError(reply, 503, 'network_unavailable', 'network settings unavailable');
  };

  app.route({
    method: ['GET', 'PATCH'],
    url: '/v1/assistant/network',
    handler: async (request, reply) => {
      reply.header('cache-control', 'private, no-store');
      const accountId = networkAccount(request);
      if (!accountId) return sendAssistantError(reply, 401, 'authentication_required', '请先登录');
      if (!isEnabled())
        return sendAssistantError(reply, 503, 'upstream_unavailable', '画布助手功能当前已关闭');
      try {
        if (request.method === 'GET') return await networkAccessStore.get(accountId);
        const parsed = networkUpdate.safeParse(request.body);
        if (!parsed.success)
          return sendAssistantError(reply, 400, 'invalid_request', 'invalid network settings');
        const next = await networkAccessStore.save(accountId, parsed.data);
        if (!next)
          return sendAssistantError(
            reply,
            409,
            'network_conflict',
            'network settings changed elsewhere',
          );
        return next;
      } catch (error) {
        return networkSettingsError(reply, error);
      }
    },
  });

  const requireNetwork = async (request: FastifyRequest, reply: FastifyReply) => {
    if (!isEnabled()) {
      sendAssistantError(reply, 503, 'upstream_unavailable', '画布助手功能当前已关闭');
      return undefined;
    }
    const accountId = networkAccount(request);
    if (!accountId) {
      sendAssistantError(reply, 401, 'authentication_required', '请先登录');
      return undefined;
    }
    let settings;
    try {
      settings = await networkAccessStore.get(accountId);
    } catch (error) {
      networkSettingsError(reply, error);
      return undefined;
    }
    if (!settings.enabled) {
      sendAssistantError(reply, 403, 'network_disabled', '账号联网功能已关闭');
      return undefined;
    }
    return accountId;
  };

  app.post('/v1/assistant/network/search', async (request, reply) => {
    if (!(await requireNetwork(request, reply))) return;
    const parsed = z
      .object({ query: z.string(), limit: z.number().int().optional() })
      .strict()
      .safeParse(request.body);
    if (!parsed.success) return sendAssistantError(reply, 400, 'invalid_request', '搜索参数无效');
    try {
      return { results: await networkService.search(parsed.data.query, parsed.data.limit) };
    } catch (error) {
      return networkError(reply, error);
    }
  });

  app.post('/v1/assistant/network/fetch', async (request, reply) => {
    if (!(await requireNetwork(request, reply))) return;
    const parsed = z.object({ url: z.string() }).strict().safeParse(request.body);
    if (!parsed.success) return sendAssistantError(reply, 400, 'invalid_request', '抓取参数无效');
    try {
      return await networkService.fetch(parsed.data.url);
    } catch (error) {
      return networkError(reply, error);
    }
  });

  const instructionUpdate = z
    .object({
      expectedAccountId: z.string().min(1),
      settings: assistantInstructionSettingsSchema,
    })
    .strict();
  const unavailable = (reply: FastifyReply) =>
    sendAssistantError(
      reply,
      503,
      'instructions_unavailable',
      '账号前置指令暂时不可用，请稍后重试',
    );

  app.route({
    method: ['GET', 'PATCH'],
    url: '/v1/assistant/instructions',
    handler: async (request, reply) => {
      reply.header('cache-control', 'private, no-store');
      const accountId = options.sessions.get(request)?.user.id;
      if (!accountId) return sendAssistantError(reply, 401, 'authentication_required', '请先登录');
      if (!isEnabled()) return unavailable(reply);
      try {
        if (request.method !== 'PATCH') {
          return { accountId, settings: await options.instructionStore.get(accountId) };
        }
        const parsed = instructionUpdate.safeParse(request.body);
        if (!parsed.success)
          return sendAssistantError(reply, 400, 'invalid_request', '请检查前置指令内容和版本');
        if (parsed.data.expectedAccountId !== accountId)
          return sendAssistantError(reply, 403, 'account_changed', '当前登录账号已变化');
        const settings = await options.instructionStore.save(accountId, parsed.data.settings);
        if (!settings)
          return sendAssistantError(
            reply,
            409,
            'instructions_conflict',
            '前置指令已在其他设备更新',
          );
        return { accountId, settings };
      } catch {
        return unavailable(reply);
      }
    },
  });

  const authenticateAndAuthorizeProject = async (
    request: FastifyRequest,
    reply: FastifyReply,
    projectId: string,
  ): Promise<{ accountId: string; scope: { ownerId: string } } | undefined> => {
    if (!isEnabled()) {
      await sendAssistantError(reply, 503, 'upstream_unavailable', '画布助手功能当前已关闭');
      return undefined;
    }
    const session = options.sessions.get(request);
    const principal = options.principals.get(request);
    if (options.requireSession && !session) {
      await sendAssistantError(reply, 401, 'authentication_required', '请先登录后使用画布助手');
      return undefined;
    }
    const accountId = session?.user.id ?? principal?.userId;
    if (!accountId) {
      await sendAssistantError(reply, 401, 'authentication_required', '请先登录后使用画布助手');
      return undefined;
    }
    const scope = { ownerId: accountId };
    const project = await options.projectStore.get(projectId, scope);
    if (!project) {
      await sendAssistantError(reply, 403, 'project_access_denied', '无权访问该项目或项目不存在');
      return undefined;
    }
    return { accountId, scope };
  };

  app.post<{ Params: ProjectParams }>(
    '/v1/projects/:projectId/assistant/turns',
    async (request, reply) => {
      const projectId = request.params.projectId;
      const auth = await authenticateAndAuthorizeProject(request, reply, projectId);
      if (!auth) return;

      const parsed = canvasAssistantTurnRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        return sendAssistantError(reply, 400, 'invalid_request', '助手请求参数不符合协议合同');
      }
      const turnRequest = parsed.data;
      // 旧客户端只在账号从未保存时使用内联指令。保存过的停用或清空同样以服务器为准。
      let personal;
      try {
        personal = await options.instructionStore.get(auth.accountId);
      } catch {
        return unavailable(reply);
      }
      let networkSettings;
      try {
        networkSettings = await networkAccessStore.get(auth.accountId);
      } catch {
        return sendAssistantError(reply, 503, 'network_unavailable', '联网设置暂时不可用');
      }
      const expected = turnRequest.context?.instructionsRevision;
      if (expected !== undefined && expected !== personal.revision)
        return sendAssistantError(
          reply,
          409,
          'instructions_conflict',
          '账号前置指令已更新，本轮未执行。',
        );
      const effectiveRequest =
        personal.revision === 0
          ? turnRequest
          : {
              ...turnRequest,
              context: {
                references: [],
                ...turnRequest.context,
                instructions: personal.enabled ? personal.content : undefined,
              },
            };

      // 服务端重查并复验全部显式引用，拒绝跨项目/缺失素材或伪造指令
      const contextLines: string[] = [];
      const selectedSkillIds = new Set<string>();
      const skillInstructions: string[] = [];
      let skillInstructionLength = 0;
      const canvasDoc = await options.projectStore.getCanvas(projectId, auth.scope);
      if (turnRequest.context?.selection) {
        const sel = turnRequest.context.selection;
        const described = sel.nodeIds.map((nodeId) => {
          const node = canvasDoc?.nodes.find((entry) => entry.id === nodeId);
          return node
            ? `${node.id}（${node.type}，${node.data.label?.trim() || '未命名'}）`
            : `${nodeId}（当前画布未找到）`;
        });
        contextLines.push(
          `发送时冻结选区（revision ${sel.revision}）：${described.length ? described.join('、') : '无'}`,
        );
      }
      for (const ref of turnRequest.context?.references ?? []) {
        if (ref.type === 'node') {
          const node = canvasDoc?.nodes.find((entry) => entry.id === ref.nodeId);
          contextLines.push(
            node
              ? `引用节点：${node.id}（类型 ${node.type}，名称 ${node.data.label ?? '未命名'}）`
              : `引用节点：${ref.nodeId}（当前项目画布中未找到，可能已删除）`,
          );
        } else if (ref.type === 'asset') {
          const assetScope = { ownerId: auth.accountId, projectId };
          const asset = await options.assetStore.getMetadata?.(ref.assetId, assetScope);
          if (!asset || asset.status !== 'ready') {
            return sendAssistantError(reply, 404, 'invalid_request', '引用的素材不存在或无权访问');
          }
          const versions = await options.assetStore.listVersions(ref.assetId, assetScope);
          const pinned = versions.find((entry) => entry.version === ref.version);
          if (!pinned) {
            return sendAssistantError(reply, 404, 'invalid_request', '引用的素材固定版本不存在');
          }
          if (asset.mediaType !== ref.mediaType) {
            return sendAssistantError(reply, 400, 'invalid_request', '引用的素材媒体类型不匹配');
          }
          contextLines.push(
            `引用固定版本素材：${asset.id}@v${pinned.version}（${asset.mediaType}，名称 ${asset.name}）`,
          );
        } else if (ref.type === 'skill') {
          if (selectedSkillIds.has(ref.skillId)) continue;
          const skill = await options.promptSkillStore.get(auth.accountId, ref.skillId);
          if (!skill || skill.enabled === false) {
            return sendAssistantError(
              reply,
              404,
              'invalid_request',
              '引用的提示词技能不存在、已停用或无权访问',
            );
          }
          skillInstructionLength += skill.instruction.length;
          if (skillInstructionLength > ASSISTANT_SKILL_TEXT_LIMIT) {
            return sendAssistantError(
              reply,
              400,
              'invalid_request',
              `引用技能的指令合计超过 ${ASSISTANT_SKILL_TEXT_LIMIT} 字符，请减少选择`,
            );
          }
          skillInstructions.push(skill.instruction);
          selectedSkillIds.add(ref.skillId);
        }
      }

      // 核验精确分组与文本模型可用性（凭据仅留服务端）
      let target: ResolvedAssistantModelTarget;
      try {
        target = await resolveAssistantModelTarget({
          settingsStore: options.settingsStore,
          selection: turnRequest.model,
        });
      } catch (error) {
        if (error instanceof AssistantUpstreamError) {
          return sendAssistantError(reply, error.status, error.code, error.message);
        }
        return sendAssistantError(reply, 502, 'upstream_unavailable', '无法核验所选对话模型');
      }

      // Redis/内存原子防重：生产环境存储异常必须在发送上游前 fail-closed
      const fingerprint = sha256Hex(
        assistantTurnRequestFingerprintMaterial({
          accountId: auth.accountId,
          projectId,
          request: turnRequest,
        }),
      );
      const turnScope = {
        accountId: auth.accountId,
        projectId,
        conversationId: turnRequest.conversationId,
        turnId: turnRequest.turnId,
      };
      let beginResult;
      try {
        beginResult = await options.turnStore.beginTurn({ scope: turnScope, fingerprint });
      } catch (error) {
        if (error instanceof AssistantTurnStoreUnavailableError) {
          return sendAssistantError(reply, 503, 'dedupe_unavailable', error.message);
        }
        return sendAssistantError(reply, 503, 'dedupe_unavailable', '助手防重服务暂不可用');
      }

      if (beginResult.kind === 'conflict') {
        return sendAssistantError(
          reply,
          409,
          'turn_conflict',
          '同一轮次 ID 已绑定不同的请求内容，请勿复用',
        );
      }
      if (beginResult.kind === 'conversation_busy') {
        return sendAssistantError(
          reply,
          409,
          'turn_already_active',
          '当前会话已有进行中的轮次，请等待完成或先停止后再发送',
        );
      }
      if (beginResult.kind === 'duplicate') {
        if (beginResult.record.status === 'active') {
          return sendAssistantError(
            reply,
            409,
            'turn_already_active',
            '该轮次正在执行中，请通过状态接口查询进度',
          );
        }
        return reply
          .header('cache-control', 'no-store')
          .code(200)
          .send({ duplicate: true, turn: toPublicAssistantTurnStatus(beginResult.record) });
      }

      // 打开 NDJSON 流，保留前置钩子写入的安全响应头并显式禁用缓冲与转换
      const existingHeaders: Record<string, string | string[] | number> = {};
      for (const [key, value] of Object.entries(reply.getHeaders())) {
        if (value !== undefined) existingHeaders[key] = value;
      }
      reply.hijack();
      reply.raw.writeHead(200, {
        ...existingHeaders,
        'content-type': 'application/x-ndjson; charset=utf-8',
        'cache-control': 'no-store, no-transform',
        'x-accel-buffering': 'no',
      });

      const abortController = new AbortController();
      const onClientClose = () => {
        if (!reply.raw.writableEnded) {
          abortController.abort();
        }
      };
      reply.raw.on('close', onClientClose);

      const stepRequestIds = new Map<number, string>();
      const onStepResponse = (info: { step: number; status: number; requestId?: string }) => {
        if (info.requestId) stepRequestIds.set(info.step, info.requestId);
      };

      const streamFn = options.streamFnFactory
        ? options.streamFnFactory({ target, onStepResponse })
        : createNewApiChatStreamFn({
            target,
            timeoutMs: options.turnTimeoutMs,
            fetchImpl: options.fetchImpl,
            onStepResponse,
          });
      const model = createNewApiAssistantModel(target);

      const forwardHeaders: Record<string, string> = {};
      if (typeof request.headers.authorization === 'string') {
        forwardHeaders.authorization = request.headers.authorization;
      }
      if (typeof request.headers.cookie === 'string') {
        forwardHeaders.cookie = request.headers.cookie;
      }

      const trackedRequestIds = new Set<string>();
      const trackedRunIds = new Set<string>();
      const trackedUsages: Array<Extract<CanvasAssistantStreamEvent, { type: 'usage' }>['usage']> =
        [];
      let lastSeq = 0;

      try {
        const result = await runCanvasAssistantTurn({
          projectId,
          request: effectiveRequest,
          model,
          streamFn,
          contextSummary: contextLines.join('\n'),
          skillInstructions,
          networkEnabled: networkSettings.enabled,
          networkService,
          maxSteps: options.maxSteps,
          timeoutMs: options.turnTimeoutMs,
          signal: abortController.signal,
          takeStepRequestId: (step) => stepRequestIds.get(step),
          lookupReceipt: async (requestId) => {
            const fetched = await fetchNewApiCanvasReceipt({
              baseUrl: target.originBaseUrl,
              apiKey: target.apiKey,
              requestId,
              fetchImpl: options.fetchImpl,
            });
            if (fetched.kind !== 'found') return undefined;
            return {
              status: fetched.receipt.status,
              quota: fetched.receipt.quota,
              quotaPerUnit: fetched.receipt.quotaPerUnit,
              settledAt: fetched.receipt.settledAt,
            };
          },
          toolContext: {
            projectId,
            readBaselineVersion: async (assetId, version) => {
              const scope = { ownerId: auth.accountId, projectId };
              const asset = await options.assetStore.getMetadata?.(assetId, scope);
              if (asset?.status !== 'ready' || asset.mediaType !== 'image') return undefined;
              const pinned = (await options.assetStore.listVersions(assetId, scope)).find(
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
              const injected = await app.inject({
                method,
                url,
                headers: {
                  ...forwardHeaders,
                  ...(payload === undefined ? {} : { 'content-type': 'application/json' }),
                },
                ...(payload === undefined ? {} : { payload: JSON.stringify(payload) }),
              });
              const body = injected.body.trim() ? injected.json<Record<string, unknown>>() : {};
              if (injected.statusCode >= 400) {
                throw new CanvasMcpToolError(
                  injected.statusCode,
                  typeof body.code === 'string' ? body.code : 'canvas_request_failed',
                  injected.statusCode >= 500
                    ? '画布服务暂不可用，请稍后重试'
                    : typeof body.error === 'string'
                      ? body.error
                      : '画布操作失败',
                  typeof body.revision === 'number' ? { revision: body.revision } : undefined,
                );
              }
              return body;
            },
          },
          emit: async (event) => {
            lastSeq = event.seq;
            if (event.type === 'usage') {
              if (event.usage.requestId) trackedRequestIds.add(event.usage.requestId);
              trackedUsages.push(event.usage);
            } else if (event.type === 'tool.finished' && event.runId) {
              trackedRunIds.add(event.runId);
            }
            if (!reply.raw.writableEnded && !reply.raw.destroyed) {
              reply.raw.write(`${JSON.stringify(event)}\n`);
            }
            if (event.type === 'usage' || event.type === 'tool.finished') {
              await options.turnStore
                .updateTurn({
                  scope: turnScope,
                  lastSeq,
                  requestIds: [...trackedRequestIds],
                  runIds: [...trackedRunIds],
                  usages: trackedUsages,
                })
                .catch(() => undefined);
            }
          },
        });

        await options.turnStore
          .completeTurn({
            scope: turnScope,
            status: result.status === 'active' ? 'unknown' : result.status,
            lastSeq: result.lastSeq,
            requestIds: result.requestIds,
            runIds: result.runIds,
            usages: result.usages,
            ...(result.error ? { error: result.error } : {}),
          })
          .catch(() => undefined);
      } finally {
        reply.raw.off('close', onClientClose);
        if (!reply.raw.writableEnded) {
          reply.raw.end();
        }
      }
    },
  );

  app.get<{ Params: TurnParams }>(
    '/v1/projects/:projectId/assistant/turns/:turnId',
    async (request, reply) => {
      const auth = await authenticateAndAuthorizeProject(request, reply, request.params.projectId);
      if (!auth) return;

      const record = await options.turnStore.getTurn({
        accountId: auth.accountId,
        projectId: request.params.projectId,
        conversationId: '',
        turnId: request.params.turnId,
      });
      if (!record) {
        return sendAssistantError(reply, 404, 'turn_not_found', '未找到对应的助手轮次记录');
      }
      return reply
        .header('cache-control', 'no-store')
        .send({ turn: toPublicAssistantTurnStatus(record) });
    },
  );

  app.get<{ Params: ReceiptParams; Querystring: { credentialId?: string } }>(
    '/v1/projects/:projectId/assistant/receipts/:requestId',
    async (request, reply) => {
      const auth = await authenticateAndAuthorizeProject(request, reply, request.params.projectId);
      if (!auth) return;

      const requestIdCheck = canvasAssistantRequestIdSchema.safeParse(request.params.requestId);
      const queryCheck = z.object({ credentialId: z.string().uuid() }).safeParse(request.query);
      if (!requestIdCheck.success || !queryCheck.success) {
        return sendAssistantError(reply, 400, 'invalid_request', '请求编号或分组凭据 ID 无效');
      }

      let credentials;
      try {
        const ref = await options.settingsStore.getCredentialReference(
          queryCheck.data.credentialId,
        );
        credentials = await options.settingsStore.getProviderCredentials?.(ref);
      } catch {
        return sendAssistantError(reply, 404, 'credential_not_found', '分组凭据不存在或无权访问');
      }
      if (!credentials?.baseUrl || !credentials?.apiKey) {
        return sendAssistantError(reply, 404, 'credential_not_found', '分组凭据不存在或无权访问');
      }

      const result = await fetchNewApiCanvasReceipt({
        baseUrl: credentials.baseUrl,
        apiKey: credentials.apiKey,
        requestId: requestIdCheck.data,
        fetchImpl: options.fetchImpl,
      });
      if (result.kind === 'found') {
        return reply.header('cache-control', 'no-store').send({ receipt: result.receipt });
      }
      if (result.kind === 'not_found') {
        return sendAssistantError(reply, 404, 'receipt_not_found', '未找到对应的上游请求回执');
      }
      if (result.kind === 'invalid') {
        return sendAssistantError(reply, 400, 'invalid_request', '请求编号格式无效');
      }
      return sendAssistantError(reply, 502, 'upstream_unavailable', '暂时无法确认上游回执状态');
    },
  );
}
