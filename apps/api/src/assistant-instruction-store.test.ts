import { describe, expect, it, vi } from 'vitest';
import type { NewApiIdentity, Prisma } from '@prisma/client';
import type { AssistantInstructionSettings } from '@multimodal-canvas/domain';
import {
  MemoryAssistantInstructionStore,
  NewApiAssistantInstructionStore,
} from './assistant-instruction-store';
import { NewApiAccountService } from './newapi-account-service';
import { NewApiAccountSettings, newApiRequestUser } from './newapi-account-settings';

const accountA = '00000000-0000-4000-8000-000000000001';
const accountB = '00000000-0000-4000-8000-000000000002';
const defaultInstructions = { enabled: false, content: '', revision: 0 };
const configured = { enabled: true, content: '使用中文整理画布。', revision: 0 };
const textModel = { modelAlias: 'fixture-text', credentialId: 'fixture-credential' };
const videoModel = { modelAlias: 'fixture-video', credentialId: 'fixture-credential' };

function setupAccountPreferences() {
  const issuer = 'https://fixture.example.test';
  const instanceId = 'fixture-instance';
  const rows = new Map(
    [accountA, accountB].map((userId, index): [string, NewApiIdentity] => [
      userId,
      {
        id: `00000000-0000-4000-8000-00000000001${index}`,
        userId,
        issuer,
        instanceId,
        externalUserId: `fixture-${index}`,
        grantId: `fixture-grant-${index}`,
        encryptedGrant: 'synthetic',
        expiresAt: new Date('2099-01-01T00:00:00.000Z'),
        status: 'active',
        preferences: null,
        syncedAt: null,
        syncError: null,
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
        updatedAt: new Date('2026-01-01T00:00:00.000Z'),
      },
    ]),
  );
  const findUnique = vi.fn(async ({ where }: { where: { userId: string } }) => {
    const row = rows.get(where.userId);
    return row ? structuredClone(row) : null;
  });
  const write = vi.fn();
  const beforeLock = vi.fn<() => void>();
  let lock = Promise.resolve();
  const prisma = {
    newApiIdentity: { findUnique },
    $transaction: async <T>(
      operation: (tx: {
        $queryRaw: (
          query: TemplateStringsArray,
          ...params: string[]
        ) => Promise<Array<{ preferences: Prisma.JsonValue }>>;
        newApiIdentity: {
          update: (input: {
            where: { id: string };
            data: { preferences: Prisma.JsonObject };
          }) => Promise<NewApiIdentity>;
        };
      }) => Promise<T>,
    ) => {
      let unlock: (() => void) | undefined;
      let lockedRow: NewApiIdentity | undefined;
      let pending: Prisma.JsonObject | undefined;
      try {
        const result = await operation({
          $queryRaw: async (query, ...[id, userId, expectedIssuer, expectedInstance]) => {
            expect(query.join('')).toContain('FOR UPDATE');
            const previous = lock;
            lock = new Promise<void>((release) => {
              unlock = release;
            });
            await previous;
            beforeLock();
            const row = rows.get(userId!);
            if (
              !row ||
              row.id !== id ||
              row.issuer !== expectedIssuer ||
              row.instanceId !== expectedInstance ||
              row.status !== 'active'
            )
              return [];
            lockedRow = row;
            return [{ preferences: structuredClone(row.preferences) }];
          },
          newApiIdentity: {
            update: async ({ where, data }) => {
              expect(lockedRow?.id).toBe(where.id);
              if (!lockedRow) throw new Error('fixture row was not locked');
              pending = structuredClone(data.preferences);
              write(where.id, pending);
              return { ...lockedRow, preferences: pending };
            },
          },
        });
        if (lockedRow && pending) lockedRow.preferences = pending;
        return result;
      } finally {
        unlock?.();
      }
    },
  };
  const service = new NewApiAccountService({
    prisma,
    client: { issuer, options: { instanceId } },
    webUrl: 'http://localhost:5173',
  } as unknown as ConstructorParameters<typeof NewApiAccountService>[0]);
  const settings = new NewApiAccountSettings(service);
  vi.spyOn(settings, 'listCredentials').mockResolvedValue([]);
  vi.spyOn(settings, 'listModels').mockImplementation(async (mediaType) => [
    {
      id: mediaType === 'video' ? videoModel.modelAlias : textModel.modelAlias,
      name: 'Fixture model',
      mediaTypes: [mediaType ?? 'text'],
      available: true,
      refreshedAt: '2026-01-01T00:00:00.000Z',
    },
  ]);
  return { store: new NewApiAssistantInstructionStore(service), settings, rows, beforeLock, write };
}

