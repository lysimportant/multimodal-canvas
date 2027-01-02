import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { CredentialEncryptionKeyring } from '@multimodal-canvas/credential-crypto';
import { precheckVideoGenerationInputs, type RunSnapshot } from '@multimodal-canvas/domain';
import { PrismaExecutionService } from '@multimodal-canvas/execution';
import { AuthService } from './auth-service';
import { PrismaAuthStore } from './auth-store';
import { NewApiAccountClient, NewApiAccountError } from './newapi-account-client';
import { AUTH_SYNC_INTERVAL_MS, NewApiAccountService, authority } from './newapi-account-service';
import { NewApiAccountSettings, newApiRequestUser } from './newapi-account-settings';
import { NewApiAssistantInstructionStore } from './assistant-instruction-store';
import { buildApp, type BuildAppOptions } from './fixtures/test-app';
import { PrismaProjectStore } from './projects';
import { createRunSnapshot, MemoryRunService } from './runs';
import { MemoryBlobStore, PrismaAssetStore } from './assets';

/** 必须显式给出隔离数据库；普通单测不连接本机实际业务实例。 */
const databaseUrl = process.env.TEST_DATABASE_URL;
if (databaseUrl) {
  const database = new URL(databaseUrl);
  if (
    !['127.0.0.1', 'localhost'].includes(database.hostname) ||
    !/(?:_test|_ci)$/.test(database.pathname)
  )
    throw new Error('账号接入验收仅接受已确认隔离的本机 _test/_ci 数据库');
}
describe.skipIf(!databaseUrl)('New API 本人身份与分组隔离', () => {
  const schemaName = `newapi_account_${randomUUID().replaceAll('-', '')}`;
  const scopedDatabaseUrl = new URL(databaseUrl ?? 'postgresql://unused@127.0.0.1/unused_test');
  scopedDatabaseUrl.searchParams.set('schema', schemaName);
  const prisma = new PrismaClient({
    datasources: { db: { url: scopedDatabaseUrl.toString() } },
  });
  const workspaceRoot = fileURLToPath(new URL('../../../', import.meta.url));
  const prismaCli = fileURLToPath(
    new URL('../../../node_modules/prisma/build/index.js', import.meta.url),
  );
  const prismaSchema = fileURLToPath(new URL('../../../prisma/schema.prisma', import.meta.url));
  const execFileAsync = promisify(execFile);
  const keyring = new CredentialEncryptionKeyring({ currentSecret: 'synthetic-account-keyring' });
  const jwtSecret = 'synthetic-account-jwt';
  const authStore = new PrismaAuthStore(prisma);
  const auth = new AuthService({
    store: authStore,
    jwtSecret,
    maxSessionTtlSeconds: 30 * 86400,
  });
  let selectedUser = 'account-a';
  let groups = ['default', 'auto', '神秘分组', '神秘分组2'];
  let changedGroup = false;
  let unavailable = false;
  let grantLifetimeMs = 3600000;
  let instanceId = 'isolated';
  let grantSuffix = '';
  let failGroup = '';
  let lostGroupResponse = '';
  let missingGroup = '';
  let bootstrapMissingGroup = '';
  let otherConflictGroup = '';
  let lostRepairResponse = '';
  let accountDenied = false;
  let groupKeySuffix = '';
  let profile: { display_name: string; email?: string } = { display_name: 'same-name' };
  const operations = new Map<string, { token: string; key: string }>();
  const repairOperations = new Map<string, { token: string; key: string }>();
  const managedGroups = new Map<string, { token: string; key: string }>();
  const repairRequests: Array<{
    operation_id: string;
    repair: { token_id: number; credential_revision: number };
  }> = [];
  const calls: string[] = [];
  let issuer: string;
  let service: NewApiAccountService;

  beforeAll(async () => {
    await execFileAsync(
      process.execPath,
      [prismaCli, 'db', 'push', '--schema', prismaSchema, '--skip-generate'],
      {
        cwd: workspaceRoot,
        env: { ...process.env, DATABASE_URL: scopedDatabaseUrl.toString() },
        maxBuffer: 4 * 1024 * 1024,
      },
    );
    await prisma.$connect();
  }, 60_000);
  afterAll(async () => {
    await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
    await prisma.$disconnect();
  }, 30_000);
  beforeEach(() => {
    selectedUser = 'account-a';
    groups = ['default', 'auto', '神秘分组', '神秘分组2'];
    changedGroup = false;
    unavailable = false;
    grantLifetimeMs = 3600000;
    instanceId = 'isolated';
    grantSuffix = '';
    failGroup = '';
    lostGroupResponse = '';
    missingGroup = '';
    bootstrapMissingGroup = '';
    otherConflictGroup = '';
    lostRepairResponse = '';
    accountDenied = false;
    groupKeySuffix = '';
    profile = { display_name: 'same-name' };
    operations.clear();
    repairOperations.clear();
    managedGroups.clear();
    repairRequests.length = 0;
    calls.length = 0;
    issuer = `https://newapi-${crypto.randomUUID()}.example.test`;
    service = new NewApiAccountService({
      prisma,
      keyring,
      auth,
      webUrl: 'http://localhost:5173',
      client: new NewApiAccountClient({
        issuer,
        clientId: 'canvas',
        instanceId,
        redirectUri: 'http://localhost:3000/v1/auth/newapi/callback',
        fetchImpl: vi.fn(async (input, init) => {
          const url = new URL(String(input));
          calls.push(`${init?.method} ${decodeURIComponent(url.pathname)}`);
          if (unavailable) return new Response('{}', { status: 503 });
          const body = init?.body ? JSON.parse(String(init.body)) : {};
          const headers = new Headers(init?.headers);
          const account = headers.get('authorization')?.includes('account-b')
            ? 'account-b'
            : 'account-a';
          const user = { id: selectedUser, ...profile, status: 'active' };
          if (url.pathname === '/api/canvas/token')
            return Response.json({
              issuer,
              user,
              grant: {
                id: `grant-${selectedUser}${grantSuffix}`,
                token: `synthetic-grant-${selectedUser}${grantSuffix}`,
                expires_at: new Date(Date.now() + grantLifetimeMs).toISOString(),
                scopes: ['identity:read', 'groups:read', 'tokens:manage'],
              },
            });
          if (url.pathname === '/api/canvas/account' && accountDenied)
            return new Response('{}', { status: 401 });
          if (url.pathname === '/api/canvas/account')
            return Response.json({
              user: { ...user, id: account },
              grant_id: `grant-${account}${grantSuffix}`,
              groups,
            });
          if (url.pathname.startsWith('/api/canvas/groups/')) {
            const pathParts = url.pathname.split('/');
            const operationKind = pathParts.at(-1);
            const repairing = operationKind === 'repair';
            const rotating = operationKind === 'rotate';
            const group = decodeURIComponent(pathParts.at(repairing || rotating ? -2 : -1)!);
            if (group === failGroup) return new Response('{}', { status: 503 });
            if (repairing) {
              repairRequests.push(body);
              const previous = managedGroups.get(`${account}:${group}`);
              const operation = repairOperations.get(body.operation_id) ?? {
                token:
                  changedGroup && group === 'default'
                    ? String(body.repair.token_id)
                    : String(2000 + repairOperations.size + 1),
                key:
                  changedGroup && group === 'default'
                    ? (previous?.key ??
                      `synthetic-${account}-${Buffer.from(group).toString('hex')}`)
                    : `synthetic-repaired-${account}-${Buffer.from(group).toString('hex')}`,
              };
              repairOperations.set(body.operation_id, operation);
              if (group === lostRepairResponse) {
                lostRepairResponse = '';
                return new Response('{}', { status: 503 });
              }
              return Response.json({
                token_id: operation.token,
                key: operation.key,
                group,
                status: 'active',
                credential_revision: String(Number(body.repair.credential_revision) + 1),
                permission_revision: String(Number(body.repair.credential_revision) + 1),
                auto_groups: group === 'auto' ? ['default'] : [],
              });
            }
            const operation = operations.get(body.operation_id) ?? {
              token: String(1000 + operations.size + 1),
              key: `synthetic-${account}-${Buffer.from(group).toString('hex')}${groupKeySuffix}`,
            };
            operations.set(body.operation_id, operation);
            managedGroups.set(`${account}:${group}`, operation);
            if (group === lostGroupResponse) {
              lostGroupResponse = '';
              return new Response('{}', { status: 503 });
            }
            if (!repairing && (group === missingGroup || group === bootstrapMissingGroup))
              return Response.json(
                {
                  success: false,
                  code: 'canvas_managed_token_missing',
                  data: { token_id: operation.token, credential_revision: '1' },
                },
                { status: 409 },
              );
            if (!repairing && group === otherConflictGroup)
              return Response.json(
                { success: false, code: 'canvas_managed_token_changed' },
                { status: 409 },
              );
            if (!repairing && changedGroup && group === 'default')
              return Response.json(
                {
                  success: false,
                  code: 'canvas_managed_token_group_mismatch',
                  data: { token_id: operation.token, credential_revision: '1' },
                },
                { status: 409 },
              );
            return Response.json({
              token_id: operation.token,
              key: operation.key,
              group: changedGroup ? 'different-group' : group,
              status: 'active',
              credential_revision: 1,
              permission_revision: 1,
              auto_groups: group === 'auto' ? ['default'] : [],
            });
          }
          if (url.pathname === '/v1/canvas/catalog')
            return Response.json({
              models: [
                {
                  id: 'exact-model',
                  media_type: 'text',
                  contract: 'openai-chat-completions',
                  available: true,
                },
              ],
            });
          if (url.pathname === '/api/canvas/revoke') return Response.json({ revoked: true });
          throw new Error('unexpected test path');
        }),
      }),
    });
  });

  /** 完整一次性事务回调，仅使用合成身份和合成 Key。 */
  async function login() {
    const started = await service.start();
    const state = new URL(started.url).searchParams.get('state')!;
    return service.callback(state, 'synthetic-code', started.browser);
  }

  /** Cookie 路由使用与登录签发方相同的密钥和持久会话存储。 */
  function buildSessionApp(logger: BuildAppOptions['logger'] = false) {
    vi.stubEnv('API_JWT_SECRET', jwtSecret);
    return buildApp({
      logger,
      newApiAccount: service,
      authService: auth,
      authStore,
      projectStore: new PrismaProjectStore(prisma),
    });
  }

  it('AGENTS.md 同账号跨设备持久化，并发修改模型偏好互不覆盖', async () => {
    const a = await login();
    const otherDevice = await auth.issueToken((await authStore.findUserById(a.user.id))!);
    selectedUser = 'account-b';
    const b = await login();
    const second = new PrismaClient({ datasources: { db: { url: scopedDatabaseUrl.toString() } } });
    const store = new NewApiAssistantInstructionStore(
      new NewApiAccountService({ ...service.options, prisma: second }),
    );
    const app = buildSessionApp();
    try {
      const url = '/v1/assistant/instructions';
      const headers = (user: { accessToken: string }) => ({
        cookie: `canvas_session=${user.accessToken}`,
      });
      const seed = { enabled: true, content: '合成设备一指令', revision: 0 };
      await prisma.newApiIdentity.update({
        where: { userId: a.user.id },
        data: { preferences: { existing: 'preserve' } },
      });
      const settings = new NewApiAccountSettings(service);
      const [first, racing, model] = await Promise.all([
        app.inject({
          method: 'PATCH',
          url,
          headers: headers(a),
          payload: { expectedAccountId: a.user.id, settings: seed },
        }),
        store.save(a.user.id, { ...seed, content: '合成设备二指令' }),
        newApiRequestUser.run(a.user.id, () => settings.update({ timeoutMs: 90000 })),
      ]);
      expect(first.statusCode).toBe(racing ? 409 : 200);
      const winner = racing ?? { ...seed, revision: 1 };
      expect(await store.get(a.user.id)).toEqual(winner);
      expect(model).not.toHaveProperty('assistantInstructions');
      expect((await service.identity(a.user.id)).preferences).toMatchObject({
        existing: 'preserve',
        timeoutMs: 90000,
        assistantInstructions: winner,
      });
      const read = await app.inject({ url, headers: headers(otherDevice) });
      expect(read.statusCode).toBe(200);
      expect(read.json()).toEqual({ accountId: a.user.id, settings: winner });
      expect((await app.inject({ url, headers: headers(b) })).json()).toEqual({
        accountId: b.user.id,
        settings: { enabled: false, content: '', revision: 0 },
      });
      const cleared = { enabled: false, content: '', revision: 1 };
      expect(await store.save(a.user.id, cleared)).toEqual({ ...cleared, revision: 2 });
      expect(await store.save(a.user.id, seed)).toBeNull();
      expect((await app.inject({ url, headers: headers(a) })).json().settings).toEqual({
        ...cleared,
        revision: 2,
      });
    } finally {
      await second.$disconnect();
      await app.close();
      vi.unstubAllEnvs();
    }
  });

  it('登录入口只转发显式换号提示，非法和重复 prompt 不创建事务', async () => {
    const app = buildApp({
      logger: false,
      newApiAccount: service,
      authService: auth,
      authStore: new PrismaAuthStore(prisma),
      projectStore: new PrismaProjectStore(prisma),
    });
    const before = await prisma.newApiLoginTransaction.count();
    try {
      for (const prompt of [undefined, 'select_account']) {
        const response = await app.inject({
          method: 'GET',
          url: `/v1/auth/newapi/start?next=%2Fsettings${prompt ? `&prompt=${prompt}` : ''}`,
        });
        expect(response.statusCode, response.body).toBe(302);
        const location = new URL(response.headers.location!);
        expect(location.origin).toBe(issuer);
        expect(location.searchParams.get('prompt')).toBe(prompt ?? null);
        expect(location.searchParams.get('code_challenge_method')).toBe('S256');
        expect(location.searchParams.get('redirect_uri')).toBe(
          service.options.client.options.redirectUri,
        );
        expect(response.headers['set-cookie']).toContain('canvas_login=');
        expect(response.headers['set-cookie']).not.toContain('canvas_session=');
      }
      expect(await prisma.newApiLoginTransaction.count()).toBe(before + 2);
      for (const query of [
        'prompt=none',
        'prompt=',
        'prompt=select_account&prompt=select_account',
      ]) {
        expect(
          (await app.inject({ method: 'GET', url: `/v1/auth/newapi/start?${query}` })).statusCode,
        ).toBe(400);
      }
      expect(await prisma.newApiLoginTransaction.count()).toBe(before + 2);
      expect(calls).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it('取消登录只消费本人事务并返回登录页，旧会话保留且拒绝伪造和重放', async () => {
    const app = buildApp({ logger: false, newApiAccount: service, authService: auth });
    const before = {
      identities: await prisma.newApiIdentity.count(),
      sessions: await prisma.authSession.count(),
      groups: await prisma.newApiGroupBinding.count(),
    };
    try {
      const started = await service.start('/settings', 'select_account');
      const state = new URL(started.url).searchParams.get('state')!;
      const url = `/v1/auth/newapi/callback?state=${state}&error=access_denied`;
      const wrongBrowser = await app.inject({
        method: 'GET',
        url,
        headers: { cookie: 'canvas_login=another-browser' },
      });
      expect(wrongBrowser.statusCode).toBe(400);
      const cookie = `canvas_login=${started.browser}; canvas_session=synthetic-current-session`;
      expect(
        (await app.inject({ method: 'GET', url: `${url}&code=ambiguous`, headers: { cookie } }))
          .statusCode,
      ).toBe(400);
      const cancelled = await app.inject({ method: 'GET', url, headers: { cookie } });
      expect(cancelled.statusCode).toBe(302);
      const destination = new URL(cancelled.headers.location!);
      expect(destination.origin).toBe(service.options.webUrl);
      expect(destination.pathname).toBe('/auth/login');
      expect(destination.searchParams.get('next')).toBe('/settings');
      expect(destination.searchParams.get('error')).toBe('login_cancelled');
      expect(cancelled.headers['set-cookie']).toContain('canvas_login=;');
      expect(cancelled.headers['set-cookie']).toContain('Max-Age=0');
      expect(cancelled.headers['set-cookie']).not.toContain('canvas_session=');
      expect((await app.inject({ method: 'GET', url, headers: { cookie } })).statusCode).toBe(400);
      await expect(
        service.callback(state, 'synthetic-code', started.browser),
      ).rejects.toMatchObject({ code: 'invalid_login' });
      expect(await prisma.newApiIdentity.count()).toBe(before.identities);
      expect(await prisma.authSession.count()).toBe(before.sessions);
      expect(await prisma.newApiGroupBinding.count()).toBe(before.groups);
      expect(calls).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it('访问令牌过期后主动退出仍清 Cookie、撤销旧会话', async () => {
    const result = await login();
    const app = buildSessionApp();
    const cookie = `canvas_session=${result.accessToken}`;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 16 * 60000);
    try {
      await expect(auth.verifyAccessToken(result.accessToken)).rejects.toMatchObject({
        code: 'access_token_expired',
      });
      const crossSite = await app.inject({
        method: 'POST',
        url: '/v1/auth/logout',
        headers: { cookie, origin: 'https://other.example.test' },
      });
      expect(crossSite.statusCode).toBe(403);
      expect(crossSite.json()).toMatchObject({ code: 'origin_rejected' });
      expect(crossSite.headers['set-cookie']).toBeUndefined();
      await expect(auth.verifySessionForRefresh(result.accessToken)).resolves.toMatchObject({
        user: { id: result.user.id },
      });
      const response = await app.inject({
        method: 'POST',
        url: '/v1/auth/logout',
        headers: { cookie },
      });
      expect(response.statusCode).toBe(200);
      expect(response.headers['set-cookie']).toContain('Max-Age=0');
      const replay = await app.inject({
        method: 'POST',
        url: '/v1/auth/refresh',
        headers: { cookie },
      });
      expect(replay.statusCode).toBe(401);
      expect(replay.json()).toMatchObject({ code: 'session_revoked' });
    } finally {
      clock.mockRestore();
      vi.unstubAllEnvs();
      await app.close();
    }
  });

  it('旧 7 天会话在上游复核后延长至 grant 到期，但已轮换 Cookie 不可复用', async () => {
    grantLifetimeMs = 25 * 86400000;
    const result = await login();
    expect(Date.parse(result.refreshExpiresAt) - Date.now()).toBeGreaterThan(24 * 86400000);
    const user = await authStore.findUserById(result.user.id);
    const legacy = await auth.issueToken(user!, new Date(Date.now() + 7 * 86400000));
    const app = buildSessionApp();
    const cookie = `canvas_session=${legacy.accessToken}`;
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/v1/auth/refresh',
        headers: { cookie },
      });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).not.toHaveProperty('accessToken');
      const maxAge = Number(String(response.headers['set-cookie']).match(/Max-Age=(\d+)/)?.[1]);
      expect(maxAge).toBeGreaterThan(7 * 86400);
      const renewed = String(response.headers['set-cookie']).split(';')[0]!;
      expect(renewed).not.toBe(cookie);
      const session = (await auth.verifyAccessToken(decodeURIComponent(renewed.split('=')[1]!)))
        .session;
      expect(session?.absoluteExpiresAt?.toISOString()).toBe(result.refreshExpiresAt);
      const replay = await app.inject({
        method: 'POST',
        url: '/v1/auth/refresh',
        headers: { cookie },
      });
      expect(replay.statusCode).toBe(401);
      expect(replay.json()).toMatchObject({ code: 'session_revoked' });
    } finally {
      vi.unstubAllEnvs();
      await app.close();
    }
  });

  it('访问令牌过期后仅续期入口可使用原 Cookie，轮换撤销旧会话且失败不续期', async () => {
    vi.stubEnv('API_JWT_SECRET', 'synthetic-account-jwt');
    const result = await login();
    const app = buildApp({
      newApiAccount: service,
      authService: auth,
      authStore: new PrismaAuthStore(prisma),
      projectStore: new PrismaProjectStore(prisma),
    });
    const original = `canvas_session=${result.accessToken}`;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 16 * 60000);
    try {
      expect(
        (await app.inject({ url: '/v1/auth/me', headers: { cookie: original } })).statusCode,
      ).toBe(401);
      const refreshed = await app.inject({
        method: 'POST',
        url: '/v1/auth/refresh',
        headers: { cookie: original },
      });
      expect(refreshed.statusCode, refreshed.body).toBe(200);
      expect(refreshed.json()).not.toHaveProperty('accessToken');
      const renewed = String(refreshed.headers['set-cookie']).split(';')[0]!;
      expect(
        (
          await app.inject({
            method: 'POST',
            url: '/v1/auth/refresh',
            headers: { cookie: original },
          })
        ).statusCode,
      ).toBe(401);
      unavailable = true;
      const failed = await app.inject({
        method: 'POST',
        url: '/v1/auth/refresh',
        headers: { cookie: renewed },
      });
      expect(failed.statusCode, failed.body).toBe(503);
      expect(failed.headers['set-cookie']).toBeUndefined();
      clock.mockReturnValue(Date.now() + 8 * 86400000);
      expect(
        (
          await app.inject({
            method: 'POST',
            url: '/v1/auth/refresh',
            headers: { cookie: renewed },
          })
        ).statusCode,
      ).toBe(401);
    } finally {
      clock.mockRestore();
      vi.unstubAllEnvs();
      await app.close();
    }
  });

  it('无邮箱可登录；首次全部纳入组建 Key；排除精确名称且重复刷新不增加关系', async () => {
    const result = await login();
    expect(result.user.email).toBeUndefined();
    const before = await service.status(result.user.id);
    expect(before.groups.map((group) => group.group).sort()).toEqual([
      'auto',
      'default',
      '神秘分组2',
    ]);
    expect(operations.size).toBe(3);
    await Promise.all([service.synchronize(result.user.id), service.synchronize(result.user.id)]);
    expect(operations.size).toBe(3);
    expect(
      (await service.status(result.user.id)).groups.map((group) => group.credentialId),
    ).toEqual(before.groups.map((group) => group.credentialId));
    expect(calls.filter((call) => call.endsWith('/groups/神秘分组'))).toEqual([]);
    expect(await service.models(result.user.id)).toHaveLength(3);
    groups.push('added');
    await service.synchronize(result.user.id);
    expect(operations.size).toBe(4);
    const walletTables = await prisma.$queryRaw<Array<{ count: bigint }>>`
      SELECT COUNT(*) FROM information_schema.tables
      WHERE table_schema = current_schema() AND table_name IN ('wallets', 'wallet_entries')
    `;
    expect(Number(walletTables[0]?.count)).toBe(0);
  });

  it('权威目录删除分组后清除当前入口并保留历史凭据，同名重建不恢复旧快照', async () => {
    const account = await login();
    const identity = await service.identity(account.user.id);
    const binding = await prisma.newApiGroupBinding.findUniqueOrThrow({
      where: { identityId_group: { identityId: identity.id, group: 'default' } },
      include: { credential: true },
    });
    const credential = binding.credential!;
    const project = await new PrismaProjectStore(prisma).create(
      { name: 'Removed group authorization' },
      { ownerId: account.user.id },
    );
    const snapshot: RunSnapshot = {
      projectId: project.id,
      canvasRevision: 1,
      targetNodeId: 'target',
      modelAlias: 'exact-model',
      parameters: {},
      submittedAt: new Date().toISOString(),
      inputs: [],
      edges: [],
      credentialId: credential.id,
      credentialVersion: credential.version,
      nodes: [
        {
          id: 'target',
          type: 'text',
          position: { x: 0, y: 0 },
          data: {
            label: 'Removed group',
            mediaType: 'text',
            mode: 'generate',
            modelAlias: 'exact-model',
          },
        },
      ],
      executionBindings: {
        target: {
          credentialId: credential.id,
          credentialVersion: credential.version,
          modelAlias: 'exact-model',
          mediaType: 'text',
          contract: 'openai-chat-completions',
          authority: authority(identity, binding),
        },
      },
    };

    unavailable = true;
    await expect(service.synchronize(account.user.id)).rejects.toMatchObject({ status: 503 });
    unavailable = false;
    expect(
      await prisma.newApiGroupBinding.findUniqueOrThrow({ where: { id: binding.id } }),
    ).toMatchObject({ status: 'active', credentialId: credential.id });
    await service.synchronize(account.user.id);

    await prisma.newApiGroupBinding.update({
      where: { id: binding.id },
      data: {
        catalog: {
          models: [
            {
              id: 'stale-model',
              media_type: 'text',
              contract: 'openai-chat-completions',
              available: true,
            },
          ],
        },
      },
    });
    groups = groups.filter((group) => group !== 'default');
    await service.synchronize(account.user.id);

    const removed = await prisma.newApiGroupBinding.findUniqueOrThrow({
      where: { id: binding.id },
      include: { credential: true },
    });
    expect(removed).toMatchObject({
      status: 'removed',
      credentialId: credential.id,
      autoGroups: [],
      catalog: null,
      repairState: null,
    });
    expect(removed.credential!.version).toBeGreaterThan(credential.version);
    expect((await service.status(account.user.id)).groups).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ group: 'default' })]),
    );
    await expect(service.models(account.user.id, undefined, credential.id)).rejects.toMatchObject({
      code: 'credential_not_found',
    });
    await expect(service.validateGroup(account.user.id, credential.id)).rejects.toMatchObject({
      code: 'credential_not_found',
    });
    const settings = new NewApiAccountSettings(service);
    await newApiRequestUser.run(account.user.id, async () => {
      expect(await settings.hasCredential(credential.id)).toBe(false);
      expect(await settings.listCredentials()).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ id: credential.id })]),
      );
    });
    const execution = new PrismaExecutionService(prisma);
    const removedRunId = `removed-${randomUUID()}`;
    await expect(
      execution.createSubmission({
        runId: removedRunId,
        userId: account.user.id,
        snapshot,
        queueName: 'removed-group-test',
        payload: {
          runId: removedRunId,
          userId: account.user.id,
          snapshot,
          attempt: 1,
          provider: 'newapi',
          cancelRequested: false,
        },
      }),
    ).rejects.toMatchObject({ code: 'binding_changed' });

    groupKeySuffix = '-restored';
    groups.push('default');
    failGroup = 'default';
    expect(
      (await service.synchronize(account.user.id)).groups.find(
        (group) => group.group === 'default',
      ),
    ).toMatchObject({ status: 'unavailable' });
    failGroup = '';
    await service.synchronize(account.user.id);
    const restored = await prisma.newApiGroupBinding.findUniqueOrThrow({
      where: { id: binding.id },
      include: { credential: true },
    });
    expect(restored).toMatchObject({
      status: 'active',
      credentialId: credential.id,
      catalog: { models: [expect.objectContaining({ id: 'exact-model' })] },
    });
    expect(restored.credential!.version).toBeGreaterThan(credential.version);
    expect(keyring.decrypt(restored.credential!.encryptedApiKey).plaintext).toContain('-restored');
    expect(JSON.stringify(restored.catalog)).not.toContain('stale-model');
    const archived = await prisma.newApiCredentialRotation.findUniqueOrThrow({
      where: {
        credentialId_fromVersion: { credentialId: credential.id, fromVersion: credential.version },
      },
    });
    expect(archived.encryptedApiKey).toBe(credential.encryptedApiKey);
    expect(archived.kind).toBe('superseded');
    const restoredHistory = await prisma.newApiCredentialRotation.findUniqueOrThrow({
      where: {
        credentialId_fromVersion: {
          credentialId: credential.id,
          fromVersion: removed.credential!.version,
        },
      },
    });
    expect(restoredHistory).toMatchObject({
      kind: 'synchronize',
      encryptedApiKey: credential.encryptedApiKey,
    });
    await newApiRequestUser.run(account.user.id, async () => {
      await expect(
        settings.getProviderCredentials({
          credentialId: credential.id,
          credentialVersion: restored.credential!.version,
        }),
      ).resolves.toMatchObject({ apiKey: expect.stringContaining('-restored') });
    });
    const restoredRunId = `restored-old-${randomUUID()}`;
    await expect(
      execution.createSubmission({
        runId: restoredRunId,
        userId: account.user.id,
        snapshot,
        queueName: 'removed-group-test',
        payload: {
          runId: restoredRunId,
          userId: account.user.id,
          snapshot,
          attempt: 1,
          provider: 'newapi',
          cancelRequested: false,
        },
      }),
    ).rejects.toMatchObject({ code: 'binding_changed' });
  });

  it('较早账号目录迟到时不能创建较新目录已排除的分组', async () => {
    const account = await login();
    const originalAccount = service.options.client.account.bind(service.options.client);
    let release!: () => void;
    let requested!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      requested = resolve;
    });
    let first = true;
    vi.spyOn(service.options.client, 'account').mockImplementation(async (token) => {
      const state = await originalAccount(token);
      if (first) {
        first = false;
        requested();
        await blocked;
      }
      return state;
    });

    groups.push('late-only');
    const older = service.synchronize(account.user.id);
    await started;
    groups = groups.filter((group) => group !== 'late-only');
    await service.synchronize(account.user.id);
    release();
    await older;

    const identity = await service.identity(account.user.id);
    expect(
      await prisma.newApiGroupBinding.findUnique({
        where: { identityId_group: { identityId: identity.id, group: 'late-only' } },
      }),
    ).toBeNull();
    expect((await service.status(account.user.id)).groups).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ group: 'late-only' })]),
    );
  });

  it('删除全部分组后返回空目录，改名的新分组可独立纳入', async () => {
    const account = await login();
    groups = [];
    expect((await service.synchronize(account.user.id)).groups).toEqual([]);
    expect(await service.models(account.user.id)).toEqual([]);
    await newApiRequestUser.run(account.user.id, async () => {
      expect(await new NewApiAccountSettings(service).listCredentials()).toEqual([]);
    });
    groups = ['renamed-group'];
    const updated = await service.synchronize(account.user.id);
    expect(updated.groups).toEqual([
      expect.objectContaining({ group: 'renamed-group', status: 'active' }),
    ]);
  });

  it('同名分组重新纳入但 Key 缺失时仍恢复新 Key，旧版本保持归档', async () => {
    const account = await login();
    const identity = await service.identity(account.user.id);
    const original = await prisma.newApiGroupBinding.findUniqueOrThrow({
      where: { identityId_group: { identityId: identity.id, group: 'default' } },
      include: { credential: true },
    });
    groups = groups.filter((group) => group !== 'default');
    await service.synchronize(account.user.id);
    groups.push('default');
    missingGroup = 'default';
    const status = await service.synchronize(account.user.id);
    expect(status.groups.find((entry) => entry.group === 'default')).toMatchObject({
      status: 'active',
      repairPending: false,
    });
    expect(repairRequests).toHaveLength(1);
    const restored = await prisma.newApiGroupBinding.findUniqueOrThrow({
      where: { id: original.id },
      include: { credential: true },
    });
    expect(restored.credential!.version).toBeGreaterThan(original.credential!.version);
    expect(restored.upstreamTokenId).not.toBe(original.upstreamTokenId);
  });

  it('删除分组时归档正在恢复的操作，迟到回包不能重建目录', async () => {
    const account = await login();
    const identity = await service.identity(account.user.id);
    const binding = await prisma.newApiGroupBinding.findUniqueOrThrow({
      where: { identityId_group: { identityId: identity.id, group: 'default' } },
    });
    const originalRepair = service.options.client.repairGroup.bind(service.options.client);
    let release!: () => void;
    let requested!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      requested = resolve;
    });
    vi.spyOn(service.options.client, 'repairGroup').mockImplementation(async (...args) => {
      const remote = await originalRepair(...args);
      requested();
      await blocked;
      return remote;
    });
    missingGroup = 'default';
    const older = service.synchronize(account.user.id);
    await started;
    try {
      groups = [];
      await service.synchronize(account.user.id);
    } finally {
      release();
    }
    await older;
    expect((await service.status(account.user.id)).groups).toEqual([]);
    expect(await service.models(account.user.id)).toEqual([]);
    expect(
      await prisma.newApiGroupBinding.findUniqueOrThrow({ where: { id: binding.id } }),
    ).toMatchObject({ status: 'removed', catalog: null, repairState: null });
    const archived = await prisma.newApiCredentialRotation.findFirstOrThrow({
      where: { bindingId: binding.id },
    });
    expect(archived.kind).toBe('superseded');
    expect(archived.completedAt).not.toBeNull();
  });

  it.each([401, 503])('迟到的分组验证 %s 不覆盖新同步或撤销当前会话', async (status) => {
    const account = await login();
    const credentialId = (await service.status(account.user.id)).groups[0]!.credentialId!;
    const originalAccount = service.options.client.account.bind(service.options.client);
    let release!: () => void;
    let requested!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      requested = resolve;
    });
    let first = true;
    vi.spyOn(service.options.client, 'account').mockImplementation(async (...args) => {
      if (!first) return originalAccount(...args);
      first = false;
      requested();
      await blocked;
      throw new NewApiAccountError('delayed_failure', '合成迟到错误', status);
    });
    const older = service.validateGroup(account.user.id, credentialId).catch((error) => error);
    await started;
    try {
      await service.synchronize(account.user.id);
    } finally {
      release();
    }
    expect(await older).toMatchObject({ status });
    expect(await service.identity(account.user.id)).toMatchObject({
      status: 'active',
      syncError: null,
    });
    expect((await auth.verifyAccessToken(account.accessToken)).user.id).toBe(account.user.id);
  });

  it('两个同名账号不会合并；目录与设置不允许跨用户引用', async () => {
    const a = await login();
    selectedUser = 'account-b';
    const b = await login();
    expect(a.user.id).not.toBe(b.user.id);
    const aModels = await service.models(a.user.id);
    const bModels = await service.models(b.user.id);
    expect(aModels[0]!.credentialId).not.toBe(bModels[0]!.credentialId);
    await expect(
      service.models(b.user.id, undefined, aModels[0]!.credentialId),
    ).rejects.toMatchObject({ code: 'credential_not_found' });
    const settings = new NewApiAccountSettings(service);
    await newApiRequestUser.run(b.user.id, async () => {
      expect(await settings.hasCredential(aModels[0]!.credentialId!)).toBe(false);
    });
    await expect(settings.get()).rejects.toMatchObject({ code: 'authentication_required' });
  });

  it('跨账号导入保留模型建议但不继承分组凭据，重选前不创建运行授权', async () => {
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('WORKER_PROVIDER', 'newapi');
    vi.stubEnv('API_JWT_SECRET', 'synthetic-account-jwt');
    const accountA = await login();
    selectedUser = 'account-b';
    const accountB = await login();
    const accountAGroups = (await service.status(accountA.user.id)).groups;
    const accountBGroups = (await service.status(accountB.user.id)).groups;
    const accountBModels = await service.models(accountB.user.id, 'text');
    const accountACredential = accountAGroups.find(
      (entry) => entry.group === 'default',
    )?.credentialId;
    const accountBCredential = accountBGroups.find(
      (entry) => entry.group === 'default',
    )?.credentialId;
    expect(accountACredential).toBeTruthy();
    expect(accountBCredential).toBeTruthy();
    expect(accountBGroups.filter((entry) => entry.credentialId)).toHaveLength(3);
    expect(accountBModels.filter((entry) => entry.id === 'exact-model')).toHaveLength(3);

    const projects = new PrismaProjectStore(prisma);
    const runs = new MemoryRunService({ providerName: 'newapi' });
    const createRun = vi.spyOn(runs, 'create');
    const app = buildApp({
      logger: false,
      newApiAccount: service,
      authService: auth,
      authStore: new PrismaAuthStore(prisma),
      projectStore: projects,
      runService: runs,
    });
    const cookieA = `canvas_session=${accountA.accessToken}`;
    const cookieB = `canvas_session=${accountB.accessToken}`;
    try {
      const sourceProjectResponse = await app.inject({
        method: 'POST',
        url: '/v1/projects',
        headers: { cookie: cookieA },
        payload: { name: '账号 A 导出源' },
      });
      expect(sourceProjectResponse.statusCode, sourceProjectResponse.body).toBe(201);
      const sourceProjectId = sourceProjectResponse.json().project.id as string;
      const sourceCanvas = {
        revision: 0,
        nodes: [
          {
            id: 'shared-text-node',
            type: 'text',
            position: { x: 160, y: 240 },
            data: {
              label: '必须保留的正文',
              mediaType: 'text',
              mode: 'generate',
              prompt: 'Preserve this exact imported content.',
              modelAlias: 'exact-model',
              credentialId: accountACredential,
              parameters: { temperature: 0.35 },
            },
          },
        ],
        edges: [],
      };
      const savedCanvas = await app.inject({
        method: 'PATCH',
        url: `/v1/projects/${sourceProjectId}/canvas`,
        headers: { cookie: cookieA },
        payload: sourceCanvas,
      });
      expect(savedCanvas.statusCode, savedCanvas.body).toBe(200);
      const savedDefault = await app.inject({
        method: 'PATCH',
        url: `/v1/projects/${sourceProjectId}/models/defaults`,
        headers: { cookie: cookieA },
        payload: {
          text: { modelAlias: 'exact-model', credentialId: accountACredential },
        },
      });
      expect(savedDefault.statusCode, savedDefault.body).toBe(200);
      expect(savedDefault.json().defaults).toEqual({
        text: { modelAlias: 'exact-model', credentialId: accountACredential },
      });

      const exported = await app.inject({
        method: 'GET',
        url: `/v1/projects/${sourceProjectId}/export/workflow`,
        headers: { cookie: cookieA },
      });
      expect(exported.statusCode, exported.body).toBe(200);
      const workflow = exported.json();
      expect(workflow.canvas.nodes[0]).toMatchObject({
        id: 'shared-text-node',
        position: { x: 160, y: 240 },
        data: {
          label: '必须保留的正文',
          prompt: 'Preserve this exact imported content.',
          modelAlias: 'exact-model',
          parameters: { temperature: 0.35 },
        },
      });
      expect(workflow.modelDefaults).toEqual({ text: { modelAlias: 'exact-model' } });
      for (const credentialId of accountAGroups.flatMap((entry) =>
        entry.credentialId ? [entry.credentialId] : [],
      )) {
        expect(exported.body).not.toContain(credentialId);
      }

      const targetProjectResponse = await app.inject({
        method: 'POST',
        url: '/v1/projects',
        headers: { cookie: cookieB },
        payload: { name: '账号 B 导入目标' },
      });
      expect(targetProjectResponse.statusCode, targetProjectResponse.body).toBe(201);
      const targetProjectId = targetProjectResponse.json().project.id as string;
      const imported = await app.inject({
        method: 'POST',
        url: `/v1/projects/${targetProjectId}/import/workflow`,
        headers: { cookie: cookieB },
        payload: { workflow, expectedRevision: 0 },
      });
      expect(imported.statusCode, imported.body).toBe(200);
      const importedNodeId = imported.json().canvas.nodes[0].id as string;
      expect(importedNodeId).not.toBe('shared-text-node');
      expect(imported.json().nodeIdMap).toEqual({ 'shared-text-node': importedNodeId });
      expect(imported.json().canvas.nodes[0]).toMatchObject({
        position: { x: 160, y: 240 },
        data: {
          label: '必须保留的正文',
          prompt: 'Preserve this exact imported content.',
          modelAlias: 'exact-model',
          parameters: { temperature: 0.35 },
        },
      });
      expect(imported.json().canvas.nodes[0].data).not.toHaveProperty('credentialId');
      expect(imported.json().modelDefaults).toEqual({ text: 'exact-model' });
      expect(imported.json().issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: 'MODEL_SELECTION_REQUIRED',
            nodeId: importedNodeId,
            modelAlias: 'exact-model',
          }),
          expect.objectContaining({
            code: 'MODEL_SELECTION_REQUIRED',
            mediaType: 'text',
            modelAlias: 'exact-model',
          }),
        ]),
      );
      for (const credentialId of accountAGroups.flatMap((entry) =>
        entry.credentialId ? [entry.credentialId] : [],
      )) {
        expect(imported.body).not.toContain(credentialId);
      }
      expect(
        (await projects.getCanvas(sourceProjectId, { ownerId: accountA.user.id }))?.nodes[0]?.id,
      ).toBe('shared-text-node');
      expect(
        (await projects.getCanvas(targetProjectId, { ownerId: accountB.user.id }))?.nodes[0]?.id,
      ).toBe(importedNodeId);

      const rejectedRun = await app.inject({
        method: 'POST',
        url: `/v1/nodes/${importedNodeId}/runs`,
        headers: { cookie: cookieB },
        payload: { projectId: targetProjectId },
      });
      expect(rejectedRun.statusCode, rejectedRun.body).toBe(400);
      expect(rejectedRun.json()).toMatchObject({ code: 'model_unavailable' });
      expect(createRun).not.toHaveBeenCalled();
      expect(await runs.listByProject(targetProjectId)).toEqual([]);
      expect(await prisma.run.count({ where: { projectId: targetProjectId } })).toBe(0);
      expect(
        await prisma.executionAuthorization.count({ where: { projectId: targetProjectId } }),
      ).toBe(0);

      const foreignDefault = await app.inject({
        method: 'PATCH',
        url: `/v1/projects/${targetProjectId}/models/defaults`,
        headers: { cookie: cookieB },
        payload: {
          text: { modelAlias: 'exact-model', credentialId: accountACredential },
        },
      });
      expect(foreignDefault.statusCode, foreignDefault.body).toBe(404);
      expect(foreignDefault.json()).toMatchObject({ code: 'credential_not_found' });
      expect(
        await projects.getModelDefaults(targetProjectId, { ownerId: accountB.user.id }),
      ).toEqual({ text: 'exact-model' });

      const ownDefault = await app.inject({
        method: 'PATCH',
        url: `/v1/projects/${targetProjectId}/models/defaults`,
        headers: { cookie: cookieB },
        payload: {
          text: { modelAlias: 'exact-model', credentialId: accountBCredential },
        },
      });
      expect(ownDefault.statusCode, ownDefault.body).toBe(200);
      expect(ownDefault.json().defaults).toEqual({
        text: { modelAlias: 'exact-model', credentialId: accountBCredential },
      });
    } finally {
      await app.close();
      vi.unstubAllEnvs();
    }
  });

  it('导入默认模型写入失败时回滚画布、默认模型及版本，修复后可原版本重试', async () => {
    vi.stubEnv('WORKER_PROVIDER', 'newapi');
    vi.stubEnv('API_JWT_SECRET', 'synthetic-account-jwt');
    const session = await login();
    const owner = { ownerId: session.user.id };
    const projects = new PrismaProjectStore(prisma);
    const project = await projects.create({ name: 'Atomic workflow import' }, owner);
    const originalCanvas = await projects.updateCanvas(
      project.id,
      { revision: 0, nodes: [], edges: [], groups: [] },
      owner,
    );
    const originalDefaults = await projects.updateModelDefaults(
      project.id,
      { text: 'original-model', image: 'retained-image' },
      owner,
    );
    const originalProject = await projects.get(project.id, owner);
    const app = buildApp({
      logger: false,
      newApiAccount: service,
      authService: auth,
      authStore: new PrismaAuthStore(prisma),
      projectStore: projects,
    });
    const workflow = {
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      project,
      canvas: {
        revision: 0,
        nodes: [
          {
            id: randomUUID(),
            type: 'text',
            position: { x: 15, y: 30 },
            data: { label: 'Imported node', mediaType: 'text', mode: 'generate' },
          },
        ],
        edges: [],
      },
      modelDefaults: { text: 'reject-import' },
      runs: [],
      results: [],
    };
    try {
      // 仅在随机测试 schema 中拒绝该默认值，让真实数据库在写入阶段失败。
      await prisma.$executeRawUnsafe(
        `ALTER TABLE project_model_defaults ADD CONSTRAINT import_failure_fixture CHECK ("modelAlias" <> 'reject-import')`,
      );
      const failed = await app.inject({
        method: 'POST',
        url: `/v1/projects/${project.id}/import/workflow`,
        headers: { cookie: `canvas_session=${session.accessToken}` },
        payload: { workflow, expectedRevision: originalCanvas.revision },
      });
      expect(failed.statusCode, failed.body).toBe(500);
      expect(await projects.getCanvas(project.id, owner)).toEqual(originalCanvas);
      expect(await projects.getModelDefaults(project.id, owner)).toEqual(originalDefaults);
      expect(await projects.get(project.id, owner)).toEqual(originalProject);
      await prisma.$executeRawUnsafe(
        'ALTER TABLE project_model_defaults DROP CONSTRAINT import_failure_fixture',
      );
      const imported = await app.inject({
        method: 'POST',
        url: `/v1/projects/${project.id}/import/workflow`,
        headers: { cookie: `canvas_session=${session.accessToken}` },
        payload: { workflow, expectedRevision: originalCanvas.revision },
      });
      expect(imported.statusCode, imported.body).toBe(200);
      expect(imported.json().canvas).toMatchObject({
        revision: originalCanvas.revision + 1,
        nodes: workflow.canvas.nodes,
      });
      expect(imported.json().modelDefaults).toEqual({
        text: 'reject-import',
        image: 'retained-image',
      });
    } finally {
      await prisma.$executeRawUnsafe(
        'ALTER TABLE project_model_defaults DROP CONSTRAINT IF EXISTS import_failure_fixture',
      );
      await app.close();
      vi.unstubAllEnvs();
    }
  });

  it('导入拒绝外人素材及失效版本，保留本人图片来源版本且不复制运行或资产', async () => {
    vi.stubEnv('WORKER_PROVIDER', 'newapi');
    vi.stubEnv('API_JWT_SECRET', 'synthetic-account-jwt');
    const a = await login();
    selectedUser = 'account-b';
    const b = await login();
    const owner = { ownerId: b.user.id };
    const projects = new PrismaProjectStore(prisma);
    const assets = new PrismaAssetStore(prisma, { blobStore: new MemoryBlobStore() });
    const source = await projects.create({ name: 'Private source' }, { ownerId: a.user.id });
    const target = await projects.create({ name: 'Import reference target' }, owner);
    const foreignAsset = await assets.create({
      ownerId: a.user.id,
      projectId: source.id,
      name: 'Private image',
      mediaType: 'image',
      mimeType: 'image/png',
      content: Buffer.from('private-image'),
    });
    const ownAsset = await assets.create({
      ownerId: b.user.id,
      name: 'Own image',
      mediaType: 'image',
      mimeType: 'image/png',
      content: Buffer.from('original-image'),
    });
    await assets.createVersion(ownAsset.id, { content: Buffer.from('new-image') }, owner);
    const beforeCanvas = await projects.getCanvas(target.id, owner);
    const beforeCounts = { assets: await prisma.asset.count(), runs: await prisma.run.count() };
    const app = buildApp({
      logger: false,
      newApiAccount: service,
      authService: auth,
      authStore: new PrismaAuthStore(prisma),
      projectStore: projects,
      assetStore: assets,
    });
    const workflow = {
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      project: source,
      canvas: {
        revision: 0,
        nodes: [
          {
            id: 'source-image',
            type: 'image',
            position: { x: 1, y: 2 },
            data: { label: 'Image', mediaType: 'image', mode: 'source' },
          },
        ],
        edges: [],
      },
      modelDefaults: { text: 'exact-model' },
      runs: [{ id: 'exported-run' }],
      results: [{ runId: 'exported-run', asset: { assetId: foreignAsset.id, version: 1 } }],
    };
    try {
      for (const data of [
        { assetId: foreignAsset.id },
        {
          resourceRefs: [
            { id: 'ref', assetId: foreignAsset.id, mediaType: 'image', name: 'Reference' },
          ],
        },
        { imageEditSource: { sourceNodeId: 'source-image', assetId: foreignAsset.id, version: 1 } },
        { imageEditSource: { sourceNodeId: 'source-image', assetId: ownAsset.id, version: 99 } },
      ]) {
        const result = await app.inject({
          method: 'POST',
          url: `/v1/projects/${target.id}/import/workflow`,
          headers: { cookie: `canvas_session=${b.accessToken}` },
          payload: {
            ...workflow,
            canvas: {
              ...workflow.canvas,
              nodes: [
                {
                  ...workflow.canvas.nodes[0],
                  data: { ...workflow.canvas.nodes[0].data, ...data },
                },
              ],
            },
          },
        });
        expect(result.statusCode, result.body).toBe(400);
        expect(result.json().code).toBe('asset_unavailable');
        expect(await projects.getCanvas(target.id, owner)).toEqual(beforeCanvas);
        expect(await projects.getModelDefaults(target.id, owner)).toEqual({});
      }
      const imported = await app.inject({
        method: 'POST',
        url: `/v1/projects/${target.id}/import/workflow`,
        headers: { cookie: `canvas_session=${b.accessToken}` },
        payload: {
          ...workflow,
          canvas: {
            ...workflow.canvas,
            nodes: [
              {
                ...workflow.canvas.nodes[0],
                data: {
                  ...workflow.canvas.nodes[0].data,
                  assetId: ownAsset.id,
                  resourceRefs: [
                    {
                      id: 'ref',
                      assetId: ownAsset.id,
                      assetVersion: 1,
                      mediaType: 'image',
                      name: 'Reference',
                    },
                  ],
                  imageEditSource: {
                    sourceNodeId: 'source-image',
                    assetId: ownAsset.id,
                    version: 1,
                    sourceKind: 'result',
                  },
                },
              },
            ],
          },
        },
      });
      expect(imported.statusCode, imported.body).toBe(200);
      const nodeId = imported.json().nodeIdMap['source-image'];
      const saved = await projects.getCanvas(target.id, owner);
      expect(saved?.nodes[0].data).toMatchObject({
        assetId: ownAsset.id,
        resourceRefs: [{ assetId: ownAsset.id, assetVersion: 1 }],
        imageEditSource: {
          sourceNodeId: nodeId,
          assetId: ownAsset.id,
          version: 1,
          sourceKind: 'result',
        },
      });
      expect(await assets.getOwnership(foreignAsset.id)).toEqual({
        ownerId: a.user.id,
        projectId: source.id,
      });
      expect(await assets.getOwnership(ownAsset.id)).toEqual({
        ownerId: b.user.id,
        projectId: null,
      });
      expect({ assets: await prisma.asset.count(), runs: await prisma.run.count() }).toEqual(
        beforeCounts,
      );
      expect(await assets.getVersionContent(ownAsset.id, 1, owner)).toEqual(
        Buffer.from('original-image'),
      );
    } finally {
      await app.close();
      vi.unstubAllEnvs();
    }
  });

  it('上游修改邮箱昵称不改变资源归属，同邮箱的新 ID 仍是独立用户', async () => {
    const first = await login();
    const projects = new PrismaProjectStore(prisma);
    const project = await projects.create(
      { name: 'Identity profile ownership' },
      { ownerId: first.user.id },
    );
    const credentials = (await service.status(first.user.id)).groups.map(
      (entry) => entry.credentialId,
    );
    profile = { display_name: 'renamed-user', email: 'same-mail@example.test' };
    const renamed = await login();
    expect(renamed.user).toMatchObject({
      id: first.user.id,
      email: profile.email,
      displayName: profile.display_name,
    });
    expect(
      (await service.status(renamed.user.id)).groups.map((entry) => entry.credentialId),
    ).toEqual(credentials);
    expect(await projects.get(project.id, { ownerId: renamed.user.id })).toBeDefined();
    selectedUser = 'account-b';
    const recreated = await login();
    expect(recreated.user.id).not.toBe(first.user.id);
    expect(recreated.user.email).toBe(renamed.user.email);
    expect(await projects.get(project.id, { ownerId: recreated.user.id })).toBeUndefined();
  });

  it('批量保存诊断区分历史标记清理和坐标变化，仅记录成功提交的计数', async () => {
    const session = await login();
    const store = new PrismaProjectStore(prisma);
    const owner = { ownerId: session.user.id };
    const project = await store.create({ name: 'Batch diagnostic' }, owner);
    const nodes = Array.from({ length: 114 }, (_, i) => ({
      id: `diagnostic-node-${i}`,
      type: 'text' as const,
      position: { x: i + 0.125, y: i * 0.37 },
      ...(i % 2 ? { width: 311.25, height: 222 } : {}),
      data: {
        label: 'Synthetic label',
        mediaType: 'text' as const,
        mode: 'generate' as const,
        prompt: 'synthetic private prompt',
        parameters: { beta: 1, alpha: 2 },
        ...(i < 61 ? { stale: true } : {}),
      },
    }));
    await store.updateCanvas(project.id, { revision: 0, nodes, edges: [] }, owner);
    const logs: string[] = [];
    const app = buildSessionApp({ stream: { write: (line) => logs.push(line) } });
    try {
      const url = `/v1/projects/${project.id}/canvas`;
      const headers = { cookie: `canvas_session=${session.accessToken}` };
      const save = (path: string, payload: object) =>
        app.inject({ method: 'PATCH', url: url + path, headers, payload });
      const document = (await store.getCanvas(project.id, owner))!;
      for (const node of document.nodes) {
        delete node.data.stale;
        node.data.parameters = { alpha: 2, beta: 1 };
      }
      expect((await save('', document)).statusCode).toBe(200);
      expect((await save('', { ...document, revision: 2 })).statusCode).toBe(200);
      const positions = nodes.slice(0, 2).map(({ id }) => ({ id, x: -101.625, y: 1 }));
      const move = { revision: 3, positions };
      expect((await save('/positions', move)).statusCode).toBe(200);
      expect((await save('/positions', move)).statusCode).toBe(409);
      const batches = logs.filter((line) => line.includes('canvas batch saved'));
      expect(batches.map((line) => JSON.parse(line))).toEqual([
        expect.objectContaining({
          mode: 'full',
          revision: 2,
          nodeChanges: {
            updated: 61,
            moved: 0,
            resized: 0,
            removedStale: 61,
            parametersPresenceChanged: 0,
          },
        }),
        expect.objectContaining({ mode: 'positions', revision: 4, updatedCount: 2 }),
      ]);
      expect(batches.join('')).not.toMatch(
        /diagnostic-node|Synthetic label|private prompt|-101\.625/,
      );
    } finally {
      await app.close();
      vi.unstubAllEnvs();
    }
  });

  it('千节点坐标保存跨批回滚，同一修订并发写入仅一个生效', async () => {
    const session = await login();
    const store = new PrismaProjectStore(prisma);
    const owner = { ownerId: session.user.id };
    const project = await store.create({ name: 'Position patch' }, owner);
    const nodes = Array.from({ length: 1033 }, (_, i) => ({
      id: `move-${i}`,
      type: 'text' as const,
      position: { x: i, y: i },
      data: {
        label: `Text ${i}`,
        mediaType: 'text' as const,
        mode: 'generate' as const,
        prompt: 'p'.repeat(2048),
      },
    }));
    await store.updateCanvas(project.id, { revision: 0, nodes, edges: [] }, owner);
    const positions = nodes.map(({ id }, i) => ({ id, x: -i - 0.25, y: i + 0.5 }));
    const app = buildSessionApp();
    try {
      const patch = (items: typeof positions, revision = 1) =>
        app.inject({
          method: 'PATCH',
          url: `/v1/projects/${project.id}/canvas/positions`,
          headers: { cookie: `canvas_session=${session.accessToken}` },
          payload: { revision, positions: items },
        });
      const invalid = await patch([...positions, { id: 'absent', x: 1, y: 1 }]);
      expect(invalid.statusCode).toBe(400);
      expect(await store.getCanvasRevision(project.id, owner)).toBe(1);
      expect(
        await prisma.canvasNode.count({
          where: { canvas: { projectId: project.id }, positionX: { lt: 0 } },
        }),
      ).toBe(0);
      const competing = positions.map((p) => ({ ...p, y: p.y + 1 }));
      const results = await Promise.all([patch(positions), patch(competing)]);
      expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409]);
      expect(results.find((r) => r.statusCode === 409)!.json().revision).toBe(2);
      const winning = results[0].statusCode === 200 ? positions : competing;
      expect(results.find((r) => r.statusCode === 200)!.json()).toEqual({
        revision: 2,
        updatedCount: nodes.length,
      });
      const saved = await store.getCanvas(project.id, owner);
      const byId = new Map(saved!.nodes.map((node) => [node.id, node]));
      expect(saved!.revision).toBe(2);
      expect(
        winning.every(({ id, x, y }) => {
          const node = byId.get(id);
          return (
            node?.position.x === x &&
            node.position.y === y &&
            node.data.prompt === nodes[0]!.data.prompt
          );
        }),
      ).toBe(true);
      expect((await patch([{ ...winning[0]!, x: 42 }], 2)).json()).toEqual({
        revision: 3,
        updatedCount: 1,
      });
    } finally {
      await app.close();
      vi.unstubAllEnvs();
    }
  });

  it('布局保存保留组扩展字段，末批缺失时回滚组框，并发时组和节点只采用同一赢家', async () => {
    const session = await login();
    const store = new PrismaProjectStore(prisma);
    const owner = { ownerId: session.user.id };
    const project = await store.create({ name: 'Layout patch' }, owner);
    const nodes = Array.from({ length: 501 }, (_, i) => ({
      id: `layout-${i}`,
      type: 'text' as const,
      position: { x: i, y: i },
      data: { label: `Node ${i}`, mediaType: 'text' as const, mode: 'source' as const },
    }));
    const group = {
      id: 'group',
      name: 'Group',
      position: { x: 0, y: 0 },
      width: 900,
      height: 900,
      nodeIds: nodes.slice(0, 500).map((node) => node.id),
    };
    await store.updateCanvas(project.id, { revision: 0, nodes, edges: [], groups: [group] }, owner);
    const extended = { ...group, extra: { color: 'blue' }, position: { ...group.position, z: 7 } };
    await prisma.canvas.update({ where: { projectId: project.id }, data: { groups: [extended] } });
    const readGroups = async () =>
      (
        await prisma.canvas.findUniqueOrThrow({
          where: { projectId: project.id },
          select: { groups: true },
        })
      ).groups;
    const app = buildSessionApp();
    try {
      const save = (offset: number, missing = false) =>
        app.inject({
          method: 'PATCH',
          url: `/v1/projects/${project.id}/canvas/layout`,
          headers: { cookie: `canvas_session=${session.accessToken}` },
          payload: {
            revision: 1,
            positions: nodes.map(({ id }, i) => ({
              id: missing && i === 500 ? 'absent' : id,
              x: i + offset,
              y: i + offset,
            })),
            groupPositions: [{ id: group.id, x: offset, y: offset }],
          },
        });
      expect((await save(-999, true)).statusCode).toBe(400);
      expect(await readGroups()).toEqual([extended]);
      expect(await store.getCanvasRevision(project.id, owner)).toBe(1);
      expect(
        await prisma.canvasNode.count({
          where: { canvas: { projectId: project.id }, positionX: { lt: 0 } },
        }),
      ).toBe(0);
      const results = await Promise.all([save(20), save(40)]);
      expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409]);
      expect(results.find((r) => r.statusCode === 409)!.json().revision).toBe(2);
      expect(results.find((r) => r.statusCode === 200)!.json()).toEqual({
        revision: 2,
        updatedCount: 501,
        updatedGroupCount: 1,
      });
      const offset = results[0].statusCode === 200 ? 20 : 40;
      expect(await readGroups()).toEqual([
        { ...extended, position: { x: offset, y: offset, z: 7 } },
      ]);
      const saved = await store.getCanvas(project.id, owner);
      expect(saved!.nodes).toHaveLength(501);
      expect(
        saved!.nodes.every(({ id, position }) => {
          const expected = Number(id.slice('layout-'.length)) + offset;
          return position.x === expected && position.y === expected;
        }),
      ).toBe(true);
    } finally {
      await app.close();
      vi.unstubAllEnvs();
    }
  });

  it('持久化回读保留显式视频模式、完成动作与首帧，上游判定缺尾帧的请求', async () => {
    const session = await login();
    const store = new PrismaProjectStore(prisma);
    const owner = { ownerId: session.user.id };
    const project = await store.create({ name: 'Video mode persistence' }, owner);
    const videoData = {
      label: 'First and last frame',
      mediaType: 'video' as const,
      mode: 'generate' as const,
      videoMode: 'first_last_frame' as const,
      modelAlias: 'wan3.0-video',
      completionAction: 'fill_designated_image_node' as const,
      completionTargetNodeId: 'image-target',
      generationCount: 2,
      promptSkillId: 'cinematic',
      resourceRefs: [
        {
          id: 'reference-1',
          assetId: 'frozen-image',
          assetVersion: 1,
          mediaType: 'image' as const,
          name: 'First frame',
        },
      ],
    };
    await store.updateCanvas(
      project.id,
      {
        revision: 0,
        nodes: [
          {
            id: 'first',
            type: 'image',
            position: { x: 0, y: 0 },
            data: {
              label: 'First',
              mediaType: 'image',
              mode: 'source',
              contentUrl: 'https://assets.example.test/first.png',
            },
          },
          { id: 'video', type: 'video', position: { x: 200, y: 0 }, data: videoData },
        ],
        edges: [
          {
            id: 'first-edge',
            sourceNodeId: 'first',
            sourceHandle: 'output:image',
            targetNodeId: 'video',
            targetHandle: 'input:firstFrame',
            order: 0,
          },
        ],
      },
      owner,
    );
    const canvas = await store.getCanvas(project.id, owner);
    expect(canvas?.nodes.find((node) => node.id === 'video')?.data).toEqual(videoData);
    const snapshot = createRunSnapshot(project.id, canvas!, 'video', {
      modelAlias: videoData.modelAlias,
    });
    const target = snapshot.nodes.find((node) => node.id === 'video')!;
    expect(target.data).toMatchObject({
      videoMode: videoData.videoMode,
      completionAction: videoData.completionAction,
      completionTargetNodeId: videoData.completionTargetNodeId,
    });
    expect(snapshot.inputs).toEqual([
      expect.objectContaining({
        nodeId: 'first',
        role: 'firstFrame',
        sortOrder: 0,
        snapshot: expect.objectContaining({
          data: expect.objectContaining({ contentUrl: 'https://assets.example.test/first.png' }),
        }),
      }),
    ]);
    const precheck = precheckVideoGenerationInputs(snapshot.inputs, {
      modelAlias: target.data.modelAlias,
      videoMode: target.data.videoMode,
    });
    expect(precheck.operation).toBe('first_last_frame');
    expect(precheck.inputSet.firstFrame).toEqual(snapshot.inputs[0]);
    expect(precheck.inputSet.lastFrame).toBeUndefined();
    expect(precheck.issues).toEqual([]);
  });

  it('上游已建 Key 但回包丢失时刷新复用原操作，不增加成功组令牌', async () => {
    lostGroupResponse = 'default';
    const result = await login();
    const identity = await service.identity(result.user.id);
    const binding = await prisma.newApiGroupBinding.findUniqueOrThrow({
      where: { identityId_group: { identityId: identity.id, group: 'default' } },
    });
    const token = operations.get(binding.operationId)!.token;
    expect(binding.status).toBe('unavailable');
    expect(binding.credentialId).toBeNull();
    expect(operations.size).toBe(3);
    await service.synchronize(result.user.id);
    const restored = await prisma.newApiGroupBinding.findUniqueOrThrow({
      where: { id: binding.id },
    });
    expect(restored).toMatchObject({
      operationId: binding.operationId,
      upstreamTokenId: token,
      status: 'active',
    });
    expect(operations.size).toBe(3);
  });

  it('首次本地没有凭据时，登录同步使用上游缺失元数据自动 repair 并创建首个版本', async () => {
    bootstrapMissingGroup = 'default';
    const result = await login();
    const identity = await service.identity(result.user.id);
    const binding = await prisma.newApiGroupBinding.findUniqueOrThrow({
      where: { identityId_group: { identityId: identity.id, group: 'default' } },
      include: { credential: true },
    });
    expect(binding.credential).toMatchObject({ version: 1 });
    expect(binding.status).toBe('active');
    expect(binding.repairState).toBeNull();
    expect(binding.credentialRevision).toBe('2');
    expect(binding.upstreamTokenId).toBe('2001');
    expect(repairRequests).toHaveLength(1);
    expect(repairRequests[0]).toMatchObject({
      repair: { token_id: 1001, credential_revision: 1 },
    });
  });

  it('同步发现删除 Key 自动 repair，并保留凭据 ID 与旧版本密文', async () => {
    const account = await login();
    const identity = await service.identity(account.user.id);
    const binding = await prisma.newApiGroupBinding.findUniqueOrThrow({
      where: { identityId_group: { identityId: identity.id, group: 'default' } },
      include: { credential: true },
    });
    const credential = binding.credential!;
    const oldKey = keyring.decrypt(credential.encryptedApiKey).plaintext;
    const oldToken = binding.upstreamTokenId!;

    missingGroup = 'default';
    const synced = await service.synchronize(account.user.id);
    const repairedStatus = synced.groups.find((entry) => entry.group === 'default');
    expect(repairedStatus).toMatchObject({
      credentialId: credential.id,
      credentialVersion: 2,
      status: 'active',
      repairable: false,
      repairPending: false,
    });
    expect(repairRequests).toHaveLength(1);
    expect(repairRequests[0]).toMatchObject({
      repair: { token_id: Number(oldToken), credential_revision: 1 },
    });

    const current = await prisma.aiCredential.findUniqueOrThrow({ where: { id: credential.id } });
    const currentBinding = await prisma.newApiGroupBinding.findUniqueOrThrow({
      where: { id: binding.id },
    });
    expect(current.version).toBe(2);
    expect(keyring.decrypt(current.encryptedApiKey).plaintext).not.toBe(oldKey);
    expect(keyring.decrypt(current.encryptedApiKey).plaintext).toContain('synthetic-repaired');
    expect(currentBinding).toMatchObject({
      credentialId: credential.id,
      credentialRevision: '2',
      status: 'active',
    });
    expect(currentBinding.upstreamTokenId).not.toBe(oldToken);
    const rotation = await prisma.newApiCredentialRotation.findUniqueOrThrow({
      where: { credentialId_fromVersion: { credentialId: credential.id, fromVersion: 1 } },
    });
    expect(rotation).toMatchObject({
      kind: 'repair',
      fromVersion: 1,
      completedAt: expect.any(Date),
    });
    expect(keyring.decrypt(rotation.encryptedApiKey).plaintext).toBe(oldKey);

    selectedUser = 'account-b';
    const other = await login();
    await expect(service.repairGroup(other.user.id, credential.id, 1)).rejects.toMatchObject({
      code: 'credential_not_found',
    });
  });

  it('重新登录已有绑定时自动 repair 删除的 Key；其它 409 仍保持不可用且不 repair', async () => {
    const first = await login();
    const identity = await service.identity(first.user.id);
    const binding = await prisma.newApiGroupBinding.findUniqueOrThrow({
      where: { identityId_group: { identityId: identity.id, group: 'default' } },
      include: { credential: true },
    });
    const credentialId = binding.credentialId!;
    const oldVersion = binding.credential!.version;
    missingGroup = 'default';
    const second = await login();
    expect(second.user.id).toBe(first.user.id);
    const repaired = await prisma.newApiGroupBinding.findUniqueOrThrow({
      where: { id: binding.id },
      include: { credential: true },
    });
    expect(repaired).toMatchObject({
      credentialId,
      status: 'active',
      credentialRevision: String(oldVersion + 1),
    });
    expect(repaired.credential!.version).toBe(oldVersion + 1);
    expect(repairRequests.length).toBeGreaterThanOrEqual(1);

    otherConflictGroup = 'default';
    missingGroup = '';
    const rejected = await service.synchronize(first.user.id);
    expect(rejected.groups.find((entry) => entry.group === 'default')).toMatchObject({
      status: 'unavailable',
      repairPending: false,
    });
    expect(repairRequests).toHaveLength(1);
  });

  it.each(['/v1/auth/me', '/v1/auth/refresh'])('%s 登录检查自动恢复删除的 Key', async (path) => {
    const account = await login();
    missingGroup = 'default';
    // 登录会立即同步。构造超过全量同步间隔的目录状态，保持 Cookie 与 grant 有效。
    await prisma.newApiIdentity.update({
      where: { userId: account.user.id },
      data: { syncedAt: new Date(Date.now() - AUTH_SYNC_INTERVAL_MS - 1) },
    });
    const app = buildSessionApp();
    try {
      const response = await app.inject({
        method: path.endsWith('/me') ? 'GET' : 'POST',
        url: path,
        headers: {
          cookie: `canvas_session=${account.accessToken}`,
          origin: 'http://localhost:5173',
        },
      });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).toMatchObject({ user: { id: account.user.id } });
      expect(
        (await service.status(account.user.id)).groups.find((group) => group.group === 'default'),
      ).toMatchObject({ status: 'active', credentialVersion: 2 });
      expect(repairRequests).toHaveLength(1);
    } finally {
      vi.unstubAllEnvs();
      await app.close();
    }
  });

  it('未完成恢复后切换实例，采用当前 grant 的 Key 并保留旧密文', async () => {
    const account = await login();
    const identity = await service.identity(account.user.id);
    const binding = await prisma.newApiGroupBinding.findUniqueOrThrow({
      where: { identityId_group: { identityId: identity.id, group: 'default' } },
      include: { credential: true },
    });
    missingGroup = 'default';
    lostRepairResponse = 'default';
    await service.synchronize(account.user.id);
    const pending = await prisma.newApiCredentialRotation.findFirstOrThrow({
      where: { bindingId: binding.id, completedAt: null },
    });
    grantSuffix = '-local';
    const localClient = new NewApiAccountClient({
      ...service.options.client.options,
      instanceId: 'canvas-local',
    });
    service = new NewApiAccountService({ ...service.options, client: localClient });
    missingGroup = '';
    const currentKey = 'synthetic-current-instance-key';
    vi.spyOn(localClient, 'group').mockImplementation(async (_grant, group) => ({
      token_id: '9001',
      key: currentKey,
      group,
      status: 'active',
      credential_revision: '1',
      permission_revision: '1',
      auto_groups: group === 'auto' ? ['default'] : [],
    }));
    const relogged = await login();
    expect(relogged.user.id).toBe(account.user.id);
    const current = await prisma.newApiGroupBinding.findUniqueOrThrow({
      where: { id: binding.id },
      include: { credential: true },
    });
    expect(current).toMatchObject({
      status: 'active',
      grantId: 'grant-account-a-local',
      upstreamTokenId: '9001',
      credentialId: binding.credentialId,
    });
    expect(keyring.decrypt(current.credential!.encryptedApiKey).plaintext).toBe(currentKey);
    const previous = await prisma.newApiCredentialRotation.findUniqueOrThrow({
      where: { id: pending.id },
    });
    expect(previous.completedAt).not.toBeNull();
    expect(previous.encryptedApiKey).toBe(binding.credential!.encryptedApiKey);
    expect(
      (await service.status(account.user.id)).groups.find((group) => group.group === 'default')
        ?.repairPending,
    ).toBe(false);
    expect(repairRequests).toHaveLength(1);
  });

  it('同一授权的迟到旧同步不能覆盖新凭据或成功状态', async () => {
    const account = await login();
    const identity = await service.identity(account.user.id);
    const binding = await prisma.newApiGroupBinding.findUniqueOrThrow({
      where: { identityId_group: { identityId: identity.id, group: 'default' } },
      include: { credential: true },
    });
    const originalGroup = service.options.client.group.bind(service.options.client);
    let release!: () => void;
    let started!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const requested = new Promise<void>((resolve) => {
      started = resolve;
    });
    let first = true;
    vi.spyOn(service.options.client, 'group').mockImplementation(async (...args) => {
      if (args[1] !== 'default') return originalGroup(...args);
      if (first) {
        first = false;
        started();
        await blocked;
        return {
          token_id: binding.upstreamTokenId!,
          key: keyring.decrypt(binding.credential!.encryptedApiKey).plaintext,
          group: 'default',
          status: 'active',
          credential_revision: '1',
          permission_revision: '1',
          auto_groups: [],
        };
      }
      return {
        token_id: '9002',
        key: 'synthetic-newer-revision',
        group: 'default',
        status: 'active',
        credential_revision: '2',
        permission_revision: '2',
        auto_groups: [],
      };
    });
    const older = service.synchronize(account.user.id);
    await requested;
    try {
      await service.synchronize(account.user.id);
    } finally {
      release();
    }
    await older;
    const current = await prisma.newApiGroupBinding.findUniqueOrThrow({
      where: { id: binding.id },
      include: { credential: true },
    });
    expect(current).toMatchObject({
      status: 'active',
      credentialRevision: '2',
      upstreamTokenId: '9002',
      error: null,
    });
    expect(keyring.decrypt(current.credential!.encryptedApiKey).plaintext).toBe(
      'synthetic-newer-revision',
    );
  });

  it('重建回包丢失后恢复同一 operation/version，不重复创建且等待中的重建可见', async () => {
    const account = await login();
    const identity = await service.identity(account.user.id);
    const binding = await prisma.newApiGroupBinding.findUniqueOrThrow({
      where: { identityId_group: { identityId: identity.id, group: 'default' } },
      include: { credential: true },
    });
    const credential = binding.credential!;
    const oldToken = binding.upstreamTokenId!;
    missingGroup = 'default';
    lostRepairResponse = 'default';
    await service.synchronize(account.user.id);
    missingGroup = '';
    const pending = await prisma.newApiCredentialRotation.findUniqueOrThrow({
      where: { credentialId_fromVersion: { credentialId: credential.id, fromVersion: 1 } },
    });
    expect(pending).toMatchObject({ kind: 'repair', fromVersion: 1, completedAt: null });
    const pendingStatus = (await service.status(account.user.id)).groups.find(
      (entry) => entry.group === 'default',
    );
    expect(pendingStatus).toMatchObject({
      repairable: true,
      repairPending: true,
      status: 'unavailable',
    });

    await expect(service.synchronize(account.user.id)).resolves.toMatchObject({
      groups: expect.arrayContaining([
        expect.objectContaining({ group: 'default', status: 'active', credentialVersion: 2 }),
      ]),
    });
    expect(repairRequests).toHaveLength(2);
    expect(new Set(repairRequests.map((request) => request.operation_id))).toEqual(
      new Set([pending.id]),
    );
    expect(repairRequests).toEqual([
      {
        operation_id: pending.id,
        repair: { token_id: Number(oldToken), credential_revision: 1 },
      },
      {
        operation_id: pending.id,
        repair: { token_id: Number(oldToken), credential_revision: 1 },
      },
    ]);
  });

  it.each(['rotate', 'repair'])(
    '旧任务和 unknown 在 %s 中保留原授权，修复不等待排空',
    async (mode) => {
      const account = await login();
      const identity = await service.identity(account.user.id);
      const binding = await prisma.newApiGroupBinding.findUniqueOrThrow({
        where: { identityId_group: { identityId: identity.id, group: 'default' } },
        include: { credential: true },
      });
      const credential = binding.credential!;
      const project = await new PrismaProjectStore(prisma).create(
        { name: 'Controlled rotation' },
        { ownerId: account.user.id },
      );
      const snapshot: RunSnapshot = {
        projectId: project.id,
        canvasRevision: 1,
        targetNodeId: 'target',
        modelAlias: 'exact-model',
        parameters: {},
        submittedAt: new Date().toISOString(),
        inputs: [],
        edges: [],
        credentialId: credential.id,
        credentialVersion: credential.version,
        nodes: [
          {
            id: 'target',
            type: 'text',
            position: { x: 0, y: 0 },
            data: {
              label: 'Rotation',
              mediaType: 'text',
              mode: 'generate',
              modelAlias: 'exact-model',
            },
          },
        ],
        executionBindings: {
          target: {
            credentialId: credential.id,
            credentialVersion: 1,
            modelAlias: 'exact-model',
            mediaType: 'text',
            contract: 'openai-chat-completions',
            authority: authority(identity, binding),
          },
        },
      };
      const execution = new PrismaExecutionService(prisma);
      const input = (runId: string, value = snapshot) => ({
        runId,
        userId: account.user.id,
        snapshot: value,
        queueName: 'rotation-test',
        payload: {
          runId,
          userId: account.user.id,
          snapshot: value,
          attempt: 1,
          provider: 'newapi' as const,
          cancelRequested: false,
        },
      });
      const submitted = await execution.createSubmission(input(`rotation-${randomUUID()}`));
      const remote = vi.spyOn(service.options.client, 'rotateGroup');
      await expect(service.rotateGroup(account.user.id, credential.id, 1)).rejects.toMatchObject({
        code: 'rotation_busy',
      });
      expect(remote).not.toHaveBeenCalled();
      await prisma.run.update({
        where: { id: submitted.databaseRunId },
        data: { status: 'FAILED' },
      });
      await prisma.runSendIntent.create({
        data: {
          runId: submitted.runId,
          nodeId: 'target',
          attempt: 1,
          requestIdentity: 'synthetic-request',
          status: 'unknown',
        },
      });
      await expect(service.rotateGroup(account.user.id, credential.id, 1)).rejects.toMatchObject({
        code: 'rotation_busy',
      });
      if (mode === 'repair') {
        missingGroup = 'default';
        const status = await service.synchronize(account.user.id);
        expect(status.groups.find((group) => group.group === 'default')).toMatchObject({
          status: 'active',
          credentialId: credential.id,
          credentialVersion: 2,
        });
        expect((await execution.requireAuthorization(submitted.runId)).snapshot).toEqual(snapshot);
        expect(
          await prisma.runSendIntent.findUnique({
            where: {
              runId_nodeId_attempt: { runId: submitted.runId, nodeId: 'target', attempt: 1 },
            },
          }),
        ).toMatchObject({ status: 'unknown', requestIdentity: 'synthetic-request' });
        expect(remote).not.toHaveBeenCalled();
        return;
      }
      await prisma.runSendIntent.update({
        where: { runId_nodeId_attempt: { runId: submitted.runId, nodeId: 'target', attempt: 1 } },
        data: { status: 'sent' },
      });
      await expect(service.rotateGroup(account.user.id, credential.id, 1)).rejects.toMatchObject({
        code: 'rotation_busy',
      });
      await prisma.run.update({
        where: { id: submitted.databaseRunId },
        data: { status: 'SUCCEEDED' },
      });
      let remoteCalls = 0;
      let operationId = '';
      const rotatedKey = 'synthetic-controlled-rotation-key';
      remote.mockImplementation(async (_grant, group, operation, previous) => {
        if (!operationId) operationId = operation;
        expect(operation).toBe(operationId);
        expect(previous).toEqual({
          tokenId: binding.upstreamTokenId,
          revision: '1',
          fingerprint: credential.keyFingerprint,
        });
        if (++remoteCalls === 1) throw new Error('synthetic lost rotation response');
        return {
          token_id: binding.upstreamTokenId!,
          key: rotatedKey,
          group,
          status: 'active',
          credential_revision: '2',
          permission_revision: '2',
          auto_groups: [],
        };
      });
      await expect(service.rotateGroup(account.user.id, credential.id, 1)).rejects.toThrow(
        'synthetic lost',
      );
      await service.synchronize(account.user.id);
      expect(
        (await service.status(account.user.id)).groups.find((group) => group.group === 'default')
          ?.status,
      ).toBe('unavailable');
      await expect(
        execution.createSubmission(input(`rotation-stale-${randomUUID()}`)),
      ).rejects.toMatchObject({ code: 'binding_changed' });
      const recovered = new NewApiAccountService(service.options);
      await expect(recovered.rotateGroup(account.user.id, credential.id, 1)).resolves.toEqual({
        credentialId: credential.id,
        version: 2,
        completed: true,
      });
      await recovered.rotateGroup(account.user.id, credential.id, 1);
      expect(remoteCalls).toBe(2);
      const current = await prisma.aiCredential.findUniqueOrThrow({ where: { id: credential.id } });
      expect(current.version).toBe(2);
      expect(keyring.decrypt(current.encryptedApiKey).plaintext).toBe(rotatedKey);
      const previous = await prisma.newApiCredentialRotation.findUniqueOrThrow({
        where: { credentialId_fromVersion: { credentialId: credential.id, fromVersion: 1 } },
      });
      expect(previous.completedAt).not.toBeNull();
      expect(keyring.decrypt(previous.encryptedApiKey).plaintext).toBe(
        keyring.decrypt(credential.encryptedApiKey).plaintext,
      );
      expect((await execution.requireAuthorization(submitted.runId)).snapshot).toEqual(snapshot);
      await expect(
        execution.createSubmission(input(`rotation-late-${randomUUID()}`)),
      ).rejects.toMatchObject({ code: 'binding_changed' });
      const fresh = structuredClone(snapshot);
      fresh.credentialVersion = 2;
      fresh.executionBindings!.target!.credentialVersion = 2;
      fresh.executionBindings!.target!.authority!.credentialRevision = '2';
      fresh.executionBindings!.target!.authority!.permissionRevision = '2';
      await expect(
        execution.createSubmission(input(`rotation-fresh-${randomUUID()}`, fresh)),
      ).resolves.toMatchObject({ status: 'active' });
      selectedUser = 'account-b';
      const b = await login();
      await expect(service.rotateGroup(b.user.id, credential.id, 1)).rejects.toMatchObject({
        code: 'credential_not_found',
      });
    },
  );

  it('并发轮换与提交只能受理一方，维护入口拒绝非管理员和跨站请求', async () => {
    vi.stubEnv('API_JWT_SECRET', 'synthetic-account-jwt');
    const account = await login();
    const identity = await service.identity(account.user.id);
    const binding = await prisma.newApiGroupBinding.findUniqueOrThrow({
      where: { identityId_group: { identityId: identity.id, group: 'default' } },
      include: { credential: true },
    });
    const credential = binding.credential!;
    const app = buildApp({
      logger: false,
      newApiAccount: service,
      authService: auth,
      authStore: new PrismaAuthStore(prisma),
      projectStore: new PrismaProjectStore(prisma),
    });
    try {
      const request = {
        method: 'POST' as const,
        url: `/v1/account/newapi/groups/${credential.id}/rotate`,
        headers: {
          cookie: `canvas_session=${account.accessToken}`,
          origin: 'http://localhost:5173',
        },
        payload: { expectedVersion: 1 },
      };
      expect((await app.inject(request)).statusCode).toBe(403);
      await prisma.user.update({ where: { id: account.user.id }, data: { role: 'ADMIN' } });
      expect(
        (
          await app.inject({
            ...request,
            headers: { ...request.headers, origin: 'https://untrusted.example' },
          })
        ).statusCode,
      ).toBe(403);
      expect((await app.inject({ ...request, payload: { expectedVersion: 0 } })).statusCode).toBe(
        400,
      );
    } finally {
      await app.close();
      vi.unstubAllEnvs();
    }
    const project = await new PrismaProjectStore(prisma).create(
      { name: 'Rotation race' },
      { ownerId: account.user.id },
    );
    const snapshot: RunSnapshot = {
      projectId: project.id,
      canvasRevision: 1,
      targetNodeId: 'target',
      modelAlias: 'exact-model',
      submittedAt: new Date().toISOString(),
      parameters: {},
      inputs: [],
      edges: [],
      nodes: [
        {
          id: 'target',
          type: 'text',
          position: { x: 0, y: 0 },
          data: { label: 'Race', mediaType: 'text', mode: 'generate', modelAlias: 'exact-model' },
        },
      ],
      executionBindings: {
        target: {
          credentialId: credential.id,
          credentialVersion: 1,
          modelAlias: 'exact-model',
          mediaType: 'text',
          contract: 'openai-chat-completions',
          authority: authority(identity, binding),
        },
      },
    };
    vi.spyOn(service.options.client, 'rotateGroup').mockResolvedValue({
      token_id: binding.upstreamTokenId!,
      key: 'synthetic-race-rotation-key',
      group: 'default',
      status: 'active',
      credential_revision: '2',
      permission_revision: '2',
      auto_groups: [],
    });
    const runId = `rotation-race-${randomUUID()}`;
    const results = await Promise.allSettled([
      service.rotateGroup(account.user.id, credential.id, 1),
      new PrismaExecutionService(prisma).createSubmission({
        runId,
        userId: account.user.id,
        snapshot,
        queueName: 'rotation-test',
        payload: {
          runId,
          userId: account.user.id,
          snapshot,
          attempt: 1,
          provider: 'newapi',
          cancelRequested: false,
        },
      }),
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find(
      (result) => result.status === 'rejected',
    ) as PromiseRejectedResult;
    expect(['rotation_busy', 'binding_changed']).toContain(rejected.reason.code);
    const version = (await prisma.aiCredential.findUniqueOrThrow({ where: { id: credential.id } }))
      .version;
    expect(await prisma.executionAuthorization.count({ where: { runId } })).toBe(
      version === 1 ? 1 : 0,
    );
  });

  it('上游明确拒绝账号后撤销本地所有会话，不把拒绝当只读网络故障', async () => {
    const result = await login();
    expect((await auth.verifyAccessToken(result.accessToken)).user.id).toBe(result.user.id);
    accountDenied = true;
    await expect(service.synchronize(result.user.id)).rejects.toMatchObject({
      code: 'authorization_revoked',
    });
    await expect(service.identity(result.user.id)).rejects.toMatchObject({
      code: 'authorization_revoked',
    });
    expect(
      await prisma.authSession.count({ where: { userId: result.user.id, revokedAt: null } }),
    ).toBe(0);
    await expect(auth.verifyAccessToken(result.accessToken)).rejects.toMatchObject({
      code: 'session_revoked',
    });
  });

  it('并发首次登录只有一个内部用户，state 不可重放或跨浏览器消费', async () => {
    const results = await Promise.all([login(), login()]);
    expect(results[0]!.user.id).toBe(results[1]!.user.id);
    const started = await service.start();
    const state = new URL(started.url).searchParams.get('state')!;
    await expect(service.callback(state, 'code', 'wrong-browser')).rejects.toMatchObject({
      code: 'invalid_login',
    });
    await service.callback(state, 'code', started.browser);
    await expect(service.callback(state, 'code', started.browser)).rejects.toMatchObject({
      code: 'invalid_login',
    });
    const expired = await service.start();
    const expiredState = new URL(expired.url).searchParams.get('state')!;
    await prisma.newApiLoginTransaction.update({
      where: { stateHash: createHash('sha256').update(expiredState).digest('hex') },
      data: { expiresAt: new Date(0) },
    });
    await expect(service.callback(expiredState, 'code', expired.browser)).rejects.toMatchObject({
      code: 'invalid_login',
    });
  });

  it('部分分组失败保留成功组，改组时同步自动恢复原组和原 Token', async () => {
    failGroup = 'auto';
    const result = await login();
    expect(
      (await service.status(result.user.id)).groups.find((group) => group.group === 'auto')?.status,
    ).toBe('unavailable');
    failGroup = '';
    await service.synchronize(result.user.id);
    expect(operations.size).toBe(3);
    const identity = await service.identity(result.user.id);
    const before = await prisma.newApiGroupBinding.findUniqueOrThrow({
      where: { identityId_group: { identityId: identity.id, group: 'default' } },
      include: { credential: true },
    });
    const oldToken = before.upstreamTokenId;
    const oldKey = keyring.decrypt(before.credential!.encryptedApiKey).plaintext;
    changedGroup = true;
    const synced = await service.synchronize(result.user.id);
    expect(synced.groups.find((group) => group.group === 'default')).toMatchObject({
      status: 'active',
      credentialVersion: 2,
      repairPending: false,
    });
    const after = await prisma.newApiGroupBinding.findUniqueOrThrow({
      where: { identityId_group: { identityId: identity.id, group: 'default' } },
      include: { credential: true },
    });
    expect(after.upstreamTokenId).toBe(oldToken);
    expect(keyring.decrypt(after.credential!.encryptedApiKey).plaintext).toBe(oldKey);
    expect(repairRequests).toHaveLength(1);
    expect(repairRequests[0]).toMatchObject({
      repair: { token_id: Number(oldToken), credential_revision: 1 },
    });
    expect(after.credentialId).toBe(before.credentialId);
  });

  it('Cookie 会话隔离项目、拒绝旧入口和跨站写入，退出后立即失效', async () => {
    const result = await login();
    vi.stubEnv('API_JWT_SECRET', 'synthetic-account-jwt');
    const app = buildApp({
      newApiAccount: service,
      authService: auth,
      authStore: new PrismaAuthStore(prisma),
      projectStore: new PrismaProjectStore(prisma),
    });
    try {
      const cookie = `canvas_session=${result.accessToken}`;
      expect(
        (await app.inject({ method: 'GET', url: '/v1/auth/me', headers: { cookie } })).statusCode,
      ).toBe(200);
      expect(
        (await app.inject({ method: 'POST', url: '/v1/auth/login', payload: {} })).statusCode,
      ).toBe(410);
      expect(
        (
          await app.inject({
            method: 'POST',
            url: '/v1/projects',
            headers: { cookie, origin: 'https://other.example.test' },
            payload: { name: 'rejected' },
          })
        ).statusCode,
      ).toBe(403);
      const project = await app.inject({
        method: 'POST',
        url: '/v1/projects',
        headers: { cookie, origin: 'http://localhost:5173' },
        payload: { name: 'isolated-project' },
      });
      expect(project.statusCode, project.body).toBe(201);
      expect(
        (await app.inject({ method: 'GET', url: '/v1/models', headers: { cookie } })).json().models,
      ).toHaveLength(3);
      expect(
        (await app.inject({ method: 'POST', url: '/v1/auth/logout', headers: { cookie } }))
          .statusCode,
      ).toBe(200);
      expect(
        (await app.inject({ method: 'GET', url: '/v1/auth/me', headers: { cookie } })).statusCode,
      ).toBe(401);
    } finally {
      await app.close();
      vi.unstubAllEnvs();
    }
  });

  it('远端撤销失败先关闭本地会话，重建服务后继续同一撤销且清除完成的密文', async () => {
    const result = await login();
    unavailable = true;
    await service.revoke(result.user.id);
    await expect(auth.verifyAccessToken(result.accessToken)).rejects.toThrow();
    await expect(service.identity(result.user.id)).rejects.toMatchObject({
      code: 'authorization_revoked',
    });
    const pending = await prisma.newApiGrantRevocation.findFirstOrThrow({ where: { issuer } });
    expect(pending.completedAt).toBeNull();
    expect(pending.error).toContain('未确认');
    unavailable = false;
    await new NewApiAccountService(service.options).retryRevocations();
    const completed = await prisma.newApiGrantRevocation.findUniqueOrThrow({
      where: { id: pending.id },
    });
    expect(completed.completedAt).not.toBeNull();
    expect(completed.encryptedGrant).toBe('');
    const count = calls.filter((call) => call.endsWith('/api/canvas/revoke')).length;
    await service.retryRevocations();
    expect(calls.filter((call) => call.endsWith('/api/canvas/revoke'))).toHaveLength(count);
  });

  it('资源归属只读接口允许管理员，无邮箱身份可显示，普通用户不能越权', async () => {
    service.options.adminExternalIds = ['account-a'];
    const administrator = await login();
    selectedUser = 'account-b';
    const member = await login();
    vi.stubEnv('API_JWT_SECRET', 'synthetic-account-jwt');
    const app = buildApp({
      newApiAccount: service,
      authService: auth,
      authStore: new PrismaAuthStore(prisma),
      projectStore: new PrismaProjectStore(prisma),
    });
    try {
      const url = `/v1/admin/resource-owners/${member.user.id}`;
      expect(
        (await app.inject({ url, headers: { cookie: `canvas_session=${member.accessToken}` } }))
          .statusCode,
      ).toBe(403);
      const response = await app.inject({
        url,
        headers: { cookie: `canvas_session=${administrator.accessToken}` },
      });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).toMatchObject({
        user: { id: member.user.id },
        projects: [],
        stats: { resourceCount: 0 },
      });
      expect(response.json()).not.toHaveProperty('password');
    } finally {
      await app.close();
      vi.unstubAllEnvs();
    }
  });
});
