import { afterEach, describe, expect, it } from 'vitest';

import {
  createIdempotentRunId,
  createRunSnapshot,
  DEFAULT_RUN_QUEUE_ATTEMPTS,
  DEFAULT_RUN_QUEUE_BACKOFF_MS,
  MemoryRunService,
  resolveRunQueueRetryPolicy,
  snapshotFingerprint,
  submissionContentFingerprint,
  type RunExecutorRequest,
} from './runs';
import { runSnapshotFingerprintMaterial, type CanvasDocument } from '@multimodal-canvas/domain';
import { createHash } from 'node:crypto';

function snapshot() {
  return createRunSnapshot(
    'project_1',
    {
      revision: 2,
      nodes: [
        {
          id: 'node_text',
          type: 'text',
          position: { x: 0, y: 0 },
          data: { label: 'Generate text', mediaType: 'text', mode: 'generate' },
        },
      ],
      edges: [],
    },
    'node_text',
  );
}

describe('run idempotency', () => {
  const services: MemoryRunService[] = [];

  afterEach(async () => {
    await Promise.all(services.splice(0).map((service) => service.close()));
  });

  it('returns the original memory run for a repeated project-scoped key', async () => {
    const service = new MemoryRunService({ stepDelayMs: 100 });
    services.push(service);
    const [first, repeated] = await Promise.all([
      service.create(snapshot(), { idempotencyKey: ' submit-1 ' }),
      service.create(snapshot(), { idempotencyKey: 'submit-1' }),
    ]);

    expect(repeated.id).toBe(first.id);
    expect(repeated.idempotencyKey).toBe('submit-1');
    expect(await service.listByProject('project_1')).toHaveLength(1);
  });

  it('coalesces semantically identical snapshots despite timestamp and key-order changes', async () => {
    const service = new MemoryRunService({ stepDelayMs: 100 });
    services.push(service);
    const firstSnapshot = {
      ...snapshot(),
      parameters: {
        nested: { first: 'one', second: 'two' },
        list: ['first', 'second'],
      },
    };
    const equivalentSnapshot = {
      ...firstSnapshot,
      submittedAt: '2026-08-24T00:01:00.000Z',
      parameters: {
        list: ['first', 'second'],
        nested: { second: 'two', first: 'one' },
      },
    };

    const first = await service.create(firstSnapshot, { idempotencyKey: 'semantic-1' });
    const repeated = await service.create(equivalentSnapshot, {
      idempotencyKey: 'semantic-1',
    });

    expect(repeated.id).toBe(first.id);
    expect(await service.listByProject('project_1')).toHaveLength(1);
  });

  it('hashes the shared v2 fingerprint material used by the Worker', () => {
    const value = snapshot();
    const expected = createHash('sha256')
      .update(runSnapshotFingerprintMaterial(value))
      .digest('hex');

    expect(snapshotFingerprint(value)).toBe(expected);
  });

  it('creates a stable BullMQ-compatible id from project and key', () => {
    expect(createIdempotentRunId('project_1', 'submit-1')).toBe(
      createIdempotentRunId('project_1', 'submit-1'),
    );
    expect(createIdempotentRunId('project_1', 'submit-1')).not.toBe(
      createIdempotentRunId('project_2', 'submit-1'),
    );
  });

  it('rejects reuse of a key for a different request', async () => {
    const service = new MemoryRunService({ stepDelayMs: 100 });
    services.push(service);
    await service.create(snapshot(), { idempotencyKey: 'submit-2' });
    const changed = { ...snapshot(), canvasRevision: 3 };

    await expect(service.create(changed, { idempotencyKey: 'submit-2' })).rejects.toMatchObject({
      code: 'idempotency_conflict',
    });
  });

  it('coalesces concurrent retries of the same failed run', async () => {
    let executions = 0;
    const service = new MemoryRunService({
      stepDelayMs: 0,
      executor: async () => {
        executions += 1;
        throw new Error('retryable failure');
      },
    });
    services.push(service);
    const first = await service.create(snapshot());
    const failed = await waitForTerminalRun(service, first.id);
    expect(failed.status).toBe('failed');

    const [left, right] = await Promise.all([service.retry(first.id), service.retry(first.id)]);

    expect(right.id).toBe(left.id);
    expect(left).toMatchObject({ attempt: 2, retryOf: first.id });
    await waitForTerminalRun(service, left.id);
    expect(await service.listByProject(first.projectId)).toHaveLength(2);
    expect(executions).toBe(2);
  });

  it('redacts complete authorization bearer values before storing run errors', async () => {
    const service = new MemoryRunService({
      stepDelayMs: 0,
      executor: async () => {
        throw new Error(
          'provider authorization: Bearer synthetic-bearer-secret; Authorization=Bearer synthetic-header-secret',
        );
      },
    });
    services.push(service);

    const created = await service.create(snapshot());
    const failed = await waitForTerminalRun(service, created.id);

    expect(failed.status).toBe('failed');
    expect(failed.error).toContain('authorization: Bearer [redacted]');
    expect(failed.error).toContain('Authorization=Bearer [redacted]');
    expect(failed.error).not.toContain('synthetic-bearer-secret');
    expect(failed.error).not.toContain('synthetic-header-secret');
  });
});

