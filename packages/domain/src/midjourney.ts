import { z } from 'zod';

/** 可持久化在 parameters.midjourney 中的显式设置。 */
export type MidjourneyParameters = {
  stylize?: number;
  chaos?: number;
  weird?: number;
  quality?: number;
  raw?: boolean;
  draft?: boolean;
  profile?: string;
  resolution?: 'hd';
};

export const midjourneyChangeActions = ['upscale', 'variation'] as const;
export type MidjourneyChangeAction = (typeof midjourneyChangeActions)[number];

export const midjourneyQuadrants = [1, 2, 3, 4] as const;
export type MidjourneyQuadrant = (typeof midjourneyQuadrants)[number];

export const midjourneyResultActions = ['IMAGINE', 'UPSCALE', 'VARIATION'] as const;
export type MidjourneyResultAction = (typeof midjourneyResultActions)[number];

export type MidjourneyModelAction = 'imagine' | MidjourneyChangeAction;

export type MidjourneyMode = 'standard' | 'raw' | 'hd' | 'draft';

export const midjourneyPresetAspectRatios = [
  '1:1',
  '2:3',
  '3:2',
  '9:16',
  '16:9',
  '3:4',
  '4:3',
  '21:9',
  'auto',
] as const;

export type MidjourneyPresetAspectRatio = (typeof midjourneyPresetAspectRatios)[number];

export type ExtractedMidjourneyPromptParameters = {
  cleanedPrompt: string;
  hasBindings: boolean;
  aspectRatio?: MidjourneyPresetAspectRatio;
  midjourney: MidjourneyParameters;
  mode?: MidjourneyMode;
};

const midjourneyQuadrantSchema = z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]);

/** 持久化在放大/变体节点 parameters.midjourneyOperation 中的操作参数。 */
export const midjourneyOperationSchema = z
  .object({
    action: z.enum(midjourneyChangeActions),
    index: midjourneyQuadrantSchema,
    originTaskId: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .refine((value) => !/[\s\u0000-\u001f\u007f]/.test(value), 'invalid origin task id'),
    sourceNodeId: z.string().trim().min(1).max(160).optional(),
    sourceAssetId: z.string().trim().min(1).max(512).optional(),
    sourceAssetVersion: z.number().int().positive().optional(),
  })
  .strip();

export type MidjourneyOperation = z.infer<typeof midjourneyOperationSchema>;

/** 拆分四宫格生成子节点时记录的原任务身份与象限序号。 */
export const midjourneySourceSchema = z
  .object({
    originTaskId: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .refine((value) => !/[\s\u0000-\u001f\u007f]/.test(value), 'invalid origin task id'),
    index: midjourneyQuadrantSchema,
    sourceNodeId: z.string().trim().min(1).max(160).optional(),
    credentialId: z.string().trim().min(1).max(160).optional(),
  })
  .strip();

export type MidjourneySource = z.infer<typeof midjourneySourceSchema>;

/** 优先读取目录声明的 midjourneyAction，缺省时按模型别名推断。 */
export function midjourneyModelAction(
  modelAlias?: string,
  capabilities?: Readonly<Record<string, unknown>>,
): MidjourneyModelAction | undefined {
  const declared = capabilities?.midjourneyAction;
  if (declared === 'imagine' || declared === 'upscale' || declared === 'variation') {
    return declared;
  }
  if (typeof modelAlias === 'string') {
    if (/(?:^|[^\p{L}\p{N}])(?:mj|midjourney)[-_]?upscale(?=$|[^\p{L}\p{N}])/iu.test(modelAlias)) {
      return 'upscale';
    }
    if (
      /(?:^|[^\p{L}\p{N}])(?:mj|midjourney)[-_]?variation(?=$|[^\p{L}\p{N}])/iu.test(modelAlias)
    ) {
      return 'variation';
    }
  }
  return isMidjourneyModel(modelAlias) ? 'imagine' : undefined;
}

