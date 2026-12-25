import { useEffect, useRef, useState } from 'react';

import type { NewApiAccount } from './query/account-sync';
import { PUBLIC_API_CATALOG_URL } from './workspace/contracts';

const catalog = new URL(PUBLIC_API_CATALOG_URL);
const newApiOrigin = catalog.protocol === 'https:' ? catalog.origin : undefined;

type EmbedStatus = 'waiting' | 'ready' | 'login-required' | 'error';

/** 父页只提供比对目标，业务访问由画布会话及服务端账户数据决定。 */
export function useEmbeddedAccount({
  parent,
  authLoading,
  authRestoreFailed,
  userId,
  account,
  accountError,
}: {
  parent?: Window;
  authLoading: boolean;
  authRestoreFailed: boolean;
  userId?: string;
  account?: NewApiAccount;
  accountError: Error | null;
}): EmbedStatus {
  const [expectedUserId, setExpectedUserId] = useState<string>();
  const requestedIdentity = useRef(false);
  const lastSignal = useRef<EmbedStatus>('waiting');

  useEffect(() => {
    if (!parent || !newApiOrigin) return;
    const receiveIdentity = (event: MessageEvent<unknown>) => {
      if (event.origin !== newApiOrigin || event.source !== parent) return;
      const data = event.data;
      if (
        !data ||
        typeof data !== 'object' ||
        Array.isArray(data) ||
        !('type' in data) ||
        data.type !== 'newapi:identity' ||
        !('userId' in data) ||
        typeof data.userId !== 'string' ||
        !/^[1-9][0-9]*$/.test(data.userId)
      )
        return;
      setExpectedUserId(data.userId);
    };
    window.addEventListener('message', receiveIdentity);
    if (!requestedIdentity.current) {
      requestedIdentity.current = true;
      parent.postMessage({ type: 'canvas:identify' }, newApiOrigin);
    }
    return () => window.removeEventListener('message', receiveIdentity);
  }, [parent]);

  let status: EmbedStatus = 'waiting';
  if (!parent) status = 'ready';
  else if (!newApiOrigin || authRestoreFailed) status = 'error';
  else if (!authLoading) {
    if (!userId) status = 'login-required';
    else if (expectedUserId) {
      if (accountError) {
        status =
          'status' in accountError && accountError.status === 401 ? 'login-required' : 'error';
      } else if (account) {
        status =
          account.issuer === newApiOrigin &&
          account.externalUserId === expectedUserId &&
          account.status === 'active'
            ? 'ready'
            : 'login-required';
      }
    }
  }

  useEffect(() => {
    if (!parent || !newApiOrigin || status === 'waiting' || lastSignal.current === status) return;
    lastSignal.current = status;
    parent.postMessage({ type: `canvas:${status}` }, newApiOrigin);
  }, [parent, status]);

  return status;
}