describe('memory request prompt capture', () => {
  it.each([
    { name: '400 rejection', fields: { status: 400 }, expected: 'failed' },
    { name: '403 rejection', fields: { status: 403 }, expected: 'failed' },
    { name: '408 timeout', fields: { status: 408 }, expected: 'unknown' },
    { name: '425 retryable rejection', fields: { status: 425 }, expected: 'unknown' },
    { name: '429 rate limit', fields: { status: 429 }, expected: 'unknown' },
    { name: '502 upstream failure', fields: { status: 502 }, expected: 'unknown' },
    { name: 'network interruption', fields: {}, expected: 'unknown' },
    { name: 'invalid HTTP status', fields: { status: '400' }, expected: 'unknown' },
    {
      name: 'confirmed platform task',
      fields: { status: 400, platformJobId: 'task_accepted' },
      expected: 'sent',
    },
  ])(
    'records $expected for $name without binding a failed result',
    async ({ fields, expected }) => {
      const service = new MemoryRunService({
        stepDelayMs: 0,
        executor: async (request) => {
          await request.onRequestPrompt?.({
            schemaVersion: 1,
            runId: request.runId!,
            nodeId: request.snapshot.targetNodeId,
            attempt: request.attempt!,
            requestIdentity: 'POST /chat/completions#1',
            provider: 'newapi',
            modelAlias: request.snapshot.modelAlias,
            mediaType: 'text',
            format: 'plain',
            parts: [{ order: 0, text: 'Submitted text' }],
            resources: [],
            sendStatus: 'pending',
            createdAt: new Date().toISOString(),
          });
          throw Object.assign(new Error('synthetic provider failure'), fields);
        },
      });
      try {
        const run = await service.create(snapshot());
        expect((await waitForTerminalRun(service, run.id)).status).toBe('failed');
        const records = await service.listRequestPromptRecords(run.id);
        expect(records).toMatchObject([{ sendStatus: expected }]);
        expect(records[0]?.assetId).toBeUndefined();
      } finally {
        await service.close();
      }
    },
  );

  it('captures final provider fields before execution and binds only the archived result', async () => {
    let requests = 0;
    const service = new MemoryRunService({
      stepDelayMs: 0,
      executor: async (request) => {
        await request.onRequestPrompt?.({
          schemaVersion: 1,
          runId: request.runId!,
          nodeId: request.snapshot.targetNodeId,
          attempt: request.attempt!,
          requestIdentity: 'POST /chat/completions#1',
          provider: 'newapi',
          modelAlias: request.snapshot.modelAlias,
          mediaType: 'text',
          format: 'messages',
          parts: [{ order: 0, role: 'user', text: 'Final provider-composed text' }],
          resources: [],
          sendStatus: 'pending',
          createdAt: new Date().toISOString(),
        });
        requests += 1;
        expect(await service.listRequestPromptRecords(request.runId!)).toMatchObject([
          { sendStatus: 'pending' },
        ]);
        return {
          result: {
            provider: 'newapi',
            summary: 'done',
            targetNodeId: request.snapshot.targetNodeId,
            mediaType: 'text',
            inputCount: 0,
          },
          output: { text: 'result', mimeType: 'text/plain' },
        };
      },
      resultArchiver: async () => ({ assetId: 'captured_asset', version: 4 }),
    });
    try {
      const submitted = await service.create(snapshot());
      expect((await waitForTerminalRun(service, submitted.id)).status).toBe('succeeded');
      const records = await service.listAssetRequestPromptRecords('captured_asset', 4);
      expect(records).toMatchObject([
        { sendStatus: 'sent', parts: [{ text: 'Final provider-composed text' }] },
      ]);
      expect(requests).toBe(1);
      records[0]!.parts[0]!.text = 'mutated caller copy';
      expect(
        (await service.getRequestPromptRecord(submitted.id, records[0]!.id))?.parts[0]?.text,
      ).toBe('Final provider-composed text');
    } finally {
      await service.close();
    }
  });

  it('rejects mismatched identities before the provider request can run', async () => {
    let requests = 0;
    const service = new MemoryRunService({
      stepDelayMs: 0,
      executor: async (request) => {
        await request.onRequestPrompt?.({
          schemaVersion: 1,
          runId: 'other-run',
          nodeId: request.snapshot.targetNodeId,
          attempt: request.attempt!,
          requestIdentity: 'POST /chat/completions#1',
          provider: 'newapi',
          modelAlias: request.snapshot.modelAlias,
          mediaType: 'text',
          format: 'plain',
          parts: [{ order: 0, text: 'not sent' }],
          resources: [],
          sendStatus: 'pending',
          createdAt: new Date().toISOString(),
        });
        requests += 1;
        throw new Error('unreachable');
      },
    });
    try {
      const run = await service.create(snapshot());
      expect((await waitForTerminalRun(service, run.id)).status).toBe('failed');
      expect(requests).toBe(0);
      expect(await service.listRequestPromptRecords(run.id)).toEqual([]);
    } finally {
      await service.close();
    }
  });
});

