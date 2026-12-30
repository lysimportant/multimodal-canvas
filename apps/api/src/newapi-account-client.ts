import { z } from 'zod';

/** 账号接入只接受部署者固定的站点，禁止用户输入任意代理地址。 */
export function normalizeNewApiIssuer(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new NewApiAccountError('invalid_configuration', 'New API 站点配置无效', 503);
  }
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
  )
    throw new NewApiAccountError('invalid_configuration', 'New API 站点配置无效', 503);
  return url.toString().replace(/\/+$/, '');
}

/** 上游拒绝与暂时不可用明确区分；错误不包含响应正文或凭据。 */
export class NewApiAccountError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status = 400,
    public readonly recovery?: { tokenId: string; revision: string },
  ) {
    super(message);
    this.name = 'NewApiAccountError';
  }
}

/** 已验证的不可变用户身份，邮箱只是可选展示资料。 */
export const newApiAccountUserSchema = z.object({
  id: z.coerce.string().min(1),
  display_name: z.string().max(1024).optional(),
  email: z.string().max(512).optional(),
  status: z.literal('active'),
});

/** 受限授权只保存在加密的服务端记录，不返回浏览器。 */
export const newApiGrantSchema = z.object({
  id: z.string().min(1),
  token: z.string().min(16),
  expires_at: z.string().datetime(),
  scopes: z.array(z.string()),
});

/** 首次登录交换的权威事实。 */
export const newApiLoginResultSchema = z.object({
  issuer: z.string(),
  user: newApiAccountUserSchema,
  grant: newApiGrantSchema,
});

/** 同步先读取本人可用组，排除项在任何 Key 请求之前过滤。 */
export const newApiAccountStateSchema = z.object({
  user: newApiAccountUserSchema,
  grant_id: z.string().min(1),
  /** 新版上游返回滚动续期后的权威期限；旧上游省略时保持原期限。 */
  expires_at: z.string().datetime().optional(),
  groups: z.array(z.string().min(1)).max(1024),
  /** 上游按 1 元 = 100 积分投影的当前剩余积分，可含小数；公开展示由服务层取整。 */
  credits: z.number().finite().optional(),
  /** 上游模型目录版本摘要，变化时画布会立即增量同步目录。 */
  catalog_version: z.string().min(1).max(128).optional(),
});

/** 同组管理关系只能恢复原令牌；权限修订不包含余额和价格变动。 */
export const newApiManagedGroupSchema = z.object({
  token_id: z.coerce.string().min(1),
  key: z.string().min(1),
  group: z.string().min(1),
  status: z.literal('active'),
  credential_revision: z.coerce.string().min(1),
  permission_revision: z.coerce.string().min(1),
  auto_groups: z.array(z.string()).default([]),
});

export const accountModelMetrics1hSchema = z.object({
  window_hours: z.number().int().positive().default(1),
  request_count: z.number().int().nonnegative(),
  success_rate: z.number().finite().min(0).max(100),
  avg_latency_ms: z.number().int().nonnegative(),
});

export const accountMetricsSchema = z.object({
  window_hours: z.number().int().positive().default(1),
  window_start: z.number().int().nonnegative().optional(),
  window_end: z.number().int().nonnegative().optional(),
  models: z.record(z.string(), accountModelMetrics1hSchema).default({}),
});

/** 目录合同不依赖 Canvas 人民币换算字段；available=false 始终不可执行。 */
export const accountCatalogSchema = z.object({
  catalog_version: z.string().min(1).max(128).optional(),
  models: z
    .array(
      z.object({
        id: z.string().min(1).max(512),
        name: z.string().optional(),
        description: z.string().optional(),
        media_type: z.enum(['text', 'image', 'audio', 'video']).optional(),
        contract: z.string().min(1).optional(),
        available: z.boolean(),
        unavailable_reason: z.string().optional(),
        capabilities: z.record(z.unknown()).optional(),
        limitations: z.record(z.unknown()).optional(),
        input_media_types: z.array(z.enum(['text', 'image', 'audio', 'video'])).optional(),
        recommended: z.boolean().optional(),
        recommended_order: z.number().int().nonnegative().optional(),
        maintenance: z.boolean().optional(),
        metrics_1h: accountModelMetrics1hSchema.optional(),
        pricing_summary: z
          .object({
            billing_mode: z.string().min(1),
            headline: z.string().min(1),
            compact: z.string().min(1),
            tiers: z
              .array(
                z.object({
                  label: z.string().min(1),
                  price: z.string().min(1),
                }),
              )
              .optional(),
            note: z.string().optional(),
          })
          .optional(),
      }),
    )
    .max(20000),
});

