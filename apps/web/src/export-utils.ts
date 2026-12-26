export type ProjectExportKind = 'workflow' | 'results';

export type NodeDownloadContext = {
  label: string;
  modelAlias?: string;
  parameters?: Record<string, unknown>;
  losslessCopy?: boolean;
};

export type ProjectExportDownload = {
  blob: Blob;
  filename: string;
  node?: NodeDownloadContext;
};

export type ExportFetcher = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export type DownloadUrlApi = Pick<typeof URL, 'createObjectURL' | 'revokeObjectURL'>;

export type DownloadDocument = Pick<Document, 'createElement' | 'body' | 'documentElement'>;

export type DownloadEnvironment = {
  documentRef?: DownloadDocument;
  urlApi?: DownloadUrlApi;
  schedule?: (callback: () => void) => unknown;
};

/** Builds an export URL without allowing a project id to alter the path. */
export function buildProjectExportUrl(
  apiBaseUrl: string,
  projectId: string,
  kind: ProjectExportKind,
): string {
  const base = apiBaseUrl.replace(/\/+$/, '');
  return `${base}/v1/projects/${encodeURIComponent(projectId)}/export/${kind}`;
}

/** Fetches a project export and preserves the server-provided attachment name. */
export async function fetchProjectExport(
  apiBaseUrl: string,
  projectId: string,
  kind: ProjectExportKind,
  fetcher: ExportFetcher = fetch,
): Promise<ProjectExportDownload> {
  const response = await fetcher(buildProjectExportUrl(apiBaseUrl, projectId, kind), {
    cache: 'no-store',
    headers: { accept: kind === 'workflow' ? 'application/json' : 'application/zip' },
  });
  if (!response.ok) {
    throw new Error((await readExportError(response)) || `导出失败（${response.status}）`);
  }

  const blob = await response.blob();
  if (blob.size === 0) throw new Error('导出内容为空');
  return {
    blob,
    filename: filenameFromContentDisposition(
      response.headers.get('content-disposition'),
      kind === 'workflow' ? 'workflow.json' : 'results.zip',
    ),
  };
}

/** Starts a browser download without exposing the response URL to page history. */
export function downloadProjectExport(
  download: ProjectExportDownload,
  environment: DownloadEnvironment = {},
): void {
  const documentRef =
    environment.documentRef ?? (typeof document !== 'undefined' ? document : undefined);
  const urlApi = environment.urlApi ?? (typeof URL !== 'undefined' ? URL : undefined);
  if (!documentRef || !urlApi?.createObjectURL) {
    throw new Error('当前环境不支持文件下载');
  }

  const objectUrl = urlApi.createObjectURL(download.blob);
  try {
    const anchor = documentRef.createElement('a');
    anchor.href = objectUrl;
    anchor.download = download.node
      ? nodeDownloadFilename(download.filename, download.blob.type, download.node)
      : brandDownloadFilename(sanitizeDownloadFilename(download.filename, 'export'));
    anchor.rel = 'noopener';
    anchor.style.display = 'none';
    const parent = documentRef.body ?? documentRef.documentElement;
    if (!parent) throw new Error('当前文档不支持文件下载');
    parent.appendChild(anchor);
    anchor.click();
    anchor.remove();
  } finally {
    const revoke = () => urlApi.revokeObjectURL?.(objectUrl);
    if (environment.schedule) environment.schedule(revoke);
    else if (typeof window !== 'undefined') window.setTimeout(revoke, 0);
    else revoke();
  }
}

/** Keeps download names portable across Windows, macOS and Linux. */
export function sanitizeDownloadFilename(value: string, fallback: string): string {
  const normalized = value
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+$/, '');
  return (normalized || fallback).slice(0, 180);
}

