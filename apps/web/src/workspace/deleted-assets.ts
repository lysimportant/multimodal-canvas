import {
  mentionDisplayName,
  renderPromptDocument,
  type PromptDocument,
} from '@multimodal-canvas/domain';
import type { CanvasSnapshot } from '../canvas-persistence';
import { markDownstreamNodesStale, pruneGroupMembers } from '../canvas-utils';

/**
 * 永久删除覆盖同一资产的全部版本。只移除当前输出匹配的节点，不能因曾用过该资源
 * 就删除整个下游。与手动断线一样保留提及的可见文字，不要求资源仍在分页索引中。
 */
export function pruneDeletedAssets(
  snapshot: CanvasSnapshot,
  deleted: ReadonlySet<string>,
  busy: ReadonlySet<string>,
) {
  if (!deleted.size) return;
  const removed = new Set<string>();
  const changed = new Set<string>();
  const matches = (id?: string) => id !== undefined && deleted.has(id);
  for (const { id, data } of snapshot.nodes) {
    const result =
      !data.manualOutput && (!data.runStatus || data.runStatus === 'succeeded')
        ? data.resultAsset
        : undefined;
    if (matches(result?.assetId ?? data.assetId)) removed.add(id);
    else if (
      matches(data.assetId) ||
      matches(data.imageEditSource?.assetId) ||
      data.resourceRefs?.some((ref) => matches(ref.assetId)) ||
      data.promptDocument?.blocks.some(
        (block) => block.type === 'mention' && matches(block.assetId),
      )
    )
      changed.add(id);
  }
  if (!removed.size && !changed.size) return;
  for (const edge of snapshot.edges) {
    if (removed.has(edge.source) && !removed.has(edge.target)) changed.add(edge.target);
  }
  // 在途任务或手动上传可能替换输出。等锁释放后按最新快照重新计算，避免删掉新结果。
  for (const id of busy) if (removed.has(id) || changed.has(id)) return;

  const edges = snapshot.edges.filter(
    (edge) => !removed.has(edge.source) && !removed.has(edge.target),
  );
  const nodes = snapshot.nodes
    .filter((node) => !removed.has(node.id))
    .map((node) => {
      if (!changed.has(node.id)) return node;
      const data = { ...node.data, stale: true };
      if (matches(data.assetId)) {
        // 生成结果已接替旧的手动输出，只解除失效的旧绑定。
        delete data.assetId;
        delete data.contentUrl;
      }
      if (matches(data.imageEditSource?.assetId)) delete data.imageEditSource;
      if (data.resourceRefs)
        data.resourceRefs = data.resourceRefs.filter((ref) => !matches(ref.assetId));
      const document = data.promptDocument;
      if (document?.blocks.some((block) => block.type === 'mention' && matches(block.assetId))) {
        const blocks: PromptDocument['blocks'] = document.blocks.map((block) =>
          block.type === 'mention' && matches(block.assetId)
            ? { type: 'text', text: block.inline ? '' : mentionDisplayName(block) }
            : block,
        );
        data.promptDocument = { ...document, blocks };
        data.prompt = renderPromptDocument(data.promptDocument);
      }
      return { ...node, data };
    });
  return {
    removed,
    snapshot: {
      nodes: markDownstreamNodesStale(nodes, edges, changed),
      edges,
      groups: pruneGroupMembers(
        snapshot.groups,
        nodes.map((node) => node.id),
      ),
    },
  };
}
