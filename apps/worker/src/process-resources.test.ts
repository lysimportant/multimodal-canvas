import { afterEach, expect, it, vi } from 'vitest';

import { createAssetReferenceResolverFromEnvironment } from './asset-reference-resolver';
import { createWorkerPersistenceFromEnvironment } from './prisma-persistence';
import { createWorkerProcessResources } from './process-resources';
import { createResultAssetArchiverFromEnvironment } from './result-archiver';

vi.mock('./asset-reference-resolver', () => ({
  createAssetReferenceResolverFromEnvironment: vi.fn(),
}));
vi.mock('./prisma-persistence', () => ({
  createWorkerPersistenceFromEnvironment: vi.fn(),
}));
vi.mock('./result-archiver', () => ({
  createResultAssetArchiverFromEnvironment: vi.fn(),
}));

const createPersistence = vi.mocked(createWorkerPersistenceFromEnvironment);
const createArchiver = vi.mocked(createResultAssetArchiverFromEnvironment);
const createReferences = vi.mocked(createAssetReferenceResolverFromEnvironment);

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
});

function mockResources() {
  const prisma = { marker: 'synthetic Prisma client' };
  const persistence = { prisma, close: vi.fn(async () => {}) };
  const archiver = { close: vi.fn(async () => {}) };
  const references = { close: vi.fn(async () => {}) };
  createPersistence.mockReturnValue(persistence as unknown as ReturnType<typeof createPersistence>);
  createArchiver.mockReturnValue(archiver);
  createReferences.mockReturnValue(references);
  return { prisma, persistence, archiver, references };
}

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

it('creates one persistence owner and shares its Prisma client with both New API consumers', () => {
  vi.stubEnv('WORKER_PROVIDER', 'newapi');
  const { prisma, persistence, archiver, references } = mockResources();

  const resources = createWorkerProcessResources();

  expect(createPersistence).toHaveBeenCalledExactlyOnceWith();
  expect(createArchiver).toHaveBeenCalledExactlyOnceWith(prisma);
  expect(createReferences).toHaveBeenCalledExactlyOnceWith(prisma);
  expect(createArchiver.mock.calls[0]?.[0]).toBe(prisma);
  expect(createReferences.mock.calls[0]?.[0]).toBe(prisma);
  expect(resources.persistence).toBe(persistence);
  expect(resources.archiver).toBe(archiver);
  expect(resources.references).toBe(references);
});

it('keeps archiving in mock mode without creating an asset reference resolver', async () => {
  vi.stubEnv('WORKER_PROVIDER', 'mock');
  const { prisma, persistence, archiver, references } = mockResources();

  const resources = createWorkerProcessResources();
  await resources.close();

  expect(createPersistence).toHaveBeenCalledExactlyOnceWith();
  expect(createArchiver).toHaveBeenCalledExactlyOnceWith(prisma);
  expect(createReferences).not.toHaveBeenCalled();
  expect(archiver.close).toHaveBeenCalledExactlyOnceWith();
  expect(references.close).not.toHaveBeenCalled();
  expect(persistence.close).toHaveBeenCalledExactlyOnceWith();
});

it('supports local mock mode when no persistence owner or close hooks are configured', async () => {
  vi.stubEnv('WORKER_PROVIDER', 'mock');
  createPersistence.mockReturnValue(undefined);
  createArchiver.mockReturnValue({});

  const resources = createWorkerProcessResources();

  expect(resources.persistence).toBeUndefined();
  expect(createArchiver).toHaveBeenCalledExactlyOnceWith(undefined);
  expect(createReferences).not.toHaveBeenCalled();
  await resources.close();
});

it('waits for both consumers to close before starting the persistence owner cleanup', async () => {
  vi.stubEnv('WORKER_PROVIDER', 'newapi');
  const { persistence, archiver, references } = mockResources();
  const archiverGate = gate();
  const referencesGate = gate();
  const closedConsumers: string[] = [];
  archiver.close.mockImplementation(async () => {
    await archiverGate.promise;
    closedConsumers.push('archiver');
  });
  references.close.mockImplementation(async () => {
    await referencesGate.promise;
    closedConsumers.push('references');
  });
  persistence.close.mockImplementation(async () => {
    expect(closedConsumers).toEqual(expect.arrayContaining(['archiver', 'references']));
  });

  const closing = createWorkerProcessResources().close();
  try {
    archiverGate.release();
    await archiverGate.promise;
    expect(persistence.close).not.toHaveBeenCalled();
  } finally {
    referencesGate.release();
    await closing;
  }
  expect(archiver.close).toHaveBeenCalledExactlyOnceWith();
  expect(references.close).toHaveBeenCalledExactlyOnceWith();
  expect(persistence.close).toHaveBeenCalledExactlyOnceWith();
});

it('attempts all cleanup and reports errors after the consumers settle', async () => {
  vi.stubEnv('WORKER_PROVIDER', 'newapi');
  const { persistence, archiver, references } = mockResources();
  const archiveError = new Error('archiver close failed');
  const referenceError = new Error('references close failed');
  const persistenceError = new Error('persistence close failed');
  const referencesGate = gate();
  let referencesSettled = false;
  archiver.close.mockImplementation(() => {
    throw archiveError;
  });
  references.close.mockImplementation(async () => {
    await referencesGate.promise;
    referencesSettled = true;
    throw referenceError;
  });
  persistence.close.mockImplementation(async () => {
    expect(referencesSettled).toBe(true);
    throw persistenceError;
  });

  const closing = createWorkerProcessResources().close();
  const result = expect(closing).rejects.toBeInstanceOf(AggregateError);
  try {
    await Promise.resolve();
    expect(persistence.close).not.toHaveBeenCalled();
  } finally {
    referencesGate.release();
    await result;
  }
  await expect(closing).rejects.toMatchObject({
    errors: expect.arrayContaining([archiveError, referenceError, persistenceError]),
  });
  expect(archiver.close).toHaveBeenCalledExactlyOnceWith();
  expect(references.close).toHaveBeenCalledExactlyOnceWith();
  expect(persistence.close).toHaveBeenCalledExactlyOnceWith();
});
