import childProcess from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const ARGV = [
  ['node', '--version'],
  ['node', '--test'],
  ['npm', 'test'],
  ['npm', 'run', 'build'],
  ['npm', 'run', 'lint'],
  ['npm', 'run', 'typecheck'],
];
export const TASKS = Object.freeze(ARGV.map((argv) => argv.join(' ')));

const IMAGE = 'multimodal-canvas-base:node24.12.0-20261209';
const MAX_TIMEOUT_MS = 60_000;
const MAX_OUTPUT_CHARS = 8_000;
const MAX_CAPTURE_BYTES = MAX_OUTPUT_CHARS * 4;
const MAX_FILE_BYTES = 256 * 1024;
const MAX_FILES_BYTES = 2 * 1024 * 1024;
const MAX_FILE_COUNT = 256;
const CLEANUP_MS = 3_000;
const STOPPED = Symbol('stopped');

const SENSITIVE_NAME =
  /(?:^|[._-])(?:env|secrets?|credentials?|tokens?|passwords?|private[._-]?key|id_rsa|id_ed25519|api[._-]?key)(?:[._-]|$)|\.(?:pem|key|p12|pfx|jks|kdbx)$/i;
const SECRET_TEXT =
  /-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:api[_-]?key|access[_-]?token|password|secret)["']?\s*[:=]\s*["']?[^\s"']{8,}|\bsk-[\w-]{20,}/i;

function validateFiles(files) {
  if (!Array.isArray(files) || files.length > MAX_FILE_COUNT) {
    throw new Error('验证快照最多包含 256 个文件。');
  }
  const filePaths = new Set();
  const directories = new Map();
  let totalBytes = 0;
  return Array.from(files, (file) => {
    if (!file || typeof file.path !== 'string' || typeof file.content !== 'string') {
      throw new Error('验证快照必须由路径和文本组成。');
    }
    const { path, content } = file;
    const parts = path.split('/');
    if (
      path.length > 512 ||
      parts.length > 16 ||
      parts.some(
        (part) =>
          !part ||
          part.length > 160 ||
          Buffer.byteLength(part) > 255 ||
          !part.isWellFormed() ||
          part !== part.trim() ||
          part.startsWith('.') ||
          part.endsWith('.') ||
          /[\\/:*?"<>|\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/.test(part) ||
          /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part) ||
          /^(?:node_modules|dist|build|vendor|coverage|target)$/i.test(part) ||
          SENSITIVE_NAME.test(part),
      )
    ) {
      throw new Error('验证快照包含不受支持、隐藏或敏感的相对路径。');
    }
    if (
      content.length > MAX_FILE_BYTES ||
      Buffer.byteLength(content) > MAX_FILE_BYTES ||
      !content.isWellFormed() ||
      content.includes('\0')
    ) {
      throw new Error('验证快照的单个文件必须为 256 KiB 以内的 UTF-8 文本。');
    }
    if (SECRET_TEXT.test(content)) throw new Error('验证快照包含疑似凭据。');
    totalBytes += Buffer.byteLength(content);
    if (totalBytes > MAX_FILES_BYTES) throw new Error('验证快照的总大小超过 2 MiB。');

    const key = path.normalize('NFC').toLowerCase();
    if (filePaths.has(key) || directories.has(key)) throw new Error('验证快照包含重复或冲突路径。');
    for (let index = 1; index < parts.length; index++) {
      const folder = parts.slice(0, index).join('/');
      const folderKey = folder.normalize('NFC').toLowerCase();
      if (
        filePaths.has(folderKey) ||
        (directories.has(folderKey) && directories.get(folderKey) !== folder)
      ) {
        throw new Error('验证快照包含重复或冲突路径。');
      }
      directories.set(folderKey, folder);
    }
    filePaths.add(key);
    return { path, content };
  });
}

