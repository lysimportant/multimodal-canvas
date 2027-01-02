import { assetSchema, type Asset } from '@multimodal-canvas/domain';

import {
  AuthSessionChangedError,
  getAuthSessionGeneration,
  readStoredAuthSession,
  verifyUnauthorized,
} from './auth-client';
import {
  resolveUploadUrl,
  type UploadMetadata,
  type UploadTransferProgress,
  uploadFailureMessage,
  uploadTransferProgress,
  UPLOAD_TIMEOUT_MS,
} from './upload-utils';

type UploadSession = {
  uploadId: string;
  uploadUrl: string;
  completeUrl: string;
  inlineCompletion?: unknown;
};

export type UploadInitResult = Partial<UploadSession> & { error?: string };

export function isUploadSession(result: UploadInitResult | null): result is UploadSession {
  return (
    typeof result?.uploadId === 'string' &&
    !!result.uploadId &&
    typeof result.uploadUrl === 'string' &&
    !!result.uploadUrl &&
    typeof result.completeUrl === 'string' &&
    !!result.completeUrl
  );
}

type PutResponse = { status: number; json: () => Promise<unknown> };

function isKnownUploadFailure(status: number) {
  return status === 401 || status === 410 || status === 413 || status === 507;
}

function putWithProgress(
  url: string,
  body: XMLHttpRequestBodyInit,
  name: string,
  signal?: AbortSignal,
  onProgress?: (progress: UploadTransferProgress) => void,
): Promise<PutResponse> {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open('PUT', url);
    request.withCredentials = true;
    request.timeout = UPLOAD_TIMEOUT_MS;
    request.setRequestHeader('content-type', 'application/octet-stream');
    if (onProgress) {
      request.upload.onprogress = (event) => onProgress(uploadTransferProgress(event));
      request.upload.onload = () => onProgress({ phase: 'confirming' });
    }
    request.onerror = () => reject(new Error(`${name} 上传请求失败`));
    request.ontimeout = () => reject(new Error(`${name} 上传超时，请检查网络后重试`));
    request.onabort = () => reject(signal?.reason ?? new DOMException('上传已取消', 'AbortError'));
    const abortUpload = () => request.abort();
    signal?.addEventListener('abort', abortUpload, { once: true });
    request.onloadend = () => signal?.removeEventListener('abort', abortUpload);
    request.onload = () =>
      resolve({
        status: request.status,
        json: async () => JSON.parse(request.responseText) as unknown,
      });
    try {
      request.send(body);
    } catch (error) {
      signal?.removeEventListener('abort', abortUpload);
      throw error;
    }
  });
}

/** 仅为服务端明确协商的本地上传路径添加完成模式，一次 PUT 后按状态处理回执。 */
export async function transferInitializedUpload({
  session,
  apiBaseUrl,
  projectId,
  metadata,
  body,
  expectedAuthGeneration,
  signal,
  onProgress,
  complete,
  readCompletedAsset,
}: {
  session: UploadSession;
  apiBaseUrl: string;
  projectId?: string;
  metadata: UploadMetadata;
  body: XMLHttpRequestBodyInit;
  expectedAuthGeneration: number;
  signal?: AbortSignal;
  onProgress?: (progress: UploadTransferProgress) => void;
  complete: () => Promise<Response>;
  readCompletedAsset: (response: Response) => Promise<Asset>;
}): Promise<Asset> {
  const { uploadId, uploadUrl } = session;
  const inline =
    session.inlineCompletion === true &&
    uploadId.length > 0 &&
    !/[^A-Za-z0-9_-]/.test(uploadId) &&
    uploadUrl === `/v1/assets/uploads/${uploadId}`;
  const url = resolveUploadUrl(uploadUrl, apiBaseUrl);
  const target = inline
    ? `${url}?${projectId === undefined ? 'complete=personal' : `complete=project&projectId=${encodeURIComponent(projectId)}`}`
    : url;
  const uncertain = (detail?: string) =>
    new Error(
      `${metadata.name} 上传结果无法确认${detail ? `（${detail}）` : ''}，请先刷新资源库核对`,
    );
  let putStarted = false;
  const assertActive = () => {
    signal?.throwIfAborted();
    if (expectedAuthGeneration === getAuthSessionGeneration()) return;
    const error = new AuthSessionChangedError();
    if (inline && putStarted) error.message = uncertain('账户状态已改变').message;
    throw error;
  };

  assertActive();
  const uploadExpiresAt = readStoredAuthSession()?.expiresAt;
  onProgress?.({ phase: 'transferring', fraction: 0 });
  assertActive();
  let response: PutResponse;
  try {
    putStarted = true;
    if (typeof XMLHttpRequest !== 'undefined') {
      response = await putWithProgress(target, body, metadata.name, signal, onProgress);
    } else {
      const timeout = AbortSignal.timeout(UPLOAD_TIMEOUT_MS);
      response = await fetch(target, {
        method: 'PUT',
        credentials: 'include',
        headers: { 'content-type': 'application/octet-stream' },
        body,
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    }
  } catch (error) {
    assertActive();
    if (inline) throw uncertain();
    throw error;
  }
  assertActive();
  if (response.status === 401) {
    void verifyUnauthorized(apiBaseUrl, expectedAuthGeneration, uploadExpiresAt);
  }
  if (isKnownUploadFailure(response.status)) {
    throw new Error(uploadFailureMessage(metadata.name, response.status));
  }

  if (inline && response.status !== 204) {
    if (response.status !== 201) throw uncertain(`HTTP ${response.status}`);
    onProgress?.({ phase: 'confirming' });
    const receipt = (await response.json().catch(() => null)) as { asset?: unknown } | null;
    assertActive();
    const parsed = assetSchema.safeParse(receipt?.asset);
    if (
      !parsed.success ||
      parsed.data.status !== 'ready' ||
      parsed.data.latestVersion !== 1 ||
      parsed.data.sizeBytes !== metadata.sizeBytes ||
      parsed.data.sha256 !== metadata.sha256
    ) {
      throw uncertain();
    }
    return parsed.data;
  }

  if (response.status < 200 || response.status >= 300) {
    throw new Error(uploadFailureMessage(metadata.name, response.status));
  }
  onProgress?.({ phase: 'confirming' });
  assertActive();
  let completeResponse: Response | undefined;
  try {
    completeResponse = await complete();
    assertActive();
    const asset = await readCompletedAsset(completeResponse);
    assertActive();
    return asset;
  } catch (error) {
    assertActive();
    if (inline) {
      const status = completeResponse?.status;
      if (status !== undefined && isKnownUploadFailure(status)) {
        throw new Error(uploadFailureMessage(metadata.name, status));
      }
      throw uncertain(status !== undefined && status >= 400 ? `HTTP ${status}` : undefined);
    }
    throw error;
  }
}
