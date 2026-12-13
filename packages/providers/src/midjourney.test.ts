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
});
