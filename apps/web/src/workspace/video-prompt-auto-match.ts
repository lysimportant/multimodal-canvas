import {
  defaultResourceDisplayName,
  mentionDisplayName,
  promptDocumentSchema,
  type Asset,
  type MediaType,
  type NodeResourceRef,
  type PromptBlock,
  type PromptDocument,
  type PromptMention,
} from '@multimodal-canvas/domain';

import { canPromoteResourceNameAt, createPromptMentionId } from '../resource-mention-sync';
import { promptResourceRowName, type ConnectedPromptAsset } from './connected-prompt-assets';

export type AutoMatchVideoPromptResult = {
  document: PromptDocument;
  insertedCount: number;
  matchedCanvasSourceNodeIds: string[];
  unavailableCanvasSourceNodeIds: string[];
  skippedAmbiguousNames: string[];
  skippedUnavailableNames: string[];
};

type CollectedResourceEntry = {
  key: string;
  assetId: string;
  assetVersion?: number;
  mediaType: MediaType;
  name: string;
  unavailable: boolean;
  sourceNodeId?: string;
  fromCanvas?: boolean;
};

type MatchableResource = {
  assetId: string;
  assetVersion: number;
  mediaType: MediaType;
  name: string;
  sourceNodeId?: string;
  fromCanvas?: boolean;
};

type QuoteInterval = {
  start: number;
  end: number;
};

function resourceIdentity(assetId: string, assetVersion?: number): string {
  return JSON.stringify([assetId, assetVersion]);
}

function safeStemAlias(name: string): string | null {
  const stem = defaultResourceDisplayName(name).trim();
  if (!stem || stem === name) return null;
  if (/^\d+$/u.test(stem)) return null;
  if (stem.length < 2 && /^[\x00-\x7f]+$/.test(stem)) return null;
  return stem;
}

function textMentionsNameOutsideQuotes(
  blocks: readonly PromptBlock[],
  blockStartOffsets: readonly number[],
  intervals: readonly QuoteInterval[],
  name: string,
): boolean {
  for (let blockIndex = 0; blockIndex < blocks.length; blockIndex += 1) {
    const block = blocks[blockIndex]!;
    if (block.type !== 'text') continue;
    const text = block.text;
    const blockStartOffset = blockStartOffsets[blockIndex] ?? 0;
    let from = 0;
    while (from < text.length) {
      const pos = text.indexOf(name, from);
      if (pos < 0) break;
      const end = pos + name.length;
      if (
        canPromoteResourceNameAt(text, pos, end, name) &&
        !overlapsQuoteInterval(intervals, blockStartOffset + pos, blockStartOffset + end)
      ) {
        return true;
      }
      from = pos + 1;
    }
  }
  return false;
}

