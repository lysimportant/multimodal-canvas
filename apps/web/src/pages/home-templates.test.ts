import { canvasDocumentSchema } from '@multimodal-canvas/domain';
import { describe, expect, it } from 'vitest';

import {
  buildComposerCanvasDocument,
  buildImageStudioCanvasDocument,
  buildTemplateCanvasDocument,
  composeSkillPrompt,
  HOME_PUBLIC_TEMPLATES,
  HOME_TEMPLATE_CATEGORIES,
} from './home-templates';

describe('home-templates', () => {
  it('builds valid revision-0 CanvasDocument for all 23 skills across 7 categories without credentials or assets', () => {
    expect(HOME_TEMPLATE_CATEGORIES).toHaveLength(7);
    expect(HOME_PUBLIC_TEMPLATES).toHaveLength(23);

    const ids = new Set<string>();
    const slugs = new Set<string>();
    const categoryCounts = new Map<string, number>();

    for (const template of HOME_PUBLIC_TEMPLATES) {
      expect(ids.has(template.id)).toBe(false);
      ids.add(template.id);
      expect(template.slug.startsWith('/')).toBe(true);
      expect(slugs.has(template.slug)).toBe(false);
      slugs.add(template.slug);
      expect(template.usageGuide.trim().length).toBeGreaterThan(0);
      expect(template.inputPlaceholder.trim().length).toBeGreaterThan(0);
      expect(template.skillDirective.trim().length).toBeGreaterThan(0);

      categoryCounts.set(template.category, (categoryCounts.get(template.category) ?? 0) + 1);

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

    for (const category of HOME_TEMPLATE_CATEGORIES) {
      expect(categoryCounts.get(category)).toBeGreaterThanOrEqual(3);
    }

    const imageSkillCount = HOME_PUBLIC_TEMPLATES.filter((item) => item.kind === 'image').length;
    const videoSkillCount = HOME_PUBLIC_TEMPLATES.filter((item) => item.kind === 'video').length;
    expect(imageSkillCount).toBe(11);
    expect(videoSkillCount).toBe(12);

    const mjFlagship = HOME_PUBLIC_TEMPLATES.find(
      (item) => item.id === 'lovetv-mj-flagship-donghua',
    );
    expect(mjFlagship).toBeDefined();
    expect(mjFlagship?.kind).toBe('image');
    expect(composeSkillPrompt(mjFlagship!, '银发冰晶修仙少女')).toContain(
      'Stylized 3D Chinese anime game CG illustration',
    );
    expect(composeSkillPrompt(mjFlagship!, '银发冰晶修仙少女')).toContain('银发冰晶修仙少女');

    const mjSingle = HOME_PUBLIC_TEMPLATES.find((item) => item.id === 'lovetv-mj-cinema-single');
    expect(mjSingle).toBeDefined();
    expect(mjSingle?.kind).toBe('image');
    expect(composeSkillPrompt(mjSingle!, '雨夜霓虹少女')).toContain('Midjourney');
    expect(composeSkillPrompt(mjSingle!, '雨夜霓虹少女')).toContain('雨夜霓虹少女');
  });

  it('composes skill prompts cleanly without duplicating directives', () => {
    expect(composeSkillPrompt(null, '  雪山晨雾  ')).toBe('雪山晨雾');

    const turnaround = HOME_PUBLIC_TEMPLATES.find(
      (item) => item.id === 'lovetv-character-turnaround',
    )!;
    const composed = composeSkillPrompt(turnaround, '蓝发少女');
    expect(composed).toContain('蓝发少女');
    expect(composed).not.toContain('{{input}}');
    expect(composed).toContain('16:9 纯白背景');

    // 若用户输入为空，回退到该 Skill 的标准 promptPattern
    expect(composeSkillPrompt(turnaround, '   ')).toBe(turnaround.promptPattern.trim());

    // 重复提交已包含 directive/pattern 的文本时不重复叠加
    const duplicate = composeSkillPrompt(turnaround, turnaround.promptPattern);
    expect(duplicate).toBe(turnaround.promptPattern.trim());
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

  it('builds valid CanvasDocument for all five Image Studio modes', () => {
    for (const mode of ['mjSingle', 't2i', 'edit', 'turnaround', 'emptyScene'] as const) {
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
