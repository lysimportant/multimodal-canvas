import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { RunSnapshot } from '@multimodal-canvas/domain';
import type { Prisma, PrismaClient } from '@prisma/client';
import { expect, it, vi } from 'vitest';

import { createWorkerProcessResources } from './process-resources';
import { WorkerFileBlobStore } from './result-archiver';

const clients = vi.hoisted(() => ({
  created: [] as PrismaClient[],
  disconnected: [] as PrismaClient[],
}));

vi.mock('@prisma/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@prisma/client')>();
  return {
    ...actual,
    PrismaClient: function (options?: Prisma.PrismaClientOptions) {
      // Return the real proxy and leave its query and transaction methods untouched.
      const client = new actual.PrismaClient(options);
      const disconnect = client.$disconnect.bind(client);
      client.$disconnect = async () => {
        await disconnect();
        clients.disconnected.push(client);
      };
      clients.created.push(client);
      return client;
    },
  };
});

function isolatedDatabaseUrl(): string | undefined {
  const configured = process.env.TEST_DATABASE_URL?.trim();
  if (!configured) return undefined;
  if (process.env.TEST_DATABASE_CONFIRMED_ISOLATED !== 'true') {
    throw new Error('TEST_DATABASE_URL requires TEST_DATABASE_CONFIRMED_ISOLATED=true');
  }
  let url: URL;
  try {
    url = new URL(configured);
  } catch {
    throw new Error('TEST_DATABASE_URL must be a local PostgreSQL URL');
  }
  const localHost = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  const overridesHost = [...url.searchParams.keys()].some((key) =>
    ['host', 'hostaddr'].includes(key.toLowerCase()),
  );
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !localHost || overridesHost) {
    throw new Error('TEST_DATABASE_URL must use a loopback PostgreSQL host');
  }
  url.searchParams.set('connection_limit', '1');
  return url.toString();
}

const databaseUrl = isolatedDatabaseUrl();

async function withDeadline<T>(operation: Promise<T>, message: string): Promise<T> {
  const controller = new AbortController();
  try {
    return await Promise.race([
      operation,
      delay(3_000, undefined, { signal: controller.signal }).then(() => {
        throw new Error(message);
      }),
    ]);
  } finally {
    controller.abort();
  }
}