/** 从节点 parameters 安全读取放大/变体参数；缺省或非法时返回 undefined。 */
export function readMidjourneyOperation(parameters: unknown): MidjourneyOperation | undefined {
  if (!parameters || typeof parameters !== 'object' || Array.isArray(parameters)) {
    return undefined;
  }
  const raw = (parameters as Record<string, unknown>).midjourneyOperation;
  if (raw === undefined) return undefined;
  const parsed = midjourneyOperationSchema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

/** 从节点 data 安全读取四宫格拆分来源任务及象限；缺省或非法时返回 undefined。 */
export function readMidjourneySource(data: unknown): MidjourneySource | undefined {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return undefined;
  }
  const raw = (data as Record<string, unknown>).midjourneySource;
  if (raw === undefined) return undefined;
  const parsed = midjourneySourceSchema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

/** 品牌必须独立成词，或紧邻数字版本；渠道名可通过分隔符前缀。 */
export function isMidjourneyModel(alias?: string): boolean {
  return (
    alias !== undefined &&
    /(?:^|[^\p{L}\p{N}])(?:midjourney|mj|niji)(?:v?\d+)?(?=$|[^\p{L}\p{N}])/iu.test(alias)
  );
}

function numberInRange(value: unknown, max: number): string | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > max) {
    return undefined;
  }
  const decimal = String(value);
  const [significand, exponent] = decimal.split('e-');
  if (exponent === undefined) return decimal;
  return `0.${'0'.repeat(Number(exponent) - 1)}${significand!.replace('.', '')}`;
}

function profileArgument(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  // 个性化值可含多个代码，但不能引入新的参数或行。
  if (!text || /[\p{Cc}\p{Zl}\p{Zp}]|(?:^|\s)(?:--|[–—])/u.test(text)) {
    return undefined;
  }
  return text;
}

const presetAspectRatioSet = new Set<string>(midjourneyPresetAspectRatios);

function matchSameLineToken(
  prompt: string,
  afterFlag: number,
  lineEnd: number,
): { token: string; tokenEnd: number } | undefined {
  const slice = prompt.slice(afterFlag, lineEnd);
  const match = /^(?:[ \t]*=[ \t]*|[ \t]+)(\S+)/u.exec(slice);
  if (!match) return undefined;
  const token = match[1]!;
  return {
    token,
    tokenEnd: afterFlag + match.index + match[0].length,
  };
}

function parseNonNegativeNumber(token: string, max: number): number | undefined {
  if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/u.test(token)) return undefined;
  const num = Number(token);
  if (!Number.isFinite(num) || num < 0 || num > max) return undefined;
  return num;
}

function stripPromptRemovals(
  prompt: string,
  removals: readonly { start: number; end: number }[],
): string {
  if (!removals.length) return prompt;
  const sorted = [...removals].sort((left, right) => left.start - right.start);
  const parts = prompt.match(/[^\r\n]*(?:\r\n|\n|\r)?/gu) ?? [prompt];
  const lines: { text: string; ending: string; hadRemoval: boolean; cleaned: string }[] = [];
  let offset = 0;

  for (const part of parts) {
    if (!part) continue;
    const endingMatch = /(\r\n|\n|\r)$/u.exec(part);
    const ending = endingMatch?.[1] ?? '';
    const text = ending ? part.slice(0, -ending.length) : part;
    const lineStart = offset;
    const lineEnd = offset + text.length;
    offset += part.length;

    const lineRemovals = sorted
      .filter((item) => item.start >= lineStart && item.end <= lineEnd)
      .map((item) => ({ start: item.start - lineStart, end: item.end - lineStart }));

    if (!lineRemovals.length) {
      lines.push({ text, ending, hadRemoval: false, cleaned: text });
      continue;
    }

    const merged: { start: number; end: number }[] = [];
    for (const item of lineRemovals) {
      const prev = merged[merged.length - 1];
      if (prev && !/\S/u.test(text.slice(prev.end, item.start))) {
        prev.end = item.end;
      } else {
        merged.push({ ...item });
      }
    }

    let acc = text.slice(0, merged[0]!.start);
    for (let index = 0; index < merged.length; index++) {
      const nextStart = merged[index + 1]?.start ?? text.length;
      const nextSeg = text.slice(merged[index]!.end, nextStart);
      if (!/\S/u.test(acc)) {
        acc = nextSeg.replace(/^[ \t]+/u, '');
      } else if (!/\S/u.test(nextSeg)) {
        acc = acc.replace(/[ \t]+$/u, '');
      } else if (/[ \t]$/u.test(acc) && /^[ \t]/u.test(nextSeg)) {
        acc = `${acc.replace(/[ \t]+$/u, ' ')}${nextSeg.replace(/^[ \t]+/u, '')}`;
      } else {
        acc += nextSeg;
      }
    }

    lines.push({ text, ending, hadRemoval: true, cleaned: acc });
  }

  let out = '';
  let removedTrailingLine = false;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    if (line.hadRemoval && !/\S/u.test(line.cleaned)) {
      if (index === lines.length - 1) removedTrailingLine = true;
      continue;
    }
    removedTrailingLine = false;
    out += `${line.cleaned}${line.ending}`;
  }

  if (removedTrailingLine) {
    out = out.replace(/(?:\r\n|\n|\r)+$/u, '');
  }
  return out;
}

