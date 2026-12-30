import type { Asset, MediaType } from '@multimodal-canvas/domain';

import type { AssetFlowNode } from './canvas-utils';

export const DEFAULT_PROJECT_NAME = '未命名项目';
export const SUCCESS_NOTICE_DISMISS_MS = 3200;

export const canvasBackgroundValues = ['dots', 'lines', 'cross', 'blank', 'image'] as const;
export type CanvasBackground = (typeof canvasBackgroundValues)[number];

export type ProjectSummary = {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  archivedAt?: string;
};

export type Notice = { kind: 'error' | 'success'; message: string };

const mediaLabels: Record<MediaType, string> = {
  text: '文字',
  image: '图片',
  audio: '音频',
  video: '视频',
};

/** Keep project creation and the project switcher consistent about blank names. */
export function normalizeProjectName(value: string, fallback = DEFAULT_PROJECT_NAME): string {
  return value.trim() || fallback;
}

const MAX_NODE_LABEL_LENGTH = 120;

/**
 * 为新建节点生成在当前画布中唯一且可读的默认名称。
 * @param baseLabel 节点类型的基础名称。
 * @param existingLabels 当前画布已有节点名称。
 * @returns 未占用的节点名称。
 */
export function createUniqueNodeLabel(
  baseLabel: string,
  existingLabels: readonly string[],
): string {
  const occupied = new Set(existingLabels);
  if (!occupied.has(baseLabel)) return baseLabel;
  let suffix = 2;
  while (occupied.has(`${baseLabel} ${suffix}`)) suffix += 1;
  return `${baseLabel} ${suffix}`;
}

/**
 * 复制或粘贴节点时生成递增且唯一的名称。
 * 末尾为 1–9 位数字时直接 +1（保留前导零宽度），否则追加「 2」「 3」…
 */
export function createIncrementedNodeLabel(
  label: string,
  existingLabels: Iterable<string>,
): string {
  const trimmed = label.trim() || '节点';
  const occupied = new Set(existingLabels);
  const trailingNumber = /^(.*?)(\s*)(\d+)$/.exec(trimmed);
  if (trailingNumber && trailingNumber[1].length > 0 && trailingNumber[3].length <= 9) {
    const [, prefix, separator, digits] = trailingNumber;
    const start = Number(digits);
    const padWidth = digits.startsWith('0') && digits.length > 1 ? digits.length : 0;
    let next = start + 1;
    while (true) {
      const formatted = padWidth > 0 ? String(next).padStart(padWidth, '0') : String(next);
      const maxPrefixLength = Math.max(
        0,
        MAX_NODE_LABEL_LENGTH - separator.length - formatted.length,
      );
      const candidate = `${prefix.slice(0, maxPrefixLength)}${separator}${formatted}`;
      if (!occupied.has(candidate)) return candidate;
      next += 1;
    }
  }
  let suffix = 2;
  while (true) {
    const tail = ` ${suffix}`;
    const maxBaseLength = Math.max(0, MAX_NODE_LABEL_LENGTH - tail.length);
    const candidate = `${trimmed.slice(0, maxBaseLength)}${tail}`;
    if (!occupied.has(candidate)) return candidate;
    suffix += 1;
  }
}

export type CatalogCredentialCandidate = {
  id: string;
  mediaTypes: readonly MediaType[];
  credentialId?: string;
  availability?: string;
};

/**
 * 校验或唯一补齐模型所属分组的 `credentialId`。
 * 显式传入了 `preferredCredentialId` 时仅在目录确实匹配时保留，绝不静默切换到其它分组；
 * 未传入时仅当当前目录中该模型唯一对应一个可用分组（或唯一分组）时才返回，多分组同名时不猜测。
 */
export function resolveCatalogCredentialIdForSelection(
  catalog: readonly CatalogCredentialCandidate[],
  mediaType: MediaType,
  modelAlias?: string,
  preferredCredentialId?: string,
): string | undefined {
  const alias = modelAlias?.trim();
  if (!alias) return undefined;
  const matches = catalog.filter(
    (entry) =>
      entry.id === alias &&
      entry.mediaTypes.includes(mediaType) &&
      Boolean(entry.credentialId?.trim()),
  );
  const preferred = preferredCredentialId?.trim();
  if (preferred) {
    return matches.some((entry) => entry.credentialId?.trim() === preferred)
      ? preferred
      : undefined;
  }
  const availableIds = new Set(
    matches
      .filter((entry) => entry.availability !== 'unavailable')
      .map((entry) => entry.credentialId!.trim()),
  );
  if (availableIds.size === 1) {
    return [...availableIds][0];
  }
  const allIds = new Set(matches.map((entry) => entry.credentialId!.trim()));
  if (allIds.size === 1) {
    return [...allIds][0];
  }
  return undefined;
}

/** Parse persisted UI state without allowing an unknown value into React Flow. */
export function parseCanvasBackground(value: string | null | undefined): CanvasBackground {
  return canvasBackgroundValues.includes(value as CanvasBackground)
    ? (value as CanvasBackground)
    : 'dots';
}

export function findProject(
  projects: readonly ProjectSummary[],
  projectId: string | null | undefined,
): ProjectSummary | undefined {
  return projectId ? projects.find((project) => project.id === projectId) : undefined;
}

/** A switch is a no-op while loading or when the requested project is already active. */
export function canSwitchProject(
  currentProjectId: string | null,
  requestedProjectId: string,
  isLoading: boolean,
): boolean {
  return !isLoading && currentProjectId !== requestedProjectId;
}

export function getNoticeAutoDismissMs(notice: Notice | null): number | null {
  return notice?.kind === 'success' ? SUCCESS_NOTICE_DISMISS_MS : null;
}

export function createSourceFlowNode(
  asset: Pick<Asset, 'id' | 'name' | 'mediaType' | 'contentUrl' | 'mimeType'>,
  position: { x: number; y: number },
  createId: () => string = () => crypto.randomUUID(),
): AssetFlowNode {
  return {
    id: `node_${asset.id}_${createId()}`,
    type: asset.mediaType,
    position,
    data: {
      label: asset.name,
      mediaType: asset.mediaType,
      mode: 'source',
      assetId: asset.id,
      contentUrl: asset.contentUrl,
      mimeType: asset.mimeType,
    },
  } as AssetFlowNode;
}

export function createGenerateFlowNode(
  mediaType: MediaType,
  position: { x: number; y: number },
  createId: () => string = () => crypto.randomUUID(),
): AssetFlowNode {
  return {
    id: `node_${mediaType}_${createId()}`,
    type: mediaType,
    position,
    data: {
      label: `${mediaLabels[mediaType]}生成节点`,
      mediaType,
      mode: 'generate',
    },
  } as AssetFlowNode;
}
