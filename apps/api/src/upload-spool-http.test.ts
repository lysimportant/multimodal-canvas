import { createHash } from 'node:crypto';
import { mkdtemp, open, readdir, readFile, rm, stat } from 'node:fs/promises';
import { request, type OutgoingHttpHeaders } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { TestAuthContext } from './fixtures/auth-session';
import { buildApp } from './fixtures/test-app';
import { MemoryUploadSessionStore, type UploadSession } from './upload-sessions';
import { MAX_UPLOAD_BYTES } from './upload-spool';

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return { ...fs, open: vi.fn(fs.open) };
});

const largeContent = Buffer.alloc(3 * 1024 * 1024, 'x');
const smallContent = Buffer.from('synthetic upload');
const initializePath = '/v1/assets/uploads/init';
type RemoteSession = NonNullable<UploadSession['remote']>;

function metadata(content: Buffer) {
  return {
    name: 'fixture.txt',
    mimeType: 'text/plain',
    sizeBytes: content.length,
    sha256: createHash('sha256').update(content).digest('hex'),
  };
}

function startRequest(url: URL, method: 'PUT' | 'POST', headers: OutgoingHttpHeaders) {
  const client = request(url, { method, headers, signal: AbortSignal.timeout(4_000) });
  const response = new Promise<{ statusCode: number | undefined; body: string }>(
    (resolve, reject) => {
      client.once('error', reject);
      client.on('response', (incoming) => {
        incoming.setEncoding('utf8');
        let body = '';
        incoming.on('data', (chunk: string) => {
          body += chunk;
        });
        incoming.once('error', reject);
        incoming.once('end', () => resolve({ statusCode: incoming.statusCode, body }));
      });
    },
  );
  return { client, response };
}

async function fixture({ legacy = false } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'canvas-upload-spool-http-'));
  const auth = new TestAuthContext();
  const store = new MemoryUploadSessionStore();
  const putContent = vi.spyOn(store, 'putContent');
  const putFile = vi.fn<NonNullable<RemoteSession['putFile']>>(async () => {});
  const getSession = store.get.bind(store);
  const remote: RemoteSession = {
    contentKey: 'synthetic/fixture.txt',
    usesDatabase: () => false,
    release: async () => {},
    ...(legacy ? {} : { putFile }),
  };
  const lookup = vi.spyOn(store, 'get').mockImplementation(async (uploadId, scope) => {
    const session = await getSession(uploadId, scope);
    return session ? { ...session, remote } : undefined;
  });
  const app = buildApp({
    ...auth.appOptions,
    logger: false,
    uploadSpoolDirectory: directory,
    uploadSessionStore: store,
  });
  onTestFinished(async () => {
    try {
      await app.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
  const owner = await auth.session({ email: 'upload-spool-owner@example.test' });
  const authorization = `Bearer ${owner.accessToken}`;
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });

  function initialize(upload: ReturnType<typeof metadata>) {
    const payload = JSON.stringify(upload);
    const { client, response } = startRequest(new URL(initializePath, origin), 'POST', {
      authorization,
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(payload),
    });
    client.end(payload);
    return response;
  }

  async function stage(content: Buffer) {
    const initialized = await initialize(metadata(content));
    expect(initialized.statusCode, initialized.body).toBe(201);
    return JSON.parse(initialized.body) as { uploadId: string; uploadUrl: string };
  }

  function startPut(uploadUrl: string, headers: OutgoingHttpHeaders = {}) {
    return startRequest(new URL(uploadUrl, origin), 'PUT', {
      authorization,
      'content-type': 'application/octet-stream',
      ...headers,
    });
  }

  return {
    directory,
    initialize,
    lookup,
    getSession,
    remote,
    putContent,
    putFile,
    stage,
    startPut,
  };
}

