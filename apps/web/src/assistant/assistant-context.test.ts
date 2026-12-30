import { describe, expect, it } from 'vitest';
import { CANVAS_ASSISTANT_MAX_REFERENCES } from '@multimodal-canvas/domain';
import {
  assistantReferenceKey,
  createNodeDragDropAssistantGuard,
  freezeCanvasSelection,
  mergeAssistantReferences,
  removeAssistantReference,
  resolveNodeCitationTarget,
  searchMentionCandidates,
  searchSkillCandidates,
} from './assistant-context';

describe('assistant-context helpers', () => {
  it('freezes selection and deduplicates/limits references cleanly', () => {
    expect(freezeCanvasSelection(12, ['n1', ' n1 ', 'n2', ''])).toEqual({
      revision: 12,
      nodeIds: ['n1', 'n2'],
    });

    const merged = mergeAssistantReferences(
      [
        { type: 'node', nodeId: 'n1' },
        { type: 'asset', assetId: 'a1', version: 1, mediaType: 'image' },
      ],
      [
        { type: 'node', nodeId: 'n1' },
        { type: 'asset', assetId: 'a1', version: 2, mediaType: 'image' },
        { type: 'skill', skillId: 's1' },
      ],
    );
    expect(merged).toHaveLength(4);
    expect(
      removeAssistantReference(merged, assistantReferenceKey({ type: 'node', nodeId: 'n1' })),
    ).toHaveLength(3);

    const many = Array.from({ length: CANVAS_ASSISTANT_MAX_REFERENCES + 10 }, (_, idx) => ({
      type: 'node' as const,
      nodeId: `node-${idx}`,
    }));
    expect(mergeAssistantReferences([], many)).toHaveLength(CANVAS_ASSISTANT_MAX_REFERENCES);
  });

  it('searches @ mentions and / skills while keeping pinned versions and hiding disabled skills', () => {
    const mentions = searchMentionCandidates({
      nodes: [
        { id: 'n-hero', label: '女主定妆图', type: 'image' },
        { id: 'n-bg', label: '客厅空场', type: 'image' },
      ],
      assets: [
        { assetId: 'a-hero', name: '女主定妆 V2', version: 2, mediaType: 'image' },
        { assetId: 'a-audio', name: '旁白音频', version: 1, mediaType: 'audio' },
      ],
      query: '女主',
    });
    expect(mentions).toHaveLength(2);
    expect(mentions[1]).toMatchObject({
      kind: 'asset',
      reference: { type: 'asset', assetId: 'a-hero', version: 2, mediaType: 'image' },
    });

    const skills = searchSkillCandidates({
      skills: [
        { id: 'sk-1', name: '分镜优化', description: '电影感提示词', enabled: true },
        { id: 'sk-off', name: '已停用分镜', enabled: false },
      ],
      query: '分镜',
    });
    expect(skills.map((s) => s.id)).toEqual(['sk-1']);
  });

  it('restores original position when dropping node onto assistant zone and leaves normal drag untouched', () => {
    const guard = createNodeDragDropAssistantGuard();
    const ballZone = [{ left: 1000, right: 1048, top: 600, bottom: 648 }];

    guard.onDragStart('n1', { x: 120, y: 240 });
    expect(guard.onDragStop('n1', { clientX: 1020, clientY: 620 }, ballZone)).toEqual({
      droppedOnAssistant: true,
      nodeId: 'n1',
      restorePosition: { x: 120, y: 240 },
    });

    guard.onDragStart('n1', { x: 120, y: 240 });
    expect(guard.onDragStop('n1', { clientX: 400, clientY: 300 }, ballZone)).toEqual({
      droppedOnAssistant: false,
    });
  });

  it('resolves valid node citations and reports deleted or foreign nodes clearly', () => {
    const nodes = [{ id: 'n1', label: '镜头 1', type: 'video' as const }];
    expect(resolveNodeCitationTarget({ nodeId: 'n1' }, nodes)).toEqual({
      found: true,
      nodeId: 'n1',
      label: '镜头 1',
    });
    expect(resolveNodeCitationTarget({ nodeId: 'deleted-node' }, nodes)).toEqual({
      found: false,
      nodeId: 'deleted-node',
      message: '该节点已删除或不属于当前项目',
    });
  });
});
