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
  mimeType?: string;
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

/** Resolves the browser save filename using node naming or site branding rules. */
export function resolveExportFilename(
  filename: string,
  mime: string,
  node?: NodeDownloadContext,
  fallbackMime?: string,
): string {
  return node
    ? nodeDownloadFilename(filename, mime, node, fallbackMime)
    : brandDownloadFilename(sanitizeDownloadFilename(filename, 'export'));
}

/** Triggers a native browser download for a signed attachment URL without loading bytes into JS. */
export function triggerBrowserDownloadUrl(
  url: string,
  filename: string,
  environment: DownloadEnvironment = {},
): void {
  const documentRef =
    environment.documentRef ?? (typeof document !== 'undefined' ? document : undefined);
  if (!documentRef) throw new Error('当前环境不支持文件下载');
  const anchor = documentRef.createElement('a');
  anchor.href = url;
  anchor.download = sanitizeDownloadFilename(filename, 'download');
  anchor.rel = 'noopener';
  anchor.style.display = 'none';
  const parent = documentRef.body ?? documentRef.documentElement;
  if (!parent) throw new Error('当前文档不支持文件下载');
  parent.appendChild(anchor);
  anchor.click();
  anchor.remove();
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
    triggerBrowserDownloadUrl(
      objectUrl,
      resolveExportFilename(
        download.filename,
        download.blob.type,
        download.node,
        download.mimeType,
      ),
      { documentRef },
    );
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
  ['video/mpeg', ['mpeg', 'mpg']],
  ['audio/aac', ['aac']],
  ['audio/x-aac', ['aac']],
  ['audio/mp4', ['m4a', 'mp4']],
  ['audio/x-m4a', ['m4a', 'mp4']],
  ['audio/mpeg', ['mp3']],
  ['audio/mp3', ['mp3']],
  ['audio/ogg', ['ogg', 'oga', 'opus']],
  ['audio/opus', ['opus', 'ogg', 'oga']],
  ['audio/wav', ['wav']],
  ['audio/wave', ['wav']],
  ['audio/vnd.wave', ['wav']],
  ['audio/webm', ['webm']],
  ['audio/x-wav', ['wav']],
  ['audio/flac', ['flac']],
  ['audio/x-flac', ['flac']],
  ['text/plain', ['txt', 'md', 'markdown', 'csv', 'tsv', 'log', 'srt', 'vtt']],
  ['text/markdown', ['md', 'markdown']],
  ['text/x-markdown', ['md', 'markdown']],
  ['text/csv', ['csv']],
  ['text/tab-separated-values', ['tsv']],
  ['text/html', ['html', 'htm']],
  ['text/vtt', ['vtt']],
  ['application/json', ['json']],
  ['application/ogg', ['ogg', 'oga', 'opus']],
  ['application/pdf', ['pdf']],
  ['application/zip', ['zip']],
]);

const knownExtensions = new Set(['bin', ...Array.from(extensionsByMime.values()).flat()]);
const fileExtension = /\.([a-z\d]{1,10})$/i;
const windowsReservedName =
  /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i;
const nodeFilenameMaxBytes = 180;
const filenameEncoder = new TextEncoder();

/** 按当前节点名生成文件名，响应 MIME 优先于素材元数据及附件后缀。 */
export function nodeDownloadFilename(
  filename: string,
  mime: string,
  node: NodeDownloadContext,
  fallbackMime?: string,
): string {
  const label = node.label
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/[\ud800-\udfff]/gu, '')
    .replace(/\s+/g, ' ')
    .replace(/^[ .]+|[ .]+$/g, '');
  const labelSuffix = fileExtension.exec(label);
  const originalExtension = fileExtension.exec(filename.trim())?.[1];
  const compatibleExtensions = extensionsByMime.get(mime.split(';')[0]!.trim().toLowerCase()) ??
    extensionsByMime.get(fallbackMime?.split(';')[0]?.trim().toLowerCase() ?? '') ?? [
      originalExtension?.toLowerCase() ?? 'bin',
    ];
  const labelExtension = labelSuffix?.[1] ?? '';
  const extension =
    [labelExtension, originalExtension].find(
      (candidate) => candidate && compatibleExtensions.includes(candidate.toLowerCase()),
    ) ??
    compatibleExtensions[0] ??
    'bin';
  const stem =
    labelSuffix &&
    (labelExtension === extension || knownExtensions.has(labelExtension.toLowerCase()))
      ? label.slice(0, labelSuffix.index)
      : label;
  const availableBytes = nodeFilenameMaxBytes - extension.length - 1;
  const cleanStem = truncateFilenamePart(stem, availableBytes) || '节点';
  const safeStem = windowsReservedName.test(cleanStem)
    ? `_${truncateFilenamePart(cleanStem, availableBytes - 1)}`
    : cleanStem;
  return `${safeStem}.${extension}`;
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
