import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Asset } from '@multimodal-canvas/domain';
import { clearAuthSession, persistAuthSession } from '../auth-client';
import { fetchNodeAssetDownload } from './node-asset-download';

it('压缩下载在响应大小超限时中止，未声明长度也受限', async () => {
  for (const headers of [new Headers({ 'content-length': '100' }), new Headers()]) {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('12345', { headers })));
    await expect(fetchNodeAssetDownload(makeAsset(), undefined, 4)).rejects.toThrow('图片过大');
  }
});

/** 创建隔离测试产物，不访问真实 Provider 或本地用户文件。 */
function makeAsset(overrides: Partial<Asset> = {}): Asset {
  return {
    id: 'asset-image',
    name: '节点图片',
    mediaType: 'image',
    mimeType: 'image/png',
    sizeBytes: 5,
    status: 'ready',
    contentUrl: '/v1/assets/asset-image/content',
    tags: [],
    ...overrides,
  };
}

/** 使用短期合成会话验证鉴权边界，不读取真实凭据。 */
function signIn(): void {
  persistAuthSession({
    accessToken: 'synthetic-node-download-test',
    tokenType: 'Bearer',
    expiresIn: 3600,
    expiresAt: new Date(Date.now() + 3600000).toISOString(),
    user: {
      id: 'download-user',
      email: 'download@example.test',
      role: 'user',
      createdAt: '2026-01-01',
    },
  });
}

afterEach(() => {
  clearAuthSession();
  vi.unstubAllGlobals();
});

