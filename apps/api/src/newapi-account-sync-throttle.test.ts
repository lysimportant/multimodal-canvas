import { afterEach, describe, expect, it, vi } from 'vitest';
import { NewApiAccountError } from './newapi-account-client';
import { NewApiAccountService } from './newapi-account-service';

const now = new Date('2026-10-09T12:00:00Z').getTime();
const maxAge = 5 * 60_000;

/** 替换身份、上游账号与本地分组读取，验证登录检查的节流判定，不连接数据库或上游。 */
function createService(input: {
  status?: string;
  syncedAt?: Date | null;
  upstreamGroups?: string[];
  localGroups?: string[];
  account?: () => Promise<unknown>;
}) {
  const identity = {
    id: 'identity-1',
    userId: 'user-1',
    externalUserId: 'external-1',
    grantId: 'grant-1',
    encryptedGrant: 'cipher',
    status: input.status ?? 'active',
    syncedAt: input.syncedAt === undefined ? new Date(now - 1_000) : input.syncedAt,
  };
  const account = vi.fn(
    input.account ??
      (async () => ({
        user: { id: 'external-1' },
        grant_id: 'grant-1',
        groups: input.upstreamGroups ?? ['default', 'GPT_Image'],
      })),
  );
  const findMany = vi
    .fn()
    .mockResolvedValue((input.localGroups ?? ['default', 'GPT_Image']).map((group) => ({ group })));
  const updateMany = vi.fn().mockResolvedValue({ count: 1 });
  const prisma = {
    newApiGroupBinding: { findMany },
    newApiIdentity: { updateMany },
    authSession: { updateMany: vi.fn() },
    user: { findUniqueOrThrow: vi.fn().mockResolvedValue({ id: 'user-1', displayName: '创作者' }) },
    $transaction: (run: (tx: unknown) => Promise<unknown>) => run(prisma),
  };
  const service = new NewApiAccountService({
    prisma,
    client: { account },
    keyring: { decrypt: () => ({ plaintext: 'grant-token' }) },
    auth: {},
    webUrl: 'http://localhost:5173',
  } as unknown as ConstructorParameters<typeof NewApiAccountService>[0]);
  vi.spyOn(service, 'identity').mockResolvedValue(
    identity as unknown as Awaited<ReturnType<typeof service.identity>>,
  );
  const synchronize = vi
    .spyOn(service, 'synchronize')
    .mockResolvedValue(undefined as unknown as Awaited<ReturnType<typeof service.synchronize>>);
  return { service, synchronize, account, updateMany };
}