it.skipIf(!databaseUrl)(
  'writes a separate run while archiving blocks on storage with a one-connection pool',
  { timeout: 20_000 },
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'canvas-worker-process-resources-'));
    try {
      vi.stubEnv('DATABASE_URL', databaseUrl);
      vi.stubEnv('WORKER_PROVIDER', 'newapi');
      vi.stubEnv('NODE_ENV', 'test');
      vi.stubEnv('ASSET_STORAGE_ROOT', root);
      vi.stubEnv('RESULT_ASSET_ARCHIVE_DIR', root);
      for (const name of [
        'AI_CREDENTIAL_ENCRYPTION_KEY',
        'CANVAS_WEB_URL',
        'FFMPEG_ENABLED',
        'FFMPEG_PATH',
        'FFPROBE_ENABLED',
        'FFPROBE_PATH',
        'NEW_API_INTERNAL_BASE_URL',
        'OSS_CN_ENABLED',
        'OSS_VIDEO_ENABLED',
        'PRISMA_ACCELERATE_URL',
        'PRISMA_CLIENT_ENGINE_TYPE',
        'RESULT_ASSET_MAX_BYTES',
        'RESULT_MEDIA_CACHE_ROOT',
        'S3_BUCKET',
        'S3_KEY_PREFIX',
      ]) {
        vi.stubEnv(name, undefined);
      }

      const resources = createWorkerProcessResources();
      const { persistence } = resources;
      const archive = resources.archiver.resultArchiver;
      const resolver = resources.references.assetReferenceResolver;
      const projectId = randomUUID();
      const runId = randomUUID();
      const otherRunId = randomUUID();
      const content = Buffer.from('synthetic local archive');
      const submittedAt = new Date().toISOString();
      const snapshot: RunSnapshot = {
        projectId,
        canvasRevision: 1,
        targetNodeId: 'text',
        modelAlias: 'synthetic-text',
        parameters: {},
        submittedAt,
        nodes: [
          {
            id: 'text',
            type: 'text',
            position: { x: 0, y: 0 },
            data: { label: 'Text', mediaType: 'text', mode: 'generate' },
          },
        ],
        inputs: [],
        edges: [],
      };

      try {
        if (!persistence || !archive || !resolver) throw new Error('worker resources are missing');
        const { prisma } = persistence;
        expect(clients.created).toHaveLength(1);
        expect(clients.created[0]).toBe(prisma);
        await prisma.project.create({ data: { id: projectId, name: 'Worker resource isolation' } });
        await prisma.run.createMany({
          data: [runId, otherRunId].map((id) => ({
            id,
            projectId,
            snapshot: snapshot as Prisma.InputJsonValue,
            status: 'QUEUED',
          })),
        });

        let beginWrite!: () => void;
        let releaseWrite!: () => void;
        const writeStarted = new Promise<void>((resolve) => {
          beginWrite = resolve;
        });
        const writeGate = new Promise<void>((resolve) => {
          releaseWrite = resolve;
        });
        const put = WorkerFileBlobStore.prototype.put;
        const write = vi
          .spyOn(WorkerFileBlobStore.prototype, 'put')
          .mockImplementation(async function (this: WorkerFileBlobStore, key, bytes) {
            beginWrite();
            await writeGate;
            await put.call(this, key, bytes);
          });
        const archiving = archive({
          runId,
          snapshot,
          result: {
            provider: 'newapi',
            summary: 'synthetic result',
            targetNodeId: snapshot.targetNodeId,
            mediaType: 'text',
            inputCount: 0,
          },
          providerJob: {
            id: `provider_job_${runId}`,
            provider: 'newapi',
            status: 'succeeded',
            progress: 100,
            createdAt: submittedAt,
            updatedAt: submittedAt,
          },
          archiveInput: { content, mimeType: 'text/plain', mediaType: 'text' },
        });
        let updating: Promise<unknown> | undefined;
        try {
          await withDeadline(
            Promise.race([
              writeStarted,
              archiving.then(() => {
                throw new Error('archive finished without reaching the blocked file write');
              }),
            ]),
            'archive did not reach the blocked file write',
          );
          updating = persistence.updateRun({ runId: otherRunId, status: 'processing' });
          const updated = await withDeadline(updating, 'archive held the only database connection');
          expect(updated).toMatchObject({ id: otherRunId, status: 'PROCESSING' });
          expect(write).toHaveBeenCalledTimes(1);
        } finally {
          releaseWrite();
          await Promise.allSettled([archiving, updating]);
          write.mockRestore();
        }

        const archived = await archiving;
        expect(archived).toMatchObject({ version: 1, sizeBytes: content.length });
        if (!archived) throw new Error('archive did not return an asset');
        const asset = await prisma.asset.findUniqueOrThrow({
          where: { id: archived.assetId },
          include: { versions: { where: { version: archived.version } } },
        });
        expect(asset).toMatchObject({
          projectId,
          mimeType: 'text/plain',
          sizeBytes: BigInt(content.length),
          versions: [
            { version: 1, sizeBytes: BigInt(content.length), contentKey: asset.contentKey },
          ],
        });
        const source = {
          id: 'source',
          type: 'text' as const,
          position: { x: 0, y: 0 },
          data: {
            label: 'Archived text',
            mediaType: 'text' as const,
            mode: 'source' as const,
            assetId: archived.assetId,
            contentUrl: archived.contentUrl,
          },
        };
        const hydrated = await resolver.resolve({
          ...snapshot,
          nodes: [...snapshot.nodes, source],
          inputs: [
            {
              nodeId: source.id,
              role: 'prompt',
              sortOrder: 0,
              sourceAssetId: archived.assetId,
              sourceAssetVersion: archived.version,
              snapshot: source,
            },
          ],
        });
        expect(hydrated.inputs[0]?.snapshot.data.contentUrl).toBe(
          `data:text/plain;base64,${content.toString('base64')}`,
        );
        expect(clients.disconnected).toHaveLength(0);
      } finally {
        try {
          await persistence?.prisma.asset.deleteMany({ where: { projectId } });
          await persistence?.prisma.project.deleteMany({ where: { id: projectId } });
        } finally {
          await resources.close();
        }
      }
      expect(clients.disconnected).toHaveLength(1);
      expect(clients.disconnected[0]).toBe(persistence?.prisma);
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  },
);