describe('节点媒体下载', () => {
  it('索引latestVersion冻结到同版原文件，不会下载随后变化的latest内容', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response('original-v2', { headers: { 'content-type': 'image/png' } }));
    vi.stubGlobal('fetch', fetchMock);
    await fetchNodeAssetDownload(makeAsset({ latestVersion: 2 }));
    expect(String(fetchMock.mock.calls[0][0])).toContain(
      '/v1/assets/asset-image/versions/2/content',
    );
    expect(String(fetchMock.mock.calls[0][0])).not.toContain('thumbnail');
  });

  it('携带 API 会话下载指定版本并保留服务端文件名', async () => {
    signIn();
    const fetchMock = vi.fn().mockResolvedValue(
      new Response('media', {
        headers: {
          'content-type': 'video/mp4',
          'content-disposition': "attachment; filename*=UTF-8''%E8%A7%86%E9%A2%91.mp4",
        },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const abort = new AbortController();
    const result = await fetchNodeAssetDownload(
      makeAsset({
        mediaType: 'video',
        mimeType: 'video/mp4',
        contentUrl: '/v1/assets/asset-video/versions/3/content',
      }),
      abort.signal,
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://localhost:3000/v1/assets/asset-video/versions/3/content');
    expect(new Headers(init.headers).has('authorization')).toBe(false);
    expect(init.credentials).toBe('include');
    expect(init.signal?.aborted).toBe(false);
    abort.abort();
    expect(init.signal?.aborted).toBe(true);
    expect(result.filename).toBe('视频.mp4');
    expect(result.blob.size).toBe(5);
    expect(result.blob.type).toBe('video/mp4');
  });

  it.each([
    'https://cdn.example/result.png?signature=synthetic',
    'data:image/png;base64,bWVkaWE=',
    'blob:http://localhost:5173/synthetic-blob',
  ])('外部或浏览器产物 %s 不携带 Bearer 与 Cookie', async (contentUrl) => {
    signIn();
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response('media', { headers: { 'content-type': 'image/png' } }));
    vi.stubGlobal('fetch', fetchMock);

    const result = await fetchNodeAssetDownload(makeAsset({ contentUrl }));
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(contentUrl);
    expect(new Headers(init.headers).has('authorization')).toBe(false);
    expect(init.credentials).toBe('omit');
    expect(init.referrerPolicy).toBe('no-referrer');
    expect(result.filename).toBe('节点图片.png');
  });

  it('授权失败显式拒绝，不降级为无鉴权请求', async () => {
    signIn();
    const fetchMock = vi.fn().mockResolvedValue(new Response('forbidden', { status: 403 }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(fetchNodeAssetDownload(makeAsset())).rejects.toThrow('下载失败（403）');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('空响应拒绝下载，不制造损坏文件', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('')));
    await expect(fetchNodeAssetDownload(makeAsset())).rejects.toThrow('下载内容为空');
  });

  it('网络失败保留原因但界面消息不包含地址或签名', async () => {
    const cause = new Error('https://cdn.example/result.png?signature=synthetic');
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(cause));
    const error = await fetchNodeAssetDownload(makeAsset()).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe('下载失败，请检查网络或资源跨域权限后重试');
    expect((error as Error).cause).toBe(cause);
  });

  it('取消请求保留 AbortError 供节点忽略旧结果', async () => {
    const abort = new AbortController();
    const cause = new DOMException('Aborted', 'AbortError');
    // 已取消请求在 apiFetch 前置检查时拒绝，不会进入底层 fetch。
    abort.abort(cause);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(fetchNodeAssetDownload(makeAsset(), abort.signal)).rejects.toBe(cause);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

const fixedAssetId = 'c9d8c088-d2cc-4f62-95fb-f1eb98dda501';
const fixedPath = `/v1/assets/${fixedAssetId}/versions/1/content`;
const fixedContentUrl = `http://localhost:3000${fixedPath}`;
const accessUrl = `http://localhost:3000/v1/assets/${fixedAssetId}/access-url`;

function fixedAsset(overrides: Partial<Asset> = {}): Asset {
  return makeAsset({ id: fixedAssetId, contentUrl: fixedPath, ...overrides });
}

function syntheticOssUrl(region = 'hangzhou'): URL {
  const url = new URL(`https://synthetic-bucket.s3.oss-cn-${region}.aliyuncs.com/local-fixture`);
  url.search = new URLSearchParams({
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': 'synthetic-key/20261225/test/s3/aws4_request',
    'X-Amz-Date': '20261225T010000Z',
    'X-Amz-Expires': '300',
    'X-Amz-SignedHeaders': 'host',
    'X-Amz-Signature': '0'.repeat(64),
  }).toString();
  return url;
}

describe('固定第 1 版 OSS 原件下载', () => {
  it.each([
    { region: 'hangzhou', mediaType: 'image', mimeType: 'image/png', filename: 'original.png' },
    { region: 'hongkong', mediaType: 'video', mimeType: 'video/mp4', filename: 'original.mp4' },
  ] as const)(
    '从 $region 直接下载 $mediaType 原件',
    async ({ region, mediaType, mimeType, filename }) => {
      signIn();
      const signedUrl = syntheticOssUrl(region).href;
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(Response.json({ url: signedUrl }))
        .mockResolvedValueOnce(
          new Response('media', {
            headers: {
              'content-type': mimeType,
              'content-disposition': `attachment; filename="${filename}"`,
            },
          }),
        );
      vi.stubGlobal('fetch', fetchMock);

      const result = await fetchNodeAssetDownload(fixedAsset({ mediaType, mimeType }));

      expect(fetchMock).toHaveBeenCalledTimes(2);
      const [[grantUrl, grantInit], [downloadUrl, downloadInit]] = fetchMock.mock.calls;
      expect(grantUrl).toBe(accessUrl);
      expect(grantInit).toMatchObject({
        method: 'POST',
        credentials: 'include',
        redirect: 'error',
      });
      expect(JSON.parse(grantInit.body)).toEqual({ version: 1 });
      expect(downloadUrl).toBe(signedUrl);
      expect(downloadInit).toMatchObject({
        credentials: 'omit',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
      });
      expect(new Headers(downloadInit.headers).has('authorization')).toBe(false);
      expect(result.filename).toBe(filename);
      expect(result.blob.type).toBe(mimeType);
      expect(result.blob.size).toBe(5);
    },
  );

  it.each([
    { label: '相同 API 地址', url: fixedContentUrl },
    { label: '未签名的 OSS 地址', url: syntheticOssUrl().origin + '/local-fixture' },
    {
      label: '非 HTTPS 地址',
      url: syntheticOssUrl().href.replace(/^https:/, 'http:'),
    },
    {
      label: '伪造域名后缀',
      url: syntheticOssUrl().href.replace('aliyuncs.com', 'aliyuncs.com.example.test'),
    },
    { label: '非许可 OSS 区域', url: syntheticOssUrl('shanghai').href },
  ])('拒绝直连$label，读取一次原版 API', async ({ url }) => {
    signIn();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ url }))
      .mockResolvedValueOnce(new Response('media'));
    vi.stubGlobal('fetch', fetchMock);

    await fetchNodeAssetDownload(fixedAsset());

    expect(fetchMock.mock.calls.map(([requestUrl]) => requestUrl)).toEqual([
      accessUrl,
      fixedContentUrl,
    ]);
    expect(fetchMock.mock.calls[1][1]).toMatchObject({ credentials: 'include' });
    expect(fetchMock.mock.calls[1][1].method).toBeUndefined();
  });

  it.each([200, 206, 403, 404, 410, 503])(
    'OSS 空响应或错误 %s 后只回退原版 API 一次',
    async (status) => {
      const signedUrl = syntheticOssUrl().href;
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(Response.json({ url: signedUrl }))
        .mockResolvedValueOnce(new Response(null, { status }))
        .mockResolvedValueOnce(new Response('media'));
      vi.stubGlobal('fetch', fetchMock);

      await fetchNodeAssetDownload(fixedAsset());

      expect(fetchMock.mock.calls.map(([requestUrl]) => requestUrl)).toEqual([
        accessUrl,
        signedUrl,
        fixedContentUrl,
      ]);
      expect(fetchMock.mock.calls[2][1]).toMatchObject({ credentials: 'include' });
    },
  );

  it.each([
    { label: '响应未命中', grant: () => Promise.resolve(new Response(null, { status: 404 })) },
    { label: '响应不可解析', grant: () => Promise.resolve(new Response('invalid JSON')) },
    { label: '网络不可达', grant: () => Promise.reject(new TypeError('network unavailable')) },
  ])('授权 API $label时回退一次', async ({ grant }) => {
    const fetchMock = vi
      .fn()
      .mockImplementationOnce(grant)
      .mockResolvedValueOnce(new Response('media'));
    vi.stubGlobal('fetch', fetchMock);

    await fetchNodeAssetDownload(fixedAsset());

    expect(fetchMock.mock.calls.map(([requestUrl]) => requestUrl)).toEqual([
      accessUrl,
      fixedContentUrl,
    ]);
    expect(fetchMock.mock.calls[1][1]).toMatchObject({ credentials: 'include' });
  });

  it('OSS 响应体读取中断后回退同一版本', async () => {
    const signedUrl = syntheticOssUrl().href;
    const response = new Response(
      new ReadableStream({ start: (controller) => controller.error(new TypeError('network')) }),
    );
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ url: signedUrl }))
      .mockResolvedValueOnce(response)
      .mockResolvedValueOnce(new Response('version one'));
    vi.stubGlobal('fetch', fetchMock);

    const { blob } = await fetchNodeAssetDownload(fixedAsset());

    expect(blob.size).toBe('version one'.length);
    expect(fetchMock.mock.calls.map(([requestUrl]) => requestUrl)).toEqual([
      accessUrl,
      signedUrl,
      fixedContentUrl,
    ]);
  });

  it('OSS 网络或 CORS 失败后回退，后续失败不包含签名', async () => {
    const signedUrl = syntheticOssUrl().href;
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ url: signedUrl }))
      .mockRejectedValueOnce(new TypeError(signedUrl))
      .mockResolvedValueOnce(new Response(null, { status: 500 }));
    vi.stubGlobal('fetch', fetchMock);

    const failure = await fetchNodeAssetDownload(fixedAsset()).catch((error: unknown) => error);

    expect(failure).toMatchObject({ message: '下载失败（500），请重试' });
    expect((failure as Error).cause).toBeUndefined();
    expect(fetchMock.mock.calls.map(([requestUrl]) => requestUrl)).toEqual([
      accessUrl,
      signedUrl,
      fixedContentUrl,
    ]);
  });

  it.each([401, 403])('授权 API 响应 %s 后不启动其他下载', async (status) => {
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(null, { status }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchNodeAssetDownload(fixedAsset())).rejects.toThrow(`下载失败（${status}）`);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe(accessUrl);
  });

  it('直连期间取消后不回退', async () => {
    const signedUrl = syntheticOssUrl().href;
    const abort = new AbortController();
    const reason = new DOMException('Aborted', 'AbortError');
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ url: signedUrl }))
      .mockImplementationOnce(() => {
        abort.abort(reason);
        return Promise.reject(reason);
      });
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchNodeAssetDownload(fixedAsset(), abort.signal)).rejects.toBe(reason);

    expect(fetchMock.mock.calls.map(([requestUrl]) => requestUrl)).toEqual([accessUrl, signedUrl]);
  });

  it('直连期间会话改变后不返回旧账户结果也不回退', async () => {
    signIn();
    const signedUrl = syntheticOssUrl().href;
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ url: signedUrl }))
      .mockImplementationOnce(() => {
        clearAuthSession();
        return Promise.resolve(new Response('media'));
      });
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchNodeAssetDownload(fixedAsset())).rejects.toThrow('账户状态已改变');

    expect(fetchMock.mock.calls.map(([requestUrl]) => requestUrl)).toEqual([accessUrl, signedUrl]);
  });

  it.each([
    { asset: fixedAsset(), maxBytes: 10 },
    { asset: fixedAsset({ contentUrl: fixedPath.replace('/1/', '/2/') }) },
    { asset: fixedAsset({ contentUrl: `${fixedPath}?v=opaque` }) },
    { asset: fixedAsset({ id: '4487fbfd-3a46-4a1b-a343-c4fce7abb74f' }) },
    { asset: fixedAsset({ mediaType: 'audio' }) },
  ])('非目标原件继续使用旧的 API 下载', async ({ asset, maxBytes }) => {
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response('media'));
    vi.stubGlobal('fetch', fetchMock);

    await fetchNodeAssetDownload(asset, undefined, maxBytes);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe(`http://localhost:3000${asset.contentUrl}`);
  });
});
