import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  buildProjectExportUrl,
  downloadProjectExport,
  fetchProjectExport,
  filenameFromContentDisposition,
  sanitizeDownloadFilename,
  triggerBrowserDownloadUrl,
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

  it('triggers a native browser download URL without creating an object URL', () => {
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

    triggerBrowserDownloadUrl(
      'https://love.lolicon.beer/v1/assets/a1/versions/1/content?access_token=tok',
      '分镜/01.mp4',
      { documentRef },
    );

    expect(anchor.href).toBe(
      'https://love.lolicon.beer/v1/assets/a1/versions/1/content?access_token=tok',
    );
    expect(anchor.download).toBe('分镜 01.mp4');
    expect(anchor.rel).toBe('noopener');
    expect(appendChild).toHaveBeenCalledWith(anchor);
    expect(anchor.click).toHaveBeenCalledOnce();
    expect(anchor.remove).toHaveBeenCalledOnce();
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
  it('uses the cleaned node name and compatible extension only', () => {
    vi.stubGlobal('window', { location: new URL('https://canvas.example:8443/project') });
    const { anchor } = downloadFixture({
      blob: new Blob(['fixture'], { type: 'video/mp4' }),
      filename: 'server-name.MP4',
      node: {
        label: '镜头/01:夜景',
        modelAlias: 'video-model',
        parameters: { video_resolution: '720P' },
      },
    });

    expect(anchor.download).toBe('镜头 01 夜景.MP4');
  });

  it.each([
    { label: '构图.png', mime: 'image/webp; charset=binary', expected: '构图.webp' },
    { label: '片段.m4a', mime: 'audio/mp4', expected: '片段.m4a' },
    { label: '旁白.WAV', mime: 'audio/mpeg', expected: '旁白.mp3' },
    { label: '  文稿.txt  ', mime: 'text/plain;charset=utf-8', expected: '文稿.txt' },
  ])('saves $label as $expected using the actual MIME', ({ label, mime, expected }) => {
    const { anchor } = downloadFixture({
      blob: new Blob(['fixture'], { type: mime }),
      filename: 'wrong.png',
      node: { label },
    });

    expect(anchor.download).toBe(expected);
  });

  it('uses the same node filename for a compressed copy', () => {
    const { anchor } = downloadFixture({
      blob: new Blob(['fixture'], { type: 'image/png' }),
      filename: '原图-无损压缩.png',
      node: {
        label: '首帧',
        losslessCopy: true,
      },
    });
    expect(anchor.download).toBe('首帧.png');
  });

  it('falls back to a safe node name and the attachment extension for an unknown MIME', () => {
    const { anchor } = downloadFixture({
      blob: new Blob(['fixture'], { type: 'application/octet-stream' }),
      filename: 'attachment.mkv',
      node: { label: ' ... ' },
    });

    expect(anchor.download).toBe('节点.mkv');
  });

  it.each([
    { label: 'CON.art', expected: '_CON.art.png' },
    { label: 'LPT².png', expected: '_LPT².png' },
  ])('protects Windows device filename $label', ({ label, expected }) => {
    const { anchor } = downloadFixture({
      blob: new Blob(['fixture'], { type: 'image/png' }),
      filename: 'attachment',
      node: { label },
    });

    expect(anchor.download).toBe(expected);
  });

  it('keeps the suffix and a valid Unicode name when a long label is shortened', () => {
    const { anchor } = downloadFixture({
      blob: new Blob(['fixture'], { type: 'image/jpeg' }),
      filename: 'source.jpeg',
      node: { label: '画🎬'.repeat(100) },
    });

    expect(new TextEncoder().encode(anchor.download).length).toBeLessThanOrEqual(180);
    expect(anchor.download).not.toMatch(/[\ud800-\udfff]/u);
    expect(anchor.download).toBe(`${'画🎬'.repeat(25)}.jpeg`);
  });
});
