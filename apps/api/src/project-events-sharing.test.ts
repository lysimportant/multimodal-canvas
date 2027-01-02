import { get, type IncomingMessage, type ServerResponse } from 'node:http';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { type RunRecord } from '@multimodal-canvas/domain';
import { expect, it, vi } from 'vitest';

import { buildApp } from './fixtures/test-app';
import { createProjectRunReplayReader } from './project-event-poller';
import { MemoryProjectStore } from './projects';
import { createRunSnapshot, MemoryRunService, type RunService } from './runs';

function fixtureRun(projectId: string, id: string, status: RunRecord['status']): RunRecord {
  const snapshot = createRunSnapshot(
    projectId,
    {
      revision: 0,
      nodes: [
        {
          id,
          type: 'text',
          position: { x: 0, y: 0 },
          data: { label: id, mediaType: 'text', mode: 'generate' },
        },
      ],
      edges: [],
    },
    id,
  );
  const now = new Date().toISOString();
  return {
    id,
    projectId,
    targetNodeId: id,
    modelAlias: snapshot.modelAlias,
    snapshot,
    attempt: 1,
    provider: 'mock',
    status,
    progress: status === 'queued' ? 0 : 10,
    createdAt: now,
    updatedAt: now,
  };
}

const ready = (projectId: string, projectName: string) => ({
  event: 'ready',
  data: { projectId, projectName },
});
const canvas = (projectId: string, revision: number) => ({
  event: 'canvas.updated',
  data: { projectId, revision },
});
const runUpdate = ({ projectId, id, status }: RunRecord) => ({
  event: 'run.updated',
  data: { projectId, id, status },
});

async function createEventFixture(onResponse?: (name: string, response: ServerResponse) => void) {
  const projectStore = new MemoryProjectStore();
  const runService = new MemoryRunService();
  const app = buildApp({ logger: false, projectStore, runService, assetOrphanPruneEnabled: false });
  const revision = vi.spyOn(projectStore, 'getCanvasRevision');
  const initial = new Map<string, RunRecord>();
  const changed = new Map<string, RunRecord>();
  const replay = vi.spyOn(runService, 'listByProject').mockImplementation(async (id) => {
    const run = initial.get(id);
    return run ? [run] : [];
  });
  const changes = vi.fn(async (projectId: string, since: Date) =>
    [...changed.values()]
      .filter((run) => run.projectId === projectId && new Date(run.updatedAt) >= since)
      .map(({ id, updatedAt }) => ({ id, updatedAt })),
  );
  const details = vi.fn(async (projectId: string, ids: readonly string[]) =>
    ids.map((id) => {
      const run = changed.get(id);
      return run?.projectId === projectId ? run : undefined;
    }),
  );
  Object.assign(runService, { listProjectRunChanges: changes, getProjectRunChanges: details });

  const connections = new Map<string, { response: ServerResponse; closed: Promise<void> }>();
  app.addHook('onRequest', (request, reply, done) => {
    const name = request.headers['x-test-stream'];
    if (typeof name === 'string') {
      const closed = new Promise<void>((resolve) => request.raw.once('close', resolve));
      connections.set(name, { response: reply.raw, closed });
      onResponse?.(name, reply.raw);
    }
    done();
  });

  const address = await app.listen({ port: 0, host: '127.0.0.1' });
  const clients: AbortController[] = [];
  async function connect(name: string, projectId: string, latestOnly = false) {
    const controller = new AbortController();
    clients.push(controller);
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(4_000)]);
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      get(
        `${address}/v1/projects/${projectId}/events`,
        {
          agent: false,
          headers: {
            'x-test-stream': name,
            ...(latestOnly ? { 'x-canvas-run-view': 'latest' } : {}),
          },
          signal,
        },
        resolve,
      ).once('error', reject);
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('text/event-stream');
    const closed = new Promise<void>((resolve) => response.once('close', resolve));
    response.setEncoding('utf8');
    const reader = response[Symbol.asyncIterator]();
    const connection = connections.get(name)!;
    const frames: Array<{ event: string; data: unknown }> = [];
    let pending = '';
    async function readThrough(matches: (frame: string) => boolean) {
      for (;;) {
        const boundary = pending.indexOf('\n\n');
        if (boundary < 0) {
          const chunk = await reader.next();
          if (chunk.done) throw new Error(`SSE stream ${name} ended before the expected frame`);
          pending += chunk.value;
          continue;
        }
        const frame = pending.slice(0, boundary);
        pending = pending.slice(boundary + '\n\n'.length);
        if (frame.startsWith('event: ')) {
          const [event, data] = frame.split('\n');
          frames.push({
            event: event!.slice('event: '.length),
            data: JSON.parse(data!.slice('data: '.length)),
          });
        }
        if (matches(frame)) return [...frames];
      }
    }
    return {
      response: connection.response,
      closed,
      signal,
      readThroughCanvas: () => readThrough((frame) => frame.startsWith('event: canvas.updated\n')),
      readThroughRun: (run: RunRecord) =>
        readThrough((frame) => frame.includes(`"id":"${run.id}"`)),
      checkpoint() {
        // A comment written after a tick lets the client drain all preceding frames without sleeping.
        connection.response.write(': test checkpoint\n\n');
        return readThrough((frame) => frame === ': test checkpoint');
      },
      async close() {
        controller.abort();
        await Promise.all([closed, connection.closed]);
      },
    };
  }
  async function open(name: string, projectId: string, seed: RunRecord) {
    const connection = await connect(name, projectId);
    await connection.readThroughRun(seed);
    return connection;
  }

  const reads = (id: string) => ({
    revision: revision.mock.calls.filter(([projectId]) => projectId === id).length,
    changes: changes.mock.calls.filter(([projectId]) => projectId === id).length,
    details: details.mock.calls.filter(([projectId]) => projectId === id).map(([, ids]) => ids),
  });
  const clearReads = () => {
    revision.mockClear();
    changes.mockClear();
    details.mockClear();
  };

  vi.useFakeTimers({
    toFake: ['Date', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'],
  });
  return {
    app,
    projectStore,
    connect,
    open,
    revision,
    initial,
    changed,
    replay,
    changes,
    details,
    reads,
    clearReads,
    async dispose() {
      for (const client of clients) client.abort();
      vi.useRealTimers();
      await app.close();
    },
  };
}

