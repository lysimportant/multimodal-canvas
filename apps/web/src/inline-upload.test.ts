import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  AuthSessionChangedError,
  getAuthSessionGeneration,
  verifyUnauthorized,
} from './auth-client';
import { transferInitializedUpload } from './inline-upload';

vi.mock('./auth-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./auth-client')>()),
  getAuthSessionGeneration: vi.fn(),
  readStoredAuthSession: vi.fn(() => ({ expiresAt: '2027-01-03T00:00:00Z' })),
  verifyUnauthorized: vi.fn(),
}));

const apiBaseUrl = 'https://api.example.test';
const uploadId = 'upload_12-34';
const uploadUrl = `/v1/assets/uploads/${uploadId}`;
const metadata = {
  name: 'image.png',
  mimeType: 'image/png',
  sizeBytes: 3,
  sha256: 'a'.repeat(64),
};
const asset = {
  id: 'asset-1',
  ...metadata,
  mediaType: 'image' as const,
  status: 'ready' as const,
  latestVersion: 1,
  contentUrl: '/v1/assets/asset-1/content',
  tags: [],
};
const put = vi.fn<typeof fetch>();
const complete = vi.fn(async () => Response.json({ asset }));
const readCompletedAsset = vi.fn(async (response: Response) => {
  if (!response.ok) throw new Error('legacy complete failed');
  return asset;
});
const options = {
  session: {
    uploadId,
    uploadUrl,
    completeUrl: '/v1/assets/uploads/complete',
    inlineCompletion: true,
  },
  apiBaseUrl,
  metadata,
  body: new Uint8Array([1, 2, 3]),
  expectedAuthGeneration: 1,
  complete,
  readCompletedAsset,
};

