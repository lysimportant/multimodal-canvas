import { useCallback, useEffect, useRef } from 'react';
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';

import { apiFetch, AuthSessionChangedError, getAuthSessionGeneration } from '../auth-client';
import { API_BASE_URL } from '../workspace/contracts';
import { modelCatalogQueryKey } from './models';

export type NewApiAccount = {
  issuer: string;
  externalUserId: string;
  displayName?: string;
  status: string;
  syncedAt?: string;
  catalogVersion?: string;
  error?: string;
  credits?: number;
  groups: Array<{
    group: string;
    credentialId?: string;
    credentialVersion?: number;
    repairable?: boolean;
    repairPending?: boolean;
    status: string;
    error?: string;
    modelCount?: number;
  }>;
  links: { models?: string; account?: string };
};

export const newApiAccountQueryKey = (userId?: string) =>
  ['newapi-account', userId ?? 'anonymous'] as const;

class AccountRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

async function readAccountResponse(response: Response): Promise<NewApiAccount> {
  const payload: unknown = await response.json().catch(() => ({}));
  const result = (
    payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {}
  ) as NewApiAccount | { account?: NewApiAccount; error?: string };
  const account = 'account' in result ? result.account : result;
  if (
    !response.ok ||
    !account ||
    typeof account !== 'object' ||
    !('groups' in account) ||
    !Array.isArray(account.groups)
  )
    throw new AccountRequestError(
      ('error' in result && result.error) || 'New API 账号加载或同步失败',
      response.status,
    );
  return account;
}

export async function fetchNewApiAccount(
  signal?: AbortSignal,
  options?: { forceRefresh?: boolean; expectedAuthGeneration?: number },
): Promise<NewApiAccount> {
  const generation = options?.expectedAuthGeneration ?? getAuthSessionGeneration();
  const url = options?.forceRefresh
    ? `${API_BASE_URL}/v1/account/newapi?refresh=1`
    : `${API_BASE_URL}/v1/account/newapi`;
  const response = await apiFetch(
    url,
    { signal },
    { expectedAuthGeneration: generation, skipUnauthorized: true },
  );
  const account = await readAccountResponse(response);
  signal?.throwIfAborted();
  if (generation !== getAuthSessionGeneration()) throw new AuthSessionChangedError();
  return account;
}

export function useNewApiAccountQuery(userId?: string) {
  return useQuery({
    queryKey: newApiAccountQueryKey(userId),
    queryFn: ({ signal }) => fetchNewApiAccount(signal),
    enabled: Boolean(userId),
    refetchOnReconnect: (query) => query.state.data === undefined,
  });
}

const pendingSyncs = new WeakMap<QueryClient, Map<string, Promise<NewApiAccount>>>();

/** 手动与自动同步共享在途请求，旧会话的结果不能重新填入已清空的缓存。 */
export function synchronizeNewApiAccount(client: QueryClient, userId: string) {
  const generation = getAuthSessionGeneration();
  const identity = `${userId}:${generation}`;
  let pending = pendingSyncs.get(client);
  if (!pending) {
    pending = new Map();
    pendingSyncs.set(client, pending);
  }
  const existing = pending.get(identity);
  if (existing) return existing;
  const request = (async () => {
    const response = await apiFetch(
      `${API_BASE_URL}/v1/account/newapi/sync`,
      { method: 'POST' },
      { expectedAuthGeneration: generation },
    );
    const account = await readAccountResponse(response);
    if (generation !== getAuthSessionGeneration()) throw new Error('账号已变化，同步结果已忽略');
    await client.cancelQueries({ queryKey: newApiAccountQueryKey(userId) });
    if (generation !== getAuthSessionGeneration()) throw new Error('账号已变化，同步结果已忽略');
    client.setQueryData(newApiAccountQueryKey(userId), account);
    await client.invalidateQueries({
      queryKey: [...modelCatalogQueryKey, userId],
      refetchType: 'none',
    });
    return account;
  })().finally(() => pending.delete(identity));
  pending.set(identity, request);
  return request;
}

