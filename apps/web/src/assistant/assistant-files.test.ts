import { afterEach, describe, expect, it, vi } from 'vitest';
import { ASSISTANT_FILE_BYTES } from '@multimodal-canvas/domain';
import { collectExecutorFiles, connectExecutor } from './assistant-executor';
import { webcrypto } from 'node:crypto';
import {
  listAssistantDirectory,
  pickAssistantDirectory,
  readAssistantFile,
  writeAssistantFile,
} from './assistant-files';

function fixtureFile(
  initial: string | Uint8Array,
  hooks: { onWrite?: () => void; onClose?: () => void } = {},
) {
  const encoder = new TextEncoder();
  let bytes = typeof initial === 'string' ? encoder.encode(initial) : initial;
  let lastModified = 1;
  let pending: Uint8Array | undefined;
  const write = vi.fn(async (next: Uint8Array) => {
    pending = next;
    hooks.onWrite?.();
  });
  const close = vi.fn(async () => {
    if (pending) bytes = pending;
    lastModified += 1;
    hooks.onClose?.();
  });
  const abort = vi.fn(async () => {
    pending = undefined;
  });
  const createWritable = vi.fn(async () => ({ write, close, abort }));
  const handle: FileSystemFileHandle = {
    kind: 'file',
    getFile: async () => ({
      size: bytes.length,
      lastModified,
      arrayBuffer: async () => bytes.slice().buffer,
    }),
    isSameEntry: async (other: FileSystemHandle) => handle === other,
    createWritable,
  } as unknown as FileSystemFileHandle;
  return {
    handle,
    createWritable,
    write,
    close,
    abort,
    update(text: string) {
      bytes = encoder.encode(text);
      lastModified += 1;
    },
  };
}

function fixtureDirectory(initial: Record<string, FileSystemHandle> = {}) {
  const children = new Map(Object.entries(initial));
  const getFileHandle = vi.fn(async (name: string, options?: FileSystemGetFileOptions) => {
    const entry = children.get(name);
    if (entry?.kind === 'file') return entry;
    if (entry) throw new DOMException('Fixture entry is a directory.', 'TypeMismatchError');
    if (!options?.create) throw new DOMException('Fixture file is missing.', 'NotFoundError');
    const file = fixtureFile('').handle;
    children.set(name, file);
    return file;
  });
  const getDirectoryHandle = vi.fn(async (name: string) => {
    const entry = children.get(name);
    if (entry?.kind === 'directory') return entry;
    if (entry) throw new DOMException('Fixture entry is a file.', 'TypeMismatchError');
    throw new DOMException('Fixture directory is missing.', 'NotFoundError');
  });
  const requestPermission = vi.fn<() => Promise<PermissionState>>(async () => 'granted');
  const root = {
    kind: 'directory',
    getFileHandle,
    getDirectoryHandle,
    async *entries() {
      yield* children;
    },
    requestPermission,
  } as unknown as FileSystemDirectoryHandle;
  return { root, getFileHandle, getDirectoryHandle, requestPermission };
}

afterEach(() => vi.unstubAllGlobals());