describe('proxy upload spool over HTTP', () => {
  it('discards staged bytes when the client interrupts a chunked upload', async () => {
    const f = await fixture();
    const { uploadUrl } = await f.stage(largeContent);
    const { client, response } = f.startPut(uploadUrl, { 'transfer-encoding': 'chunked' });
    const interrupted = response.catch(() => undefined);
    try {
      client.write(largeContent.subarray(0, 32 * 1024));
      client.write(largeContent.subarray(32 * 1024, 64 * 1024));
      await vi.waitFor(async () => {
        const files = await readdir(f.directory);
        expect(files).toHaveLength(1);
        expect((await stat(join(f.directory, files[0]!))).size).toBeGreaterThan(0);
      });
    } finally {
      client.destroy();
    }

    expect(await interrupted).toBeUndefined();
    await vi.waitFor(async () => expect(await readdir(f.directory)).toEqual([]));
    expect(f.putContent).not.toHaveBeenCalled();
    expect(f.putFile).not.toHaveBeenCalled();
  });

  it('expires a session that crosses its deadline while receiving the body', async () => {
    const f = await fixture();
    const { uploadId, uploadUrl } = await f.stage(largeContent);
    const session = { ...(await f.getSession(uploadId))!, remote: f.remote };
    f.lookup.mockResolvedValueOnce(session);
    const { client, response } = f.startPut(uploadUrl, { 'content-length': largeContent.length });
    try {
      client.write(largeContent.subarray(0, 65536));
      await vi.waitFor(async () => expect(await readdir(f.directory)).toHaveLength(1));
      session.expiresAt = Date.now() - 1;
      client.end(largeContent.subarray(65536));
      const result = await response;
      expect(result.statusCode).toBe(410);
      expect(JSON.parse(result.body)).toMatchObject({ code: 'upload_expired' });
    } finally {
      client.destroy();
    }
    expect(await f.getSession(uploadId)).toBeUndefined();
    expect(f.putContent).not.toHaveBeenCalled();
    expect(f.putFile).not.toHaveBeenCalled();
    expect(await readdir(f.directory)).toEqual([]);
  });

  it('rejects oversized declared size at initialization and oversized PUT headers before reading bytes', async () => {
    const f = await fixture();
    const error = { code: 'upload_too_large', maxBytes: MAX_UPLOAD_BYTES };
    const aboveLimit = MAX_UPLOAD_BYTES + 1;
    const initialized = await f.initialize({ ...metadata(largeContent), sizeBytes: aboveLimit });
    expect(initialized.statusCode).toBe(413);
    expect(JSON.parse(initialized.body)).toMatchObject(error);

    const { uploadUrl } = await f.stage(largeContent);
    f.lookup.mockClear();
    const { client, response } = f.startPut(uploadUrl, { 'content-length': aboveLimit });
    try {
      client.flushHeaders();
      const result = await response;
      expect(result.statusCode).toBe(413);
      expect(JSON.parse(result.body)).toMatchObject(error);
    } finally {
      client.destroy();
    }
    expect(f.lookup).not.toHaveBeenCalled();
    expect(f.putContent).not.toHaveBeenCalled();
    expect(f.putFile).not.toHaveBeenCalled();
    expect(await readdir(f.directory)).toEqual([]);
  });

  it('returns 507 and removes the partial file when writing the spool encounters ENOSPC', async () => {
    const f = await fixture();
    const { uploadUrl } = await f.stage(largeContent);
    const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    const writeFile = vi.fn().mockRejectedValueOnce(Object.assign(new Error(), { code: 'ENOSPC' }));
    vi.mocked(open).mockImplementationOnce(async (path, flags, mode) => {
      const file = await fs.open(path, flags, mode);
      vi.spyOn(file, 'writeFile').mockImplementation(writeFile);
      return file;
    });
    const { client, response } = f.startPut(uploadUrl, { 'content-length': largeContent.length });
    try {
      client.write(largeContent.subarray(0, 64 * 1024));
      const result = await response;
      expect(result.statusCode).toBe(507);
      expect(JSON.parse(result.body)).toMatchObject({ code: 'upload_storage_full' });
    } finally {
      client.destroy();
      vi.mocked(open).mockReset();
    }
    expect(writeFile).toHaveBeenCalledOnce();
    expect(f.putContent).not.toHaveBeenCalled();
    expect(f.putFile).not.toHaveBeenCalled();
    expect(await readdir(f.directory)).toEqual([]);
  });

  it('passes a verified large upload to the file adapter and cleans up its temporary file', async () => {
    const f = await fixture();
    const { uploadUrl } = await f.stage(largeContent);
    f.putFile.mockImplementationOnce(async (filePath, sizeBytes, signal) => {
      expect(dirname(filePath)).toBe(f.directory);
      expect(sizeBytes).toBe(largeContent.length);
      expect((await readFile(filePath, { signal })).equals(largeContent)).toBe(true);
    });
    const { client, response } = f.startPut(uploadUrl, { 'content-length': largeContent.length });
    client.end(largeContent);
    expect((await response).statusCode).toBe(204);
    expect(f.putFile).toHaveBeenCalledOnce();
    expect(f.putContent).not.toHaveBeenCalled();
    expect(await readdir(f.directory)).toEqual([]);
  });

  it.each([
    { name: 'a small file with a file-capable adapter', content: smallContent, legacy: false },
    { name: 'a large file with a legacy adapter', content: largeContent, legacy: true },
  ])('keeps the buffered PUT path for $name', async ({ content, legacy }) => {
    const f = await fixture({ legacy });
    const { uploadId, uploadUrl } = await f.stage(content);
    const { client, response } = f.startPut(uploadUrl, { 'content-length': content.length });
    client.end(content);
    expect((await response).statusCode).toBe(204);
    expect(f.putContent).toHaveBeenCalledOnce();
    const [storedId, storedBytes, scope] = f.putContent.mock.calls[0]!;
    expect(storedId).toBe(uploadId);
    expect(storedBytes.equals(content)).toBe(true);
    expect(scope).toEqual(expect.any(Object));
    expect(f.putFile).not.toHaveBeenCalled();
    expect(await readdir(f.directory)).toEqual([]);
  });
});
