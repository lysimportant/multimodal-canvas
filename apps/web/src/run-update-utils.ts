import type { RunRecord } from '@multimodal-canvas/domain';

/** Public run DTO adds the upstream identity and video status without exposing Provider payloads. */
export type ClientRunRecord = RunRecord & {
  platformJobId?: string;
  videoProgress?: { stage: 'submitted' | 'queued' | 'running' | 'completed'; percent?: number };
};

export function videoGenerationPresentation(
  status: RunRecord['status'] | undefined,
  upstreamTaskId: string | undefined,
  videoProgress: ClientRunRecord['videoProgress'],
) {
  if (status === 'archiving') return { label: '归档中', progress: undefined };
  if (status === 'cancel_requested') return { label: '取消中', progress: undefined };
  const locallyQueued = status === 'queued' || status === 'preparing';
  if (!locallyQueued && status !== 'running' && status !== 'processing') return undefined;
  if (locallyQueued && (!upstreamTaskId || !videoProgress)) {
    return { label: status === 'queued' ? '排队中' : '准备中', progress: undefined };
  }
  if (!upstreamTaskId) {
    return { label: '等待上游返回任务号', progress: undefined };
  }
  if (videoProgress?.stage === 'completed') return { label: '归档中', progress: undefined };
  const percent = videoProgress?.percent;
  const progress =
    typeof percent === 'number' && percent >= 0 && percent <= 100 ? percent : undefined;
  if (progress === 100) return { label: '等待生成结果', progress };
  if (videoProgress?.stage === 'queued') return { label: '上游排队中', progress };
  if (videoProgress?.stage === 'running') return { label: '生成中', progress };
  return { label: '上游已受理', progress };
}

/**
 * Live SSE events carry the same public record as REST, including the summarized
 * snapshot. The snapshot stays optional so older servers (and snapshotless
 * lifecycle events) can still merge onto a record this page already knows.
 */
export type RunUpdate = Omit<ClientRunRecord, 'snapshot'> & {
  snapshot?: RunRecord['snapshot'];
};

/**
 * Merge a lifecycle update into the known record. A snapshot is required only
 * when there is no known record yet (e.g. the first event for a run started by
 * the Agent/MCP); without one the run cannot be rendered and the update is
 * dropped until the REST snapshot arrives.
 */
export function mergeRunUpdate(
  current: ClientRunRecord | undefined,
  incoming: RunUpdate,
): ClientRunRecord | undefined {
  if (!current) return incoming.snapshot ? (incoming as ClientRunRecord) : undefined;
  if (current.id !== incoming.id) {
    return incoming.snapshot ? (incoming as ClientRunRecord) : undefined;
  }

  let result: RunRecord['result'];
  if (current.result && incoming.result) {
    result = { ...current.result, ...incoming.result };
    if (incoming.result.asset) {
      result.asset = current.result.asset
        ? { ...current.result.asset, ...incoming.result.asset }
        : incoming.result.asset;
    }
  } else {
    result = incoming.result ?? current.result;
  }
  // An accepted update reports the latest video observation. Omission clears stale progress.
  const { videoProgress: _previousVideoProgress, ...currentWithoutVideoProgress } = current;
  return {
    ...currentWithoutVideoProgress,
    ...incoming,
    snapshot: incoming.snapshot ?? current.snapshot,
    ...(result ? { result } : {}),
  };
}

const statusRank: Record<RunRecord['status'], number> = {
  draft: 0,
  queued: 1,
  preparing: 2,
  running: 3,
  processing: 4,
  archiving: 5,
  cancel_requested: 6,
  succeeded: 7,
  failed: 7,
  cancelled: 7,
};

