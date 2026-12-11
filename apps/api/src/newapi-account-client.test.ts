import { describe, expect, it, vi } from 'vitest';
import { NewApiAccountClient } from './newapi-account-client';

describe('New API 分组错误边界', () => {
  it('分组令牌冲突保留具体原因，不误报账号已退出或恢复被人工修改的令牌', async () => {
    const client = new NewApiAccountClient({
      issuer: 'https://newapi.example.test',
      clientId: 'canvas',
      instanceId: 'test',
      redirectUri: 'http://localhost/v1/auth/newapi/callback',
      fetchImpl: vi.fn(async () =>
        Response.json(
          {
            code: 'canvas_managed_token_changed',
            message: 'synthetic-sensitive-upstream-body',
          },
          { status: 409 },
        ),
      ),
    });
    await expect(
      client.group('synthetic-grant', 'default', 'same-operation'),
    ).rejects.toMatchObject({
      code: 'group_token_changed',
      status: 409,
      message: '分组授权与令牌状态不一致，请重新连接 New API 账号后同步分组',
      recovery: undefined,
    });
  });

  it('换号提示保留固定回调及 PKCE，普通授权不增加 prompt', () => {
    const client = new NewApiAccountClient({
      issuer: 'https://newapi.example.test',
      clientId: 'canvas',
      instanceId: 'test',
      redirectUri: 'http://localhost/v1/auth/newapi/callback',
    });
    const switching = new URL(client.authorizeUrl('state', 'challenge', 'select_account'));
    expect(switching.origin).toBe('https://newapi.example.test');
    expect(switching.pathname).toBe('/api/canvas/authorize');
    expect(Object.fromEntries(switching.searchParams)).toEqual({
      client_id: 'canvas',
      instance_id: 'test',
      redirect_uri: 'http://localhost/v1/auth/newapi/callback',
      state: 'state',
      code_challenge: 'challenge',
      code_challenge_method: 'S256',
      prompt: 'select_account',
    });
    expect(new URL(client.authorizeUrl('state', 'challenge')).searchParams.has('prompt')).toBe(
      false,
    );
  });

  it.each([
    [401, 'authorization_revoked', 401],
    [403, 'authorization_revoked', 401],
    [409, 'group_changed', 409],
    [429, 'upstream_unavailable', 503],
    [503, 'upstream_unavailable', 503],
  ] as const)(
    '上游 %s 保留可恢复语义，错误不包含上游原文',
    async (upstreamStatus, code, status) => {
      const client = new NewApiAccountClient({
        issuer: 'https://newapi.example.test',
        clientId: 'canvas',
        instanceId: 'test',
        redirectUri: 'http://localhost/v1/auth/newapi/callback',
        fetchImpl: vi.fn(
          async () => new Response('synthetic-sensitive-upstream-body', { status: upstreamStatus }),
        ),
      });
      const result = client.group('synthetic-grant', 'default', 'same-operation');
      await expect(result).rejects.toMatchObject({ code, status });
      await expect(result).rejects.not.toThrow('synthetic-sensitive-upstream-body');
    },
  );

  it('已删除分组使用独立 repair 路径并冻结原 Token 版本', async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe('https://newapi.example.test/api/canvas/groups/default/repair');
      expect(init?.method).toBe('POST');
      expect(init?.headers).toMatchObject({
        accept: 'application/json',
        authorization: 'Bearer synthetic-grant-token',
        'content-type': 'application/json',
      });
      expect(JSON.parse(String(init?.body))).toEqual({
        operation_id: 'repair-operation',
        repair: { token_id: 17, credential_revision: 3 },
      });
      return Response.json({
        token_id: '29',
        key: 'synthetic-repaired-key',
        group: 'default',
        status: 'active',
        credential_revision: '4',
        permission_revision: '3',
        auto_groups: [],
      });
    });
    const client = new NewApiAccountClient({
      issuer: 'https://newapi.example.test',
      clientId: 'canvas',
      instanceId: 'test',
      redirectUri: 'http://localhost/v1/auth/newapi/callback',
      fetchImpl,
    });

    await expect(
      client.repairGroup('synthetic-grant-token', 'default', 'repair-operation', {
        tokenId: '17',
        revision: '3',
      }),
    ).resolves.toMatchObject({
      token_id: '29',
      key: 'synthetic-repaired-key',
      credential_revision: '4',
    });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it.each([
    ['canvas_managed_token_missing', 'group_token_missing'],
    ['canvas_managed_token_group_mismatch', 'group_token_mismatch'],
  ])('明确的 %s 返回恢复目标，其它 409 仍阻断', async (remoteCode, localCode) => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json(
          {
            success: false,
            code: remoteCode,
            data: { token_id: '17', credential_revision: '3' },
          },
          { status: 409 },
        ),
      )
      .mockResolvedValueOnce(
        Response.json({ success: false, code: 'canvas_managed_token_changed' }, { status: 409 }),
      );
    const client = new NewApiAccountClient({
      issuer: 'https://newapi.example.test',
      clientId: 'canvas',
      instanceId: 'test',
      redirectUri: 'http://localhost/v1/auth/newapi/callback',
      fetchImpl,
    });
    const expected = { tokenId: '17', revision: '3' };

    await expect(
      client.repairGroup('synthetic-grant-token', 'default', 'repair-operation', expected),
    ).rejects.toMatchObject({
      code: localCode,
      status: 409,
      recovery: { tokenId: '17', revision: '3' },
    });
    await expect(
      client.repairGroup('synthetic-grant-token', 'default', 'repair-operation', expected),
    ).rejects.toMatchObject({ code: 'group_token_changed', status: 409 });
  });

  it('超限错误响应丢弃原文后仍保留 401 失效语义', async () => {
    const client = new NewApiAccountClient({
      issuer: 'https://newapi.example.test',
      clientId: 'canvas',
      instanceId: 'test',
      redirectUri: 'http://localhost/v1/auth/newapi/callback',
      fetchImpl: vi.fn(
        async () => new Response('synthetic-sensitive-body'.repeat(1024), { status: 401 }),
      ),
    });
    const result = client.group('synthetic-grant-token', 'default', 'operation');
    await expect(result).rejects.toMatchObject({ code: 'authorization_revoked', status: 401 });
    await expect(result).rejects.not.toThrow('synthetic-sensitive-body');
  });

  it('只读 account 查询在瞬态网络中断后重试一次并记录脱敏日志', async () => {
    const transportError = new TypeError('fetch failed', {
      cause: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }),
    });
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(transportError)
      .mockResolvedValueOnce(
        Response.json({
          success: true,
          data: {
            user: { id: '42', display_name: 'Alice', status: 'active' },
            grant_id: 'grant-1',
            groups: ['default'],
          },
        }),
      );
    const warn = vi.fn();
    const client = new NewApiAccountClient({
      issuer: 'https://newapi.example.test',
      clientId: 'canvas',
      instanceId: 'test',
      redirectUri: 'http://localhost/v1/auth/newapi/callback',
      fetchImpl,
      logger: { warn },
      readRetryDelayMs: 0,
    });

    await expect(client.account('synthetic-secret-grant-token')).resolves.toMatchObject({
      grant_id: 'grant-1',
      groups: ['default'],
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledOnce();
    const [logObj] = warn.mock.calls[0]!;
    expect(logObj).toMatchObject({
      path: '/api/canvas/account',
      method: 'GET',
      attempt: 1,
      maxAttempts: 2,
      reason: 'transport_error',
      errorName: 'TypeError',
      errorCode: 'ECONNRESET',
    });
    expect(JSON.stringify(logObj)).not.toContain('synthetic-secret-grant-token');
  });

  it('只读 account 查询对 503 重试耗尽后返回 503 并记录脱敏状态码，不重试 401 或非 GET 写操作', async () => {
    const warn = vi.fn();
    const fetch503 = vi.fn<typeof fetch>(
      async () => new Response('synthetic-upstream-secret-body', { status: 503 }),
    );
    const client503 = new NewApiAccountClient({
      issuer: 'https://newapi.example.test',
      clientId: 'canvas',
      instanceId: 'test',
      redirectUri: 'http://localhost/v1/auth/newapi/callback',
      fetchImpl: fetch503,
      logger: { warn },
      readRetryDelayMs: 0,
    });

    await expect(client503.account('synthetic-secret-grant-token')).rejects.toMatchObject({
      code: 'upstream_unavailable',
      status: 503,
    });
    expect(fetch503).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('synthetic-upstream-secret-body');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('synthetic-secret-grant-token');
    expect(warn.mock.calls[1]?.[0]).toMatchObject({
      path: '/api/canvas/account',
      method: 'GET',
      attempt: 2,
      reason: 'http_status',
      upstreamStatus: 503,
    });

    const fetch401 = vi.fn<typeof fetch>(async () => new Response('{}', { status: 401 }));
    const client401 = new NewApiAccountClient({
      issuer: 'https://newapi.example.test',
      clientId: 'canvas',
      instanceId: 'test',
      redirectUri: 'http://localhost/v1/auth/newapi/callback',
      fetchImpl: fetch401,
      readRetryDelayMs: 0,
    });
    await expect(client401.account('synthetic-grant')).rejects.toMatchObject({
      code: 'authorization_revoked',
      status: 401,
    });
    expect(fetch401).toHaveBeenCalledOnce();

    const fetchWriteErr = vi.fn<typeof fetch>().mockRejectedValue(new TypeError('fetch failed'));
    const clientWrite = new NewApiAccountClient({
      issuer: 'https://newapi.example.test',
      clientId: 'canvas',
      instanceId: 'test',
      redirectUri: 'http://localhost/v1/auth/newapi/callback',
      fetchImpl: fetchWriteErr,
      readRetryDelayMs: 0,
    });
    await expect(clientWrite.exchange('one-time-code', 'verifier')).rejects.toMatchObject({
      code: 'upstream_unavailable',
      status: 503,
    });
    expect(fetchWriteErr).toHaveBeenCalledOnce();
  });

  it('account() 兼容包含与不包含 credits 的上游响应', async () => {
    const withCredits = new NewApiAccountClient({
      issuer: 'https://newapi.example.test',
      clientId: 'canvas',
      instanceId: 'test',
      redirectUri: 'http://localhost/v1/auth/newapi/callback',
      fetchImpl: vi.fn(async () =>
        Response.json({
          user: { id: '42', display_name: '创作者', status: 'active' },
          grant_id: 'grant-1',
          groups: ['default'],
          credits: 1250.5,
        }),
      ),
    });
    await expect(withCredits.account('synthetic-grant-token')).resolves.toMatchObject({
      grant_id: 'grant-1',
      credits: 1250.5,
    });

    const withoutCredits = new NewApiAccountClient({
      issuer: 'https://newapi.example.test',
      clientId: 'canvas',
      instanceId: 'test',
      redirectUri: 'http://localhost/v1/auth/newapi/callback',
      fetchImpl: vi.fn(async () =>
        Response.json({
          user: { id: '42', status: 'active' },
          grant_id: 'grant-1',
          groups: ['default'],
        }),
      ),
    });
    const state = await withoutCredits.account('synthetic-grant-token');
    expect(state.credits).toBeUndefined();
  });
});
