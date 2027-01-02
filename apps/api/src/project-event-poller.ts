import { setImmediate as nextTurn } from 'node:timers/promises';
import type { RunRecord } from '@multimodal-canvas/domain';
import type { ProjectScope, ProjectStore } from './projects';
import { PROJECT_RUN_CHANGE_PAGE_SIZE, type ProjectRunChangeCursor } from './run-persistence';
import { listLatestProjectRuns, type RunService } from './runs';

const POLL_INTERVAL_MS = 500;
const SSE_RUN_DETAIL_BATCH_SIZE = 16;

export type ProjectEventSubscriber = {
  cursor: Date;
  ready(): boolean;
  revision(value: number): void;
  run(value: RunRecord): void;
  error(error: unknown): void;
  close(): void;
};

type Subscription = { subscriber: ProjectEventSubscriber };
type PollRound = Map<Subscription, number>;

/** Share the initial run read and its start time while the query is in flight. */
export function createProjectRunReplayReader(runService: RunService) {
  const pendingReads = new Map<string, Promise<{ startedAt: Date; runs: RunRecord[] }>>();

  return (ownerId: string | undefined, projectId: string, latestOnly: boolean) => {
    const key = JSON.stringify([ownerId, projectId, latestOnly]);
    const pending = pendingReads.get(key);
    if (pending) return pending;

    const startedAt = new Date();
    const read = Promise.resolve()
      .then(async () => {
        const runs = latestOnly
          ? await listLatestProjectRuns(runService, projectId)
          : await runService.listByProject(projectId);
        return { startedAt, runs };
      })
      .finally(() => pendingReads.delete(key));
    pendingReads.set(key, read);
    return read;
  };
}

function earliestCursor(recipients: PollRound) {
  let earliest = Infinity;
  for (const cursor of recipients.values()) earliest = Math.min(earliest, cursor);
  return earliest;
}

export function createProjectEventPoller(projectStore: ProjectStore, runService: RunService) {
  const groups = new Map<string, (subscriber: ProjectEventSubscriber) => () => void>();

  return (projectId: string, scope: ProjectScope, subscriber: ProjectEventSubscriber) => {
    const key = JSON.stringify([projectId, scope.ownerId]);
    let subscribe = groups.get(key);
    if (!subscribe) {
      subscribe = createProjectGroup(projectStore, runService, projectId, { ...scope }, () => {
        groups.delete(key);
      });
      groups.set(key, subscribe);
    }
    return subscribe(subscriber);
  };
}