/** 每次打开应用或刷新页面同步一次；导航、普通重渲染和 StrictMode 不重复提交。 */
export function useAutomaticAccountSync(
  userId: string | undefined,
  ready: boolean,
  onError: (message: string) => void,
) {
  const client = useQueryClient();
  const generation = getAuthSessionGeneration();
  const attempted = useRef<string | null>(null);
  const mounted = useRef(false);
  const reportError = useRef(onError);
  reportError.current = onError;

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    if (!ready || !userId) return;
    const identity = `${userId}:${generation}`;
    if (attempted.current === identity) return;
    attempted.current = identity;
    void (async () => {
      const account = await client.fetchQuery({
        queryKey: newApiAccountQueryKey(userId),
        queryFn: ({ signal }) => fetchNewApiAccount(signal),
        staleTime: 0,
      });
      if (
        !mounted.current ||
        generation !== getAuthSessionGeneration() ||
        attempted.current !== identity
      )
        return;
      if (
        !account.externalUserId ||
        !account.issuer ||
        !['active', 'unavailable'].includes(account.status)
      )
        return;
      const updated = await synchronizeNewApiAccount(client, userId);
      if (
        !mounted.current ||
        generation !== getAuthSessionGeneration() ||
        attempted.current !== identity
      )
        return;
      await client.refetchQueries(
        { queryKey: [...modelCatalogQueryKey, userId], type: 'active' },
        { throwOnError: true },
      );
      if (
        updated.status !== 'active' ||
        updated.error ||
        updated.groups.some((group) => group.status !== 'active')
      )
        throw new Error('账号或部分分组未同步成功');
    })().catch((error: unknown) => {
      if (
        !mounted.current ||
        generation !== getAuthSessionGeneration() ||
        attempted.current !== identity
      )
        return;
      // 本地账号或尚未授权的账号没有可自动同步的 New API 身份。
      if (error instanceof AccountRequestError && [401, 403, 404].includes(error.status)) return;
      reportError.current('模型与分组自动同步失败，当前数据已保留，可在设置中重试。');
    });
  }, [client, generation, ready, userId]);
  return useAutomaticCreditsRefresh(client, ready ? userId : undefined, generation);
}

const CREDITS_REFRESH_MS = 5_000;
const CREDITS_RESUME_COALESCE_MS = 200;
const MAX_CREDITS_RETRY_MS = 60_000;

function hasAccountCatalogChanged(
  previous: NewApiAccount | undefined,
  next: NewApiAccount,
): boolean {
  if (!previous) return false;
  if (previous.issuer !== next.issuer || previous.externalUserId !== next.externalUserId) {
    return false;
  }
  if (
    previous.catalogVersion !== undefined &&
    next.catalogVersion !== undefined &&
    previous.catalogVersion !== next.catalogVersion
  ) {
    return true;
  }
  if (
    previous.syncedAt !== undefined &&
    next.syncedAt !== undefined &&
    previous.syncedAt !== next.syncedAt
  ) {
    return true;
  }
  if (previous.groups.length !== next.groups.length) return true;
  for (let i = 0; i < next.groups.length; i += 1) {
    const prevGroup = previous.groups[i];
    const nextGroup = next.groups[i];
    if (
      !prevGroup ||
      !nextGroup ||
      prevGroup.group !== nextGroup.group ||
      prevGroup.status !== nextGroup.status ||
      prevGroup.modelCount !== nextGroup.modelCount ||
      prevGroup.credentialVersion !== nextGroup.credentialVersion
    ) {
      return true;
    }
  }
  return false;
}

