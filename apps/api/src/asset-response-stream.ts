import type { FastifyReply } from 'fastify';
import type { AssetByteRange } from './asset-shares';
import type { AssetContentSource } from './assets';

/** 客户端可能在远端 GET 等待响应头时取消。Fastify 接管流之前由这里负责撤销和关流。 */
export async function openAssetResponseStream(
  reply: FastifyReply,
  source: AssetContentSource,
  range?: AssetByteRange,
) {
  const response = reply.raw;
  if (response.destroyed) return;
  const controller = new AbortController();
  const cancel = () => controller.abort();
  response.once('close', cancel);
  try {
    const stream = await source.open(range, controller.signal);
    if (controller.signal.aborted || response.destroyed) {
      stream?.destroy();
      return;
    }
    return stream;
  } catch (error) {
    if (!controller.signal.aborted && !response.destroyed) throw error;
  } finally {
    response.off('close', cancel);
  }
}
