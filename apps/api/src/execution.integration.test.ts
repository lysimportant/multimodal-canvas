import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { PrismaClient, type Prisma } from '@prisma/client';
import { runJobDataSchema, type RunSnapshot } from '@multimodal-canvas/domain';
import { ExecutionError, PrismaExecutionService } from '@multimodal-canvas/execution';
import { Queue } from 'bullmq';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { databaseRunId, PrismaRunPersistence } from './run-persistence';
import { BullMqRunService, redisConnectionFromUrl } from './runs';

const databaseUrl = process.env.TEST_DATABASE_URL?.trim();
const redisUrl = process.env.TEST_REDIS_URL?.trim();
if (process.env.REQUIRE_INTEGRATION_SERVICES === 'true' && (!databaseUrl || !redisUrl)) {
  throw new Error(
    'Integration test configuration is incomplete: TEST_DATABASE_URL and TEST_REDIS_URL are required',
  );
}
if (databaseUrl || redisUrl) {
  if (!databaseUrl || !redisUrl)
    throw new Error('执行集成验收必须同时提供 TEST_DATABASE_URL 与 TEST_REDIS_URL');
  const database = new URL(databaseUrl);
  const redis = new URL(redisUrl);
  if (
    !['127.0.0.1', 'localhost'].includes(database.hostname) ||
    !/(?:_test|_ci)$/.test(database.pathname) ||
    !['127.0.0.1', 'localhost'].includes(redis.hostname) ||
    redis.pathname !== '/15'
  )
    throw new Error('执行验收仅接受已确认隔离的本机 _test/_ci 数据库和 Redis DB 15');
}