describe.each([
  { kind: 'memory', create: () => new MemoryAssistantInstructionStore() },
  { kind: 'New API', create: () => setupAccountPreferences().store },
])('$kind assistant instruction store', ({ create }) => {
  it('isolates accounts and preserves revisions across clearing', async () => {
    const store = create();
    expect(await store.get(accountA)).toEqual(defaultInstructions);
    expect(await store.save(accountA, configured)).toEqual({ ...configured, revision: 1 });
    expect(await store.get(accountB)).toEqual(defaultInstructions);
    expect(await store.save(accountA, configured)).toBeNull();
    expect(await store.save(accountA, { ...defaultInstructions, revision: 1 })).toEqual({
      ...defaultInstructions,
      revision: 2,
    });
    expect(await store.get(accountA)).toEqual({ ...defaultInstructions, revision: 2 });
    expect(await store.save(accountA, configured)).toBeNull();
    expect(await store.get(accountB)).toEqual(defaultInstructions);
  });

  it('allows only one writer for a revision and returns independent snapshots', async () => {
    const store = create();
    const first = { ...configured, content: '设备 A' };
    const second = { ...configured, content: '设备 B' };
    const writes = await Promise.all([store.save(accountA, first), store.save(accountA, second)]);
    const winner = writes.find((value) => value !== null);
    expect(writes.filter((value) => value !== null)).toHaveLength(1);
    expect(winner?.revision).toBe(1);
    expect(await store.get(accountA)).toEqual(winner);
    const snapshot = await store.get(accountA);
    snapshot.content = '非持久修改';
    expect(await store.get(accountA)).toEqual(winner);
  });

  it('strictly rejects invalid input settings', async () => {
    const store = create();
    const invalid = { ...configured, extra: true } as AssistantInstructionSettings;
    await expect(store.save(accountA, invalid)).rejects.toMatchObject({ code: 'invalid_request' });
    expect(await store.get(accountA)).toEqual(defaultInstructions);
  });
});

describe('New API account preferences', () => {
  it('fails closed for malformed stored settings and inactive identities', async () => {
    const { store, rows, beforeLock, write } = setupAccountPreferences();
    rows.get(accountA)!.preferences = { assistantInstructions: { ...configured, revision: '0' } };
    await expect(store.get(accountA)).rejects.toMatchObject({
      code: 'assistant_instructions_invalid',
    });
    await expect(store.save(accountA, configured)).rejects.toMatchObject({
      code: 'assistant_instructions_invalid',
    });
    await expect(store.save('missing-account', configured)).rejects.toMatchObject({
      code: 'authorization_revoked',
    });
    beforeLock.mockImplementationOnce(() => {
      rows.get(accountB)!.status = 'revoked';
    });
    await expect(store.save(accountB, configured)).rejects.toMatchObject({
      code: 'authorization_revoked',
    });
    expect(write).not.toHaveBeenCalled();
  });

  it('merges concurrent instruction and model saves without exposing private instructions', async () => {
    const { store, settings, rows } = setupAccountPreferences();
    rows.get(accountA)!.preferences = { customPreference: { theme: 'fixture' } };
    const [saved] = await Promise.all([
      store.save(accountA, configured),
      newApiRequestUser.run(accountA, () =>
        settings.update({ defaultModels: { text: textModel }, timeoutMs: 12_000 }),
      ),
      newApiRequestUser.run(accountA, () =>
        settings.update({ defaultModels: { video: videoModel } }),
      ),
    ]);

    expect(saved).toEqual({ ...configured, revision: 1 });
    expect(await store.get(accountA)).toEqual(saved);
    expect(await store.get(accountB)).toEqual(defaultInstructions);
    const current = await newApiRequestUser.run(accountA, () => settings.get());
    expect(current).toEqual({
      configured: false,
      defaultModels: { text: textModel, video: videoModel },
      timeoutMs: 12_000,
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    await newApiRequestUser.run(accountA, () => settings.update({ defaultModels: { text: null } }));
    expect(await store.save(accountA, { ...defaultInstructions, revision: 1 })).toEqual({
      ...defaultInstructions,
      revision: 2,
    });
    expect(rows.get(accountA)!.preferences).toEqual({
      customPreference: { theme: 'fixture' },
      assistantInstructions: { ...defaultInstructions, revision: 2 },
      defaultModels: { video: videoModel },
      timeoutMs: 12_000,
    });
  });
});