function blockAfterRun(response: ServerResponse, runId: string) {
  const write = response.write.bind(response);
  let blocked = false;
  return vi.spyOn(response, 'write').mockImplementation((chunk, ...args) => {
    const accepted = write(chunk, ...args);
    // Node accepts the frame when write returns false, then signals that further writes can resume.
    if (blocked || !String(chunk).includes(`"id":"${runId}"`)) return accepted;
    blocked = true;
    return false;
  });
}

it('shares replay across eight SSE connections and catches up after the first one disconnects', async () => {
  const fixture = await createEventFixture();
  const { projectStore, connect, replay, changed, changes } = fixture;
  let releaseRead!: (runs: RunRecord[]) => void;
  const pendingRuns = new Promise<RunRecord[]>((resolve) => {
    releaseRead = resolve;
  });

  try {
    const project = await projectStore.create({ name: 'Shared initial replay' });
    const seed = fixtureRun(project.id, 'shared-replay-seed', 'queued');
    replay.mockImplementation(() => pendingRuns);
    const startedAt = new Date();
    const first = await connect('first', project.id, true);
    const initialFrames = [ready(project.id, project.name), canvas(project.id, 0)];
    expect(await first.readThroughCanvas()).toMatchObject(initialFrames);
    expect(replay).toHaveBeenCalledExactlyOnceWith(project.id);

    await vi.advanceTimersByTimeAsync(1);
    const updated = fixtureRun(project.id, 'changed-during-replay', 'processing');
    changed.set(updated.id, updated);
    await vi.advanceTimersByTimeAsync(1);
    const followers = await Promise.all(
      Array.from({ length: 7 }, (_, index) => connect(`follower-${index}`, project.id, true)),
    );
    for (const client of followers) {
      expect(await client.readThroughCanvas()).toMatchObject(initialFrames);
    }
    expect(replay).toHaveBeenCalledExactlyOnceWith(project.id);

    await first.close();
    releaseRead([seed]);
    for (const client of followers) {
      expect(await client.readThroughRun(seed)).toMatchObject([...initialFrames, runUpdate(seed)]);
    }

    await vi.advanceTimersByTimeAsync(500);
    for (const client of followers) {
      expect(await client.checkpoint()).toMatchObject([
        ...initialFrames,
        runUpdate(seed),
        runUpdate(updated),
      ]);
    }
    expect(replay).toHaveBeenCalledExactlyOnceWith(project.id);
    expect(changes).toHaveBeenCalledExactlyOnceWith(project.id, startedAt);
  } finally {
    releaseRead([]);
    await fixture.dispose();
  }
});

