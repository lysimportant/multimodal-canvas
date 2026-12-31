import { useLayoutEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowUp,
  Check,
  FilePlus2,
  FolderPlus,
  Pencil,
  Trash2,
  FileText,
  Folder,
  FolderOpen,
  Unplug,
  X,
} from 'lucide-react';
import {
  ASSISTANT_LOCAL_TASKS,
  type AssistantLocalTask,
  type AssistantLocalResult,
  assistantFilePathSchema,
  assistantWorkspaceSchema,
  assistantDirectorySchema,
  isAssistantDirectoryActionAllowed,
  type AssistantDirectoryAction,
  type AssistantDirectory,
  isAssistantPathSegment,
  type AssistantWorkspaceFile,
  type CanvasAssistantMode,
  type CanvasAssistantStreamEvent,
} from '@multimodal-canvas/domain';
import {
  listAssistantDirectory,
  pickAssistantDirectory,
  readAssistantFile,
  writeAssistantFile,
} from './assistant-files';
import './assistant-workspace.css';
import { applyDirectoryChange } from './assistant-directory';
import { useAssistantExecutor, resultSummary } from './AssistantExecutor';

export type WorkspaceContinuation = {
  files: AssistantWorkspaceFile[];
  round: number;
  results: AssistantLocalResult[];
  fingerprints: Set<string>;
  signal: AbortSignal;
};

type Proposal = {
  original: AssistantWorkspaceFile;
  content: string;
  operation?: AssistantDirectoryAction;
  kind?: 'file' | 'directory';
  request?: string;
};
const operationLabels = {
  mkdir: '新建文件夹',
  create: '新建文件',
  rename: '重命名',
  delete: '删除',
  read: '请求读取',
};
type DirectoryEntries = Awaited<ReturnType<typeof listAssistantDirectory>>;
const isRules = (path: string) => /(^|\/)AGENTS\.md$/i.test(path);
const basename = (path: string) => path.split('/').at(-1);

