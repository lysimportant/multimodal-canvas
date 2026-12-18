import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  MediaType,
  NodeResourceRef,
  PortRole,
  RequestPromptRecord,
  RunInputSnapshot,
  RunSnapshot,
} from '@multimodal-canvas/domain';
import {
  NewApiProvider,
  NewApiVideoProvider,
  resolveProviderMentions,
  type NewApiVideoContract,
} from './index';

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('本测试禁止真实网络请求')));
});

afterEach(() => {
  expect(globalThis.fetch).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});

/** 构造显式排序项；名称和引用 ID 仅用于显示，不能充当资产版本身份。 */
function reference(
  assetId: string,
  assetVersion?: number,
  mediaType: MediaType = 'image',
): NodeResourceRef {
  return {
    id: `ordered:ref-${assetId}-${assetVersion}`,
    assetId,
    assetVersion,
    mediaType,
    name: '参考',
  };
}

/** 构造新版独立资料；attached:true 本身声明保存的资料池顺序。 */
function attachedReference(
  assetId: string,
  assetVersion?: number,
  mediaType: MediaType = 'image',
): NodeResourceRef {
  return {
    ...reference(assetId, assetVersion, mediaType),
    id: `reference:${assetId}-${assetVersion ?? 'latest'}`,
    attached: true,
  };
}

/** 生成可辨认版本的内存图片或占位媒体地址；地址不会被下载。 */
function contentUrl(assetId: string, assetVersion: number | undefined, mediaType: MediaType) {
  return mediaType === 'image'
    ? `data:image/png;base64,${Buffer.from(`${assetId}@${assetVersion ?? 'unfrozen'}`).toString('base64')}`
    : `https://assets.invalid/${assetId}-v${assetVersion}.${mediaType === 'video' ? 'mp4' : 'mp3'}`;
}

/** 构造一条独立冻结连线；缺省版本表示旧输入未冻结，不从资源条回填。 */
function linkedInput(
  assetId: string,
  assetVersion: number | undefined,
  sortOrder: number,
  role: PortRole = 'referenceImage',
  mediaType: MediaType = 'image',
): RunInputSnapshot {
  const nodeId = `linked-${assetId}-${assetVersion}-${role}`;
  return {
    nodeId,
    role,
    sortOrder,
    sourceAssetId: assetId,
    sourceAssetVersion: assetVersion,
    snapshot: {
      id: nodeId,
      type: mediaType,
      position: { x: 0, y: 0 },
      data: {
        label: assetId,
        mediaType,
        mode: 'source',
        assetId,
        mimeType:
          mediaType === 'image' ? 'image/png' : mediaType === 'video' ? 'video/mp4' : 'audio/mpeg',
        contentUrl: contentUrl(assetId, assetVersion, mediaType),
      },
    },
  };
}

/** 构造仅供 Provider 映射的单节点快照，不读项目、目录或运行中的服务。 */
function snapshotFor(mediaType: 'image' | 'video'): RunSnapshot {
  return {
    projectId: 'reference-order-project',
    targetNodeId: 'target',
    canvasRevision: 1,
    submittedAt: '2026-10-03T00:00:00.000Z',
    modelAlias: mediaType === 'image' ? 'gpt-image-1' : 'grok-imagine-video-1.5.1',
    parameters: {},
    nodes: [
      {
        id: 'target',
        type: mediaType,
        position: { x: 0, y: 0 },
        data: {
          label: 'Target',
          mode: 'generate',
          mediaType,
          prompt: 'Keep the scene.',
          ...(mediaType === 'video' ? { videoMode: 'omni_reference' as const } : {}),
        },
      },
    ],
    edges: [],
    inputs: [],
  };
}

/** 按正文顺序注入冻结提及及水合内容；重复资产仍有独立 mentionId/blockOrder。 */
function addMentions(
  snapshot: RunSnapshot,
  sources: readonly {
    assetId: string;
    assetVersion: number;
    mediaType?: MediaType;
    semanticRole?: PortRole;
    binding?: { semanticRole?: string };
  }[],
): void {
  const mentions = sources.map((source, index) => ({
    ...source,
    mediaType: source.mediaType ?? 'image',
    nodeId: snapshot.targetNodeId,
    mentionId: `mention-${index}`,
    label: `${source.assetId}@${source.assetVersion}`,
    blockOrder: 1 + index * 2,
  }));
  snapshot.promptMentions = mentions;
  snapshot.nodes[0]!.data.promptDocument = {
    version: 1,
    blocks: [
      { type: 'text', text: 'Use ' },
      ...mentions.flatMap((mention) => [
        {
          ...mention,
          type: 'mention' as const,
          mimeType:
            mention.mediaType === 'image'
              ? 'image/png'
              : mention.mediaType === 'video'
                ? 'video/mp4'
                : 'audio/mpeg',
          contentUrl: contentUrl(mention.assetId, mention.assetVersion, mention.mediaType),
        },
        { type: 'text' as const, text: ' / ' },
      ]),
    ],
  };
}

/** 用 fetch 替身捕获 multipart 原图和脱敏记录，不进行上传或下载。 */
async function captureImages(snapshot: RunSnapshot) {
  const records: RequestPromptRecord[] = [];
  const fetchImpl = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      new Response(JSON.stringify({ data: [{ url: 'https://assets.invalid/result.png' }] })),
    );
  await new NewApiProvider({
    baseUrl: 'https://provider.invalid/v1',
    apiKey: 'test-placeholder',
    fetchImpl,
  }).execute({
    snapshot,
    runId: 'image-reference-order',
    resolvedMentions: resolveProviderMentions(snapshot),
    onRequestPrompt: (record) => {
      records.push(record);
    },
  });
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  expect(fetchImpl.mock.calls[0]![0]).toBe('https://provider.invalid/v1/images/edits');
  const form = fetchImpl.mock.calls[0]![1]!.body as FormData;
  const files = [...form.getAll('image'), ...form.getAll('image[]')] as File[];
  return { form, files, record: records[0]! };
}

/** 捕获图片 JSON/Chat 请求，响应和素材均为合成数据，不访问网络。 */
async function captureImagePrompt(snapshot: RunSnapshot, baseUrl = 'https://provider.invalid/v1') {
  const records: RequestPromptRecord[] = [];
  const isChat = snapshot.modelAlias.startsWith('gemini-');
  const response = isChat
    ? {
        choices: [
          {
            message: {
              content: [
                { type: 'image_url', image_url: { url: 'https://assets.invalid/result.png' } },
              ],
            },
          },
        ],
      }
    : { data: [{ url: 'https://assets.invalid/result.png' }] };
  const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(response));
  await new NewApiProvider({ baseUrl, apiKey: 'test-placeholder', fetchImpl }).execute({
    snapshot,
    runId: 'image-prompt-reference-labels',
    resolvedMentions: resolveProviderMentions(snapshot),
    onRequestPrompt: (record) => {
      records.push(record);
    },
  });
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  return {
    url: fetchImpl.mock.calls[0]![0],
    body: fetchImpl.mock.calls[0]![1]!.body,
    record: records[0]!,
  };
}

function markImageMentionsInline(snapshot: RunSnapshot): void {
  const document = snapshot.nodes[0]!.data.promptDocument!;
  let mentionIndex = 0;
  const blocks = document.blocks.map((block) => {
    if (block.type !== 'mention') return block;
    const first = mentionIndex++ === 0;
    return {
      ...block,
      inline: true as const,
      ...(first ? { entityName: '女主', binding: { entityName: '绑定女主' } } : {}),
    };
  });
  const firstMentionIndex = blocks.findIndex((block) => block.type === 'mention');
  const followingBlock = blocks[firstMentionIndex + 1];
  if (followingBlock?.type === 'text') {
    blocks[firstMentionIndex + 1] = {
      ...followingBlock,
      text: `（手写括号）${followingBlock.text}`,
    };
  }
  snapshot.nodes[0]!.data.promptDocument = {
    ...document,
    blocks,
  };
}

/** 捕获视频创建体后用替身 503 终止；不会产生网络请求、轮询或付费重试。 */
async function captureVideo(
  snapshot: RunSnapshot,
  videoContract: NewApiVideoContract = 'newapi-video-v1',
) {
  const records: RequestPromptRecord[] = [];
  const fetchImpl = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      new Response(JSON.stringify({ error: { message: 'Capture only' } }), { status: 503 }),
    );
  await expect(
    new NewApiVideoProvider({
      baseUrl: 'https://provider.invalid/v1',
      apiKey: 'test-placeholder',
      videoContract,
      fetchImpl,
    }).execute({
      snapshot,
      runId: 'video-reference-order',
      resolvedMentions: resolveProviderMentions(snapshot),
      onProviderJob: vi.fn(),
      onRequestPrompt: (record) => {
        records.push(record);
      },
    }),
  ).rejects.toMatchObject({ code: 'VIDEO_SUBMISSION_UNKNOWN' });
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  return { body: JSON.parse(String(fetchImpl.mock.calls[0]![1]!.body)), record: records[0]! };
}