it('isolates replay reads by account, project and latest-only view', async () => {
  const runService = new MemoryRunService();
  const listByProject = vi.spyOn(runService, 'listByProject').mockResolvedValue([]);
  const listLatestByProject = vi
    .fn<NonNullable<RunService['listLatestByProject']>>()
    .mockResolvedValue([]);
  const reader = createProjectRunReplayReader(Object.assign(runService, { listLatestByProject }));

  await Promise.all([
    reader('owner-a', 'project-a', false),
    reader('owner-b', 'project-a', false),
    reader('owner-a', 'project-b', false),
    reader('owner-a', 'project-a', true),
    reader(undefined, 'project-a', false),
  ]);

  expect(listByProject.mock.calls).toEqual([
    ['project-a'],
    ['project-a'],
    ['project-b'],
    ['project-a'],
  ]);
  expect(listLatestByProject).toHaveBeenCalledExactlyOnceWith('project-a');
});

it('clears a failed replay read so a later connection can retry', async () => {
  const failure = new Error('synthetic replay read failure');
  const runService = new MemoryRunService();
  const listByProject = vi
    .spyOn(runService, 'listByProject')
    .mockRejectedValueOnce(failure)
    .mockResolvedValueOnce([]);
  const reader = createProjectRunReplayReader(runService);

  await Promise.all([
    expect(reader('owner-a', 'project-a', false)).rejects.toBe(failure),
    expect(reader('owner-a', 'project-a', false)).rejects.toBe(failure),
  ]);
  expect(listByProject).toHaveBeenCalledOnce();
  await expect(reader('owner-a', 'project-a', false)).resolves.toMatchObject({ runs: [] });

  expect(listByProject).toHaveBeenCalledTimes(2);
});

it('shares one incremental project poll among staggered SSE connections and stops when they leave', async () => {
  const fixture = await createEventFixture();
  const { projectStore, initial, open, replay, changed, reads, clearReads } = fixture;
  try {
    const project = await projectStore.create({ name: 'Shared project' });
    const other = await projectStore.create({ name: 'Independent project' });
    const seed = fixtureRun(project.id, 'initial-shared-run', 'queued');
    const otherSeed = fixtureRun(other.id, 'initial-independent-run', 'queued');
    initial.set(project.id, seed);
    initial.set(other.id, otherSeed);
    const first = await open('first', project.id, seed);
    await vi.advanceTimersByTimeAsync(250);
    const currentSeed = fixtureRun(project.id, 'next-shared-replay', 'queued');
    initial.set(project.id, currentSeed);
    const second = await open('second', project.id, currentSeed);
    const independent = await open('independent', other.id, otherSeed);
    const projectReplay = [ready(project.id, project.name), canvas(project.id, 0)];
    const firstReplay = [...projectReplay, runUpdate(seed)];
    const secondReplay = [...projectReplay, runUpdate(currentSeed)];
    const otherReplay = [ready(other.id, other.name), canvas(other.id, 0), runUpdate(otherSeed)];
    expect(await first.checkpoint()).toMatchObject(firstReplay);
    expect(await second.checkpoint()).toMatchObject(secondReplay);
    expect(await independent.checkpoint()).toMatchObject(otherReplay);
    expect(replay.mock.calls).toEqual([[project.id], [project.id], [other.id]]);
    clearReads();

    await vi.advanceTimersByTimeAsync(1);
    const firstUpdate = fixtureRun(project.id, 'shared-run-a', 'processing');
    const secondUpdate = fixtureRun(project.id, 'shared-run-b', 'processing');
    const otherUpdate = fixtureRun(other.id, 'independent-run-a', 'processing');
    for (const run of [firstUpdate, secondUpdate, otherUpdate]) changed.set(run.id, run);
    await projectStore.updateCanvas(project.id, { revision: 0, nodes: [], edges: [] });
    await vi.advanceTimersByTimeAsync(500);
    const sharedReads = reads(project.id);
    expect(reads(other.id)).toEqual({ revision: 1, changes: 1, details: [[otherUpdate.id]] });
    const sharedFrames = [canvas(project.id, 1), runUpdate(firstUpdate), runUpdate(secondUpdate)];
    expect(await first.checkpoint()).toMatchObject([...firstReplay, ...sharedFrames]);
    expect(await second.checkpoint()).toMatchObject([...secondReplay, ...sharedFrames]);
    expect(await independent.checkpoint()).toMatchObject([...otherReplay, runUpdate(otherUpdate)]);

    await first.close();
    clearReads();
    changed.clear();
    const laterUpdate: RunRecord = {
      ...firstUpdate,
      status: 'succeeded',
      progress: 100,
      updatedAt: new Date().toISOString(),
    };
    changed.set(laterUpdate.id, laterUpdate);
    await projectStore.updateCanvas(project.id, { revision: 1, nodes: [], edges: [] });
    await vi.advanceTimersByTimeAsync(500);
    expect(reads(project.id)).toEqual({
      revision: 1,
      changes: 1,
      details: [[laterUpdate.id]],
    });
    expect(await second.checkpoint()).toMatchObject([
      ...secondReplay,
      ...sharedFrames,
      canvas(project.id, 2),
      runUpdate(laterUpdate),
    ]);
    expect(await independent.checkpoint()).toMatchObject([...otherReplay, runUpdate(otherUpdate)]);

    await second.close();
    clearReads();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(reads(project.id)).toEqual({ revision: 0, changes: 0, details: [] });
    expect(reads(other.id).changes).toBe(2);

    await independent.close();
    clearReads();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fixture.revision).not.toHaveBeenCalled();
    expect(fixture.changes).not.toHaveBeenCalled();
    expect(fixture.details).not.toHaveBeenCalled();
    expect(replay.mock.calls).toEqual([[project.id], [project.id], [other.id]]);
    expect(sharedReads).toEqual({
      revision: 1,
      changes: 1,
      details: [[firstUpdate.id, secondUpdate.id]],
    });
  } finally {
    await fixture.dispose();
  }
});