describe('run credential snapshots', () => {
  it('stores only the credential reference and version', () => {
    const result = createRunSnapshot(
      'project_1',
      {
        revision: 1,
        nodes: [
          {
            id: 'node_text',
            type: 'text',
            position: { x: 0, y: 0 },
            data: { label: 'Generate', mediaType: 'text', mode: 'generate' },
          },
        ],
        edges: [],
      },
      'node_text',
      { credentialId: 'credential_1', credentialVersion: 3 },
    );

    expect(result).toMatchObject({ credentialId: 'credential_1', credentialVersion: 3 });
    expect(JSON.stringify(result)).not.toContain('apiKey');
  });

  it('copies the selected video version duration into the connected input identity', () => {
    const result = createRunSnapshot(
      'project_video_duration',
      {
        revision: 1,
        nodes: [
          {
            id: 'source_video',
            type: 'video',
            position: { x: 0, y: 0 },
            data: {
              label: 'Source video',
              mediaType: 'video',
              mode: 'source',
              assetId: 'asset_video',
              contentUrl: '/v1/assets/asset_video/content',
              mimeType: 'video/mp4',
            },
          },
          {
            id: 'target_text',
            type: 'text',
            position: { x: 200, y: 0 },
            data: { label: 'Describe', mediaType: 'text', mode: 'generate' },
          },
        ],
        edges: [
          {
            id: 'source_to_target',
            sourceNodeId: 'source_video',
            sourceHandle: 'output:video',
            targetNodeId: 'target_text',
            targetHandle: 'input:content',
            order: 0,
          },
        ],
      },
      'target_text',
      {
        frozenAssetRefs: {
          source_video: {
            assetId: 'asset_video',
            version: 3,
            contentUrl: '/v1/assets/asset_video/versions/3/content',
            durationSeconds: 6.25,
          },
        },
      },
    );

    expect(result.inputs[0]).toMatchObject({
      sourceAssetId: 'asset_video',
      sourceAssetVersion: 3,
      sourceDurationSeconds: 6.25,
    });
    expect(result.inputs[0]?.snapshot.data).not.toHaveProperty('durationSeconds');
  });
});

