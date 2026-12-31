import { Prisma, type NewApiIdentity } from '@prisma/client';
import {
  assistantInstructionSettingsSchema,
  type AssistantInstructionSettings,
} from '@multimodal-canvas/domain';
import { NewApiAccountError } from './newapi-account-client';
import type { NewApiAccountService } from './newapi-account-service';

export interface AssistantInstructionStore {
  get(accountId: string): Promise<AssistantInstructionSettings>;
  save(
    accountId: string,
    value: AssistantInstructionSettings,
  ): Promise<AssistantInstructionSettings | null>;
}

const initialInstructions = { enabled: false, content: '', revision: 0 };

function parseInstructions(value: unknown, stored = false): AssistantInstructionSettings {
  const parsed = assistantInstructionSettingsSchema.safeParse(value);
  if (!parsed.success) {
    throw stored
      ? new NewApiAccountError('assistant_instructions_invalid', '保存的助手指令格式有误', 500)
      : new NewApiAccountError('invalid_request', '助手指令设置不符合要求', 400);
  }
  return parsed.data;
}

function nextInstructions(
  value: AssistantInstructionSettings,
  revision: number,
): AssistantInstructionSettings | null {
  if (value.revision !== revision) return null;
  if (revision === Number.MAX_SAFE_INTEGER) {
    throw new NewApiAccountError(
      'assistant_instructions_revision_exhausted',
      '助手指令版本已达上限',
      409,
    );
  }
  return { ...value, revision: revision + 1 };
}

export class MemoryAssistantInstructionStore implements AssistantInstructionStore {
  private readonly records = new Map<string, AssistantInstructionSettings>();

  async get(accountId: string): Promise<AssistantInstructionSettings> {
    return { ...(this.records.get(accountId) ?? initialInstructions) };
  }

  async save(
    accountId: string,
    value: AssistantInstructionSettings,
  ): Promise<AssistantInstructionSettings | null> {
    const next = nextInstructions(
      parseInstructions(value),
      this.records.get(accountId)?.revision ?? 0,
    );
    if (next) this.records.set(accountId, next);
    return next && { ...next };
  }
}

export function accountPreferences(value: Prisma.JsonValue | null): Prisma.JsonObject {
  if (value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new NewApiAccountError('account_preferences_invalid', '保存的账号偏好格式有误', 500);
  }
  return value;
}

function storedInstructions(preferences: Prisma.JsonObject): AssistantInstructionSettings {
  return Object.hasOwn(preferences, 'assistantInstructions')
    ? parseInstructions(preferences.assistantInstructions, true)
    : { ...initialInstructions };
}

/** Both preference writers lock the same row before merging the latest JSON. */
export async function updateAccountPreferences<T>(
  service: NewApiAccountService,
  identity: NewApiIdentity,
  merge: (current: Prisma.JsonObject) => { preferences: Prisma.InputJsonObject; result: T } | null,
): Promise<T | null> {
  return service.options.prisma.$transaction(
    async (tx) => {
      const [current] = await tx.$queryRaw<Array<{ preferences: Prisma.JsonValue | null }>>`
      SELECT "preferences"
      FROM "newapi_identities"
      WHERE "id" = ${identity.id}::uuid
        AND "userId" = ${identity.userId}::uuid
        AND "issuer" = ${identity.issuer}
        AND "instanceId" = ${identity.instanceId}
        AND "status" NOT IN ('revoked', 'disabled')
        AND "expiresAt" > CURRENT_TIMESTAMP
      FOR UPDATE
    `;
      if (!current)
        throw new NewApiAccountError('authorization_revoked', 'New API 授权无效，请重新登录', 401);
      const update = merge(accountPreferences(current.preferences));
      if (!update) return null;
      await tx.newApiIdentity.update({
        where: { id: identity.id },
        data: { preferences: update.preferences },
      });
      return update.result;
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
  );
}

export class NewApiAssistantInstructionStore implements AssistantInstructionStore {
  constructor(private readonly service: NewApiAccountService) {}

  async get(accountId: string): Promise<AssistantInstructionSettings> {
    const identity = await this.service.identity(accountId);
    return storedInstructions(accountPreferences(identity.preferences));
  }

  async save(
    accountId: string,
    value: AssistantInstructionSettings,
  ): Promise<AssistantInstructionSettings | null> {
    const identity = await this.service.identity(accountId);
    const input = parseInstructions(value);
    return updateAccountPreferences(this.service, identity, (preferences) => {
      const next = nextInstructions(input, storedInstructions(preferences).revision);
      return next && { preferences: { ...preferences, assistantInstructions: next }, result: next };
    });
  }
}
