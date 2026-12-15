import { describe, expect, it, vi } from 'vitest';
import type { RequestPromptRecord, RunSnapshot } from '@multimodal-canvas/domain';
import { NewApiProvider } from './index';

const midjourneyAlias = 'Midjourney v8.2-2K';

function snapshotFor(parameters: RunSnapshot['parameters'] = {}): RunSnapshot {
  return {
    projectId: 'midjourney-test',
    canvasRevision: 1,
    targetNodeId: 'target',
    modelAlias: midjourneyAlias,
    parameters,
    submittedAt: '2026-12-13T00:00:00.000Z',
    nodes: [
      {
        id: 'target',
        type: 'image',
        position: { x: 0, y: 0 },
        data: { label: 'Target', mediaType: 'image', mode: 'generate', prompt: 'A lighthouse' },
      },
    ],
    edges: [],
    inputs: [],
  };
}

async function send(snapshot: RunSnapshot, path: string) {
  const fetchImpl = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      Response.json({ data: [{ url: 'https://cdn.example.test/generated.png' }] }),
    );
  const records: RequestPromptRecord[] = [];
  await new NewApiProvider({
    baseUrl: 'https://provider.example.test/v1',
    apiKey: 'test-placeholder',
    fetchImpl,
  }).execute({
    snapshot,
    runId: 'synthetic-midjourney-run',
    onRequestPrompt: (record) => {
      records.push(record);
    },
  });
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  const [url, init] = fetchImpl.mock.calls[0]!;
  expect(url).toBe(`https://provider.example.test/v1${path}`);
  expect(init?.method).toBe('POST');
  expect(records).toHaveLength(1);
  return { body: init?.body, record: records[0]! };
}

function addReference(snapshot: RunSnapshot, assetVersion: number, sortOrder: number) {
  const id = `reference-${assetVersion}`;
  const source = {
    id,
    type: 'image' as const,
    position: { x: 1, y: 0 },
    data: {
      label: id,
      mediaType: 'image' as const,
      mode: 'source' as const,
      assetId: 'synthetic-asset',
      mimeType: 'image/png',
      contentUrl:
        'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==',
    },
  };
  snapshot.nodes.push(source);
  snapshot.inputs.push({
    nodeId: id,
    role: 'referenceImage',
    sortOrder,
    sourceAssetId: 'synthetic-asset',
    sourceAssetVersion: assetVersion,
    snapshot: source,
  });
}