describe('独立节点资料的执行快照投影', () => {
  it('只在快照中追加内联资料，跳过来源节点并保持原画布不变', () => {
    const canvas: CanvasDocument = {
      revision: 7,
      nodes: [
        {
          id: 'source',
          type: 'text',
          position: { x: 0, y: 0 },
          data: {
            label: '来源说明',
            mediaType: 'text',
            mode: 'source',
            prompt: '来源正文',
            resourceRefs: [
              {
                id: 'source-reference',
                assetId: 'asset-source-only',
                mediaType: 'image',
                name: '来源资料',
                attached: true,
              },
            ],
          },
        },
        {
          id: 'target',
          type: 'text',
          position: { x: 240, y: 0 },
          data: {
            label: '目标',
            mediaType: 'text',
            mode: 'generate',
            prompt: '目标正文',
            resourceRefs: [
              {
                id: 'target-first',
                assetId: 'asset-first',
                assetVersion: 2,
                mediaType: 'image',
                name: '第一份',
                attached: true,
              },
              {
                id: 'target-duplicate',
                assetId: 'asset-first',
                assetVersion: 2,
                mediaType: 'image',
                name: '第一份重复',
                attached: true,
              },
              {
                id: 'target-second',
                assetId: 'asset-second',
                mediaType: 'text',
                name: '第二份',
                attached: true,
              },
            ],
          },
        },
      ],
      edges: [
        {
          id: 'source-target',
          sourceNodeId: 'source',
          sourceHandle: 'output:text',
          targetNodeId: 'target',
          targetHandle: 'input:content',
          order: 0,
        },
      ],
    };
    const before = structuredClone(canvas);

    const snapshot = createRunSnapshot('project_1', canvas, 'target');
    const target = snapshot.nodes.find((node) => node.id === 'target')!;
    const source = snapshot.nodes.find((node) => node.id === 'source')!;

    expect(target.data.promptDocument).toEqual({
      version: 1,
      blocks: [
        { type: 'text', text: '目标正文' },
        expect.objectContaining({
          type: 'mention',
          mentionId: 'attached_0',
          assetId: 'asset-first',
          assetVersion: 2,
          inline: true,
          entityName: '第一份',
        }),
        expect.objectContaining({
          type: 'mention',
          mentionId: 'attached_2',
          assetId: 'asset-second',
          inline: true,
        }),
      ],
    });
    expect(source.data.promptDocument).toBeUndefined();
    expect(source.data.prompt).toBe('来源正文');
    expect(canvas).toEqual(before);
  });

  it('保留已有正文文档和提及顺序，只把没有正文标记的独立资料追加到末尾', () => {
    const canvas: CanvasDocument = {
      revision: 1,
      nodes: [
        {
          id: 'target',
          type: 'text',
          position: { x: 0, y: 0 },
          data: {
            label: '目标',
            mediaType: 'text',
            mode: 'generate',
            prompt: 'legacy prompt',
            promptDocument: {
              version: 1,
              blocks: [
                { type: 'text', text: '前文' },
                {
                  type: 'mention',
                  mentionId: 'existing',
                  assetId: 'asset-existing',
                  assetVersion: 1,
                  mediaType: 'image',
                  label: '正文资料',
                },
                { type: 'text', text: '后文' },
              ],
            },
            resourceRefs: [
              {
                id: 'existing-ref',
                assetId: 'asset-existing',
                assetVersion: 1,
                mediaType: 'image',
                name: '资料别名',
                attached: true,
              },
              {
                id: 'new-ref',
                assetId: 'asset-new',
                assetVersion: 3,
                mediaType: 'image',
                name: '新增资料',
                attached: true,
              },
            ],
          },
        },
      ],
      edges: [],
    };
    const originalDocument = structuredClone(canvas.nodes[0]!.data.promptDocument);

    const snapshot = createRunSnapshot('project_1', canvas, 'target');
    const blocks = snapshot.nodes[0]!.data.promptDocument!.blocks;
    expect(blocks.map((block) => (block.type === 'text' ? block.text : block.mentionId))).toEqual([
      '前文',
      'existing',
      '后文',
      'attached_1',
    ]);
    expect(snapshot.nodes[0]!.data.prompt).toBe('legacy prompt');
    expect(canvas.nodes[0]!.data.promptDocument).toEqual(originalDocument);
  });
});

