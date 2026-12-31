import {
  ASSISTANT_FILE_BYTES,
  assistantFilePathSchema,
  assistantFileTextSchema,
  assistantWorkspaceSchema,
  isAssistantPathSegment,
  type AssistantWorkspaceFile,
} from '@multimodal-canvas/domain';

type AssistantDirectoryEntry = { path: string; kind: 'file' | 'directory' };

type BrowserDirectoryHandle = FileSystemDirectoryHandle & {
  entries(): AsyncIterableIterator<[string, FileSystemHandle]>;
  requestPermission?(options: { mode: 'readwrite' }): Promise<PermissionState>;
};

const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export async function pickAssistantDirectory(): Promise<FileSystemDirectoryHandle> {
  const browser = globalThis as typeof globalThis & {
    showDirectoryPicker?(options: { mode: 'read' }): Promise<FileSystemDirectoryHandle>;
  };
  if (!browser.showDirectoryPicker) {
    throw new Error('当前浏览器不支持选择本地目录，请使用支持目录访问的安全页面。');
  }
  return browser.showDirectoryPicker({ mode: 'read' });
}

function isAssistantDirectoryPath(path: string): boolean {
  // Use a shortest supported filename so listings can lead to an eligible file.
  return path === '' || assistantFilePathSchema.safeParse(`${path}/a.go`).success;
}

async function resolveDirectory(
  root: FileSystemDirectoryHandle,
  parts: readonly string[],
): Promise<FileSystemDirectoryHandle> {
  let handle = root;
  for (const part of parts) {
    handle = await handle.getDirectoryHandle(part);
  }
  return handle;
}

export async function listAssistantDirectory(
  root: FileSystemDirectoryHandle,
  directory: string,
): Promise<AssistantDirectoryEntry[]> {
  if (!isAssistantDirectoryPath(directory)) {
    throw new Error('请选择已授权目录内的相对路径。');
  }
  const folder = (await resolveDirectory(
    root,
    directory === '' ? [] : directory.split('/'),
  )) as BrowserDirectoryHandle;
  const entries: AssistantDirectoryEntry[] = [];
  for await (const [name, entry] of folder.entries()) {
    if (!isAssistantPathSegment(name)) continue;
    const path = directory === '' ? name : `${directory}/${name}`;
    if (entry.kind === 'directory' && isAssistantDirectoryPath(path)) {
      entries.push({ path, kind: 'directory' });
    } else if (entry.kind === 'file' && assistantFilePathSchema.safeParse(path).success) {
      entries.push({ path, kind: 'file' });
    }
  }
  return entries.sort(
    (left, right) =>
      Number(left.kind === 'file') - Number(right.kind === 'file') ||
      left.path.localeCompare(right.path),
  );
}

async function readFileSnapshot(handle: FileSystemFileHandle) {
  const file = await handle.getFile();
  if (file.size > ASSISTANT_FILE_BYTES) {
    throw new Error('文件超过 64 KB 上限。');
  }
  return {
    content: assistantFileTextSchema.parse(utf8Decoder.decode(await file.arrayBuffer())),
    lastModified: file.lastModified,
  };
}

function isMissingFile(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'NotFoundError';
}

export async function readAssistantFile(
  root: FileSystemDirectoryHandle,
  path: string,
): Promise<AssistantWorkspaceFile> {
  const parts = assistantFilePathSchema.parse(path).split('/');
  const name = parts.pop()!;
  try {
    const parent = await resolveDirectory(root, parts);
    const handle = await parent.getFileHandle(name);
    return { path, content: (await readFileSnapshot(handle)).content };
  } catch (error) {
    if (!isMissingFile(error)) throw error;
    return { path, content: null };
  }
}

export async function writeAssistantFile(
  root: FileSystemDirectoryHandle,
  original: AssistantWorkspaceFile,
  content: string,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  const [{ path, content: originalContent }] = assistantWorkspaceSchema.parse([original]);
  const parts = path.split('/');
  const name = parts.pop()!;
  if (name.toLowerCase() === 'agents.md') {
    throw new Error('AGENTS.md 仅供读取。');
  }
  const bytes = new TextEncoder().encode(assistantFileTextSchema.parse(content));
  if (utf8Decoder.decode(bytes) !== content) {
    throw new Error('文件内容无法完整保存为 UTF-8。');
  }
  const permission = await (root as BrowserDirectoryHandle).requestPermission?.({
    mode: 'readwrite',
  });
  signal.throwIfAborted();
  if (permission !== 'granted') {
    throw new Error('未获得此目录的写入权限。');
  }

  const parent = await resolveDirectory(root, parts);
  let handle = await parent.getFileHandle(name).catch((error: unknown) => {
    if (!isMissingFile(error)) throw error;
    return null;
  });
  const conflict = new Error('文件已发生变化，请重新读取后再应用。');
  if ((handle === null) !== (originalContent === null)) throw conflict;
  signal.throwIfAborted();
  // The browser can open an existing file even with create: true. Recheck
  // the returned entry before writing and check the snapshot again before close.
  handle ??= await parent.getFileHandle(name, { create: true });
  const before = await readFileSnapshot(handle);
  if (before.content !== (originalContent ?? '')) throw conflict;

  signal.throwIfAborted();
  const options: FileSystemCreateWritableOptions & { mode: 'exclusive' } = {
    mode: 'exclusive',
  };
  const writable = await handle.createWritable(options);
  try {
    signal.throwIfAborted();
    await writable.write(bytes);
    signal.throwIfAborted();
    const currentHandle = await parent.getFileHandle(name);
    if (!(await handle.isSameEntry(currentHandle))) throw conflict;
    const current = await readFileSnapshot(currentHandle);
    if (current.content !== before.content || current.lastModified !== before.lastModified) {
      throw conflict;
    }
    signal.throwIfAborted();
    await writable.close();
  } catch (error) {
    await writable.abort().catch(() => {});
    throw error;
  }

  if ((await readAssistantFile(root, path)).content !== content) {
    throw new Error('文件写入后的内容核对失败。');
  }
}
