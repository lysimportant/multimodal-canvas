import { useLayoutEffect, useRef, useState } from 'react';
import { Play, Plug, Square, Terminal, Unplug } from 'lucide-react';
import {
  ASSISTANT_LOCAL_TASKS,
  type AssistantLocalResult,
  type AssistantLocalTask,
} from '@multimodal-canvas/domain';
import { connectExecutor, type ExecutorConnection } from './assistant-executor';

export function resultSummary(result: AssistantLocalResult) {
  return (
    result.task +
    ' · 退出码 ' +
    result.exitCode +
    ' · ' +
    result.durationMs +
    ' ms' +
    (result.truncated ? ' · 输出已截断' : '')
  );
}

export function useAssistantExecutor(
  root: FileSystemDirectoryHandle | undefined,
  directory: string,
  enabled: boolean,
  busy: boolean,
) {
  const [connection, setConnection] = useState<ExecutorConnection>();
  const [task, setTask] = useState<AssistantLocalTask>('node --version');
  const [running, setRunning] = useState<AssistantLocalTask>();
  const [connecting, setConnecting] = useState(false);
  const [result, setResult] = useState<AssistantLocalResult>();
  const [error, setError] = useState('');
  const current = useRef<ExecutorConnection | undefined>(undefined);
  const manual = useRef<AbortController | undefined>(undefined);

  function reset() {
    manual.current?.abort();
    manual.current = undefined;
    current.current?.disconnect();
    current.current = undefined;
    setConnection(undefined);
    setRunning(undefined);
    setConnecting(false);
    setResult(undefined);
    setError('');
  }

  useLayoutEffect(() => {
    reset();
    window.addEventListener('pagehide', reset);
    return () => {
      window.removeEventListener('pagehide', reset);
      manual.current?.abort();
      current.current?.disconnect();
    };
  }, [root, directory, enabled]);

  useLayoutEffect(() => {
    if (!connection) return;
    const timer = setTimeout(() => {
      reset();
      setError('本地连接已到期，请重新连接。');
    }, connection.expiresAt - Date.now());
    return () => clearTimeout(timer);
  }, [connection]);

  async function run(
    session: ExecutorConnection,
    selected: AssistantLocalTask,
    signal: AbortSignal,
    seen: Set<string>,
  ) {
    if (!root || !enabled || session !== current.current) throw new Error('请重新连接本地执行器。');
    setRunning(selected);
    setResult(undefined);
    setError('');
    try {
      const completed = await session.run(selected, root, directory, signal, seen);
      signal.throwIfAborted();
      session.signal.throwIfAborted();
      setResult(completed);
      return completed;
    } finally {
      if (session === current.current) setRunning(undefined);
    }
  }

  async function start() {
    if (manual.current || busy || !enabled) return;
    const controller = new AbortController();
    manual.current = controller;
    setError('');
    try {
      if (connection) {
        await run(connection, task, controller.signal, new Set());
      } else {
        setConnecting(true);
        const session = await connectExecutor(controller.signal);
        if (controller.signal.aborted) return session.disconnect();
        current.current = session;
        setConnection(session);
      }
    } catch (cause) {
      if (manual.current === controller)
        setError(
          controller.signal.aborted
            ? '已停止'
            : cause instanceof Error
              ? cause.message
              : '连接失败',
        );
    } finally {
      if (manual.current === controller) {
        manual.current = undefined;
        setConnecting(false);
      }
    }
  }

  const panel = enabled && root && (
    <div className="assistant-executor">
      <div className="assistant-files-row">
        <Terminal size={15} />
        <strong>{connection ? '本地执行器已连接' : '本地执行器'}</strong>
        {connection && (
          <small>
            {new Date(connection.expiresAt).toLocaleTimeString('zh-CN', {
              hour: '2-digit',
              minute: '2-digit',
            })}{' '}
            到期
          </small>
        )}
        {connection ? (
          <button type="button" onClick={reset} aria-label="断开执行器" title="断开执行器">
            <Unplug size={15} />
          </button>
        ) : (
          <button
            type="button"
            className="is-primary"
            disabled={busy || connecting}
            onClick={() => void start()}
          >
            <Plug size={15} />
            {connecting ? '连接中…' : '连接本地执行器'}
          </button>
        )}
      </div>
      <small>
        离线 Docker · 当前目录及子目录的文本副本
        <br />
        Agent 自动运行，输出发给模型。手动运行的输出仅本机可见。
      </small>
      {connection && (
        <div className="assistant-files-row">
          <select
            aria-label="验证命令"
            disabled={busy || !!running}
            value={task}
            onChange={(event) => setTask(event.target.value as AssistantLocalTask)}
          >
            {ASSISTANT_LOCAL_TASKS.map((name) => (
              <option key={name}>{name}</option>
            ))}
          </select>
          {running ? (
            <button
              type="button"
              className="is-destructive"
              onClick={() => manual.current?.abort()}
            >
              <Square size={13} />
              停止运行
            </button>
          ) : (
            <button
              type="button"
              className="is-primary"
              disabled={busy}
              onClick={() => void start()}
            >
              <Play size={13} />
              手动运行
            </button>
          )}
        </div>
      )}
      {error && <small role="alert">{error}</small>}
      {result && (
        <details open>
          <summary>{resultSummary(result)}</summary>
          <pre>{result.output || '无输出'}</pre>
        </details>
      )}
    </div>
  );
  return { panel, connection, run, running, busy: !!running || connecting };
}