describe('disabled canvas nodes', () => {
  it('keeps a shared ancestor needed by the target but removes its edge into a manual source', () => {
    const canvas: CanvasDocument = {
      revision: 1,
      nodes: ['ancestor', 'manual', 'target'].map((id) => ({
        id,
        type: 'text',
        position: { x: 0, y: 0 },
        data: {
          label: id,
          mediaType: 'text',
          mode: 'generate',
          ...(id === 'manual' ? { manualOutput: true, assetId: 'asset_manual' } : {}),
        },
      })),
      edges: [
        {
          id: 'to_manual',
          sourceNodeId: 'ancestor',
          sourceHandle: 'output:text',
          targetNodeId: 'manual',
          targetHandle: 'input:prompt',
          order: 0,
        },
        {
          id: 'to_target',
          sourceNodeId: 'ancestor',
          sourceHandle: 'output:text',
          targetNodeId: 'target',
          targetHandle: 'input:prompt',
          order: 0,
        },
        {
          id: 'manual_to_target',
          sourceNodeId: 'manual',
          sourceHandle: 'output:text',
          targetNodeId: 'target',
          targetHandle: 'input:content',
          order: 1,
        },
      ],
    };
    const result = createRunSnapshot('project_1', canvas, 'target');
    expect(result.nodes.map((node) => node.id)).toEqual(['ancestor', 'manual', 'target']);
    expect(result.edges.map((edge) => edge.id)).toEqual(['to_target', 'manual_to_target']);
    expect(result.nodes[1].data.mode).toBe('source');
    expect(canvas.nodes[1].data.mode).toBe('generate');
    const rerun = createRunSnapshot('project_1', canvas, 'manual');
    expect(rerun.nodes.map((node) => node.id)).toEqual(['ancestor', 'manual']);
    expect(rerun.nodes[1].data.mode).toBe('generate');
    expect(rerun.inputs[0].nodeId).toBe('ancestor');
  });

  it('omits editor-only videoPromptPrefix and videoPromptSuffix from run snapshots and fingerprints', () => {
    const baseSource = {
      id: 'upstream_video',
      type: 'video' as const,
      position: { x: 0, y: 0 },
      data: {
        label: 'Upstream Video',
        mediaType: 'video' as const,
        mode: 'source' as const,
        assetId: 'asset_video_1',
        contentUrl: '/v1/assets/asset_video_1/versions/1/content',
        mimeType: 'video/mp4',
        promptDocument: {
          version: 1 as const,
          blocks: [{ type: 'text' as const, text: '上游前置\n上游正文\n上游后置' }],
        },
      },
    };
    const baseTarget = {
      id: 'target_video',
      type: 'video' as const,
      position: { x: 320, y: 0 },
      data: {
        label: 'Target Video',
        mediaType: 'video' as const,
        mode: 'generate' as const,
        modelAlias: 'test-video',
        promptDocument: {
          version: 1 as const,
          blocks: [{ type: 'text' as const, text: '目标前置\n目标正文\n目标后置' }],
        },
      },
    };
    const edges = [
      {
        id: 'edge_video',
        sourceNodeId: 'upstream_video',
        sourceHandle: 'output:video',
        targetNodeId: 'target_video',
        targetHandle: 'input:content',
        order: 0,
      },
    ];
    const withoutAffixes: CanvasDocument = {
      revision: 1,
      nodes: [baseSource, baseTarget],
      edges,
    };
    const withAffixes: CanvasDocument = {
      revision: 1,
      nodes: [
        {
          ...baseSource,
          data: {
            ...baseSource.data,
            videoPromptPrefix: '上游前置',
            videoPromptSuffix: '上游后置',
          },
        },
        {
          ...baseTarget,
          data: {
            ...baseTarget.data,
            videoPromptPrefix: '目标前置',
            videoPromptSuffix: '目标后置',
          },
        },
      ],
      edges,
    };

    const stripped = createRunSnapshot('project_1', withAffixes, 'target_video');
    const baseline = createRunSnapshot('project_1', withoutAffixes, 'target_video');

    for (const node of stripped.nodes) {
      expect('videoPromptPrefix' in node.data).toBe(false);
      expect('videoPromptSuffix' in node.data).toBe(false);
    }
    expect(stripped.inputs).toHaveLength(1);
    expect('videoPromptPrefix' in stripped.inputs[0].snapshot.data).toBe(false);
    expect('videoPromptSuffix' in stripped.inputs[0].snapshot.data).toBe(false);
    expect(withAffixes.nodes[0].data.videoPromptPrefix).toBe('上游前置');
    expect(withAffixes.nodes[0].data.videoPromptSuffix).toBe('上游后置');
    expect(withAffixes.nodes[1].data.videoPromptPrefix).toBe('目标前置');
    expect(withAffixes.nodes[1].data.videoPromptSuffix).toBe('目标后置');
    expect(snapshotFingerprint(stripped)).toBe(snapshotFingerprint(baseline));
  });

  it('excludes disabled references and rejects a disabled target', () => {
    const canvas = {
      revision: 1,
      nodes: [
        {
          id: 'source_enabled',
          type: 'text' as const,
          position: { x: 0, y: 0 },
          data: { label: 'Enabled', mediaType: 'text' as const, mode: 'source' as const },
        },
        {
          id: 'source_disabled',
          type: 'text' as const,
          position: { x: 0, y: 80 },
          data: {
            label: 'Disabled',
            mediaType: 'text' as const,
            mode: 'source' as const,
            enabled: false,
          },
        },
        {
          id: 'target',
          type: 'text' as const,
          position: { x: 240, y: 40 },
          data: { label: 'Target', mediaType: 'text' as const, mode: 'generate' as const },
        },
        {
          id: 'disabled_target',
          type: 'text' as const,
          position: { x: 240, y: 140 },
          data: {
            label: 'Disabled target',
            mediaType: 'text' as const,
            mode: 'generate' as const,
            enabled: false,
          },
        },
      ],
      edges: [
        {
          id: 'edge_enabled',
          sourceNodeId: 'source_enabled',
          sourceHandle: 'output:text',
          targetNodeId: 'target',
          targetHandle: 'input:content',
          order: 0,
        },
        {
          id: 'edge_disabled',
          sourceNodeId: 'source_disabled',
          sourceHandle: 'output:text',
          targetNodeId: 'target',
          targetHandle: 'input:content',
          order: 1,
        },
      ],
    };

    const result = createRunSnapshot('project_1', canvas, 'target');
    expect(result.inputs.map((input) => input.nodeId)).toEqual(['source_enabled']);
    expect(result.nodes.map((node) => node.id)).not.toContain('source_disabled');

    expect(() => createRunSnapshot('project_1', canvas, 'disabled_target')).toThrow(
      'disabled nodes cannot be run',
    );
  });
});

