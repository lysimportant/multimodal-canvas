import { assetSchema, type Asset } from '@multimodal-canvas/domain';

import { apiFetch, getAuthSessionGeneration } from '../auth-client';
import {
  isUploadSession,
  transferInitializedUpload,
  type UploadInitResult,
} from '../inline-upload';
import {
  assertUploadSize,
  buildUploadCompletePayload,
  buildUploadInitPayload,
  resolveCompleteUrl,
  sha256Hex,
} from '../upload-utils';
import { API_BASE_URL } from './contracts';

type CompleteResponse = {
  asset?: unknown;
  error?: string;
};

/** 兼容现代 File 与旧版测试/浏览器实现，读取文件原始字节。 */
async function readFileBytes(file: File): Promise<ArrayBuffer> {
  if (typeof file.arrayBuffer === 'function') return file.arrayBuffer();
  return new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error('无法读取文件'));
    reader.onload = () => {
      if (reader.result instanceof ArrayBuffer) resolve(reader.result);
      else reject(new Error('无法读取文件'));
    };
    reader.readAsArrayBuffer(file);
  });
}

/**
 * 将文件上传为个人资源，供 Skill 工作台的临时优化上下文引用。
 *
 * @param file 浏览器选择的本地文件；服务端会按文件名和 MIME 类型判断媒体类型。
 * @returns 已完成校验、可插入 PromptDocument 提及的资源摘要。
 * @throws Error 上传初始化、内容传输、会话切换或完成确认失败时抛出，不重发写请求。
 */
export async function uploadSkillWorkbenchAsset(file: File): Promise<Asset> {
  assertUploadSize(file);
  const expectedAuthGeneration = getAuthSessionGeneration();
  const content = await readFileBytes(file);
  if (content.byteLength === 0) throw new Error(`${file.name} 不能为空`);

  const metadata = {
    name: file.name,
    mimeType: file.type || 'application/octet-stream',
    sizeBytes: content.byteLength,
    sha256: await sha256Hex(content),
  };
  const initResponse = await apiFetch(
    `${API_BASE_URL}/v1/assets/uploads/init`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(buildUploadInitPayload(metadata)),
    },
    { expectedAuthGeneration },
  );
  const initResult = (await initResponse.json().catch(() => null)) as UploadInitResult | null;
  if (!initResponse.ok || !isUploadSession(initResult)) {
    throw new Error(initResult?.error ?? `${file.name} 上传初始化失败`);
  }

  return transferInitializedUpload({
    session: initResult,
    apiBaseUrl: API_BASE_URL,
    metadata,
    body: content,
    expectedAuthGeneration,
    complete: () =>
      apiFetch(
        resolveCompleteUrl(initResult.completeUrl, API_BASE_URL),
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(buildUploadCompletePayload(initResult.uploadId, metadata)),
        },
        { expectedAuthGeneration },
      ),
    readCompletedAsset: async (response) => {
      const result = (await response.json().catch(() => null)) as CompleteResponse | null;
      if (!response.ok || !result?.asset) {
        throw new Error(result?.error ?? `${file.name} 上传完成确认失败`);
      }
      return assetSchema.parse(result.asset);
    },
  });
}