describe('Midjourney New API image prompt mapping', () => {
  it('将 v8.2-2K 的文生图参数追加到提示词，并用相同文本记录请求清单', async () => {
    const snapshot = snapshotFor({ n: 2, midjourney: { stylize: 250 } });
    const { body, record } = await send(snapshot, '/images/generations');
    expect(JSON.parse(body as string)).toEqual({
      model: midjourneyAlias,
      prompt: 'A lighthouse --stylize 250',
      n: 2,
    });
    expect(record.parts).toEqual([{ order: 0, text: 'A lighthouse --stylize 250' }]);
    expect(record.resources).toEqual([]);
    expect(snapshot.parameters.midjourney).toEqual({ stylize: 250 });
  });

  it('参考图走原 multipart 路由，手写参数优先，保留素材顺序及固定版本', async () => {
    const snapshot = snapshotFor({
      n: 1,
      midjourney: { stylize: 250, chaos: 7 },
    });
    snapshot.nodes[0]!.data.prompt = 'A lighthouse --s 90';
    addReference(snapshot, 4, 1);
    addReference(snapshot, 2, 0);
    const { body, record } = await send(snapshot, '/images/edits');
    expect(body).toBeInstanceOf(FormData);
    const form = body as FormData;
    expect(form.get('model')).toBe(midjourneyAlias);
    expect(form.get('prompt')).toBe('A lighthouse --s 90 --chaos 7');
    expect(form.get('n')).toBe('1');
    expect(form.has('midjourney')).toBe(false);
    expect(form.has('chaos')).toBe(false);
    expect(form.getAll('image[]').map((file) => (file as File).name)).toEqual([
      'reference-2.png',
      'reference-4.png',
    ]);
    expect(record.parts).toEqual([{ order: 0, text: form.get('prompt') }]);
    expect(record.resources.map(({ assetId, assetVersion }) => [assetId, assetVersion])).toEqual([
      ['synthetic-asset', 2],
      ['synthetic-asset', 4],
    ]);
  });

  it.each([
    ['非 Midjourney', 'gpt-image-1', { midjourney: { stylize: 250 } }],
    ['未设置参数', midjourneyAlias, {}],
  ] as const)('%s 保持原提示词，不发送内部字段', async (_scenario, alias, parameters) => {
    const snapshot = snapshotFor(parameters);
    snapshot.modelAlias = alias;
    const { body, record } = await send(snapshot, '/images/generations');
    expect(JSON.parse(body as string)).toEqual({ model: alias, prompt: 'A lighthouse', n: 1 });
    expect(record.parts).toEqual([{ order: 0, text: 'A lighthouse' }]);
  });

  it('Midjourney 将比例面板值追加为 --ar，忽略 auto 且手写 --ar 优先', async () => {
    const withRatio = snapshotFor({ aspectRatio: '3:2', midjourney: { stylize: 200 } });
    const res1 = await send(withRatio, '/images/generations');
    expect(JSON.parse(res1.body as string)).toEqual({
      model: midjourneyAlias,
      prompt: 'A lighthouse --ar 3:2 --stylize 200',
      aspect_ratio: '3:2',
      n: 1,
    });

    const withAuto = snapshotFor({ aspectRatio: 'auto' });
    const res2 = await send(withAuto, '/images/generations');
    expect(JSON.parse(res2.body as string)).toEqual({
      model: midjourneyAlias,
      prompt: 'A lighthouse',
      size: 'auto',
      n: 1,
    });

    const withManualAr = snapshotFor({ aspectRatio: '16:9' });
    withManualAr.nodes[0]!.data.prompt = 'A lighthouse --ar 1:1';
    const res3 = await send(withManualAr, '/images/generations');
    expect(JSON.parse(res3.body as string)).toEqual({
      model: midjourneyAlias,
      prompt: 'A lighthouse --ar 1:1',
      aspect_ratio: '16:9',
      n: 1,
    });
  });

  it('从 Imagine 响应提取 task_id 与 midjourney_action，并发送 U1/V2 动作请求且不泄露内部对象', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({
          data: [{ url: 'https://cdn.example.test/grid.png' }],
          task_id: 'task_mj_imagine_1',
          midjourney_action: 'IMAGINE',
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          data: [{ url: 'https://cdn.example.test/u1.png' }],
          task_id: 'task_mj_upscale_1',
          midjourney_action: 'UPSCALE',
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          data: [{ url: 'https://cdn.example.test/v2.png' }],
          task_id: 'task_mj_variation_2',
          midjourney_action: 'VARIATION',
        }),
      );
    const provider = new NewApiProvider({
      baseUrl: 'https://provider.example.test/v1',
      apiKey: 'test-placeholder',
      fetchImpl,
    });

    const imagineSnapshot = snapshotFor({});
    imagineSnapshot.modelAlias = 'mj_imagine';
    const imagineResult = await provider.execute({
      snapshot: imagineSnapshot,
      runId: 'run-mj-imagine',
    });
    expect(imagineResult.providerJob?.platformJobId).toBe('task_mj_imagine_1');
    expect(imagineResult.result.midjourneyAction).toBe('IMAGINE');

    const upscaleSnapshot = snapshotFor({
      n: 1,
      midjourneyOperation: {
        action: 'upscale',
        index: 1,
        originTaskId: 'task_mj_imagine_1',
      },
    });
    upscaleSnapshot.modelAlias = 'mj_upscale';
    upscaleSnapshot.nodes[0]!.data.prompt = '';
    const upscaleRecords: RequestPromptRecord[] = [];
    const upscaleResult = await provider.execute({
      snapshot: upscaleSnapshot,
      runId: 'run-mj-upscale',
      onRequestPrompt: (record) => {
        upscaleRecords.push(record);
      },
    });
    expect(fetchImpl.mock.calls[1]![0]).toBe('https://provider.example.test/v1/images/generations');
    expect(JSON.parse(String(fetchImpl.mock.calls[1]![1]?.body))).toEqual({
      model: 'mj_upscale',
      task_id: 'task_mj_imagine_1',
      index: 1,
      action: 'UPSCALE',
      n: 1,
    });
    expect(upscaleRecords[0]?.parts).toEqual([
      { order: 0, text: 'U1 (task_id: task_mj_imagine_1)' },
    ]);
    expect(upscaleResult.providerJob?.platformJobId).toBe('task_mj_upscale_1');
    expect(upscaleResult.result.midjourneyAction).toBe('UPSCALE');

    const variationSnapshot = snapshotFor({
      n: 1,
      midjourneyOperation: {
        action: 'variation',
        index: 2,
        originTaskId: 'task_mj_imagine_1',
      },
    });
    variationSnapshot.modelAlias = 'mj_variation';
    variationSnapshot.nodes[0]!.data.prompt = '';
    const variationResult = await provider.execute({
      snapshot: variationSnapshot,
      runId: 'run-mj-variation',
    });
    expect(JSON.parse(String(fetchImpl.mock.calls[2]![1]?.body))).toEqual({
      model: 'mj_variation',
      task_id: 'task_mj_imagine_1',
      index: 2,
      action: 'VARIATION',
      n: 1,
    });
    expect(variationResult.providerJob?.platformJobId).toBe('task_mj_variation_2');
    expect(variationResult.result.midjourneyAction).toBe('VARIATION');
  });
});