function collectMatchableResources(input: {
  document: PromptDocument;
  assets: readonly Asset[];
  connectedAssets: readonly ConnectedPromptAsset[];
  canvasAssets: readonly ConnectedPromptAsset[];
  resourceRefs: readonly NodeResourceRef[];
  blockStartOffsets: readonly number[];
  intervals: readonly QuoteInterval[];
}): {
  matchable: MatchableResource[];
  skippedAmbiguousNames: string[];
  skippedUnavailableNames: string[];
  unavailableCanvasSourceNodeIds: string[];
} {
  const {
    document,
    assets,
    connectedAssets,
    canvasAssets,
    resourceRefs,
    blockStartOffsets,
    intervals,
  } = input;
  const entries = new Map<string, CollectedResourceEntry>();

  const upsertEntry = (entry: CollectedResourceEntry) => {
    const refs = resourceRefs.filter(
      (ref) => resourceIdentity(ref.assetId, ref.assetVersion) === entry.key,
    );
    const previous = entries.get(entry.key);
    entries.set(entry.key, {
      ...(previous ?? entry),
      name: refs[0]?.name ?? previous?.name ?? entry.name,
      unavailable: Boolean(previous?.unavailable || entry.unavailable),
    });
  };

  for (const reference of resourceRefs) {
    if (!reference.attached) continue;
    const catalog = assets.find((asset) => asset.id === reference.assetId);
    const connected = connectedAssets.find(
      (asset) => asset.id === reference.assetId && asset.assetVersion === reference.assetVersion,
    );
    upsertEntry({
      key: resourceIdentity(reference.assetId, reference.assetVersion),
      assetId: reference.assetId,
      assetVersion: reference.assetVersion,
      mediaType: reference.mediaType,
      name: reference.name,
      unavailable: Boolean(
        connected?.versionUnavailable ||
        reference.assetVersion === undefined ||
        catalog?.archivedAt ||
        catalog?.status === 'archived' ||
        connected?.status === 'archived',
      ),
    });
  }

  for (const block of document.blocks) {
    if (block.type !== 'mention') continue;
    const catalog = assets.find((asset) => asset.id === block.assetId);
    const connected = connectedAssets.find(
      (asset) => asset.id === block.assetId && asset.assetVersion === block.assetVersion,
    );
    upsertEntry({
      key: resourceIdentity(block.assetId, block.assetVersion),
      assetId: block.assetId,
      assetVersion: block.assetVersion,
      mediaType: block.mediaType,
      name: connected?.referenceName ?? connected?.sourceDisplayName ?? mentionDisplayName(block),
      unavailable: Boolean(
        block.placeholder ||
        block.placeholderReason ||
        connected?.versionUnavailable ||
        block.assetVersion === undefined ||
        catalog?.archivedAt ||
        catalog?.status === 'archived' ||
        connected?.status === 'archived',
      ),
    });
  }

  for (const connected of connectedAssets) {
    const catalog = assets.find((asset) => asset.id === connected.id);
    const name = connected.referenceName ?? defaultResourceDisplayName(connected.name);
    upsertEntry({
      key: resourceIdentity(connected.id, connected.assetVersion),
      assetId: connected.id,
      assetVersion: connected.assetVersion,
      mediaType: connected.mediaType,
      name,
      unavailable: Boolean(
        connected.versionUnavailable ||
        connected.assetVersion === undefined ||
        catalog?.archivedAt ||
        catalog?.status === 'archived' ||
        connected.status === 'archived',
      ),
    });
  }

  const connectedByKey = new Map(
    connectedAssets.map((asset) => [resourceIdentity(asset.id, asset.assetVersion), asset]),
  );
  const byName = new Map<string, CollectedResourceEntry[]>();
  for (const entry of entries.values()) {
    if (entry.mediaType === 'text') continue;
    // 合并已保存名称和 mention 后才投影；每个版本只按引用行最终可见的一个名称匹配。
    const trimmedName = promptResourceRowName(entry.name, connectedByKey.get(entry.key)).trim();
    if (!trimmedName) continue;
    const normalized = { ...entry, name: trimmedName };
    const list = byName.get(trimmedName);
    if (list) list.push(normalized);
    else byName.set(trimmedName, [normalized]);
  }

  const matchable: MatchableResource[] = [];
  const skippedAmbiguousNames: string[] = [];
  const skippedUnavailableNames: string[] = [];
  const unavailableCanvasSourceNodeIds: string[] = [];
  const unavailableCanvasSourceNodeIdSet = new Set<string>();
  const reservedNames = new Set<string>();

  for (const [name, list] of byName.entries()) {
    reservedNames.add(name);
    if (list.length > 1) {
      skippedAmbiguousNames.push(name);
      continue;
    }
    const item = list[0]!;
    if (item.unavailable || item.assetVersion === undefined) {
      skippedUnavailableNames.push(name);
      continue;
    }
    matchable.push({
      assetId: item.assetId,
      assetVersion: item.assetVersion,
      mediaType: item.mediaType,
      name,
    });
  }

  // 第二优先级：画布其他可用节点，仅按节点标题匹配，不覆盖或污染当前节点资源。
  const canvasEntries = new Map<string, CollectedResourceEntry>();
  for (const canvasAsset of canvasAssets) {
    if (canvasAsset.mediaType === 'text') continue;
    const key = resourceIdentity(canvasAsset.id, canvasAsset.assetVersion);
    if (entries.has(key) || canvasEntries.has(key)) continue;
    const catalog = assets.find((asset) => asset.id === canvasAsset.id);
    const trimmedName = (
      canvasAsset.referenceName ?? defaultResourceDisplayName(canvasAsset.name)
    ).trim();
    if (!trimmedName || reservedNames.has(trimmedName)) continue;
    canvasEntries.set(key, {
      key,
      assetId: canvasAsset.id,
      assetVersion: canvasAsset.assetVersion,
      mediaType: canvasAsset.mediaType,
      name: trimmedName,
      sourceNodeId: canvasAsset.sourceNodeId,
      fromCanvas: true,
      unavailable: Boolean(
        canvasAsset.versionUnavailable ||
        canvasAsset.assetVersion === undefined ||
        catalog?.archivedAt ||
        catalog?.status === 'archived' ||
        canvasAsset.status === 'archived',
      ),
    });
  }

  const canvasByName = new Map<string, CollectedResourceEntry[]>();
  for (const entry of canvasEntries.values()) {
    const list = canvasByName.get(entry.name);
    if (list) list.push(entry);
    else canvasByName.set(entry.name, [entry]);
  }

  for (const [name, list] of canvasByName.entries()) {
    reservedNames.add(name);
    if (list.length > 1) {
      if (textMentionsNameOutsideQuotes(document.blocks, blockStartOffsets, intervals, name)) {
        skippedAmbiguousNames.push(name);
      }
      continue;
    }
    const item = list[0]!;
    if (item.unavailable || item.assetVersion === undefined) {
      if (textMentionsNameOutsideQuotes(document.blocks, blockStartOffsets, intervals, name)) {
        skippedUnavailableNames.push(name);
        const catalog = assets.find((asset) => asset.id === item.assetId);
        const sourceCanvasAsset = canvasAssets.find(
          (asset) => asset.sourceNodeId === item.sourceNodeId && asset.id === item.assetId,
        );
        const isArchived =
          catalog?.archivedAt ||
          catalog?.status === 'archived' ||
          sourceCanvasAsset?.status === 'archived';
        if (
          item.assetVersion === undefined &&
          !sourceCanvasAsset?.versionUnavailable &&
          !isArchived &&
          item.sourceNodeId &&
          !unavailableCanvasSourceNodeIdSet.has(item.sourceNodeId)
        ) {
          unavailableCanvasSourceNodeIdSet.add(item.sourceNodeId);
          unavailableCanvasSourceNodeIds.push(item.sourceNodeId);
        }
      }
      continue;
    }
    matchable.push({
      assetId: item.assetId,
      assetVersion: item.assetVersion,
      mediaType: item.mediaType,
      name,
      ...(item.sourceNodeId ? { sourceNodeId: item.sourceNodeId } : {}),
      fromCanvas: true,
    });
  }

  // 次级去扩展名别名：仅当主名带常见媒体扩展名且去后缀名安全唯一、未被占用时注册。
  const stemCandidates = new Map<string, MatchableResource[]>();
  for (const candidate of matchable) {
    const stem = safeStemAlias(candidate.name);
    if (!stem || reservedNames.has(stem)) continue;
    const list = stemCandidates.get(stem);
    if (list) list.push(candidate);
    else stemCandidates.set(stem, [candidate]);
  }
  for (const [stem, list] of stemCandidates.entries()) {
    if (list.length !== 1) continue;
    matchable.push({ ...list[0]!, name: stem });
  }

  matchable.sort((left, right) => right.name.length - left.name.length);
  return {
    matchable,
    skippedAmbiguousNames,
    skippedUnavailableNames,
    unavailableCanvasSourceNodeIds,
  };
}

