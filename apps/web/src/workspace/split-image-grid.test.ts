import type { Asset } from '@multimodal-canvas/domain';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearAuthSession, persistAuthSession } from '../auth-client';
import { fetchNodeAssetDownload } from './node-asset-download';
import { splitImageGrid } from './split-image-grid';

vi.mock('./node-asset-download', () => ({ fetchNodeAssetDownload: vi.fn() }));

const asset: Asset = {
  id: 'grid-test',
  name: '合成四格',
  mediaType: 'image',
  mimeType: 'image/jpeg',
  sizeBytes: 4,
  latestVersion: 9,
  status: 'ready',
  contentUrl: '/v1/assets/grid-test/versions/3/content',
  tags: [],
};
const source = new Blob(['grid'], { type: 'image/jpeg' });
const download = vi.mocked(fetchNodeAssetDownload);

function signInForSplitDownload(): void {
  persistAuthSession({
    accessToken: 'synthetic-split-download-test',
    tokenType: 'Bearer',
    expiresIn: 3600,
    expiresAt: new Date(Date.now() + 3600000).toISOString(),
    user: {
      id: 'split-download-user',
      email: 'split-download@example.test',
      role: 'user',
      createdAt: '2026-01-01',
    },
  });
}

function syntheticOssDownloadUrl(): string {
  const url = new URL('https://synthetic-bucket.s3.oss-cn-hongkong.aliyuncs.com/original');
  const date = new Date(Date.now() - 2000).toISOString().replace(/[:-]|\.\d{3}/g, '');
  url.search = new URLSearchParams({
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `SyntheticAccess2026/${date.slice(0, 8)}/cn-hongkong/s3/aws4_request`,
    'X-Amz-Date': date,
    'X-Amz-Expires': '300',
    'X-Amz-SignedHeaders': 'host',
    'X-Amz-Signature': '0'.repeat(64),
  }).toString();
  return url.href;
}

function mockBrowser(width: number, height: number) {
  const close = vi.fn();
  const bitmap = { width, height, close } as ImageBitmap;
  const decode = vi.fn().mockResolvedValue(bitmap);
  vi.stubGlobal('createImageBitmap', decode);
  const drawImage = vi.fn();
  const context = vi
    .spyOn(HTMLCanvasElement.prototype, 'getContext')
    .mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);
  const encodings: [number, number, string | undefined][] = [];
  const encode = vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(function (
    this: HTMLCanvasElement,
    callback,
    type,
  ) {
    encodings.push([this.width, this.height, type]);
    // 每次编码返回不同大小的合成 Blob，便于核对四个输出的顺序。
    queueMicrotask(() => callback(new Blob([new Uint8Array(encodings.length)], { type })));
  });
  return { bitmap, close, context, decode, drawImage, encode, encodings };
}

beforeEach(() => {
  download.mockReset().mockResolvedValue({ blob: source, filename: '合成四格.v3.jpg' });
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('测试禁止真实请求')));
});

afterEach(() => {
  clearAuthSession();
  vi.unstubAllGlobals();
});