/** 上游账号客户端脱敏告警记录器，仅记录路径、状态码、错误码与耗时。 */
export interface NewApiAccountLogger {
  warn(obj: Record<string, unknown>, msg: string): void;
}

const SAFE_DIAGNOSTIC_CODE_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;
const RETRYABLE_READ_STATUSES = new Set([502, 503, 504]);
const DEFAULT_READ_RETRY_ATTEMPTS = 1;
const DEFAULT_READ_RETRY_DELAY_MS = 250;

function extractSafeCode(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  return SAFE_DIAGNOSTIC_CODE_PATTERN.test(value) ? value : undefined;
}

function extractTransportErrorDetails(error: unknown): {
  errorName: string;
  errorCode?: string;
} {
  if (!(error instanceof Error)) return { errorName: 'UnknownError' };
  const cause = (error as { cause?: unknown }).cause;
  const rawCode =
    (cause && typeof cause === 'object' ? (cause as { code?: unknown }).code : undefined) ??
    (error as { code?: unknown }).code;
  const errorCode = extractSafeCode(rawCode);
  return {
    errorName: extractSafeCode(error.name) ?? 'Error',
    ...(errorCode ? { errorCode } : {}),
  };
}

/** 桥接传输只连接固定站点，禁止重定向与超限正文；仅对只读 GET 瞬态故障做有限重试。 */
export class NewApiAccountClient {
  readonly issuer: string;
  private readonly readRetryAttempts: number;
  private readonly readRetryDelayMs: number;
  constructor(
    readonly options: {
      issuer: string;
      clientId: string;
      instanceId: string;
      redirectUri: string;
      clientSecret?: string;
      fetchImpl?: typeof fetch;
      logger?: NewApiAccountLogger;
      readRetryAttempts?: number;
      readRetryDelayMs?: number;
    },
  ) {
    this.issuer = normalizeNewApiIssuer(options.issuer);
    normalizeNewApiIssuer(options.redirectUri);
    if (new URL(options.redirectUri).pathname !== '/v1/auth/newapi/callback')
      throw new NewApiAccountError('invalid_configuration', 'New API 回调地址不匹配', 503);
    this.readRetryAttempts = Math.max(
      0,
      Math.min(3, Math.trunc(options.readRetryAttempts ?? DEFAULT_READ_RETRY_ATTEMPTS)),
    );
    this.readRetryDelayMs = Math.max(
      0,
      Math.min(5000, Math.trunc(options.readRetryDelayMs ?? DEFAULT_READ_RETRY_DELAY_MS)),
    );
  }

  /** 构造固定站点授权跳转；可显式选择账号，URL 不携带长期授权。 */
  authorizeUrl(state: string, challenge: string, prompt?: 'select_account'): string {
    const url = new URL(`${this.issuer}/api/canvas/authorize`);
    for (const [key, value] of Object.entries({
      client_id: this.options.clientId,
      instance_id: this.options.instanceId,
      redirect_uri: this.options.redirectUri,
      state,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      ...(prompt ? { prompt } : {}),
    }))
      url.searchParams.set(key, value);
    return url.toString();
  }

  /** 一次性授权码交换；网络结果未知不会自动重试。 */
  async exchange(code: string, verifier: string) {
    return newApiLoginResultSchema.parse(
      await this.request('/api/canvas/token', 'POST', undefined, {
        code,
        code_verifier: verifier,
        client_id: this.options.clientId,
        instance_id: this.options.instanceId,
        redirect_uri: this.options.redirectUri,
        ...(this.options.clientSecret ? { client_secret: this.options.clientSecret } : {}),
      }),
    );
  }

  /** 校验当前授权以及本人资格，禁止从公开分组清单推断权限。 */
  async account(token: string) {
    return newApiAccountStateSchema.parse(await this.request('/api/canvas/account', 'GET', token));
  }

