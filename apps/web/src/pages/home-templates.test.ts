import { canvasDocumentSchema } from '@multimodal-canvas/domain';
import { describe, expect, it } from 'vitest';

import {
  buildComposerCanvasDocument,
  buildImageStudioCanvasDocument,
  buildTemplateCanvasDocument,
  HOME_PUBLIC_TEMPLATES,
} from './home-templates';

describe('home-templates', () => {
  it('builds valid revision-0 CanvasDocument for every public template without credentials or assets', () => {
    expect(HOME_PUBLIC_TEMPLATES).toHaveLength(12);

    for (const template of HOME_PUBLIC_TEMPLATES) {
      if (template.coverSrc) {
        expect(template.coverSrc).not.toMatch(/^https?:\/\//i);
        expect(template.coverSrc.startsWith('/')).toBe(true);
      }

      const document = buildTemplateCanvasDocument(template, {
        userPrompt: '雨夜室内推门发现信封',
        styleLabel: '国漫 3D 半写实',
        aspectRatio: '16:9',
      });
      const parsed = canvasDocumentSchema.parse(document);
      expect(parsed.revision).toBe(0);
      expect(parsed.nodes.length).toBeGreaterThan(0);

      for (const node of parsed.nodes) {
        expect(node.data.credentialId).toBeUndefined();
        expect(node.data.assetId).toBeUndefined();
      }
    }
  });

  it('builds valid CanvasDocument from the homepage composer for both general and drama modes', () => {
    const general = canvasDocumentSchema.parse(
      buildComposerCanvasDocument({
        prompt: '暮色山谷中的独行旅人',
        styleLabel: '写实电影质感',
        aspectRatio: '16:9',
        mode: 'general',
      }),
    );
    expect(general.revision).toBe(0);
    expect(general.nodes).toHaveLength(1);
    expect(general.edges).toHaveLength(0);

    const drama = canvasDocumentSchema.parse(
      buildComposerCanvasDocument({
        prompt: '推门看到旧信封后回头望向走廊',
        styleLabel: '国漫 3D 半写实',
        aspectRatio: '16:9',
        mode: 'drama',
      }),
    );
    expect(drama.revision).toBe(0);
    expect(drama.nodes).toHaveLength(2);
    expect(drama.edges).toHaveLength(1);
  });

  it('builds valid CanvasDocument for all four Image Studio modes', () => {
    for (const mode of ['t2i', 'edit', 'turnaround', 'emptyScene'] as const) {
      const doc = canvasDocumentSchema.parse(
        buildImageStudioCanvasDocument({
          mode,
          prompt: '测试提示词',
          aspectRatio: '16:9',
          styleLabel: '国漫 3D 半写实',
        }),
      );
      expect(doc.revision).toBe(0);
      expect(doc.nodes.length).toBeGreaterThan(0);
      for (const node of doc.nodes) {
        expect(node.data.credentialId).toBeUndefined();
        expect(node.data.assetId).toBeUndefined();
      }
    }
  });
});