/** Keep a compatible original extension and fall back to the actual response format. */
const extensionsByMime = new Map<string, readonly string[]>([
  ['image/avif', ['avif']],
  ['image/bmp', ['bmp']],
  ['image/gif', ['gif']],
  ['image/heic', ['heic']],
  ['image/heif', ['heif']],
  ['image/jpeg', ['jpg', 'jpeg', 'jpe']],
  ['image/jpg', ['jpg', 'jpeg']],
  ['image/png', ['png']],
  ['image/svg+xml', ['svg']],
  ['image/tiff', ['tiff', 'tif']],
  ['image/webp', ['webp']],
  ['video/mp4', ['mp4', 'm4v']],
  ['video/quicktime', ['mov']],
  ['video/webm', ['webm']],
  ['video/x-matroska', ['mkv']],
  ['audio/aac', ['aac']],
  ['audio/mp4', ['m4a', 'mp4']],
  ['audio/mpeg', ['mp3']],
  ['audio/ogg', ['ogg', 'oga', 'opus']],
  ['audio/wav', ['wav']],
  ['audio/webm', ['webm']],
  ['audio/x-wav', ['wav']],
  ['audio/flac', ['flac']],
  ['text/plain', ['txt', 'md', 'markdown', 'csv', 'tsv', 'log', 'srt', 'vtt']],
  ['text/markdown', ['md', 'markdown']],
  ['application/json', ['json']],
  ['application/pdf', ['pdf']],
  ['application/zip', ['zip']],
]);

const nodeFilenameMaxBytes = 180;
const filenameEncoder = new TextEncoder();

/** 按当前节点名和结果参数生成文件名，只读取已知的媒体设置。 */
export function nodeDownloadFilename(
  filename: string,
  mime: string,
  node: NodeDownloadContext,
): string {
  const originalExtension = /\.([a-z\d]{1,10})$/i.exec(filename.trim())?.[1];
  const knownExtensions = extensionsByMime.get(mime.split(';')[0]!.trim().toLowerCase());
  const extension =
    originalExtension &&
    (!knownExtensions || knownExtensions.includes(originalExtension.toLowerCase()))
      ? originalExtension
      : (knownExtensions?.[0] ?? 'bin');
  const hostname = typeof window === 'undefined' ? '' : window.location?.hostname;
  const label = cleanNodeFilenamePart(node.label, '节点').replace(
    /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *\./i,
    '_$&',
  );
  const host = cleanNodeFilenamePart(hostname, '未知站点');
  const model = cleanNodeFilenamePart(node.modelAlias, '未知模型');
  const parameters = nodeFilenameParameters(node.parameters);
  const suffix = `_${parameters}${node.losslessCopy ? '-无损压缩' : ''}_TV.${extension}`;
  const fullName = `${label}_${host}_${model}${suffix}`;
  if (filenameEncoder.encode(fullName).length <= nodeFilenameMaxBytes) return fullName;

  const tail = `_${truncateFilenamePart(host, 48)}_${truncateFilenamePart(model, 48)}${suffix}`;
  const availableLabelBytes = nodeFilenameMaxBytes - filenameEncoder.encode(tail).length;
  return `${truncateFilenamePart(label, availableLabelBytes)}${tail}`;
}

