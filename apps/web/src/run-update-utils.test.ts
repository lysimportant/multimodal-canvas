import { describe, expect, it } from 'vitest';

import {
  hasRunRecordChanged,
  mergeRunUpdate,
  shouldApplyRunUpdate,
  shouldClearNodeStale,
  type ClientRunRecord,
  type RunUpdate,
} from './run-update-utils';

function run(overrides: Partial<ClientRunRecord> = {}): ClientRunRecord {
  return {
    id: 'run-1',
    projectId: 'project-1',
    targetNodeId: 'node-1',
    status: 'queued',
    progress: 0,
    attempt: 1,
    provider: 'mock',
    modelAlias: 'mock-text',
    snapshot: {
      projectId: 'project-1',
      canvasRevision: 3,
      targetNodeId: 'node-1',
      modelAlias: 'mock-text',
      parameters: {},
      submittedAt: '2026-08-27T01:00:00.000Z',
      nodes: [],
      edges: [],
      inputs: [],
    },
    createdAt: '2026-08-27T01:00:00.000Z',
    updatedAt: '2026-08-27T01:00:00.000Z',
    ...overrides,
  };
}

describe('run update ordering', () => {
  it('inherits the current immutable snapshot for a snapshotless lifecycle update', () => {
    const current = run({ status: 'running', progress: 20 });
    const { snapshot: _snapshot, ...incoming } = run({
      status: 'processing',
      progress: 60,
      updatedAt: '2026-08-27T01:02:00.000Z',
    });

    const merged = mergeRunUpdate(current, incoming satisfies RunUpdate);

    expect(merged).toEqual({ ...current, ...incoming, snapshot: current.snapshot });
    expect(merged?.snapshot).toBe(current.snapshot);
  });

  it('ignores a snapshotless update until a complete run record is available', () => {
    const { snapshot: _snapshot, ...incoming } = run({ status: 'running' });

    expect(mergeRunUpdate(undefined, incoming satisfies RunUpdate)).toBeUndefined();
  });

  it('adopts the first complete record for a run started outside this page', () => {
    const incoming = run({ status: 'running', progress: 42 });

    // Agent/MCP 提交的运行不在本页 runRecords 里，SSE 事件必须自带快照才能直接渲染。
    expect(mergeRunUpdate(undefined, incoming)).toMatchObject({
      id: incoming.id,
      status: 'running',
      progress: 42,
      snapshot: incoming.snapshot,
    });
  });

  it.each(['text', 'image', 'audio', 'video'] as const)(
    'keeps the snapshot available for a %s success event',
    (mediaType) => {
      const current = run({ status: 'running', progress: 35 });
      const { snapshot: _snapshot, ...incoming } = run({
        status: 'succeeded',
        progress: 100,
        updatedAt: '2026-08-27T01:02:00.000Z',
        result: {
          provider: 'newapi',
          summary: '完成',
          targetNodeId: current.targetNodeId,
          mediaType,
          inputCount: current.snapshot.inputs.length,
        },
      });

      const merged = mergeRunUpdate(current, incoming satisfies RunUpdate);

      expect(merged?.snapshot.inputs).toEqual(current.snapshot.inputs);
      expect(() => shouldClearNodeStale(merged!, false)).not.toThrow();
    },
  );

  it('rejects a late event from an older run', () => {
    const current = run({
      id: 'run-new',
      status: 'succeeded',
      createdAt: '2026-08-27T01:02:00.000Z',
      updatedAt: '2026-08-27T01:03:00.000Z',
    });
    const incoming = run({
      id: 'run-old',
      status: 'succeeded',
      createdAt: '2026-08-27T01:00:00.000Z',
      updatedAt: '2026-08-27T01:04:00.000Z',
    });
    expect(shouldApplyRunUpdate(current, incoming)).toBe(false);
  });

  it('accepts forward progress for the same run but rejects an older snapshot', () => {
    const current = run({ status: 'running', progress: 40, updatedAt: '2026-08-27T01:01:00.000Z' });
    expect(
      shouldApplyRunUpdate(
        current,
        run({ status: 'processing', progress: 70, updatedAt: '2026-08-27T01:02:00.000Z' }),
      ),
    ).toBe(true);
    expect(
      shouldApplyRunUpdate(
        current,
        run({ status: 'queued', progress: 0, updatedAt: '2026-08-27T00:59:00.000Z' }),
      ),
    ).toBe(false);
  });

  it('updates and clears raw video progress across snapshotless SSE and REST polling', () => {
    const current = run({
      status: 'processing',
      progress: 95,
      platformJobId: 'video-task',
      videoProgress: { stage: 'running', percent: 98 },
      updatedAt: '2026-08-27T01:01:00.000Z',
    });
    const { snapshot: _snapshot, ...event } = run({
      ...current,
      videoProgress: { stage: 'running', percent: 1 },
      updatedAt: '2026-08-27T01:02:00.000Z',
    });
    expect(shouldApplyRunUpdate(current, event)).toBe(true);
    const merged = mergeRunUpdate(current, event);
    expect(merged?.snapshot).toBe(current.snapshot);
    expect(merged?.videoProgress).toEqual({ stage: 'running', percent: 1 });
    expect(shouldApplyRunUpdate(merged, current)).toBe(false);

    const noPercent = run({
      status: 'processing',
      progress: 95,
      platformJobId: 'video-task',
      videoProgress: { stage: 'running' },
      updatedAt: event.updatedAt,
    });
    expect(shouldApplyRunUpdate(merged, noPercent)).toBe(true);
    expect(hasRunRecordChanged(merged, noPercent, 'node-1')).toBe(true);
    expect(mergeRunUpdate(merged, noPercent)?.videoProgress).toEqual({ stage: 'running' });

    const { videoProgress: _videoProgress, ...legacyPoll } = noPercent;
    expect(shouldApplyRunUpdate(merged, legacyPoll)).toBe(true);
    const legacy = mergeRunUpdate(merged, legacyPoll);
    expect(legacy?.videoProgress).toBeUndefined();
    expect(legacy?.progress).toBe(95);
    expect(hasRunRecordChanged(merged, legacy!, 'node-1')).toBe(true);
  });

  it('detects equal percentages across different video stages and accepts same-time decreases', () => {
    const queued = run({ status: 'processing', videoProgress: { stage: 'queued', percent: 95 } });
    const running = run({ ...queued, videoProgress: { stage: 'running', percent: 95 } });
    expect(shouldApplyRunUpdate(queued, running)).toBe(true);
    expect(hasRunRecordChanged(queued, running, 'node-1')).toBe(true);
    expect(
      hasRunRecordChanged(
        running,
        { ...running, videoProgress: { ...running.videoProgress!, stage: 'running' } },
        'node-1',
      ),
    ).toBe(false);

    const lower = run({ ...running, progress: 0, videoProgress: { stage: 'running', percent: 0 } });
    expect(shouldApplyRunUpdate({ ...running, progress: 95 }, lower)).toBe(true);
    expect(shouldApplyRunUpdate({ ...running, status: 'succeeded' }, lower)).toBe(false);
  });

  it('clears stale as soon as the node run succeeds, regardless of the saved revision', () => {
    const succeeded = run({
      status: 'succeeded',
      snapshot: { ...run().snapshot, canvasRevision: 64 },
    });
    expect(shouldClearNodeStale(succeeded, false)).toBe(true);
    // 画布 revision 因无关编辑前进时也不能把成功结果判成过期（线上项目 9fe6f9d2 的回归点）。
    expect(
      shouldClearNodeStale(
        run({ status: 'succeeded', snapshot: { ...run().snapshot, canvasRevision: 1 } }),
        false,
      ),
    ).toBe(true);
    expect(shouldClearNodeStale(succeeded, true)).toBe(false);
    expect(shouldClearNodeStale(run({ status: 'failed' }), false)).toBe(false);
    expect(shouldClearNodeStale(run({ status: 'running' }), false)).toBe(false);
  });

  it('重复轮询返回相同状态与进度时识别为无变化，避免拖动期间无效重渲染', () => {
    const current = run({ status: 'running', progress: 45 });
    const duplicate = run({ status: 'running', progress: 45 });
    expect(hasRunRecordChanged(current, duplicate, 'node-1')).toBe(false);
    expect(hasRunRecordChanged(current, run({ status: 'running', progress: 50 }), 'node-1')).toBe(
      true,
    );
    expect(
      hasRunRecordChanged(current, run({ status: 'processing', progress: 45 }), 'node-1'),
    ).toBe(true);
    expect(
      hasRunRecordChanged(
        current,
        run({
          status: 'running',
          progress: 45,
          nodeTimings: { 'node-1': { nodeId: 'node-1', startedAt: '2026-08-27T01:00:01.000Z' } },
        }),
        'node-1',
      ),
    ).toBe(true);
  });
});