  /** 上游必须以原 operation_id 事务创建或恢复，不能先查名称再创建。 */
  async group(token: string, group: string, operationId: string) {
    if (group === '神秘分组')
      throw new NewApiAccountError('excluded_group', '该分组不参与画布接入');
    return newApiManagedGroupSchema.parse(
      await this.request(`/api/canvas/groups/${encodeURIComponent(group)}`, 'PUT', token, {
        operation_id: operationId,
      }),
    );
  }

  /** 按持久操作轮换指定版本；网络结果未知时由调用方恢复同一 operationId。 */
  async rotateGroup(
    token: string,
    group: string,
    operationId: string,
    previous: { tokenId: string; revision: string; fingerprint: string },
  ) {
    if (group === '神秘分组')
      throw new NewApiAccountError('excluded_group', '该分组不参与画布接入');
    const tokenId = Number(previous.tokenId);
    const revision = Number(previous.revision);
    if (
      !Number.isSafeInteger(tokenId) ||
      tokenId < 1 ||
      !Number.isSafeInteger(revision) ||
      revision < 1
    )
      throw new NewApiAccountError('rotation_invalid', '轮换的上游版本无效', 409);
    return newApiManagedGroupSchema.parse(
      await this.request(`/api/canvas/groups/${encodeURIComponent(group)}/rotate`, 'POST', token, {
        operation_id: operationId,
        rotation: {
          token_id: tokenId,
          credential_revision: revision,
          key_fingerprint: previous.fingerprint,
        },
      }),
    );
  }

  /** 每个 Key 读取本人目录，不执行公开价格导入或生成。 */
  async catalog(key: string) {
    return accountCatalogSchema.parse(await this.request('/v1/canvas/catalog', 'GET', key));
  }

  /** 每个 Key 读取本人授权分组近 1 小时运行指标，不执行写入或生成。 */
  async metrics(key: string) {
    return accountMetricsSchema.parse(await this.request('/v1/canvas/metrics', 'GET', key));
  }

  /** 明确撤销 grant 及其派生权限，上游必须限制在本实例拥有的管理关系内。 */
  async revoke(token: string) {
    await this.request('/api/canvas/revoke', 'POST', token, {});
  }

  /**
   * 恢复已删除或错组的分组 Token；禁用或其它权限修改由上游拒绝。
   * @param operationId 已持久化的操作 ID；结果未知时必须复用。
   * @param expected 原 Token ID 和凭据修订，防止并发替换其它版本。
   * @returns 已恢复的 Token 与 Key；删除时为新 Key，错组时保留原 Key，只在服务端加密保存。
   */
  async repairGroup(
    token: string,
    group: string,
    operationId: string,
    expected: { tokenId: string; revision: string },
  ) {
    const tokenId = Number(expected.tokenId);
    const revision = Number(expected.revision);
    if (
      !Number.isSafeInteger(tokenId) ||
      tokenId <= 0 ||
      !Number.isSafeInteger(revision) ||
      revision < 1 ||
      revision >= Number.MAX_SAFE_INTEGER
    )
      throw new NewApiAccountError('repair_invalid', '重建的上游版本无效', 409);
    return newApiManagedGroupSchema.parse(
      await this.request(`/api/canvas/groups/${encodeURIComponent(group)}/repair`, 'POST', token, {
        operation_id: operationId,
        repair: { token_id: tokenId, credential_revision: revision },
      }),
    );
  }

  /** 读取上游 New API 充值配置（已开启支付方式、最低充值额、推荐套餐等）。 */
  async topUpInfo(token: string): Promise<Record<string, unknown>> {
    const raw = await this.topUpRequest('/api/canvas/topup/info', 'GET', token);
    return (typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? raw : {}) as Record<
      string,
      unknown
    >;
  }

  /** 使用兑换码直接在 New API 账户充值。 */
  async redeemTopUp(token: string, key: string): Promise<{ quota?: number }> {
    const raw = await this.topUpRequest('/api/canvas/topup/redeem', 'POST', token, { key });
    return typeof raw === 'number' ? { quota: raw } : {};
  }

  /** 计算指定支付通道的实际应付金额。 */
  async quoteTopUpAmount(
    token: string,
    channel: 'epay' | 'stripe' | 'waffo' | 'waffo_pancake',
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const pathMap = {
      epay: '/api/canvas/topup/amount',
      stripe: '/api/canvas/topup/stripe/amount',
      waffo: '/api/canvas/topup/waffo/amount',
      waffo_pancake: '/api/canvas/topup/waffo-pancake/amount',
    } as const;
    const raw = await this.topUpRequest(pathMap[channel], 'POST', token, body);
    return (
      typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? raw : { data: raw }
    ) as Record<string, unknown>;
  }

