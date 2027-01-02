import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline, Readable } from 'node:stream';

const BYTE_CHUNK_SIZE = 64 * 1024;
const DOWNLOAD_ROOT = '/fixture-download/';

const definitions = [
  { name: 'sample-video.mp4', size: 1 * 1024 * 1024, seed: 0x11 },
  { name: 'sample-workflow.json', size: 4 * 1024 * 1024, seed: 0x73 },
  { name: 'sample-large.bin', size: 32 * 1024 * 1024, seed: 0xc7 },
];

function* downloadChunks({ size, seed }) {
  let state = seed;
  for (let remaining = size; remaining > 0; remaining -= BYTE_CHUNK_SIZE) {
    const chunk = Buffer.allocUnsafe(Math.min(BYTE_CHUNK_SIZE, remaining));
    for (let index = 0; index < chunk.length; index++) {
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      chunk[index] = state >>> 24;
    }
    yield chunk;
  }
}

/** Creates deterministic download data and an HTTP handler for isolated tests. */
export function createDownloadFixture() {
  const files = definitions.map(({ name, size }) => ({
    name,
    size,
    path: `${DOWNLOAD_ROOT}${name}`,
  }));
  const byPath = new Map(files.map(({ path }, index) => [path, definitions[index]]));

  function serve(request, response) {
    const definition = byPath.get(request.url?.split('?', 1)[0]);
    if (!definition) return false;

    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.writeHead(405, { Allow: 'GET, HEAD', 'Content-Length': 0 });
      response.end();
      return true;
    }
    response.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': definition.size,
      'Content-Disposition': `attachment; filename="${definition.name}"`,
      'Cache-Control': 'no-store',
    });
    if (request.method === 'HEAD') {
      response.end();
    } else {
      const body = Readable.from(downloadChunks(definition), {
        objectMode: false,
        highWaterMark: BYTE_CHUNK_SIZE,
      });
      // A disconnected client ends this download. Pipeline disposes of both streams.
      pipeline(body, response, () => {});
    }
    return true;
  }

  async function verify(dir) {
    for (const definition of definitions) {
      const filePath = join(dir, definition.name);
      let stats;
      try {
        stats = await lstat(filePath);
      } catch (error) {
        if (error?.code === 'ENOENT') throw new Error(`Missing download fixture file: ${filePath}`);
        throw error;
      }
      if (stats.isSymbolicLink()) throw new Error(`Refusing symbolic link: ${filePath}`);
      if (!stats.isFile()) throw new Error(`Expected a regular file: ${filePath}`);
      if (stats.size !== definition.size) {
        throw new Error(
          `Unexpected size for ${filePath}: expected ${definition.size}, got ${stats.size}`,
        );
      }

      const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
      const file = await open(filePath, flags);
      try {
        const opened = await file.stat();
        const current = await lstat(filePath);
        if (
          !opened.isFile() ||
          !current.isFile() ||
          opened.dev !== current.dev ||
          opened.ino !== current.ino
        ) {
          throw new Error(`Download fixture file changed while opening: ${filePath}`);
        }
        const actual = createHash('sha256');
        let byteCount = 0;
        const stream = file.createReadStream({ highWaterMark: BYTE_CHUNK_SIZE, autoClose: false });
        for await (const chunk of stream) {
          byteCount += chunk.length;
          if (byteCount > definition.size) break;
          actual.update(chunk);
        }
        if (byteCount !== definition.size) {
          throw new Error(
            `Unexpected size for ${filePath}: expected ${definition.size}, got ${byteCount}`,
          );
        }
        const expected = createHash('sha256');
        for (const chunk of downloadChunks(definition)) expected.update(chunk);
        if (actual.digest('hex') !== expected.digest('hex')) {
          throw new Error(`SHA-256 mismatch for ${filePath}`);
        }
      } finally {
        await file.close();
      }
    }
    return true;
  }

  return { files, serve, verify };
}
