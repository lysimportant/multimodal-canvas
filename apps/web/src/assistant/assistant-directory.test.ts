import { describe, expect, it, vi } from 'vitest';
import { applyDirectoryChange, type DirectoryChange } from './assistant-directory';

type Entry = FileSystemFileHandle | FileSystemDirectoryHandle;

const missing = () => new DOMException('fixture entry is missing', 'NotFoundError');
const wrongKind = () => new DOMException('fixture entry type mismatch', 'TypeMismatchError');
const signal = () => new AbortController().signal;

function textFile(initial = '', onCommit?: () => void) {
  const encoder = new TextEncoder();
  let bytes: Uint8Array = encoder.encode(initial);
  let lastModified = 1;
  let pending: Uint8Array | undefined;
  const close = vi.fn(async () => {
    if (pending) bytes = pending;
    pending = undefined;
    lastModified += 1;
    onCommit?.();
  });
  const abort = vi.fn(async () => {
    pending = undefined;
  });
  const handle = {
    kind: 'file',
    async getFile() {
      return { size: bytes.length, lastModified, arrayBuffer: async () => bytes.slice().buffer };
    },
    async isSameEntry(other: FileSystemHandle) {
      return other === handle;
    },
    async createWritable() {
      return {
        async write(value: Uint8Array) {
          pending = value;
        },
        close,
        abort,
      };
    },
  } as unknown as FileSystemFileHandle;
  return {
    handle,
    close,
    abort,
    text: () => new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes),
  };
}

function directory(initial: Record<string, Entry> = {}, createText = () => textFile()) {
  const current = new Map<string, Entry>(Object.entries(initial));
  const requestPermission = vi.fn(async (): Promise<PermissionState> => 'granted');
  const removeEntry = vi.fn(async (name: string, options?: FileSystemRemoveOptions) => {
    const entry = current.get(name);
    if (!entry) throw missing();
    if (entry.kind === 'directory') {
      const entries = (
        entry as FileSystemDirectoryHandle & {
          entries(): AsyncIterableIterator<[string, Entry]>;
        }
      ).entries();
      if (!(await entries.next()).done || options?.recursive !== false) {
        throw new DOMException('fixture directory is not empty', 'InvalidModificationError');
      }
    }
    current.delete(name);
  });
  const handle = {
    kind: 'directory',
    requestPermission,
    removeEntry,
    async *entries() {
      yield* current;
    },
    async isSameEntry(other: FileSystemHandle) {
      return other === handle;
    },
    async getFileHandle(name: string, options?: FileSystemGetFileOptions) {
      const entry = current.get(name);
      if (entry?.kind === 'file') return entry;
      if (entry) throw wrongKind();
      if (!options?.create) throw missing();
      const file = createText().handle;
      current.set(name, file);
      return file;
    },
    async getDirectoryHandle(name: string, options?: FileSystemGetDirectoryOptions) {
      const entry = current.get(name);
      if (entry?.kind === 'directory') return entry;
      if (entry) throw wrongKind();
      if (!options?.create) throw missing();
      const folder = directory().handle;
      current.set(name, folder);
      return folder;
    },
  } as unknown as FileSystemDirectoryHandle;
  return { handle, current, removeEntry, requestPermission };
}

const originalText = '\uFEFF场景 🎬';
const renameText: DirectoryChange = {
  action: 'rename',
  path: 'first.md',
  kind: 'file',
  to: 'second.md',
  original: { path: 'first.md', content: originalText },
};