/** Only this fixed bootstrap and the fixed argument table become executable arguments. */
async function runInsideContainer(argv) {
  const { createInterface } = require('node:readline');
  const { mkdirSync, mkdtempSync, writeFileSync } = require('node:fs');
  const { dirname, join } = require('node:path');
  const { spawnSync } = require('node:child_process');
  const deadline = Date.now() + 60_000;
  const startupTimeout = setTimeout(() => process.exit(124), 60_000);
  try {
    const lines = createInterface({ input: process.stdin, terminal: false });
    let payload;
    for await (const line of lines) {
      payload = JSON.parse(line);
      break;
    }
    process.stdin.destroy();
    if (!payload) throw new Error('missing snapshot');
    const base = mkdtempSync('/tmp/canvas-');
    const workspace = join(base, 'work');
    const home = join(base, 'home');
    mkdirSync(workspace, { mode: 0o700 });
    mkdirSync(home, { mode: 0o700 });
    for (const file of payload.files) {
      const target = join(workspace, file.path);
      if (!target.startsWith(workspace + '/')) throw new Error('invalid snapshot path');
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      writeFileSync(target, file.content, { flag: 'wx', mode: 0o600 });
    }
    const [command, ...args] = argv[payload.taskIndex];
    const timeout = deadline - Date.now();
    if (timeout <= 0) {
      process.exitCode = 124;
      return;
    }
    const result = spawnSync(command, args, {
      cwd: workspace,
      shell: false,
      stdio: ['ignore', 'inherit', 'inherit'],
      timeout,
      killSignal: 'SIGKILL',
      env: {
        PATH: '/usr/local/bin:/usr/bin:/bin',
        HOME: home,
        TMPDIR: '/tmp',
        CI: 'true',
        npm_config_offline: 'true',
        npm_config_audit: 'false',
        npm_config_fund: 'false',
        npm_config_update_notifier: 'false',
      },
    });
    if (result.error?.code === 'ETIMEDOUT') {
      process.exitCode = 124;
      return;
    }
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
  } catch {
    process.stderr.write('隔离环境无法准备快照或启动验证任务。\n');
    process.exitCode = 1;
  } finally {
    clearTimeout(startupTimeout);
  }
}

const BOOTSTRAP = `(${runInsideContainer.toString()})(${JSON.stringify(ARGV)})`;

function dockerClient(name) {
  const windows = process.platform === 'win32';
  const endpoint = windows ? 'npipe:////./pipe/docker_engine' : 'unix:///var/run/docker.sock';
  const globalArgs = ['--config', join(tmpdir(), name), '--host', endpoint];
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) =>
      /^(?:PATH|PATHEXT|SYSTEMROOT|WINDIR|TEMP|TMP|TMPDIR)$/i.test(key),
    ),
  );
  return (args, input) => {
    const child = childProcess.spawn('docker', [...globalArgs, ...args], {
      cwd: dirname(process.execPath),
      shell: false,
      windowsHide: true,
      env,
      stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    });
    const chunks = [];
    let bytes = 0;
    let truncated = false;
    const collect = (value) => {
      const data = Buffer.isBuffer(value) ? value : Buffer.from(value);
      const retained = Math.min(data.length, MAX_CAPTURE_BYTES - bytes);
      if (retained > 0) {
        chunks.push(Buffer.from(data.subarray(0, retained)));
        bytes += retained;
      }
      if (retained < data.length) truncated = true;
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    const done = new Promise((resolve) => {
      child.once('error', () => resolve({ failed: true, code: null }));
      child.once('close', (code) => resolve({ failed: false, code }));
    });
    if (input !== undefined) {
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    }
    return {
      done,
      kill: () => child.kill(),
      captured: () => ({ text: Buffer.concat(chunks, bytes).toString('utf8'), truncated }),
    };
  };
}

