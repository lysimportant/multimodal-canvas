import { describe, expect, it } from 'vitest';
import {
  applyMidjourneyPrompt,
  isMidjourneyModel,
  midjourneyModelAction,
  midjourneyOperationSchema,
  midjourneySourceSchema,
  readMidjourneyOperation,
  readMidjourneySource,
  type MidjourneyParameters,
} from './index';

describe('isMidjourneyModel', () => {
  it.each([
    'Midjourney',
    ' Midjourney v8.2-2K ',
    'MJ',
    'mj_imagine',
    'Niji',
    'niji6',
    'v7/midjourney',
    'channel_mj_imagine_v7',
    'NewAPI:niji-v6',
    'upstream/mjv7',
  ])('识别模型别名 %s', (alias) => expect(isMidjourneyModel(alias)).toBe(true));

  it.each([undefined, '', 'gpt-image', 'mjpeg', 'amjid', 'notmidjourney', 'nijinsky', 'niji7test'])(
    '忽略无关别名 %s',
    (alias) => expect(isMidjourneyModel(alias)).toBe(false),
  );
});

describe('applyMidjourneyPrompt', () => {
  it('附加显式字段，以 --p 发送个性化并保留原文的空白与换行', () => {
    const value = Object.freeze({
      stylize: 0,
      chaos: 100,
      weird: 3000,
      quality: 0.25,
      profile: ' code1 code2 ',
      resolution: 'hd',
    } satisfies MidjourneyParameters);
    const prompt = '  山雨\n凌晨  ';
    const result = applyMidjourneyPrompt(prompt, value);
    expect(result).toBe(
      `${prompt}--stylize 0 --chaos 100 --weird 3000 --quality 0.25 --p code1 code2 --hd`,
    );
    expect(applyMidjourneyPrompt(result, value)).toBe(result);
  });

  it.each([0.25, 0.5, 1, 2])('序列化支持的画质 %s', (quality) => {
    expect(applyMidjourneyPrompt('景物', { quality })).toBe(`景物 --quality ${quality}`);
  });

  it.each([0, 0.125, 0.75, 1.5, 4, NaN, '0.25'])('忽略其他画质 %s', (quality) => {
    expect(applyMidjourneyPrompt('景物', { quality })).toBe('景物');
  });

  it.each([
    [{ raw: true }, ' --raw'],
    [{ resolution: 'hd' }, ' --hd'],
    [{ draft: true }, ' --draft'],
    [{ raw: false, draft: false }, ''],
    [{ raw: true, resolution: 'hd' }, ''],
    [{ raw: true, draft: true }, ''],
    [{ resolution: 'hd', draft: true }, ''],
    [{ raw: true, resolution: 'hd', draft: true }, ''],
  ] as const)('为模式 %j 追加至多一个标志', (settings, expected) => {
    expect(applyMidjourneyPrompt('景物', settings)).toBe('景物' + expected);
  });

  it('保留手写长短参数并追加未设置的字段', () => {
    const prompt = '原文 --S=250 --chaos 12\n--w 2 --q 4 --p hand-written --ar 7:5';
    expect(
      applyMidjourneyPrompt(prompt, {
        stylize: 500,
        chaos: 0,
        weird: 50,
        quality: 0.5,
        profile: 'other',
        resolution: 'hd',
      }),
    ).toBe(`${prompt} --hd`);
  });

  it.each(['--p', '--profile', '--personalize'])('手写 %s 优先于结构化个性化', (flag) => {
    const prompt = `景物 ${flag} user-code`;
    expect(applyMidjourneyPrompt(prompt, { profile: 'other' })).toBe(prompt);
  });

  it.each(['--raw', '--style raw', '--STYLE=RAW', '--hd', '--draft', '--sd', '--raw --draft'])(
    '保留手写模式 %s，其他结构化字段仍可追加',
    (manualMode) => {
      const prompt = `景物 ${manualMode}`;
      expect(applyMidjourneyPrompt(prompt, { draft: true, stylize: 0 })).toBe(
        `${prompt} --stylize 0`,
      );
    },
  );

  it('忽略旧结构化选项，同时保留用户手写标志', () => {
    const prompt = '景物 --seed 42 --iw 1 --thinking --ar 7:5';
    expect(
      applyMidjourneyPrompt(prompt, {
        seed: 88,
        iw: 2,
        sw: 100,
        thinking: true,
        no: 'water',
        sref: '7890',
        aspectRatio: '16:9',
        tile: 'x',
        speed: 'fast',
        resolution: 'sd',
        version: 7,
        stylize: 250,
      }),
    ).toBe(`${prompt} --stylize 250`);
  });

  it('未知参数和 URL 中的片段不占用同名前缀的设置', () => {
    const prompt = 'ref https://example.invalid/--raw --style expressive --stylized 20 --pinned';
    expect(applyMidjourneyPrompt(prompt, { stylize: 0, raw: true, profile: 'code' })).toBe(
      `${prompt} --stylize 0 --p code --raw`,
    );
  });

  it('忽略越界或无效值，支持合法边界值', () => {
    const prompt = '保持原文  ';
    expect(
      applyMidjourneyPrompt(prompt, {
        stylize: 1001,
        chaos: -1,
        weird: 3001,
        raw: 'true',
        draft: false,
        profile: '  ',
      }),
    ).toBe(prompt);
    expect(
      applyMidjourneyPrompt(prompt, {
        stylize: Infinity,
        chaos: NaN,
        weird: '0',
        resolution: '4k',
      }),
    ).toBe(prompt);
    expect(applyMidjourneyPrompt('景物', { stylize: 1000, chaos: 0, weird: 0 })).toBe(
      '景物 --stylize 1000 --chaos 0 --weird 0',
    );
    expect(applyMidjourneyPrompt(prompt, Object.create({ raw: true }))).toBe(prompt);
  });

  it.each(['code --v 7', 'code —draft', 'code\n--hd', 'code\nother', 'code\u0000other'])(
    '拒绝可注入参数或换行的个性化值 %j',
    (profile) =>
      expect(applyMidjourneyPrompt('景物', { profile, quality: 2 })).toBe('景物 --quality 2'),
  );

  it.each([undefined, null, 0, true, 'raw', [], {}])('缺少有效设置时保留原文 (%j)', (value) => {
    expect(applyMidjourneyPrompt('预览 \n', value)).toBe('预览 \n');
  });

  it('保留空白提示词', () => {
    expect(applyMidjourneyPrompt(' ', { raw: true })).toBe(' ');
  });
});

