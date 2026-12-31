import {
  ASSISTANT_FILE_BYTES,
  assistantFilePathSchema,
  assistantFileTextSchema,
  assistantWorkspaceSchema,
  isAssistantPathSegment,
  type AssistantWorkspaceFile,
} from '@multimodal-canvas/domain';

export type DirectoryChange =
  | { action: 'mkdir'; path: string }
  | {
      action: 'delete' | 'rename';
      path: string;
      kind: 'file' | 'directory';
      to?: string;
      original?: AssistantWorkspaceFile;
    };

type Entry = FileSystemFileHandle | FileSystemDirectoryHandle;
type BrowserDirectory = FileSystemDirectoryHandle & {
  entries(): AsyncIterableIterator<[string, Entry]>;
  requestPermission?(options: { mode: 'readwrite' }): Promise<PermissionState>;
};
type MovableEntry = Entry & { move?(name: string): Promise<void> };
type TextSnapshot = { content: string; lastModified: number };

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const activeRoots = new WeakSet<FileSystemDirectoryHandle>();
const protectedName = (name: string) => name.toLowerCase() === 'agents.md';
const canonicalName = (name: string) => name.normalize('NFC').toLowerCase();
const isDomError = (error: unknown, name: string) =>
  error instanceof DOMException && error.name === name;
const sourceChanged = () => new Error('原项已发生变化，请刷新目录并重新核对。');
const targetChanged = () => new Error('目标名称已存在或目标已变化，请刷新目录。');

function parsePath(path: string, kind: Entry['kind']): string[] {
  // Validate folders with the same depth and name rules as directory listing.
  const checked = kind === 'file' ? path : `${path}/a.go`;
  if (!assistantFilePathSchema.safeParse(checked).success) {
    throw new Error('请选择已授权目录内的相对路径，不能操作根目录。');
  }
  const parts = path.split('/');
  if (parts.some(protectedName)) throw new Error('AGENTS.md 仅供读取。');
  return parts;
}

async function resolveParent(
  root: FileSystemDirectoryHandle,
  parts: readonly string[],
  signal: AbortSignal,
): Promise<FileSystemDirectoryHandle> {
  let parent = root;
  for (const part of parts) {
    signal.throwIfAborted();
    parent = await parent.getDirectoryHandle(part);
  }
  return parent;
}

async function findEntry(parent: FileSystemDirectoryHandle, name: string): Promise<Entry | null> {
  try {
    return await parent.getFileHandle(name);
  } catch (error) {
    if (!isDomError(error, 'NotFoundError') && !isDomError(error, 'TypeMismatchError')) throw error;
  }
  try {
    return await parent.getDirectoryHandle(name);
  } catch (error) {
    if (isDomError(error, 'NotFoundError')) return null;
    throw error;
  }
}

async function isEmpty(
  directory: FileSystemDirectoryHandle,
  signal: AbortSignal,
): Promise<boolean> {
  signal.throwIfAborted();
  for await (const _entry of (directory as BrowserDirectory).entries()) {
    signal.throwIfAborted();
    return false;
  }
  return true;
}

async function assertMovableTree(
  directory: FileSystemDirectoryHandle,
  signal: AbortSignal,
): Promise<void> {
  const pending = [directory];
  while (pending.length) {
    signal.throwIfAborted();
    for await (const [name, entry] of (pending.pop()! as BrowserDirectory).entries()) {
      signal.throwIfAborted();
      if (protectedName(name) || !isAssistantPathSegment(name)) {
        throw new Error('目录包含受保护项目，不能改名。');
      }
      if (entry.kind === 'directory') pending.push(entry);
    }
  }
}

async function snapshot(handle: FileSystemFileHandle): Promise<TextSnapshot> {
  const file = await handle.getFile();
  if (file.size > ASSISTANT_FILE_BYTES) throw new Error('文件超过 64 KB 上限。');
  const content = assistantFileTextSchema.parse(decoder.decode(await file.arrayBuffer()));
  return { content, lastModified: file.lastModified };
}

async function assertSameSnapshot(
  handle: FileSystemFileHandle,
  original: TextSnapshot,
  onChange: () => Error,
): Promise<void> {
  const current = await snapshot(handle);
  if (current.content !== original.content || current.lastModified !== original.lastModified) {
    throw onChange();
  }
}

async function copyText(
  parent: FileSystemDirectoryHandle,
  targetName: string,
  content: string,
  ensureSource: () => Promise<void>,
  signal: AbortSignal,
): Promise<FileSystemFileHandle> {
  if (await findEntry(parent, targetName)) throw targetChanged();
  signal.throwIfAborted();
  const target = await parent.getFileHandle(targetName, { create: true });
  const initial = await snapshot(target);
  if (initial.content !== '') throw targetChanged();

  signal.throwIfAborted();
  const options: FileSystemCreateWritableOptions & { mode: 'exclusive' } = { mode: 'exclusive' };
  const writable = await target.createWritable(options);
  try {
    signal.throwIfAborted();
    await writable.write(new TextEncoder().encode(content));
    await ensureSource();
    const current = await parent.getFileHandle(targetName);
    if (!(await target.isSameEntry(current))) throw targetChanged();
    await assertSameSnapshot(current, initial, targetChanged);
    signal.throwIfAborted();
    await writable.close();
  } catch (error) {
    await writable.abort().catch(() => {});
    throw error;
  }
  return target;
}