const integrationDescribe = databaseUrl && redisUrl ? describe : describe.skip;
integrationDescribe('中性执行授权与 outbox（隔离 PostgreSQL + Redis）', () => {
  const schemaName = `execution_${randomUUID().replaceAll('-', '')}`;
  const queueName = `execution-api-test-${randomUUID()}`;
  const projectId = randomUUID();
  const userId = randomUUID();
  const credentialId = randomUUID();
  const owner = { userId, projectId, credentialId };
  const workspaceRoot = fileURLToPath(new URL('../../../', import.meta.url));
  const prismaCli = fileURLToPath(
    new URL('../../../node_modules/prisma/build/index.js', import.meta.url),
  );
  const prismaSchema = fileURLToPath(new URL('../../../prisma/schema.prisma', import.meta.url));
  const execFileAsync = promisify(execFile);
  let prisma: PrismaClient;
  let queue: Queue;
  let singleConnectionQueue: Queue | undefined;
  let service: BullMqRunService;
  let execution: PrismaExecutionService;

  beforeAll(async () => {
    const scopedUrl = new URL(databaseUrl!);
    scopedUrl.searchParams.set('schema', schemaName);
    await execFileAsync(
      process.execPath,
      [prismaCli, 'db', 'push', '--schema', prismaSchema, '--skip-generate'],
      {
        cwd: workspaceRoot,
        env: { ...process.env, DATABASE_URL: scopedUrl.toString() },
        maxBuffer: 4 * 1024 * 1024,
      },
    );
    prisma = new PrismaClient({ datasources: { db: { url: scopedUrl.toString() } } });
    await prisma.$connect();
    await seedAccount(owner);
    const connection = redisConnectionFromUrl(redisUrl!);
    queue = new Queue(queueName, { connection });
    execution = new PrismaExecutionService(prisma);
    service = new BullMqRunService({
      execution,
      connection,
      queueName,
      providerName: 'newapi',
      persistence: new PrismaRunPersistence(prisma),
    });
  }, 60_000);

  async function seedAccount(account: typeof owner) {
    const { userId, projectId, credentialId } = account;
    await prisma.user.create({
      data: { id: userId, role: 'USER', status: 'active' },
    });
    await prisma.project.create({
      data: { id: projectId, ownerId: userId, name: 'Execution integration' },
    });
    await prisma.aiCredential.create({
      data: {
        id: credentialId,
        ownerId: userId,
        label: 'Canvas default',
        baseUrl: 'https://newapi.example/v1',
        encryptedApiKey: 'synthetic-encrypted-key',
        keyFingerprint: 'synthetic-fingerprint',
        version: 1,
      },
    });
    const frozen = executionSnapshot(account).executionBindings!.target!;
    if (!frozen.authority) throw new Error('New API fixture requires authority');
    await prisma.newApiIdentity.create({
      data: {
        userId,
        issuer: frozen.authority.issuer,
        externalUserId: frozen.authority.externalUserId,
        instanceId: frozen.authority.instanceId,
        grantId: frozen.authority.grantId,
        encryptedGrant: 'synthetic-execution-grant',
        expiresAt: new Date(Date.now() + 3600000),
        status: 'active',
        groups: {
          create: {
            group: frozen.authority.group,
            operationId: randomUUID(),
            credentialId,
            upstreamTokenId: frozen.authority.tokenId,
            credentialRevision: frozen.authority.credentialRevision,
            permissionRevision: frozen.authority.permissionRevision,
            autoGroups: frozen.authority.autoGroups,
            status: 'active',
          },
        },
      },
    });
  }

  afterAll(async () => {
    vi.restoreAllMocks();
    await service?.close();
    if (singleConnectionQueue) {
      await singleConnectionQueue.obliterate();
      await singleConnectionQueue.close();
    }
    if (queue) {
      await queue.obliterate();
      await queue.close();
    }
    if (prisma) {
      await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
      await prisma.$disconnect();
    }
  }, 30_000);

  it('旧 outbox 发布失败时新任务仍立即入队，恢复与重复派发不新增 job', async () => {
    const snapshot = executionSnapshot();
    const add = vi
      .spyOn(Queue.prototype, 'add')
      .mockRejectedValueOnce(new Error('synthetic queue publish failure'));

    const accepted = await service.create(snapshot, {
      userId,
      idempotencyKey: 'atomic-submission',
    });
    expect(accepted.status).toBe('queued');
    expect(await queue.getWaitingCount()).toBe(0);
    expect(await prisma.executionAuthorization.count({ where: { runId: accepted.id } })).toBe(1);
    expect(await prisma.runOutbox.count({ where: { runId: accepted.id, publishedAt: null } })).toBe(
      1,
    );
    add.mockRestore();

    const originalAdd = Queue.prototype.add;
    const rejectOldJob = vi.spyOn(Queue.prototype, 'add').mockImplementation(function (
      this: Queue,
      name,
      data,
      options,
    ) {
      if (options?.jobId === accepted.id)
        return Promise.reject(new Error('synthetic outbox rejection'));
      return originalAdd.call(this, name, data, options);
    });
    let newerId: string;
    try {
      const newer = await service.create(snapshot, {
        userId,
        idempotencyKey: 'atomic-submission-while-old-fails',
      });
      newerId = newer.id;
      expect(await queue.getJob(newerId)).toBeDefined();
      expect(await queue.getJob(accepted.id)).toBeUndefined();
      expect(rejectOldJob).toHaveBeenCalledExactlyOnceWith(
        'run',
        expect.objectContaining({ runId: newerId }),
        expect.objectContaining({ jobId: newerId }),
      );
      await expect(service.dispatchOutbox()).rejects.toThrow('synthetic outbox rejection');
      expect(await queue.getWaitingCount()).toBe(1);
    } finally {
      rejectOldJob.mockRestore();
    }

    await service.dispatchOutbox();
    await service.dispatchOutbox();
    expect(await queue.getWaitingCount()).toBe(2);
    expect(await prisma.executionAuthorization.count({ where: { runId: accepted.id } })).toBe(1);
    expect(await prisma.runOutbox.count({ where: { runId: accepted.id } })).toBe(1);

    const repeated = await service.create(snapshot, {
      userId,
      idempotencyKey: 'atomic-submission',
    });
    expect(repeated.id).toBe(accepted.id);
    expect(await queue.getWaitingCount()).toBe(2);

    await expect(
      service.create(snapshot, {
        userId: randomUUID(),
        idempotencyKey: 'atomic-submission',
      }),
    ).rejects.toBeInstanceOf(ExecutionError);
    await (await queue.getJob(newerId))!.remove();
  });

  it('取消先更新 PostgreSQL，迟到派发只能发布 cancelRequested 的原任务', async () => {
    const add = vi
      .spyOn(Queue.prototype, 'add')
      .mockRejectedValueOnce(new Error('synthetic queue publish failure'));
    const accepted = await service.create(executionSnapshot(), {
      userId,
      idempotencyKey: 'cancel-before-publish',
    });
    add.mockRestore();

    const cancelled = await service.cancel(accepted.id);
    expect(cancelled.status).toBe('cancel_requested');
    const outbox = await prisma.runOutbox.findUniqueOrThrow({ where: { runId: accepted.id } });
    expect(outbox.payload).toMatchObject({ cancelRequested: true });

    await service.dispatchOutbox();
    const job = await queue.getJob(accepted.id);
    expect(job?.data).toMatchObject({ runId: accepted.id, cancelRequested: true });
    await expect(
      execution.beginSend({
        runId: accepted.id,
        nodeId: 'target',
        attempt: 1,
        requestIdentity: 'cancelled-request',
      }),
    ).rejects.toMatchObject({ code: 'authorization_revoked' });
  });

  it('同一幂等身份并发受理只创建一个 Run、授权、outbox 和 job', async () => {
    const accepted = await Promise.all(
      Array.from({ length: 4 }, () =>
        service.create(executionSnapshot(), {
          userId,
          idempotencyKey: 'concurrent-submission',
        }),
      ),
    );
    const runIds = new Set(accepted.map((run) => run.id));
    expect(runIds.size).toBe(1);
    const [runId] = runIds;
    expect(await prisma.executionAuthorization.count({ where: { runId } })).toBe(1);
    expect(await prisma.runOutbox.count({ where: { runId } })).toBe(1);
    expect(await queue.getJob(runId!)).toBeTruthy();
  });

  it('同一用户并发提交 32 个独立请求，每个都完成授权和入队，无需等待其他任务完成', async () => {
    const before = await queue.getWaitingCount();
    const submissions = Array.from({ length: 32 }, (_, index) =>
      service.create(executionSnapshot(), {
        userId,
        idempotencyKey: `independent-submission-${index}`,
      }),
    );
    const ids = (await Promise.all(submissions)).map((run) => run.id);
    expect(new Set(ids).size).toBe(32);
    const where = { runId: { in: ids } };
    expect(await prisma.executionAuthorization.count({ where })).toBe(32);
    expect(await prisma.runOutbox.count({ where: { ...where, publishedAt: { not: null } } })).toBe(
      32,
    );
    expect(await queue.getWaitingCount()).toBe(before + 32);
    await service.dispatchOutbox();
    expect(await queue.getWaitingCount()).toBe(before + 32);
  });

  it('四个账号同时提交相同编号的请求，按项目防重并隔离授权、队列和事件', async () => {
    const accounts = Array.from({ length: 4 }, () => ({
      userId: randomUUID(),
      projectId: randomUUID(),
      credentialId: randomUUID(),
    }));
    await Promise.all(accounts.map(seedAccount));
    const before = await queue.getWaitingCount();
    const submissions = await Promise.all(
      accounts.map(async (account) => {
        const snapshot = executionSnapshot(account);
        const submit = (index: number) =>
          service.create(snapshot, {
            userId: account.userId,
            idempotencyKey: `shared-number-${index}`,
          });
        const [repeated, ...runs] = await Promise.all([
          submit(0),
          ...Array.from({ length: 8 }, (_, index) => submit(index)),
        ]);
        expect(repeated.id).toBe(runs[0]!.id);
        return { account, ids: runs.map((run) => run.id) };
      }),
    );
    const allIds = submissions.flatMap(({ ids }) => ids);
    expect(new Set(allIds).size).toBe(32);
    expect(await queue.getWaitingCount()).toBe(before + 32);
    const databaseIds = allIds.map(databaseRunId);
    const providerJobs = await prisma.providerJob.findMany({
      where: { runId: { in: databaseIds } },
      select: { runId: true },
    });
    expect(providerJobs.map(({ runId }) => runId).sort()).toEqual([...databaseIds].sort());
    for (const { account, ids } of submissions) {
      const { userId, projectId, credentialId } = account;
      expect(
        await prisma.executionAuthorization.count({
          where: { userId, projectId, runId: { in: ids } },
        }),
      ).toBe(ids.length);
      const jobs = await Promise.all(ids.map((id) => queue.getJob(id)));
      for (const job of jobs) {
        expect(job?.data).toMatchObject({
          userId,
          snapshot: { projectId, executionBindings: { target: { credentialId } } },
        });
      }
      const details = await service.getProjectRunChanges(projectId, databaseIds);
      expect(details.flatMap((run) => (run ? [run.id] : []))).toEqual(ids);
    }
  });

  it('SSE 用数据库 ID 批读时保留外部身份、项目隔离和已离队结果', async () => {
    const runs = await Promise.all(
      Array.from({ length: 16 }, (_, index) =>
        service.create(executionSnapshot(), { userId, idempotencyKey: `sse-detail-${index}` }),
      ),
    );
    const ids = runs.map(({ id }) => databaseRunId(id));
    const first = runs[0]!;
    const job = await queue.getJob(first.id);
    expect(job).toBeDefined();
    await job!.remove();
    await prisma.run.update({ where: { id: ids[0] }, data: { status: 'CANCELLED' } });
    const details = await service.getProjectRunChanges(projectId, ids);
    expect(details.map((run) => run?.id)).toEqual(runs.map((run) => run.id));
    expect(details[0]?.status).toBe('cancelled');
    expect(details.slice(1).every((run) => run?.status === 'queued')).toBe(true);
    expect(await service.getProjectRunChanges(randomUUID(), ids)).toEqual(ids.map(() => undefined));
  });

  it('Prisma 单连接也能同一事务读取状态并及时派发，重复扫描保留原 Job', async () => {
    const scopedUrl = new URL(databaseUrl!);
    scopedUrl.searchParams.set('schema', schemaName);
    scopedUrl.searchParams.set('connection_limit', '1');
    scopedUrl.searchParams.set('pool_timeout', '1');
    const singlePrisma = new PrismaClient({ datasources: { db: { url: scopedUrl.toString() } } });
    const connection = redisConnectionFromUrl(redisUrl!);
    const singleQueueName = `${queueName}-single-connection`;
    const singleQueue = new Queue(singleQueueName, { connection });
    singleConnectionQueue = singleQueue;
    const singleService = new BullMqRunService({
      execution: new PrismaExecutionService(singlePrisma),
      connection,
      queueName: singleQueueName,
      providerName: 'newapi',
      persistence: new PrismaRunPersistence(singlePrisma),
    });
    try {
      const request = { userId, idempotencyKey: 'single-connection-submission' };
      const accepted = await singleService.create(executionSnapshot(), request);
      expect(accepted.status).toBe('queued');
      expect((await singleQueue.getJob(accepted.id))?.data).toMatchObject({
        runId: accepted.id,
        cancelRequested: false,
      });
      const acceptedOutbox = await singlePrisma.runOutbox.findUniqueOrThrow({
        where: { runId: accepted.id },
      });
      expect(acceptedOutbox).toMatchObject({
        publishedAt: expect.any(Date),
        attempts: 1,
        lastError: null,
      });
      expect((await singleService.create(executionSnapshot(), request)).id).toBe(accepted.id);
      await singleService.dispatchOutbox();
      await singleService.dispatchOutbox();
      expect(await singleQueue.getWaitingCount()).toBe(1);
      expect(
        await singlePrisma.runOutbox.findUniqueOrThrow({ where: { runId: accepted.id } }),
      ).toEqual(acceptedOutbox);
    } finally {
      await Promise.all([singleService.close(), singlePrisma.$disconnect()]);
    }
  });

  it('拒绝缺少逐节点执行授权的 New API 新任务，且不写 outbox 或队列', async () => {
    const unauthorized = executionSnapshot();
    delete unauthorized.executionBindings;
    const before = {
      authorizations: await prisma.executionAuthorization.count(),
      outbox: await prisma.runOutbox.count(),
      waiting: await queue.getWaitingCount(),
    };

    await expect(
      service.create(unauthorized, {
        userId,
        idempotencyKey: 'missing-execution-binding',
      }),
    ).rejects.toMatchObject({ code: 'binding_required' });

    expect(await prisma.executionAuthorization.count()).toBe(before.authorizations);
    expect(await prisma.runOutbox.count()).toBe(before.outbox);
    expect(await queue.getWaitingCount()).toBe(before.waiting);
  });

  it('已发布 job 丢失后并发恢复原 Run，保留授权和原视频发送身份', async () => {
    const accepted = await service.create(executionSnapshot(), {
      userId,
      idempotencyKey: 'lost-published-job',
    });
    const authorization = await execution.requireAuthorization(accepted.id);
    await execution.beginSend({
      runId: accepted.id,
      nodeId: 'target',
      attempt: 1,
      requestIdentity: 'original-provider-request',
    });
    await execution.finishSend({
      runId: accepted.id,
      nodeId: 'target',
      attempt: 1,
      status: 'sent',
      platformJobId: 'original-video-task',
    });
    await prisma.run.update({
      where: { id: authorization.databaseRunId },
      data: { status: 'PROCESSING' },
    });
    const outbox = await prisma.runOutbox.findUniqueOrThrow({ where: { runId: accepted.id } });
    expect(outbox.publishedAt).not.toBeNull();
    await (await queue.getJob(accepted.id))!.remove();
    expect(await queue.getJob(accepted.id)).toBeUndefined();

    const recovered = await Promise.all([
      service.recover(accepted.id),
      service.recover(authorization.databaseRunId),
    ]);
    expect(recovered.map((run) => run.id)).toEqual([accepted.id, accepted.id]);
    expect((await queue.getJob(accepted.id))?.data).toEqual(outbox.payload);
    expect(
      await prisma.executionAuthorization.findUnique({ where: { runId: accepted.id } }),
    ).toMatchObject({ snapshotFingerprint: authorization.snapshotFingerprint });
    expect(await prisma.executionAuthorization.count({ where: { runId: accepted.id } })).toBe(1);
    expect(await prisma.runOutbox.count({ where: { runId: accepted.id } })).toBe(1);
    await expect(
      execution.beginSend({
        runId: accepted.id,
        nodeId: 'target',
        attempt: 1,
        requestIdentity: 'original-provider-request',
      }),
    ).rejects.toMatchObject({ code: 'send_requires_review' });
    await expect(
      execution.beginSend({
        runId: accepted.id,
        nodeId: 'target',
        attempt: 1,
        requestIdentity: 'original-provider-request',
        resumePlatformJobId: 'original-video-task',
      }),
    ).resolves.toMatchObject({ status: 'sent', platformJobId: 'original-video-task' });
  });

  it.each(['SUCCEEDED', 'CANCELLED'] as const)('%s 的 job 丢失后恢复不再投递', async (status) => {
    const accepted = await service.create(executionSnapshot(), {
      userId,
      idempotencyKey: `terminal-lost-${status}`,
    });
    const authorization = await execution.requireAuthorization(accepted.id);
    await prisma.run.update({ where: { id: authorization.databaseRunId }, data: { status } });
    await (await queue.getJob(accepted.id))!.remove();
    expect((await service.recover(accepted.id)).status).toBe(status.toLowerCase());
    expect(await queue.getJob(accepted.id)).toBeUndefined();
  });

  it('取消后的队列消息丢失仍按原取消意图恢复，拒绝首次发送', async () => {
    const accepted = await service.create(executionSnapshot(), {
      userId,
      idempotencyKey: 'cancelled-lost-job',
    });
    await service.cancel(accepted.id);
    await (await queue.getJob(accepted.id))!.remove();
    await service.recover(accepted.id);
    expect((await queue.getJob(accepted.id))?.data.cancelRequested).toBe(true);
    await expect(
      execution.beginSend({
        runId: accepted.id,
        nodeId: 'target',
        attempt: 1,
        requestIdentity: 'must-not-send',
      }),
    ).rejects.toMatchObject({ code: 'authorization_revoked' });
  });

  it.each(['sending', 'unknown'] as const)(
    '%s 原请求必须核实后才能恢复丢失的 job',
    async (status) => {
      const accepted = await service.create(executionSnapshot(), {
        userId,
        idempotencyKey: `uncertain-lost-${status}`,
      });
      await execution.beginSend({
        runId: accepted.id,
        nodeId: 'target',
        attempt: 1,
        requestIdentity: 'uncertain-request',
      });
      if (status === 'unknown') {
        await execution.finishSend({ runId: accepted.id, nodeId: 'target', attempt: 1, status });
      }
      await (await queue.getJob(accepted.id))!.remove();
      await expect(service.recover(accepted.id)).rejects.toMatchObject({
        code: 'send_requires_review',
      });
      expect(await queue.getJob(accepted.id)).toBeUndefined();
      expect(
        (await prisma.runOutbox.findUniqueOrThrow({ where: { runId: accepted.id } })).publishedAt,
      ).not.toBeNull();
    },
  );

  it.each(['queue', 'snapshot', 'owner', 'revoked'] as const)(
    '%s 不一致的丢失任务在重新投递前拒绝',
    async (change) => {
      const accepted = await service.create(executionSnapshot(), {
        userId,
        idempotencyKey: `invalid-recovery-${change}`,
      });
      const outbox = await prisma.runOutbox.findUniqueOrThrow({ where: { runId: accepted.id } });
      await (await queue.getJob(accepted.id))!.remove();
      if (change === 'revoked') {
        await execution.revokeAuthorization(accepted.id);
      } else if (change === 'queue') {
        await prisma.runOutbox.update({
          where: { id: outbox.id },
          data: { queueName: 'other-queue' },
        });
      } else {
        const payload = runJobDataSchema.parse(outbox.payload);
        if (change === 'owner') payload.userId = randomUUID();
        else payload.snapshot.parameters = { tampered: true };
        await prisma.runOutbox.update({
          where: { id: outbox.id },
          data: { payload: payload as Prisma.InputJsonValue },
        });
      }
      await expect(service.recover(accepted.id)).rejects.toMatchObject({
        code: change === 'revoked' ? 'authorization_revoked' : 'authorization_conflict',
      });
      expect(await queue.getJob(accepted.id)).toBeUndefined();
    },
  );

  function executionSnapshot(account = owner): RunSnapshot {
    const { projectId, credentialId } = account;
    return {
      projectId,
      canvasRevision: 1,
      targetNodeId: 'target',
      modelAlias: 'model-1',
      parameters: {},
      submittedAt: '2026-09-21T00:00:00.000Z',
      nodes: [
        {
          id: 'target',
          type: 'text',
          position: { x: 0, y: 0 },
          data: {
            label: 'Target',
            mediaType: 'text',
            mode: 'generate',
            modelAlias: 'model-1',
          },
        },
      ],
      edges: [],
      inputs: [],
      nodeCredentialReferences: {
        target: {
          credentialId,
          credentialVersion: 1,
          newApi: authority(account.userId),
        },
      },
      executionBindings: {
        target: {
          credentialId,
          credentialVersion: 1,
          modelAlias: 'model-1',
          mediaType: 'text',
          contract: 'newapi-chat-v1',
          authority: authority(account.userId),
        },
      },
    };
  }

  function authority(accountId: string) {
    return {
      issuer: 'https://newapi.example',
      externalUserId: accountId,
      instanceId: 'canvas-instance',
      grantId: `grant-${accountId}`,
      tokenId: `token-${accountId}`,
      credentialRevision: 'credential-1',
      group: 'default',
      permissionRevision: 'revision-1',
      autoGroups: ['default'],
    };
  }
});