describe('assistant directory changes', () => {
  it('validates root boundaries, same-parent renames, protected names and original text before requesting access', async () => {
    const root = directory();
    const invalid: DirectoryChange[] = [
      { action: 'mkdir', path: '' },
      { action: 'mkdir', path: '../elsewhere' },
      { action: 'mkdir', path: 'project/credentials' },
      { action: 'delete', path: 'nested/Agents.MD', kind: 'file' },
      {
        action: 'delete',
        path: 'draft.md',
        kind: 'file',
        original: { path: 'draft.md', content: null },
      },
      { action: 'rename', path: 'old', to: 'other/new', kind: 'directory' },
      { ...renameText, to: 'AGENTS.md' },
    ];
    for (const change of invalid) {
      await expect(applyDirectoryChange(root.handle, change, signal())).rejects.toThrow();
    }
    expect(root.requestPermission).not.toHaveBeenCalled();
  });

  it('requests write access before creating a child and preserves an existing name', async () => {
    const base = directory({ 'draft.md': textFile('existing').handle });
    const root = directory({ scenes: base.handle });
    root.requestPermission.mockResolvedValueOnce('denied');
    await expect(
      applyDirectoryChange(root.handle, { action: 'mkdir', path: 'scenes/day' }, signal()),
    ).rejects.toThrow('写入权限');
    expect(base.current.has('day')).toBe(false);
    await applyDirectoryChange(root.handle, { action: 'mkdir', path: 'scenes/day' }, signal());
    expect(root.requestPermission).toHaveBeenLastCalledWith({ mode: 'readwrite' });
    const created = base.current.get('day');
    expect(created?.kind).toBe('directory');
    for (const path of ['scenes/day', 'scenes/draft.md']) {
      await expect(
        applyDirectoryChange(root.handle, { action: 'mkdir', path }, signal()),
      ).rejects.toThrow('目标名称已存在');
    }
    expect(base.current.get('day')).toBe(created);
  });

  it('deletes only an unchanged file or empty directory and always requests nonrecursive removal', async () => {
    const source = textFile('unchanged').handle;
    const root = directory({
      'first.md': source,
      empty: directory().handle,
      full: directory({ 'sample.md': textFile().handle }).handle,
    });
    const change: DirectoryChange = {
      action: 'delete',
      path: 'first.md',
      kind: 'file',
      original: { path: 'first.md', content: 'stale' },
    };
    await expect(applyDirectoryChange(root.handle, change, signal())).rejects.toThrow(
      '原项已发生变化',
    );
    await expect(
      applyDirectoryChange(
        root.handle,
        { action: 'delete', path: 'full', kind: 'directory' },
        signal(),
      ),
    ).rejects.toThrow('空目录');
    expect(root.removeEntry).not.toHaveBeenCalled();
    await applyDirectoryChange(
      root.handle,
      { ...change, original: { path: 'first.md', content: 'unchanged' } },
      signal(),
    );
    await applyDirectoryChange(
      root.handle,
      { action: 'delete', path: 'empty', kind: 'directory' },
      signal(),
    );
    expect(root.removeEntry.mock.calls).toEqual([
      ['first.md', { recursive: false }],
      ['empty', { recursive: false }],
    ]);
    expect([...root.current.keys()]).toEqual(['full']);
  });

  it('uses native move for a nonempty directory and rejects protected descendants', async () => {
    const source = directory({ 'scene.md': textFile('draft').handle });
    const root = directory({ before: source.handle });
    const move = vi.fn(async (name: string) => {
      root.current.delete('before');
      root.current.set(name, source.handle);
    });
    Object.assign(source.handle, { move });
    const change = { action: 'rename', path: 'before', to: 'after', kind: 'directory' } as const;
    source.current.set('AGENTS.md', textFile().handle);
    await expect(applyDirectoryChange(root.handle, change, signal())).rejects.toThrow('受保护');
    expect(move).not.toHaveBeenCalled();
    source.current.delete('AGENTS.md');
    await applyDirectoryChange(root.handle, change, signal());
    expect(move).toHaveBeenCalledWith('after');
    expect(root.current.get('after')).toBe(source.handle);
    expect(root.removeEntry).not.toHaveBeenCalled();
  });

  it('copies safe text when native move is unsupported and copies only empty directories', async () => {
    const file = textFile(originalText);
    const copy = textFile();
    Object.assign(file.handle, {
      move: vi.fn(async () => {
        throw new DOMException('fixture unsupported move', 'NotSupportedError');
      }),
    });
    const root = directory(
      {
        'first.md': file.handle,
        empty: directory().handle,
        full: directory({ 'scene.md': textFile().handle }).handle,
      },
      () => copy,
    );
    await applyDirectoryChange(root.handle, renameText, signal());
    expect(copy.text()).toBe(originalText);
    expect(root.current.has('first.md')).toBe(false);
    expect(root.current.get('second.md')).toBe(copy.handle);
    await applyDirectoryChange(
      root.handle,
      { action: 'rename', path: 'empty', to: 'renamed', kind: 'directory' },
      signal(),
    );
    expect(root.current.get('renamed')?.kind).toBe('directory');
    await expect(
      applyDirectoryChange(
        root.handle,
        { action: 'rename', path: 'full', to: 'other', kind: 'directory' },
        signal(),
      ),
    ).rejects.toThrow('空目录');
    expect(root.current.has('other')).toBe(false);
  });

  it('preserves the original when the destination changes or cancellation arrives during copy', async () => {
    const source = textFile(originalText);
    const controller = new AbortController();
    const copy = textFile('', () => controller.abort());
    const root = directory({ 'first.md': source.handle }, () => copy);
    await expect(
      applyDirectoryChange(root.handle, renameText, controller.signal),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(root.removeEntry).not.toHaveBeenCalled();
    expect(root.current.get('first.md')).toBe(source.handle);
    expect(root.current.get('second.md')).toBe(copy.handle);

    const external = textFile('unrelated');
    const conflicting = directory({ 'first.md': source.handle }, () => external);
    await expect(applyDirectoryChange(conflicting.handle, renameText, signal())).rejects.toThrow(
      '目标名称已存在',
    );
    expect(conflicting.current.get('first.md')).toBe(source.handle);
    expect(conflicting.current.get('second.md')).toBe(external.handle);
    expect(external.close).not.toHaveBeenCalled();
    expect(conflicting.removeEntry).not.toHaveBeenCalled();
  });
});