export async function applyDirectoryChange(
  root: FileSystemDirectoryHandle,
  change: DirectoryChange,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  const kind = change.action === 'mkdir' ? 'directory' : change.kind;
  const parts = parsePath(change.path, kind);
  const name = parts.pop()!;
  let targetName: string | undefined;
  if (change.action === 'rename') {
    if (change.to === undefined) throw new Error('请输入新的名称。');
    const targetParts = parsePath(change.to, kind);
    targetName = targetParts.pop()!;
    if (targetParts.join('/') !== parts.join('/')) throw new Error('仅允许在同一目录内改名。');
    if (canonicalName(targetName) === canonicalName(name)) throw targetChanged();
  }
  let originalText: string | undefined;
  if (kind === 'file' && change.action !== 'mkdir') {
    const checked = assistantWorkspaceSchema.safeParse([change.original]);
    if (
      !checked.success ||
      checked.data[0].path !== change.path ||
      checked.data[0].content === null
    ) {
      throw new Error('请先读取并确认文件原文。');
    }
    originalText = checked.data[0].content;
  }

  if (activeRoots.has(root)) throw new Error('同一目录已有操作正在进行。');
  activeRoots.add(root);
  try {
    const permission = await (root as BrowserDirectory).requestPermission?.({ mode: 'readwrite' });
    signal.throwIfAborted();
    if (permission !== 'granted') throw new Error('未获得此目录的写入权限。');

    const parent = await resolveParent(root, parts, signal);
    const ensureParent = async () => {
      const current = await resolveParent(root, parts, signal);
      if (current !== parent && !(await parent.isSameEntry(current))) throw sourceChanged();
    };

    if (change.action === 'mkdir') {
      await ensureParent();
      if (await findEntry(parent, name)) throw targetChanged();
      signal.throwIfAborted();
      const created = await parent.getDirectoryHandle(name, { create: true });
      const current = await parent.getDirectoryHandle(name);
      if (!(await created.isSameEntry(current)) || !(await isEmpty(current, signal))) {
        throw new Error('新建目录后的核对失败，请刷新目录。');
      }
      return;
    }

    const source = await findEntry(parent, name);
    if (!source || source.kind !== kind) throw sourceChanged();
    const initial = source.kind === 'file' ? await snapshot(source) : undefined;
    if (initial && initial.content !== originalText) throw sourceChanged();
    const ensureSource = async (empty = false) => {
      await ensureParent();
      const current = await findEntry(parent, name);
      if (!current || current.kind !== kind || !(await source.isSameEntry(current))) {
        throw sourceChanged();
      }
      if (initial && current.kind === 'file')
        await assertSameSnapshot(current, initial, sourceChanged);
      if (empty && current.kind === 'directory' && !(await isEmpty(current, signal))) {
        throw new Error('仅支持删除空目录，或在浏览器支持原生操作时改名非空目录。');
      }
    };
    const removeSource = async (beforeRemove?: () => Promise<void>) => {
      await ensureSource(true);
      await beforeRemove?.();
      signal.throwIfAborted();
      await parent.removeEntry(name, { recursive: false });
      if (await findEntry(parent, name)) throw new Error('删除后的核对失败，请刷新目录。');
    };

    if (change.action === 'delete') {
      await removeSource();
      return;
    }
    if (targetName === undefined) throw new Error('无法验证改名目标。');

    const destination = targetName;
    const ensureDestinationFree = async () => {
      if (await findEntry(parent, destination)) throw targetChanged();
    };
    const verifyDestination = async (expected: Entry) => {
      const current = await findEntry(parent, destination);
      if (!current || current.kind !== kind || !(await expected.isSameEntry(current))) {
        throw targetChanged();
      }
      if (current.kind === 'file' && (await snapshot(current)).content !== originalText) {
        throw targetChanged();
      }
    };

    await ensureDestinationFree();
    const movable = source as MovableEntry;
    if (typeof movable.move === 'function') {
      if (source.kind === 'directory') await assertMovableTree(source, signal);
      await ensureSource();
      await ensureDestinationFree();
      signal.throwIfAborted();
      let moved = false;
      try {
        await movable.move(destination);
        moved = true;
      } catch (error) {
        if (!isDomError(error, 'NotSupportedError')) throw error;
      }
      if (moved) {
        await verifyDestination(source);
        if (await findEntry(parent, name)) throw new Error('改名后的原路径仍存在，请刷新目录。');
        return;
      }
    }

    await ensureSource(true);
    await ensureDestinationFree();
    signal.throwIfAborted();
    const copied =
      source.kind === 'file'
        ? await copyText(parent, destination, originalText!, ensureSource, signal)
        : await parent.getDirectoryHandle(destination, { create: true });
    const verifyCopy = async () => {
      await verifyDestination(copied);
      if (copied.kind === 'directory' && !(await isEmpty(copied, signal))) throw targetChanged();
    };

    // Keep the source and any unverified destination on failure. Deleting a
    // destination after a race could remove a file created by someone else.
    await removeSource(verifyCopy);
    await verifyCopy();
  } finally {
    activeRoots.delete(root);
  }
}