function sanitizeOutput(text, captureTruncated) {
  const visible = text
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\|$)/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '');
  const redacted = visible
    .replace(
      /-----BEGIN [^-\r\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\r\n]*PRIVATE KEY-----|$)/gi,
      '[REDACTED]',
    )
    .replace(/\b(?:bearer|basic)\s+[a-z0-9._~+/=-]+/gi, '[REDACTED]')
    .replace(/\b(?:sk-|ghp_|github_pat_|npm_|xox[baprs]-)[\w-]+/gi, '[REDACTED]')
    .replace(/\b(?:AKIA[A-Z0-9]{16}|AIza[\w-]{20,}|eyJ[\w-]+(?:\.[\w-]+){2})\b/g, '[REDACTED]')
    .replace(/(\b[a-z][a-z0-9+.-]{0,24}:\/\/)[^\s/@:]+:[^\s/@]+@/gi, '$1[REDACTED]@')
    .replace(
      /(\b(?:set-cookie|cookie|authorization|proxy-authorization)["']?\s*[:=]\s*)[^\r\n]+/gi,
      '$1[REDACTED]',
    )
    .replace(
      /(\b[\w.-]{0,96}(?:api[_-]?key|token|password|passwd|secret)[\w.-]{0,96}["']?\s*[:=]\s*)(?:"[^"\r\n]*(?:"|$)|'[^'\r\n]*(?:'|$)|[^\s,;}]+)/gim,
      '$1[REDACTED]',
    );
  const output = redacted.slice(0, MAX_OUTPUT_CHARS).replace(/[\uD800-\uDBFF]$/, '');
  return { output, truncated: captureTruncated || redacted.length > MAX_OUTPUT_CHARS };
}

async function within(promise, ms) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(STOPPED), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function removeContainer(docker, name) {
  const remover = docker(['rm', '--force', name]);
  const result = await within(remover.done, CLEANUP_MS);
  if (result === STOPPED) remover.kill();
  if (
    result === STOPPED ||
    result.failed ||
    (result.code !== 0 && !/no such container/i.test(remover.captured().text))
  ) {
    throw new Error('无法确认隔离容器已清理，请检查本地 Docker。');
  }
}

async function readTaskExitCode(docker, name, execution) {
  const unavailable = () => new Error('本地 Docker 未能完成隔离进程启动。');
  if (execution.failed || !Number.isInteger(execution.code)) throw unavailable();
  const inspector = docker(['inspect', '--type', 'container', '--format', '{{json .State}}', name]);
  const result = await within(inspector.done, CLEANUP_MS);
  if (result === STOPPED) inspector.kill();
  if (result === STOPPED || result.failed || result.code !== 0) throw unavailable();
  let state;
  try {
    state = JSON.parse(inspector.captured().text);
  } catch {
    throw unavailable();
  }
  if (
    state?.Status !== 'exited' ||
    state.Error !== '' ||
    !Number.isInteger(state.ExitCode) ||
    (execution.code !== 0 && execution.code !== state.ExitCode)
  ) {
    throw unavailable();
  }
  return state.ExitCode;
}

export async function runSandbox({ task, files, signal, timeoutMs = MAX_TIMEOUT_MS }) {
  signal?.throwIfAborted();
  const taskIndex = TASKS.indexOf(task);
  if (taskIndex === -1) throw new Error('该验证任务不在允许列表中。');
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new Error('验证时限必须为 1 至 60000 毫秒。');
  }
  const snapshot = validateFiles(files);
  const input = JSON.stringify({ taskIndex, files: snapshot }) + '\n';
  const name = 'canvas-assistant-check-' + randomUUID();
  const docker = dockerClient(name);
  const started = performance.now();
  let stopReason;
  let stop;
  const stopped = new Promise((resolve) => {
    stop = resolve;
  });
  const requestStop = (reason) => {
    if (stopReason) return;
    stopReason = reason;
    stop(STOPPED);
  };
  const abort = () => requestStop('abort');
  signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => requestStop('timeout'), timeoutMs);

  let creator;
  let runner;
  let execution;
  let exitCode;
  let creationUncertain = false;
  try {
    signal?.throwIfAborted();
    creator = docker([
      'create',
      '--name',
      name,
      '--pull=never',
      '--interactive',
      '--attach',
      'stdin',
      '--attach',
      'stdout',
      '--attach',
      'stderr',
      '--user',
      '1000:1000',
      '--read-only',
      '--network',
      'none',
      '--ipc',
      'none',
      '--cap-drop',
      'ALL',
      '--security-opt',
      'no-new-privileges=true',
      '--pids-limit',
      '128',
      '--cpus',
      '1',
      '--memory',
      '512m',
      '--memory-swap',
      '512m',
      '--ulimit',
      'core=0:0',
      '--log-driver',
      'none',
      '--tmpfs',
      '/tmp:rw,noexec,nosuid,nodev,size=64m,mode=1777',
      '--workdir',
      '/tmp',
      '--entrypoint',
      '/usr/local/bin/node',
      IMAGE,
      '-e',
      BOOTSTRAP,
    ]);
    const created = await Promise.race([creator.done, stopped]);
    if (created === STOPPED) {
      // A create in flight cannot execute anything. Let Docker finish naming it
      // before removal so shutdown cannot race a late creation.
      creationUncertain = (await within(creator.done, CLEANUP_MS)) === STOPPED;
      if (creationUncertain) creator.kill();
    } else if (created.failed || created.code !== 0) {
      throw new Error('无法创建隔离容器，请检查本地 Docker 与验证镜像。');
    } else if (!stopReason) {
      runner = docker(['start', '--attach', '--interactive', name], input);
      execution = await Promise.race([runner.done, stopped]);
      if (execution !== STOPPED && !stopReason) {
        clearTimeout(timer);
        exitCode = await readTaskExitCode(docker, name, execution);
      }
    }
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
    try {
      if (creator) await removeContainer(docker, name);
    } finally {
      if (execution === STOPPED) runner?.kill();
    }
  }
  if (creationUncertain) throw new Error('Docker 创建结果不明确，请检查隔离容器清理状态。');
  signal?.throwIfAborted();
  const captured = runner?.captured() ?? { text: '', truncated: false };
  return {
    task,
    exitCode: stopReason === 'timeout' ? 124 : exitCode,
    ...sanitizeOutput(captured.text, captured.truncated),
    timedOut: stopReason === 'timeout',
    durationMs: Math.round(performance.now() - started),
  };
}
