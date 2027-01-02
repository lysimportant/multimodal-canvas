import { describe, expect, it } from 'vitest';

import {
  assetSchema,
  canonicalRunSnapshotJson,
  canTransitionRunStatus,
  canvasDocumentSchema,
  nodeModeSchema,
  isCanvasNodeEnabled,
  getEffectivePromptDocument,
  getExecutionPromptDocument,
  nodeResourceRefSchema,
  mediaTypes,
  nodeModes,
  portRoles,
  collectVideoInputSet,
  inferVideoOperation,
  precheckVideoGenerationInputs,
  resolveVideoCompletionAction,
  canvasNodeSchema,
  displayVideoMode,
  inferVideoModeFromRoles,
  isPortConnectionAllowed,
  targetPortRolesForNode,
  implementedVideoModes,
  isVideoUpscaleModel,
  videoFamilyForModel,
  videoImageRolesForMode,
  videoModeCapability,
  videoModes,
  unabsorbedVideoPromptMentions,
  videoInputRoleForPromptMention,
  videoModeForPromptMentions,
  promptDocumentSchema,
  renderPromptDocument,
  degradeInlinePromptMentions,
  mentionDisplayName,
  uniqueResourceDisplayName,
  defaultResourceDisplayName,
  runJobDataSchema,
  runSnapshotFingerprintMaterial,
  runSnapshotSchema,
  runExecutionBindingSchema,
  GLOBALSTORE_IMAGE_CONTRACT,
  GLOBALSTORE_VIDEO_CONTRACT,
  targetPortRolesForMediaType,
  imageEditCapability,
  imageEditSourceOf,
  isImageEditSourceNode,
  nodeHasEcho,
  renderRequestPromptText,
  requestPromptRecordSchema,
  requestPromptResourceSchema,
  REQUEST_PROMPT_SCHEMA_VERSION,
} from './index';

describe('video upscale model', () => {
  it('matches only the exact catalog ID', () => {
    expect(isVideoUpscaleModel('视频超分')).toBe(true);
    expect(isVideoUpscaleModel('视频超分-增强')).toBe(false);
    expect(isVideoUpscaleModel(' 视频超分 ')).toBe(false);
    expect(isVideoUpscaleModel()).toBe(false);
  });
});

describe('request prompt text contract', () => {
  it('preserves the complete positive and negative request text', () => {
    const text = `  ${'画'.repeat(200_001)}\n`;
    const negativeText = `  ${'雾'.repeat(20_001)}\n`;
    const record = {
      schemaVersion: REQUEST_PROMPT_SCHEMA_VERSION,
      runId: 'run-1',
      nodeId: 'node-1',
      attempt: 1,
      requestIdentity: 'POST /videos#1',
      provider: 'newapi',
      modelAlias: 'video-model',
      mediaType: 'video',
      format: 'plain',
      parts: [{ order: 0, text }],
      negativeText,
      resources: [],
      sendStatus: 'sent',
      createdAt: '2026-09-16T10:00:00.000Z',
    };

    const parsed = requestPromptRecordSchema.parse(record);
    expect(parsed).toEqual(record);
    expect(renderRequestPromptText(parsed)).toBe(text);
    expect(
      requestPromptRecordSchema.safeParse({ ...record, parts: [{ order: 0, text: 42 }] }).success,
    ).toBe(false);
    expect(requestPromptRecordSchema.safeParse({ ...record, negativeText: 42 }).success).toBe(
      false,
    );
  });
});

describe('request prompt resource contract', () => {
  it('GlobalStore 图片合同独立于 New API 权限且旧合同不注入 provider 默认值', () => {
    const image = {
      credentialId: 'fixture-credential',
      credentialVersion: 1,
      modelAlias: 'seedream-5.0',
      mediaType: 'image',
      provider: 'globalstore',
      contract: 'globalstore-model-center-image-v2',
    };
    expect(runExecutionBindingSchema.parse(image)).toEqual(image);
    expect(image.contract).toBe(GLOBALSTORE_IMAGE_CONTRACT);
    const video = { ...image, mediaType: 'video', contract: GLOBALSTORE_VIDEO_CONTRACT };
    expect(runExecutionBindingSchema.parse(video)).toEqual(video);
    expect(runExecutionBindingSchema.safeParse({ ...image, mediaType: 'video' }).success).toBe(
      false,
    );
    expect(runExecutionBindingSchema.safeParse({ ...video, mediaType: 'image' }).success).toBe(
      false,
    );
    expect(runExecutionBindingSchema.safeParse({ ...image, mediaType: 'audio' }).success).toBe(
      false,
    );
    expect(
      runExecutionBindingSchema.safeParse({ ...image, contract: 'openai-images' }).success,
    ).toBe(false);
    expect(runExecutionBindingSchema.safeParse({ ...image, provider: 'newapi' }).success).toBe(
      false,
    );
    const authority = {
      issuer: 'https://newapi.fixture.org',
      externalUserId: 'fixture-user',
      instanceId: 'fixture-instance',
      grantId: 'fixture-grant',
      tokenId: 'fixture-token',
      credentialRevision: '1',
      group: 'default',
      permissionRevision: '1',
      autoGroups: [],
    };
    expect(runExecutionBindingSchema.safeParse({ ...image, authority }).success).toBe(false);
    const { provider: _provider, ...legacy } = { ...image, authority, contract: 'openai-images' };
    expect(runExecutionBindingSchema.parse(legacy)).not.toHaveProperty('provider');
  });

  it('accepts a bounded frozen display name without making it an identity', () => {
    expect(
      requestPromptResourceSchema.parse({
        assetId: 'asset-1',
        assetVersion: 2,
        name: '替换人物',
        role: 'content',
        sortOrder: 0,
        mediaType: 'image',
      }).name,
    ).toBe('替换人物');
    expect(() =>
      requestPromptResourceSchema.parse({
        role: 'content',
        sortOrder: 0,
        name: 'x'.repeat(161),
      }),
    ).toThrow();
  });
});

