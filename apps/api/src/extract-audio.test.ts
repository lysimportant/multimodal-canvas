import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BuildAppOptions } from './app';
import { MemoryAssetStore } from './assets';
import { TestAuthContext } from './fixtures/auth-session';
import { buildApp } from './fixtures/test-app';
import { MemoryProjectStore } from './projects';
import { VideoAudioError, type VideoAudioExtractor } from './video-audio';

const firstVideo = Buffer.from('synthetic first video');
const nextVideo = Buffer.from('synthetic next video');
const audio = Buffer.from('synthetic extracted audio');
const waveform = Buffer.from('synthetic waveform');
const openApps: ReturnType<typeof buildApp>[] = [];

beforeEach(() => {
  vi.stubEnv('API_JWT_SECRET', 'synthetic-video-audio-test');
  vi.stubEnv('API_AUTH_TOKEN', '');
});

afterEach(async () => {
  for (const app of openApps.splice(0)) await app.close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function fixture(
  options: Pick<BuildAppOptions, 'videoAudioExtractor'> & { legacyBufferReader?: boolean } = {},
) {
  const { legacyBufferReader, ...appOptions } = options;
  const auth = new TestAuthContext();
  const owner = await auth.session({ email: 'audio-owner@example.test' });
  const other = await auth.session({ email: 'audio-other@example.test' });
  const ownerId = owner.user.id;
  const assetStore = new MemoryAssetStore();
  const projectStore = new MemoryProjectStore();
  const project = await projectStore.create({ name: 'Audio project' }, { ownerId });
  const anotherProject = await projectStore.create({ name: 'Another project' }, { ownerId });
  const privateProject = await projectStore.create(
    { name: 'Private project' },
    { ownerId: other.user.id },
  );
  const video = {
    name: 'video.mp4',
    mediaType: 'video',
    mimeType: 'video/mp4',
    content: firstVideo,
  } as const;
  const source = await assetStore.create({
    ...video,
    metadata: { generated: true },
    projectId: project.id,
    ownerId,
  });
  await assetStore.createVersion(source.id, { content: nextVideo }, { ownerId });
  const otherProjectSource = await assetStore.create({
    ...video,
    projectId: anotherProject.id,
    ownerId,
  });
  const personalSource = await assetStore.create({ ...video, ownerId });
  const privateSource = await assetStore.create({ ...video, ownerId: other.user.id });
  const extract = vi.fn<VideoAudioExtractor>().mockResolvedValue(audio);
  const probe = vi.fn().mockResolvedValue({ durationSeconds: 3 });
  const derivatives = vi
    .fn()
    .mockResolvedValue([{ kind: 'waveform', mimeType: 'image/png', content: waveform }]);
  if (legacyBufferReader) Object.assign(assetStore, { getVersionContentSource: undefined });
  const app = buildApp({
    logger: false,
    assetStore,
    projectStore,
    videoAudioExtractor: extract,
    mediaMetadataExtractor: { extract: probe },
    mediaDerivativeGenerator: { generate: derivatives },
    ...auth.appOptions,
    ...appOptions,
  });
  openApps.push(app);
  const create = vi.spyOn(assetStore, 'create');
  const stream = legacyBufferReader ? undefined : vi.spyOn(assetStore, 'getVersionContentSource');
  const buffer = vi.spyOn(assetStore, 'getVersionContent');
  const payload = { projectId: project.id, version: 1, name: 'source.mp3' };
  const post = (assetId = source.id, body: object = payload, token = owner.accessToken) =>
    app.inject({
      method: 'POST',
      url: '/v1/assets/' + assetId + '/extract-audio',
      headers: { authorization: 'Bearer ' + token },
      payload: body,
    });
  return {
    assetStore,
    projectStore,
    source,
    project,
    privateProject,
    otherProjectSource,
    personalSource,
    privateSource,
    ownerId,
    other,
    extract,
    probe,
    derivatives,
    create,
    stream,
    buffer,
    payload,
    post,
  };
}

describe('POST /v1/assets/:assetId/extract-audio', () => {
  it('streams exactly the requested version and stores only the new project audio', async () => {
    const f = await fixture();
    f.extract.mockImplementation(async (source, signal) => {
      expect(signal.aborted).toBe(false);
      if (Buffer.isBuffer(source)) throw new Error('expected a content source stream');
      const stream = await source.open();
      expect(stream).toBeDefined();
      const chunks: Buffer[] = [];
      for await (const chunk of stream!) chunks.push(chunk);
      expect(Buffer.concat(chunks)).toEqual(firstVideo);
      return audio;
    });

    const response = await f.post();

    expect(response.statusCode).toBe(201);
    expect(f.stream).toHaveBeenCalledExactlyOnceWith(f.source.id, 1, {
      ownerId: f.ownerId,
      projectId: f.project.id,
    });
    expect(f.buffer).not.toHaveBeenCalled();
    const input = { mediaType: 'audio', mimeType: 'audio/mpeg', content: audio };
    expect(f.probe).toHaveBeenCalledExactlyOnceWith(input);
    expect(f.derivatives).toHaveBeenCalledExactlyOnceWith(input);
    expect(f.create).toHaveBeenCalledExactlyOnceWith({
      ...input,
      ownerId: f.ownerId,
      projectId: f.project.id,
      name: 'source.mp3',
      metadata: { durationSeconds: 3 },
      derivatives: { waveform: { mimeType: 'image/png', content: waveform } },
    });
    const { asset } = response.json();
    expect(asset).toMatchObject({ name: 'source.mp3', mediaType: 'audio', mimeType: 'audio/mpeg' });
    expect(asset.id).not.toBe(f.source.id);
    expect(asset).not.toHaveProperty('content');
    expect(await f.assetStore.getOwnership(asset.id)).toEqual({
      ownerId: f.ownerId,
      projectId: f.project.id,
    });
  });

  it('uses the server current version when omitted and accepts an owned personal upload', async () => {
    const f = await fixture();
    const payload = { projectId: f.project.id, name: 'legacy.mp3' };
    expect((await f.post(f.source.id, payload)).statusCode).toBe(201);
    expect((await f.post(f.personalSource.id, payload)).statusCode).toBe(201);
    expect(f.stream).toHaveBeenNthCalledWith(1, f.source.id, 2, expect.any(Object));
    expect(f.stream).toHaveBeenNthCalledWith(2, f.personalSource.id, 1, {
      ownerId: f.ownerId,
      projectId: null,
    });
  });

  it('reads a legacy source lacking version metadata only when the request omits version', async () => {
    const f = await fixture();
    const getMetadata = f.assetStore.getMetadata.bind(f.assetStore);
    vi.spyOn(f.assetStore, 'getMetadata').mockImplementation(async (...args) => {
      const result = await getMetadata(...args);
      if (!result) return undefined;
      const { latestVersion: _version, ...legacy } = result;
      return legacy;
    });
    const current = vi.spyOn(f.assetStore, 'getContentSource');

    const latest = await f.post(f.source.id, { projectId: f.project.id, name: 'legacy.mp3' });
    expect(latest.statusCode).toBe(201);
    expect(current).toHaveBeenCalledExactlyOnceWith(f.source.id, expect.any(Object));
    expect(f.stream).not.toHaveBeenCalled();

    expect((await f.post()).statusCode).toBe(201);
    expect(current).toHaveBeenCalledTimes(1);
    expect(f.stream).toHaveBeenCalledExactlyOnceWith(f.source.id, 1, expect.any(Object));
  });

  it('uses the legacy binary adapter for the exact version when streaming is unavailable', async () => {
    const f = await fixture({ legacyBufferReader: true });
    expect((await f.post()).statusCode).toBe(201);
    expect(f.buffer).toHaveBeenCalledExactlyOnceWith(f.source.id, 1, expect.any(Object));
    expect(f.extract).toHaveBeenCalledExactlyOnceWith(firstVideo, expect.any(AbortSignal));
  });

  it('denies other owners, other projects, and missing versions without reading or writing assets', async () => {
    const f = await fixture();
    const responses = [
      await f.post(f.source.id, f.payload, f.other.accessToken),
      await f.post(f.source.id, { ...f.payload, projectId: f.privateProject.id }),
      await f.post(f.otherProjectSource.id),
      await f.post(f.privateSource.id),
    ];
    expect(responses.map((response) => response.statusCode)).toEqual([404, 404, 404, 404]);
    expect(f.stream).not.toHaveBeenCalled();
    const missing = await f.post(f.source.id, { ...f.payload, version: 17 });
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toMatchObject({ code: 'source_missing' });
    expect(f.stream).toHaveBeenCalledExactlyOnceWith(f.source.id, 17, expect.any(Object));
    expect(f.buffer).not.toHaveBeenCalled();
    expect(f.extract).not.toHaveBeenCalled();
    expect(f.create).not.toHaveBeenCalled();
  });

  it('rejects unknown JSON fields, string versions and archived inputs', async () => {
    const f = await fixture();
    const extra = await f.post(f.source.id, { ...f.payload, sourceUrl: 'https://example.invalid' });
    const stringVersion = await f.post(f.source.id, { ...f.payload, version: '1' });
    await f.assetStore.setArchived(f.source.id, true, { ownerId: f.ownerId });
    const archived = await f.post();
    await f.projectStore.setArchived(f.project.id, true, { ownerId: f.ownerId });
    const archivedProject = await f.post();
    expect([extra, stringVersion].map((response) => response.json().code)).toEqual([
      'invalid_request',
      'invalid_request',
    ]);
    expect(archived.json()).toMatchObject({ code: 'asset_archived' });
    expect(archivedProject.json()).toMatchObject({ code: 'project_archived' });
    expect(f.stream).not.toHaveBeenCalled();
    expect(f.create).not.toHaveBeenCalled();
  });

  it.each([
    ['no_audio_track', 422],
    ['invalid_video', 422],
    ['audio_too_large', 413],
    ['ffmpeg_unavailable', 503],
    ['audio_timeout', 504],
    ['audio_busy', 503],
    ['source_missing', 404],
    ['source_too_large', 413],
  ] as const)('maps %s safely without writing an asset', async (code, status) => {
    const f = await fixture();
    const error = new VideoAudioError(code);
    error.message = 'untrusted internal detail';
    f.extract.mockRejectedValue(error);
    const response = await f.post();
    expect(response.statusCode).toBe(status);
    expect(response.json()).toEqual({ code, error: expect.any(String) });
    expect(response.body).not.toContain('untrusted internal detail');
    expect(f.probe).not.toHaveBeenCalled();
    expect(f.derivatives).not.toHaveBeenCalled();
    expect(f.create).not.toHaveBeenCalled();
  });

  it('refuses to store an audio result if the source is archived during extraction', async () => {
    const f = await fixture();
    f.extract.mockImplementation(async () => {
      await f.assetStore.setArchived(f.source.id, true, { ownerId: f.ownerId });
      return audio;
    });
    const response = await f.post();
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ code: 'asset_archived' });
    expect(f.create).not.toHaveBeenCalled();
  });

  it('reports an unavailable extractor without opening the source', async () => {
    const f = await fixture({ videoAudioExtractor: undefined });
    const response = await f.post();
    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({ code: 'ffmpeg_unavailable' });
    expect(f.stream).not.toHaveBeenCalled();
    expect(f.create).not.toHaveBeenCalled();
  });
});
