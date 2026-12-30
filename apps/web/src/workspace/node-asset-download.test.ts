import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Asset } from '@multimodal-canvas/domain';
import { clearAuthSession, persistAuthSession } from '../auth-client';
import { nodeDownloadFilename } from '../export-utils';
import { downloadNodeAsset, fetchNodeAssetDownload } from './node-asset-download';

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
  it('未缓存的本站资源走 access-url attachment 浏览器原生下载，不在 JS 中拉取正文', async () => {
    signIn();
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const fetchMock = vi.fn().mockResolvedValueOnce(
      Response.json({
        url: '/v1/assets/asset-video/versions/2/content?access_token=signed-tok',
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await downloadNodeAsset(
      makeAsset({
        id: 'asset-video',
        name: '分镜二',
        mediaType: 'video',
        mimeType: 'video/mp4',
        latestVersion: 2,
        contentUrl: '/v1/assets/asset-video/versions/2/content',
      }),
      { node: { label: '我的视频' } },
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe(
      'http://localhost:3000/v1/assets/asset-video/access-url',
    );
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      version: 2,
      disposition: 'attachment',
      filename: '我的视频.mp4',
    });
    expect(clickSpy).toHaveBeenCalledOnce();
  });

  it('access-url 返回 401/403 时直接报错，不回退拉取正文', async () => {
    signIn();
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(null, { status: 403 }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      downloadNodeAsset(
        makeAsset({
          id: 'asset-video',
          mediaType: 'video',
          mimeType: 'video/mp4',
          latestVersion: 1,
          contentUrl: '/v1/assets/asset-video/versions/1/content',
        }),
      ),
    ).rejects.toThrow('下载失败（403）');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('access-url 不支持 attachment（400/500）时回退 fetchNodeAssetDownload', async () => {
    signIn();
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    Object.defineProperty(URL, 'createObjectURL', {
      value: vi.fn(() => 'blob:fallback'),
      configurable: true,
    });
    Object.defineProperty(URL, 'revokeObjectURL', { value: vi.fn(), configurable: true });
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 400 }))
      .mockResolvedValueOnce(Response.json({ url: '/v1/assets/asset-image/versions/2/content' }))
      .mockResolvedValueOnce(
        new Response('img-bytes', { headers: { 'content-type': 'image/png' } }),
      );
    vi.stubGlobal('fetch', fetchMock);
    try {
      await downloadNodeAsset(makeAsset({ latestVersion: 2 }));
      expect(clickSpy).toHaveBeenCalledOnce();
      expect(URL.createObjectURL).toHaveBeenCalledOnce();
    } finally {
      Object.defineProperty(URL, 'createObjectURL', { value: origCreate, configurable: true });
      Object.defineProperty(URL, 'revokeObjectURL', { value: origRevoke, configurable: true });
    }
  });

  it('索引latestVersion冻结到同版原文件，不会下载随后变化的latest内容', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ url: '/v1/assets/asset-image/versions/2/content' }))
      .mockResolvedValueOnce(
        new Response('original-v2', { headers: { 'content-type': 'image/png' } }),
      );
    vi.stubGlobal('fetch', fetchMock);
    await fetchNodeAssetDownload(makeAsset({ latestVersion: 2 }));
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      'http://localhost:3000/v1/assets/asset-image/access-url',
      'http://localhost:3000/v1/assets/asset-image/versions/2/content',
    ]);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ version: 2 });
    expect(new Headers(fetchMock.mock.calls[1][1].headers).has('X-Canvas-Download')).toBe(false);
  });

  it.each([
    { mediaType: 'video', mimeType: 'video/mp4' },
    { mediaType: 'audio', mimeType: 'audio/mpeg' },
  ] as const)(
    '为索引中的 $mediaType 原件授权并回退到同一固定版本',
    async ({ mediaType, mimeType }) => {
      signIn();
      const assetPath = `/v1/assets/asset-${mediaType}`;
      const signedUrl = syntheticOssUrl();
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(grant(signedUrl))
        .mockResolvedValueOnce(new Response(null, { status: 503 }))
        .mockResolvedValueOnce(new Response('media', { headers: { 'content-type': mimeType } }));
      vi.stubGlobal('fetch', fetchMock);

      const { blob } = await fetchNodeAssetDownload(
        makeAsset({
          id: `asset-${mediaType}`,
          mediaType,
          mimeType,
          latestVersion: 2,
          contentUrl: `${assetPath}/content`,
        }),
      );

      expect(blob.type).toBe(mimeType);
      expect(blob.size).toBe(5);
      expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
        `http://localhost:3000${assetPath}/access-url`,
        signedUrl.href,
        `http://localhost:3000${assetPath}/versions/2/content`,
      ]);
      expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ version: 2 });
      expect(fetchMock.mock.calls[1][1].credentials).toBe('omit');
      expect(fetchMock.mock.calls[2][1].credentials).toBe('include');
      expect(new Headers(fetchMock.mock.calls[2][1].headers).has('X-Canvas-Download')).toBe(
        mediaType === 'video',
      );
    },
  );

  it.each(['/v1/assets/asset-video/content', '/v1/assets/asset-video/versions/3/content'])(
    '携带 API 会话和视频下载标记读取 %s，并保留服务端文件名',
    async (contentUrl) => {
      signIn();
      const fixed = contentUrl.includes('/versions/');
      const fetchMock = vi.fn();
      if (fixed) fetchMock.mockResolvedValueOnce(Response.json({ url: contentUrl }));
      fetchMock.mockResolvedValueOnce(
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
          id: 'asset-video',
          mediaType: 'video',
          mimeType: 'video/mp4',
          contentUrl,
        }),
        abort.signal,
      );

      expect(fetchMock).toHaveBeenCalledTimes(fixed ? 2 : 1);
      if (fixed) {
        expect(fetchMock.mock.calls[0][0]).toBe(
          'http://localhost:3000/v1/assets/asset-video/access-url',
        );
        expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ version: 3 });
      }
      const [url, init] = fetchMock.mock.calls.at(-1)!;
      expect(url).toBe(`http://localhost:3000${contentUrl}`);
      const requestHeaders = new Headers(init.headers);
      expect(requestHeaders.has('authorization')).toBe(false);
      expect(requestHeaders.get('X-Canvas-Download')).toBe('1');
      expect(init.credentials).toBe('include');
      expect(init.signal?.aborted).toBe(false);
      abort.abort();
      expect(init.signal?.aborted).toBe(true);
      expect(result.filename).toBe('视频.mp4');
      expect(result.blob.size).toBe(5);
      expect(result.blob.type).toBe('video/mp4');
    },
  );

  it.each([
    { mediaType: 'text', mimeType: 'text/plain', responseMime: '', extension: 'txt' },
    {
      mediaType: 'audio',
      mimeType: 'audio/mpeg',
      responseMime: 'application/octet-stream',
      extension: 'mp3',
    },
  ] as const)(
    '响应类型不可用时使用 $mediaType 素材 MIME 命名节点下载',
    async ({ mediaType, mimeType, responseMime, extension }) => {
      const fetchMock = vi.fn().mockResolvedValue(
        new Response(new Uint8Array([1, 2, 3]), {
          headers: {
            'content-disposition': 'attachment; filename="original.bin"',
            ...(responseMime ? { 'content-type': responseMime } : {}),
          },
        }),
      );
      vi.stubGlobal('fetch', fetchMock);
      const result = await fetchNodeAssetDownload(makeAsset({ mediaType, mimeType }));

      expect(new Headers(fetchMock.mock.calls[0][1].headers).has('X-Canvas-Download')).toBe(false);
      expect(result.blob.type).toBe(responseMime);
      expect(result.mimeType).toBe(mimeType);
      expect(result.filename).toBe('original.bin');
      expect(
        nodeDownloadFilename(
          result.filename,
          result.blob.type,
          { label: '当前名称' },
          result.mimeType,
        ),
      ).toBe(`当前名称.${extension}`);
    },
  );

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