describe('canvas protocol', () => {
  it('exposes the supported media, modes, and port roles', () => {
    expect(mediaTypes).toEqual(['text', 'image', 'audio', 'video']);
    expect(nodeModes).toEqual(['source', 'generate']);
    expect(portRoles).toContain('character');
    expect(portRoles).toContain('referenceImage');
    expect(targetPortRolesForMediaType('video')).toEqual(
      expect.arrayContaining([
        'prompt',
        'character',
        'referenceImage',
        'firstFrame',
        'lastFrame',
        'audioTrack',
      ]),
    );
  });

  it('把历史转换节点读成生成节点', () => {
    expect(nodeModeSchema.parse('transform')).toBe('generate');
    expect(nodeModeSchema.parse('generate')).toBe('generate');
  });

  describe('图片编辑语义', () => {
    const generateImageNode = (data: Record<string, unknown> = {}) => ({
      id: 'node_edit',
      type: 'image',
      position: { x: 0, y: 0 },
      data: { label: '修改图', mediaType: 'image', mode: 'generate', ...data },
    });

    it('校验版本化来源引用并在缺省时兼容旧画布', () => {
      expect(targetPortRolesForMediaType('image')).toContain('imageEdit');
      expect(targetPortRolesForMediaType('text')).not.toContain('imageEdit');
      expect(portRoles).toContain('imageEdit');

      const parsed = canvasNodeSchema.parse(
        generateImageNode({
          imageEditSource: {
            sourceNodeId: 'node_source',
            assetId: 'asset_1',
            version: 3,
            sourceKind: 'result',
          },
        }),
      );
      expect(parsed.data.imageEditSource).toEqual({
        sourceNodeId: 'node_source',
        assetId: 'asset_1',
        version: 3,
        sourceKind: 'result',
      });

      // 旧画布没有编辑字段时仍是普通图片生成节点。
      const legacy = canvasNodeSchema.parse(generateImageNode());
      expect(legacy.data.imageEditSource).toBeUndefined();
      expect(imageEditSourceOf(legacy.data)).toBeUndefined();
    });

    it('拒绝缺少来源身份或非法版本的编辑字段', () => {
      expect(
        canvasNodeSchema.safeParse(
          generateImageNode({ imageEditSource: { assetId: 'asset_1', version: 1 } }),
        ).success,
      ).toBe(false);
      expect(
        canvasNodeSchema.safeParse(
          generateImageNode({ imageEditSource: { sourceNodeId: 'a', assetId: 'b', version: 0 } }),
        ).success,
      ).toBe(false);
      expect(
        canvasNodeSchema.safeParse(
          generateImageNode({
            imageEditSource: { sourceNodeId: 'a', assetId: 'b', version: 1.5 },
          }),
        ).success,
      ).toBe(false);
      // 读取非法字段时不猜测语义，直接视为普通生成节点。
      expect(imageEditSourceOf({ imageEditSource: { assetId: 'x' } })).toBeUndefined();
    });

    it('只允许图片生成节点接收编辑原图，并保持单向输入', () => {
      const source = canvasNodeSchema.parse({
        id: 'node_source',
        type: 'image',
        position: { x: 0, y: 0 },
        data: { label: '原图', mediaType: 'image', mode: 'source', assetId: 'asset_1' },
      });
      const textSource = canvasNodeSchema.parse({
        id: 'node_text',
        type: 'text',
        position: { x: 0, y: 0 },
        data: { label: '文字', mediaType: 'text', mode: 'source' },
      });
      const editNode = canvasNodeSchema.parse(generateImageNode());

      expect(isPortConnectionAllowed(source, 'output:image', editNode, 'input:imageEdit')).toBe(
        true,
      );
      expect(isPortConnectionAllowed(textSource, 'output:text', editNode, 'input:imageEdit')).toBe(
        false,
      );

      const sourceTarget = canvasNodeSchema.parse({
        id: 'node_other',
        type: 'image',
        position: { x: 0, y: 0 },
        data: { label: '来源', mediaType: 'image', mode: 'source' },
      });
      expect(isPortConnectionAllowed(source, 'output:image', sourceTarget, 'input:imageEdit')).toBe(
        false,
      );
    });

    it('判断节点是否已有可修改的图片内容', () => {
      expect(
        isImageEditSourceNode({ data: { mediaType: 'image', assetId: 'a', contentUrl: '/c' } }),
      ).toBe(true);
      expect(
        isImageEditSourceNode({ data: { mediaType: 'image', resultAsset: { assetId: 'r' } } }),
      ).toBe(true);
      expect(isImageEditSourceNode({ data: { mediaType: 'image' } })).toBe(false);
      expect(
        isImageEditSourceNode({ data: { mediaType: 'video', assetId: 'a', contentUrl: '/c' } }),
      ).toBe(false);
    });

    it('判断任意媒体类型节点是否已有回显', () => {
      expect(nodeHasEcho({ mediaType: 'text', resultAsset: { assetId: 't' } })).toBe(true);
      expect(nodeHasEcho({ data: { mediaType: 'audio', assetId: 'a', contentUrl: '/c' } })).toBe(
        true,
      );
      expect(nodeHasEcho({ mediaType: 'video' })).toBe(false);
      expect(nodeHasEcho({ assetId: 'a' })).toBe(false);
    });

    it('区分图片编辑能力未知、明确禁用和正向限制', () => {
      expect(imageEditCapability(undefined)).toEqual({ declared: false });
      expect(imageEditCapability({ capabilities: {} })).toEqual({ declared: false });
      expect(imageEditCapability({ capabilities: { imageEdit: false } })).toEqual({
        declared: false,
        unsupported: true,
      });
      expect(imageEditCapability({ capabilities: { imageEdit: { supported: false } } })).toEqual({
        declared: false,
        unsupported: true,
      });
      expect(
        imageEditCapability({ capabilities: { supportsImageEdit: { supports: false } } }),
      ).toEqual({
        declared: false,
        unsupported: true,
      });
      expect(imageEditCapability({ capabilities: { imageEdit: {} } })).toEqual({ declared: false });
      expect(imageEditCapability({ capabilities: { image_edit: true } })).toEqual({
        declared: true,
      });
      expect(
        imageEditCapability({
          capabilities: {
            imageEdit: {
              supported: true,
              mimeTypes: ['image/png', 'image/jpeg'],
              sizes: ['1024x1024'],
              parameters: ['size', 'quality'],
            },
          },
        }),
      ).toEqual({
        declared: true,
        mimeTypes: ['image/png', 'image/jpeg'],
        sizes: ['1024x1024'],
        parameters: ['size', 'quality'],
      });
    });
  });

  it('validates a minimal canvas document', () => {
    const document = canvasDocumentSchema.parse({
      revision: 0,
      nodes: [
        {
          id: 'node_text',
          type: 'text',
          position: { x: 0, y: 0 },
          data: { label: 'Prompt', mediaType: 'text', mode: 'source' },
        },
      ],
      edges: [],
    });

    expect(document.nodes).toHaveLength(1);
    // Legacy documents omit the new controls and retain their implicit defaults.
    expect(document.nodes[0].data.enabled).toBeUndefined();
    expect(document.nodes[0].width).toBeUndefined();
    expect(isCanvasNodeEnabled(document.nodes[0])).toBe(true);
  });

  it('accepts enabled state and user-resizable node dimensions', () => {
    const document = canvasDocumentSchema.parse({
      revision: 0,
      nodes: [
        {
          id: 'node_image',
          type: 'image',
          position: { x: 0, y: 0 },
          width: 320,
          height: 240,
          data: { label: 'Image', mediaType: 'image', mode: 'generate', enabled: false },
        },
      ],
      edges: [],
    });

    expect(document.nodes[0]).toMatchObject({ width: 320, height: 240 });
    expect(document.nodes[0].data.enabled).toBe(false);
    expect(isCanvasNodeEnabled(document.nodes[0])).toBe(false);
  });

  it('preserves manual output identity without changing the generation mode', () => {
    const document = canvasDocumentSchema.parse({
      revision: 2,
      nodes: [
        {
          id: 'manual',
          type: 'text',
          position: { x: 0, y: 0 },
          data: {
            label: 'Manual text',
            mediaType: 'text',
            mode: 'generate',
            manualOutput: true,
            manualOutputRunId: 'run_explicit',
            assetId: 'asset_manual',
            contentUrl: '/v1/assets/asset_manual/content',
            mimeType: 'text/plain',
          },
        },
      ],
      edges: [],
    });
    expect(document.nodes[0].data).toMatchObject({
      mode: 'generate',
      manualOutput: true,
      manualOutputRunId: 'run_explicit',
      assetId: 'asset_manual',
    });
  });

  it('rejects non-positive or unreasonably large node dimensions', () => {
    const base = {
      revision: 0,
      nodes: [
        {
          id: 'node_image',
          type: 'image' as const,
          position: { x: 0, y: 0 },
          data: { label: 'Image', mediaType: 'image' as const, mode: 'generate' as const },
        },
      ],
      edges: [],
    };

    expect(
      canvasDocumentSchema.safeParse({ ...base, nodes: [{ ...base.nodes[0], width: 0 }] }).success,
    ).toBe(false);
    expect(
      canvasDocumentSchema.safeParse({ ...base, nodes: [{ ...base.nodes[0], height: 10_001 }] })
        .success,
    ).toBe(false);
  });

  it('accepts node prompt, inference strength, and credential-bound model settings', () => {
    const document = canvasDocumentSchema.parse({
      revision: 0,
      nodes: [
        {
          id: 'node_image',
          type: 'image',
          position: { x: 0, y: 0 },
          data: {
            label: 'Image',
            mediaType: 'image',
            mode: 'generate',
            prompt: 'A quiet mountain lake at dawn',
            inferenceStrength: 'high',
            modelAlias: 'image-studio-v2',
            credentialId: 'credential-image',
          },
        },
      ],
      edges: [],
    });

    expect(document.nodes[0].data.prompt).toBe('A quiet mountain lake at dawn');
    expect(document.nodes[0].data.inferenceStrength).toBe('high');
    expect(document.nodes[0].data.modelAlias).toBe('image-studio-v2');
    expect(document.nodes[0].data.credentialId).toBe('credential-image');
  });

  it('preserves optional node prompt and inference strength settings', () => {
    const node = canvasDocumentSchema.parse({
      revision: 0,
      nodes: [
        {
          id: 'node_image',
          type: 'image',
          position: { x: 0, y: 0 },
          data: {
            label: 'Generate',
            mediaType: 'image',
            mode: 'generate',
            prompt: '  A cinematic portrait  ',
            inferenceStrength: 'high',
          },
        },
      ],
      edges: [],
    }).nodes[0];

    expect(node.data.prompt).toBe('A cinematic portrait');
    expect(node.data.inferenceStrength).toBe('high');
  });

  it('preserves optional media generation parameters on image and video nodes', () => {
    const document = canvasDocumentSchema.parse({
      revision: 0,
      nodes: [
        {
          id: 'node_image',
          type: 'image',
          position: { x: 0, y: 0 },
          data: {
            label: 'Image',
            mediaType: 'image',
            mode: 'generate',
            parameters: { size: '1536x1024', quality: 'high' },
          },
        },
        {
          id: 'node_video',
          type: 'video',
          position: { x: 100, y: 0 },
          data: {
            label: 'Video',
            mediaType: 'video',
            mode: 'generate',
            parameters: { resolution: '1080p', quality: 'high', duration: 8 },
          },
        },
      ],
      edges: [],
    });

    expect(document.nodes[0].data.parameters).toMatchObject({ size: '1536x1024', quality: 'high' });
    expect(document.nodes[1].data.parameters).toMatchObject({ resolution: '1080p', duration: 8 });
  });

  it('accepts a long legacy node prompt and still rejects a non-string prompt', () => {
    const prompt = `${'场'.repeat(20_001)}\n景`;
    const node = {
      id: 'node_image',
      type: 'image',
      position: { x: 0, y: 0 },
      data: { label: 'Generate', mediaType: 'image', mode: 'generate', prompt },
    };
    const document = canvasDocumentSchema.parse({
      revision: 0,
      nodes: [node],
      edges: [],
    });
    expect(document.nodes[0].data.prompt).toBe(prompt);
    expect(renderPromptDocument(getEffectivePromptDocument(document.nodes[0].data))).toBe(prompt);
    expect(
      canvasNodeSchema.safeParse({ ...node, data: { ...node.data, prompt: 42 } }).success,
    ).toBe(false);
  });

  it('accepts dynamic inference strength and rejects empty values', () => {
    const dynamicStrength = canvasDocumentSchema.safeParse({
      revision: 0,
      nodes: [
        {
          id: 'node_image',
          type: 'image',
          position: { x: 0, y: 0 },
          data: {
            label: 'Generate',
            mediaType: 'image',
            mode: 'generate',
            inferenceStrength: 'xhigh',
          },
        },
      ],
      edges: [],
    });
    const invalidStrength = canvasDocumentSchema.safeParse({
      revision: 0,
      nodes: [
        {
          id: 'node_image',
          type: 'image',
          position: { x: 0, y: 0 },
          data: {
            label: 'Generate',
            mediaType: 'image',
            mode: 'generate',
            inferenceStrength: '   ',
          },
        },
      ],
      edges: [],
    });

    expect(dynamicStrength.success).toBe(true);
    expect(invalidStrength.success).toBe(false);
  });

  it('validates versioned prompt documents and preserves mention order and bindings', () => {
    const document = promptDocumentSchema.parse({
      version: 1,
      blocks: [
        { type: 'text', text: '把 ' },
        {
          type: 'mention',
          mentionId: 'mention-product',
          assetId: 'asset-product',
          label: '产品图',
          mediaType: 'image',
          binding: { entityName: '产品', semanticRole: 'style', scope: 'node', future: 'keep' },
        },
        { type: 'text', text: ' 放在场景中' },
      ],
    });

    expect(renderPromptDocument(document)).toBe('把 产品 放在场景中');
    expect(mentionDisplayName({ label: 'hero.png', entityName: '满穗' })).toBe('满穗');
    expect(uniqueResourceDisplayName('满穗.png', ['满穗'])).toBe('满穗2');
    expect(defaultResourceDisplayName('满穗.png')).toBe('满穗');
    expect(defaultResourceDisplayName('2.mp4')).toBe('2.mp4');
    expect(defaultResourceDisplayName('3.txt')).toBe('3.txt');
    expect(defaultResourceDisplayName('12.png')).toBe('12.png');
    expect(defaultResourceDisplayName('hero.png')).toBe('hero');
    expect(document.blocks[1]).toMatchObject({
      type: 'mention',
      mentionId: 'mention-product',
      binding: { entityName: '产品', future: 'keep' },
    });
  });

  it('renders inline mentions as atoms without adding their display names', () => {
    const document = promptDocumentSchema.parse({
      version: 1,
      blocks: [
        { type: 'text', text: '先说 ' },
        {
          type: 'mention',
          mentionId: 'inline-reference',
          assetId: 'asset-inline',
          label: '角色.png',
          mediaType: 'image',
          inline: true,
        },
        { type: 'text', text: ' 再说' },
      ],
    });

    expect(renderPromptDocument(document)).toBe('先说  再说');
    expect(document.blocks[1]).toMatchObject({ inline: true });
  });

  it('degrades inline media mentions to plain text when the model capability is undeclared', () => {
    const document = promptDocumentSchema.parse({
      version: 1,
      blocks: [
        { type: 'text', text: '女子' },
        {
          type: 'mention',
          mentionId: 'inline-reference',
          assetId: 'asset-inline',
          label: '6.png',
          mediaType: 'image',
          inline: true,
        },
        { type: 'text', text: '跳舞' },
        {
          type: 'mention',
          mentionId: 'pool-reference',
          assetId: 'asset-pool',
          label: '场景',
          mediaType: 'image',
        },
        {
          type: 'mention',
          mentionId: 'silent-reference',
          assetId: 'asset-silent',
          label: '静默',
          mediaType: 'video',
          inline: true,
          executionOnly: true,
        },
      ],
    });

    const degraded = degradeInlinePromptMentions(document);
    expect(degraded.blocks).toMatchObject([
      { type: 'text', text: '女子' },
      { type: 'text', text: '@6.png' },
      { type: 'text', text: '跳舞' },
      { type: 'mention', mentionId: 'pool-reference' },
      { type: 'mention', mentionId: 'silent-reference' },
    ]);
    // 退化只影响提交渲染：原文档保持不变，资源条/连线仍持有冻结身份。
    expect(renderPromptDocument(degraded)).toBe('女子@6.png跳舞场景');
    expect(document.blocks[1]).toMatchObject({ type: 'mention' });
  });

  it('projects attached resource refs in stable order and deduplicates exact identities', () => {
    const source = {
      version: 1 as const,
      blocks: [
        { type: 'text' as const, text: '说明' },
        {
          type: 'mention' as const,
          mentionId: 'existing',
          assetId: 'asset-existing',
          assetVersion: 2,
          label: '已有',
          mediaType: 'image' as const,
        },
      ],
    };
    const projected = getExecutionPromptDocument({
      promptDocument: source,
      resourceRefs: [
        {
          id: 'first',
          assetId: 'asset-first',
          assetVersion: 3,
          mediaType: 'image',
          name: '第一份',
          attached: true,
        },
        {
          id: 'existing-ref',
          assetId: 'asset-existing',
          assetVersion: 2,
          mediaType: 'image',
          name: '重复已有',
          attached: true,
        },
        {
          id: 'first-duplicate',
          assetId: 'asset-first',
          assetVersion: 3,
          mediaType: 'image',
          name: '重复第一份',
          attached: true,
        },
        {
          id: 'second',
          assetId: 'asset-second',
          mediaType: 'text',
          name: '第二份',
          attached: true,
        },
      ],
    });

    expect(
      projected?.blocks.map((block) => (block.type === 'mention' ? block.mentionId : block.text)),
    ).toEqual(['说明', 'existing', 'attached_0', 'attached_3']);
    expect(projected?.blocks.filter((block) => block.type === 'mention')).toEqual([
      expect.objectContaining({
        mentionId: 'existing',
        assetId: 'asset-existing',
        assetVersion: 2,
      }),
      expect.objectContaining({
        mentionId: 'attached_0',
        assetId: 'asset-first',
        assetVersion: 3,
        inline: true,
        entityName: '第一份',
      }),
      expect.objectContaining({
        mentionId: 'attached_3',
        assetId: 'asset-second',
        inline: true,
      }),
    ]);
    // 旧资料缺少 attached 标记时仍只是元数据，不自动增加执行输入。
    expect(
      getExecutionPromptDocument({
        promptDocument: source,
        resourceRefs: [
          {
            id: 'legacy',
            assetId: 'asset-legacy',
            mediaType: 'image',
            name: '旧资料',
          },
        ],
      }),
    ).toBe(source);
  });

  it('creates a document from legacy prompt text only when an attached ref needs projection', () => {
    const projected = getExecutionPromptDocument({
      prompt: '保留这段文字',
      resourceRefs: [
        {
          id: 'attached',
          assetId: 'asset-attached',
          mediaType: 'image',
          name: '参考图',
          attached: true,
        },
      ],
    });
    expect(projected).toEqual({
      version: 1,
      blocks: [
        { type: 'text', text: '保留这段文字' },
        expect.objectContaining({
          type: 'mention',
          mentionId: 'attached_0',
          assetId: 'asset-attached',
          inline: true,
        }),
      ],
    });
  });

  it('preserves firstFrame and lastFrame roles on attached resource refs even for the same asset version', () => {
    expect(
      nodeResourceRefSchema.parse({
        id: 'frame-first',
        assetId: 'asset-loop',
        assetVersion: 2,
        mediaType: 'image',
        name: '循环帧',
        attached: true,
        role: 'firstFrame',
      }),
    ).toMatchObject({ role: 'firstFrame' });

    const projected = getExecutionPromptDocument({
      prompt: '无缝循环镜头',
      resourceRefs: [
        {
          id: 'frame-first',
          assetId: 'asset-loop',
          assetVersion: 2,
          mediaType: 'image',
          name: '循环帧',
          attached: true,
          role: 'firstFrame',
        },
        {
          id: 'frame-last',
          assetId: 'asset-loop',
          assetVersion: 2,
          mediaType: 'image',
          name: '循环帧',
          attached: true,
          role: 'lastFrame',
        },
      ],
    });
    expect(projected?.blocks).toEqual([
      { type: 'text', text: '无缝循环镜头' },
      expect.objectContaining({
        type: 'mention',
        mentionId: 'attached_0',
        assetId: 'asset-loop',
        assetVersion: 2,
        semanticRole: 'firstFrame',
        executionOnly: true,
      }),
      expect.objectContaining({
        type: 'mention',
        mentionId: 'attached_1',
        assetId: 'asset-loop',
        assetVersion: 2,
        semanticRole: 'lastFrame',
        executionOnly: true,
      }),
    ]);
  });

  it('preserves long text within and across document blocks', () => {
    const first = `  ${'日'.repeat(11_000)}\n`;
    const second = `  ${'夜'.repeat(11_000)}  `;
    const text = first + second;
    const blockLayouts = [
      [{ type: 'text', text }],
      [
        { type: 'text', text: first },
        { type: 'text', text: second },
      ],
    ];
    for (const blocks of blockLayouts) {
      const document = { version: 1, blocks };
      const parsed = promptDocumentSchema.parse(document);
      expect(parsed).toEqual(document);
      expect(renderPromptDocument(parsed)).toBe(text);
    }
  });

  it('rejects empty documents, duplicate mention ids, and invalid block fields', () => {
    const base = { version: 1 as const, blocks: [{ type: 'text' as const, text: '' }] };
    expect(promptDocumentSchema.safeParse({ ...base, blocks: [] }).success).toBe(false);
    expect(
      promptDocumentSchema.safeParse({ ...base, blocks: [{ type: 'text', text: 42 }] }).success,
    ).toBe(false);
    expect(
      promptDocumentSchema.safeParse({
        version: 1,
        blocks: [
          { type: 'mention', mentionId: 'same', assetId: 'a', label: 'A', mediaType: 'image' },
          { type: 'mention', mentionId: 'same', assetId: 'b', label: 'B', mediaType: 'audio' },
        ],
      }).success,
    ).toBe(false);
    expect(
      promptDocumentSchema.safeParse({
        version: 1,
        blocks: [{ type: 'mention', mentionId: 'm', assetId: '', label: 'A', mediaType: 'image' }],
      }).success,
    ).toBe(false);
    expect(
      promptDocumentSchema.safeParse({
        version: 1,
        blocks: [{ type: 'mention', mentionId: 'm', assetId: 'a', label: 'A', mediaType: 'model' }],
      }).success,
    ).toBe(false);
    expect(
      promptDocumentSchema.safeParse({
        version: 1,
        blocks: [
          {
            type: 'mention',
            mentionId: 'placeholder-reason-only',
            assetId: 'asset-a',
            label: 'A',
            mediaType: 'image',
            placeholderReason: 'not_found',
          },
        ],
      }).success,
    ).toBe(false);
  });

  it('strips provider-only fields while retaining safe forward-compatible binding fields', () => {
    const parsed = promptDocumentSchema.parse({
      version: 1,
      blocks: [
        {
          type: 'mention',
          mentionId: 'm-safe',
          assetId: 'asset-a',
          label: 'A',
          mediaType: 'image',
          contentUrl: 'https://signed.example/a?signature=secret',
          apiKey: 'must-not-persist',
          localPath: 'C:\\private\\a.png',
          binding: {
            entityName: '角色',
            futureRole: 'appearance',
            apiKey: 'binding-secret',
            contentUrl: 'https://signed.example.invalid/binding',
            localPath: 'C:\\private\\binding.png',
          },
        },
      ],
      apiKey: 'document-secret',
    });

    const mention = parsed.blocks[0];
    expect(mention).not.toHaveProperty('contentUrl');
    expect(mention).not.toHaveProperty('apiKey');
    expect(mention).not.toHaveProperty('localPath');
    expect(parsed).not.toHaveProperty('apiKey');
    expect(mention).toMatchObject({
      type: 'mention',
      binding: { entityName: '角色', futureRole: 'appearance' },
    });
    if (mention.type === 'mention') {
      expect(mention.binding).not.toHaveProperty('apiKey');
      expect(mention.binding).not.toHaveProperty('contentUrl');
      expect(mention.binding).not.toHaveProperty('localPath');
    }
  });

  it('uses promptDocument before the legacy prompt and adapts legacy prompts', () => {
    const document = { version: 1 as const, blocks: [{ type: 'text' as const, text: 'new text' }] };
    expect(getEffectivePromptDocument({ prompt: 'old text', promptDocument: document })).toEqual(
      document,
    );
    expect(getEffectivePromptDocument({ prompt: 'old text' })).toEqual({
      version: 1,
      blocks: [{ type: 'text', text: 'old text' }],
    });
  });

  it('validates an uploaded asset reference', () => {
    const asset = assetSchema.parse({
      id: 'asset_image',
      name: 'reference.png',
      mediaType: 'image',
      mimeType: 'image/png',
      sizeBytes: 128,
      latestVersion: 3,
      status: 'ready',
      contentUrl: '/v1/assets/asset_image/content',
    });

    expect(asset.mediaType).toBe('image');
    expect(asset.latestVersion).toBe(3);
  });

  it('accepts compatible reference inputs and rejects cycles', () => {
    const valid = canvasDocumentSchema.safeParse({
      revision: 0,
      nodes: [
        {
          id: 'node_prompt',
          type: 'text',
          position: { x: 0, y: 0 },
          data: { label: 'Prompt', mediaType: 'text', mode: 'source' },
        },
        {
          id: 'node_image',
          type: 'image',
          position: { x: 200, y: 0 },
          data: { label: 'Image', mediaType: 'image', mode: 'generate' },
        },
      ],
      edges: [
        {
          id: 'edge_prompt',
          sourceNodeId: 'node_prompt',
          sourceHandle: 'output:text',
          targetNodeId: 'node_image',
          targetHandle: 'input:prompt',
          order: 0,
        },
      ],
    });
    expect(valid.success).toBe(true);

    const cyclic = canvasDocumentSchema.safeParse({
      revision: 0,
      nodes: [
        {
          id: 'node_a',
          type: 'text',
          position: { x: 0, y: 0 },
          data: { label: 'A', mediaType: 'text', mode: 'source' },
        },
        {
          id: 'node_b',
          type: 'text',
          position: { x: 200, y: 0 },
          data: { label: 'B', mediaType: 'text', mode: 'transform' },
        },
      ],
      edges: [
        {
          id: 'edge_ab',
          sourceNodeId: 'node_a',
          sourceHandle: 'output:text',
          targetNodeId: 'node_b',
          targetHandle: 'input:content',
          order: 0,
        },
        {
          id: 'edge_ba',
          sourceNodeId: 'node_b',
          sourceHandle: 'output:text',
          targetNodeId: 'node_a',
          targetHandle: 'input:content',
          order: 0,
        },
      ],
    });
    expect(cyclic.success).toBe(false);
    if (!cyclic.success)
      expect(cyclic.error.issues).toContainEqual(
        expect.objectContaining({ message: 'canvas graph must be acyclic' }),
      );
  });

  it('rejects incompatible reference inputs', () => {
    const result = canvasDocumentSchema.safeParse({
      revision: 0,
      nodes: [
        {
          id: 'node_audio',
          type: 'audio',
          position: { x: 0, y: 0 },
          data: { label: 'Audio', mediaType: 'audio', mode: 'source' },
        },
        {
          id: 'node_image',
          type: 'image',
          position: { x: 200, y: 0 },
          data: { label: 'Image', mediaType: 'image', mode: 'generate' },
        },
      ],
      edges: [
        {
          id: 'edge_audio_style',
          sourceNodeId: 'node_audio',
          sourceHandle: 'output:audio',
          targetNodeId: 'node_image',
          targetHandle: 'input:style',
          order: 0,
        },
      ],
    });

    expect(result.success).toBe(false);
  });

  it('rejects connections into source nodes', () => {
    const result = canvasDocumentSchema.safeParse({
      revision: 0,
      nodes: [
        {
          id: 'node_prompt',
          type: 'text',
          position: { x: 0, y: 0 },
          data: { label: 'Prompt', mediaType: 'text', mode: 'source' },
        },
        {
          id: 'node_source_image',
          type: 'image',
          position: { x: 200, y: 0 },
          data: { label: 'Reference', mediaType: 'image', mode: 'source' },
        },
      ],
      edges: [
        {
          id: 'edge_invalid_target',
          sourceNodeId: 'node_prompt',
          sourceHandle: 'output:text',
          targetNodeId: 'node_source_image',
          targetHandle: 'input:content',
          order: 0,
        },
      ],
    });

    expect(result.success).toBe(false);
  });

  it('validates an immutable run snapshot and its status transitions', () => {
    const snapshot = runSnapshotSchema.parse({
      projectId: 'project_1',
      canvasRevision: 3,
      targetNodeId: 'node_image',
      modelAlias: 'mock-image',
      parameters: {},
      submittedAt: '2026-08-24T00:00:00.000Z',
      nodes: [
        {
          id: 'node_prompt',
          type: 'text',
          position: { x: 0, y: 0 },
          data: { label: 'Prompt', mediaType: 'text', mode: 'source' },
        },
        {
          id: 'node_image',
          type: 'image',
          position: { x: 200, y: 0 },
          data: { label: 'Generate', mediaType: 'image', mode: 'generate' },
        },
      ],
      edges: [
        {
          id: 'edge_prompt',
          sourceNodeId: 'node_prompt',
          sourceHandle: 'output:text',
          targetNodeId: 'node_image',
          targetHandle: 'input:prompt',
          order: 0,
        },
      ],
      inputs: [
        {
          nodeId: 'node_prompt',
          role: 'prompt',
          sortOrder: 0,
          sourceDurationSeconds: 3.5,
          snapshot: {
            id: 'node_prompt',
            type: 'text',
            position: { x: 0, y: 0 },
            data: { label: 'Prompt', mediaType: 'text', mode: 'source' },
          },
        },
      ],
    });

    expect(snapshot.canvasRevision).toBe(3);
    expect(snapshot.inputs[0]?.sourceDurationSeconds).toBe(3.5);
    for (const sourceDurationSeconds of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(
        runSnapshotSchema.safeParse({
          ...snapshot,
          inputs: [{ ...snapshot.inputs[0], sourceDurationSeconds }],
        }).success,
      ).toBe(false);
    }
    expect(
      runSnapshotSchema.parse({
        ...snapshot,
        nodeImageEditCapabilities: { node_image: { declared: true, mimeTypes: ['image/png'] } },
      }).nodeImageEditCapabilities,
    ).toEqual({
      node_image: { declared: true, mimeTypes: ['image/png'] },
    });
    for (const nodeId of ['node_missing', 'node_prompt']) {
      expect(
        runSnapshotSchema.safeParse({
          ...snapshot,
          nodeImageEditCapabilities: { [nodeId]: { declared: true } },
        }).success,
      ).toBe(false);
    }
    expect(canTransitionRunStatus('queued', 'preparing')).toBe(true);
    expect(canTransitionRunStatus('processing', 'archiving')).toBe(true);
    expect(canTransitionRunStatus('archiving', 'succeeded')).toBe(true);
    expect(canTransitionRunStatus('archiving', 'processing')).toBe(true);
    expect(canTransitionRunStatus('succeeded', 'running')).toBe(false);
  });

  it('validates frozen prompt mentions against snapshot nodes and uniqueness', () => {
    const base = {
      projectId: 'project_frozen_mentions',
      canvasRevision: 1,
      targetNodeId: 'node_image',
      modelAlias: 'mock-image',
      parameters: {},
      submittedAt: '2026-08-24T00:00:00.000Z',
      nodes: [
        {
          id: 'node_image' as const,
          type: 'image' as const,
          position: { x: 0, y: 0 },
          data: {
            label: 'Image',
            mediaType: 'image' as const,
            mode: 'generate' as const,
          },
        },
      ],
      edges: [],
      inputs: [],
    };
    const frozen = runSnapshotSchema.parse({
      ...base,
      promptMentions: [
        {
          nodeId: 'node_image',
          mentionId: 'm-1',
          assetId: 'asset-image',
          assetVersion: 2,
          mediaType: 'image',
          durationSeconds: 4.25,
          label: '产品图',
          blockOrder: 1,
          binding: { entityName: '产品', semanticRole: 'appearance' },
        },
        {
          nodeId: 'node_image',
          mentionId: 'm-2',
          assetId: 'asset-image',
          assetVersion: 2,
          mediaType: 'image',
          label: '产品图',
          blockOrder: 3,
        },
      ],
    });
    expect(frozen.promptMentions?.map((mention) => mention.mentionId)).toEqual(['m-1', 'm-2']);
    expect(frozen.promptMentions?.[0]?.durationSeconds).toBe(4.25);
    for (const durationSeconds of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(
        runSnapshotSchema.safeParse({
          ...base,
          promptMentions: [{ ...frozen.promptMentions![0], durationSeconds }],
        }).success,
      ).toBe(false);
    }
    expect(
      runSnapshotSchema.safeParse({
        ...base,
        promptMentions: [
          { ...frozen.promptMentions![0], mentionId: 'duplicate' },
          { ...frozen.promptMentions![1], mentionId: 'duplicate' },
        ],
      }).success,
    ).toBe(false);
    expect(
      runSnapshotSchema.safeParse({
        ...base,
        promptMentions: [{ ...frozen.promptMentions![0], nodeId: 'missing-node' }],
      }).success,
    ).toBe(false);
    expect(
      runSnapshotSchema.safeParse({
        ...base,
        promptMentions: [
          { ...frozen.promptMentions![0], mentionId: 'm-order-a', blockOrder: 3 },
          { ...frozen.promptMentions![1], mentionId: 'm-order-b', blockOrder: 1 },
        ],
      }).success,
    ).toBe(false);
  });

  it('canonicalizes run identity independently of timestamp and object key order', () => {
    const base = runSnapshotSchema.parse({
      projectId: 'project_1',
      canvasRevision: 3,
      targetNodeId: 'node_image',
      modelAlias: 'mock-image',
      parameters: {
        nested: { first: 'one', second: 'two' },
        list: ['first', 'second'],
      },
      submittedAt: '2026-08-24T00:00:00.000Z',
      nodes: [
        {
          id: 'node_image',
          type: 'image',
          position: { x: 0, y: 0 },
          data: { label: 'Generate', mediaType: 'image', mode: 'generate' },
        },
      ],
      edges: [],
      inputs: [],
    });
    const equivalent = runSnapshotSchema.parse({
      ...base,
      submittedAt: '2026-08-24T00:01:00.000Z',
      parameters: {
        list: ['first', 'second'],
        nested: { second: 'two', first: 'one' },
      },
    });
    const changed = runSnapshotSchema.parse({
      ...equivalent,
      parameters: {
        ...equivalent.parameters,
        list: ['second', 'first'],
      },
    });

    expect(canonicalRunSnapshotJson(equivalent)).toBe(canonicalRunSnapshotJson(base));
    expect(canonicalRunSnapshotJson(changed)).not.toBe(canonicalRunSnapshotJson(base));
    expect(runSnapshotFingerprintMaterial(equivalent)).toBe(
      `multimodal-canvas:run-snapshot:v2:${canonicalRunSnapshotJson(base)}`,
    );
  });

  it('preserves whether node credential references were omitted or explicitly provided', () => {
    const base = {
      projectId: 'project_1',
      canvasRevision: 3,
      targetNodeId: 'node_image',
      modelAlias: 'mock-image',
      credentialId: 'credential-image',
      credentialVersion: 2,
      parameters: {},
      submittedAt: '2026-08-24T00:00:00.000Z',
      nodes: [
        {
          id: 'node_image',
          type: 'image' as const,
          position: { x: 0, y: 0 },
          data: { label: 'Generate', mediaType: 'image' as const, mode: 'generate' as const },
        },
      ],
      edges: [],
      inputs: [],
    };

    const legacySnapshot = runSnapshotSchema.parse(base);
    const emptyMappedSnapshot = runSnapshotSchema.parse({
      ...base,
      nodeCredentialReferences: {},
    });
    const mappedSnapshot = runSnapshotSchema.parse({
      ...base,
      nodeCredentialReferences: {
        node_image: { credentialId: 'credential-image', credentialVersion: 2 },
      },
    });

    expect(legacySnapshot.nodeCredentialReferences).toBeUndefined();
    expect(emptyMappedSnapshot.nodeCredentialReferences).toEqual({});
    expect(mappedSnapshot.nodeCredentialReferences).toEqual({
      node_image: { credentialId: 'credential-image', credentialVersion: 2 },
    });
  });

  it('defaults a queued job to an active cancellation flag of false', () => {
    const result = runJobDataSchema.parse({
      runId: 'run_1',
      snapshot: {
        projectId: 'project_1',
        canvasRevision: 0,
        targetNodeId: 'node_image',
        modelAlias: 'mock-image',
        parameters: {},
        submittedAt: '2026-08-24T00:00:00.000Z',
        nodes: [
          {
            id: 'node_image',
            type: 'image',
            position: { x: 0, y: 0 },
            data: { label: 'Generate', mediaType: 'image', mode: 'generate' },
          },
        ],
        edges: [],
        inputs: [],
      },
      attempt: 1,
    });

    expect(result.cancelRequested).toBe(false);
    expect(result.provider).toBe('mock');
  });

  it('revalidates graph integrity and input references at the run boundary', () => {
    const base = {
      projectId: 'project_1',
      canvasRevision: 1,
      targetNodeId: 'node_image',
      modelAlias: 'mock-image',
      parameters: {},
      submittedAt: '2026-08-24T00:00:00.000Z',
      nodes: [
        {
          id: 'node_image',
          type: 'image' as const,
          position: { x: 0, y: 0 },
          data: { label: 'Generate', mediaType: 'image' as const, mode: 'generate' as const },
        },
      ],
      edges: [],
      inputs: [],
    };

    expect(
      runSnapshotSchema.safeParse({
        ...base,
        edges: [
          {
            id: 'edge_missing',
            sourceNodeId: 'node_missing',
            sourceHandle: 'output:text',
            targetNodeId: 'node_image',
            targetHandle: 'input:prompt',
            order: 0,
          },
        ],
      }).success,
    ).toBe(false);

    expect(
      runSnapshotSchema.safeParse({
        ...base,
        inputs: [
          {
            nodeId: 'node_missing',
            role: 'prompt',
            sortOrder: 0,
            snapshot: base.nodes[0],
          },
        ],
      }).success,
    ).toBe(false);
  });

  it('persists resumable node-level workflow state alongside a frozen run snapshot', () => {
    const job = runJobDataSchema.parse({
      runId: 'run_workflow_1',
      attempt: 1,
      snapshot: {
        projectId: 'project_1',
        canvasRevision: 1,
        targetNodeId: 'node_image',
        modelAlias: 'mock-image',
        parameters: {},
        submittedAt: '2026-08-27T00:00:00.000Z',
        nodes: [
          {
            id: 'node_prompt',
            type: 'text',
            position: { x: 0, y: 0 },
            data: { label: 'Prompt', mediaType: 'text', mode: 'source' },
          },
          {
            id: 'node_image',
            type: 'image',
            position: { x: 200, y: 0 },
            data: { label: 'Image', mediaType: 'image', mode: 'generate' },
          },
        ],
        edges: [
          {
            id: 'edge_prompt',
            sourceNodeId: 'node_prompt',
            sourceHandle: 'output:text',
            targetNodeId: 'node_image',
            targetHandle: 'input:prompt',
            order: 0,
          },
        ],
        inputs: [
          {
            nodeId: 'node_prompt',
            role: 'prompt',
            sortOrder: 0,
            snapshot: {
              id: 'node_prompt',
              type: 'text',
              position: { x: 0, y: 0 },
              data: { label: 'Prompt', mediaType: 'text', mode: 'source' },
            },
          },
        ],
      },
      workflowState: {
        nodes: [
          {
            nodeId: 'node_prompt',
            status: 'succeeded',
            result: {
              provider: 'source',
              summary: 'source ready',
              targetNodeId: 'node_prompt',
              mediaType: 'text',
              inputCount: 0,
            },
          },
          {
            nodeId: 'node_image',
            status: 'pending',
          },
        ],
      },
    });

    expect(job.workflowState?.nodes[0]).toMatchObject({
      nodeId: 'node_prompt',
      status: 'succeeded',
    });
  });

  it('rejects workflow state that cannot be safely applied to its snapshot', () => {
    const parse = runJobDataSchema.safeParse({
      runId: 'run_workflow_invalid',
      attempt: 1,
      snapshot: {
        projectId: 'project_1',
        canvasRevision: 1,
        targetNodeId: 'node_image',
        modelAlias: 'mock-image',
        parameters: {},
        submittedAt: '2026-08-27T00:00:00.000Z',
        nodes: [
          {
            id: 'node_image',
            type: 'image',
            position: { x: 0, y: 0 },
            data: { label: 'Image', mediaType: 'image', mode: 'generate' },
          },
        ],
        edges: [],
        inputs: [],
      },
      workflowState: {
        nodes: [
          { nodeId: 'node_missing', status: 'pending' },
          { nodeId: 'node_image', status: 'succeeded' },
        ],
      },
    });

    expect(parse.success).toBe(false);
  });
});