  /** 向 New API 发起在线充值订单并返回收银台地址或表单参数。 */
  async startTopUpPayment(
    token: string,
    channel: 'epay' | 'stripe' | 'creem' | 'waffo' | 'waffo_pancake',
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const pathMap = {
      epay: '/api/canvas/topup/pay',
      stripe: '/api/canvas/topup/stripe/pay',
      creem: '/api/canvas/topup/creem/pay',
      waffo: '/api/canvas/topup/waffo/pay',
      waffo_pancake: '/api/canvas/topup/waffo-pancake/pay',
    } as const;
    const raw = await this.topUpRequest(pathMap[channel], 'POST', token, body);
    return (
      typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? raw : { data: raw }
    ) as Record<string, unknown>;
  }

  /** 充值透传请求：保留 New API 面向用户的安全错误提示（兑换失败、金额不足等），不暴露令牌。 */
  private async topUpRequest(
    path: string,
    method: 'GET' | 'POST',
    token: string,
    body?: Record<string, unknown>,
  ): Promise<unknown> {
    let response: Response;
    try {
      response = await (this.options.fetchImpl ?? fetch)(`${this.issuer}${path}`, {
        method,
        redirect: 'error',
        signal: AbortSignal.timeout(15000),
        headers: {
          accept: 'application/json',
          authorization: `Bearer ${token}`,
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    } catch {
      throw new NewApiAccountError(
        'upstream_unavailable',
        'New API 充值服务暂不可用，请稍后重试',
        503,
      );
    }
    const text = await response.text().catch(() => '');
    let parsed: Record<string, unknown> | undefined;
    if (text) {
      try {
        const json = JSON.parse(text);
        if (json && typeof json === 'object' && !Array.isArray(json)) {
          parsed = json as Record<string, unknown>;
        }
      } catch {
        // 保持 undefined，按错误处理
      }
    }
    if (response.status === 401 || response.status === 403) {
      throw new NewApiAccountError('authorization_revoked', 'New API 登录已失效，请重新登录', 401);
    }
    if (!response.ok || parsed?.success === false || parsed?.message === 'error') {
      const msg =
        (typeof parsed?.message === 'string' &&
          parsed.message !== 'error' &&
          parsed.message.trim()) ||
        (typeof parsed?.data === 'string' && parsed.data.trim()) ||
        '充值请求失败，请检查参数或稍后重试';
      throw new NewApiAccountError(
        'topup_failed',
        msg.slice(0, 200),
        response.status >= 400 && response.status < 500 ? response.status : 400,
      );
    }
    if (parsed?.success === true && parsed.data !== undefined && parsed.url === undefined) {
      return parsed.data;
    }
    return parsed ?? {};
  }

  /** 有界 JSON 读取；拒绝跨站跳转及包含不可信上游原文的异常，仅对只读 GET 瞬态故障重试。 */
  private async request(
    path: string,
    method: string,
    token?: string,
    body?: unknown,
  ): Promise<unknown> {
    const safePath = path.split('?', 1)[0] ?? path;
    const maxAttempts = method === 'GET' ? 1 + this.readRetryAttempts : 1;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const startedAt = Date.now();
      const canRetry = attempt < maxAttempts;
      let stage: 'transport' | 'body' | 'json' = 'transport';
      try {
        const response = await (this.options.fetchImpl ?? fetch)(`${this.issuer}${path}`, {
          method,
          redirect: 'error',
          signal: AbortSignal.timeout(10000),
          headers: {
            accept: 'application/json',
            ...(token ? { authorization: `Bearer ${token}` } : {}),
            ...(body ? { 'content-type': 'application/json' } : {}),
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
        });
        stage = 'body';
        if (!response.body && response.ok) throw new Error('missing body');
        const reader = response.body?.getReader();
        const chunks: Uint8Array[] = [];
        let size = 0;
        try {
          while (reader) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.byteLength;
            if (size > (response.ok ? 5 * 1024 * 1024 : 16 * 1024)) {
              await reader.cancel();
              if (response.ok) throw new Error('response too large');
              chunks.length = 0;
              break;
            }
            chunks.push(value);
          }
        } finally {
          reader?.releaseLock();
        }
        stage = 'json';
        let value;
        try {
          value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch (error) {
          if (response.ok) throw error;
        }
        if (!response.ok) {
          const upstreamCode = extractSafeCode(value?.code);
          if (canRetry && RETRYABLE_READ_STATUSES.has(response.status)) {
            this.options.logger?.warn(
              {
                path: safePath,
                method,
                attempt,
                maxAttempts,
                durationMs: Date.now() - startedAt,
                reason: 'http_status',
                upstreamStatus: response.status,
                ...(upstreamCode ? { upstreamCode } : {}),
              },
              'retrying transient New API read failure',
            );
            if (this.readRetryDelayMs > 0)
              await new Promise((resolve) => setTimeout(resolve, this.readRetryDelayMs));
            continue;
          }
          const recovery = z
            .object({
              token_id: z.coerce.string().regex(/^[1-9][0-9]*$/),
              credential_revision: z.coerce.string().regex(/^[1-9][0-9]*$/),
            })
            .safeParse(value?.data);
          const expected = recovery.success
            ? { tokenId: recovery.data.token_id, revision: recovery.data.credential_revision }
            : undefined;
          if (response.status === 409 && value?.code === 'canvas_managed_token_missing')
            throw new NewApiAccountError(
              'group_token_missing',
              'New API 分组 Key 已删除，正在恢复',
              409,
              expected,
            );
          if (response.status === 409 && value?.code === 'canvas_managed_token_group_mismatch')
            throw new NewApiAccountError(
              'group_token_mismatch',
              'New API Key 分组已变化，正在恢复',
              409,
              expected,
            );
          if (response.status === 409 && value?.code === 'canvas_managed_token_changed')
            throw new NewApiAccountError(
              'group_token_changed',
              '分组授权与令牌状态不一致，请重新连接 New API 账号后同步分组',
              409,
            );
          const isUnavailable = ![401, 403, 409].includes(response.status);
          if (isUnavailable) {
            this.options.logger?.warn(
              {
                path: safePath,
                method,
                attempt,
                maxAttempts,
                durationMs: Date.now() - startedAt,
                reason: 'http_status',
                upstreamStatus: response.status,
                ...(upstreamCode ? { upstreamCode } : {}),
              },
              'New API account request unavailable',
            );
          }
          throw new NewApiAccountError(
            response.status === 401 || response.status === 403
              ? 'authorization_revoked'
              : response.status === 409
                ? 'group_changed'
                : 'upstream_unavailable',
            response.status === 401 || response.status === 403
              ? 'New API 登录已失效，请重新登录'
              : response.status === 409
                ? 'New API 分组令牌或权限已变化，请在上游核对'
                : 'New API 暂不可用，请稍后刷新',
            response.status === 401 || response.status === 403
              ? 401
              : response.status === 409
                ? 409
                : 503,
          );
        }
        if (value?.success === false)
          throw new NewApiAccountError('upstream_rejected', 'New API 拒绝当前授权操作', 409);
        return value?.success === true && value.data !== undefined ? value.data : value;
      } catch (error) {
        if (error instanceof NewApiAccountError) throw error;
        const details = extractTransportErrorDetails(error);
        const reason =
          stage === 'transport'
            ? 'transport_error'
            : stage === 'json'
              ? 'invalid_json'
              : error instanceof Error && error.message === 'response too large'
                ? 'response_too_large'
                : 'body_error';
        if (canRetry && stage === 'transport') {
          this.options.logger?.warn(
            {
              path: safePath,
              method,
              attempt,
              maxAttempts,
              durationMs: Date.now() - startedAt,
              reason,
              ...details,
            },
            'retrying transient New API read failure',
          );
          if (this.readRetryDelayMs > 0)
            await new Promise((resolve) => setTimeout(resolve, this.readRetryDelayMs));
          continue;
        }
        this.options.logger?.warn(
          {
            path: safePath,
            method,
            attempt,
            maxAttempts,
            durationMs: Date.now() - startedAt,
            reason,
            ...details,
          },
          'New API account request unavailable',
        );
        throw new NewApiAccountError(
          'upstream_unavailable',
          'New API 联动暂不可用或合同不匹配',
          503,
        );
      }
    }
    throw new NewApiAccountError('upstream_unavailable', 'New API 联动暂不可用或合同不匹配', 503);
  }
}