describe('manual video recreation submission identity', () => {
  function videoSubmissionSnapshot() {
    return createRunSnapshot(
      'project_video_submission',
      {
        revision: 7,
        nodes: [
          {
            id: 'reference_image',
            type: 'image',
            position: { x: 10, y: 20 },
            width: 320,
            height: 180,
            data: {
              label: 'Reference image',
              mediaType: 'image',
              mode: 'source',
              assetId: 'asset_reference',
              contentUrl: '/v1/assets/asset_reference/versions/3/content?signature=old',
              mimeType: 'image/png',
            },
          },
          {
            id: 'video_target',
            type: 'video',
            position: { x: 500, y: 20 },
            width: 480,
            height: 270,
            data: {
              label: 'Video target',
              mediaType: 'video',
              mode: 'generate',
              prompt: '人物转身看向镜头',
              parameters: { duration: 30, resolution: '1080p' },
              modelAlias: 'video-model',
            },
          },
          {
            id: 'style_image',
            type: 'image',
            position: { x: 10, y: 400 },
            data: {
              label: 'Style image',
              mediaType: 'image',
              mode: 'source',
              assetId: 'asset_style',
              contentUrl: '/v1/assets/asset_style/versions/2/content?signature=old',
              mimeType: 'image/png',
            },
          },
        ],
        edges: [
          {
            id: 'edge_reference',
            sourceNodeId: 'reference_image',
            sourceHandle: 'output:image',
            targetNodeId: 'video_target',
            targetHandle: 'input:content',
            order: 0,
          },
          {
            id: 'edge_style',
            sourceNodeId: 'style_image',
            sourceHandle: 'output:image',
            targetNodeId: 'video_target',
            targetHandle: 'input:style',
            order: 1,
          },
        ],
      },
      'video_target',
      {
        modelAlias: 'video-model',
        frozenAssetRefs: {
          reference_image: {
            assetId: 'asset_reference',
            version: 3,
            contentUrl: '/v1/assets/asset_reference/versions/3/content?signature=old',
          },
          style_image: {
            assetId: 'asset_style',
            version: 2,
            contentUrl: '/v1/assets/asset_style/versions/2/content?signature=old',
          },
        },
      },
    );
  }

  it('ignores canvas and result-display metadata, including temporary content URLs', () => {
    const first = videoSubmissionSnapshot();
    const equivalent = structuredClone(first);
    equivalent.canvasRevision += 1;
    equivalent.submittedAt = '2026-11-09T12:00:00.000Z';
    equivalent.nodes[0]!.position = { x: 999, y: 888 };
    equivalent.nodes[0]!.width = 640;
    equivalent.nodes[0]!.height = 360;
    equivalent.nodes[0]!.data.label = 'Renamed reference';
    equivalent.nodes[0]!.data.contentUrl =
      'https://temporary.example.test/reference.png?signature=new';
    equivalent.inputs[0]!.snapshot.position = { x: -1, y: -2 };
    equivalent.inputs[0]!.snapshot.data.label = 'Renamed input';
    equivalent.inputs[0]!.snapshot.data.contentUrl =
      'https://temporary.example.test/input.png?signature=new';
    equivalent.edges[0]!.id = 'edge_ui_recreated';
    equivalent.credentialId = 'credential-refreshed';
    equivalent.credentialVersion = 9;
    equivalent.nodeCredentialReferences = {
      video_target: { credentialId: 'credential-refreshed', credentialVersion: 9 },
    };
    const target = equivalent.nodes.find((node) => node.id === 'video_target')!;
    target.data.credentialId = 'credential-refreshed';
    target.data.generationCount = 4;
    target.data.promptSkillId = 'director-skill';
    target.data.completionAction = 'create_asset';
    equivalent.nodes.reverse();
    equivalent.edges.reverse();

    expect(submissionContentFingerprint(equivalent)).toBe(submissionContentFingerprint(first));
  });

  it.each([
    [
      'prompt',
      (value: ReturnType<typeof videoSubmissionSnapshot>) => {
        value.nodes.find((node) => node.id === 'video_target')!.data.promptDocument = {
          version: 1,
          blocks: [{ type: 'text', text: '人物向前奔跑' }],
        };
      },
    ],
    [
      'model',
      (value: ReturnType<typeof videoSubmissionSnapshot>) => {
        value.modelAlias = 'different-video-model';
      },
    ],
    [
      'parameter',
      (value: ReturnType<typeof videoSubmissionSnapshot>) => {
        value.parameters.duration = 15;
      },
    ],
    [
      'asset version',
      (value: ReturnType<typeof videoSubmissionSnapshot>) => {
        value.inputs[0]!.sourceAssetVersion = 4;
      },
    ],
    [
      'asset use',
      (value: ReturnType<typeof videoSubmissionSnapshot>) => {
        value.inputs[0]!.role = 'firstFrame';
      },
    ],
    [
      'asset order',
      (value: ReturnType<typeof videoSubmissionSnapshot>) => {
        value.inputs[0]!.sortOrder = 1;
      },
    ],
  ] as const)('changes the fingerprint when %s changes', (_name, mutate) => {
    const first = videoSubmissionSnapshot();
    const changed = structuredClone(first);
    mutate(changed);

    expect(submissionContentFingerprint(changed)).not.toBe(submissionContentFingerprint(first));
  });
});