/**
 * 从粘贴的 Midjourney 提示词中提取面板可接管的参数，并将其从正文剥离。
 * 越界值、非预设比例、裸 `--p` 及未知参数保留在原文中不剥离。
 */
export function extractMidjourneyPromptParameters(
  prompt: string,
): ExtractedMidjourneyPromptParameters {
  if (!prompt) {
    return { cleanedPrompt: prompt, hasBindings: false, midjourney: {} };
  }

  const matches = Array.from(prompt.matchAll(/(?:^|\s)--([a-z][a-z0-9-]*)(?=$|[\s=])/gi));
  if (!matches.length) {
    return { cleanedPrompt: prompt, hasBindings: false, midjourney: {} };
  }

  const removals: { start: number; end: number }[] = [];
  const midjourney: MidjourneyParameters = {};
  let aspectRatio: MidjourneyPresetAspectRatio | undefined;
  let mode: MidjourneyMode | undefined;

  for (let index = 0; index < matches.length; index++) {
    const match = matches[index]!;
    const flag = match[1]!.toLowerCase();
    const flagStart = match.index! + match[0].indexOf('--');
    const afterFlag = match.index! + match[0].length;
    const nextMatch = matches[index + 1];
    const nextFlagStart = nextMatch ? nextMatch.index! + nextMatch[0].indexOf('--') : prompt.length;
    const newlineOffset = prompt.slice(afterFlag).search(/\r|\n/u);
    const lineEnd = newlineOffset === -1 ? prompt.length : afterFlag + newlineOffset;
    const boundaryEnd = Math.min(nextFlagStart, lineEnd);

    if (flag === 'ar' || flag === 'aspect') {
      const matched = matchSameLineToken(prompt, afterFlag, boundaryEnd);
      if (matched) {
        const normalized = matched.token.toLowerCase();
        if (presetAspectRatioSet.has(normalized)) {
          aspectRatio = normalized as MidjourneyPresetAspectRatio;
          removals.push({ start: flagStart, end: matched.tokenEnd });
        }
      }
      continue;
    }

    if (flag === 'stylize' || flag === 's') {
      const matched = matchSameLineToken(prompt, afterFlag, boundaryEnd);
      const parsed = matched ? parseNonNegativeNumber(matched.token, 1000) : undefined;
      if (matched && parsed !== undefined) {
        midjourney.stylize = Math.round(parsed);
        removals.push({ start: flagStart, end: matched.tokenEnd });
      }
      continue;
    }

    if (flag === 'weird' || flag === 'w') {
      const matched = matchSameLineToken(prompt, afterFlag, boundaryEnd);
      const parsed = matched ? parseNonNegativeNumber(matched.token, 3000) : undefined;
      if (matched && parsed !== undefined) {
        midjourney.weird = Math.round(parsed);
        removals.push({ start: flagStart, end: matched.tokenEnd });
      }
      continue;
    }

    if (flag === 'chaos' || flag === 'c') {
      const matched = matchSameLineToken(prompt, afterFlag, boundaryEnd);
      const parsed = matched ? parseNonNegativeNumber(matched.token, 100) : undefined;
      if (matched && parsed !== undefined) {
        midjourney.chaos = Math.round(parsed);
        removals.push({ start: flagStart, end: matched.tokenEnd });
      }
      continue;
    }

    if (flag === 'quality' || flag === 'q') {
      const matched = matchSameLineToken(prompt, afterFlag, boundaryEnd);
      const parsed = matched ? parseNonNegativeNumber(matched.token, 2) : undefined;
      if (matched && (parsed === 0.25 || parsed === 0.5 || parsed === 1 || parsed === 2)) {
        midjourney.quality = parsed;
        removals.push({ start: flagStart, end: matched.tokenEnd });
      }
      continue;
    }

    if (flag === 'raw' || flag === 'hd' || flag === 'draft' || flag === 'sd') {
      if (prompt[afterFlag] === '=') continue;
      mode = flag === 'sd' ? 'standard' : flag;
      removals.push({ start: flagStart, end: afterFlag });
      continue;
    }

    if (flag === 'style') {
      const matched = matchSameLineToken(prompt, afterFlag, boundaryEnd);
      if (matched && matched.token.toLowerCase() === 'raw') {
        mode = 'raw';
        removals.push({ start: flagStart, end: matched.tokenEnd });
      }
      continue;
    }

    if (flag === 'p' || flag === 'profile' || flag === 'personalize') {
      const argScanStart = prompt[afterFlag] === '=' ? afterFlag + 1 : afterFlag;
      const rawArg = prompt.slice(argScanStart, boundaryEnd);
      const trimmedRight = rawArg.replace(/[ \t]+$/u, '');
      const profile = profileArgument(trimmedRight);
      if (profile !== undefined) {
        midjourney.profile = profile;
        removals.push({ start: flagStart, end: argScanStart + trimmedRight.length });
      }
    }
  }

  const hasBindings =
    aspectRatio !== undefined || mode !== undefined || Object.keys(midjourney).length > 0;
  return {
    cleanedPrompt: stripPromptRemovals(prompt, removals),
    hasBindings,
    ...(aspectRatio !== undefined ? { aspectRatio } : {}),
    midjourney,
    ...(mode !== undefined ? { mode } : {}),
  };
}