it('keeps the other SSE connection current while one is blocked, then catches it up without duplicates', async () => {
  const fixture = await createEventFixture();
  const { projectStore, initial, open, changed } = fixture;
  try {
    const project = await projectStore.create({ name: 'Backpressure' });
    const seed = fixtureRun(project.id, 'existing-run', 'queued');
    initial.set(project.id, seed);
    const slow = await open('slow', project.id, seed);
    const fast = await open('fast', project.id, seed);
    const replay = [ready(project.id, project.name), canvas(project.id, 0), runUpdate(seed)];

    await vi.advanceTimersByTimeAsync(1);
    const first = fixtureRun(project.id, 'run-a', 'processing');
    const missed = fixtureRun(project.id, 'run-b', 'processing');
    blockAfterRun(slow.response, first.id);
    changed.set(first.id, first);
    changed.set(missed.id, missed);
    await vi.advanceTimersByTimeAsync(500);
    await nextTurn();
    const slowFrames = [...replay, runUpdate(first)];
    const fastFrames = [...slowFrames, runUpdate(missed)];
    expect(await slow.checkpoint()).toMatchObject(slowFrames);
    expect(await fast.checkpoint()).toMatchObject(fastFrames);

    const latest: RunRecord = {
      ...seed,
      status: 'succeeded',
      progress: 100,
      updatedAt: new Date().toISOString(),
    };
    changed.set(latest.id, latest);
    await vi.advanceTimersByTimeAsync(500);
    expect(await slow.checkpoint()).toMatchObject(slowFrames);
    expect(await fast.checkpoint()).toMatchObject([...fastFrames, runUpdate(latest)]);

    slow.response.emit('drain');
    await vi.advanceTimersByTimeAsync(500);
    expect(await slow.checkpoint()).toMatchObject([...fastFrames, runUpdate(latest)]);
    expect(await fast.checkpoint()).toMatchObject([...fastFrames, runUpdate(latest)]);
  } finally {
    await fixture.dispose();
  }
});

it.each(['disconnect', 'shutdown'])(
  'clears an SSE connection blocked in its initial replay on %s',
  async (action) => {
    const fixture = await createEventFixture((_name, response) => blockAfterRun(response, 'first'));
    const { app, projectStore, open, replay, reads } = fixture;
    try {
      const project = await projectStore.create({ name: 'Interrupted replay' });
      const first = fixtureRun(project.id, 'first', 'queued');
      const second = fixtureRun(project.id, 'second', 'queued');
      replay.mockResolvedValue([first, second]);
      const client = await open('initial', project.id, first);
      expect(await client.checkpoint()).toMatchObject([
        ready(project.id, project.name),
        canvas(project.id, 0),
        runUpdate(first),
      ]);

      if (action === 'shutdown') {
        await app.close();
        await client.closed;
        expect(client.signal.aborted).toBe(false);
      } else {
        await client.close();
      }
      expect(client.response.listenerCount('drain')).toBe(0);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(replay).toHaveBeenCalledExactlyOnceWith(project.id);
      expect(reads(project.id)).toEqual({ revision: 1, changes: 0, details: [] });
    } finally {
      await fixture.dispose();
    }
  },
);