/** Keep late SSE/poll/history responses from replacing a newer node run. */
export function shouldApplyRunUpdate(
  current: ClientRunRecord | undefined,
  incoming: RunUpdate,
): boolean {
  if (!current) return true;
  if (current.id !== incoming.id) {
    const createdOrder = timestamp(incoming.createdAt) - timestamp(current.createdAt);
    if (createdOrder !== 0) return createdOrder > 0;
    if (incoming.attempt !== current.attempt) return incoming.attempt > current.attempt;
    return incoming.id.localeCompare(current.id) > 0;
  }

  const updatedOrder = timestamp(incoming.updatedAt) - timestamp(current.updatedAt);
  if (updatedOrder !== 0) return updatedOrder > 0;
  // Upstream video percentages can move backward even when both observations share a timestamp.
  if (current.videoProgress || incoming.videoProgress) {
    return statusRank[incoming.status] >= statusRank[current.status];
  }
  if (incoming.progress !== current.progress) return incoming.progress > current.progress;
  return statusRank[incoming.status] >= statusRank[current.status];
}

function sameNodeTiming(
  left: NonNullable<RunRecord['nodeTimings']>[string] | undefined,
  right: NonNullable<RunRecord['nodeTimings']>[string] | undefined,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return (
    left.nodeId === right.nodeId &&
    left.queuedAt === right.queuedAt &&
    left.startedAt === right.startedAt &&
    left.finishedAt === right.finishedAt &&
    left.outcome === right.outcome
  );
}

function sameRunAsset(
  left: NonNullable<RunRecord['result']>['asset'] | undefined,
  right: NonNullable<RunRecord['result']>['asset'] | undefined,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return (
    left.assetId === right.assetId &&
    left.version === right.version &&
    left.contentUrl === right.contentUrl &&
    left.mimeType === right.mimeType &&
    left.sizeBytes === right.sizeBytes &&
    left.sha256 === right.sha256
  );
}

/**
 * 判断一次运行态更新是否真正改变了前端需要渲染的字段。
 *
 * REST 轮询在状态未变化时会反复返回相同记录；跳过无变化更新可避免每 250ms–1000ms
 * 重建 `runRecords` 与 `nodes` 数组，防止生成期间拖动节点被整树重渲染打断。
 */
export function hasRunRecordChanged(
  current: ClientRunRecord | undefined,
  next: ClientRunRecord,
  nodeId: string,
): boolean {
  if (!current) return true;
  if (
    current.id !== next.id ||
    current.status !== next.status ||
    current.progress !== next.progress ||
    current.updatedAt !== next.updatedAt ||
    current.error !== next.error ||
    current.platformJobId !== next.platformJobId ||
    current.videoProgress?.stage !== next.videoProgress?.stage ||
    current.videoProgress?.percent !== next.videoProgress?.percent ||
    current.providerJob?.id !== next.providerJob?.id ||
    current.providerJob?.platformJobId !== next.providerJob?.platformJobId ||
    current.providerJob?.status !== next.providerJob?.status ||
    current.providerJob?.payload?.refundStatus !== next.providerJob?.payload?.refundStatus
  ) {
    return true;
  }
  if (!sameRunAsset(current.result?.asset, next.result?.asset)) return true;
  if (!sameNodeTiming(current.nodeTimings?.[nodeId], next.nodeTimings?.[nodeId])) return true;
  return false;
}

/**
 * 成功结果是否应清掉节点的「待更新」提示。
 *
 * `stale` 只是会话内的派生提示：一旦该节点最近的运行成功落地，它的展示结果就是
 * 这次执行的结果，上游改动带来的待更新状态也随之结束。早期实现还要求
 * `run.snapshot.canvasRevision >= 当前画布 revision`，但画布 revision 会因为任意
 * 无关编辑（移动节点、改其它节点、甚至只是保存）而前进，导致成功结果永远清不掉徽标
 * （线上项目 9fe6f9d2 即如此）。画布还有未保存改动时仍不清除，避免把「结果对应旧输入」
 * 误标成已更新。
 */
export function shouldClearNodeStale(run: RunRecord, hasUnsavedCanvasChanges: boolean): boolean {
  return run.status === 'succeeded' && !hasUnsavedCanvasChanges;
}

function timestamp(value: string): number {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}
