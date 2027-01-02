import { createAssetReferenceResolverFromEnvironment } from './asset-reference-resolver';
import { createWorkerPersistenceFromEnvironment } from './prisma-persistence';
import { createResultAssetArchiverFromEnvironment } from './result-archiver';

/** 单个 Worker 进程共用运行持久化的连接池，后台归档写回结束后才允许断开。 */
export function createWorkerProcessResources() {
  const persistence = createWorkerPersistenceFromEnvironment();
  const archiver = createResultAssetArchiverFromEnvironment(persistence?.prisma);
  const references =
    process.env.WORKER_PROVIDER === 'newapi'
      ? createAssetReferenceResolverFromEnvironment(persistence?.prisma)
      : {};

  async function close() {
    const failures: unknown[] = [];
    async function release(resource: { close?: () => Promise<void> }) {
      try {
        await resource.close?.();
      } catch (error) {
        failures.push(error);
      }
    }
    await Promise.all([release(archiver), release(references)]);
    if (persistence) await release(persistence);
    if (failures.length) throw new AggregateError(failures, 'worker resource shutdown failed');
  }

  return { persistence, archiver, references, close };
}
