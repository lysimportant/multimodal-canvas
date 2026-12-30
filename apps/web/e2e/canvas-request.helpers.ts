import { gunzipSync } from 'node:zlib';
import type { Request } from '@playwright/test';
import type { CanvasDocument } from '@multimodal-canvas/domain';

/** 浏览器对大画布发送 gzip；模拟服务按实际请求字节读取，不能关掉压缩绕过保存。 */
export function readCanvasPatch(request: Request): CanvasDocument {
  const body = request.postDataBuffer();
  if (!body) throw new Error('画布保存正文缺失');
  const bytes = request.headers()['content-encoding'] === 'gzip' ? gunzipSync(body) : body;
  return JSON.parse(bytes.toString('utf8'));
}
