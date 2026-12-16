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
};

type MatchableResource = {
  assetId: string;
  assetVersion: number;
  mediaType: MediaType;
  name: string;
};

type QuoteInterval = {
  start: number;
  end: number;
};

function resourceIdentity(assetId: string, assetVersion?: number): string {
  return JSON.stringify([assetId, assetVersion]);
}

function collectMatchableResources(input: {
  document: PromptDocument;
  assets: readonly Asset[];
  connectedAssets: readonly ConnectedPromptAsset[];
  resourceRefs: readonly NodeResourceRef[];
}): {
  matchable: MatchableResource[];
  skippedAmbiguousNames: string[];
  skippedUnavailableNames: string[];
} {
  const { document, assets, connectedAssets, resourceRefs } = input;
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
      name: connected?.referenceName ?? mentionDisplayName(block),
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

  for (const [name, list] of byName.entries()) {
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

  matchable.sort((left, right) => right.name.length - left.name.length);
  return { matchable, skippedAmbiguousNames, skippedUnavailableNames };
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
 * 按节点资源栏中的非文本媒体名称，自动在视频提示词正文（对白引号之外）对应名称前插入内联资源引用。
 */
export function autoMatchVideoPromptReferences(input: {
  document: PromptDocument;
  assets?: readonly Asset[];
  connectedAssets?: readonly ConnectedPromptAsset[];
  resourceRefs?: readonly NodeResourceRef[];
}): AutoMatchVideoPromptResult {
  const { document, assets = [], connectedAssets = [], resourceRefs = [] } = input;
  const { matchable, skippedAmbiguousNames, skippedUnavailableNames } = collectMatchableResources({
    document,
    assets,
    connectedAssets,
    resourceRefs,
  });

  if (matchable.length === 0) {
    return {
      document,
      insertedCount: 0,
      skippedAmbiguousNames,
      skippedUnavailableNames,
    };
  }

  const usedMentionIds = new Set<string>();
  for (const block of document.blocks) {
    if (block.type === 'mention') usedMentionIds.add(block.mentionId);
  }

  const { blockStartOffsets, intervals } = collectDialogueQuoteIntervals(document.blocks);
  const nextBlocks: PromptBlock[] = [];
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
      skippedAmbiguousNames,
      skippedUnavailableNames,
    };
  }

  const nextDocument = promptDocumentSchema.parse({ version: 1, blocks: nextBlocks });
  return {
    document: nextDocument,
    insertedCount,
    skippedAmbiguousNames,
    skippedUnavailableNames,
  };
}
