import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  buildProjectExportUrl,
  downloadProjectExport,
  fetchProjectExport,
  filenameFromContentDisposition,
  sanitizeDownloadFilename,
  type DownloadDocument,
  type ProjectExportDownload,
} from './export-utils';

function downloadFixture(download: ProjectExportDownload) {
  const anchor = {
    href: '',
    download: '',
    rel: '',
    style: { display: '' },
    click: vi.fn(),
    remove: vi.fn(),
  };
  const appendChild = vi.fn();
  const documentRef = {
    createElement: vi.fn(() => anchor),
    body: { appendChild },
    documentElement: { appendChild },
  } as unknown as DownloadDocument;
  const createObjectURL = vi.fn(() => 'blob:export');
  const revokeObjectURL = vi.fn();
  downloadProjectExport(download, {
    documentRef,
    urlApi: { createObjectURL, revokeObjectURL },
    schedule: (callback) => callback(),
  });
  return { anchor, createObjectURL, revokeObjectURL };
}

afterEach(() => vi.unstubAllGlobals());

describe('project export helpers', () => {
  it('builds an encoded project export URL', () => {
    expect(buildProjectExportUrl('http://localhost:3000/', 'project/a', 'workflow')).toBe(
      'http://localhost:3000/v1/projects/project%2Fa/export/workflow',
    );
  });

  it('sanitizes path separators and control characters', () => {
    expect(sanitizeDownloadFilename('../report:final?.json', 'fallback.json')).toBe(
      '.. report final .json',
    );
    expect(sanitizeDownloadFilename('...', 'fallback.json')).toBe('fallback.json');
  });

  it('prefers RFC 5987 filenames and safely falls back', () => {
    expect(
      filenameFromContentDisposition(
        "attachment; filename=workflow.json; filename*=UTF-8''%E5%B7%A5%E4%BD%9C%E6%B5%81%E7%A8%8B.json",
        'fallback.json',
      ),
    ).toBe('工作流程.json');
    expect(filenameFromContentDisposition('attachment; filename="results.zip"', 'x.zip')).toBe(
      'results.zip',
    );
    expect(filenameFromContentDisposition('attachment; filename="../../x.zip"', 'x.zip')).toBe(
      '.. .. x.zip',
    );
  });

  it('fetches the requested export as a blob and preserves its attachment name', async () => {
    const fetcher = vi.fn<typeof fetch>(
      async () =>
        new Response(new Blob(['{}'], { type: 'application/json' }), {
          status: 200,
          headers: {
            'content-disposition': "attachment; filename*=UTF-8''demo.workflow.json",
          },
        }),
    );

    const result = await fetchProjectExport(
      'http://localhost:3000/',
      'project-1',
      'workflow',
      fetcher,
    );

    expect(result.filename).toBe('demo.workflow.json');
    expect(result.blob.size).toBeGreaterThan(0);
    expect(fetcher).toHaveBeenCalledWith(
      'http://localhost:3000/v1/projects/project-1/export/workflow',
      { cache: 'no-store', headers: { accept: 'application/json' } },
    );
  });

  it('surfaces JSON and plain-text export errors', async () => {
    const jsonError = vi.fn<typeof fetch>(
      async () =>
        new Response(JSON.stringify({ error: '结果资产不可用' }), {
          status: 409,
          headers: { 'content-type': 'application/json' },
        }),
    );
    await expect(
      fetchProjectExport('http://localhost:3000', 'project-1', 'results', jsonError),
    ).rejects.toThrow('结果资产不可用');

    const textError = vi.fn<typeof fetch>(
      async () => new Response('gateway unavailable', { status: 502 }),
    );
    await expect(
      fetchProjectExport('http://localhost:3000', 'project-1', 'results', textError),
    ).rejects.toThrow('gateway unavailable');
  });

  it('creates, clicks, and revokes a temporary browser download link', () => {
    const { anchor, createObjectURL, revokeObjectURL } = downloadFixture({
      blob: new Blob(['content']),
      filename: '../result.zip',
    });

    expect(createObjectURL).toHaveBeenCalledOnce();
    expect(anchor.href).toBe('blob:export');
    expect(anchor.download).toMatch(/^LoveTV漫剧画布_.*_\.\. result_\d{8}-\d{4}\.zip$/);
    expect(anchor.click).toHaveBeenCalledOnce();
    expect(anchor.remove).toHaveBeenCalledOnce();
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:export');
  });
});