function videoInput(
  id: string,
  role: (typeof portRoles)[number],
  sortOrder: number,
  mediaType: 'text' | 'image' | 'audio' | 'video' = 'image',
) {
  return {
    nodeId: id,
    role,
    sortOrder,
    snapshot: {
      id,
      type: mediaType,
      position: { x: 0, y: 0 },
      data: {
        label: id,
        mediaType,
        mode: 'source' as const,
        ...(mediaType === 'text'
          ? { prompt: `${role} value` }
          : { contentUrl: `https://assets.example/${id}` }),
      },
    },
  };
}

describe('video input set', () => {
  it('keeps repeatable reference roles in connection order', () => {
    const { inputSet, issues } = collectVideoInputSet([
      videoInput('char-b', 'character', 2),
      videoInput('style-a', 'style', 1),
      videoInput('ref-c', 'referenceImage', 4),
      videoInput('char-a', 'character', 0),
      videoInput('ref-a', 'referenceImage', 3),
      videoInput('style-b', 'style', 5),
    ]);

    expect(issues).toEqual([]);
    expect(inputSet.character.map((input) => input.nodeId)).toEqual(['char-a', 'char-b']);
    expect(inputSet.style.map((input) => input.nodeId)).toEqual(['style-a', 'style-b']);
    expect(inputSet.referenceImage.map((input) => input.nodeId)).toEqual(['ref-a', 'ref-c']);
    expect(inferVideoOperation(inputSet)).toBe('reference_guided');
  });

  it('maps image content to firstFrame and video content to fusion content', () => {
    const { inputSet, issues } = collectVideoInputSet([
      videoInput('prompt', 'prompt', 0, 'text'),
      videoInput('still', 'content', 1, 'image'),
      videoInput('clip', 'content', 2, 'video'),
    ]);

    expect(issues).toEqual([]);
    expect(inputSet.prompt?.nodeId).toBe('prompt');
    expect(inputSet.firstFrame?.nodeId).toBe('still');
    expect(inputSet.content.map((input) => input.nodeId)).toEqual(['clip']);
    expect(inferVideoOperation(inputSet)).toBe('omni_reference');
  });

  it('keeps legacy Grok frame and reference requests compatible without an explicit mode', () => {
    const precheck = precheckVideoGenerationInputs(
      [
        videoInput('prompt', 'prompt', 0, 'text'),
        videoInput('first', 'firstFrame', 1),
        videoInput('last', 'lastFrame', 2),
        videoInput('hero', 'character', 3),
        videoInput('look', 'style', 4),
        videoInput('prop', 'referenceImage', 5),
      ],
      { modelAlias: 'grok-imagine-video-1.5.1', parameters: { resolution: '720p' } },
    );
    expect(precheck.operation).toBe('omni_reference');
    expect(precheck.issues).toEqual([]);
    expect(precheck.inputSet.referenceImage).toHaveLength(1);
  });

  it('reports duplicate first frames instead of keeping only the first image', () => {
    const { issues } = collectVideoInputSet([
      videoInput('frame-a', 'firstFrame', 0),
      videoInput('frame-b', 'firstFrame', 1),
    ]);
    expect(issues).toEqual([
      {
        code: 'INPUT_ROLE_CARDINALITY_UNSUPPORTED',
        role: 'firstFrame',
        message: 'New API video 不支持该输入角色的多个值：firstFrame',
      },
    ]);
  });

  it('keeps omitted videoMode on the legacy allowlist so old canvases still load', () => {
    const precheck = precheckVideoGenerationInputs(
      [videoInput('prompt', 'prompt', 0, 'text'), videoInput('first', 'firstFrame', 1)],
      { modelAlias: 'sora-2' },
    );
    expect(precheck.operation).toBe('image_to_video');
    expect(precheck.issues).toEqual([]);
  });

  it('maps omni image content to reference images instead of first frame', () => {
    const { inputSet, issues } = collectVideoInputSet(
      [
        videoInput('prompt', 'prompt', 0, 'text'),
        videoInput('still', 'content', 1, 'image'),
        videoInput('clip', 'content', 2, 'video'),
      ],
      'omni_reference',
    );
    expect(issues).toEqual([]);
    expect(inputSet.firstFrame).toBeUndefined();
    expect(inputSet.referenceImage.map((input) => input.nodeId)).toEqual(['still']);
    expect(inputSet.content.map((input) => input.nodeId)).toEqual(['clip']);
  });

  it('allows grok-imagine-video-1.5 omni reference images without pinning a first frame', () => {
    const precheck = precheckVideoGenerationInputs(
      [videoInput('prompt', 'prompt', 0, 'text'), videoInput('prop', 'referenceImage', 1)],
      {
        modelAlias: 'grok-imagine-video-1.5.1',
        videoMode: 'omni_reference',
        parameters: { resolution: '720p' },
      },
    );
    expect(precheck.issues).toEqual([]);
    expect(precheck.operation).toBe('omni_reference');
  });

  it.each([
    'minimax-h3',
    'wan3.0-video',
    'wan3.0-video-prime',
    'doubao-seedance-2-0-fast-260128',
    'doubao-seedance-2-5-260628',
  ])('supports all four generation modes for official model %s', (modelAlias) => {
    const cases = [
      {
        mode: 'text_to_video' as const,
        inputs: [videoInput('prompt', 'prompt', 0, 'text')],
      },
      {
        mode: 'first_frame' as const,
        inputs: [videoInput('prompt', 'prompt', 0, 'text'), videoInput('first', 'firstFrame', 1)],
      },
      {
        mode: 'first_last_frame' as const,
        inputs: [
          videoInput('prompt', 'prompt', 0, 'text'),
          videoInput('first', 'firstFrame', 1),
          videoInput('last', 'lastFrame', 2),
        ],
      },
      {
        mode: 'omni_reference' as const,
        inputs: [
          videoInput('prompt', 'prompt', 0, 'text'),
          videoInput('hero', 'character', 1),
          videoInput('look', 'style', 2),
          videoInput('prop', 'referenceImage', 3),
          videoInput('clip', 'content', 4, 'video'),
          videoInput('sound', 'audioTrack', 5, 'audio'),
        ],
      },
    ];

    for (const { mode, inputs } of cases) {
      const precheck = precheckVideoGenerationInputs(inputs, { modelAlias, videoMode: mode });
      expect(precheck.issues, `${modelAlias} ${mode}`).toEqual([]);
    }
  });

  it.each(['wan3.0-video', 'doubao-seedance-2-0-260128', 'doubao-seedance-2-5-260628'])(
    'supports edit and extend references for official model %s',
    (modelAlias) => {
      for (const videoMode of ['video_edit', 'video_extend'] as const) {
        const precheck = precheckVideoGenerationInputs(
          [
            videoInput('prompt', 'prompt', 0, 'text'),
            videoInput('still', 'content', 1),
            videoInput('clip', 'content', 2, 'video'),
            videoInput('sound', 'content', 3, 'audio'),
          ],
          { modelAlias, videoMode },
        );
        expect(precheck.issues, `${modelAlias} ${videoMode}`).toEqual([]);
        expect(precheck.inputSet.referenceImage.map((input) => input.nodeId)).toEqual(['still']);
        expect(precheck.inputSet.content.map((input) => input.nodeId)).toEqual(['clip']);
        expect(precheck.inputSet.audioTrack.map((input) => input.nodeId)).toEqual(['sound']);
      }
    },
  );
});

