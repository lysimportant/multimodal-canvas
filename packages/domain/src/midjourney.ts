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
    if (/(?:^|[^\p{L}\p{N}])mj[-_]?upscale(?=$|[^\p{L}\p{N}])/iu.test(modelAlias)) {
      return 'upscale';
    }
    if (/(?:^|[^\p{L}\p{N}])mj[-_]?variation(?=$|[^\p{L}\p{N}])/iu.test(modelAlias)) {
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

/** 从 parameters.midjourney 安全附加参数，保留手写参数及提示词原文。 */
export function applyMidjourneyPrompt(prompt: string, value: unknown): string {
  if (!prompt.trim() || !value || typeof value !== 'object' || Array.isArray(value)) return prompt;

  const settings = value as Partial<Record<keyof MidjourneyParameters, unknown>>;
  const read = (key: keyof MidjourneyParameters): unknown =>
    Object.hasOwn(settings, key) ? settings[key] : undefined;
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

  return suffix.length ? `${prompt}${/\s$/u.test(prompt) ? '' : ' '}${suffix.join(' ')}` : prompt;
}
