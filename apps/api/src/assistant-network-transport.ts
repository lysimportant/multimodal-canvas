import https from 'node:https';
import { Readable, pipeline } from 'node:stream';
import { createBrotliDecompress, createGunzip, createUnzip } from 'node:zlib';

export type NetworkAddress = { address: string; family: number };

export function requestPinnedHttps(
  url: URL,
  addresses: readonly NetworkAddress[],
  signal: AbortSignal,
  accept = '*/*',
): Promise<Response> {
  return new Promise((resolve, reject) => {
    const request = https.request(
      url,
      {
        method: 'GET',
        agent: false,
        signal,
        rejectUnauthorized: true,
        headers: { accept, 'accept-encoding': 'gzip, deflate, br', 'user-agent': 'node' },
        lookup: (_hostname, options, callback) => {
          if (options.all) callback(null, [...addresses]);
          else callback(null, addresses[0].address, addresses[0].family);
        },
      },
      (message) => {
        try {
          const status = message.statusCode ?? 502;
          const headers = new Headers();
          for (const [name, value] of Object.entries(message.headersDistinct)) {
            for (const item of value ?? []) headers.append(name, item);
          }
          if (status === 204 || status === 205 || status === 304) {
            resolve(new Response(null, { status, headers }));
            message.resume();
            return;
          }
          const encoding = headers.get('content-encoding')?.toLowerCase();
          const decoder =
            encoding === 'gzip' || encoding === 'x-gzip'
              ? createGunzip()
              : encoding === 'deflate'
                ? createUnzip()
                : encoding === 'br'
                  ? createBrotliDecompress()
                  : undefined;
          if (decoder) pipeline(message, decoder, () => {});
          const body = Readable.toWeb(decoder ?? message, {
            strategy: { size: (chunk: Uint8Array) => chunk.byteLength },
          }) as ReadableStream<Uint8Array>;
          resolve(new Response(body, { status, headers }));
        } catch (error) {
          message.destroy();
          reject(error);
        }
      },
    );
    request.once('error', reject);
    request.end();
  });
}