describe('asynchronous provider recovery', () => {
  const services: MemoryRunService[] = [];

  afterEach(async () => {
    await Promise.all(services.splice(0).map((service) => service.close()));
  });

  it('persists a platform task callback and reuses it on retry', async () => {
    const videoSnapshot = createRunSnapshot(
      'project_video',
      {
        revision: 1,
        nodes: [
          {
            id: 'node_video',
            type: 'video',
            position: { x: 0, y: 0 },
            data: { label: 'Video', mediaType: 'video', mode: 'generate' },
          },
        ],
        edges: [],
      },
      'node_video',
      { modelAlias: 'video-model' },
    );
    const requests: RunExecutorRequest[] = [];
    let attempt = 0;
    const service = new MemoryRunService({
      stepDelayMs: 0,
      providerName: 'newapi',
      executor: async (request) => {
        requests.push(request);
        attempt += 1;
        if (attempt === 1) {
          await request.onProviderJob?.({
            provider: 'newapi',
            platformJobId: 'platform-video-1',
            status: 'submitted',
            progress: 5,
          });
          throw Object.assign(new Error('poll timeout'), {
            platformJobId: 'platform-video-1',
            providerPayload: { phase: 'polling' },
          });
        }
        expect(request.providerJob).toMatchObject({ platformJobId: 'platform-video-1' });
        return {
          result: {
            provider: 'newapi',
            summary: 'resumed video',
            targetNodeId: 'node_video',
            mediaType: 'video',
            inputCount: 0,
          },
        };
      },
    });
    services.push(service);

    const first = await service.create(videoSnapshot);
    const failed = await waitForTerminalRun(service, first.id);
    expect(failed.status).toBe('failed');
    expect(failed.providerJob).toMatchObject({ platformJobId: 'platform-video-1' });

    const retry = await service.retry(first.id);
    expect(retry.providerJob).toMatchObject({
      platformJobId: 'platform-video-1',
      status: 'submitted',
    });
    const succeeded = await waitForTerminalRun(service, retry.id);
    expect(succeeded.status).toBe('succeeded');
    expect(requests).toHaveLength(2);
    expect(requests[1]?.providerJob).toMatchObject({ platformJobId: 'platform-video-1' });
  });

  it('starts a fresh platform task after a confirmed terminal provider failure', async () => {
    const videoSnapshot = createRunSnapshot(
      'project_video_terminal',
      {
        revision: 1,
        nodes: [
          {
            id: 'node_video_terminal',
            type: 'video',
            position: { x: 0, y: 0 },
            data: { label: 'Video', mediaType: 'video', mode: 'generate' },
          },
        ],
        edges: [],
      },
      'node_video_terminal',
      { modelAlias: 'video-model' },
    );
    let attempt = 0;
    const requests: RunExecutorRequest[] = [];
    const service = new MemoryRunService({
      stepDelayMs: 0,
      providerName: 'newapi',
      executor: async (request) => {
        requests.push(request);
        attempt += 1;
        if (attempt === 1) {
          await request.onProviderJob?.({
            provider: 'newapi',
            platformJobId: 'terminal-video',
            status: 'failed',
            progress: 100,
            payload: { phase: 'failed', providerStatus: 'failed' },
          });
          throw Object.assign(new Error('provider rejected content'), {
            platformJobId: 'terminal-video',
            providerPayload: { phase: 'failed', providerStatus: 'failed' },
          });
        }
        expect(request.providerJob?.platformJobId).toBeUndefined();
        return {
          result: {
            provider: 'newapi',
            summary: 'fresh video task',
            targetNodeId: 'node_video_terminal',
            mediaType: 'video',
            inputCount: 0,
          },
        };
      },
    });
    services.push(service);

    const first = await service.create(videoSnapshot);
    const failed = await waitForTerminalRun(service, first.id);
    expect(failed.status).toBe('failed');
    const retry = await service.retry(first.id);
    expect(retry.providerJob?.platformJobId).toBeUndefined();
    const succeeded = await waitForTerminalRun(service, retry.id);
    expect(succeeded.status).toBe('succeeded');
    expect(requests).toHaveLength(2);
  });
});