function syntheticOssUrl(region = 'hongkong', signedAt = Date.now() - 2_000): URL {
  const url = new URL(`https://synthetic-bucket.s3.oss-cn-${region}.aliyuncs.com/local-fixture`);
  const date = new Date(signedAt).toISOString().replace(/[:-]|\.\d{3}/g, '');
  url.search = new URLSearchParams({
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `SyntheticAccess2026/${date.slice(0, 8)}/cn-${region}/s3/aws4_request`,
    'X-Amz-Date': date,
    'X-Amz-Expires': '300',
    'X-Amz-SignedHeaders': 'host',
    'X-Amz-Signature': '0'.repeat(64),
  }).toString();
  return url;
}

function grant(signed: URL | string, overrides: Record<string, unknown> = {}): Response {
  return Response.json({
    url: String(signed),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    ...overrides,
  });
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
        .mockResolvedValueOnce(grant(signedUrl))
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
      expect(new Headers(grantInit.headers).has('X-Canvas-Download')).toBe(false);
      expect(new Headers(downloadInit.headers).has('X-Canvas-Download')).toBe(false);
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
      .mockResolvedValueOnce(grant(url))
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
        .mockResolvedValueOnce(grant(signedUrl))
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
      .mockResolvedValueOnce(grant(signedUrl))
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
      .mockResolvedValueOnce(grant(signedUrl))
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
      .mockResolvedValueOnce(grant(signedUrl))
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
      .mockResolvedValueOnce(grant(signedUrl))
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
    { asset: fixedAsset({ contentUrl: `${fixedPath}?v=opaque` }) },
    { asset: fixedAsset({ id: '4487fbfd-3a46-4a1b-a343-c4fce7abb74f' }) },
    { asset: fixedAsset({ mediaType: 'text' }) },
  ])('非目标原件继续使用旧的 API 下载', async ({ asset, maxBytes }) => {
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response('media'));
    vi.stubGlobal('fetch', fetchMock);

    await fetchNodeAssetDownload(asset, undefined, maxBytes);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe(`http://localhost:3000${asset.contentUrl}`);
  });
});