describe('splitImageGrid', () => {
  it('保留固定版本，按左上、右上、左下、右下无缩放裁切奇数宽高', async () => {
    const { bitmap, close, decode, drawImage, encodings, encode } = mockBrowser(5, 7);
    const { signal } = new AbortController();

    const files = await splitImageGrid(asset, signal);

    expect(download).toHaveBeenCalledExactlyOnceWith(asset, signal);
    expect(decode).toHaveBeenCalledExactlyOnceWith(source);
    expect(drawImage.mock.calls).toEqual([
      [bitmap, 0, 0, 2, 3, 0, 0, 2, 3],
      [bitmap, 2, 0, 3, 3, 0, 0, 3, 3],
      [bitmap, 0, 3, 2, 4, 0, 0, 2, 4],
      [bitmap, 2, 3, 3, 4, 0, 0, 3, 4],
    ]);
    expect(encodings).toEqual([
      [2, 3, 'image/png'],
      [3, 3, 'image/png'],
      [2, 4, 'image/png'],
      [3, 4, 'image/png'],
    ]);
    expect(files.every((file) => file instanceof File)).toBe(true);
    expect(files.map(({ name, size, type }) => [name, size, type])).toEqual([
      ['合成四格.v3-1.png', 1, 'image/png'],
      ['合成四格.v3-2.png', 2, 'image/png'],
      ['合成四格.v3-3.png', 3, 'image/png'],
      ['合成四格.v3-4.png', 4, 'image/png'],
    ]);
    expect(close).toHaveBeenCalledTimes(1);
    expect(encode.mock.contexts[0]).toMatchObject({ width: 0, height: 0 });
  });

  it('可以将最小的 2×2 原图切成四张 1×1 图片', async () => {
    const { encodings } = mockBrowser(2, 2);

    expect(await splitImageGrid(asset)).toHaveLength(4);
    expect(encodings).toEqual(Array.from({ length: 4 }, () => [1, 1, 'image/png']));
  });

  it.each([
    [asset.contentUrl, 3],
    ['/v1/assets/grid-test/content', 9],
  ])('下载 %s 对应的第 %i 版原文件', async (contentUrl, version) => {
    signInForSplitDownload();
    const realDownload =
      await vi.importActual<typeof import('./node-asset-download')>('./node-asset-download');
    download.mockImplementationOnce(realDownload.fetchNodeAssetDownload);
    const signedUrl = syntheticOssDownloadUrl();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({ url: signedUrl, expiresAt: new Date(Date.now() + 60000).toISOString() }),
      )
      .mockResolvedValueOnce(
        new Response('grid', {
          headers: { 'content-type': 'image/jpeg', 'content-length': String(source.size) },
        }),
      );
    vi.stubGlobal('fetch', fetchMock);
    mockBrowser(2, 2);

    await expect(splitImageGrid({ ...asset, contentUrl })).resolves.toHaveLength(4);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][0]).toBe('http://localhost:3000/v1/assets/grid-test/access-url');
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ version });
    expect(fetchMock.mock.calls[1][0]).toBe(signedUrl);
  });

  it('拒绝非图片和已取消操作，均不会开始下载', async () => {
    const { signal } = new AbortController();
    const cancelled = AbortSignal.abort();

    await expect(splitImageGrid({ ...asset, mediaType: 'video' }, signal)).rejects.toThrow(
      '只能切分图片',
    );
    await expect(splitImageGrid(asset, cancelled)).rejects.toBe(cancelled.reason);
    expect(download).not.toHaveBeenCalled();
  });

  it('保留下载失败原因，不开始解码', async () => {
    const { decode } = mockBrowser(5, 7);
    const failure = new Error('合成下载失败');
    download.mockRejectedValueOnce(failure);

    await expect(splitImageGrid(asset)).rejects.toBe(failure);
    expect(decode).not.toHaveBeenCalled();
  });

  it('取消下载后不解码迟到内容', async () => {
    const { decode } = mockBrowser(5, 7);
    const controller = new AbortController();
    let finishDownload!: (result: { blob: Blob; filename: string }) => void;
    download.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishDownload = resolve;
        }),
    );

    const result = splitImageGrid(asset, controller.signal);
    controller.abort();
    await expect(result).rejects.toBe(controller.signal.reason);
    finishDownload({ blob: source, filename: 'late.jpg' });
    await Promise.resolve();
    expect(decode).not.toHaveBeenCalled();
  });

  it('解码失败时不尝试编码', async () => {
    const { decode, encode } = mockBrowser(5, 7);
    const failure = new DOMException('合成解码失败', 'InvalidStateError');
    decode.mockRejectedValueOnce(failure);

    await expect(splitImageGrid(asset)).rejects.toBe(failure);
    expect(encode).not.toHaveBeenCalled();
  });

  it.each([
    [1, 7],
    [5, 1],
  ])('拒绝无法切分的 %i×%i 原图并关闭解码资源', async (width, height) => {
    const { close, encode } = mockBrowser(width, height);

    await expect(splitImageGrid(asset)).rejects.toThrow('图片宽高至少需要 2 像素');
    expect(encode).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('无法创建 2D 上下文时关闭解码资源', async () => {
    const { close, context, encode } = mockBrowser(5, 7);
    context.mockReturnValue(null);

    await expect(splitImageGrid(asset)).rejects.toThrow('浏览器无法创建图片画布');
    expect(encode).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it.each(['null', '空 Blob'])('第二格编码返回 %s 时整组拒绝并释放资源', async (failure) => {
    const { close, drawImage, encode } = mockBrowser(5, 7);
    encode
      .mockImplementationOnce((callback) => callback(new Blob(['first'])))
      .mockImplementationOnce((callback) => callback(failure === 'null' ? null : new Blob()));

    await expect(splitImageGrid(asset)).rejects.toThrow('图片分格 PNG 编码失败');
    expect(drawImage).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenCalledTimes(1);
    expect(encode.mock.contexts[0]).toMatchObject({ width: 0, height: 0 });
  });

  it('取消解码会立即拒绝，并关闭随后完成的位图', async () => {
    const { bitmap, close, decode, encode } = mockBrowser(5, 7);
    const controller = new AbortController();
    let finishDecode!: (value: ImageBitmap) => void;
    decode.mockImplementationOnce(
      () =>
        new Promise<ImageBitmap>((resolve) => {
          finishDecode = resolve;
        }),
    );

    const result = splitImageGrid(asset, controller.signal);
    await vi.waitFor(() => expect(decode).toHaveBeenCalledTimes(1));
    controller.abort();
    await expect(result).rejects.toBe(controller.signal.reason);
    finishDecode(bitmap);
    await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
    expect(encode).not.toHaveBeenCalled();
  });

  it('第一格成功后取消第二格编码，整组拒绝并丢弃迟到结果', async () => {
    const { close, drawImage, encode } = mockBrowser(5, 7);
    const controller = new AbortController();
    let finishEncode!: BlobCallback;
    encode
      .mockImplementationOnce((callback) => callback(new Blob(['first'])))
      .mockImplementationOnce((callback) => {
        finishEncode = callback;
      });

    const result = splitImageGrid(asset, controller.signal);
    await vi.waitFor(() => expect(encode).toHaveBeenCalledTimes(2));
    controller.abort();
    await expect(result).rejects.toBe(controller.signal.reason);
    expect(close).toHaveBeenCalledTimes(1);
    expect(encode.mock.contexts[0]).toMatchObject({ width: 0, height: 0 });
    finishEncode(new Blob(['late']));
    await Promise.resolve();
    expect(drawImage).toHaveBeenCalledTimes(2);
  });
});