function createProjectGroup(
  projectStore: ProjectStore,
  runService: RunService,
  projectId: string,
  scope: ProjectScope,
  removeGroup: () => void,
) {
  const subscriptions = new Set<Subscription>();
  let round: PollRound | undefined;
  const timer = setInterval(() => void poll(), POLL_INTERVAL_MS);

  function unsubscribe(subscription: Subscription) {
    if (!subscriptions.delete(subscription)) return;
    round?.delete(subscription);
    if (subscriptions.size === 0) {
      clearInterval(timer);
      removeGroup();
    }
  }

  function close(subscription: Subscription) {
    try {
      subscription.subscriber.close();
    } catch {
      // The subscription has already been removed from the group.
    }
  }

  function reportError(subscription: Subscription, error: unknown) {
    if (!subscriptions.has(subscription)) return;
    try {
      subscription.subscriber.error(error);
    } catch {
      unsubscribe(subscription);
      close(subscription);
    }
  }

  function isReady(subscription: Subscription) {
    if (!subscriptions.has(subscription)) return false;
    try {
      return subscription.subscriber.ready() && subscriptions.has(subscription);
    } catch (error) {
      round?.delete(subscription);
      reportError(subscription, error);
      return false;
    }
  }

  function publish(
    recipients: PollRound,
    write: (subscriber: ProjectEventSubscriber) => void,
    updatedAt?: number,
  ): Promise<void> | undefined {
    let draining: Subscription[] | undefined;
    for (const [subscription, cursor] of recipients) {
      if (!isReady(subscription)) {
        recipients.delete(subscription);
        continue;
      }
      if (updatedAt !== undefined && updatedAt < cursor) continue;
      try {
        write(subscription.subscriber);
      } catch (error) {
        recipients.delete(subscription);
        reportError(subscription, error);
        continue;
      }
      if (!isReady(subscription)) {
        if (recipients.has(subscription)) (draining ??= []).push(subscription);
      }
    }
    if (draining) {
      // Give the socket one I/O turn to drain. A still-blocked connection can catch up in a later poll.
      return nextTurn().then(() => {
        for (const subscription of draining) {
          if (!isReady(subscription)) recipients.delete(subscription);
        }
      });
    }
  }

  async function publishRuns(recipients: PollRound) {
    const initialCursor = earliestCursor(recipients);
    let newest = initialCursor;
    if (!runService.listProjectRunChanges) {
      for (const run of await runService.listByProject(projectId)) {
        if (recipients.size === 0) break;
        const updatedAt = Date.parse(run.updatedAt);
        if (updatedAt >= initialCursor && run.projectId === projectId) {
          newest = Math.max(newest, updatedAt);
          const drained = publish(recipients, (subscriber) => subscriber.run(run), updatedAt);
          if (drained) await drained;
        }
      }
      return newest;
    }

    let pageAfter: ProjectRunChangeCursor | undefined;
    let since = new Date(initialCursor);
    const batchSize = runService.getProjectRunChanges ? SSE_RUN_DETAIL_BATCH_SIZE : 1;
    while (recipients.size > 0) {
      const changes = pageAfter
        ? await runService.listProjectRunChanges(projectId, since, pageAfter)
        : await runService.listProjectRunChanges(projectId, since);
      let nextAfter = pageAfter;
      for (let start = 0; start < changes.length && recipients.size > 0; start += batchSize) {
        const earliest = earliestCursor(recipients);
        const batch: { id: string; timestamp: number }[] = [];
        for (const change of changes.slice(start, start + batchSize)) {
          const timestamp = Date.parse(change.updatedAt);
          if (Number.isNaN(timestamp)) continue;
          if (
            !nextAfter ||
            timestamp > nextAfter.updatedAt.getTime() ||
            (timestamp === nextAfter.updatedAt.getTime() && change.id > nextAfter.id)
          ) {
            nextAfter = { updatedAt: new Date(timestamp), id: change.id };
          }
          if (timestamp >= earliest) batch.push({ id: change.id, timestamp });
        }
        if (batch.length === 0) continue;
        const runs = runService.getProjectRunChanges
          ? await runService.getProjectRunChanges(
              projectId,
              batch.map(({ id }) => id),
            )
          : [await runService.get(batch[0]!.id)];
        if (runs.length !== batch.length) throw new Error('incomplete run detail batch');
        for (const [index, { timestamp }] of batch.entries()) {
          const run = runs[index];
          if (run?.projectId === projectId) {
            const drained = publish(recipients, (subscriber) => subscriber.run(run), timestamp);
            if (drained) await drained;
          }
        }
      }
      if (!nextAfter || nextAfter === pageAfter || recipients.size === 0) break;
      const pageTime = nextAfter.updatedAt.getTime();
      newest = Math.max(newest, pageTime);
      if (changes.length < PROJECT_RUN_CHANGE_PAGE_SIZE) break;

      const earliest = earliestCursor(recipients);
      if (earliest > pageTime) {
        // A slow or disconnected subscriber can leave a gap nobody needs to read.
        since = new Date(earliest);
        pageAfter = undefined;
      } else {
        pageAfter = nextAfter;
      }
    }
    return newest;
  }

  async function poll() {
    if (round) return;
    const recipients: PollRound = new Map();
    round = recipients;
    try {
      for (const subscription of [...subscriptions]) {
        if (isReady(subscription)) {
          recipients.set(subscription, subscription.subscriber.cursor.getTime());
        }
      }
      if (recipients.size === 0) return;

      const revision = projectStore.getCanvasRevision
        ? await projectStore.getCanvasRevision(projectId, scope)
        : (await projectStore.getCanvas(projectId, scope))?.revision;
      if (revision === undefined) {
        const closing = [...subscriptions];
        for (const subscription of closing) unsubscribe(subscription);
        for (const subscription of closing) close(subscription);
        return;
      }
      const drained = publish(recipients, (subscriber) => subscriber.revision(revision));
      if (drained) await drained;
      if (recipients.size === 0) return;

      const newest = await publishRuns(recipients);
      // Keep the millisecond inclusive on the next poll so tied updates are checked again.
      for (const subscription of recipients.keys()) {
        if (!isReady(subscription)) continue;
        const { subscriber } = subscription;
        if (newest > subscriber.cursor.getTime()) subscriber.cursor = new Date(newest);
      }
    } catch (error) {
      for (const subscription of recipients.keys()) {
        if (isReady(subscription)) reportError(subscription, error);
      }
    } finally {
      round = undefined;
    }
  }

  return (subscriber: ProjectEventSubscriber) => {
    const subscription = { subscriber };
    subscriptions.add(subscription);
    return () => unsubscribe(subscription);
  };
}