describe('已授权的香港 OSS 固定版本下载', () => {
  const videoPath = `/v1/assets/${fixedAssetId}/versions/3/content`;
  const video = fixedAsset({
    mediaType: 'video',
    mimeType: 'video/mp4',
    metadata: { generated: true },
    latestVersion: 3,
    contentUrl: videoPath,
  });

  function imageResponse(): Response {
    return new Response('media', {
      headers: { 'content-type': 'image/png', 'content-length': '5' },
    });
  }

  it('传入轻量播放地址时也只授权并下载该版本原件', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(grant(syntheticOssUrl(), { playback: 'preview' }))
      .mockResolvedValueOnce(new Response('media', { headers: { 'content-type': 'video/mp4' } }));
    vi.stubGlobal('fetch', fetchMock);
    const result = await fetchNodeAssetDownload({
      ...video,
      contentUrl: videoPath.replace('/content', '/preview?access_token=synthetic-preview'),
    });
    expect(result.blob.size).toBe(5);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      accessUrl,
      `http://localhost:3000${videoPath}`,
    ]);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ version: 3 });
  });

  it.each([
    { asset: fixedAsset(), version: 1 },
    { asset: video, version: 3 },
  ])('使用对应 v$version 授权直取完整原件并报告进度', async ({ asset, version }) => {
    signIn();
    const signed = syntheticOssUrl();
    const progress = vi.fn();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(grant(signed))
      .mockResolvedValueOnce(
        new Response('media', {
          headers: { 'content-type': asset.mimeType, 'content-length': '5' },
        }),
      );
    vi.stubGlobal('fetch', fetchMock);

    const result = await fetchNodeAssetDownload(asset, undefined, undefined, progress);

    expect(fetchMock.mock.calls.map(([requestUrl]) => requestUrl)).toEqual([
      accessUrl,
      signed.href,
    ]);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ version });
    expect(fetchMock.mock.calls[0][1].credentials).toBe('include');
    const init = fetchMock.mock.calls[1][1];
    expect(init).toMatchObject({
      credentials: 'omit',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
    });
    const headers = new Headers(init.headers);
    expect(headers.has('authorization') || headers.has('cookie')).toBe(false);
    expect(result.blob.size).toBe(5);
    expect(result.blob.type).toBe(asset.mimeType);
    expect(progress.mock.calls).toEqual([
      [0, 5],
      [5, 5],
    ]);
  });

  it.each([
    ['仿冒 OSS 后缀', (signed: URL): string => (signed.hostname += '.example.test')],
    [
      '没有桶的 OSS 主机名',
      (signed: URL): string => (signed.hostname = 's3.oss-cn-hongkong.aliyuncs.com'),
    ],
    ['非 HTTPS', (signed: URL): string => (signed.protocol = 'http:')],
    ['地址凭据', (signed: URL): string => (signed.username = 'synthetic-user')],
    ['非默认端口', (signed: URL): string => (signed.port = '8443')],
    ['地址分段', (signed: URL): string => (signed.hash = '#fixture')],
    ['没有对象路径', (signed: URL): string => (signed.pathname = '/')],
    ['畸形签名', (signed: URL) => signed.searchParams.set('X-Amz-Signature', 'broken')],
    ['重复签名', (signed: URL) => signed.searchParams.append('X-Amz-Signature', '0'.repeat(64))],
    ['畸形签发日期', (signed: URL) => signed.searchParams.set('X-Amz-Date', 'invalid')],
    ['畸形签名时长', (signed: URL) => signed.searchParams.set('X-Amz-Expires', '3e2')],
  ] as const)('拒绝包含%s的地址并回退', async (_label, change) => {
    const signed = syntheticOssUrl();
    change(signed);
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(grant(signed))
      .mockResolvedValueOnce(imageResponse());
    vi.stubGlobal('fetch', fetchMock);

    await fetchNodeAssetDownload(fixedAsset());

    expect(fetchMock.mock.calls.map(([requestUrl]) => requestUrl)).toEqual([
      accessUrl,
      fixedContentUrl,
    ]);
  });

  it.each([
    ['未给授权有效期', () => grant(syntheticOssUrl(), { expiresAt: undefined })],
    ['授权已过期', () => grant(syntheticOssUrl(), { expiresAt: new Date(0).toISOString() })],
    ['链接自身已过期', () => grant(syntheticOssUrl('hongkong', Date.now() - 301_000))],
    ['签发的是预览', () => grant(syntheticOssUrl(), { playback: 'preview' })],
  ] as const)('%s时回退固定版本', async (_label, response) => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(response())
      .mockResolvedValueOnce(imageResponse());
    vi.stubGlobal('fetch', fetchMock);

    await fetchNodeAssetDownload(fixedAsset());

    expect(fetchMock.mock.calls.map(([requestUrl]) => requestUrl)).toEqual([
      accessUrl,
      fixedContentUrl,
    ]);
  });

  it.each([
    ['CORS 失败', () => Promise.reject(new TypeError('network'))],
    ['存储拒绝', () => Promise.resolve(new Response(null, { status: 403 }))],
    ['部分内容', () => Promise.resolve(new Response('partial', { status: 206 }))],
    [
      '非媒体类型',
      () => Promise.resolve(new Response('error', { headers: { 'content-type': 'text/xml' } })),
    ],
    [
      '正文截短',
      () =>
        Promise.resolve(
          new Response('1', {
            headers: { 'content-type': 'image/png', 'content-length': '5' },
          }),
        ),
    ],
  ] as const)('OSS %s时只回退同版一次', async (_label, readOss) => {
    const signed = syntheticOssUrl();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(grant(signed))
      .mockImplementationOnce(readOss)
      .mockResolvedValueOnce(imageResponse());
    vi.stubGlobal('fetch', fetchMock);

    const result = await fetchNodeAssetDownload(fixedAsset());

    expect(result.blob.size).toBe(5);
    expect(fetchMock.mock.calls.map(([requestUrl]) => requestUrl)).toEqual([
      accessUrl,
      signed.href,
      fixedContentUrl,
    ]);
    expect(fetchMock.mock.calls[2][1].credentials).toBe('include');
  });

  it('取消 OSS 正文读取后不返回内容或开启回退', async () => {
    const signed = syntheticOssUrl();
    const abort = new AbortController();
    const reason = new DOMException('用户取消', 'AbortError');
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(grant(signed))
      .mockResolvedValueOnce(imageResponse());
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      fetchNodeAssetDownload(fixedAsset(), abort.signal, undefined, (received) => {
        if (received > 0) abort.abort(reason);
      }),
    ).rejects.toBe(reason);
    expect(fetchMock.mock.calls.map(([requestUrl]) => requestUrl)).toEqual([
      accessUrl,
      signed.href,
    ]);
  });
});

