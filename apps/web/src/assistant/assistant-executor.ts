import {
  assistantFilePathSchema,
  assistantLocalResultSchema,
  isAssistantPathSegment,
  isAssistantTextSafe,
  type AssistantLocalTask,
  type AssistantLocalResult,
} from '@multimodal-canvas/domain';

const endpoint = 'http://127.0.0.1:17862';
type SnapshotFile = { path: string; content: string };
type EnumerableDirectory = FileSystemDirectoryHandle & {
  entries(): AsyncIterableIterator<[string, FileSystemHandle]>;
};

/** Only relative paths inside the currently displayed folder. Never send this snapshot to the API. */
export async function collectExecutorFiles(
  root: FileSystemDirectoryHandle,
  directory: string,
  signal: AbortSignal,
): Promise<SnapshotFile[]> {
  let base = root;
  for (const part of directory ? directory.split('/') : []) {
    if (!isAssistantPathSegment(part)) throw new Error('请选择有效的工作目录。');
    base = await base.getDirectoryHandle(part);
  }
  const files: SnapshotFile[] = [];
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let bytes = 0;
  let visited = 0;
  async function walk(folder: FileSystemDirectoryHandle, prefix: string) {
    for await (const [name, entry] of (folder as EnumerableDirectory).entries()) {
      signal.throwIfAborted();
      if (++visited > 2048) throw new Error('目录条目过多，请选择更小的工作目录。');
      if (!isAssistantPathSegment(name)) continue;
      const path = prefix + name;
      if (entry.kind === 'directory') {
        if (!assistantFilePathSchema.safeParse(path + '/a.js').success)
          throw new Error('目录层级过深，请选择子目录运行。');
        await walk(await folder.getDirectoryHandle(name), path + '/');
        continue;
      }
      if (!assistantFilePathSchema.safeParse(path).success) continue;
      const file = await (await folder.getFileHandle(name)).getFile();
      bytes += file.size;
      if (files.length >= 256 || bytes > 2 * 1024 * 1024 || file.size > 256 * 1024)
        throw new Error('验证快照限 256 个文本文件、单个 256 KB、合计 2 MB，请选择更小的目录。');
      let content: string;
      try {
        content = decoder.decode(await file.arrayBuffer());
      } catch {
        throw new Error('无法读取 UTF-8 文件 ' + path);
      }
      if (!isAssistantTextSafe(content))
        throw new Error('文件含二进制内容或疑似凭据，已停止验证 ' + path);
      files.push({ path, content });
    }
  }
  await walk(base, '');
  signal.throwIfAborted();
  return files.sort((a, b) => (a.path < b.path ? -1 : a.path === b.path ? 0 : 1));
}

type Session = { scope: string; token: string; expiresAt: number };
async function post(
  path: 'connect' | 'run' | 'disconnect',
  body: Record<string, unknown>,
  signal: AbortSignal,
  session?: Session,
) {
  const timeout = AbortSignal.timeout(path === 'run' ? 75000 : 5000);
  let response: Response;
  try {
    response = await fetch(endpoint + '/' + path, {
      method: 'POST',
      cache: 'no-store',
      redirect: 'error',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      headers: {
        'Content-Type': 'application/json',
        ...(session ? { Authorization: 'Bearer ' + session.token } : {}),
      },
      signal: AbortSignal.any([signal, timeout]),
      body: JSON.stringify(body),
      keepalive: path === 'disconnect',
    });
  } catch {
    signal.throwIfAborted();
    throw new Error(
      timeout.aborted
        ? '执行器响应超时，已停止等待。'
        : '无法连接，请双击本地执行器启动脚本，再从 localhost:8081 连接。',
    );
  }
  const payload = await response.json().catch(() => null);
  signal.throwIfAborted();
  if (!response.ok) {
    if (response.status === 401) throw new Error('本地连接已过期，请断开后重新连接。');
    throw new Error(
      typeof payload?.error === 'string' ? payload.error.slice(0, 180) : '执行器拒绝了本次请求。',
    );
  }
  return payload;
}

export async function connectExecutor(signal: AbortSignal) {
  const scope = crypto.randomUUID();
  const data = await post('connect', { scope }, signal);
  if (
    !data ||
    typeof data.token !== 'string' ||
    !data.token ||
    !Number.isSafeInteger(data.expiresAt) ||
    data.expiresAt <= Date.now()
  )
    throw new Error('本地执行器未返回有效会话，请重新启动。');
  const session: Session = { scope, token: data.token, expiresAt: data.expiresAt };
  const lifetime = new AbortController();
  return {
    expiresAt: session.expiresAt,
    signal: lifetime.signal,
    disconnect() {
      if (lifetime.signal.aborted) return;
      lifetime.abort();
      void post('disconnect', { scope }, new AbortController().signal, session).catch(() => {});
    },
    async run(
      task: AssistantLocalTask,
      root: FileSystemDirectoryHandle,
      directory: string,
      turn: AbortSignal,
      fingerprints: Set<string>,
    ): Promise<AssistantLocalResult> {
      const active = AbortSignal.any([lifetime.signal, turn]);
      active.throwIfAborted();
      const files =
        task === 'node --version' ? [] : await collectExecutorFiles(root, directory, active);
      const digest = await crypto.subtle.digest(
        'SHA-256',
        new TextEncoder().encode(JSON.stringify([task, files])),
      );
      const key = Array.from(new Uint8Array(digest)).join('.');
      active.throwIfAborted();
      if (fingerprints.has(key)) throw new Error('文件未变化，已跳过重复任务 ' + task);
      fingerprints.add(key);
      const result = assistantLocalResultSchema.safeParse(
        await post('run', { scope, id: crypto.randomUUID(), task, files }, active, session),
      );
      if (!result.success || result.data.task !== task)
        throw new Error('本地执行结果不匹配，已停止。');
      if (result.data.timedOut) throw new Error(task + ' 超时，已停止。');
      return result.data;
    },
  };
}
export type ExecutorConnection = Awaited<ReturnType<typeof connectExecutor>>;
