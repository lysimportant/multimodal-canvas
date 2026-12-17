import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { NewApiAccountError } from './newapi-account-client';
import { AUTH_SYNC_INTERVAL_MS, NewApiAccountService } from './newapi-account-service';
import type { AuthenticatedSession } from './auth-service';
import { PERSISTENT_SESSION_TTL_SECONDS } from './auth-service';
import { globalStoreSettingsSchema } from './globalstore-account';

/** HttpOnly 会话名，仅同源 API 读取，浏览器脚本不会接触 bearer。 */
export const NEWAPI_SESSION_COOKIE = 'canvas_session';
/** 一次性浏览器登录事务绑定 Cookie。 */
const LOGIN_COOKIE = 'canvas_login';

/** 只解析所需 Cookie，不接受重复同名值以避免代理歧义。 */
export function requestCookie(request: FastifyRequest, name: string): string | undefined {
  const values = (request.headers.cookie ?? '')
    .split(';')
    .map((item) => item.trim())
    .filter((item) => item.startsWith(`${name}=`));
  if (values.length !== 1) return undefined;
  try {
    return decodeURIComponent(values[0]!.slice(name.length + 1));
  } catch {
    return undefined;
  }
}

/** 固定 Path/SameSite，生产 HTTPS 使用 Secure；不将令牌放进跳转 URL。 */
export function sessionCookie(
  name: string,
  value: string,
  seconds: number,
  secure: boolean,
): string {
  const maxAge = Math.max(0, Math.min(PERSISTENT_SESSION_TTL_SECONDS, Math.floor(seconds)));
  return `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
}

/** 注册唯一登录与本人分组同步；旧账号/手工凭据入口由 app 的退役边界拒绝。 */
export function registerNewApiAccountRoutes(
  app: FastifyInstance,
  service: NewApiAccountService,
  sessions: WeakMap<object, AuthenticatedSession>,
): void {
  const secure = new URL(service.options.client.options.redirectUri).protocol === 'https:';
  const userId = (request: FastifyRequest) => {
    const session = sessions.get(request);
    if (!session)
      throw new NewApiAccountError('authentication_required', '请先使用 New API 登录', 401);
    return session.user.id;
  };
  app.get('/v1/auth/newapi/start', async (request, reply) => {
    const query = z
      .object({
        next: z.string().max(2048).optional(),
        prompt: z.literal('select_account').optional(),
      })
      .safeParse(request.query);
    if (!query.success)
      return reply.code(400).send({ code: 'invalid_login', error: '登录参数无效，请重新登录' });
    const result = await service.start(query.data.next, query.data.prompt);
    return reply
      .header('cache-control', 'no-store')
      .header('referrer-policy', 'no-referrer')
      .header('set-cookie', sessionCookie(LOGIN_COOKIE, result.browser, 300, secure))
      .redirect(result.url);
  });
  app.get('/v1/auth/newapi/callback', async (request, reply) => {
    const query = z
      .object({
        state: z.string().min(1).max(128),
        code: z.string().min(1).max(4096).optional(),
        error: z.literal('access_denied').optional(),
      })
      .refine((value) => Boolean(value.code) !== Boolean(value.error))
      .safeParse(request.query);
    reply.header('cache-control', 'no-store').header('referrer-policy', 'no-referrer');
    if (!query.success)
      return reply.code(400).send({ code: 'invalid_login', error: '登录返回无效，请重新登录' });
    if (query.data.error) {
      const next = await service.cancel(
        query.data.state,
        requestCookie(request, LOGIN_COOKIE) ?? '',
      );
      const destination = new URL('/auth/login', service.options.webUrl);
      destination.searchParams.set('error', 'login_cancelled');
      destination.searchParams.set('next', next);
      return reply
        .header('set-cookie', sessionCookie(LOGIN_COOKIE, '', 0, secure))
        .redirect(destination.toString());
    }
    const result = await service.callback(
      query.data.state,
      query.data.code!,
      requestCookie(request, LOGIN_COOKIE) ?? '',
    );
    const previous = requestCookie(request, NEWAPI_SESSION_COOKIE);
    if (previous) await service.options.auth.logout(previous);
    return reply
      .header('set-cookie', [
        sessionCookie(LOGIN_COOKIE, '', 0, secure),
        sessionCookie(
          NEWAPI_SESSION_COOKIE,
          result.accessToken,
          (Date.parse(result.refreshExpiresAt) - Date.now()) / 1000,
          secure,
        ),
      ])
      .redirect(new URL(result.returnPath, service.options.webUrl).toString());
  });
  app.get('/v1/account/newapi', async (request) => {
    const query = request.query as { refresh?: unknown } | undefined;
    const force = query?.refresh === '1' || query?.refresh === 'true';
    return service.status(userId(request), { refreshCredits: true, forceRefreshCredits: force });
  });
  app.get('/v1/account/newapi/topup/info', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    return service.topUpInfo(userId(request));
  });
  app.post('/v1/account/newapi/topup/redeem', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    const body = z.object({ key: z.string().trim().min(1).max(256) }).safeParse(request.body);
    if (!body.success)
      return reply.code(400).send({ code: 'invalid_redemption_key', error: '请输入有效的兑换码' });
    return service.redeemTopUp(userId(request), body.data.key);
  });
  app.post('/v1/account/newapi/topup/amount', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    const body = z
      .object({
        channel: z.enum(['epay', 'stripe', 'waffo', 'waffo_pancake']).default('epay'),
        amount: z.number().finite().positive(),
        payment_method: z.string().max(64).optional(),
      })
      .safeParse(request.body);
    if (!body.success)
      return reply.code(400).send({ code: 'invalid_topup_amount', error: '请输入有效的充值金额' });
    const { channel, ...payload } = body.data;
    return service.quoteTopUpAmount(userId(request), channel, payload);
  });
  app.post('/v1/account/newapi/topup/pay', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    const body = z
      .object({
        channel: z.enum(['epay', 'stripe', 'creem', 'waffo', 'waffo_pancake']),
        amount: z.number().finite().positive().optional(),
        payment_method: z.string().max(64).optional(),
        product_id: z.string().max(128).optional(),
      })
      .safeParse(request.body);
    if (!body.success)
      return reply.code(400).send({ code: 'invalid_topup_pay', error: '充值支付参数无效' });
    const { channel, ...payload } = body.data;
    return service.startTopUpPayment(userId(request), channel, payload);
  });
  app.get('/v1/account/globalstore/models', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    return service.globalStore.get(userId(request));
  });
  app.post('/v1/account/globalstore/models', async (request, reply) => {
    const owner = userId(request);
    reply.header('cache-control', 'no-store');
    const input = globalStoreSettingsSchema.safeParse(request.body);
    if (!input.success)
      return reply.code(400).send({
        code: 'invalid_globalstore_configuration',
        error: '请填写有效的地址、Key 和图片或视频模型 ID',
      });
    return service.globalStore.save(owner, input.data);
  });
  app.post('/v1/account/newapi/sync', async (request) => service.synchronize(userId(request)));
  app.post('/v1/account/newapi/groups/:credentialId/rotate', async (request, reply) => {
    const owner = userId(request);
    if (sessions.get(request)?.user.role !== 'admin')
      throw new NewApiAccountError('admin_required', '轮换仅供画布管理员维护本人分组', 403);
    const params = z.object({ credentialId: z.string().uuid() }).safeParse(request.params);
    const body = z
      .object({ expectedVersion: z.number().int().min(1).max(2147483646) })
      .strict()
      .safeParse(request.body);
    if (!params.success || !body.success)
      return reply
        .code(400)
        .send({ code: 'rotation_invalid', error: '请指定本人分组和原凭据版本' });
    return service.rotateGroup(owner, params.data.credentialId, body.data.expectedVersion);
  });
  app.post('/v1/account/newapi/revoke', async (request, reply) => {
    await service.revoke(userId(request));
    return reply
      .header('set-cookie', sessionCookie(NEWAPI_SESSION_COOKIE, '', 0, secure))
      .send({ revoked: true });
  });
  app.post('/v1/auth/refresh', async (request, reply) => {
    const id = userId(request);
    // 续期前实时复核上游授权；逐组全量同步按与 /v1/auth/me 相同的间隔节流。
    await service.synchronizeIfStale(id, AUTH_SYNC_INTERVAL_MS);
    const identity = await service.identity(id);
    const result = await service.options.auth.refresh(
      requestCookie(request, NEWAPI_SESSION_COOKIE) ?? '',
      identity.expiresAt,
    );
    return reply
      .header(
        'set-cookie',
        sessionCookie(
          NEWAPI_SESSION_COOKIE,
          result.accessToken,
          (Date.parse(result.refreshExpiresAt) - Date.now()) / 1000,
          secure,
        ),
      )
      .send({ user: result.user, expiresAt: result.expiresAt });
  });
}

/**
 * 判定已经退出的旧账号、钱包、计费、广场及手工凭据入口。
 * @param path 不含查询串的请求路径。
 * @param method 大写 HTTP 方法；用于保留设置读取等现行方法边界。
 * @returns 命中旧入口时返回 true，调用方应统一响应 410。
 */
export function isRetiredNewApiRoute(path: string, method: string): boolean {
  if (
    /^\/v1\/(?:billing|marketplace|models\/marketplace|admin\/(?:billing|models|newapi|users|bootstrap)|auth\/(?:register|login|verify|verification|password)|account\/(?:password|email))(?=\/|$)/.test(
      path,
    ) ||
    /^\/v1\/account\/(?:wallet|billing)\/?$/.test(path) ||
    /^\/v1\/runs\/[^/]+\/charge\/?$/.test(path) ||
    /^\/v1\/model-marketplace(?=\/|$)/.test(path) ||
    /^\/v1\/admin\/(?:wallets|charge-items|reconciliation|model-marketplace|pricing-versions)(?=\/|$)/.test(
      path,
    )
  )
    return true;
  if (path === '/v1/settings/ai' && method === 'DELETE') return true;
  return /^\/v1\/settings\/ai\/(?:test|credentials)(?=\/|$)/.test(path);
}