function cleanNodeFilenamePart(value: string | undefined, fallback: string): string {
  const cleaned = value
    ?.replace(/[\\/:*?"<>|\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[ .]+|[ .]+$/g, '');
  return cleaned || fallback;
}

function truncateFilenamePart(value: string, maxBytes: number): string {
  let offset = 0;
  let bytes = 0;
  for (const character of value) {
    bytes += filenameEncoder.encode(character).length;
    if (bytes > maxBytes) break;
    offset += character.length;
  }
  return value.slice(0, offset).replace(/[ .]+$/g, '');
}

function nodeFilenameParameters(parameters: NodeDownloadContext['parameters']): string {
  if (!parameters) return '默认';

  const read = (aliases: readonly string[], pattern: RegExp): RegExpExecArray | undefined => {
    for (const alias of aliases) {
      if (!Object.hasOwn(parameters, alias)) continue;
      const value = parameters[alias];
      if (typeof value !== 'string' && typeof value !== 'number') continue;
      const match = pattern.exec(String(value).trim());
      if (match) return match;
    }
    return undefined;
  };

  const resolution = read(
    ['resolution', 'video_resolution', 'videoResolution', 'size', 'image_size', 'imageSize'],
    /^(?:([1-9]\d{1,3}p|[1-9]\d?k|uhd|fhd|hd|sd)|([1-9]\d{0,4})\s*[x×]\s*([1-9]\d{0,4}))$/i,
  );
  const ratio = read(
    ['aspectRatio', 'aspect_ratio', 'ratio'],
    /^(\d{1,4}(?:\.\d{1,4})?)\s*[:x×/]\s*(\d{1,4}(?:\.\d{1,4})?)$/i,
  );
  const duration = read(
    ['duration', 'seconds', 'durationSeconds', 'duration_seconds'],
    /^(\d{1,6}(?:\.\d{1,6})?)\s*(?:s|秒)?$/i,
  );
  const parts: string[] = [];
  if (resolution) {
    const preset = resolution[1]?.toLowerCase();
    parts.push(
      preset
        ? preset.endsWith('k')
          ? preset.toUpperCase()
          : preset
        : `${resolution[2]}x${resolution[3]}`,
    );
  } else {
    const width = read(['width'], /^[1-9]\d{0,4}$/)?.[0];
    const height = read(['height'], /^[1-9]\d{0,4}$/)?.[0];
    if (width && height) parts.push(`${width}x${height}`);
  }
  if (ratio && Number(ratio[1]) > 0 && Number(ratio[2]) > 0) {
    parts.push(`${Number(ratio[1])}x${Number(ratio[2])}`);
  }
  if (duration && Number(duration[1]) > 0) parts.push(`${Number(duration[1])}s`);
  return parts.join('-') || '默认';
}

/** 为浏览器下载文件名附带站点品牌、当前域名与下载时间，格式：LoveTV漫剧画布_域名_文件名_下载时间.后缀。 */
export function brandDownloadFilename(filename: string, host?: string): string {
  const clean = sanitizeDownloadFilename(filename, 'export');
  if (clean.startsWith('LoveTV漫剧画布_')) return clean;
  const extMatch = /(\.[a-z0-9]{1,8})$/i.exec(clean);
  const ext = extMatch?.[1] ?? '';
  const stem = ext ? clean.slice(0, -ext.length) : clean;
  const rawHost =
    host ??
    (typeof window !== 'undefined' && window.location?.host ? window.location.host.trim() : '');
  const safeHost = rawHost ? rawHost.replace(/[\\/:*?"<>|\s]+/g, '_') : '';
  const now = new Date();
  const stamp = [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, '0'),
    String(now.getDate()).padStart(2, '0'),
    '-',
    String(now.getHours()).padStart(2, '0'),
    String(now.getMinutes()).padStart(2, '0'),
  ].join('');
  const prefix = safeHost ? `LoveTV漫剧画布_${safeHost}_` : 'LoveTV漫剧画布_';
  const suffix = `_${stamp}${ext}`;
  const maxStemLength = Math.max(12, 180 - prefix.length - suffix.length);
  const safeStem = stem.slice(0, maxStemLength).trim() || 'export';
  return sanitizeDownloadFilename(`${prefix}${safeStem}${suffix}`, clean);
}

/** Reads a server-provided filename while ignoring path traversal and malformed values. */
export function filenameFromContentDisposition(
  header: string | null | undefined,
  fallback: string,
): string {
  if (!header) return fallback;
  const encoded = /filename\*=UTF-8''([^;]+)/i.exec(header)?.[1];
  if (encoded) {
    try {
      return sanitizeDownloadFilename(decodeURIComponent(encoded), fallback);
    } catch {
      // Fall through to the plain filename form.
    }
  }
  const plain =
    /filename\s*=\s*"([^"]+)"/i.exec(header)?.[1] ?? /filename\s*=\s*([^;]+)/i.exec(header)?.[1];
  return plain ? sanitizeDownloadFilename(plain.trim(), fallback) : fallback;
}

async function readExportError(response: Response): Promise<string> {
  const body = await response.text().catch(() => '');
  if (!body.trim()) return '';
  try {
    const payload = JSON.parse(body) as { error?: unknown; message?: unknown };
    const message =
      typeof payload.error === 'string'
        ? payload.error
        : typeof payload.message === 'string'
          ? payload.message
          : '';
    if (message) return message;
  } catch {
    // Some gateways return plain text errors; use that text below.
  }
  return body.trim().slice(0, 500);
}