describe('video mode ports', () => {
  it('distinguishes exact H3 providers and recognizes confirmed model families', () => {
    expect(videoFamilyForModel('minimax-h3')).toBe('moon-minimax-h3');
    expect(videoFamilyForModel('MiniMax-H3')).toBe('minimax-h3');
    expect(videoFamilyForModel('MINIMAX-H3')).toBe('minimax-h3');
    expect(videoFamilyForModel('Minimax-H3')).toBe('minimax-h3');
    expect(videoFamilyForModel('minimax_h3-1080p')).toBe('minimax-h3');
    expect(videoFamilyForModel('mt-h3')).toBe('minimax-h3');
    expect(videoFamilyForModel('h3-context')).toBe('minimax-h3');
    expect(videoFamilyForModel('wan3.0-video')).toBe('wan3');
    expect(videoFamilyForModel('wan3.0-video-prime')).toBe('wan3');
    expect(videoFamilyForModel('wan3.5-video')).toBe('wan3');
    expect(videoFamilyForModel('wan2.6-video')).toBe('wan');
    expect(videoFamilyForModel('doubao-seedance-2-0-260128')).toBe('seedance-2');
    expect(videoFamilyForModel('doubao-seedance-2-0-fast-260128')).toBe('seedance-2');
    expect(videoFamilyForModel('doubao-seedance-2-0-mini-260615')).toBe('seedance-2');
    expect(videoFamilyForModel('seedance-2-0-official')).toBe('seedance-2');
    expect(videoFamilyForModel('seedance-2-0-fast-official')).toBe('seedance-2');
    expect(videoFamilyForModel('seedance-2-0-mini-official')).toBe('seedance-2');
    expect(videoFamilyForModel('doubao-seedance-2-5-260628')).toBe('seedance-2.5');
    expect(videoFamilyForModel('doubao-seedance-2-0-mini-260128')).toBe('seedance-2');
    expect(videoFamilyForModel('doubao-seedance-2-5-pro-260901')).toBe('seedance-2.5');
    expect(videoFamilyForModel('doubao-seedance-2-5')).toBe('seedance-2.5');
    expect(videoFamilyForModel('sd2.5')).toBe('seedance-2.5');
    expect(videoFamilyForModel('sd_2.0_special')).toBe('seedance-2');
    expect(videoFamilyForModel('doubao-seedance-1-5-pro')).toBe('unknown');
  });

  it('exposes the six product modes and infers omitted mode from connected roles', () => {
    expect(videoModes).toEqual([
      'text_to_video',
      'first_frame',
      'first_last_frame',
      'omni_reference',
      'video_edit',
      'video_extend',
    ]);
    expect(inferVideoModeFromRoles(['firstFrame'])).toBe('first_frame');
    expect(inferVideoModeFromRoles(['lastFrame'])).toBe('first_last_frame');
    expect(inferVideoModeFromRoles(['referenceImage'])).toBe('omni_reference');
    expect(displayVideoMode({ videoMode: 'first_frame' }, ['referenceImage'])).toBe('first_frame');
    expect(implementedVideoModes).toEqual(videoModes);
    expect(videoModeCapability('video_edit').selectable).toBe(true);
    expect(videoModeCapability('video_edit', 'wan3.0-video').selectable).toBe(true);
    expect(videoModeCapability('omni_reference', 'grok-imagine-video-1.5').livePost).toBe(true);
    expect(videoModeCapability('omni_reference', 'minimax-h3').livePost).toBe(true);
    expect(videoModeCapability('omni_reference', 'MiniMax-H3').livePost).toBe(true);
    for (const model of [
      'seedance-2-0-official',
      'seedance-2-0-fast-official',
      'seedance-2-0-mini-official',
    ]) {
      expect(videoModeCapability('video_edit', model).livePost).toBe(true);
      expect(videoModeCapability('video_extend', model).livePost).toBe(true);
    }
  });

  it('keeps video ports open after an explicit mode is saved', () => {
    const legacy = canvasNodeSchema.parse({
      id: 'node_video',
      type: 'video',
      position: { x: 0, y: 0 },
      data: { label: '视频', mediaType: 'video', mode: 'generate' },
    });
    expect(legacy.data.videoMode).toBeUndefined();
    expect(targetPortRolesForNode(legacy)).toEqual(
      expect.arrayContaining(['firstFrame', 'character', 'referenceImage', 'lastFrame']),
    );

    const omni = canvasNodeSchema.parse({
      id: 'node_video',
      type: 'video',
      position: { x: 0, y: 0 },
      data: {
        label: '视频',
        mediaType: 'video',
        mode: 'generate',
        videoMode: 'omni_reference',
        modelAlias: 'grok-imagine-video-1.5',
      },
    });
    expect(targetPortRolesForNode(omni)).toEqual(
      expect.arrayContaining(['prompt', 'referenceImage', 'character', 'style']),
    );
    expect(targetPortRolesForNode(omni)).toContain('firstFrame');

    const image = canvasNodeSchema.parse({
      id: 'node_image',
      type: 'image',
      position: { x: 0, y: 0 },
      data: { label: '图', mediaType: 'image', mode: 'source' },
    });
    expect(isPortConnectionAllowed(image, 'output:image', omni, 'input:referenceImage')).toBe(true);
    expect(isPortConnectionAllowed(image, 'output:image', omni, 'input:firstFrame')).toBe(true);
  });

  it('absorbs omni prompt image mentions as reference images on grok-imagine-video-1.5', () => {
    expect(
      videoInputRoleForPromptMention('image', 'omni_reference', 'grok-imagine-video-1.5.1'),
    ).toBe('referenceImage');
    expect(
      videoInputRoleForPromptMention('image', 'omni_reference', 'grok-imagine-video-1.5.1', {
        semanticRole: 'character',
      }),
    ).toBe('character');
    expect(
      videoInputRoleForPromptMention('image', 'omni_reference', 'grok-imagine-video-1.5.1', {
        binding: { semanticRole: 'style' },
      }),
    ).toBe('style');
    expect(
      videoInputRoleForPromptMention('image', 'omni_reference', 'grok-imagine-video-1.5.1', {
        semanticRole: 'not-a-port-role',
        binding: { semanticRole: 'also-not-a-port-role' },
      }),
    ).toBe('referenceImage');
    expect(
      videoInputRoleForPromptMention('video', 'omni_reference', 'grok-imagine-video-1.5.1'),
    ).toBe('content');
    expect(videoModeForPromptMentions('text_to_video', true)).toBe('text_to_video');
    expect(videoModeForPromptMentions(undefined, true)).toBeUndefined();
    expect(videoModeForPromptMentions('first_frame', true)).toBe('first_frame');
    expect(
      videoInputRoleForPromptMention('image', 'text_to_video', 'grok-imagine-video-1.5.1'),
    ).toBe('referenceImage');
    expect(videoInputRoleForPromptMention('image', 'first_frame', 'grok-imagine-video-1.5.1')).toBe(
      'referenceImage',
    );
    const mentions = [
      { mediaType: 'image' as const, mentionId: 'm-image' },
      { mediaType: 'video' as const, mentionId: 'm-video' },
    ];
    expect(
      unabsorbedVideoPromptMentions(
        {
          mediaType: 'video',
          mode: 'generate',
          videoMode: 'omni_reference',
          modelAlias: 'grok-imagine-video-1.5.1',
        },
        mentions,
      ).map((mention) => mention.mentionId),
    ).toEqual([]);
    expect(
      unabsorbedVideoPromptMentions(
        {
          mediaType: 'video',
          mode: 'generate',
          videoMode: 'text_to_video',
          modelAlias: 'grok-imagine-video-1.5.1',
        },
        mentions,
      ).map((mention) => mention.mentionId),
    ).toEqual([]);
    expect(
      unabsorbedVideoPromptMentions(
        {
          mediaType: 'video',
          mode: 'generate',
          modelAlias: 'grok-imagine-video-1.5.1',
        },
        mentions,
      ).map((mention) => mention.mentionId),
    ).toEqual([]);
  });

  it('absorbs confirmed reference media mentions for omni, edit, and extend modes', () => {
    for (const modelAlias of [
      'minimax-h3',
      'MiniMax-H3',
      'wan3.0-video',
      'doubao-seedance-2-0-fast-260128',
      'doubao-seedance-2-5-260628',
      'seedance-2-0-official',
      'seedance-2-0-fast-official',
      'seedance-2-0-mini-official',
    ]) {
      for (const videoMode of ['omni_reference', 'video_edit', 'video_extend'] as const) {
        const capability = videoModeCapability(videoMode, modelAlias);
        if (!capability.selectable) continue;
        expect(videoInputRoleForPromptMention('image', videoMode, modelAlias)).toBe(
          'referenceImage',
        );
        expect(videoInputRoleForPromptMention('video', videoMode, modelAlias)).toBe('content');
        expect(videoInputRoleForPromptMention('audio', videoMode, modelAlias)).toBe('audioTrack');
      }
    }
    expect(videoInputRoleForPromptMention('video', 'video_edit', 'minimax-h3')).toBe('content');
    expect(videoImageRolesForMode('video_edit')).toEqual(['referenceImage']);
    expect(videoImageRolesForMode('video_extend')).toEqual(['referenceImage']);
  });
});

describe('video completion action', () => {
  it('treats omitted completionAction as none and keeps an explicit preview action', () => {
    const legacy = canvasNodeSchema.parse({
      id: 'node_video',
      type: 'video',
      position: { x: 0, y: 0 },
      data: { label: '视频', mediaType: 'video', mode: 'generate' },
    });
    expect(resolveVideoCompletionAction(legacy.data)).toBe('none');
    expect(legacy.data.completionAction).toBeUndefined();

    const configured = canvasNodeSchema.parse({
      id: 'node_video',
      type: 'video',
      position: { x: 0, y: 0 },
      data: {
        label: '视频',
        mediaType: 'video',
        mode: 'generate',
        completionAction: 'preview_final_frame',
      },
    });
    expect(resolveVideoCompletionAction(configured.data)).toBe('preview_final_frame');
  });
});