/** 页面只保留一个积分刷新计时器。手动同步、查询和即时刷新共享账号缓存。 */
function useAutomaticCreditsRefresh(
  client: QueryClient,
  userId: string | undefined,
  generation: number,
) {
  const refreshNow = useRef<() => void>(undefined);

  useEffect(() => {
    if (!userId) return;
    const key = newApiAccountQueryKey(userId);
    const identity = `${userId}:${generation}`;
    let active = true;
    let inFlight = false;
    let queuedForce = false;
    let retryDelay = CREDITS_REFRESH_MS;
    let timer: number | undefined;
    let lastResumeAt = -Infinity;
    const current = () => active && generation === getAuthSessionGeneration();
    const available = () => document.visibilityState !== 'hidden' && navigator.onLine;

    const clearTimer = () => window.clearTimeout(timer);
    const schedule = () => {
      clearTimer();
      if (current() && available()) timer = window.setTimeout(refresh, retryDelay);
    };

    async function refresh(force = false) {
      if (!current() || !available()) return;
      if (inFlight) {
        queuedForce ||= force;
        return;
      }
      clearTimer();
      inFlight = true;
      let failed = false;
      const syncing = pendingSyncs.get(client)?.get(identity);
      if (force) {
        const fetchStatus = client.getQueryState(key)?.fetchStatus;
        queuedForce = Boolean(syncing || (fetchStatus && fetchStatus !== 'idle'));
      }

      try {
        if (syncing) await syncing;
        else {
          let catalogChanged = false;
          await client.fetchQuery({
            queryKey: key,
            staleTime: 0,
            queryFn: async ({ signal }) => {
              const previous = client.getQueryData<NewApiAccount>(key);
              try {
                const account = await fetchNewApiAccount(
                  AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
                  { forceRefresh: force, expectedAuthGeneration: generation },
                );
                if (!current()) throw new AuthSessionChangedError();
                if (
                  previous?.status === 'active' &&
                  previous.issuer === account.issuer &&
                  previous.externalUserId === account.externalUserId
                ) {
                  if (account.status === 'unavailable') {
                    failed = true;
                    return previous;
                  }
                  if (account.status === 'active' && account.credits === undefined) {
                    failed = true;
                    catalogChanged = hasAccountCatalogChanged(previous, account);
                    return { ...account, credits: previous.credits };
                  }
                }
                catalogChanged = hasAccountCatalogChanged(previous, account);
                return account;
              } catch (error) {
                failed = true;
                if (
                  !previous ||
                  !current() ||
                  signal.aborted ||
                  (error instanceof AccountRequestError && [401, 403, 404].includes(error.status))
                )
                  throw error;
                return previous;
              }
            },
          });
          if (catalogChanged && current()) {
            void client.invalidateQueries({
              queryKey: [...modelCatalogQueryKey, userId],
              refetchType: 'active',
            });
          }
        }
      } catch {
        failed = true;
      } finally {
        inFlight = false;
        if (current()) {
          retryDelay = failed ? Math.min(retryDelay * 2, MAX_CREDITS_RETRY_MS) : CREDITS_REFRESH_MS;
          if (queuedForce && available()) {
            queuedForce = false;
            void refresh(true);
          } else {
            schedule();
          }
        }
      }
    }

    const refreshImmediately = () => {
      if (!available()) {
        clearTimer();
        return;
      }
      void refresh(true);
    };
    const pause = () => {
      lastResumeAt = -Infinity;
      clearTimer();
    };
    const refreshAfterResume = () => {
      if (!available()) {
        pause();
        return;
      }
      // 聚焦、页面可见和联网可能是同一次返回；业务刷新仍可独立触发。
      const now = Date.now();
      if (now - lastResumeAt < CREDITS_RESUME_COALESCE_MS) return;
      lastResumeAt = now;
      void refresh(true);
    };
    refreshNow.current = refreshImmediately;
    schedule();
    document.addEventListener('visibilitychange', refreshAfterResume);
    window.addEventListener('focus', refreshAfterResume);
    window.addEventListener('online', refreshAfterResume);
    window.addEventListener('offline', pause);
    return () => {
      active = false;
      clearTimer();
      refreshNow.current = undefined;
      document.removeEventListener('visibilitychange', refreshAfterResume);
      window.removeEventListener('focus', refreshAfterResume);
      window.removeEventListener('online', refreshAfterResume);
      window.removeEventListener('offline', pause);
    };
  }, [client, generation, userId]);

  return useCallback(() => refreshNow.current?.(), []);
}