function collectDialogueQuoteIntervals(blocks: readonly PromptBlock[]): {
  blockStartOffsets: number[];
  intervals: QuoteInterval[];
} {
  const blockStartOffsets: number[] = [];
  let combined = '';
  for (const block of blocks) {
    blockStartOffsets.push(combined.length);
    if (block.type === 'text') combined += block.text;
  }

  const intervals: QuoteInterval[] = [];
  const cornerStack: number[] = [];
  const doubleCornerStack: number[] = [];
  const curlyStack: number[] = [];

  for (let i = 0; i < combined.length; i += 1) {
    const ch = combined[i]!;
    if (ch === '「') cornerStack.push(i);
    else if (ch === '」') {
      const start = cornerStack.pop();
      if (start !== undefined) intervals.push({ start, end: i });
    } else if (ch === '『') doubleCornerStack.push(i);
    else if (ch === '』') {
      const start = doubleCornerStack.pop();
      if (start !== undefined) intervals.push({ start, end: i });
    } else if (ch === '“') curlyStack.push(i);
    else if (ch === '”') {
      const start = curlyStack.pop();
      if (start !== undefined) intervals.push({ start, end: i });
    }
  }

  intervals.sort((left, right) => left.start - right.start);
  return { blockStartOffsets, intervals };
}

