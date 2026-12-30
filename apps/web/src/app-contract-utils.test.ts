import { describe, expect, it } from 'vitest';

import {
  DEFAULT_PROJECT_NAME,
  SUCCESS_NOTICE_DISMISS_MS,
  canSwitchProject,
  createIncrementedNodeLabel,
  createUniqueNodeLabel,
  createGenerateFlowNode,
  createSourceFlowNode,
  findProject,
  getNoticeAutoDismissMs,
  normalizeProjectName,
  parseCanvasBackground,
  resolveCatalogCredentialIdForSelection,
  type ProjectSummary,
} from './app-contract-utils';

const asset = {
  id: 'asset-image-1',
  name: 'reference.png',
  mediaType: 'image' as const,
  mimeType: 'image/png',
  contentUrl: '/v1/assets/asset-image-1/content',
};

const projects: ProjectSummary[] = [
  {
    id: 'project-a',
    name: 'Storyboard',
    createdAt: '2026-08-25T00:00:00.000Z',
    updatedAt: '2026-08-25T00:01:00.000Z',
  },
  {
    id: 'project-b',
    name: 'Product shots',
    createdAt: '2026-08-25T00:00:00.000Z',
    updatedAt: '2026-08-25T00:02:00.000Z',
  },
];

describe('canvas node factories', () => {
  it('为重复节点名称生成可读且唯一的后缀', () => {
    expect(createUniqueNodeLabel('图片生成节点', [])).toBe('图片生成节点');
    expect(createUniqueNodeLabel('图片生成节点', ['图片生成节点'])).toBe('图片生成节点 2');
    expect(createUniqueNodeLabel('图片生成节点', ['图片生成节点', '图片生成节点 2'])).toBe(
      '图片生成节点 3',
    );
  });

  it('复制节点时对末尾数字递增 +1 并跳过已占用名称，无数字或超长数字追加空格序号', () => {
    expect(createIncrementedNodeLabel('视频生成节点 32', ['视频生成节点 32'])).toBe(
      '视频生成节点 33',
    );
    expect(
      createIncrementedNodeLabel('视频生成节点 32', ['视频生成节点 32', '视频生成节点 33']),
    ).toBe('视频生成节点 34');
    expect(createIncrementedNodeLabel('镜头1', ['镜头1'])).toBe('镜头2');
    expect(createIncrementedNodeLabel('分镜 01', ['分镜 01'])).toBe('分镜 02');
    expect(createIncrementedNodeLabel('分镜A', ['分镜A'])).toBe('分镜A 2');
    expect(createIncrementedNodeLabel('分镜A 2', ['分镜A 2'])).toBe('分镜A 3');
    expect(createIncrementedNodeLabel('视频 202612310039', ['视频 202612310039'])).toBe(
      '视频 202612310039 2',
    );
    const longLabel = `${'图'.repeat(119)}1`;
    const incremented = createIncrementedNodeLabel(longLabel, [longLabel]);
    expect(incremented.length).toBeLessThanOrEqual(120);
    expect(incremented.endsWith('2')).toBe(true);
  });

  it('校验并仅在唯一匹配时补齐分组 credentialId，绝不静默切换分组或猜测多分组', () => {
    const catalog = [
      {
        id: 'seedance-2.5-official',
        mediaTypes: ['video' as const],
        credentialId: 'cred-a',
        availability: 'available',
      },
      {
        id: 'seedance-2.5-official',
        mediaTypes: ['video' as const],
        credentialId: 'cred-b',
        availability: 'available',
      },
      {
        id: 'unique-video',
        mediaTypes: ['video' as const],
        credentialId: 'cred-u',
        availability: 'available',
      },
      {
        id: 'unique-video',
        mediaTypes: ['video' as const],
        credentialId: 'cred-old',
        availability: 'unavailable',
      },
    ];
    expect(
      resolveCatalogCredentialIdForSelection(catalog, 'video', 'seedance-2.5-official', 'cred-a'),
    ).toBe('cred-a');
    expect(
      resolveCatalogCredentialIdForSelection(
        catalog,
        'video',
        'seedance-2.5-official',
        'cred-missing',
      ),
    ).toBeUndefined();
    expect(
      resolveCatalogCredentialIdForSelection(catalog, 'video', 'seedance-2.5-official'),
    ).toBeUndefined();
    expect(resolveCatalogCredentialIdForSelection(catalog, 'video', 'unique-video')).toBe('cred-u');
  });

  it('creates a source node with asset references and stable position', () => {
    const node = createSourceFlowNode(asset, { x: 24, y: 48 }, () => 'fixed');

    expect(node).toMatchObject({
      id: 'node_asset-image-1_fixed',
      type: 'image',
      position: { x: 24, y: 48 },
      data: {
        label: 'reference.png',
        mediaType: 'image',
        mode: 'source',
        assetId: 'asset-image-1',
        contentUrl: '/v1/assets/asset-image-1/content',
        mimeType: 'image/png',
      },
    });
  });

  it('creates every generate node with the expected mode without a fabricated strength', () => {
    const node = createGenerateFlowNode('video', { x: 100, y: 120 }, () => 'fixed');

    expect(node).toMatchObject({
      id: 'node_video_fixed',
      type: 'video',
      position: { x: 100, y: 120 },
      data: {
        label: '视频生成节点',
        mediaType: 'video',
        mode: 'generate',
      },
    });
  });
});

describe('project and canvas UI contracts', () => {
  it('normalizes blank project names and preserves meaningful names', () => {
    expect(normalizeProjectName('  ')).toBe(DEFAULT_PROJECT_NAME);
    expect(normalizeProjectName('  Product shots  ')).toBe('Product shots');
  });

  it('parses known backgrounds and falls back for stale local storage', () => {
    expect(parseCanvasBackground('cross')).toBe('cross');
    expect(parseCanvasBackground('image')).toBe('image');
    expect(parseCanvasBackground(null)).toBe('dots');
    expect(parseCanvasBackground('unknown')).toBe('dots');
  });

  it('selects a project by id and rejects missing projects', () => {
    expect(findProject(projects, 'project-b')).toEqual(projects[1]);
    expect(findProject(projects, 'missing')).toBeUndefined();
    expect(findProject(projects, null)).toBeUndefined();
  });

  it('blocks duplicate and concurrent project switches', () => {
    expect(canSwitchProject('project-a', 'project-a', false)).toBe(false);
    expect(canSwitchProject('project-a', 'project-b', true)).toBe(false);
    expect(canSwitchProject('project-a', 'project-b', false)).toBe(true);
  });
});

describe('notice lifecycle contract', () => {
  it('auto-dismisses success notices but keeps errors visible', () => {
    expect(getNoticeAutoDismissMs({ kind: 'success', message: 'saved' })).toBe(
      SUCCESS_NOTICE_DISMISS_MS,
    );
    expect(getNoticeAutoDismissMs({ kind: 'error', message: 'failed' })).toBeNull();
    expect(getNoticeAutoDismissMs(null)).toBeNull();
  });
});