describe('上传 PUT 内联完成', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getAuthSessionGeneration).mockReturnValue(1);
    vi.stubGlobal('XMLHttpRequest', undefined);
    vi.stubGlobal('fetch', put);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    [undefined, 'complete=personal'],
    ['project/a &其他', 'complete=project&projectId=project%2Fa%20%26%E5%85%B6%E4%BB%96'],
  ])('协商后为 %s 发送一个 PUT，并直接返回有效回执', async (projectId, query) => {
    put.mockResolvedValueOnce(Response.json({ asset }, { status: 201 }));

    await expect(transferInitializedUpload({ ...options, projectId })).resolves.toEqual(asset);

    expect(put).toHaveBeenCalledOnce();
    expect(put).toHaveBeenCalledWith(
      `${apiBaseUrl}${uploadUrl}?${query}`,
      expect.objectContaining({ method: 'PUT', body: options.body, credentials: 'include' }),
    );
    expect(complete).not.toHaveBeenCalled();
  });

  it('用 XHR 的响应文本确认并保留传输进度', async () => {
    const open = vi.fn();
    const send = vi.fn();
    const progress = vi.fn();
    vi.stubGlobal(
      'XMLHttpRequest',
      class {
        status = 201;
        responseText = JSON.stringify({ asset });
        open = open;
        setRequestHeader() {}
        upload: { onprogress?: (event: ProgressEvent) => void; onload?: () => void } = {};
        onload?: () => void;
        send(body: Uint8Array) {
          send(body);
          this.upload.onprogress?.({
            lengthComputable: true,
            loaded: 1,
            total: 2,
          } as ProgressEvent);
          this.upload.onload?.();
          this.onload?.();
        }
      },
    );

    await expect(transferInitializedUpload({ ...options, onProgress: progress })).resolves.toEqual(
      asset,
    );

    expect(open).toHaveBeenCalledWith('PUT', `${apiBaseUrl}${uploadUrl}?complete=personal`);
    expect(send).toHaveBeenCalledExactlyOnceWith(options.body);
    expect(progress).toHaveBeenCalledWith({ phase: 'transferring', fraction: 0.5 });
    expect(progress).toHaveBeenCalledWith({ phase: 'confirming' });
    expect(put).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
  });

  it.each([
    [undefined, uploadId, uploadUrl, `${apiBaseUrl}${uploadUrl}`],
    ['true', uploadId, uploadUrl, `${apiBaseUrl}${uploadUrl}`],
    [true, uploadId, `${apiBaseUrl}${uploadUrl}`, `${apiBaseUrl}${uploadUrl}`],
    [
      true,
      uploadId,
      'https://objects.example.test/file?signature=test',
      'https://objects.example.test/file?signature=test',
    ],
    [true, uploadId, `${uploadUrl}?signature=test`, `${apiBaseUrl}${uploadUrl}?signature=test`],
    [true, uploadId, `/prefix${uploadUrl}`, `${apiBaseUrl}/prefix${uploadUrl}`],
    [true, uploadId, '/v1/assets/uploads/different', `${apiBaseUrl}/v1/assets/uploads/different`],
    [true, '..', '/v1/assets/uploads/..', `${apiBaseUrl}/v1/assets/uploads/..`],
    [true, '%2f', '/v1/assets/uploads/%2f', `${apiBaseUrl}/v1/assets/uploads/%2f`],
  ])(
    '仅协商精确相对地址（能力 %s，ID %s，地址 %s）',
    async (inlineCompletion, id, url, expected) => {
      put.mockResolvedValueOnce(new Response(null, { status: 200 }));

      await expect(
        transferInitializedUpload({
          ...options,
          session: { ...options.session, inlineCompletion, uploadId: id, uploadUrl: url },
        }),
      ).resolves.toEqual(asset);

      expect(put).toHaveBeenCalledExactlyOnceWith(
        expected,
        expect.objectContaining({ method: 'PUT' }),
      );
      expect(complete).toHaveBeenCalledOnce();
    },
  );

  it('协商后仅以明确 204 降级到旧完成接口', async () => {
    put.mockResolvedValueOnce(new Response(null, { status: 204 }));

    await expect(transferInitializedUpload(options)).resolves.toEqual(asset);

    expect(put).toHaveBeenCalledOnce();
    expect(complete).toHaveBeenCalledOnce();
    expect(readCompletedAsset).toHaveBeenCalledOnce();
  });

  it('降级完成请求的结果无法确认时保留未知状态且不重发', async () => {
    put.mockResolvedValueOnce(new Response(null, { status: 204 }));
    complete.mockResolvedValueOnce(new Response(null, { status: 502 }));

    await expect(transferInitializedUpload(options)).rejects.toThrow('请先刷新资源库核对');

    expect(put).toHaveBeenCalledOnce();
    expect(complete).toHaveBeenCalledOnce();
  });

  it.each([
    ['错误结构', { id: asset.id }],
    ['资产状态', { ...asset, status: 'processing' }],
    ['缺少版本', { ...asset, latestVersion: undefined }],
    ['版本不符', { ...asset, latestVersion: 2 }],
    ['大小不符', { ...asset, sizeBytes: 4 }],
    ['缺少摘要', { ...asset, sha256: undefined }],
    ['摘要不符', { ...asset, sha256: 'b'.repeat(64) }],
  ])('拒绝异常 201 回执（%s）并提示核对资源库', async (_reason, invalid) => {
    put.mockResolvedValueOnce(Response.json({ asset: invalid }, { status: 201 }));

    await expect(transferInitializedUpload(options)).rejects.toThrow('请先刷新资源库核对');

    expect(put).toHaveBeenCalledOnce();
    expect(complete).not.toHaveBeenCalled();
  });

  it.each([200, 408, 500, 502, 504])('不因 HTTP %s 重发 PUT 或降级到 POST', async (status) => {
    put.mockResolvedValueOnce(new Response(null, { status }));

    await expect(transferInitializedUpload(options)).rejects.toThrow('请先刷新资源库核对');

    expect(put).toHaveBeenCalledOnce();
    expect(complete).not.toHaveBeenCalled();
  });

  it.each([
    [410, '上传会话已过期'],
    [413, '超过单文件 512 MB 上传上限'],
    [507, '服务器上传空间不足'],
  ])('保留明确 HTTP %s 的失败原因', async (status, message) => {
    put.mockResolvedValueOnce(new Response(null, { status }));

    await expect(transferInitializedUpload(options)).rejects.toThrow(message);

    expect(put).toHaveBeenCalledOnce();
    expect(complete).not.toHaveBeenCalled();
  });

  it('保留 401 鉴权验证而不重发写请求', async () => {
    put.mockResolvedValueOnce(new Response(null, { status: 401 }));

    await expect(transferInitializedUpload(options)).rejects.toThrow('登录状态已过期');

    expect(verifyUnauthorized).toHaveBeenCalledExactlyOnceWith(
      apiBaseUrl,
      1,
      '2027-01-03T00:00:00Z',
    );
    expect(put).toHaveBeenCalledOnce();
    expect(complete).not.toHaveBeenCalled();
  });

  it.each([new TypeError('Network error'), new DOMException('Timeout', 'TimeoutError')])(
    '不重发未得到 HTTP 响应的 PUT',
    async (error) => {
      put.mockRejectedValueOnce(error);

      await expect(transferInitializedUpload(options)).rejects.toThrow('请先刷新资源库核对');

      expect(put).toHaveBeenCalledOnce();
      expect(complete).not.toHaveBeenCalled();
    },
  );

  it('收到不可解析的 JSON 时保留未知状态', async () => {
    put.mockResolvedValueOnce(new Response('<html>', { status: 201 }));

    await expect(transferInitializedUpload(options)).rejects.toThrow('请先刷新资源库核对');

    expect(put).toHaveBeenCalledOnce();
    expect(complete).not.toHaveBeenCalled();
  });

  it('会话切换后不接纳旧资源且不发出降级 POST', async () => {
    put.mockImplementationOnce(async () => {
      vi.mocked(getAuthSessionGeneration).mockReturnValue(2);
      return new Response(null, { status: 204 });
    });

    await expect(transferInitializedUpload(options)).rejects.toBeInstanceOf(
      AuthSessionChangedError,
    );

    expect(put).toHaveBeenCalledOnce();
    expect(complete).not.toHaveBeenCalled();
  });

  it('取消时保留中止原因且不发出降级 POST', async () => {
    const controller = new AbortController();
    put.mockImplementationOnce(async () => {
      controller.abort();
      return new Response(null, { status: 204 });
    });

    await expect(transferInitializedUpload({ ...options, signal: controller.signal })).rejects.toBe(
      controller.signal.reason,
    );

    expect(put).toHaveBeenCalledOnce();
    expect(complete).not.toHaveBeenCalled();
  });
});