function overlapsQuoteInterval(
  intervals: readonly QuoteInterval[],
  start: number,
  end: number,
): boolean {
  for (const interval of intervals) {
    if (interval.start >= end) break;
    if (interval.end >= start) return true;
  }
  return false;
}

function sameResourceMention(mention: PromptMention, candidate: MatchableResource): boolean {
  return (
    mention.assetId === candidate.assetId &&
    mention.assetVersion === candidate.assetVersion &&
    mention.mediaType === candidate.mediaType
  );
}

function findNextMention(blocks: readonly PromptBlock[], blockIndex: number): PromptMention | null {
  for (let i = blockIndex + 1; i < blocks.length; i += 1) {
    const next = blocks[i]!;
    if (next.type === 'text') {
      if (next.text.length === 0) continue;
      return null;
    }
    if (next.executionOnly) continue;
    return next;
  }
  return null;
}

/**
 * 按当前节点资源栏及画布其他可用节点的名称，自动在视频提示词正文（对白引号之外）
 * 对应名称前插入内联资源引用；当前节点资源优先，并返回本次命中的画布来源节点 ID。
 */
export function autoMatchVideoPromptReferences(input: {
  document: PromptDocument;
  assets?: readonly Asset[];
  connectedAssets?: readonly ConnectedPromptAsset[];
  canvasAssets?: readonly ConnectedPromptAsset[];
  resourceRefs?: readonly NodeResourceRef[];
}): AutoMatchVideoPromptResult {
  const {
    document,
    assets = [],
    connectedAssets = [],
    canvasAssets = [],
    resourceRefs = [],
  } = input;
  const { blockStartOffsets, intervals } = collectDialogueQuoteIntervals(document.blocks);
  const {
    matchable,
    skippedAmbiguousNames,
    skippedUnavailableNames,
    unavailableCanvasSourceNodeIds,
  } = collectMatchableResources({
    document,
    assets,
    connectedAssets,
    canvasAssets,
    resourceRefs,
    blockStartOffsets,
    intervals,
  });

  if (matchable.length === 0) {
    return {
      document,
      insertedCount: 0,
      matchedCanvasSourceNodeIds: [],
      unavailableCanvasSourceNodeIds,
      skippedAmbiguousNames,
      skippedUnavailableNames,
    };
  }

  const usedMentionIds = new Set<string>();
  for (const block of document.blocks) {
    if (block.type === 'mention') usedMentionIds.add(block.mentionId);
  }

  const nextBlocks: PromptBlock[] = [];
  const matchedCanvasSourceNodeIds: string[] = [];
  const matchedCanvasSourceNodeIdSet = new Set<string>();
  let insertedCount = 0;
  let prevMention: PromptMention | null = null;

  for (let blockIndex = 0; blockIndex < document.blocks.length; blockIndex += 1) {
    const block = document.blocks[blockIndex]!;
    if (block.type === 'mention') {
      nextBlocks.push(block);
      if (!block.executionOnly) prevMention = block;
      continue;
    }

    const text = block.text;
    const blockStartOffset = blockStartOffsets[blockIndex] ?? 0;
    const nextMention = findNextMention(document.blocks, blockIndex);
    let cursor = 0;
    let pendingSpace = false;
    let pos = 0;

    while (pos < text.length) {
      if (overlapsQuoteInterval(intervals, blockStartOffset + pos, blockStartOffset + pos + 1)) {
        pos += 1;
        continue;
      }

      let matched: MatchableResource | null = null;
      for (const candidate of matchable) {
        const end = pos + candidate.name.length;
        if (
          text.startsWith(candidate.name, pos) &&
          canPromoteResourceNameAt(text, pos, end, candidate.name) &&
          !overlapsQuoteInterval(intervals, blockStartOffset + pos, blockStartOffset + end)
        ) {
          matched = candidate;
          break;
        }
      }

      if (!matched) {
        pos += 1;
        continue;
      }

      const end = pos + matched.name.length;
      const alreadyPreceded =
        cursor === 0 &&
        /^[ \t]*$/.test(text.slice(0, pos)) &&
        prevMention !== null &&
        sameResourceMention(prevMention, matched);
      const alreadyFollowed =
        /^[ \t]*$/.test(text.slice(end)) &&
        nextMention !== null &&
        sameResourceMention(nextMention, matched);

      if (alreadyPreceded || alreadyFollowed) {
        pos = end;
        continue;
      }

      if (pos > cursor) {
        nextBlocks.push({
          type: 'text',
          text: `${pendingSpace ? ' ' : ''}${text.slice(cursor, pos)}`,
        });
      }

      const mentionId = createPromptMentionId(usedMentionIds);
      usedMentionIds.add(mentionId);
      nextBlocks.push({
        type: 'mention',
        inline: true,
        mentionId,
        assetId: matched.assetId,
        assetVersion: matched.assetVersion,
        mediaType: matched.mediaType,
        label: matched.name,
      });

      if (
        matched.fromCanvas &&
        matched.sourceNodeId &&
        !matchedCanvasSourceNodeIdSet.has(matched.sourceNodeId)
      ) {
        matchedCanvasSourceNodeIdSet.add(matched.sourceNodeId);
        matchedCanvasSourceNodeIds.push(matched.sourceNodeId);
      }

      insertedCount += 1;
      cursor = pos;
      pendingSpace = true;
      pos = end;
    }

    if (cursor === 0 && !pendingSpace) {
      nextBlocks.push(block);
    } else if (cursor < text.length) {
      nextBlocks.push({
        type: 'text',
        text: `${pendingSpace ? ' ' : ''}${text.slice(cursor)}`,
      });
    }

    if (text.length > 0) prevMention = null;
  }

  if (insertedCount === 0) {
    return {
      document,
      insertedCount: 0,
      matchedCanvasSourceNodeIds: [],
      unavailableCanvasSourceNodeIds,
      skippedAmbiguousNames,
      skippedUnavailableNames,
    };
  }

  const nextDocument = promptDocumentSchema.parse({ version: 1, blocks: nextBlocks });
  return {
    document: nextDocument,
    insertedCount,
    matchedCanvasSourceNodeIds,
    unavailableCanvasSourceNodeIds,
    skippedAmbiguousNames,
    skippedUnavailableNames,
  };
}