describe('Midjourney U/V 动作与操作合同', () => {
  it('优先读取目录 midjourneyAction，再按模型别名回退识别', () => {
    expect(midjourneyModelAction('MJ放大', { midjourneyAction: 'upscale' })).toBe('upscale');
    expect(midjourneyModelAction('MJ变体', { midjourneyAction: 'variation' })).toBe('variation');
    expect(midjourneyModelAction('mj_upscale')).toBe('upscale');
    expect(midjourneyModelAction('upstream/mj-variation')).toBe('variation');
    expect(midjourneyModelAction('mj_imagine')).toBe('imagine');
    expect(midjourneyModelAction('gpt-image-1')).toBeUndefined();
  });

  it('校验并解析 midjourneyOperation 与 midjourneySource', () => {
    const validOp = {
      action: 'upscale',
      index: 2,
      originTaskId: 'task_mj_origin_1',
      sourceNodeId: 'node_grid_1',
      sourceAssetId: 'asset_grid_1',
      sourceAssetVersion: 1,
    };
    expect(midjourneyOperationSchema.parse(validOp)).toEqual(validOp);
    expect(readMidjourneyOperation({ midjourneyOperation: validOp })).toEqual(validOp);
    expect(
      readMidjourneyOperation({
        midjourneyOperation: { action: 'upscale', index: 5, originTaskId: 'task_1' },
      }),
    ).toBeUndefined();
    expect(
      readMidjourneyOperation({
        midjourneyOperation: { action: 'variation', index: 1, originTaskId: 'bad task id' },
      }),
    ).toBeUndefined();

    const validSource = {
      originTaskId: 'task_mj_origin_1',
      index: 4,
      sourceNodeId: 'node_grid_1',
      credentialId: 'cred-1',
    };
    expect(midjourneySourceSchema.parse(validSource)).toEqual(validSource);
    expect(readMidjourneySource({ midjourneySource: validSource })).toEqual(validSource);
    expect(
      readMidjourneySource({ midjourneySource: { originTaskId: '', index: 1 } }),
    ).toBeUndefined();
  });
});