describe('local verification snapshots', () => {
  it('limits recursion to the active folder and excludes dependencies, private and binary names', async () => {
    const file = fixtureFile('export {}').handle;
    const nested = fixtureDirectory({ 'a.js': file }).root;
    const project = fixtureDirectory({
      src: nested,
      '.git': nested,
      node_modules: nested,
      dist: nested,
      'password.json': file,
      'package.json': fixtureFile('{}').handle,
      'media.png': file,
    });
    const { root } = fixtureDirectory({ 'private.txt': file, example: project.root });
    await expect(
      collectExecutorFiles(root, 'example', new AbortController().signal),
    ).resolves.toEqual([
      { path: 'package.json', content: '{}' },
      { path: 'src/a.js', content: 'export {}' },
    ]);
    expect(project.getDirectoryHandle).toHaveBeenCalledTimes(1);
    expect(project.getFileHandle).toHaveBeenCalledTimes(1);
  });

  it('stops on unsafe or oversized content and aborts before fetching files', async () => {
    for (const content of [
      new Uint8Array([255]),
      'x'.repeat(256 * 1024 + 1),
      'api_key = "synthetic_example"',
    ]) {
      const { root, getFileHandle } = fixtureDirectory({ 'a.js': fixtureFile(content).handle });
      await expect(collectExecutorFiles(root, '', AbortSignal.abort())).rejects.toMatchObject({
        name: 'AbortError',
      });
      expect(getFileHandle).not.toHaveBeenCalled();
      await expect(collectExecutorFiles(root, '', new AbortController().signal)).rejects.toThrow();
    }
  });

  it('runs only once per snapshot, refuses mismatched responses and invalidates a disconnected session', async () => {
    vi.stubGlobal('crypto', webcrypto);
    const { root } = fixtureDirectory({ 'a.js': fixtureFile('1 + 2').handle });
    const signal = new AbortController().signal;
    const fetchLocal = vi.fn(async (url: string) => ({
      ok: true,
      json: async () =>
        url.endsWith('/connect')
          ? { token: 'fixture', expiresAt: Date.now() + 10000 }
          : {
              task: 'node --test',
              exitCode: 1,
              output: 'error',
              timedOut: false,
              truncated: false,
              durationMs: 2,
            },
    }));
    vi.stubGlobal('fetch', fetchLocal);
    const session = await connectExecutor(signal);
    const seen = new Set<string>();
    await expect(session.run('node --test', root, '', signal, seen)).resolves.toMatchObject({
      exitCode: 1,
    });
    await expect(session.run('node --test', root, '', signal, seen)).rejects.toThrow('重复');
    expect(fetchLocal).toHaveBeenCalledTimes(2);
    await expect(session.run('npm test', root, '', signal, seen)).rejects.toThrow('不匹配');
    session.disconnect();
    await expect(session.run('npm test', root, '', signal, seen)).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(fetchLocal).toHaveBeenCalledTimes(4);
  });
});

