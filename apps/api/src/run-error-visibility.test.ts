import type { RunRecord } from '@multimodal-canvas/domain';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryAssetStore } from './assets';
import { TestAuthContext } from './fixtures/auth-session';
import { buildApp } from './fixtures/test-app';
import { MemoryProjectStore } from './projects';
import {
  canViewDetailedRunError,
  formatRunErrorForViewer,
  formatUserVisibleRunError,
} from './run-error-visibility';
import { createRunSnapshot, type RunService } from './runs';

function failedRun(projectId: string, userId: string, error: string, id = 'run-err-1'): RunRecord {
  const timestamp = '2026-12-31T00:00:00.000Z';
  return {
    id,
    userId,
    projectId,
    targetNodeId: 'video-target',
    status: 'failed',
    progress: 20,
    attempt: 1,
    provider: 'newapi',
    modelAlias: 'synthetic-video-model',
    snapshot: createRunSnapshot(
      projectId,
      {
        revision: 1,
        nodes: [
          {
            id: 'video-target',
            type: 'video',
            position: { x: 0, y: 0 },
            data: {
              label: '测试视频',
              mediaType: 'video',
              mode: 'generate',
              prompt: 'synthetic prompt',
            },
          },
        ],
        edges: [],
      },
      'video-target',
      { modelAlias: 'synthetic-video-model', credentialId: 'cred-1' },
    ),
    error,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
}

function mockRunService(records: RunRecord[]): RunService {
  return {
    create: vi.fn(),
    get: vi.fn(async (id: string) => records.find((run) => run.id === id)),
    listByProject: vi.fn(async (projectId: string) =>
      records.filter((run) => run.projectId === projectId),
    ),
    retry: vi.fn(),
    cancel: vi.fn(),
    close: vi.fn(async () => undefined),
  };
}

describe('run-error-visibility', () => {
  beforeEach(() => {
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('API_JWT_SECRET', 'synthetic-test-secret');
    vi.stubEnv('API_AUTH_TOKEN', '');
    vi.stubEnv('WEB_PORT', '5173');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('allows detailed errors only for admin and api-token callers', () => {
    expect(canViewDetailedRunError({ role: 'admin', method: 'jwt' })).toBe(true);
    expect(canViewDetailedRunError({ method: 'api-token' })).toBe(true);
    expect(canViewDetailedRunError({ role: 'user', method: 'jwt' })).toBe(false);
    expect(canViewDetailedRunError({ method: 'anonymous' })).toBe(false);
    expect(canViewDetailedRunError(null)).toBe(false);
    expect(canViewDetailedRunError(undefined)).toBe(false);
  });

  it.each([
    [
      '专线1不支持参考视频，请移除后提交。本次未扣积分。',
      'RUN_FAILED',
      '专线1不支持参考视频，请移除后提交。本次未扣积分。',
      undefined,
    ],
    [
      '1080P 提示词至少 10 字，4 个英文字母算 1 字。本次未提交、未扣积分。',
      'RUN_FAILED',
      '1080P 提示词至少 10 字，4 个英文字母算 1 字。本次未提交、未扣积分。',
      undefined,
    ],
    [
      'The prompt is too long: prompts must be under 1024 characters (yours has 2861)',
      'RUN_FAILED',
      'The prompt is too long: prompts must be under 1024 characters (yours has 2861)',
      undefined,
    ],
    [
      'images[3]：参考图宽和高都至少 300 像素，现在是 512×290。',
      'RUN_FAILED',
      'images[3]：参考图宽和高都至少 300 像素，现在是 512×290。',
      undefined,
    ],
    ['3元素与元数据校验失败', 'RUN_FAILED', '3元素与元数据校验失败', undefined],
    [
      '原请求可能已经送达，禁止重复创建',
      'SUBMISSION_UNKNOWN',
      '原请求可能已经送达，禁止重复创建',
      undefined,
    ],
    ['任意未知提交错误', 'SUBMISSION_UNKNOWN', '任意未知提交错误', { unknownSubmission: true }],
  ] as const)(
    'preserves normal error text %j for non-admins',
    (raw, expectedCode, expectedMessage, options) => {
      const result = formatUserVisibleRunError(raw, options);
      expect(result.code).toBe(expectedCode);
      expect(result.message).toBe(expectedMessage);
    },
  );

  it.each([
    [
      'Not enough quota to pre-consume for this request: ¥0.002282 remaining, ¥12.474000 required',
      'Not enough quota to pre-consume for this request: remaining, required',
    ],
    [
      '{"code":"insufficient_user_quota","message":"Not enough quota to pre-consume for this request: ¥4.217454 remaining, ¥4.800000 required","data":null}',
      '{"code":"insufficient_user_quota","message":"Not enough quota to pre-consume for this request: remaining, required","data":null}',
    ],
    ['余额不足：需要 ￥50，当前 -$5，差额 9.99€', '余额不足：需要，当前，差额'],
    ['price USD 3.5, fee 100 CNY, cost 12.5元, bonus 50美元', 'price, fee, cost, bonus'],
    ['货币符号 ¥ $ € £ 不可展示', '货币符号 不可展示'],
    ['Kling 4.5 全能参考目前仅支持 480P', 'Kling 全能参考目前仅支持 480P'],
    ['cost 0.002282, ratio 1,234.56, delta .50', 'cost, ratio, delta'],
    ['version 1.0.0 failed', 'version failed'],
    ['¥12.50', '生成失败，请稍后重试'],
    ['0.5', '生成失败，请稍后重试'],
    ['   ', '生成失败，请稍后重试'],
  ])('strips currency symbols, monetary amounts, and decimals from %j', (raw, expected) => {
    const masked = formatRunErrorForViewer(raw, false);
    expect(masked).toBe(expected);
    expect(masked).not.toMatch(/[¥￥$€£₩₽₹฿₫¢￠]/);
    expect(masked).not.toMatch(/\d+\.\d+/);
    expect(masked).not.toMatch(/\.\d+/);
  });

  it('keeps URLs and secrets redacted for both non-admins and admins while only stripping money for non-admins', () => {
    const raw =
      'provider error: ¥0.002282 remaining, ¥12.474000 required; authorization: Bearer secret-bearer; api_key=sk-secret123; url=https://vendor-secret.example/x?sig=secret-upstream-token data:image/png;base64,abc /v1/assets/a1/versions/1/content?token=secret-asset';
    const member = formatRunErrorForViewer(raw, false);
    expect(member).toContain('provider error:');
    expect(member).toContain('remaining, required');
    expect(member).toContain('[REDACTED]');
    expect(member).toContain('[REDACTED_URL]');
    expect(member).not.toContain('¥');
    expect(member).not.toContain('0.002282');
    expect(member).not.toContain('12.474000');
    expect(member).not.toContain('secret-bearer');
    expect(member).not.toContain('sk-secret123');
    expect(member).not.toContain('secret-upstream-token');
    expect(member).not.toContain('secret-asset');

    const detailed = formatRunErrorForViewer(raw, true);
    expect(detailed).toContain('¥0.002282 remaining, ¥12.474000 required');
    expect(detailed).toContain('[REDACTED]');
    expect(detailed).toContain('[REDACTED_URL]');
    expect(detailed).not.toContain('secret-bearer');
    expect(detailed).not.toContain('sk-secret123');
    expect(detailed).not.toContain('secret-upstream-token');
    expect(detailed).not.toContain('secret-asset');
  });

  it('enforces role-based error visibility across run and account HTTP endpoints', async () => {
    const context = new TestAuthContext();
    const adminSession = await context.session({
      email: 'admin@example.test',
      role: 'admin',
    });
    const memberSession = await context.session({
      email: 'member@example.test',
    });

    const projectStore = new MemoryProjectStore();
    const memberProject = await projectStore.create(
      { name: 'Member Project' },
      { ownerId: memberSession.user.id },
    );
    const adminProject = await projectStore.create(
      { name: 'Admin Project' },
      { ownerId: adminSession.user.id },
    );

    const rawError =
      '专线1不支持参考视频；Not enough quota: ¥0.530000 remaining, ¥0.600000 required; https://vendor-secret.example/a?token=secret-upstream-token';
    const run = failedRun(memberProject.id, memberSession.user.id, rawError, 'run-member-err');
    const adminOwnedRun = failedRun(
      adminProject.id,
      adminSession.user.id,
      rawError,
      'run-admin-err',
    );
    const app = buildApp({
      logger: false,
      ...context.appOptions,
      assetStore: new MemoryAssetStore(),
      projectStore,
      runService: mockRunService([run, adminOwnedRun]),
    });

    try {
      const adminHeaders = { authorization: `Bearer ${adminSession.accessToken}` };
      const memberHeaders = { authorization: `Bearer ${memberSession.accessToken}` };
      const expectedMemberError =
        '专线1不支持参考视频；Not enough quota: remaining, required; [REDACTED_URL]';

      const memberRun = await app.inject({
        method: 'GET',
        url: `/v1/runs/${run.id}`,
        headers: memberHeaders,
      });
      expect(memberRun.statusCode).toBe(200);
      expect(memberRun.json().run.error).toBe(expectedMemberError);
      expect(memberRun.json().run.error).not.toContain('secret-upstream-token');
      expect(memberRun.json().run.error).not.toMatch(/[¥￥$€£]|\d+\.\d+/);

      const memberProjectRuns = await app.inject({
        method: 'GET',
        url: `/v1/projects/${memberProject.id}/runs`,
        headers: memberHeaders,
      });
      expect(memberProjectRuns.statusCode).toBe(200);
      expect(memberProjectRuns.json().runs[0].error).toBe(expectedMemberError);

      const memberAccountRuns = await app.inject({
        method: 'GET',
        url: '/v1/account/runs',
        headers: memberHeaders,
      });
      expect(memberAccountRuns.statusCode).toBe(200);
      expect(memberAccountRuns.json().runs[0].error).toBe(expectedMemberError);

      const memberAccountRunDetail = await app.inject({
        method: 'GET',
        url: `/v1/account/runs/${run.id}`,
        headers: memberHeaders,
      });
      expect(memberAccountRunDetail.statusCode).toBe(200);
      expect(memberAccountRunDetail.json().run.error).toBe(expectedMemberError);

      const adminRun = await app.inject({
        method: 'GET',
        url: `/v1/runs/${adminOwnedRun.id}`,
        headers: adminHeaders,
      });
      expect(adminRun.statusCode).toBe(200);
      expect(adminRun.json().run.error).toContain('专线1不支持参考视频');
      expect(adminRun.json().run.error).toContain('¥0.530000 remaining, ¥0.600000 required');
      expect(adminRun.json().run.error).toContain('[REDACTED_URL]');
      expect(adminRun.json().run.error).not.toContain('secret-upstream-token');

      const adminProjectRuns = await app.inject({
        method: 'GET',
        url: `/v1/projects/${adminProject.id}/runs`,
        headers: adminHeaders,
      });
      expect(adminProjectRuns.statusCode).toBe(200);
      expect(adminProjectRuns.json().runs[0].error).toContain('¥0.530000');

      const adminAccountRuns = await app.inject({
        method: 'GET',
        url: '/v1/admin/runs',
        headers: adminHeaders,
      });
      expect(adminAccountRuns.statusCode).toBe(200);
      const adminMemberRun = adminAccountRuns
        .json()
        .runs.find((item: { id: string }) => item.id === run.id);
      expect(adminMemberRun.error).toContain('¥0.530000 remaining, ¥0.600000 required');
      expect(adminMemberRun.error).toContain('[REDACTED_URL]');

      const adminAccountRunDetail = await app.inject({
        method: 'GET',
        url: `/v1/admin/runs/${run.id}`,
        headers: adminHeaders,
      });
      expect(adminAccountRunDetail.statusCode).toBe(200);
      expect(adminAccountRunDetail.json().run.error).toContain('¥0.530000');
    } finally {
      await app.close();
    }
  });
});
