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

const RAW_LEAK_TOKENS = [
  'Cloudflare',
  'NewAPI',
  'fail_to_fetch_task',
  'request_id',
  'req_secret_123',
  'vendor-secret.example',
  '<html>',
  'secret-upstream-token',
];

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
      '提示词或素材不符合内容规范，请调整后重试',
      'CONTENT_BLOCKED',
      '内容审核未通过，请调整提示词或素材后重试（错误码：CONTENT_BLOCKED）',
      undefined,
    ],
    [
      '生成超时，请重新提交',
      'GENERATION_TIMEOUT',
      '生成超时，请重新提交（错误码：GENERATION_TIMEOUT）',
      undefined,
    ],
    [
      '生成超时，请重新提交；NewAPI 费用已退还',
      'GENERATION_TIMEOUT',
      '生成超时，请重新提交（错误码：GENERATION_TIMEOUT）；费用已退还',
      undefined,
    ],
    [
      '参考素材公网可读性预检失败：素材服务返回 HTTP 429；本次未提交生成请求。',
      'ASSET_ERROR',
      '素材报错，请检查或更换素材后重试（错误码：ASSET_ERROR）',
      undefined,
    ],
    [
      '参考素材无法识别或无法访问，请更换后重试',
      'ASSET_ERROR',
      '素材报错，请检查或更换素材后重试（错误码：ASSET_ERROR）',
      undefined,
    ],
    [
      'images[3]：参考图宽和高都至少 300 像素，现在是 512×290。',
      'ASSET_DIMENSION_INVALID',
      '参考素材尺寸或比例不符合要求，请调整后重试（错误码：ASSET_DIMENSION_INVALID）',
      undefined,
    ],
    [
      'too many images: max 5 allowed',
      'ASSET_TOO_MANY',
      '参考素材过多，请减少素材数量后重试（错误码：ASSET_TOO_MANY）',
      undefined,
    ],
    [
      '参考素材文件过大，超过 20MB',
      'ASSET_TOO_LARGE',
      '参考素材文件过大，请压缩或更换后重试（错误码：ASSET_TOO_LARGE）',
      undefined,
    ],
    [
      'unsupported mime type image/tiff',
      'ASSET_FORMAT_UNSUPPORTED',
      '参考素材格式不支持，请更换后重试（错误码：ASSET_FORMAT_UNSUPPORTED）',
      undefined,
    ],
    [
      'insufficient_quota',
      'QUOTA_INSUFFICIENT',
      '账户余额或额度不足，请充值后重试（错误码：QUOTA_INSUFFICIENT）',
      undefined,
    ],
    [
      '模型已下线，请重新选择。本次未扣积分。',
      'MODEL_UNAVAILABLE',
      '当前模型暂不可用，请更换模型后重试（错误码：MODEL_UNAVAILABLE）；本次未扣费',
      undefined,
    ],
    [
      'resolution 现在只能是 720p',
      'PARAM_INVALID',
      '请求参数不符合要求，请调整参数后重试（错误码：PARAM_INVALID）',
      undefined,
    ],
    [
      'invalid_parameter: Video duration must be an integer from 4 to 30 seconds',
      'PARAM_INVALID',
      '请求参数不符合要求，请调整参数后重试（错误码：PARAM_INVALID）',
      undefined,
    ],
    [
      'HTTP 429 Too Many Requests',
      'RATE_LIMITED',
      '请求过于频繁，请稍后重试（错误码：RATE_LIMITED）',
      undefined,
    ],
    [
      'Skill 返回的 JSON 无效或不完整，需要包含有效的 prompt 字段；无法通过归档重试修复',
      'GENERATION_FAILED',
      '生成失败，请稍后重试（错误码：GENERATION_FAILED）',
      undefined,
    ],
    [
      'R2 archive failed',
      'RESULT_SAVE_FAILED',
      '结果保存失败，请联系管理员处理（错误码：RESULT_SAVE_FAILED）',
      undefined,
    ],
    [
      '<html>Cloudflare Bad Gateway HTTP 502 request_id=req_secret_123</html>',
      'HTTP_502',
      '生成失败，请稍后重试（错误码：HTTP_502）',
      undefined,
    ],
    ['用户已取消任务', 'RUN_CANCELLED', '任务已取消（错误码：RUN_CANCELLED）', undefined],
    [
      '任意内部错误',
      'SUBMISSION_UNKNOWN',
      '提交状态未确认，请勿重复提交，稍后刷新查看（错误码：SUBMISSION_UNKNOWN）',
      { unknownSubmission: true },
    ],
  ] as const)('classifies %j -> %s', (raw, expectedCode, expectedMessage, options) => {
    const result = formatUserVisibleRunError(raw, options);
    expect(result.code).toBe(expectedCode);
    expect(result.message).toBe(expectedMessage);
    for (const token of RAW_LEAK_TOKENS) {
      expect(result.message).not.toContain(token);
    }
  });

  it('never leaks upstream vendor JSON, URLs, or internal diagnostics to non-admins', () => {
    const raw =
      'NewAPI fail_to_fetch_task: {"error":"boom","request_id":"req_secret_123","url":"https://vendor-secret.example/x?sig=secret-upstream-token"} <html>Cloudflare</html>';
    const masked = formatRunErrorForViewer(raw, false);
    expect(masked).toBe('生成失败，请稍后重试（错误码：GENERATION_FAILED）');
    for (const token of RAW_LEAK_TOKENS) {
      expect(masked).not.toContain(token);
    }

    const detailed = formatRunErrorForViewer(raw, true);
    expect(detailed).toContain('fail_to_fetch_task');
    expect(detailed).toContain('[REDACTED_URL]');
    expect(detailed).not.toContain('secret-upstream-token');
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
      'NewAPI fail_to_fetch_task HTTP 502 Cloudflare request_id=req_secret_123 https://vendor-secret.example/a?token=secret-upstream-token';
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

      const memberRun = await app.inject({
        method: 'GET',
        url: `/v1/runs/${run.id}`,
        headers: memberHeaders,
      });
      expect(memberRun.statusCode).toBe(200);
      expect(memberRun.json().run.error).toBe('生成失败，请稍后重试（错误码：HTTP_502）');
      for (const token of RAW_LEAK_TOKENS) {
        expect(memberRun.json().run.error).not.toContain(token);
      }

      const memberProjectRuns = await app.inject({
        method: 'GET',
        url: `/v1/projects/${memberProject.id}/runs`,
        headers: memberHeaders,
      });
      expect(memberProjectRuns.statusCode).toBe(200);
      expect(memberProjectRuns.json().runs[0].error).toBe(
        '生成失败，请稍后重试（错误码：HTTP_502）',
      );

      const memberAccountRuns = await app.inject({
        method: 'GET',
        url: '/v1/account/runs',
        headers: memberHeaders,
      });
      expect(memberAccountRuns.statusCode).toBe(200);
      expect(memberAccountRuns.json().runs[0].error).toBe(
        '生成失败，请稍后重试（错误码：HTTP_502）',
      );

      const memberAccountRunDetail = await app.inject({
        method: 'GET',
        url: `/v1/account/runs/${run.id}`,
        headers: memberHeaders,
      });
      expect(memberAccountRunDetail.statusCode).toBe(200);
      expect(memberAccountRunDetail.json().run.error).toBe(
        '生成失败，请稍后重试（错误码：HTTP_502）',
      );

      const adminRun = await app.inject({
        method: 'GET',
        url: `/v1/runs/${adminOwnedRun.id}`,
        headers: adminHeaders,
      });
      expect(adminRun.statusCode).toBe(200);
      expect(adminRun.json().run.error).toContain('NewAPI fail_to_fetch_task HTTP 502 Cloudflare');
      expect(adminRun.json().run.error).toContain('[REDACTED_URL]');
      expect(adminRun.json().run.error).not.toContain('secret-upstream-token');

      const adminProjectRuns = await app.inject({
        method: 'GET',
        url: `/v1/projects/${adminProject.id}/runs`,
        headers: adminHeaders,
      });
      expect(adminProjectRuns.statusCode).toBe(200);
      expect(adminProjectRuns.json().runs[0].error).toContain('fail_to_fetch_task');

      const adminAccountRuns = await app.inject({
        method: 'GET',
        url: '/v1/admin/runs',
        headers: adminHeaders,
      });
      expect(adminAccountRuns.statusCode).toBe(200);
      const adminMemberRun = adminAccountRuns
        .json()
        .runs.find((item: { id: string }) => item.id === run.id);
      expect(adminMemberRun.error).toContain('fail_to_fetch_task');
      expect(adminMemberRun.error).toContain('[REDACTED_URL]');

      const adminAccountRunDetail = await app.inject({
        method: 'GET',
        url: `/v1/admin/runs/${run.id}`,
        headers: adminHeaders,
      });
      expect(adminAccountRunDetail.statusCode).toBe(200);
      expect(adminAccountRunDetail.json().run.error).toContain('fail_to_fetch_task');
    } finally {
      await app.close();
    }
  });
});