describe('node download filenames', () => {
  it('uses the node name, hostname without port, model, and normalized public parameters', () => {
    vi.stubGlobal('window', { location: new URL('https://canvas.example:8443/project') });
    const { anchor } = downloadFixture({
      blob: new Blob(['fixture'], { type: 'video/mp4' }),
      filename: 'server-name.MP4',
      node: {
        label: '镜头/01:夜景',
        modelAlias: 'video-model',
        parameters: {
          video_resolution: '720P',
          aspect_ratio: '16:9',
          durationSeconds: '30 秒',
          prompt: 'private prompt fixture',
          apiKey: 'private key fixture',
          baseUrl: 'https://upstream.invalid',
        },
      },
    });

    expect(anchor.download).toBe('镜头 01 夜景_canvas.example_video-model_720p-16x9-30s_TV.MP4');
  });

  it('keeps sizes and ratios through legacy aliases and honors the actual MIME', () => {
    vi.stubGlobal('window', { location: new URL('https://canvas.example') });
    const { anchor } = downloadFixture({
      blob: new Blob(['fixture'], { type: 'image/webp; charset=binary' }),
      filename: 'wrong.png',
      node: {
        label: '构图',
        modelAlias: 'image-model',
        parameters: { imageSize: '1024×768', ratio: '4 / 3' },
      },
    });

    expect(anchor.download).toBe('构图_canvas.example_image-model_1024x768-4x3_TV.webp');
  });

  it('distinguishes compressed copies while keeping the node prefix and TV suffix', () => {
    vi.stubGlobal('window', { location: new URL('https://canvas.example') });
    const { anchor } = downloadFixture({
      blob: new Blob(['fixture'], { type: 'image/png' }),
      filename: '原图-无损压缩.png',
      node: {
        label: '首帧',
        modelAlias: 'image-model',
        parameters: { size: '2k' },
        losslessCopy: true,
      },
    });
    expect(anchor.download).toBe('首帧_canvas.example_image-model_2K-无损压缩_TV.png');
  });

  it('uses explicit fallbacks and ignores non-public values even in allowlisted fields', () => {
    vi.stubGlobal('window', undefined);
    const { anchor } = downloadFixture({
      blob: new Blob(['fixture'], { type: 'application/octet-stream' }),
      filename: 'attachment.mkv',
      node: {
        label: '...',
        modelAlias: ' ',
        parameters: { resolution: 'https://private.invalid', duration: -1, ratio: 'free text' },
      },
    });

    expect(anchor.download).toBe('节点_未知站点_未知模型_默认_TV.mkv');
  });

  it('reconstructs a missing extension and uses explicitly provided pixel dimensions', () => {
    vi.stubGlobal('window', { location: new URL('https://canvas.example') });
    const { anchor } = downloadFixture({
      blob: new Blob(['fixture'], { type: 'image/png' }),
      filename: 'attachment',
      node: { label: 'CON.art', parameters: { width: 768, height: 512 } },
    });

    expect(anchor.download).toBe('_CON.art_canvas.example_未知模型_768x512_TV.png');
  });

  it('keeps the suffix and a valid Unicode name when long metadata is shortened', () => {
    vi.stubGlobal('window', { location: new URL('https://canvas.example') });
    const { anchor } = downloadFixture({
      blob: new Blob(['fixture'], { type: 'image/jpeg' }),
      filename: 'source.jpeg',
      node: {
        label: '画🎬'.repeat(100),
        modelAlias: 'very-long-model-'.repeat(20),
        parameters: { size: '2K' },
      },
    });

    expect(new TextEncoder().encode(anchor.download).length).toBeLessThanOrEqual(180);
    expect(anchor.download).not.toMatch(/[\ud800-\udfff]/u);
    expect(anchor.download).toMatch(/^画🎬.*_canvas\.example_very-long-model-.*_2K_TV\.jpeg$/u);
  });
});