/** Scope changes invalidate outstanding pickers, reads, model responses and writes together. */
export function useAssistantWorkspace(
  scope: string,
  mode: CanvasAssistantMode,
  streaming: boolean,
  continueWithFile: (text: string, files: AssistantWorkspaceFile[]) => void,
) {
  const [root, setRoot] = useState<FileSystemDirectoryHandle>();
  const [directory, setDirectory] = useState('');
  const [entries, setEntries] = useState<DirectoryEntries>([]);
  const [files, setFiles] = useState<AssistantWorkspaceFile[]>([]);
  const [preview, setPreview] = useState<AssistantWorkspaceFile>();
  const [changes, setChanges] = useState<Proposal[]>([]);
  const [review, setReview] = useState<Proposal>();
  const [creating, setCreating] = useState(false);
  const [managed, setManaged] = useState(false);
  const [fullAccess, setFullAccess] = useState(false);
  const [naming, setNaming] = useState<'mkdir' | { path: string }>();
  const [editing, setEditing] = useState<string>();
  const [filename, setFilename] = useState('');
  const [open, setOpen] = useState(false);
  const [working, setBusy] = useState(false);
  const executor = useAssistantExecutor(
    root,
    directory,
    mode === 'agent' && fullAccess,
    working || streaming,
  );
  const busy = working || executor.busy;
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const lifetime = useRef(new AbortController());
  const locked = useRef(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLElement>(null);
  const wasOpen = useRef(false);

  useLayoutEffect(() => {
    if (open) dialog.current?.focus();
    else if (wasOpen.current) trigger.current?.focus();
    wasOpen.current = open;
  }, [open, preview, review]);

  function disconnect() {
    lifetime.current.abort();
    lifetime.current = new AbortController();
    locked.current = false;
    setRoot(undefined);
    setFiles([]);
    setChanges([]);
    setEntries([]);
    setPreview(undefined);
    setReview(undefined);
    setDirectory('');
    setBusy(false);
    setOpen(false);
    setNotice('');
    setError('');
    setCreating(false);
    setManaged(false);
    setFullAccess(false);
    setNaming(undefined);
    setEditing(undefined);
    setFilename('');
  }

  useLayoutEffect(() => {
    disconnect();
    return () => lifetime.current.abort();
  }, [scope]);

  useLayoutEffect(() => {
    if (mode !== 'agent' && fullAccess) {
      setFullAccess(false);
      setManaged(false);
      setFiles([]);
    }
  }, [mode, fullAccess]);

  function close() {
    setOpen(false);
    setPreview(undefined);
    setReview(undefined);
    setCreating(false);
    setNaming(undefined);
    setEditing(undefined);
  }

  async function perform(task: (signal: AbortSignal) => Promise<void>) {
    if (locked.current) return;
    const { signal } = lifetime.current;
    locked.current = true;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await task(signal);
    } catch (cause) {
      if (signal.aborted || (cause instanceof DOMException && cause.name === 'AbortError')) return;
      setError(
        cause instanceof Error && !(cause instanceof DOMException)
          ? cause.message
          : '无法访问文件，请检查目录权限。',
      );
      setOpen(true);
    } finally {
      if (!signal.aborted) {
        locked.current = false;
        setBusy(false);
      }
    }
  }

  function browse(path: string) {
    void perform(async (signal) => {
      const handle = root ?? (await pickAssistantDirectory());
      signal.throwIfAborted();
      const list = await listAssistantDirectory(handle, path);
      signal.throwIfAborted();
      setRoot(handle);
      if (directory !== path && !fullAccess) setManaged(false);
      setDirectory(path);
      setEntries(list);
      setCreating(false);
      setNaming(undefined);
      setOpen(true);
    });
  }

  function inspect(path: string, create = false) {
    if (!root) return;
    void perform(async (signal) => {
      if (
        !assistantFilePathSchema.safeParse(path).success ||
        (create && (!isAssistantPathSegment(filename) || isRules(path)))
      ) {
        throw new Error('文件名不受支持或属于受保护文件。');
      }
      const file = await readAssistantFile(root, path);
      signal.throwIfAborted();
      if (create && file.content !== null) throw new Error('该文件已存在，请从文件列表打开。');
      if (!create && file.content === null) throw new Error('文件已移走，请刷新目录。');
      setPreview(file);
      setCreating(false);
    });
  }

  function attach(file: AssistantWorkspaceFile) {
    const next = assistantWorkspaceSchema.safeParse([
      ...files.filter((f) => f.path !== file.path),
      file,
    ]);
    if (!next.success) {
      setError('每轮最多 8 个文件、合计 128 KB，路径不得重复。');
      return;
    }
    setFiles(next.data);
    setPreview(undefined);
    setError('');
  }

  function discard(change: Proposal) {
    setChanges((all) => all.filter((item) => item !== change));
    setReview(undefined);
    setError('');
  }

  async function describeChange(
    handle: FileSystemDirectoryHandle,
    manifest: AssistantDirectory,
    operation: AssistantDirectoryAction,
    request?: string,
  ): Promise<Proposal> {
    if (!isAssistantDirectoryActionAllowed(manifest, operation, mode)) {
      throw new Error('请检查名称、目录范围和目标是否已存在。');
    }
    const { path, action } = operation;
    const entry = manifest.entries.find((item) => item.path === path);
    const original =
      entry?.kind === 'file' ? await readAssistantFile(handle, path) : { path, content: null };
    if (entry?.kind === 'file' && original.content === null)
      throw new Error('原文件已移走，请刷新目录。');
    return { original, content: operation.content ?? '', operation, kind: entry?.kind, request };
  }

  function propose(operation: AssistantDirectoryAction) {
    if (!root || changes.length || busy) return;
    void perform(async (signal) => {
      const item = await describeChange(root, { path: directory, entries }, operation);
      signal.throwIfAborted();
      setChanges([item]);
      setReview(item);
      setNaming(undefined);
      setCreating(false);
    });
  }

  function toggleFullAccess() {
    if (!root || streaming || busy) return;
    if (fullAccess) {
      setFullAccess(false);
      setManaged(false);
      setFiles([]);
      setNotice('完全权限已关闭');
      return;
    }
    void perform(async (signal) => {
      const handle = root as FileSystemDirectoryHandle & {
        requestPermission(options: { mode: 'readwrite' }): Promise<PermissionState>;
      };
      if ((await handle.requestPermission({ mode: 'readwrite' })) !== 'granted')
        throw new Error('未获得浏览器读写授权。');
      signal.throwIfAborted();
      setManaged(true);
      setFullAccess(true);
      close();
    });
  }

  async function commitChange(change: Proposal, signal: AbortSignal) {
    if (!root || mode !== 'agent') throw new Error('当前目录只读。');
    const op = change.operation;
    if (!op || op.action === 'create') {
      await writeAssistantFile(root, change.original, change.content, signal);
    } else if (op.action === 'mkdir') {
      await applyDirectoryChange(root, { action: 'mkdir', path: op.path }, signal);
    } else if (change.kind && (op.action === 'delete' || op.action === 'rename')) {
      await applyDirectoryChange(
        root,
        {
          action: op.action,
          path: op.path,
          kind: change.kind,
          to: op.to,
          original: change.original,
        },
        signal,
      );
    } else throw new Error('操作不可用，请重新选择。');
    signal.throwIfAborted();
    setFiles((current) => current.filter((file) => file.path !== change.original.path));
    if (change.original.content === null || op) {
      const list = await listAssistantDirectory(root, directory).catch(() => undefined);
      if (list && !signal.aborted) setEntries(list);
    }
    return op && op.action !== 'create'
      ? '已' + operationLabels[op.action] + ' ' + (op.to ?? op.path)
      : '已写入并核对 ' + change.original.path;
  }

  function apply(change: Proposal) {
    if (!changes.includes(change) || streaming) return;
    void perform(async (signal) => {
      const result = await commitChange(change, signal);
      signal.throwIfAborted();
      discard(change);
      setNotice(result);
    });
  }

  // Collect proposals outside React and IndexedDB. Only a complete turn may offer a write.
  async function prepare(
    turnId: string,
    request: string,
    selected = files,
    chain?: WorkspaceContinuation,
  ) {
    if (!root || locked.current || streaming || (!selected.length && !managed)) return;
    if (changes.length && selected === files) {
      setOpen(true);
      setError('请先处理待审阅的操作。');
      return;
    }
    const pending: Proposal[] = [];
    const operations: AssistantDirectoryAction[] = [];
    const connection = mode === 'agent' && fullAccess && managed ? executor.connection : undefined;
    const round = chain?.round ?? 0;
    const results = chain?.results ?? [];
    const fingerprints = chain?.fingerprints ?? new Set<string>();
    const tasks = round < 2 ? [...ASSISTANT_LOCAL_TASKS] : [];
    let command: AssistantLocalTask | undefined;
    let manifest: AssistantDirectory | undefined;
    const { signal } = lifetime.current;
    let ready = false;
    let done = false;
    await perform(async () => {
      if (managed) {
        const current = await listAssistantDirectory(root, directory);
        signal.throwIfAborted();
        setEntries(current);
        const parsed = assistantDirectorySchema.safeParse({
          path: directory,
          entries: current,
          access: fullAccess ? 'full' : 'review',
        });
        if (!parsed.success) throw new Error('当前层超过 200 项或存在重名，请选择更小的目录。');
        manifest = parsed.data;
      }
      for (const file of selected) {
        const current = await readAssistantFile(root, file.path);
        signal.throwIfAborted();
        if (current.content !== file.content) {
          setFiles((all) => all.filter((item) => item !== file));
          throw new Error(file.path + ' 已变更，请重新审阅后添加。');
        }
      }
      ready = true;
      setFiles([]);
      close();
    });
    if (!ready || signal.aborted || chain?.signal.aborted || connection?.signal.aborted) return;
    return {
      files: selected,
      directory: manifest,
      executor: connection ? { tasks, results } : undefined,
      accept(event: CanvasAssistantStreamEvent) {
        if (signal.aborted || done || event.turnId !== turnId) return;
        if (event.type === 'done') done = true;
        if (
          event.type === 'directory.proposed' &&
          manifest &&
          isAssistantDirectoryActionAllowed(manifest, event.change, mode) &&
          !operations.some((op) => op.path === event.change.path) &&
          operations.length < 8
        ) {
          operations.push(event.change);
        }
        if (mode !== 'agent') return;
        if (
          event.type === 'command.proposed' &&
          connection &&
          !command &&
          tasks.includes(event.task)
        )
          command = event.task;
        if (event.type !== 'file.proposed' || isRules(event.path)) return;
        const original = selected.find((file) => file.path === event.path);
        if (
          original &&
          original.content !== event.content &&
          !pending.some((p) => p.original === original)
        ) {
          pending.push({ original, content: event.content });
        }
      },
      async finish(turnSignal: AbortSignal, report: (result: string) => void) {
        if (signal.aborted || !done || (!pending.length && !operations.length && !command)) return;
        let next: WorkspaceContinuation | undefined;
        await perform(async () => {
          const activeSignal = AbortSignal.any([
            signal,
            turnSignal,
            ...(connection ? [connection.signal] : []),
          ]);
          const resume = (files: AssistantWorkspaceFile[], feedback = results) => {
            next = {
              files,
              results: feedback,
              round: round + 1,
              fingerprints,
              signal: activeSignal,
            };
          };
          if (manifest) {
            for (const operation of operations) {
              activeSignal.throwIfAborted();
              if (!pending.some((item) => item.original.path === operation.path)) {
                const item = await describeChange(root!, manifest, operation, request);
                const snapshot = selected.find((file) => file.path === operation.path);
                if (snapshot && snapshot.content !== item.original.content)
                  throw new Error('文件已发生变化，请重新读取。');
                pending.push(item);
              }
            }
          }
          activeSignal.throwIfAborted();
          if (fullAccess && manifest) {
            const reads = pending.filter((item) => item.operation?.action === 'read');
            if (reads.length) {
              if (round >= 2) throw new Error('已到自动继续上限，请发送下一条指令。');
              if (reads.length !== pending.length || command)
                throw new Error('读取文件需单独进行，本轮未执行改动或验证。');
              const combined = assistantWorkspaceSchema.safeParse([
                ...selected,
                ...reads.map((item) => item.original),
              ]);
              if (!combined.success)
                throw new Error('文件重复或超过 8 个文件、128 KB 的单次上下文上限。');
              report('已读取 ' + reads.map((item) => item.original.path).join('、'));
              resume(combined.data);
              return;
            }
            const updated = new Map(selected.map((file) => [file.path, file]));
            for (const item of pending) {
              activeSignal.throwIfAborted();
              report(await commitChange(item, activeSignal));
              const path = item.original.path;
              if (!item.operation || item.operation.action === 'create')
                updated.set(path, { path, content: item.content });
              else updated.delete(path);
            }
            if (command && connection) {
              activeSignal.throwIfAborted();
              const result = await executor.run(connection, command, activeSignal, fingerprints);
              activeSignal.throwIfAborted();
              report(resultSummary(result));
              const context = assistantWorkspaceSchema.safeParse([...updated.values()]);
              resume(context.success ? context.data : [], [...results, result]);
            }
            return;
          }
          setChanges(pending);
          setReview(pending[0]);
          setOpen(true);
        });
        if (turnSignal.aborted && command && !signal.aborted) report('已停止本地验证');
        return signal.aborted || turnSignal.aborted ? undefined : next;
      },
    };
  }

  const button = (
    <button
      ref={trigger}
      type="button"
      aria-label="本地文件夹"
      title={root ? '本地文件夹 · ' + root.name : '选择本地文件夹'}
      className={
        'canvas-assistant-chip-btn canvas-assistant-composer-icon' + (root ? ' is-active' : '')
      }
      disabled={working || streaming}
      aria-expanded={open}
      onClick={() => (root ? setOpen(true) : browse(''))}
    >
      <FolderOpen size={16} />
    </button>
  );
  const strip =
    files.length || changes.length || managed ? (
      <button
        className="assistant-file-strip"
        type="button"
        disabled={working || streaming}
        onClick={() => setOpen(true)}
      >
        <FolderOpen size={14} />
        <span>
          {changes.length
            ? changes.length + ' 项操作待审阅'
            : (managed
                ? (fullAccess ? '完全权限 · ' : '逐项确认 · ') +
                  (directory || '根目录') +
                  (executor.running
                    ? ' · 正在运行 ' + executor.running
                    : executor.connection
                      ? ' · 执行器已连接'
                      : fullAccess
                        ? ' · 可连接执行器'
                        : '')
                : '') +
              (files.length
                ? ' 随本轮发送给模型 · ' + files.map((file) => file.path).join('、')
                : '')}
        </span>
      </button>
    ) : null;
  const detail = preview ?? review?.original;
  const operation = review?.operation;
  const isWrite = review && (!operation || operation.action === 'create');
  const overlay = open && (
    <section
      ref={dialog}
      tabIndex={-1}
      className="assistant-files"
      role="dialog"
      aria-label="本地文件夹"
      aria-busy={busy}
    >
      <div className="assistant-files-row is-header">
        {detail ? (
          <button
            type="button"
            aria-label="返回文件列表"
            title="返回文件列表"
            onClick={() => {
              setPreview(undefined);
              setReview(undefined);
              setEditing(undefined);
              setError('');
            }}
          >
            <ArrowLeft size={16} />
          </button>
        ) : (
          <FolderOpen size={17} />
        )}
        <strong>
          {operation ? operationLabels[operation.action] + ' · ' : ''}
          {detail?.path ?? (root?.name || '本地文件夹')}
        </strong>
        {root && (
          <button type="button" aria-label="断开文件夹" title="断开文件夹" onClick={disconnect}>
            <Unplug size={16} />
          </button>
        )}
        <button type="button" aria-label="关闭文件列表" title="关闭" onClick={close}>
          <X size={16} />
        </button>
      </div>
      {error && (
        <div className="canvas-assistant-banner is-error" role="alert">
          {error}
        </div>
      )}
      {notice && (
        <div className="assistant-files-note" role="status">
          {notice}
        </div>
      )}
      {detail ? (
        <>
          {operation && !isWrite && (
            <div className="assistant-files-note">
              {operation.action === 'read'
                ? '确认后将向所选模型发送此文件全文，继续原任务。'
                : operation.action === 'delete'
                  ? '将直接删除「' + operation.path + '」，不会移入回收站。仅可删除文件或空目录。'
                  : operation.action === 'rename'
                    ? operation.path + ' → ' + operation.to
                    : '将在此目录创建「' + operation.path + '」。'}
            </div>
          )}
          <div className="assistant-files-preview">
            {editing !== undefined ? (
              <textarea
                className="assistant-file-editor"
                aria-label="文件内容"
                value={editing}
                onChange={(event) => setEditing(event.target.value)}
              />
            ) : (
              <>
                {detail.content !== null && (
                  <div>
                    <b>{review ? '原文' : isRules(detail.path) ? '项目规则 · 只读' : '文件预览'}</b>
                    <pre>{detail.content}</pre>
                  </div>
                )}
                {isWrite && (
                  <div>
                    <b>{detail.content === null ? '新建文件' : '改稿'}</b>
                    <pre>{review.content || '（空文件）'}</pre>
                  </div>
                )}
                {!review && detail.content === null && <b>新增文件 · 尚未写入</b>}
              </>
            )}
          </div>
          <div className="assistant-files-row is-footer">
            {editing !== undefined && preview ? (
              <>
                <button type="button" onClick={() => setEditing(undefined)}>
                  取消
                </button>
                <button
                  type="button"
                  className="is-primary"
                  onClick={() => {
                    const change = { original: preview, content: editing };
                    setPreview(undefined);
                    setEditing(undefined);
                    setReview(change);
                    setChanges([change]);
                  }}
                >
                  核对内容
                </button>
              </>
            ) : review ? (
              <>
                <button type="button" disabled={busy} onClick={() => discard(review)}>
                  {operation ? '拒绝' : '丢弃改稿'}
                </button>
                {operation?.action === 'read' ? (
                  <button
                    type="button"
                    className="is-primary"
                    disabled={busy || streaming}
                    onClick={() => {
                      const selected = changes
                        .filter((item) => item.operation?.action === 'read')
                        .map((item) => item.original);
                      if (selected.length > 1) {
                        discard(review);
                        attach(review.original);
                        return;
                      }
                      const next = assistantWorkspaceSchema.safeParse([
                        ...files.filter((file) => file.path !== review.original.path),
                        review.original,
                      ]);
                      if (!next.success) {
                        setError('本轮文本超过 128 KB，请分次读取。');
                        return;
                      }
                      discard(review);
                      if (changes.length > 1) {
                        attach(review.original);
                        return;
                      }
                      close();
                      continueWithFile(review.request!, next.data);
                    }}
                  >
                    {changes.length > 1 ? '允许加入本轮' : '允许读取并继续'}
                  </button>
                ) : (
                  <button
                    type="button"
                    className={operation?.action === 'delete' ? 'is-destructive' : 'is-primary'}
                    disabled={busy || mode !== 'agent' || streaming}
                    onClick={() => apply(review)}
                  >
                    {mode !== 'agent'
                      ? '只读模式'
                      : isWrite
                        ? '确认写入'
                        : operation?.action === 'mkdir'
                          ? '确认创建'
                          : operation?.action === 'rename'
                            ? '确认改名'
                            : '确认删除'}
                  </button>
                )}
              </>
            ) : (
              preview && (
                <>
                  <small>加入后发送路径和全文</small>
                  {mode === 'agent' && !isRules(preview.path) && (
                    <button type="button" onClick={() => setEditing(preview.content ?? '')}>
                      本地编辑
                    </button>
                  )}
                  <button
                    type="button"
                    className="is-primary"
                    disabled={busy}
                    onClick={() => attach(preview)}
                  >
                    加入本轮
                  </button>
                </>
              )
            )}
          </div>
        </>
      ) : (
        root && (
          <>
            {changes.length > 0 ? (
              <div className="assistant-files-list">
                <b>待审阅</b>
                {changes.map((change) => (
                  <button
                    key={change.original.path}
                    type="button"
                    onClick={() => setReview(change)}
                  >
                    <FileText size={15} />
                    {change.operation ? operationLabels[change.operation.action] : '写入'} ·{' '}
                    {change.original.path}
                  </button>
                ))}
              </div>
            ) : (
              <>
                <div className="assistant-files-row">
                  <button
                    type="button"
                    disabled={!directory || busy}
                    title="上级目录"
                    aria-label="上级目录"
                    onClick={() => browse(directory.split('/').slice(0, -1).join('/'))}
                  >
                    <ArrowUp size={15} />
                  </button>
                  <strong>{directory || '根目录'}</strong>
                  {mode === 'agent' && (
                    <>
                      <button
                        type="button"
                        aria-label="新建文件夹"
                        title="新建文件夹"
                        onClick={() => {
                          setNaming('mkdir');
                          setCreating(true);
                          setFilename('');
                        }}
                      >
                        <FolderPlus size={16} />
                      </button>
                      <button
                        type="button"
                        aria-label="新建文件"
                        title="新建文件"
                        onClick={() => {
                          setNaming(undefined);
                          setCreating(true);
                          setFilename('');
                        }}
                      >
                        <FilePlus2 size={16} />
                      </button>
                    </>
                  )}
                </div>
                {creating && (
                  <form
                    className="assistant-files-row"
                    onSubmit={(event) => {
                      event.preventDefault();
                      if (!isAssistantPathSegment(filename)) {
                        setError('请输入有效名称。');
                        return;
                      }
                      const path = directory ? directory + '/' + filename : filename;
                      if (naming === 'mkdir') propose({ action: 'mkdir', path });
                      else if (naming) propose({ action: 'rename', path: naming.path, to: path });
                      else inspect(path, true);
                    }}
                  >
                    <input
                      aria-label={
                        naming === 'mkdir' ? '文件夹名称' : naming ? '新名称' : '新文件名'
                      }
                      placeholder={
                        naming === 'mkdir' ? '文件夹名称' : naming ? '新名称' : '文件名.md'
                      }
                      value={filename}
                      onChange={(e) => setFilename(e.target.value)}
                    />
                    <button type="submit" disabled={!filename || busy}>
                      预览
                    </button>
                    <button type="button" onClick={() => setCreating(false)}>
                      取消
                    </button>
                  </form>
                )}
                <div className="assistant-files-list">
                  {!entries.length && <small>当前目录没有可选文件</small>}
                  {entries.map(({ path, kind }) => (
                    <div className="assistant-files-entry" key={path}>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => (kind === 'directory' ? browse(path) : inspect(path))}
                      >
                        {kind === 'directory' ? <Folder size={16} /> : <FileText size={16} />}
                        <span>{basename(path)}</span>
                        {isRules(path) && <small>项目规则</small>}
                        {files.some((file) => file.path === path) && <Check size={15} />}
                      </button>
                      {mode === 'agent' && !isRules(path) && (
                        <>
                          <button
                            type="button"
                            aria-label={'重命名 ' + path}
                            title="重命名"
                            disabled={busy}
                            onClick={() => {
                              setNaming({ path });
                              setCreating(true);
                              setFilename(basename(path) ?? '');
                            }}
                          >
                            <Pencil size={14} />
                          </button>
                          <button
                            type="button"
                            aria-label={'删除 ' + path}
                            title="删除"
                            disabled={busy}
                            onClick={() => propose({ action: 'delete', path })}
                          >
                            <Trash2 size={14} />
                          </button>
                        </>
                      )}
                    </div>
                  ))}
                </div>
                {files.length > 0 && (
                  <div className="assistant-files-selected">
                    {files.map((file) => (
                      <button
                        type="button"
                        key={file.path}
                        aria-label={'移除 ' + file.path}
                        onClick={() => setFiles(files.filter((item) => item !== file))}
                      >
                        {file.path}
                        <X size={12} />
                      </button>
                    ))}
                  </div>
                )}
              </>
            )}
            {!changes.length && (
              <div className="assistant-files-permission">
                <small>
                  授权后向模型发送当前层名称。完全权限允许本会话自动读取并发送所需文本，Agent
                  可直接增改、重命名和删除文件或空目录。
                </small>
                <div className="assistant-files-row">
                  {!fullAccess && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        setManaged(!managed);
                        if (!managed) close();
                      }}
                    >
                      {managed ? '停止授权' : '授权助手管理'}
                    </button>
                  )}
                  {mode === 'agent' && (
                    <button
                      type="button"
                      className="is-primary"
                      disabled={busy}
                      onClick={toggleFullAccess}
                    >
                      {fullAccess ? '关闭完全权限' : '完全权限'}
                    </button>
                  )}
                </div>
                {executor.panel}
              </div>
            )}
            <div className="assistant-files-row is-footer">
              <small>
                {changes.length
                  ? '等待确认写入'
                  : files.length
                    ? '将随本轮发送 · ' + files.length + ' 个文件'
                    : managed
                      ? '本会话已授权'
                      : '仅本机浏览'}
              </small>
              <button className="is-primary" type="button" onClick={close}>
                返回对话
              </button>
            </div>
          </>
        )
      )}
    </section>
  );

  return {
    open,
    close,
    prepare,
    overlay,
    strip,
    button,
    busy,
    hasFiles: files.length > 0 || managed,
  };
}