describe('New API 登录检查节流同步', () => {
  afterEach(() => vi.restoreAllMocks());

  it('同步未过期且分组集合一致时只复核上游授权', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const { service, synchronize, account } = createService({
      upstreamGroups: ['GPT_Image', 'default', '神秘分组'],
    });
    await expect(service.synchronizeIfStale('user-1', maxAge)).resolves.toBe(false);
    expect(account).toHaveBeenCalledWith('grant-token');
    expect(synchronize).not.toHaveBeenCalled();
  });

  it('接纳上游滚动期限，但只更新仍属于同一授权和同步轮次的记录', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const expiresAt = new Date(now + 400 * 86400000);
    const { service, updateMany } = createService({
      account: async () => ({
        user: { id: 'external-1' },
        grant_id: 'grant-1',
        groups: ['default', 'GPT_Image'],
        expires_at: expiresAt.toISOString(),
      }),
    });
    await service.synchronizeIfStale('user-1', maxAge);
    expect(updateMany).toHaveBeenCalledWith({
      where: {
        id: 'identity-1',
        grantId: 'grant-1',
        encryptedGrant: 'cipher',
        status: { notIn: ['revoked', 'disabled'] },
        syncedAt: new Date(now - 1000),
        expiresAt: { lt: expiresAt },
      },
      data: { expiresAt },
    });
  });

  it('旧上游未给出续期期限时不自行延长授权', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const { service, updateMany } = createService({});
    await service.synchronizeIfStale('user-1', maxAge);
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('拒绝过期的上游续期结果', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const { service, updateMany } = createService({
      account: async () => ({
        user: { id: 'external-1' },
        grant_id: 'grant-1',
        groups: [],
        expires_at: new Date(now - 1000).toISOString(),
      }),
    });
    await expect(service.synchronizeIfStale('user-1', maxAge)).rejects.toMatchObject({
      status: 401,
    });
    expect(updateMany).not.toHaveBeenCalled();
  });

  it.each([
    ['同步已过期', { syncedAt: new Date(now - maxAge) }],
    ['从未同步', { syncedAt: null }],
    ['上次同步失败', { status: 'unavailable' }],
  ])('%s时直接执行全量同步', async (_label, input) => {
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const { service, synchronize, account } = createService(input);
    await expect(service.synchronizeIfStale('user-1', maxAge)).resolves.toBe(true);
    expect(synchronize).toHaveBeenCalledWith('user-1');
    expect(account).not.toHaveBeenCalled();
  });

  it.each([
    ['上游新增分组', { upstreamGroups: ['default', 'GPT_Image', 'Video'] }],
    ['上游移除分组', { upstreamGroups: ['default'] }],
  ])('%s时执行全量同步', async (_label, input) => {
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const { service, synchronize } = createService(input);
    await expect(service.synchronizeIfStale('user-1', maxAge)).resolves.toBe(true);
    expect(synchronize).toHaveBeenCalledWith('user-1');
  });

  it('上游授权已撤销时记录撤销并抛出 401，不使用缓存', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const { service, synchronize, updateMany } = createService({
      account: async () => {
        throw new NewApiAccountError('authorization_revoked', '授权已撤销', 401);
      },
    });
    await expect(service.synchronizeIfStale('user-1', maxAge)).rejects.toMatchObject({
      status: 401,
    });
    expect(updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'revoked' }) }),
    );
    expect(synchronize).not.toHaveBeenCalled();
  });

  it('上游账号或授权变化时拒绝', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const { service } = createService({
      account: async () => ({ user: { id: 'external-2' }, grant_id: 'grant-1', groups: [] }),
    });
    await expect(service.synchronizeIfStale('user-1', maxAge)).rejects.toMatchObject({
      code: 'identity_changed',
      status: 401,
    });
  });

  it('暂不可用后上游恢复且分组未变时以 CAS 恢复为 active，无需全量同步', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const { service, synchronize, account, updateMany } = createService({
      status: 'unavailable',
      upstreamGroups: ['GPT_Image', 'default', '神秘分组'],
    });
    const identitySpy = vi.spyOn(service, 'identity');
    identitySpy
      .mockResolvedValueOnce({
        id: 'identity-1',
        userId: 'user-1',
        externalUserId: 'external-1',
        grantId: 'grant-1',
        encryptedGrant: 'cipher',
        status: 'unavailable',
        syncedAt: new Date(now - 1_000),
      } as unknown as Awaited<ReturnType<typeof service.identity>>)
      .mockResolvedValueOnce({
        id: 'identity-1',
        userId: 'user-1',
        externalUserId: 'external-1',
        grantId: 'grant-1',
        encryptedGrant: 'cipher',
        status: 'active',
        syncedAt: new Date(now - 1_000),
      } as unknown as Awaited<ReturnType<typeof service.identity>>);

    const recovered = await service.recoverUnavailableIdentity('user-1');
    expect(recovered.status).toBe('active');
    expect(account).toHaveBeenCalledTimes(1);
    expect(synchronize).not.toHaveBeenCalled();
    expect(updateMany).toHaveBeenCalledWith({
      where: {
        id: 'identity-1',
        grantId: 'grant-1',
        encryptedGrant: 'cipher',
        status: 'unavailable',
        syncedAt: new Date(now - 1_000),
      },
      data: { status: 'active', syncError: null },
    });
  });

  it.each<
    [
      string,
      {
        status: string;
        upstreamGroups?: string[];
        syncedAt?: Date | null;
      },
    ]
  >([
    ['分组集合变化', { status: 'unavailable', upstreamGroups: ['default', 'GPT_Image', 'Video'] }],
    ['尚未完成首轮同步', { status: 'unavailable', syncedAt: null }],
  ])('暂不可用恢复时若%s则执行全量同步', async (_label, input) => {
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const { service, synchronize } = createService(input);
    const identitySpy = vi.spyOn(service, 'identity');
    identitySpy
      .mockResolvedValueOnce({
        id: 'identity-1',
        userId: 'user-1',
        externalUserId: 'external-1',
        grantId: 'grant-1',
        encryptedGrant: 'cipher',
        status: 'unavailable',
        syncedAt: input.syncedAt === undefined ? new Date(now - 1_000) : input.syncedAt,
      } as unknown as Awaited<ReturnType<typeof service.identity>>)
      .mockResolvedValueOnce({
        id: 'identity-1',
        userId: 'user-1',
        externalUserId: 'external-1',
        grantId: 'grant-1',
        encryptedGrant: 'cipher',
        status: 'active',
        syncedAt: new Date(now),
      } as unknown as Awaited<ReturnType<typeof service.identity>>);

    const recovered = await service.recoverUnavailableIdentity('user-1');
    expect(recovered.status).toBe('active');
    expect(synchronize).toHaveBeenCalledWith('user-1');
  });

  it('同用户并发恢复探测共享单次上游请求', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(now);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { service, account } = createService({
      status: 'unavailable',
      account: async () => {
        await gate;
        return {
          user: { id: 'external-1' },
          grant_id: 'grant-1',
          groups: ['default', 'GPT_Image'],
        };
      },
    });
    const identitySpy = vi.spyOn(service, 'identity');
    identitySpy
      .mockResolvedValueOnce({
        id: 'identity-1',
        userId: 'user-1',
        externalUserId: 'external-1',
        grantId: 'grant-1',
        encryptedGrant: 'cipher',
        status: 'unavailable',
        syncedAt: new Date(now - 1_000),
      } as unknown as Awaited<ReturnType<typeof service.identity>>)
      .mockResolvedValueOnce({
        id: 'identity-1',
        userId: 'user-1',
        externalUserId: 'external-1',
        grantId: 'grant-1',
        encryptedGrant: 'cipher',
        status: 'active',
        syncedAt: new Date(now - 1_000),
      } as unknown as Awaited<ReturnType<typeof service.identity>>);

    const first = service.recoverUnavailableIdentity('user-1');
    const second = service.recoverUnavailableIdentity('user-1');
    release();
    const [a, b] = await Promise.all([first, second]);
    expect(a.status).toBe('active');
    expect(b.status).toBe('active');
    expect(account).toHaveBeenCalledTimes(1);
  });

  it('暂不可用恢复时上游仍不可用则维持只读 503，上游已撤销则撤销本地会话并返回 401', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const unavailableCase = createService({
      status: 'unavailable',
      account: async () => {
        throw new NewApiAccountError('upstream_unavailable', 'New API 暂不可用，请稍后刷新', 503);
      },
    });
    await expect(
      unavailableCase.service.recoverUnavailableIdentity('user-1'),
    ).rejects.toMatchObject({
      code: 'upstream_unavailable',
      message: 'New API 暂不可用，当前作品只读',
      status: 503,
    });

    const revokedCase = createService({
      status: 'unavailable',
      account: async () => {
        throw new NewApiAccountError('authorization_revoked', '授权已撤销', 401);
      },
    });
    await expect(revokedCase.service.recoverUnavailableIdentity('user-1')).rejects.toMatchObject({
      code: 'authorization_revoked',
      status: 401,
    });
    expect(revokedCase.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'revoked' }) }),
    );
  });

  it.each([
    [532, 532],
    [730.55, 731],
    [9999999340410.55, 9999999340411],
    [0.49, 0],
    [-0.49, 0],
    [-1250.5, -1250],
  ])(
    'status 将上游积分 %s 投影为整数 %s，缓存、刷新及失败回退保持一致',
    async (upstreamCredits, expectedCredits) => {
      let clock = now;
      vi.spyOn(Date, 'now').mockImplementation(() => clock);
      let creditsValue = upstreamCredits;
      let shouldFail = false;
      const { service, account } = createService({
        localGroups: [],
        account: async () => {
          if (shouldFail) throw new NewApiAccountError('upstream_unavailable', '上游暂不可用', 503);
          return {
            user: { id: 'external-1' },
            grant_id: 'grant-1',
            groups: [],
            credits: creditsValue,
          };
        },
      });

      // 首次读取刷新积分
      const first = await service.status('user-1', { refreshCredits: true });
      expect(first.credits).toBe(expectedCredits);
      expect(account).toHaveBeenCalledTimes(1);

      // TTL 内命中缓存不重复请求
      creditsValue = 680.49;
      clock += 2_000;
      const cached = await service.status('user-1', { refreshCredits: true });
      expect(cached.credits).toBe(expectedCredits);
      expect(account).toHaveBeenCalledTimes(1);

      // 强制刷新绕过 TTL
      const forced = await service.status('user-1', {
        refreshCredits: true,
        forceRefreshCredits: true,
      });
      expect(forced.credits).toBe(680);
      expect(account).toHaveBeenCalledTimes(2);

      // TTL 过期但上游瞬态故障时回退缓存值且不抛错
      clock += 10_000;
      shouldFail = true;
      const fallback = await service.status('user-1', { refreshCredits: true });
      expect(fallback.credits).toBe(680);
      expect(account).toHaveBeenCalledTimes(3);
    },
  );

  it('status 检测到 catalog_version 或分组变化时自动触发去重全量同步', async () => {
    let clock = now;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);
    let version = 'ver-1';
    const { service, synchronize, account } = createService({
      localGroups: [],
      account: async () => ({
        user: { id: 'external-1' },
        grant_id: 'grant-1',
        groups: [],
        credits: 200,
        catalog_version: version,
      }),
    });

    const first = await service.status('user-1', { refreshCredits: true });
    expect(first.catalogVersion).toBe('ver-1');
    expect(synchronize).not.toHaveBeenCalled();

    // 版本未变化时不触发全量同步
    clock += 10_000;
    await service.status('user-1', { refreshCredits: true });
    expect(synchronize).not.toHaveBeenCalled();

    // 上游目录版本变化时触发全量同步
    clock += 10_000;
    version = 'ver-2';
    await service.status('user-1', { refreshCredits: true });
    expect(synchronize).toHaveBeenCalledTimes(1);
    expect(synchronize).toHaveBeenCalledWith('user-1');
    expect(account).toHaveBeenCalledTimes(3);
  });
});