describe('provider webhook lifecycle updates', () => {
  it('updates the matching platform job without regressing or leaking payload fields', async () => {
    let releaseExecutor!: () => void;
    let signalProviderReady!: () => void;
    const executorReleased = new Promise<void>((resolve) => {
      releaseExecutor = resolve;
    });
    const providerReady = new Promise<void>((resolve) => {
      signalProviderReady = resolve;
    });
    const service = new MemoryRunService({
      stepDelayMs: 0,
      providerName: 'newapi',
      executor: async (request) => {
        await request.onProviderJob?.({
          provider: 'newapi',
          platformJobId: 'platform-webhook-1',
          status: 'submitted',
          progress: 5,
        });
        signalProviderReady();
        await executorReleased;
        return {
          result: {
            provider: 'newapi',
            summary: 'webhook result',
            targetNodeId: 'node_video_webhook',
            mediaType: 'video',
            inputCount: 0,
          },
        };
      },
    });

    const videoSnapshot = createRunSnapshot(
      'project_webhook',
      {
        revision: 1,
        nodes: [
          {
            id: 'node_video_webhook',
            type: 'video',
            position: { x: 0, y: 0 },
            data: { label: 'Video', mediaType: 'video', mode: 'generate' },
          },
        ],
        edges: [],
      },
      'node_video_webhook',
    );

    try {
      const run = await service.create(videoSnapshot);
      await providerReady;

      const running = await service.applyProviderWebhook({
        provider: 'newapi',
        platformJobId: 'platform-webhook-1',
        status: 'running',
        progress: 95,
        payload: {
          providerStatus: 'processing',
          contentUrl: 'https://provider.example/video.mp4',
          authorization: 'must-not-persist',
        },
      });
      expect(running).toMatchObject({
        id: run.id,
        status: 'processing',
        progress: 95,
        providerJob: {
          platformJobId: 'platform-webhook-1',
          status: 'running',
          progress: 95,
          payload: { providerStatus: 'processing' },
        },
      });

      const succeeded = await service.applyProviderWebhook({
        provider: 'newapi',
        platformJobId: 'platform-webhook-1',
        status: 'succeeded',
      });
      expect(succeeded).toMatchObject({
        id: run.id,
        status: 'succeeded',
        progress: 100,
        providerJob: { status: 'succeeded', progress: 100 },
      });
      releaseExecutor();
    } finally {
      releaseExecutor();
      await service.close();
    }
  });
});

describe('run queue retry policy', () => {
  it('defaults to three attempts with exponential 2s backoff', () => {
    expect(resolveRunQueueRetryPolicy({})).toEqual({
      attempts: DEFAULT_RUN_QUEUE_ATTEMPTS,
      backoffMs: DEFAULT_RUN_QUEUE_BACKOFF_MS,
    });
    expect(DEFAULT_RUN_QUEUE_ATTEMPTS).toBe(3);
    expect(DEFAULT_RUN_QUEUE_BACKOFF_MS).toBe(2_000);
  });

  it('reads attempts and backoff from the deployment environment', () => {
    expect(
      resolveRunQueueRetryPolicy({
        RUN_QUEUE_ATTEMPTS: '5',
        RUN_QUEUE_BACKOFF_MS: '1500',
      }),
    ).toEqual({ attempts: 5, backoffMs: 1_500 });
  });

  it('treats blank environment values as unset', () => {
    expect(
      resolveRunQueueRetryPolicy({ RUN_QUEUE_ATTEMPTS: ' ', RUN_QUEUE_BACKOFF_MS: '' }),
    ).toEqual({
      attempts: DEFAULT_RUN_QUEUE_ATTEMPTS,
      backoffMs: DEFAULT_RUN_QUEUE_BACKOFF_MS,
    });
  });

  it('rejects out-of-range or non-integer values instead of silently clamping', () => {
    for (const invalid of ['0', '11', '2.5', 'many']) {
      expect(() => resolveRunQueueRetryPolicy({ RUN_QUEUE_ATTEMPTS: invalid })).toThrow(
        'RUN_QUEUE_ATTEMPTS 必须是 1~10 之间的整数',
      );
    }
    for (const invalid of ['99', '60001', '1.5']) {
      expect(() => resolveRunQueueRetryPolicy({ RUN_QUEUE_BACKOFF_MS: invalid })).toThrow(
        'RUN_QUEUE_BACKOFF_MS 必须是 100~60000 之间的整数',
      );
    }
  });
});

async function waitForTerminalRun(service: MemoryRunService, runId: string) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const run = await service.get(runId);
    if (run && ['succeeded', 'failed', 'cancelled'].includes(run.status)) return run;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error(`run ${runId} did not reach a terminal state`);
}
