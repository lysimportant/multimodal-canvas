import { describe, expect, it, vi } from 'vitest';
import { NewApiVideoProvider, type ProviderJobUpdate } from './index.js';

const ll = 'LL- 2.5 满参（满血）';
const platformJobId = 'synthetic-task';
const videos = 'https://newapi.example/v1/videos';
const missing = {
  id: platformJobId,
  status: 'failed',
  error: { message: 'Upstream task not found' },
};
const completed = () =>
  Response.json({ id: platformJobId, status: 'completed', url: 'https://cdn.example/video.mp4' });

function run(poll: (attempt: number) => Response, modelAlias = ll, creationMissing = false) {
  const requests: string[] = [];
  const statuses: ProviderJobUpdate['status'][] = [];
  const provider = new NewApiVideoProvider({
    baseUrl: 'https://newapi.example/v1',
    apiKey: 'synthetic-key',
    videoContract: 'newapi-video-v1',
    ...(creationMissing ? {} : { pollIntervalMs: 0 }),
    fetchImpl: async (url, init) => {
      requests.push(`${init?.method} ${url}`);
      if (requests.length === 1)
        return Response.json(creationMissing ? missing : { id: platformJobId, status: 'queued' });
      // 不设置 maxPollAttempts；若实现无限轮询，让意外成功使拒绝断言失败。
      const attempt = requests.length - 1;
      return attempt > 64 ? completed() : poll(attempt);
    },
  });
  const result = provider.execute({
    snapshot: {
      projectId: 'synthetic-project',
      canvasRevision: 1,
      targetNodeId: 'video',
      modelAlias,
      submittedAt: '2026-09-05T00:00:00.000Z',
      parameters: {},
      nodes: [
        {
          id: 'video',
          type: 'video',
          position: { x: 0, y: 0 },
          data: { label: '视频', mediaType: 'video', mode: 'generate', prompt: 'A camera move' },
        },
      ],
      edges: [],
      inputs: [],
    },
    onProviderJob: ({ status }) => {
      statuses.push(status);
    },
  });
  function expectRequests(polls: number) {
    expect(requests).toEqual([
      `POST ${videos}`,
      ...Array(polls).fill(`GET ${videos}/${platformJobId}`),
    ]);
  }
  return { result, statuses, requests, expectRequests };
}

describe('newapi-video-v1 LL 视频任务查询一致性', () => {
  describe.each([
    {
      name: 'HTTP 404',
      reply: () => Response.json({ message: 'Task not found' }, { status: 404 }),
      originalCode: 'VIDEO_TASK_NOT_FOUND',
    },
    {
      name: 'failed + Upstream task not found',
      reply: () => Response.json(missing),
      originalCode: 'VIDEO_GENERATION_FAILED',
    },
  ])('$name', ({ reply, originalCode }) => {
    it('初次未找到后只查询同一任务，恢复成功前不通知失败', async () => {
      const { result, statuses, expectRequests } = run((n) => (n === 1 ? reply() : completed()));
      await expect(result).resolves.toMatchObject({
        providerJob: { platformJobId, status: 'succeeded' },
      });
      expectRequests(2);
      expect(statuses).not.toContain('failed');
    });

    it('持续未找到时有限复核，保留身份并返回未确认而非退款类错误', async () => {
      const { result, requests, statuses, expectRequests } = run(reply);
      await expect(result).rejects.toMatchObject({ code: 'VIDEO_TASK_UNCONFIRMED', platformJobId });
      expect(requests.length - 1).toBe(6);
      expectRequests(6);
      expect(statuses).not.toContain('failed');
    });

    it('其他型号仍按原错误立即停止', async () => {
      const { result, expectRequests } = run(reply, 'synthetic-video-2.5');
      await expect(result).rejects.toMatchObject({ code: originalCode, platformJobId });
      expectRequests(1);
    });
  });

  it('创建回包已有 ID 但提示未找到时，默认等待十秒再复核，不重发创建', async () => {
    vi.useFakeTimers();
    try {
      const { result, statuses, expectRequests } = run(completed, ll, true);
      await vi.advanceTimersByTimeAsync(9999);
      expectRequests(0);
      await vi.advanceTimersByTimeAsync(1);
      await expect(result).resolves.toMatchObject({
        providerJob: { platformJobId, status: 'succeeded' },
      });
      expectRequests(1);
      expect(statuses).not.toContain('failed');
    } finally {
      vi.useRealTimers();
    }
  });

  it('明确过期即使附有未找到消息也不复查', async () => {
    const { result, expectRequests } = run(() => Response.json({ ...missing, status: 'expired' }));
    await expect(result).rejects.toMatchObject({ code: 'VIDEO_GENERATION_FAILED', platformJobId });
    expectRequests(1);
  });

  it('HTTP 410 不按短暂 404 处理', async () => {
    const { result, expectRequests } = run(() => Response.json(missing, { status: 410 }));
    await expect(result).rejects.toMatchObject({
      code: 'VIDEO_TASK_NOT_FOUND',
      status: 410,
      platformJobId,
    });
    expectRequests(1);
  });

  it('明确业务失败立即通知失败', async () => {
    const { result, statuses, expectRequests } = run(() =>
      Response.json({ ...missing, error: { message: 'Content policy violation' } }),
    );
    await expect(result).rejects.toMatchObject({ code: 'VIDEO_GENERATION_FAILED', platformJobId });
    expectRequests(1);
    expect(statuses).toContain('failed');
  });

  it('未找到消息不能掩盖不同的任务身份', async () => {
    const { result, expectRequests } = run(() => Response.json({ ...missing, id: 'other-task' }));
    await expect(result).rejects.toMatchObject({ code: 'VIDEO_TASK_ID_MISMATCH', platformJobId });
    expectRequests(1);
  });
});