function aspectRatioArgument(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!/^\d+(?:\.\d+)?:\d+(?:\.\d+)?$/u.test(trimmed)) return undefined;
  return trimmed;
}

/** 从 parameters.midjourney 与可选图片比例安全附加参数，保留手写参数及提示词原文。 */
export function applyMidjourneyPrompt(
  prompt: string,
  value: unknown,
  aspectRatio?: unknown,
): string {
  if (!prompt.trim()) return prompt;
  const settings =
    value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Partial<Record<keyof MidjourneyParameters, unknown>>)
      : undefined;
  const ratioArg = aspectRatioArgument(aspectRatio);
  if (!settings && !ratioArg) return prompt;

  const read = (key: keyof MidjourneyParameters): unknown =>
    settings && Object.hasOwn(settings, key) ? settings[key] : undefined;
  const manualFlags = new Set(
    Array.from(prompt.matchAll(/(?:^|\s)--([a-z][a-z0-9-]*)(?=$|[\s=])/gi), ([, flag]) =>
      flag!.toLowerCase(),
    ),
  );
  const suffix: string[] = [];

  function add(
    flag: string,
    arg: string | true | undefined,
    aliases: readonly string[] = [],
  ): void {
    if (
      arg === undefined ||
      manualFlags.has(flag) ||
      aliases.some((name) => manualFlags.has(name))
    ) {
      return;
    }
    suffix.push(arg === true ? `--${flag}` : `--${flag} ${arg}`);
  }

  add('ar', ratioArg, ['aspect']);
  if (settings) {
    add('stylize', numberInRange(read('stylize'), 1000), ['s']);
    add('chaos', numberInRange(read('chaos'), 100), ['c']);
    add('weird', numberInRange(read('weird'), 3000), ['w']);
    const quality = read('quality');
    add(
      'quality',
      quality === 0.25 || quality === 0.5 || quality === 1 || quality === 2
        ? String(quality)
        : undefined,
      ['q'],
    );
    add('p', profileArgument(read('profile')), ['profile', 'personalize']);

    const modes: string[] = [];
    if (read('raw') === true) modes.push('raw');
    if (read('resolution') === 'hd') modes.push('hd');
    if (read('draft') === true) modes.push('draft');
    const legacyRaw = /(?:^|\s)--style(?:\s+|=)raw(?=$|\s)/i.test(prompt);
    // 同时启用多个模式的旧数据按标准模式处理，不猜测用户的选择。
    if (modes.length === 1 && !legacyRaw) {
      add(modes[0]!, true, ['raw', 'hd', 'draft', 'sd']);
    }
  }

  return suffix.length ? `${prompt}${/\s$/u.test(prompt) ? '' : ' '}${suffix.join(' ')}` : prompt;
}