describe('assistant file access', () => {
  it('picks a directory with read permission and reports unsupported browsers', async () => {
    const { root } = fixtureDirectory();
    const pick = vi.fn(async () => root);
    vi.stubGlobal('showDirectoryPicker', pick);
    await expect(pickAssistantDirectory()).resolves.toBe(root);
    expect(pick).toHaveBeenCalledWith({ mode: 'read' });

    vi.stubGlobal('showDirectoryPicker', undefined);
    await expect(pickAssistantDirectory()).rejects.toThrow('不支持选择本地目录');
  });

  it('lists one level and filters unsupported files and directories', async () => {
    const text = fixtureFile('').handle;
    const nested = fixtureDirectory({ 'scene.md': text }).root;
    const { root, getDirectoryHandle } = fixtureDirectory({
      'script.txt': text,
      'AGENTS.md': text,
      'sample.png': text,
      '.env': text,
      node_modules: nested,
      drafts: nested,
    });
    await expect(listAssistantDirectory(root, '')).resolves.toEqual([
      { path: 'drafts', kind: 'directory' },
      { path: 'AGENTS.md', kind: 'file' },
      { path: 'script.txt', kind: 'file' },
    ]);
    expect(getDirectoryHandle).not.toHaveBeenCalled();

    await expect(listAssistantDirectory(root, 'drafts')).resolves.toEqual([
      { path: 'drafts/scene.md', kind: 'file' },
    ]);
    await expect(listAssistantDirectory(root, '../drafts')).rejects.toThrow('相对路径');
    expect(getDirectoryHandle.mock.calls).toEqual([['drafts']]);
  });

  it('preserves Unicode and distinguishes empty files from missing files', async () => {
    const { root } = fixtureDirectory({
      'scene.md': fixtureFile('\uFEFF场景 🎬').handle,
      'empty.txt': fixtureFile('').handle,
      'drafts.md': fixtureDirectory().root,
    });
    await expect(readAssistantFile(root, 'scene.md')).resolves.toEqual({
      path: 'scene.md',
      content: '\uFEFF场景 🎬',
    });
    await expect(readAssistantFile(root, 'empty.txt')).resolves.toEqual({
      path: 'empty.txt',
      content: '',
    });
    await expect(readAssistantFile(root, 'missing.txt')).resolves.toEqual({
      path: 'missing.txt',
      content: null,
    });
    await expect(readAssistantFile(root, 'drafts.md')).rejects.toMatchObject({
      name: 'TypeMismatchError',
    });
  });

  it('rejects out-of-scope paths and invalid, binary or oversized text', async () => {
    const { root, getFileHandle } = fixtureDirectory({
      'invalid.txt': fixtureFile(new Uint8Array([0xc0, 0xaf])).handle,
      'binary.txt': fixtureFile('one\0two').handle,
      'large.txt': fixtureFile(new Uint8Array(ASSISTANT_FILE_BYTES + 1)).handle,
    });
    await expect(readAssistantFile(root, '../scene.md')).rejects.toThrow('支持的文本文件');
    expect(getFileHandle).not.toHaveBeenCalled();
    await expect(readAssistantFile(root, 'invalid.txt')).rejects.toThrow();
    await expect(readAssistantFile(root, 'binary.txt')).rejects.toThrow('UTF-8 文本');
    await expect(readAssistantFile(root, 'large.txt')).rejects.toThrow('64 KB');
  });

  it('requests write access and applies an unchanged snapshot or a missing file', async () => {
    const file = fixtureFile('before');
    const { root, getFileHandle, requestPermission } = fixtureDirectory({
      'scene.md': file.handle,
    });
    const { signal } = new AbortController();
    await writeAssistantFile(root, { path: 'scene.md', content: 'before' }, '场景', signal);
    expect(requestPermission).toHaveBeenCalledWith({ mode: 'readwrite' });
    expect(file.createWritable).toHaveBeenCalledWith({ mode: 'exclusive' });
    expect(file.close).toHaveBeenCalledOnce();
    await expect(readAssistantFile(root, 'scene.md')).resolves.toMatchObject({ content: '场景' });

    await writeAssistantFile(root, { path: 'new.md', content: null }, '', signal);
    expect(getFileHandle).toHaveBeenCalledWith('new.md', { create: true });
    await expect(readAssistantFile(root, 'new.md')).resolves.toMatchObject({ content: '' });
  });

  it('rejects protected files, denied permissions, stale snapshots and existing targets', async () => {
    const file = fixtureFile('');
    const { root, getFileHandle, requestPermission } = fixtureDirectory({
      'scene.md': file.handle,
    });
    const { signal } = new AbortController();
    await expect(
      writeAssistantFile(root, { path: 'nested/agents.MD', content: null }, 'edit', signal),
    ).rejects.toThrow('仅供读取');
    expect(requestPermission).not.toHaveBeenCalled();

    requestPermission.mockResolvedValueOnce('denied');
    await expect(
      writeAssistantFile(root, { path: 'scene.md', content: '' }, 'edit', signal),
    ).rejects.toThrow('写入权限');
    expect(getFileHandle).not.toHaveBeenCalled();

    await expect(
      writeAssistantFile(root, { path: 'scene.md', content: 'stale' }, 'edit', signal),
    ).rejects.toThrow('已发生变化');
    await expect(
      writeAssistantFile(root, { path: 'scene.md', content: null }, 'edit', signal),
    ).rejects.toThrow('已发生变化');
    expect(file.createWritable).not.toHaveBeenCalled();
    expect(getFileHandle.mock.calls).toEqual([['scene.md'], ['scene.md']]);
  });

  it('leaves the file untouched when aborted before or during the write', async () => {
    const controller = new AbortController();
    const file = fixtureFile('before', { onWrite: () => controller.abort() });
    const { root, requestPermission } = fixtureDirectory({ 'scene.md': file.handle });
    const original = { path: 'scene.md', content: 'before' };

    await expect(
      writeAssistantFile(root, original, 'edit', AbortSignal.abort()),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(requestPermission).not.toHaveBeenCalled();
    await expect(
      writeAssistantFile(root, original, 'edit', controller.signal),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(file.abort).toHaveBeenCalledOnce();
    expect(file.close).not.toHaveBeenCalled();
    await expect(readAssistantFile(root, 'scene.md')).resolves.toEqual(original);
  });

  it('discards the uncommitted write if the target changes while writing', async () => {
    const file = fixtureFile('before', { onWrite: () => file.update('external change') });
    const { root } = fixtureDirectory({ 'scene.md': file.handle });
    await expect(
      writeAssistantFile(
        root,
        { path: 'scene.md', content: 'before' },
        'edit',
        new AbortController().signal,
      ),
    ).rejects.toThrow('已发生变化');
    expect(file.abort).toHaveBeenCalledOnce();
    expect(file.close).not.toHaveBeenCalled();
    await expect(readAssistantFile(root, 'scene.md')).resolves.toMatchObject({
      content: 'external change',
    });
  });

  it('reports an unsuccessful post-write readback', async () => {
    const file = fixtureFile('before', { onClose: () => file.update('external change') });
    const { root } = fixtureDirectory({ 'scene.md': file.handle });
    await expect(
      writeAssistantFile(
        root,
        { path: 'scene.md', content: 'before' },
        'edit',
        new AbortController().signal,
      ),
    ).rejects.toThrow('写入后的内容核对失败');
    expect(file.close).toHaveBeenCalledOnce();
  });
});