describe('固定版本视频原件下载', () => {
  const sourceUrl = 'https://media.example.com/source.mp4?ticket=synthetic';
  const versionPath = fixedPath;
  const video = fixedAsset({
    mediaType: 'video',
    mimeType: 'video/mp4',
    latestVersion: 4,
    name: '节点视频',
    contentUrl: versionPath,
  });
  const videoUrl = `http://localhost:3000${versionPath}`;

  function grant(overrides: Record<string, unknown> = {}) {
    return Response.json({
      url: sourceUrl,
      source: 'upstream',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      ...overrides,
    });
  }

  function streamedVideo(contentLength?: string, failAfterChunk = false) {
    let index = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (index === 0) controller.enqueue(new Uint8Array([1, 2]));
        else if (failAfterChunk) controller.error(new TypeError(sourceUrl));
        else if (index === 1) controller.enqueue(new Uint8Array([3, 4, 5]));
        else controller.close();
        index++;
      },
    });
    return new Response(stream, {
      headers: {
        'content-type': 'video/mp4',
        ...(contentLength ? { 'content-length': contentLength } : {}),
      },
    });
  }

  it('只授权节点显示的版本，并分块报告上游原件进度', async () => {
    signIn();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(grant())
      .mockResolvedValueOnce(streamedVideo('5'));
    vi.stubGlobal('fetch', fetchMock);
    const onProgress = vi.fn();

    const result = await fetchNodeAssetDownload(video, undefined, undefined, onProgress);

    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([accessUrl, sourceUrl]);
    const [, grantInit] = fetchMock.mock.calls[0];
    const [, sourceInit] = fetchMock.mock.calls[1];
    expect(JSON.parse(grantInit.body)).toEqual({ version: 1 });
    expect(grantInit.credentials).toBe('include');
    expect(sourceInit).toMatchObject({
      credentials: 'omit',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
    });
    expect(new Headers(sourceInit.headers).has('authorization')).toBe(false);
    expect(onProgress.mock.calls).toEqual([
      [0, 5],
      [2, 5],
      [5, 5],
    ]);
    expect(result.filename).toBe('节点视频.mp4');
    expect(result.blob.size).toBe(5);
  });

  it.each([
    { source: undefined },
    { expiresAt: new Date(0).toISOString() },
    { expiresAt: 'invalid date' },
    { url: sourceUrl.replace('https:', 'http:') },
    { url: 'https://localhost./source.mp4' },
    { url: 'https://media.local/source.mp4' },
    { url: 'https://0x7f000001/source.mp4' },
    { url: 'https://[::ffff:7f00:1]/source.mp4' },
    { url: 'https://synthetic:synthetic@media.example.com/source.mp4' },
    { url: 'https://media.example.com:8443/source.mp4' },
  ])('未标记、过期或不安全的授权回退固定版本', async (overrides) => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(grant(overrides))
      .mockResolvedValueOnce(streamedVideo());
    vi.stubGlobal('fetch', fetchMock);
    const onProgress = vi.fn();

    const { blob } = await fetchNodeAssetDownload(video, undefined, undefined, onProgress);

    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([accessUrl, videoUrl]);
    expect(onProgress.mock.calls).toEqual([
      [0, undefined],
      [2, undefined],
      [5, undefined],
    ]);
    expect(blob.size).toBe(5);
  });

  it.each([
    { declared: 5, fails: true },
    { declared: 8, fails: false },
  ])('失败或截短的响应以同一个版本重新读取，进度从零开始', async ({ declared, fails }) => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(grant())
      .mockResolvedValueOnce(streamedVideo(String(declared), fails))
      .mockResolvedValueOnce(streamedVideo('5'));
    vi.stubGlobal('fetch', fetchMock);
    const onProgress = vi.fn();

    const { blob } = await fetchNodeAssetDownload(video, undefined, undefined, onProgress);

    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([accessUrl, sourceUrl, videoUrl]);
    expect(
      fetchMock.mock.calls.map(([, init]) => new Headers(init.headers).get('X-Canvas-Download')),
    ).toEqual([null, null, '1']);
    expect(onProgress.mock.calls.filter(([received]) => received === 0)).toEqual([
      [0, declared],
      [0, 5],
    ]);
    expect(onProgress).toHaveBeenLastCalledWith(5, 5);
    expect(blob.size).toBe(5);
  });

  it('上游返回成功但和固定版归档长度不同，重新读取本站原件', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(grant())
      .mockResolvedValueOnce(streamedVideo('5'))
      .mockResolvedValueOnce(new Response('source', { headers: { 'content-type': 'video/mp4' } }));
    vi.stubGlobal('fetch', fetchMock);
    const { blob } = await fetchNodeAssetDownload({ ...video, latestVersion: 1, sizeBytes: 6 });
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([accessUrl, sourceUrl, videoUrl]);
    expect(blob.size).toBe(6);
  });

  it('跨域或网络失败时不传播上游临时地址', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(grant())
      .mockRejectedValueOnce(new TypeError(sourceUrl))
      .mockResolvedValueOnce(new Response(null, { status: 502 }));
    vi.stubGlobal('fetch', fetchMock);

    const error = await fetchNodeAssetDownload(video).catch((reason: unknown) => reason);
    expect(error).toMatchObject({ message: '下载失败（502），请重试' });
    expect((error as Error).cause).toBeUndefined();
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([accessUrl, sourceUrl, videoUrl]);
  });

  it.each([401, 403])('上游提前失效 %s 后由本站独立复核原件权限', async (status) => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(grant())
      .mockResolvedValueOnce(new Response(sourceUrl, { status }))
      .mockResolvedValueOnce(streamedVideo('5'));
    vi.stubGlobal('fetch', fetchMock);

    expect((await fetchNodeAssetDownload(video)).blob.size).toBe(5);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([accessUrl, sourceUrl, videoUrl]);
  });

  it.each([403, 404, 410])('上游 %s 后跳过同一个失效地址，换新地址立即使用', async (status) => {
    const fresh = 'https://media.example.com/reissued.mp4';
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(grant())
      .mockResolvedValueOnce(new Response(null, { status }))
      .mockResolvedValueOnce(streamedVideo('5'))
      .mockResolvedValueOnce(grant())
      .mockResolvedValueOnce(streamedVideo('5'))
      .mockResolvedValueOnce(grant({ url: fresh }))
      .mockResolvedValueOnce(streamedVideo('5'));
    vi.stubGlobal('fetch', fetchMock);
    for (let i = 0; i < 3; i++) expect((await fetchNodeAssetDownload(video)).blob.size).toBe(5);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      accessUrl,
      sourceUrl,
      videoUrl,
      accessUrl,
      videoUrl,
      accessUrl,
      fresh,
    ]);
  });

  it('暂时失败的上游冷却后可再次读取', async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(grant())
        .mockResolvedValueOnce(new Response(null, { status: 503 }))
        .mockResolvedValueOnce(streamedVideo('5'))
        .mockResolvedValueOnce(grant())
        .mockResolvedValueOnce(streamedVideo('5'));
      vi.stubGlobal('fetch', fetchMock);
      await fetchNodeAssetDownload(video);
      await fetchNodeAssetDownload(video);
      await vi.advanceTimersByTimeAsync(61_000);
      fetchMock.mockResolvedValueOnce(grant()).mockResolvedValueOnce(streamedVideo('5'));
      await fetchNodeAssetDownload(video);
      expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
        accessUrl,
        sourceUrl,
        videoUrl,
        accessUrl,
        videoUrl,
        accessUrl,
        sourceUrl,
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([401, 403])('本站授权拒绝 %s 时终止，不访问 CDN 或原件', async (status) => {
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(null, { status }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(fetchNodeAssetDownload(video)).rejects.toThrow(`下载失败（${status}）`);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([accessUrl]);
  });

  it('主动取消正在读取的上游流，也不启动回退', async () => {
    const abort = new AbortController();
    const reason = new DOMException('用户取消', 'AbortError');
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(grant())
      .mockResolvedValueOnce(streamedVideo('5'));
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      fetchNodeAssetDownload(video, abort.signal, undefined, (received) => {
        if (received > 0) abort.abort(reason);
      }),
    ).rejects.toBe(reason);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([accessUrl, sourceUrl]);
  });

  it('本站授权耗时不计入上游等待，收到响应头前仅等待 3 秒', async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = vi
        .fn()
        .mockImplementationOnce(
          () => new Promise<Response>((resolve) => setTimeout(() => resolve(grant()), 4_000)),
        )
        .mockImplementationOnce(() => new Promise<Response>(() => {}))
        .mockResolvedValueOnce(streamedVideo('5'));
      vi.stubGlobal('fetch', fetchMock);
      const result = fetchNodeAssetDownload(video);

      await vi.advanceTimersByTimeAsync(3_999);
      expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([accessUrl]);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([accessUrl, sourceUrl]);
      expect(fetchMock.mock.calls[1][1].signal.aborted).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      expect((await result).blob.size).toBe(5);
      expect(fetchMock.mock.calls[1][1].signal.aborted).toBe(true);
      expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([accessUrl, sourceUrl, videoUrl]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('响应头、零进度和空分块不延长上游首字节等待', async () => {
    vi.useFakeTimers();
    try {
      const cancel = vi.fn();
      const empty = new Response(
        new ReadableStream({
          start: (controller) => controller.enqueue(new Uint8Array(0)),
          cancel,
        }),
        { headers: { 'content-type': 'video/mp4', 'content-length': '5' } },
      );
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(grant())
        .mockImplementationOnce(
          () => new Promise<Response>((resolve) => setTimeout(() => resolve(empty), 2_500)),
        )
        .mockResolvedValueOnce(streamedVideo('5'));
      vi.stubGlobal('fetch', fetchMock);
      const progress = vi.fn();
      const result = fetchNodeAssetDownload(video, undefined, undefined, progress);

      await vi.advanceTimersByTimeAsync(2_999);
      expect(progress.mock.calls).toEqual([[0, 5]]);
      expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([accessUrl, sourceUrl]);

      await vi.advanceTimersByTimeAsync(1);
      expect((await result).blob.size).toBe(5);
      expect(cancel).toHaveBeenCalledOnce();
      expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([accessUrl, sourceUrl, videoUrl]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('首块到达后，只要每段空闲少于 15 秒就继续原下载', async () => {
    vi.useFakeTimers();
    try {
      let stream!: ReadableStreamDefaultController<Uint8Array>;
      const upstream = new Response(
        new ReadableStream<Uint8Array>({ start: (controller) => (stream = controller) }),
        { headers: { 'content-type': 'video/mp4', 'content-length': '5' } },
      );
      const fetchMock = vi.fn().mockResolvedValueOnce(grant()).mockResolvedValueOnce(upstream);
      vi.stubGlobal('fetch', fetchMock);
      const progress = vi.fn();
      const result = fetchNodeAssetDownload(video, undefined, undefined, progress);

      await vi.advanceTimersByTimeAsync(2_000);
      stream.enqueue(new Uint8Array([1]));
      await vi.advanceTimersByTimeAsync(14_000);
      expect(progress).toHaveBeenLastCalledWith(1, 5);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      stream.enqueue(new Uint8Array([2]));
      await vi.advanceTimersByTimeAsync(14_000);
      expect(progress).toHaveBeenLastCalledWith(2, 5);
      stream.enqueue(new Uint8Array([3, 4, 5]));
      stream.close();

      expect((await result).blob.size).toBe(5);
      expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([accessUrl, sourceUrl]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('首块到达后正文空闲 15 秒，中止该流并回退固定版本一次', async () => {
    vi.useFakeTimers();
    try {
      const cancel = vi.fn();
      const stalled = new Response(
        new ReadableStream({
          start: (controller) => controller.enqueue(new Uint8Array([1])),
          cancel,
        }),
        { headers: { 'content-type': 'video/mp4' } },
      );
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(grant())
        .mockResolvedValueOnce(stalled)
        .mockResolvedValueOnce(streamedVideo('5'));
      vi.stubGlobal('fetch', fetchMock);
      const result = fetchNodeAssetDownload(video);

      await vi.advanceTimersByTimeAsync(14_999);
      expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([accessUrl, sourceUrl]);
      await vi.advanceTimersByTimeAsync(1);

      expect((await result).blob.size).toBe(5);
      expect(cancel).toHaveBeenCalledOnce();
      expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([accessUrl, sourceUrl, videoUrl]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('首字节等待中主动取消，不启动同版回退', async () => {
    vi.useFakeTimers();
    try {
      const abort = new AbortController();
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(grant())
        .mockImplementationOnce(() => new Promise<Response>(() => {}));
      vi.stubGlobal('fetch', fetchMock);
      const canceled = expect(fetchNodeAssetDownload(video, abort.signal)).rejects.toBeInstanceOf(
        DOMException,
      );

      await vi.advanceTimersByTimeAsync(1_000);
      abort.abort();
      await canceled;
      await vi.advanceTimersByTimeAsync(3_000);

      expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([accessUrl, sourceUrl]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { contentUrl: versionPath, expectedUrl: videoUrl },
    {
      contentUrl: versionPath.replace('/versions/1', ''),
      expectedUrl: videoUrl.replace('/versions/1', `/versions/${video.latestVersion}`),
    },
  ])(
    '有处理大小限制时，以 $contentUrl 为来源也只读原固定版本 API',
    async ({ contentUrl, expectedUrl }) => {
      const fetchMock = vi.fn().mockResolvedValueOnce(streamedVideo('5'));
      vi.stubGlobal('fetch', fetchMock);

      await expect(fetchNodeAssetDownload({ ...video, contentUrl }, undefined, 4)).rejects.toThrow(
        '视频过大',
      );
      expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([expectedUrl]);
      expect(new Headers(fetchMock.mock.calls[0][1].headers).has('X-Canvas-Download')).toBe(false);
    },
  );

  it.each([
    `https://cdn.example${versionPath}`,
    versionPath.replace('/content', '/derivatives/poster'),
  ])('请求 %s 时不添加视频原件下载标记', async (contentUrl) => {
    const fetchMock = vi.fn().mockResolvedValueOnce(streamedVideo('5'));
    vi.stubGlobal('fetch', fetchMock);

    expect((await fetchNodeAssetDownload({ ...video, contentUrl })).blob.size).toBe(5);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(new Headers(fetchMock.mock.calls[0][1].headers).has('X-Canvas-Download')).toBe(false);
  });
});