describe('视频内联引用模型编号', () => {
  const channelCapability = {
    version: 1,
    adapter: 'seedance-video',
    maxImages: 30,
    maxVideos: 10,
    maxAudios: 10,
    tokenSyntax: 'numbered-media',
  } as const;

  function channelSnapshot(modelAlias = '/future/channel-model'): RunSnapshot {
    const snapshot = snapshotFor('video');
    snapshot.modelAlias = modelAlias;
    snapshot.executionBindings = {
      target: {
        credentialId: 'synthetic-credential',
        credentialVersion: 1,
        modelAlias,
        mediaType: 'video',
        contract: 'newapi-video-v1',
        videoReferences: channelCapability,
      },
    };
    return snapshot;
  }

  it('Manju 长正文和重复内联提及只发送五张图，自定义 metadata 不占素材编号', async () => {
    const snapshot = channelSnapshot('seedance-2.5');
    const images = Array.from({ length: 5 }, (_, i) => ({
      assetId: `image-${i}`,
      assetVersion: 1,
    }));
    addMentions(snapshot, [...images, images[0]!]);
    const prefix = '风'.repeat(2498) + '。';
    const document = snapshot.nodes[0]!.data.promptDocument!;
    document.blocks = document.blocks.map((block, i) =>
      block.type === 'mention'
        ? { ...block, inline: true, contentUrl: `https://assets.invalid/${block.assetId}` }
        : i === 0
          ? { ...block, text: prefix }
          : block,
    );
    snapshot.parameters.metadata = { images: ['custom-tag'] };
    const { body, record } = await captureVideo(snapshot);
    expect(body.prompt.startsWith(prefix)).toBe(true);
    expect(body.prompt.match(/@图片\d+/g)).toEqual([
      '@图片1',
      '@图片2',
      '@图片3',
      '@图片4',
      '@图片5',
      '@图片1',
    ]);
    expect(body.reference_images).toEqual(
      images.map(({ assetId }) => `https://assets.invalid/${assetId}`),
    );
    expect(body.metadata).toEqual({ images: ['custom-tag'] });
    expect(record.resources.map((item) => item.assetId)).toEqual(
      images.map((item) => item.assetId),
    );
    expect(record.parts).toEqual([{ order: 0, text: body.prompt }]);
  });

  it('minimax-h3-1 使用 H3 专用参数体并保留冻结图片清单', async () => {
    const snapshot = channelSnapshot('minimax-h3-1');
    snapshot.parameters = { duration: 30, aspectRatio: '9:16', resolution: '768p' };
    const input = linkedInput('h3-reference', 1, 0);
    input.snapshot.data.contentUrl = 'https://assets.example.com/h3-reference.png';
    snapshot.inputs = [input];

    const { body, record } = await captureVideo(snapshot);

    expect(body.seconds).toBe('30');
    expect(body.duration).toBe(30);
    expect(body.metadata).toMatchObject({
      resolution: '768P',
      ratio: '9:16',
      content: [
        { type: 'text', text: 'Keep the scene.' },
        {
          type: 'image_url',
          role: 'reference_image',
          image_url: { url: 'https://assets.example.com/h3-reference.png' },
        },
      ],
    });
    expect(body).not.toHaveProperty('resolution');
    expect(body).not.toHaveProperty('aspect_ratio');
    expect(record.resources).toEqual([
      {
        assetId: 'h3-reference',
        assetVersion: 1,
        name: 'h3-reference',
        mediaType: 'image',
        role: 'referenceImage',
        sortOrder: 0,
      },
    ]);
  });

  it('minimax-h3-1 的 25 次提及复用 5 张冻结图片编号和唯一媒体清单', async () => {
    const snapshot = channelSnapshot('minimax-h3-1');
    snapshot.parameters = { duration: 30, aspectRatio: '16:9', resolution: '1080p' };
    const uniqueImages = Array.from({ length: 5 }, (_, index) => ({
      assetId: `h3-person-${index + 1}`,
      assetVersion: 1,
    }));
    addMentions(snapshot, Array.from({ length: 5 }, () => uniqueImages).flat());
    snapshot.nodes[0]!.data.promptDocument!.blocks =
      snapshot.nodes[0]!.data.promptDocument!.blocks.map((block) =>
        block.type === 'mention'
          ? {
              ...block,
              inline: true,
              contentUrl: `https://assets.example.com/${block.assetId}.png`,
            }
          : block,
      );

    const { body, record } = await captureVideo(snapshot);

    const pictureNumbers = [...body.prompt.matchAll(/<Picture (\d+)>/g)].map((match) =>
      Number(match[1]),
    );
    expect(pictureNumbers).toHaveLength(25);
    expect(pictureNumbers).toEqual(Array.from({ length: 5 }, () => [1, 2, 3, 4, 5]).flat());
    expect(Math.max(...pictureNumbers)).toBe(5);
    expect(
      body.metadata.content.filter((item: { type: string }) => item.type === 'image_url'),
    ).toHaveLength(5);
    expect(record.resources).toHaveLength(5);
    expect(record.resources.map((item) => item.assetId)).toEqual(
      uniqueImages.map((item) => item.assetId),
    );
  });

  it('minimax-h3-1 按正文语义角色复用三张 character 和两张 referenceImage', async () => {
    const snapshot = channelSnapshot('minimax-h3-1');
    snapshot.parameters = { duration: 30, aspectRatio: '16:9', resolution: '1080p' };
    const sources = Array.from({ length: 5 }, (_, index) => ({
      assetId: `role-image-${index + 1}`,
      assetVersion: 1,
      semanticRole: index < 3 ? ('character' as const) : ('referenceImage' as const),
    }));
    snapshot.inputs = sources.map((source, index) => {
      const input = linkedInput(source.assetId, source.assetVersion, index, source.semanticRole);
      input.snapshot.data.contentUrl = `https://assets.example.com/${source.assetId}.png`;
      return input;
    });
    addMentions(snapshot, Array.from({ length: 5 }, () => sources).flat());
    snapshot.nodes[0]!.data.promptDocument!.blocks =
      snapshot.nodes[0]!.data.promptDocument!.blocks.map((block) =>
        block.type === 'mention'
          ? {
              ...block,
              inline: true,
              contentUrl: `https://assets.example.com/${block.assetId}.png`,
            }
          : block,
      );

    const { body, record } = await captureVideo(snapshot);

    expect([...body.prompt.matchAll(/<Picture (\d+)>/g)].map((match) => Number(match[1]))).toEqual(
      Array.from({ length: 5 }, () => [1, 2, 3, 4, 5]).flat(),
    );
    expect(
      body.metadata.content.filter((item: { type: string }) => item.type === 'image_url'),
    ).toHaveLength(5);
    expect(record.resources.map((item) => [item.assetId, item.role])).toEqual(
      sources.map((source) => [source.assetId, source.semanticRole]),
    );
  });

  it('冻结引用能力不覆盖节点显式选择的编号语法', async () => {
    const snapshot = channelSnapshot('minimax-h3-1');
    snapshot.parameters = { duration: 30, resolution: '768p' };
    snapshot.nodes[0]!.data.videoReferenceSyntax = 'generic';
    addMentions(snapshot, [{ assetId: 'h3-override', assetVersion: 1 }]);
    snapshot.nodes[0]!.data.promptDocument!.blocks =
      snapshot.nodes[0]!.data.promptDocument!.blocks.map((block) =>
        block.type === 'mention'
          ? {
              ...block,
              inline: true,
              contentUrl: 'https://assets.example.com/h3-override.png',
            }
          : block,
      );

    const { body } = await captureVideo(snapshot);

    expect(body.prompt).toBe('Use Image 1 / ');
    expect(body.metadata.content).toHaveLength(2);
  });

  it.each([
    ['/seadanco2.5/KL', 'Use Image 2 / Image 1 / Video 1 / Audio 1 / Image 2 / '],
    ['/future/channel-model', 'Use Image 2 / Image 1 / Video 1 / Audio 1 / Image 2 / '],
    ['happywan', 'Use 图2 / 图1 / 视频1 / 音频1 / 图2 / '],
    [
      'kling-4.5',
      'Use <<<image_2>>> / <<<image_1>>> / <<<video_1>>> / <<<voice_1>>> / <<<image_2>>> / ',
    ],
    ['muse-video-2.0', 'Use @Image2 / @Image1 / @Video1 / @Audio1 / @Image2 / '],
    ['wan3.0-video', 'Use 图2 / 图1 / 视频1 / 音频1 / 图2 / '],
  ])('%s 按渠道契约编号并保留混合媒体顺序', async (model, expectedPrompt) => {
    const snapshot = channelSnapshot(model);
    addMentions(snapshot, [
      { assetId: 'a', assetVersion: 1 },
      { assetId: 'b', assetVersion: 1 },
      { assetId: 'clip', assetVersion: 1, mediaType: 'video' },
      { assetId: 'voice', assetVersion: 1, mediaType: 'audio' },
      { assetId: 'a', assetVersion: 1 },
    ]);
    snapshot.nodes[0]!.data.resourceRefs = [reference('b', 1), reference('a', 1)];
    snapshot.nodes[0]!.data.promptDocument!.blocks =
      snapshot.nodes[0]!.data.promptDocument!.blocks.map((block) =>
        block.type === 'mention'
          ? { ...block, inline: true, contentUrl: `https://assets.invalid/${block.assetId}` }
          : block,
      );
    const before = structuredClone(snapshot);
    const { body, record } = await captureVideo(snapshot);
    expect(body.prompt).toBe(expectedPrompt);
    expect(body.metadata.content).toEqual([
      { type: 'text', text: body.prompt },
      {
        type: 'image_url',
        role: 'reference_image',
        image_url: { url: 'https://assets.invalid/b' },
      },
      {
        type: 'image_url',
        role: 'reference_image',
        image_url: { url: 'https://assets.invalid/a' },
      },
      {
        type: 'video_url',
        role: 'reference_video',
        video_url: { url: 'https://assets.invalid/clip' },
      },
      {
        type: 'audio_url',
        role: 'reference_audio',
        audio_url: { url: 'https://assets.invalid/voice' },
      },
    ]);
    expect(body.reference_images).toBeUndefined();
    expect(record.resources.map((item) => item.assetId)).toEqual(['b', 'a', 'clip', 'voice']);
    expect(snapshot).toEqual(before);
  });

  it('完整发送目录声明的 30/10/10 个素材', async () => {
    const snapshot = channelSnapshot();
    for (const [mediaType, count, role] of [
      ['image', 30, 'referenceImage'],
      ['video', 10, 'content'],
      ['audio', 10, 'audioTrack'],
    ] as const) {
      for (let index = 0; index < count; index++) {
        const input = linkedInput(
          `${mediaType}-${index}`,
          1,
          snapshot.inputs.length,
          role,
          mediaType,
        );
        input.snapshot.data.contentUrl = `https://assets.invalid/${mediaType}-${index}`;
        snapshot.inputs.push(input);
      }
    }
    const { body } = await captureVideo(snapshot);
    expect(body.metadata.content).toHaveLength(51);
  });

  it.each(['image', 'video', 'audio'] as const)(
    '%s 超过冻结目录数量时完整发送并记录实际清单',
    async (mediaType) => {
      const snapshot = channelSnapshot();
      const role =
        mediaType === 'image' ? 'referenceImage' : mediaType === 'video' ? 'content' : 'audioTrack';
      const count = mediaType === 'image' ? 31 : 11;
      for (let index = 0; index < count; index++) {
        const input = linkedInput(`${mediaType}-${index}`, 1, index, role, mediaType);
        input.snapshot.data.contentUrl = `https://assets.invalid/${mediaType}-${index}`;
        snapshot.inputs.push(input);
      }
      const { body, record } = await captureVideo(snapshot);
      expect(body.metadata.content.slice(1)).toEqual(
        snapshot.inputs.map((input) => ({
          type: `${mediaType}_url`,
          role: `reference_${mediaType}`,
          [`${mediaType}_url`]: { url: input.snapshot.data.contentUrl },
        })),
      );
      expect(record.resources).toHaveLength(count);
      expect(
        record.resources.map(({ assetId, assetVersion, role: sentRole, sortOrder }) => [
          assetId,
          assetVersion,
          sentRole,
          sortOrder,
        ]),
      ).toEqual(snapshot.inputs.map((input, index) => [input.sourceAssetId, 1, role, index]));
    },
  );

  it.each([
    ['image', 'referenceImage', 'maxImages', 0],
    ['image', 'referenceImage', 'maxImages', 1],
    ['video', 'content', 'maxVideos', 0],
    ['video', 'content', 'maxVideos', 1],
    ['audio', 'audioTrack', 'maxAudios', 0],
    ['audio', 'audioTrack', 'maxAudios', 1],
  ] as const)(
    '%s / %s 的目录 %s=%s 不拦截两个独立素材',
    async (mediaType, role, limit, maximum) => {
      const snapshot = channelSnapshot();
      snapshot.executionBindings!.target!.videoReferences = {
        ...channelCapability,
        [limit]: maximum,
      };
      snapshot.inputs = ['one', 'two'].map((assetId, index) => {
        const input = linkedInput(assetId, 1, index, role, mediaType);
        input.snapshot.data.contentUrl = `https://assets.invalid/${assetId}`;
        return input;
      });
      const { body, record } = await captureVideo(snapshot);
      expect(body.metadata.content.slice(1)).toEqual(
        snapshot.inputs.map((input) => ({
          type: `${mediaType}_url`,
          role: `reference_${mediaType}`,
          [`${mediaType}_url`]: { url: input.snapshot.data.contentUrl },
        })),
      );
      expect(
        record.resources.map(({ assetId, mediaType: sentType }) => [assetId, sentType]),
      ).toEqual([
        ['one', mediaType],
        ['two', mediaType],
      ]);
    },
  );

  it('目录低上限不改变固定身份去重，也不合并不同用途', async () => {
    const snapshot = channelSnapshot();
    snapshot.executionBindings!.target!.videoReferences = { ...channelCapability, maxImages: 1 };
    const input = linkedInput('one', 1, 0);
    input.snapshot.data.contentUrl = 'https://assets.invalid/one';
    snapshot.inputs = [input, { ...input, nodeId: 'duplicate', sortOrder: 1 }];
    const { body, record } = await captureVideo(snapshot);
    expect(body.metadata.content).toHaveLength(2);
    expect(record.resources).toHaveLength(1);
    snapshot.inputs.push({ ...input, role: 'character', nodeId: 'character', sortOrder: 2 });
    const expanded = await captureVideo(snapshot);
    expect(expanded.body.metadata.content).toHaveLength(3);
    expect(
      expanded.record.resources.map(({ assetId, assetVersion, role }) => [
        assetId,
        assetVersion,
        role,
      ]),
    ).toEqual([
      ['one', 1, 'referenceImage'],
      ['one', 1, 'character'],
    ]);
  });

  it.each([
    {
      label: '图片数组',
      parameters: { reference_images: ['https://assets.invalid/one'] },
      kind: 'maxImages',
    },
    { label: '首帧', parameters: { first_frame: 'https://assets.invalid/one' }, kind: 'maxImages' },
    {
      label: '图片别名',
      parameters: { imageUrl: 'https://assets.invalid/one' },
      kind: 'maxImages',
    },
    {
      label: '视频内容块',
      parameters: {
        metadata: {
          content: [{ type: 'video_url', video_url: { url: 'https://assets.invalid/one' } }],
        },
      },
      kind: 'maxVideos',
    },
    {
      label: '音频媒体块',
      parameters: {
        metadata: { input: { media: [{ type: 'audio', url: 'https://assets.invalid/one' }] } },
      },
      kind: 'maxAudios',
    },
  ] as const)('目录零上限下完整发送最终参数中的$label', async ({ parameters, kind }) => {
    const snapshot = channelSnapshot();
    snapshot.executionBindings!.target!.videoReferences = { ...channelCapability, [kind]: 0 };
    snapshot.parameters = structuredClone(parameters);
    const { body, record } = await captureVideo(snapshot, 'legacy-v1');
    expect(body).toMatchObject(parameters);
    expect(record.resources).toHaveLength(1);
    expect(record.resources[0]).toMatchObject({
      mediaType: kind === 'maxImages' ? 'image' : kind === 'maxVideos' ? 'video' : 'audio',
      sortOrder: 0,
    });
    expect(record.resources[0]).not.toHaveProperty('assetId');
  });

  it('用户参数中的能力值不形成画布数量门槛，仍记录实际发送媒体', async () => {
    const snapshot = channelSnapshot();
    snapshot.executionBindings!.target!.videoReferences = { ...channelCapability, maxImages: 0 };
    snapshot.parameters = {
      model: 'unlimited-model',
      videoReferences: { ...channelCapability, maxImages: 999 },
      executionBindings: { target: { videoReferences: { ...channelCapability, maxImages: 999 } } },
      image_url: 'https://assets.invalid/one',
    };
    const { body, record } = await captureVideo(snapshot);
    expect(body.image_url).toBe('https://assets.invalid/one');
    expect(record.resources).toEqual([
      { mediaType: 'image', role: 'referenceImage', sortOrder: 0 },
    ]);
    expect(snapshot.executionBindings!.target!.videoReferences).toEqual({
      ...channelCapability,
      maxImages: 0,
    });
  });

  it('低目录上限下完整发送连线和额外参数合并后的最终媒体', async () => {
    const snapshot = channelSnapshot();
    snapshot.executionBindings!.target!.videoReferences = { ...channelCapability, maxImages: 1 };
    snapshot.inputs = [linkedInput('linked', 1, 0)];
    snapshot.parameters = {
      metadata: {
        content: [{ type: 'image_url', image_url: { url: 'https://assets.invalid/extra' } }],
      },
    };
    const { body, record } = await captureVideo(snapshot, 'legacy-v1');
    expect(body.reference_images).toEqual([{ url: contentUrl('linked', 1, 'image') }]);
    expect(body.metadata.content).toEqual([
      {
        type: 'image_url',
        role: 'reference_image',
        image_url: { url: 'https://assets.invalid/extra' },
      },
    ]);
    expect(record.resources).toEqual([
      {
        assetId: 'linked',
        assetVersion: 1,
        name: 'linked',
        mediaType: 'image',
        role: 'referenceImage',
        sortOrder: 0,
      },
      { mediaType: 'image', role: 'referenceImage', sortOrder: 1 },
    ]);
  });

  it('上游拒绝参考数量时保留原错误，已发送内容与请求清单不截断', async () => {
    const snapshot = channelSnapshot();
    snapshot.executionBindings!.target!.videoReferences = { ...channelCapability, maxImages: 0 };
    snapshot.inputs = ['one', 'two'].map((assetId, index) => {
      const input = linkedInput(assetId, 1, index);
      input.snapshot.data.contentUrl = `https://assets.invalid/${assetId}`;
      return input;
    });
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          error: { code: 'upstream_reference_limit', message: '上游仅允许 1 张参考图，收到 2 张' },
        }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      ),
    );
    const records: RequestPromptRecord[] = [];
    const onProviderJob = vi.fn();
    await expect(
      new NewApiVideoProvider({
        baseUrl: 'https://provider.invalid/v1',
        apiKey: 'synthetic',
        videoContract: 'newapi-video-v1',
        fetchImpl,
      }).execute({
        snapshot,
        runId: 'upstream-reference-policy',
        onProviderJob,
        onRequestPrompt: (record) => {
          records.push(record);
        },
      }),
    ).rejects.toMatchObject({
      code: 'upstream_reference_limit',
      message: expect.stringContaining('上游仅允许 1 张参考图，收到 2 张'),
      status: 400,
      retryable: false,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0]![1]!.method).toBe('POST');
    const body = JSON.parse(String(fetchImpl.mock.calls[0]![1]!.body));
    expect(body.metadata.content.slice(1)).toEqual([
      {
        type: 'image_url',
        role: 'reference_image',
        image_url: { url: 'https://assets.invalid/one' },
      },
      {
        type: 'image_url',
        role: 'reference_image',
        image_url: { url: 'https://assets.invalid/two' },
      },
    ]);
    expect(onProviderJob).toHaveBeenCalledTimes(1);
    expect(records).toHaveLength(1);
    expect(records[0]!.sendStatus).toBe('pending');
    expect(
      records[0]!.resources.map(({ assetId, assetVersion, sortOrder }) => [
        assetId,
        assetVersion,
        sortOrder,
      ]),
    ).toEqual([
      ['one', 1, 0],
      ['two', 1, 1],
    ]);
  });

  it.each(['missing', 'invalid', 'mismatched-model'] as const)(
    '未声明或不匹配的旧目录保持兼容：%s',
    async (capability) => {
      const snapshot = channelSnapshot();
      if (capability === 'missing') delete snapshot.executionBindings;
      else if (capability === 'invalid')
        snapshot.executionBindings!.target!.videoReferences = {
          ...channelCapability,
          version: 2,
        } as never;
      else snapshot.executionBindings!.target!.modelAlias = 'different-model';
      snapshot.parameters = { reference_images: ['https://assets.invalid/one'] };
      const { body } = await captureVideo(snapshot, 'legacy-v1');
      expect(body.reference_images).toEqual(['https://assets.invalid/one']);
    },
  );

  it('零上限下纯文字和生成音频开关不会误计为参考媒体', async () => {
    const snapshot = channelSnapshot();
    snapshot.executionBindings!.target!.videoReferences = {
      ...channelCapability,
      maxImages: 0,
      maxVideos: 0,
      maxAudios: 0,
    };
    snapshot.parameters = {
      audio: true,
      metadata: {
        output: { image_url: 'https://assets.invalid/output-only', image: { size: '1024x1024' } },
        config: { audio_url: 'https://assets.invalid/config-only' },
        audio: { enabled: true },
      },
    };
    const { body } = await captureVideo(snapshot);
    expect(body.metadata.content).toEqual([{ type: 'text', text: 'Keep the scene.' }]);
    expect(body.audio).toBe(true);
  });

  it('渠道拒绝 data URL 和未追踪媒体参数', async () => {
    for (const untracked of [false, true]) {
      const snapshot = channelSnapshot();
      snapshot.inputs = [linkedInput('a', 1, 0)];
      if (untracked) snapshot.parameters.start_frame = 'https://assets.invalid/untracked';
      const fetchImpl = vi.fn<typeof fetch>();
      await expect(
        new NewApiVideoProvider({
          baseUrl: 'https://provider.invalid/v1',
          apiKey: 'synthetic',
          videoContract: 'newapi-video-v1',
          fetchImpl,
        }).execute({ snapshot, onProviderJob: vi.fn() }),
      ).rejects.toMatchObject({
        code: untracked ? 'VIDEO_REFERENCE_ORDER_AMBIGUOUS' : 'VIDEO_REFERENCE_PUBLIC_URL_REQUIRED',
      });
      expect(fetchImpl).not.toHaveBeenCalled();
    }
  });

  it.each([
    ['doubao-seedance-2-5-260628', '图片1', '图片2', '视频1', '音频1'],
    ['wan3.0-video', '图1', '图2', '视频1', '音频1'],
    ['MiniMax-H3', '<Picture 1>', '<Picture 2>', '<Video 1>', '<Audio 1>'],
  ])(
    '%s 内联提及只输出编号并保留手写括号，全部非文本请求字段保持一致',
    async (model, first, second, video, audio) => {
      const snapshot = snapshotFor('video');
      snapshot.modelAlias = model!;
      snapshot.parameters = { duration: 5, resolution: '768P', seed: 42 };
      addMentions(snapshot, [
        { assetId: 'person', assetVersion: 1 },
        { assetId: 'person', assetVersion: 2 },
        { assetId: 'person', assetVersion: 1 },
        { assetId: 'clip', assetVersion: 1, mediaType: 'video' },
        { assetId: 'voice', assetVersion: 1, mediaType: 'audio' },
        { assetId: 'attached', assetVersion: 1 },
      ]);
      const document = snapshot.nodes[0]!.data.promptDocument!;
      const prefix = '<Subject 1> is the woman in <Picture 1>. (S1) 小明：';
      document.blocks[0] = { type: 'text', text: prefix };
      document.blocks = document.blocks.map((block) =>
        block.type === 'mention'
          ? {
              ...block,
              inline: true as const,
              ...(block.assetId === 'attached' ? { executionOnly: true as const } : {}),
            }
          : block,
      );
      const firstMentionIndex = document.blocks.findIndex((block) => block.type === 'mention');
      const followingBlock = document.blocks[firstMentionIndex + 1];
      if (followingBlock?.type === 'text') {
        document.blocks[firstMentionIndex + 1] = {
          ...followingBlock,
          text: `（手写括号）${followingBlock.text}`,
        };
      }
      const unnamed = await captureVideo(snapshot);
      expect(unnamed.body.prompt).toBe(
        `${prefix}${first}（手写括号） / ${second} / ${first} / ${video} / ${audio} /  / `,
      );
      document.blocks = document.blocks.map((block) => {
        if (block.type !== 'mention') return block;
        if (block.assetId === 'person')
          return block.assetVersion === 1
            ? { ...block, entityName: ' 小明 ', binding: { entityName: '不能覆盖显式名称' } }
            : { ...block, binding: { entityName: ' 成年小明 ' } };
        return {
          ...block,
          entityName:
            block.assetId === 'clip'
              ? '跑步动作'
              : block.assetId === 'voice'
                ? '旁白音色'
                : '附加资料不入正文',
        };
      });
      const before = structuredClone(snapshot);
      const named = await captureVideo(snapshot);
      const prompt = `${prefix}${first}（手写括号） / ${second} / ${first} / ${video} / ${audio} /  / `;
      const expectedBody = structuredClone(unnamed.body);
      expectedBody.prompt = prompt;
      if (expectedBody.metadata.content) expectedBody.metadata.content[0].text = prompt;
      expect(named.body).toEqual(expectedBody);
      expect(named.body.prompt).not.toContain('附加资料不入正文');
      expect(snapshot).toEqual(before);
    },
  );

  it.each([
    ['doubao-seedance-2-5-260628', '图片1 '],
    ['wan3.0-video', '图1 '],
    ['MiniMax-H3', '<Picture 1>'],
  ])('%s 只隔离插入编号与相邻数字，不重写普通文本或跨越静默资料', async (model, token) => {
    const snapshot = snapshotFor('video');
    snapshot.modelAlias = model!;
    snapshot.parameters = { duration: 5, resolution: '768P' };
    addMentions(snapshot, [
      { assetId: 'person', assetVersion: 1 },
      { assetId: 'attached', assetVersion: 1 },
    ]);
    const document = snapshot.nodes[0]!.data.promptDocument!;
    const mentions = document.blocks.filter((block) => block.type === 'mention');
    const prefix = '普通正文图12人；';
    document.blocks = [
      { type: 'text', text: prefix },
      { ...mentions[0]!, inline: true, binding: { entityName: '  ' } },
      { type: 'text', text: '' },
      { ...mentions[1]!, inline: true, executionOnly: true, entityName: '静默' },
      { type: 'text', text: '2人同行，<Subject 1> (S1) 保留。' },
    ];
    const before = structuredClone(snapshot);
    const { body } = await captureVideo(snapshot);
    expect(body.prompt).toBe(`${prefix}${token}2人同行，<Subject 1> (S1) 保留。`);
    expect(snapshot).toEqual(before);
  });

  it('未声明编号能力的视频合同按通用 content 发送内联引用', async () => {
    const snapshot = snapshotFor('video');
    snapshot.modelAlias = 'unknown-video-model';
    snapshot.parameters = { duration: 5 };
    addMentions(snapshot, [{ assetId: 'alpha', assetVersion: 1 }]);
    snapshot.nodes[0]!.data.promptDocument!.blocks =
      snapshot.nodes[0]!.data.promptDocument!.blocks.map((block) =>
        block.type === 'mention'
          ? { ...block, inline: true, contentUrl: 'https://assets.invalid/alpha' }
          : block,
      );
    const before = structuredClone(snapshot);
    const { body } = await captureVideo(snapshot);
    expect(body.prompt).toBe('Use Image 1 / ');
    expect(body.metadata.content).toEqual([
      { type: 'text', text: body.prompt },
      {
        type: 'image_url',
        role: 'reference_image',
        image_url: { url: 'https://assets.invalid/alpha' },
      },
    ]);
    expect(snapshot).toEqual(before);
  });

  it('mt-h3 等 H3 渠道别名按尖括号语法编号后发送通用 content', async () => {
    const snapshot = snapshotFor('video');
    snapshot.modelAlias = 'mt-h3';
    snapshot.parameters = { duration: 5 };
    addMentions(snapshot, [{ assetId: 'alpha', assetVersion: 1 }]);
    snapshot.nodes[0]!.data.promptDocument!.blocks =
      snapshot.nodes[0]!.data.promptDocument!.blocks.map((block) =>
        block.type === 'mention'
          ? { ...block, inline: true, contentUrl: 'https://assets.invalid/alpha' }
          : block,
      );
    const { body } = await captureVideo(snapshot);
    expect(body.prompt).toBe('Use <Picture 1> / ');
    expect(body.metadata.content).toEqual([
      { type: 'text', text: body.prompt },
      {
        type: 'image_url',
        role: 'reference_image',
        image_url: { url: 'https://assets.invalid/alpha' },
      },
    ]);
  });

  it('节点级转换语法覆盖优先于模型家族自动匹配', async () => {
    const snapshot = snapshotFor('video');
    snapshot.modelAlias = 'unknown-video-model';
    snapshot.parameters = { duration: 5 };
    snapshot.nodes[0]!.data.videoReferenceSyntax = 'wan';
    addMentions(snapshot, [{ assetId: 'alpha', assetVersion: 1 }]);
    snapshot.nodes[0]!.data.promptDocument!.blocks =
      snapshot.nodes[0]!.data.promptDocument!.blocks.map((block) =>
        block.type === 'mention'
          ? { ...block, inline: true, contentUrl: 'https://assets.invalid/alpha' }
          : block,
      );
    const { body } = await captureVideo(snapshot);
    expect(body.prompt).toBe('Use 图1 / ');
  });

  it.each([
    ['unknown-video-model', 'legacy-v1'],
    ['unknown-video-model', 'newapi-unified-v1'],
    ['doubao-seedance-2-0-260128', 'legacy-v1'],
    ['wan3.0-video', 'newapi-unified-v1'],
    ['MiniMax-H3', 'legacy-v1'],
  ] as const)(
    '%s 的 %s 未确认编号映射时把内联引用退化为文本后照常提交',
    async (model, videoContract) => {
      const snapshot = snapshotFor('video');
      snapshot.modelAlias = model;
      snapshot.parameters = {
        duration: 5,
        ...(model === 'MiniMax-H3' ? { resolution: '768P' } : {}),
      };
      addMentions(snapshot, [{ assetId: 'alpha', assetVersion: 1 }]);
      snapshot.nodes[0]!.data.promptDocument!.blocks =
        snapshot.nodes[0]!.data.promptDocument!.blocks.map((block) =>
          block.type === 'mention' ? { ...block, inline: true } : block,
        );
      const before = structuredClone(snapshot);
      // 画布不再替上游判断模型能力：正文内联引用按普通文本退化，请求仍发出。
      const { body } = await captureVideo(snapshot, videoContract);
      expect(body.prompt).toBe('Use @alpha@1 / ');
      expect(body.prompt).not.toContain('Image 1');
      expect(snapshot).toEqual(before);
    },
  );

  it('无inline的未知模型仍保留原有参考字段，不扩大旧请求限制', async () => {
    const snapshot = snapshotFor('video');
    snapshot.modelAlias = 'unknown-video-model';
    snapshot.inputs = [
      linkedInput('first', 1, 0, 'firstFrame'),
      linkedInput('last', 1, 1, 'lastFrame'),
      linkedInput('reference', 1, 2),
    ];
    const { body } = await captureVideo(snapshot);
    expect(body.image).toBe(contentUrl('first', 1, 'image'));
    expect(body.last_frame).toBe(contentUrl('last', 1, 'image'));
    expect(body.reference_images).toEqual([{ url: contentUrl('reference', 1, 'image') }]);
  });

  it.each([
    ['doubao-seedance-2-0-260128', '图片2', '图片1', '视频1', '音频1'],
    ['doubao-seedance-2-5-260628', '图片2', '图片1', '视频1', '音频1'],
    ['wan3.0-video', '图2', '图1', '视频1', '音频1'],
    ['MiniMax-H3', '<Picture 2>', '<Picture 1>', '<Video 1>', '<Audio 1>'],
  ])('%s 按实际素材顺序渲染原位置，并复用重复引用', async (model, second, first, video, audio) => {
    const snapshot = snapshotFor('video');
    snapshot.modelAlias = model!;
    snapshot.parameters = {
      duration: 5,
      ...(model === 'MiniMax-H3' ? { resolution: '768P' } : {}),
    };
    snapshot.inputs = [
      linkedInput('alpha', 1, 0),
      { ...linkedInput('alpha', 1, 1), nodeId: 'duplicate' },
    ];
    addMentions(snapshot, [
      { assetId: 'alpha', assetVersion: 1 },
      { assetId: 'alpha', assetVersion: 2 },
      { assetId: 'clip', assetVersion: 1, mediaType: 'video' },
      { assetId: 'sound', assetVersion: 1, mediaType: 'audio' },
      { assetId: 'alpha', assetVersion: 1 },
    ]);
    const document = snapshot.nodes[0]!.data.promptDocument!;
    document.blocks = document.blocks.map((block) =>
      block.type === 'mention' ? { ...block, inline: true } : block,
    );
    snapshot.nodes[0]!.data.resourceRefs = [
      reference('alpha', 2),
      reference('sound', 1, 'audio'),
      reference('clip', 1, 'video'),
    ];
    const { body } = await captureVideo(snapshot);
    expect(body.prompt).toBe(`Use ${second} / ${first} / ${video} / ${audio} / ${second} / `);
    const media =
      model === 'wan3.0-video'
        ? body.metadata.input.media
        : body.metadata.content.filter((item: { type: string }) => item.type !== 'text');
    expect(media).toHaveLength(4);
    expect(body.prompt).not.toContain('Subject');
  });

  it('切换模型重新渲染引用，不修改原文档或普通正文中的素材名称', async () => {
    const snapshot = snapshotFor('video');
    snapshot.parameters = { duration: 5, resolution: '768P' };
    addMentions(snapshot, [{ assetId: 'person', assetVersion: 1 }]);
    const document = snapshot.nodes[0]!.data.promptDocument!;
    const source = document.blocks.find((block) => block.type === 'mention')!;
    document.blocks = [
      { type: 'text', text: '保留原文 Image1、图9、<Subject 1>；让' },
      { ...source, inline: true },
      { type: 'text', text: '中的人物向左走。' },
    ];
    const before = structuredClone(document);
    for (const [model, token] of [
      ['doubao-seedance-2-5-260628', '图片1'],
      ['wan3.0-video', '图1'],
      ['MiniMax-H3', '<Picture 1>'],
      ['wan3.0-video', '图1'],
    ]) {
      snapshot.modelAlias = model!;
      const { body } = await captureVideo(snapshot);
      expect(body.prompt).toBe(`保留原文 Image1、图9、<Subject 1>；让${token}中的人物向左走。`);
      expect(snapshot.nodes[0]!.data.promptDocument).toEqual(before);
    }
  });

  it('仅附加资料参与编号但不生成正文尾部标记', async () => {
    const snapshot = snapshotFor('video');
    snapshot.modelAlias = 'MiniMax-H3';
    snapshot.parameters = { duration: 5, resolution: '768P' };
    addMentions(snapshot, [
      { assetId: 'attached', assetVersion: 1 },
      { assetId: 'quoted', assetVersion: 1 },
    ]);
    snapshot.nodes[0]!.data.promptDocument!.blocks =
      snapshot.nodes[0]!.data.promptDocument!.blocks.map((block) =>
        block.type === 'mention'
          ? {
              ...block,
              inline: true,
              ...(block.assetId === 'attached' ? { executionOnly: true as const } : {}),
            }
          : block,
      );
    const { body } = await captureVideo(snapshot);
    expect(body.prompt).toBe('Use  / <Picture 2> / ');
    expect(
      body.metadata.content.filter((item: { type: string }) => item.type === 'image_url'),
    ).toHaveLength(2);
  });

  it('首尾帧占用图片编号，引用不能合并不同角色的同版本素材', async () => {
    const snapshot = snapshotFor('video');
    snapshot.modelAlias = 'MiniMax-H3';
    snapshot.parameters = { duration: 5, resolution: '768P' };
    snapshot.inputs = [
      linkedInput('alpha', 1, 0, 'firstFrame'),
      linkedInput('last', 1, 1, 'lastFrame'),
    ];
    addMentions(snapshot, [{ assetId: 'alpha', assetVersion: 1 }]);
    snapshot.nodes[0]!.data.promptDocument!.blocks =
      snapshot.nodes[0]!.data.promptDocument!.blocks.map((block) =>
        block.type === 'mention' ? { ...block, inline: true } : block,
      );
    const { body } = await captureVideo(snapshot);
    expect(body.prompt).toBe('Use <Picture 3> / ');
    expect(body.metadata.content.slice(1).map((item: { role: string }) => item.role)).toEqual([
      'first_frame',
      'last_frame',
      'reference_image',
    ]);
  });

  it('无身份的开放媒体参数会阻止内联引用错号，而不是静默混入', async () => {
    const snapshot = snapshotFor('video');
    addMentions(snapshot, [{ assetId: 'alpha', assetVersion: 1 }]);
    snapshot.nodes[0]!.data.promptDocument!.blocks =
      snapshot.nodes[0]!.data.promptDocument!.blocks.map((block) =>
        block.type === 'mention' ? { ...block, inline: true } : block,
      );
    snapshot.parameters = { images: ['https://assets.invalid/untracked.png'] };
    const fetchImpl = vi.fn<typeof fetch>();
    await expect(
      new NewApiVideoProvider({
        baseUrl: 'https://provider.invalid/v1',
        apiKey: 'test-placeholder',
        fetchImpl,
      }).execute({
        snapshot,
        resolvedMentions: resolveProviderMentions(snapshot),
        onProviderJob: vi.fn(),
      }),
    ).rejects.toMatchObject({ code: 'VIDEO_REFERENCE_ORDER_AMBIGUOUS' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('文本提及仍使用水合内容，不生成图片编号或丢弃正文', async () => {
    const snapshot = snapshotFor('video');
    addMentions(snapshot, [{ assetId: 'text', assetVersion: 1, mediaType: 'text' }]);
    const block = snapshot.nodes[0]!.data.promptDocument!.blocks[1]!;
    Object.assign(block, {
      inline: true,
      mimeType: 'text/plain',
      contentUrl: `data:text/plain;base64,${Buffer.from('Frozen text reference').toString('base64')}`,
    });
    const { body } = await captureVideo(snapshot);
    expect(body.prompt).toBe('Use  / \nFrozen text reference');
    expect(body.prompt).not.toContain('Image');
  });
});

describe('图片参考资源显式顺序', () => {
  it('在混合连线和提及去重后排序实际图片字节与记录，不改变正文和冻结块顺序', async () => {
    const snapshot = snapshotFor('image');
    snapshot.inputs = [linkedInput('beta', 1, 2), linkedInput('alpha', 1, 1)];
    addMentions(snapshot, [
      { assetId: 'alpha', assetVersion: 1 },
      { assetId: 'alpha', assetVersion: 2 },
      { assetId: 'gamma', assetVersion: 1 },
      { assetId: 'gamma', assetVersion: 1 },
    ]);
    snapshot.nodes[0]!.data.resourceRefs = [
      reference('gamma', 1),
      reference('alpha', 2),
      reference('beta', 1),
    ];
    const before = structuredClone(snapshot);

    const { form, files, record } = await captureImages(snapshot);

    expect(await Promise.all(files.map((file) => file.text()))).toEqual([
      'gamma@1',
      'alpha@2',
      'beta@1',
      'alpha@1',
    ]);
    expect(
      record.resources.map(({ assetId, assetVersion, sortOrder }) => [
        assetId,
        assetVersion,
        sortOrder,
      ]),
    ).toEqual([
      ['gamma', 1, 0],
      ['alpha', 2, 1],
      ['beta', 1, 2],
      ['alpha', 1, 3],
    ]);
    expect(form.get('prompt')).toBe('Use alpha@1 / alpha@2 / gamma@1 / gamma@1 / ');
    expect(record.parts).toEqual([{ order: 0, text: form.get('prompt') }]);
    expect(snapshot).toEqual(before);
  });

  it('attached 资料池按保存顺序排列重复内联提及，并在图片输入中按冻结身份去重', async () => {
    const snapshot = snapshotFor('image');
    addMentions(snapshot, [
      { assetId: 'alpha', assetVersion: 1 },
      { assetId: 'beta', assetVersion: 1 },
      { assetId: 'beta', assetVersion: 1 },
    ]);
    snapshot.nodes[0]!.data.resourceRefs = [
      attachedReference('beta', 1),
      attachedReference('alpha', 1),
    ];
    const { files, record } = await captureImages(snapshot);
    expect(await Promise.all(files.map((file) => file.text()))).toEqual(['beta@1', 'alpha@1']);
    expect(record.resources.map(({ assetId, assetVersion }) => [assetId, assetVersion])).toEqual([
      ['beta', 1],
      ['alpha', 1],
    ]);
  });

  it.each([
    { label: '未设置', refs: undefined },
    { label: '空列表', refs: [] },
    {
      label: '未知身份',
      refs: [reference('missing', 1), reference('alpha', 99), reference('alpha')],
    },
  ])('缺省、空或完全不匹配的显式顺序保持连线优先和正文提及次序：$label', async ({ refs }) => {
    const snapshot = snapshotFor('image');
    snapshot.inputs = [linkedInput('alpha', 1, 4), linkedInput('beta', 1, 1)];
    addMentions(snapshot, [{ assetId: 'alpha', assetVersion: 2 }]);
    snapshot.nodes[0]!.data.resourceRefs = refs;
    const { files } = await captureImages(snapshot);
    expect(await Promise.all(files.map((file) => file.text()))).toEqual([
      'beta@1',
      'alpha@1',
      'alpha@2',
    ]);
  });

  it('重复排序项以首次出现为准，未知版本和未知资产不匹配，未列项稳定追加', async () => {
    const snapshot = snapshotFor('image');
    snapshot.inputs = [
      linkedInput('alpha', 1, 0),
      linkedInput('beta', 1, 0),
      linkedInput('gamma', 1, 0),
      linkedInput('alpha', undefined, 0),
    ];
    snapshot.nodes[0]!.data.resourceRefs = [
      reference('alpha', 99),
      reference('missing', 1),
      reference('gamma', 1),
      reference('beta', 1),
      reference('gamma', 1),
      reference('alpha'),
    ];
    const { files, record } = await captureImages(snapshot);
    expect(await Promise.all(files.map((file) => file.text()))).toEqual([
      'gamma@1',
      'beta@1',
      'alpha@1',
      'alpha@unfrozen',
    ]);
    expect(record.resources[3]).not.toHaveProperty('assetVersion');
  });

  it('只读取目标节点的顺序，不采用来源节点的资源条或名称别名', async () => {
    const snapshot = snapshotFor('image');
    snapshot.inputs = [linkedInput('alpha', 1, 0), linkedInput('beta', 1, 1)];
    const other = structuredClone(snapshot.nodes[0]!);
    other.id = 'other';
    other.data.resourceRefs = [reference('beta', 1), reference('alpha', 1)];
    snapshot.nodes.unshift(other);
    const { files } = await captureImages(snapshot);
    expect(await Promise.all(files.map((file) => file.text()))).toEqual(['alpha@1', 'beta@1']);
  });

  it('使用实际冻结身份与编辑来源版本，不采用节点展示资产身份', async () => {
    const snapshot = snapshotFor('image');
    const source = linkedInput('alpha', undefined, 1, 'imageEdit');
    source.snapshot.data.assetId = 'display-only';
    source.snapshot.data.contentUrl = contentUrl('alpha', 2, 'image');
    snapshot.inputs = [linkedInput('beta', 1, 0), source];
    snapshot.nodes[0]!.data.imageEditSource = {
      sourceNodeId: source.nodeId,
      assetId: 'alpha',
      version: 2,
    };
    snapshot.nodes[0]!.data.resourceRefs = [reference('display-only', 2), reference('alpha', 2)];
    const { files, record } = await captureImages(snapshot);
    expect(await Promise.all(files.map((file) => file.text()))).toEqual(['alpha@2', 'beta@1']);
    expect(record.resources.map(({ assetId, assetVersion }) => [assetId, assetVersion])).toEqual([
      ['alpha', 2],
      ['beta', 1],
    ]);
    expect(source.sourceAssetVersion).toBeUndefined();
  });

  it('排序前仍拒绝同一冻结版本的冲突内容，不按资源条选择其中一份', async () => {
    const snapshot = snapshotFor('image');
    snapshot.inputs = [linkedInput('alpha', 1, 0)];
    snapshot.inputs[0]!.snapshot.data.contentUrl = contentUrl('different-content', 1, 'image');
    addMentions(snapshot, [{ assetId: 'alpha', assetVersion: 1 }]);
    snapshot.nodes[0]!.data.resourceRefs = [reference('alpha', 1)];
    const fetchImpl = vi.fn<typeof fetch>();
    await expect(
      new NewApiProvider({
        baseUrl: 'https://provider.invalid/v1',
        apiKey: 'test-placeholder',
        fetchImpl,
      }).execute({ snapshot, resolvedMentions: resolveProviderMentions(snapshot) }),
    ).rejects.toMatchObject({
      code: 'INPUT_ROLE_VALUE_MISSING',
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each(['blockOrder', 'resolvedVersion', 'documentVersion'] as const)(
    '显式顺序不绕过冻结身份校验：%s',
    async (invalid) => {
      const snapshot = snapshotFor('image');
      addMentions(snapshot, [
        { assetId: 'alpha', assetVersion: 1 },
        { assetId: 'alpha', assetVersion: 2 },
      ]);
      snapshot.nodes[0]!.data.resourceRefs = [reference('alpha', 2), reference('alpha', 1)];
      const resolved = resolveProviderMentions(snapshot);
      if (invalid === 'blockOrder') snapshot.promptMentions![0]!.blockOrder = 3;
      if (invalid === 'resolvedVersion') resolved[0]!.assetVersion = 2;
      if (invalid === 'documentVersion') {
        const block = snapshot.nodes[0]!.data.promptDocument!.blocks[1]!;
        if (block.type === 'mention') block.assetVersion = 2;
      }
      const fetchImpl = vi.fn<typeof fetch>();
      await expect(
        new NewApiProvider({
          baseUrl: 'https://provider.invalid/v1',
          apiKey: 'test-placeholder',
          fetchImpl,
        }).execute({
          snapshot,
          resolvedMentions: resolved,
        }),
      ).rejects.toMatchObject({ code: 'RESOURCE_MENTION_RESOLUTION_INVALID' });
      expect(fetchImpl).not.toHaveBeenCalled();
    },
  );
});

describe('图片正文内联引用编号', () => {
  it.each([
    ['gpt-image-1', 'Use Image 3（手写括号） / Image 2 / Image 3 / Image 1 / '],
    ['gemini-3-pro-image-preview', 'Use Image 3（手写括号） / Image 2 / Image 3 / Image 1 / '],
    ['doubao-seedream-4-5-251128', 'Use 图3（手写括号） / 图2 / 图3 / 图1 / '],
  ])('%s 的编号与最终去重、排序后的图片字节和冻结记录一致', async (modelAlias, expectedPrompt) => {
    const snapshot = snapshotFor('image');
    snapshot.modelAlias = modelAlias;
    snapshot.inputs = [linkedInput('alpha', 1, 2), linkedInput('beta', 1, 0)];
    addMentions(snapshot, [
      { assetId: 'alpha', assetVersion: 1 },
      { assetId: 'alpha', assetVersion: 2 },
      { assetId: 'alpha', assetVersion: 1 },
      { assetId: 'beta', assetVersion: 1 },
    ]);
    markImageMentionsInline(snapshot);
    expect(
      snapshot.nodes[0]!.data.promptDocument!.blocks.find((block) => block.type === 'mention'),
    ).toMatchObject({ entityName: '女主', binding: { entityName: '绑定女主' } });
    snapshot.nodes[0]!.data.resourceRefs = [
      reference('beta', 1),
      reference('alpha', 2),
      reference('alpha', 1),
    ];

    const { url, body, record } = await captureImagePrompt(snapshot);
    const prompt =
      body instanceof FormData
        ? String(body.get('prompt'))
        : modelAlias.startsWith('gemini-')
          ? (JSON.parse(String(body)).messages[0].content[0].text as string)
          : (JSON.parse(String(body)).prompt as string);
    expect(prompt).toBe(expectedPrompt);
    expect(record.parts).toEqual([
      {
        order: 0,
        ...(modelAlias.startsWith('gemini-') ? { role: 'user' } : {}),
        text: expectedPrompt,
      },
    ]);
    expect(
      record.resources.map(({ assetId, assetVersion, sortOrder }) => [
        assetId,
        assetVersion,
        sortOrder,
      ]),
    ).toEqual([
      ['beta', 1, 0],
      ['alpha', 2, 1],
      ['alpha', 1, 2],
    ]);

    if (body instanceof FormData) {
      expect(url).toBe('https://provider.invalid/v1/images/edits');
      const files = [...body.getAll('image'), ...body.getAll('image[]')] as File[];
      expect(await Promise.all(files.map((file) => file.text()))).toEqual([
        'beta@1',
        'alpha@2',
        'alpha@1',
      ]);
    } else {
      expect(url).toBe('https://provider.invalid/v1/chat/completions');
      const parts = JSON.parse(String(body)).messages[0].content;
      expect(
        parts
          .slice(1)
          .map((part: { image_url: { url: string } }) =>
            Buffer.from(part.image_url.url.split(',')[1]!, 'base64').toString(),
          ),
      ).toEqual(['beta@1', 'alpha@2', 'alpha@1']);
    }
  });

  it('Image2Pro 独立 mask 不占普通图片编号，且请求体与请求记录仍区分 mask', async () => {
    const snapshot = snapshotFor('image');
    snapshot.modelAlias = 'gpt-image-2.5-flare';
    snapshot.inputs = [linkedInput('mask', 1, 0, 'mask'), linkedInput('reference', 2, 1)];
    addMentions(snapshot, [{ assetId: 'reference', assetVersion: 2 }]);
    markImageMentionsInline(snapshot);

    const { url, body, record } = await captureImagePrompt(
      snapshot,
      'https://api.image2pro.top/v1',
    );

    expect(url).toBe('https://api.image2pro.top/v1/images/edits');
    expect(JSON.parse(String(body))).toMatchObject({
      prompt: 'Use Image 1（手写括号） / ',
      input_image: ['data:image/png;base64,cmVmZXJlbmNlQDI='],
      mask: 'data:image/png;base64,bWFza0Ax',
    });
    expect(record.parts).toEqual([{ order: 0, text: 'Use Image 1（手写括号） / ' }]);
    expect(
      record.resources.map(({ assetId, assetVersion, role }) => [assetId, assetVersion, role]),
    ).toEqual([
      ['reference', 2, 'referenceImage'],
      ['mask', 1, 'mask'],
    ]);
  });
});

describe('视频参考资源显式顺序', () => {
  it.each(['legacy-v1', 'newapi-video-v1', 'newapi-unified-v1'] as const)(
    '%s 纯连线按固定版本与角色去重，保留不同版本、角色及资源条顺序',
    async (contract) => {
      const snapshot = snapshotFor('video');
      snapshot.inputs = [
        linkedInput('alpha', 1, 0),
        { ...linkedInput('alpha', 1, 1), nodeId: 'duplicate-alpha' },
        linkedInput('alpha', 2, 2),
        linkedInput('alpha', 1, 3, 'character'),
      ];
      snapshot.nodes[0]!.data.resourceRefs = [reference('alpha', 2), reference('alpha', 1)];
      const before = structuredClone(snapshot);
      const { body, record } = await captureVideo(snapshot, contract);
      expect(body.reference_images).toEqual([
        { url: contentUrl('alpha', 2, 'image') },
        { url: contentUrl('alpha', 1, 'image') },
        { url: contentUrl('alpha', 1, 'image') },
      ]);
      expect(
        record.resources.map(({ assetId, assetVersion, role }) => [assetId, assetVersion, role]),
      ).toEqual([
        ['alpha', 2, 'referenceImage'],
        ['alpha', 1, 'referenceImage'],
        ['alpha', 1, 'character'],
      ]);
      expect(body.prompt).toBe('Keep the scene.');
      expect(snapshot).toEqual(before);
    },
  );

  it('H3 纯连线重复媒体只发送一次，图片、视频、音频与请求记录逐项对应', async () => {
    const snapshot = snapshotFor('video');
    snapshot.modelAlias = 'MiniMax-H3';
    snapshot.parameters = { duration: 5, resolution: '768P' };
    const originals = [
      linkedInput('image', 1, 0),
      linkedInput('clip', 1, 1, 'content', 'video'),
      linkedInput('sound', 1, 2, 'audioTrack', 'audio'),
    ];
    snapshot.inputs = [
      ...originals,
      ...originals.map((input, index) => ({
        ...input,
        nodeId: `duplicate-${input.nodeId}`,
        sortOrder: index + originals.length,
      })),
    ];
    const { body, record } = await captureVideo(snapshot);
    expect(body.metadata.content.slice(1)).toEqual(
      originals.map((input) => ({
        type: `${input.snapshot.data.mediaType}_url`,
        role: `reference_${input.snapshot.data.mediaType}`,
        [`${input.snapshot.data.mediaType}_url`]: { url: input.snapshot.data.contentUrl },
      })),
    );
    expect(
      record.resources.map(({ assetId, assetVersion, role }) => [assetId, assetVersion, role]),
    ).toEqual(
      originals.map((input) => [input.sourceAssetId, input.sourceAssetVersion, input.role]),
    );
  });

  it('未知版本的纯连线不会被推定为同一素材而合并', async () => {
    const snapshot = snapshotFor('video');
    snapshot.inputs = [
      linkedInput('alpha', undefined, 0),
      { ...linkedInput('alpha', undefined, 1), nodeId: 'unfrozen-second' },
      linkedInput('alpha', 1, 2),
    ];
    const { body, record } = await captureVideo(snapshot);
    expect(body.reference_images).toHaveLength(3);
    expect(record.resources.map(({ assetVersion }) => assetVersion)).toEqual([
      undefined,
      undefined,
      1,
    ]);
  });

  it.each(['missing-url', 'invalid-data', 'mime-mismatch'] as const)(
    '重复连线的坏内容不被去重掩盖，%s 在上游提交前失败',
    async (failure) => {
      const snapshot = snapshotFor('video');
      const first = linkedInput('alpha', 1, 0);
      const duplicate = linkedInput('alpha', 1, 1);
      duplicate.nodeId = 'invalid-duplicate';
      if (failure === 'missing-url') delete duplicate.snapshot.data.contentUrl;
      else if (failure === 'invalid-data')
        duplicate.snapshot.data.contentUrl = 'data:image/png;base64,%%%';
      else duplicate.snapshot.data.mimeType = 'video/mp4';
      snapshot.inputs = [first, duplicate];
      const fetchImpl = vi.fn<typeof fetch>();
      const onProviderJob = vi.fn();
      const onRequestPrompt = vi.fn();
      await expect(
        new NewApiVideoProvider({
          baseUrl: 'https://provider.invalid/v1',
          apiKey: 'test-placeholder',
          fetchImpl,
        }).execute({ snapshot, onProviderJob, onRequestPrompt }),
      ).rejects.toMatchObject({ code: 'INPUT_ROLE_VALUE_MISSING' });
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(onProviderJob).not.toHaveBeenCalled();
      expect(onRequestPrompt).not.toHaveBeenCalled();
    },
  );

  it.each(['legacy-v1', 'newapi-video-v1', 'newapi-unified-v1'] as const)(
    '%s 的 reference_images 按资源条排序，混合提及按冻结版本与角色去重',
    async (contract) => {
      const snapshot = snapshotFor('video');
      snapshot.inputs = [linkedInput('beta', 1, 2, 'style'), linkedInput('alpha', 1, 1)];
      addMentions(snapshot, [
        { assetId: 'alpha', assetVersion: 1 },
        { assetId: 'alpha', assetVersion: 2 },
        { assetId: 'alpha', assetVersion: 2 },
      ]);
      snapshot.nodes[0]!.data.resourceRefs = [
        reference('alpha', 2),
        reference('beta', 1),
        reference('alpha', 1),
      ];
      const before = structuredClone(snapshot);
      const { body, record } = await captureVideo(snapshot, contract);
      expect(body.reference_images).toEqual([
        { url: contentUrl('alpha', 2, 'image') },
        { url: contentUrl('beta', 1, 'image') },
        { url: contentUrl('alpha', 1, 'image') },
      ]);
      expect(
        record.resources.map(({ assetId, assetVersion, role }) => [assetId, assetVersion, role]),
      ).toEqual([
        ['alpha', 2, 'referenceImage'],
        ['beta', 1, 'style'],
        ['alpha', 1, 'referenceImage'],
      ]);
      expect(body.prompt).toBe('Use alpha@1 / alpha@2 / alpha@2 / ');
      expect(snapshot).toEqual(before);
    },
  );

  it.each(['legacy-v1', 'newapi-video-v1', 'newapi-unified-v1'] as const)(
    '%s 的 attached 资料池保持重复内联提及的保存顺序并按冻结身份去重',
    async (contract) => {
      const snapshot = snapshotFor('video');
      addMentions(snapshot, [
        { assetId: 'alpha', assetVersion: 1 },
        { assetId: 'beta', assetVersion: 1 },
        { assetId: 'beta', assetVersion: 1 },
      ]);
      snapshot.nodes[0]!.data.resourceRefs = [
        attachedReference('beta', 1),
        attachedReference('alpha', 1),
      ];
      const { body, record } = await captureVideo(snapshot, contract);
      expect(body.reference_images).toEqual([
        { url: contentUrl('beta', 1, 'image') },
        { url: contentUrl('alpha', 1, 'image') },
      ]);
      expect(record.resources.map(({ assetId, assetVersion }) => [assetId, assetVersion])).toEqual([
        ['beta', 1],
        ['alpha', 1],
      ]);
    },
  );

  it.each([
    { label: '未设置', refs: undefined },
    { label: '空列表', refs: [] },
    {
      label: '未知身份',
      refs: [reference('missing', 1), reference('alpha', 99), reference('beta')],
    },
  ])('没有匹配排序项时保持视频旧 sortOrder/nodeId 顺序并保留重复角色：$label', async ({ refs }) => {
    const snapshot = snapshotFor('video');
    snapshot.inputs = [linkedInput('beta', 1, 0, 'style'), linkedInput('alpha', 1, 0, 'character')];
    addMentions(snapshot, [{ assetId: 'alpha', assetVersion: 1 }]);
    snapshot.nodes[0]!.data.resourceRefs = refs;
    const { record } = await captureVideo(snapshot);
    expect(record.resources.map(({ assetId, role }) => [assetId, role])).toEqual([
      ['alpha', 'character'],
      ['beta', 'style'],
      ['alpha', 'referenceImage'],
    ]);
  });

  it('同一资产的不同冻结版本独立排序，无版本连线不借用资源条版本', async () => {
    const snapshot = snapshotFor('video');
    snapshot.inputs = [linkedInput('alpha', 1, 0), linkedInput('beta', undefined, 1)];
    addMentions(snapshot, [
      { assetId: 'alpha', assetVersion: 2 },
      { assetId: 'beta', assetVersion: 1 },
    ]);
    snapshot.nodes[0]!.data.resourceRefs = [
      reference('beta', 1),
      reference('alpha', 2),
      reference('alpha'),
    ];
    const { body, record } = await captureVideo(snapshot);
    expect(body.reference_images.map((item: { url: string }) => item.url)).toEqual([
      contentUrl('beta', 1, 'image'),
      contentUrl('alpha', 2, 'image'),
      contentUrl('alpha', 1, 'image'),
      contentUrl('beta', undefined, 'image'),
    ]);
    expect(record.resources.map(({ assetId, assetVersion }) => [assetId, assetVersion])).toEqual([
      ['beta', 1],
      ['alpha', 2],
      ['alpha', 1],
      ['beta', undefined],
    ]);
  });

  it.each(['assetId', 'assetVersion'] as const)(
    '视频显式排序不掩盖提及冻结身份不一致：%s',
    async (field) => {
      const snapshot = snapshotFor('video');
      addMentions(snapshot, [{ assetId: 'alpha', assetVersion: 1 }]);
      snapshot.nodes[0]!.data.resourceRefs = [reference('alpha', 2), reference('alpha', 1)];
      const resolved = resolveProviderMentions(snapshot);
      if (field === 'assetId') resolved[0]!.assetId = 'other';
      else resolved[0]!.assetVersion = 2;
      const fetchImpl = vi.fn<typeof fetch>();
      await expect(
        new NewApiVideoProvider({
          baseUrl: 'https://provider.invalid/v1',
          apiKey: 'test-placeholder',
          fetchImpl,
        }).execute({ snapshot, resolvedMentions: resolved, onProviderJob: vi.fn() }),
      ).rejects.toMatchObject({
        code: 'RESOURCE_MENTION_RESOLUTION_INVALID',
      });
      expect(fetchImpl).not.toHaveBeenCalled();
    },
  );

  it('官方混合媒体数组、报价类型和请求记录遵循同一顺序，角色不改写', async () => {
    const snapshot = snapshotFor('video');
    snapshot.modelAlias = 'MiniMax-H3';
    snapshot.parameters = { duration: 5, resolution: '768P' };
    snapshot.inputs = [
      linkedInput('alpha', 1, 0, 'character'),
      linkedInput('clip', 1, 1, 'content', 'video'),
      linkedInput('sound', 1, 2, 'audioTrack', 'audio'),
    ];
    addMentions(snapshot, [
      { assetId: 'alpha', assetVersion: 1 },
      { assetId: 'alpha', assetVersion: 2 },
      { assetId: 'clip', assetVersion: 1, mediaType: 'video' },
    ]);
    snapshot.nodes[0]!.data.resourceRefs = [
      reference('sound', 1, 'audio'),
      reference('alpha', 2),
      reference('clip', 1, 'video'),
      reference('alpha', 1),
    ];
    const before = structuredClone(snapshot);
    const { body, record } = await captureVideo(snapshot);
    const expected = [
      {
        type: 'audio_url',
        role: 'reference_audio',
        audio_url: { url: contentUrl('sound', 1, 'audio') },
      },
      {
        type: 'image_url',
        role: 'reference_image',
        image_url: { url: contentUrl('alpha', 2, 'image') },
      },
      {
        type: 'video_url',
        role: 'reference_video',
        video_url: { url: contentUrl('clip', 1, 'video') },
      },
      {
        type: 'image_url',
        role: 'reference_image',
        image_url: { url: contentUrl('alpha', 1, 'image') },
      },
      {
        type: 'image_url',
        role: 'reference_image',
        image_url: { url: contentUrl('alpha', 1, 'image') },
      },
    ];
    expect(body.metadata.content).toEqual([
      { type: 'text', text: 'Use alpha@1 / alpha@2 / clip@1 / ' },
      ...expected,
    ]);
    expect(
      record.resources.map(({ assetId, assetVersion, role, sortOrder }) => [
        assetId,
        assetVersion,
        role,
        sortOrder,
      ]),
    ).toEqual([
      ['sound', 1, 'audioTrack', 0],
      ['alpha', 2, 'referenceImage', 1],
      ['clip', 1, 'content', 2],
      ['alpha', 1, 'character', 3],
      ['alpha', 1, 'referenceImage', 4],
    ]);

    expect(snapshot).toEqual(before);
  });

  it('Wan 视频参考重排时，同版本时长 sidecar 与媒体一一对应', async () => {
    const snapshot = snapshotFor('video');
    snapshot.modelAlias = 'wan3.0-video';
    snapshot.inputs = [
      { ...linkedInput('clip', 1, 0, 'content', 'video'), sourceDurationSeconds: 4.5 },
      linkedInput('alpha', 1, 1),
      { ...linkedInput('clip', 2, 2, 'content', 'video'), sourceDurationSeconds: 7.25 },
    ];
    snapshot.nodes[0]!.data.resourceRefs = [reference('alpha', 1), reference('clip', 2, 'video')];
    const { body, record } = await captureVideo(snapshot);
    expect(body.metadata.input.media).toEqual([
      { type: 'reference_image', url: contentUrl('alpha', 1, 'image') },
      { type: 'reference_video', url: contentUrl('clip', 2, 'video') },
      { type: 'reference_video', url: contentUrl('clip', 1, 'video') },
    ]);
    expect(body.metadata.reference_video_durations).toEqual([7.25, 4.5]);
    expect(record.resources.map(({ assetId, assetVersion }) => [assetId, assetVersion])).toEqual([
      ['alpha', 1],
      ['clip', 2],
      ['clip', 1],
    ]);
  });

  it.each(['grok-imagine-video-1.5.1', 'MiniMax-H3', 'wan3.0-video'])(
    '%s 的首尾帧不受反向资源条顺序影响',
    async (model) => {
      const snapshot = snapshotFor('video');
      snapshot.modelAlias = model;
      snapshot.nodes[0]!.data.videoMode = 'first_last_frame';
      if (model === 'MiniMax-H3') snapshot.parameters = { duration: 5, resolution: '768P' };
      snapshot.inputs = [
        linkedInput('first', 1, 0, 'firstFrame'),
        linkedInput('last', 1, 1, 'lastFrame'),
      ];
      snapshot.nodes[0]!.data.resourceRefs = [reference('last', 1), reference('first', 1)];
      const before = structuredClone(snapshot);
      const { body, record } = await captureVideo(snapshot);
      if (model === 'grok-imagine-video-1.5.1') {
        expect(body.image).toBe(contentUrl('first', 1, 'image'));
        expect(body.last_frame).toBe(contentUrl('last', 1, 'image'));
      } else if (model === 'MiniMax-H3') {
        expect(body.metadata.content.slice(1)).toEqual([
          {
            type: 'image_url',
            role: 'first_frame',
            image_url: { url: contentUrl('first', 1, 'image') },
          },
          {
            type: 'image_url',
            role: 'last_frame',
            image_url: { url: contentUrl('last', 1, 'image') },
          },
        ]);
      } else {
        expect(body.metadata.input.media).toEqual([
          { type: 'first_frame', url: contentUrl('first', 1, 'image') },
          { type: 'last_frame', url: contentUrl('last', 1, 'image') },
        ]);
      }
      expect(record.resources.map(({ assetId, role }) => [assetId, role])).toEqual([
        ['first', 'firstFrame'],
        ['last', 'lastFrame'],
      ]);
      expect(snapshot).toEqual(before);
    },
  );
});

describe('最终视频请求素材清单', () => {
  it('参数覆盖首帧时不记录已被覆盖的节点身份', async () => {
    const snapshot = snapshotFor('video');
    snapshot.nodes[0]!.data.videoMode = 'first_frame';
    snapshot.inputs = [linkedInput('original', 3, 0, 'firstFrame')];
    snapshot.parameters = { image: 'https://assets.invalid/replacement?signature=private' };
    const { body, record } = await captureVideo(snapshot, 'legacy-v1');
    expect(body.image).toBe(snapshot.parameters.image);
    expect(record.resources).toEqual([{ mediaType: 'image', role: 'firstFrame', sortOrder: 0 }]);
    expect(record.sendStatus).toBe('pending');
    expect(JSON.stringify(record)).not.toContain('original');
    expect(JSON.stringify(record)).not.toContain('signature');
  });

  it('追加参数媒体保持实际顺序，同URL重复项不能复用已消费的素材身份', async () => {
    const snapshot = snapshotFor('video');
    snapshot.inputs = [linkedInput('alpha', 1, 0, 'style'), linkedInput('alpha', 2, 1)];
    snapshot.nodes[0]!.data.resourceRefs = [reference('alpha', 2), reference('alpha', 1)];
    snapshot.parameters = {
      reference_images: [
        { url: 'https://assets.invalid/extra', asset_id: 'alpha', name: 'fake-name' },
        { url: contentUrl('alpha', 2, 'image') },
      ],
    };
    const { body, record } = await captureVideo(snapshot);
    expect(body.reference_images).toHaveLength(4);
    expect(record.resources).toEqual([
      {
        assetId: 'alpha',
        assetVersion: 2,
        name: 'alpha',
        mediaType: 'image',
        role: 'referenceImage',
        sortOrder: 0,
      },
      {
        assetId: 'alpha',
        assetVersion: 1,
        name: 'alpha',
        mediaType: 'image',
        role: 'style',
        sortOrder: 1,
      },
      { mediaType: 'image', role: 'referenceImage', sortOrder: 2 },
      { mediaType: 'image', role: 'referenceImage', sortOrder: 3 },
    ]);
    expect(JSON.stringify(record)).not.toContain('fake-name');
    expect(JSON.stringify(record)).not.toContain('data:');
    expect(JSON.stringify(record)).not.toContain('https://');
  });

  it('普通帧字段与metadata混合媒体按最终请求体顺序记录', async () => {
    const snapshot = snapshotFor('video');
    snapshot.inputs = [
      linkedInput('first', 1, 0, 'firstFrame'),
      linkedInput('ref', 1, 1),
      linkedInput('clip', 2, 2, 'content', 'video'),
      linkedInput('sound', 3, 3, 'audioTrack', 'audio'),
    ];
    snapshot.parameters = {
      metadata: {
        content: [
          { type: 'image_url', image_url: { url: 'https://assets.invalid/extra-image' } },
          { type: 'video_url', video_url: { url: 'https://assets.invalid/extra-video' } },
        ],
      },
    };
    const { record } = await captureVideo(snapshot, 'legacy-v1');
    expect(
      record.resources.map(({ assetId, mediaType, role, sortOrder }) => [
        assetId,
        mediaType,
        role,
        sortOrder,
      ]),
    ).toEqual([
      ['first', 'image', 'firstFrame', 0],
      ['ref', 'image', 'referenceImage', 1],
      [undefined, 'image', 'referenceImage', 2],
      [undefined, 'video', 'content', 3],
      ['clip', 'video', 'content', 4],
      ['sound', 'audio', 'audioTrack', 5],
    ]);
  });

  it('参数覆盖Wan媒体数组后仅记录实际数组，不补造快照引用', async () => {
    const snapshot = snapshotFor('video');
    snapshot.modelAlias = 'wan3.0-video';
    snapshot.inputs = [
      linkedInput('original', 1, 0),
      linkedInput('clip', 1, 1, 'content', 'video'),
    ];
    snapshot.parameters = {
      metadata: {
        input: { media: [{ type: 'reference_image', url: 'https://assets.invalid/replacement' }] },
      },
    };
    const { body, record } = await captureVideo(snapshot);
    expect(body.metadata.input.media).toHaveLength(1);
    expect(record.resources).toEqual([
      { mediaType: 'image', role: 'referenceImage', sortOrder: 0 },
    ]);
    expect(JSON.stringify(record)).not.toContain('original');
    expect(JSON.stringify(record)).not.toContain('clip');
  });

  it.each(['asset', 'version'] as const)('同URL对应不同%s时不猜素材身份', async (difference) => {
    const snapshot = snapshotFor('video');
    snapshot.inputs = [
      linkedInput('alpha', 1, 0),
      linkedInput(difference === 'asset' ? 'beta' : 'alpha', difference === 'version' ? 2 : 1, 1),
    ];
    for (const input of snapshot.inputs)
      input.snapshot.data.contentUrl = 'https://assets.invalid/shared';
    const { record } = await captureVideo(snapshot);
    expect(record.resources).toEqual([
      { mediaType: 'image', role: 'referenceImage', sortOrder: 0 },
      { mediaType: 'image', role: 'referenceImage', sortOrder: 1 },
    ]);
  });

  it.each(['url', 'data-url', 'base64', 'credential', 'signature'] as const)(
    '素材清单不保存%s显示名或参数名称',
    async (kind) => {
      const snapshot = snapshotFor('video');
      const input = linkedInput('safe-asset', 2, 0);
      if (kind === 'signature')
        input.snapshot.data.contentUrl =
          'https://assets.invalid/image?X-Amz-Signature=private-signature';
      const value =
        kind === 'url'
          ? 'https://assets.invalid/private?signature=private-value'
          : kind === 'data-url'
            ? input.snapshot.data.contentUrl!
            : kind === 'base64'
              ? input.snapshot.data.contentUrl!.split(',')[1]!
              : kind === 'signature'
                ? 'private-signature'
                : 'test-placeholder';
      input.snapshot.data.label = value;
      snapshot.inputs = [input];
      snapshot.parameters = {
        reference_images: [{ url: 'https://assets.invalid/extra', name: value, asset_id: value }],
      };
      const { record } = await captureVideo(snapshot);
      expect(record.resources).toEqual([
        {
          assetId: 'safe-asset',
          assetVersion: 2,
          mediaType: 'image',
          role: 'referenceImage',
          sortOrder: 0,
        },
        { mediaType: 'image', role: 'referenceImage', sortOrder: 1 },
      ]);
      expect(JSON.stringify(record)).not.toContain(value);
    },
  );

  it('匹配输入中的不安全资产标识也不能进入记录', async () => {
    const snapshot = snapshotFor('video');
    const input = linkedInput('safe', 1, 0);
    input.sourceAssetId = 'https://assets.invalid/private?token=do-not-store';
    snapshot.inputs = [input];
    const { record } = await captureVideo(snapshot);
    expect(record.resources).toEqual([
      { name: 'safe', mediaType: 'image', role: 'referenceImage', sortOrder: 0 },
    ]);
    expect(JSON.stringify(record)).not.toContain('do-not-store');
  });

  it.each([400, 503, 'network'] as const)(
    '提交失败%s仍保留准备清单，Provider不伪称已发送',
    async (failure) => {
      const snapshot = snapshotFor('video');
      snapshot.inputs = [linkedInput('alpha', 4, 0)];
      const records: RequestPromptRecord[] = [];
      const events: string[] = [];
      const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => {
        events.push('fetch');
        if (failure === 'network') throw new Error('network unavailable');
        return new Response(JSON.stringify({ error: { message: 'rejected' } }), {
          status: failure,
        });
      });
      await expect(
        new NewApiVideoProvider({
          baseUrl: 'https://provider.invalid/v1',
          apiKey: 'synthetic',
          fetchImpl,
        }).execute({
          snapshot,
          runId: 'failed-request-record',
          onRequestPrompt: (record) => {
            records.push(record);
            events.push('record');
          },
          onProviderJob: () => {
            events.push('job');
          },
        }),
      ).rejects.toThrow();
      expect(events).toEqual(['record', 'job', 'fetch']);
      expect(records).toHaveLength(1);
      expect(records[0]!.sendStatus).toBe('pending');
      expect(records[0]!.resources).toEqual([
        {
          assetId: 'alpha',
          assetVersion: 4,
          name: 'alpha',
          mediaType: 'image',
          role: 'referenceImage',
          sortOrder: 0,
        },
      ]);
    },
  );
});

describe('旧别名不声明显式顺序', () => {
  it.each([undefined, 1])(
    '历史 connected:beta 别名（版本 %s）不改变图片 alpha、beta 输入顺序',
    async (assetVersion) => {
      const snapshot = snapshotFor('image');
      snapshot.inputs = [linkedInput('alpha', 1, 0), linkedInput('beta', 1, 1)];
      snapshot.nodes[0]!.data.resourceRefs = [
        { ...reference('beta', assetVersion), id: 'connected:beta', name: '旧别名' },
      ];
      const before = structuredClone(snapshot);
      const { files, record } = await captureImages(snapshot);
      expect(await Promise.all(files.map((file) => file.text()))).toEqual(['alpha@1', 'beta@1']);
      expect(record.resources.map(({ assetId }) => assetId)).toEqual(['alpha', 'beta']);
      expect(snapshot).toEqual(before);
    },
  );

  it.each(['legacy-v1', 'newapi-video-v1', 'newapi-unified-v1'] as const)(
    '%s 保留历史仅 connected:beta 别名的 alpha、beta 顺序',
    async (contract) => {
      const snapshot = snapshotFor('video');
      snapshot.inputs = [linkedInput('alpha', 1, 0), linkedInput('beta', 1, 1)];
      snapshot.nodes[0]!.data.resourceRefs = [
        { ...reference('beta', 1), id: 'connected:beta', name: '旧别名' },
      ];
      const before = structuredClone(snapshot);
      const { record } = await captureVideo(snapshot, contract);
      expect(record.resources.map(({ assetId }) => assetId)).toEqual(['alpha', 'beta']);
      expect(snapshot).toEqual(before);
    },
  );
});

describe('来源绑定只声明展示身份与顺序，不重写运行快照版本', () => {
  it.each([false, true])(
    '图片连线快照为 v3、refs 为 v1，是否已有冻结 mention：%s',
    async (hasMention) => {
      const snapshot = snapshotFor('image');
      snapshot.inputs = [linkedInput('alpha', 3, 0)];
      snapshot.nodes[0]!.data.resourceRefs = [
        {
          ...reference('alpha', 1),
          id: `ordered:connected:source:${encodeURIComponent(snapshot.inputs[0]!.nodeId)}:alpha`,
        },
      ];
      if (hasMention) addMentions(snapshot, [{ assetId: 'alpha', assetVersion: 1 }]);
      const before = structuredClone(snapshot);
      const { files, record } = await captureImages(snapshot);
      expect(await Promise.all(files.map((file) => file.text()))).toEqual(
        hasMention ? ['alpha@1', 'alpha@3'] : ['alpha@3'],
      );
      expect(record.resources.map(({ assetVersion }) => assetVersion)).toEqual(
        hasMention ? [1, 3] : [3],
      );
      expect(snapshot).toEqual(before);
    },
  );

  it.each([false, true])(
    '视频连线快照为 v3、refs 为 v1，是否已有冻结 mention：%s',
    async (hasMention) => {
      const snapshot = snapshotFor('video');
      snapshot.inputs = [linkedInput('alpha', 3, 0)];
      snapshot.nodes[0]!.data.resourceRefs = [
        {
          ...reference('alpha', 1),
          id: `ordered:connected:source:${encodeURIComponent(snapshot.inputs[0]!.nodeId)}:alpha`,
        },
      ];
      if (hasMention) addMentions(snapshot, [{ assetId: 'alpha', assetVersion: 1 }]);
      const before = structuredClone(snapshot);
      const { body, record } = await captureVideo(snapshot);
      expect(body.reference_images.map((item: { url: string }) => item.url)).toEqual(
        hasMention
          ? [contentUrl('alpha', 1, 'image'), contentUrl('alpha', 3, 'image')]
          : [contentUrl('alpha', 3, 'image')],
      );
      expect(record.resources.map(({ assetVersion }) => assetVersion)).toEqual(
        hasMention ? [1, 3] : [3],
      );
      expect(snapshot).toEqual(before);
    },
  );
});

describe('非参考数组边界', () => {
  it('Chat 的连线消息和正文提及保持原次序，不应用图片视频资源条顺序', async () => {
    const snapshot = snapshotFor('image');
    snapshot.modelAlias = 'chat-test';
    snapshot.nodes[0]!.type = 'text';
    snapshot.nodes[0]!.data.mediaType = 'text';
    snapshot.inputs = [linkedInput('beta', 1, 1, 'content'), linkedInput('alpha', 1, 0, 'content')];
    addMentions(snapshot, [
      { assetId: 'alpha', assetVersion: 1 },
      { assetId: 'alpha', assetVersion: 2 },
    ]);
    snapshot.nodes[0]!.data.resourceRefs = [
      reference('alpha', 2),
      reference('beta', 1),
      reference('alpha', 1),
    ];
    const before = structuredClone(snapshot);
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          choices: [{ message: { content: 'done' } }],
        }),
      ),
    );
    await new NewApiProvider({
      baseUrl: 'https://provider.invalid/v1',
      apiKey: 'test-placeholder',
      fetchImpl,
    }).execute({ snapshot, resolvedMentions: resolveProviderMentions(snapshot) });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const body = JSON.parse(String(fetchImpl.mock.calls[0]![1]!.body));
    expect(body.messages[0].content).toEqual([
      { type: 'text', text: 'Use ' },
      { type: 'image_url', image_url: { url: contentUrl('alpha', 1, 'image') } },
      { type: 'text', text: ' / ' },
      { type: 'image_url', image_url: { url: contentUrl('alpha', 2, 'image') } },
      { type: 'text', text: ' / ' },
    ]);
    expect(
      body.messages
        .slice(1)
        .map(
          (message: { content: { image_url: { url: string } }[] }) =>
            message.content[0]!.image_url.url,
        ),
    ).toEqual([contentUrl('alpha', 1, 'image'), contentUrl('beta', 1, 'image')]);
    expect(snapshot).toEqual(before);
  });
});
