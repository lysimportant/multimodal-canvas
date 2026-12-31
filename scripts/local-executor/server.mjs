import { randomBytes, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { lstat, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { createConnection, createServer as createControlServer } from 'node:net';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runSandbox as dockerRunner, TASKS } from './sandbox.mjs';

const HOST = '127.0.0.1';
const PORT = 17862;
const ORIGIN = 'http://localhost:8081';
const IPC_DIRECTORY = join(homedir(), '.canvas-local-executor');
const SESSION_TTL = 10 * 60 * 1000;
const FILE_BYTES = 256 * 1024;
const WORKSPACE_BYTES = 2 * 1024 * 1024;
// JSON may escape a single ASCII byte into six bytes.
const RUN_BODY_BYTES = 16 * 1024 * 1024;
const ROUTES = new Set(['/connect', '/run', '/disconnect']);
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const HEX = /^[a-f0-9]{32}$/;
const SECRET = /^[A-Za-z0-9_-]{43}$/;

class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function singleHeader(request, name) {
  const values = request.headersDistinct[name];
  return values?.length === 1 ? values[0] : undefined;
}

function requireObject(value, keys) {
  if (
    value === null ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).length !== keys.length ||
    keys.some((key) => !Object.hasOwn(value, key))
  ) {
    throw new RequestError(400, '请求字段无效。');
  }
}

function uuid(value) {
  if (typeof value !== 'string' || !UUID.test(value)) {
    throw new RequestError(400, '会话或任务编号无效。');
  }
  return value.toLowerCase();
}

function validateFiles(files) {
  if (!Array.isArray(files) || files.length > 256) {
    throw new RequestError(400, '文件列表无效或超过 256 项。');
  }
  let total = 0;
  for (const file of files) {
    requireObject(file, ['path', 'content']);
    if (
      typeof file.path !== 'string' ||
      file.path.length === 0 ||
      file.path.length > 512 ||
      typeof file.content !== 'string'
    ) {
      throw new RequestError(400, '文件路径或内容无效。');
    }
    const size = Buffer.byteLength(file.content);
    total += size;
    if (size > FILE_BYTES || total > WORKSPACE_BYTES) {
      throw new RequestError(413, '文件超过本机执行服务的大小限制。');
    }
  }
}

function readJson(request, limit) {
  const type = singleHeader(request, 'content-type') ?? '';
  const length = singleHeader(request, 'content-length');
  if (
    !/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(type) ||
    request.headersDistinct['content-encoding']
  ) {
    throw new RequestError(415, '请发送 UTF-8 JSON 请求。');
  }
  if (length !== undefined && Number(length) > limit) {
    throw new RequestError(413, '请求超过大小限制。');
  }
  return new Promise((resolveBody, reject) => {
    const chunks = [];
    let size = 0;
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        request.pause();
        reject(new RequestError(413, '请求超过大小限制。'));
        return;
      }
      chunks.push(chunk);
    });
    request.once('error', reject);
    request.once('end', () => {
      try {
        const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size));
        resolveBody(JSON.parse(text));
      } catch {
        reject(new RequestError(400, '请求包含无效 JSON。'));
      }
    });
  });
}

function writeJson(response, status, value) {
  if (response.destroyed || response.writableEnded) return;
  const body = JSON.stringify(value);
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Length': Buffer.byteLength(body),
  });
  response.end(body);
}

function readBearer(request) {
  const authorization = singleHeader(request, 'authorization') ?? '';
  const match = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(authorization);
  if (!match) throw new RequestError(401, '本机执行会话未授权或已过期。');
  return match[1];
}

function sameSecret(left, right) {
  return (
    left.length === right.length &&
    timingSafeEqual(Buffer.from(left, 'ascii'), Buffer.from(right, 'ascii'))
  );
}

function handlePreflight(request, response) {
  const method = singleHeader(request, 'access-control-request-method');
  const header = singleHeader(request, 'access-control-request-headers');
  const privateNetwork = singleHeader(request, 'access-control-request-private-network');
  const headers =
    header === undefined
      ? []
      : header
          .toLowerCase()
          .split(',')
          .map((x) => x.trim());
  if (
    method !== 'POST' ||
    (request.headersDistinct['access-control-request-headers'] && header === undefined) ||
    (request.headersDistinct['access-control-request-private-network'] &&
      privateNetwork !== 'true') ||
    headers.some((name) => name !== 'authorization' && name !== 'content-type')
  ) {
    throw new RequestError(403, '预检请求未获允许。');
  }
  response.writeHead(204, {
    'Access-Control-Allow-Methods': 'POST',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    ...(privateNetwork === 'true' ? { 'Access-Control-Allow-Private-Network': 'true' } : {}),
    'Cache-Control': 'no-store',
  });
  response.end();
}

export function createExecutorServer({ runSandbox, now = Date.now, sessionTtlMs = SESSION_TTL }) {
  if (typeof runSandbox !== 'function') throw new TypeError('缺少本机验证执行器。');
  const sessions = new Map();
  const runIds = new Map();
  let active;
  let reading = 0;
  let shuttingDown;

  const server = createHttpServer(
    { maxHeaderSize: 8192, headersTimeout: 5000, requestTimeout: 10000, keepAliveTimeout: 1000 },
    async (request, response) => {
      const controller = new AbortController();
      response.once('close', () => {
        if (!response.writableEnded) controller.abort();
      });
      try {
        const address = server.address();
        if (
          request.socket.remoteAddress !== HOST ||
          typeof address !== 'object' ||
          address === null ||
          singleHeader(request, 'host') !== HOST + ':' + address.port ||
          singleHeader(request, 'origin') !== ORIGIN
        ) {
          throw new RequestError(403, '请求来源不受允许。');
        }
        response.setHeader('Access-Control-Allow-Origin', ORIGIN);
        response.setHeader(
          'Vary',
          'Origin, Access-Control-Request-Method, Access-Control-Request-Headers, Access-Control-Request-Private-Network',
        );
        if (!ROUTES.has(request.url)) throw new RequestError(404, '本机执行接口不存在。');
        if (shuttingDown) throw new RequestError(503, '本机执行服务正在关闭。');
        if (request.method === 'OPTIONS') {
          handlePreflight(request, response);
          return;
        }
        if (request.method !== 'POST') {
          response.setHeader('Allow', 'POST, OPTIONS');
          throw new RequestError(405, '该接口仅接受 POST。');
        }

        const isConnect = request.url === '/connect';
        const isRun = request.url === '/run';
        const bearer = isConnect ? undefined : readBearer(request);
        if (reading >= 4) throw new RequestError(429, '同时提交的请求过多。');
        reading += 1;
        let payload;
        try {
          payload = await readJson(request, isRun ? RUN_BODY_BYTES : 1024);
        } finally {
          reading -= 1;
        }
        controller.signal.throwIfAborted();
        requireObject(payload, isRun ? ['id', 'scope', 'task', 'files'] : ['scope']);
        const scope = uuid(payload.scope);
        const time = now();
        for (const [key, session] of sessions) {
          if (session.expiresAt > time) continue;
          sessions.delete(key);
          if (active?.session === session) active.controller.abort();
        }
        for (const [id, until] of runIds) {
          if (until <= time) runIds.delete(id);
        }
        const session = sessions.get(scope);
        if (isConnect) {
          if (!session && sessions.size >= 16) throw new RequestError(429, '当前连接数已达上限。');
          if (active && active.session === session) active.controller.abort();
          const next = {
            token: randomBytes(32).toString('base64url'),
            expiresAt: time + sessionTtlMs,
          };
          sessions.set(scope, next);
          writeJson(response, 200, next);
          return;
        }
        if (!session || !sameSecret(bearer, session.token)) {
          throw new RequestError(401, '本机执行会话未授权或已过期。');
        }
        if (!isRun) {
          sessions.delete(scope);
          if (active?.session === session) active.controller.abort();
          writeJson(response, 200, { ok: true });
          return;
        }

        const id = uuid(payload.id);
        if (!TASKS.includes(payload.task)) throw new RequestError(400, '本机任务不在允许列表中。');
        validateFiles(payload.files);
        if (runIds.has(id)) throw new RequestError(409, '此任务编号已执行或正在执行。');
        if (active) throw new RequestError(429, '已有本机任务正在执行。');
        if (runIds.size >= 2048) throw new RequestError(429, '近期提交的本机任务过多。');
        runIds.set(id, time + sessionTtlMs);
        const job = { session, controller };
        active = job;
        const expiry = setTimeout(
          () => {
            if (sessions.get(scope) === session) sessions.delete(scope);
            controller.abort();
          },
          Math.max(0, session.expiresAt - now()),
        );
        expiry.unref();
        try {
          job.promise = Promise.resolve().then(() => {
            controller.signal.throwIfAborted();
            return runSandbox({
              task: payload.task,
              files: payload.files,
              signal: controller.signal,
            });
          });
          const result = await job.promise;
          controller.signal.throwIfAborted();
          writeJson(response, 200, result);
        } finally {
          clearTimeout(expiry);
          active = undefined;
        }
      } catch (error) {
        if (!request.complete && !response.destroyed) response.setHeader('Connection', 'close');
        if (error instanceof RequestError)
          writeJson(response, error.status, { error: error.message });
        else if (controller.signal.aborted) writeJson(response, 409, { error: '本机任务已取消。' });
        else
          writeJson(response, 500, { error: '本机执行失败，请检查 Docker、验证镜像和目录快照。' });
      }
    },
  );
  server.maxConnections = 24;
  server.shutdown = () => {
    if (shuttingDown) return shuttingDown;
    const job = active;
    job?.controller.abort();
    sessions.clear();
    const idle = new Promise((done) => server.close(() => done()));
    server.closeAllConnections();
    shuttingDown = Promise.all([idle, job?.promise?.catch(() => undefined)]);
    return shuttingDown;
  };
  return server;
}

function controlAddress(directory, nonce) {
  return process.platform === 'win32'
    ? '\\\\.\\pipe\\canvas-executor-' + nonce
    : join(directory, nonce.slice(0, 12) + '.sock');
}

function privatePath(stat, directory) {
  return (
    (directory ? stat.isDirectory() : stat.isFile()) &&
    (process.platform === 'win32' || (stat.uid === process.getuid() && (stat.mode & 0o077) === 0))
  );
}

async function readControlState(directory) {
  try {
    const file = join(directory, 'control.json');
    const stat = await lstat(file);
    if (
      !privatePath(await lstat(directory), true) ||
      !privatePath(stat, false) ||
      stat.size > 512
    ) {
      throw new Error('本机控制目录或文件的权限无效。');
    }
    const state = JSON.parse(await readFile(file, 'utf8'));
    if (
      typeof state?.nonce !== 'string' ||
      !HEX.test(state.nonce) ||
      typeof state.secret !== 'string' ||
      !SECRET.test(state.secret)
    ) {
      throw new Error('本机控制记录无效。');
    }
    return state;
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
}

async function listen(server, options) {
  server.listen(options);
  await once(server, 'listening');
}

export async function startExecutor({
  runSandbox,
  port = PORT,
  ipcDirectory = IPC_DIRECTORY,
  ...options
}) {
  const server = createExecutorServer({ runSandbox, ...options });
  await listen(server, { host: HOST, port, exclusive: true });
  const directory = resolve(ipcDirectory);
  const state = {
    nonce: randomBytes(16).toString('hex'),
    secret: randomBytes(32).toString('base64url'),
  };
  const file = join(directory, 'control.json');
  const tempFile = join(directory, state.nonce + '.tmp');
  let transportShutdown;
  let control;
  const stopTransport = () => {
    transportShutdown ??= (async () => {
      try {
        if ((await readControlState(directory))?.nonce === state.nonce) await unlink(file);
      } finally {
        await server.shutdown();
      }
    })();
    return transportShutdown;
  };
  const close = async () => {
    try {
      await stopTransport();
    } finally {
      if (control?.listening) await new Promise((done) => control.close(() => done()));
    }
  };
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    if (!privatePath(await lstat(directory), true)) throw new Error('本机控制目录的权限无效。');
    control = createControlServer((socket) => {
      socket.on('error', () => {});
      socket.setTimeout(5000, () => socket.destroy());
      socket.setEncoding('utf8');
      let input = '';
      socket.on('data', async (chunk) => {
        input += chunk;
        if (input.length > 44) {
          socket.destroy();
          return;
        }
        if (!input.endsWith('\n')) return;
        socket.pause();
        const supplied = input.slice(0, -1);
        if (!SECRET.test(supplied) || !sameSecret(supplied, state.secret)) {
          socket.end('denied\n');
          return;
        }
        try {
          await stopTransport();
          socket.end('ok\n');
        } catch {
          socket.end('failed\n');
        } finally {
          control.close();
        }
      });
    });
    control.maxConnections = 4;
    await listen(control, { path: controlAddress(directory, state.nonce) });
    await writeFile(tempFile, JSON.stringify(state), { flag: 'wx', mode: 0o600 });
    await rename(tempFile, file);
    return { server, close };
  } catch (error) {
    await unlink(tempFile).catch(() => {});
    await close().catch(() => {});
    throw error;
  }
}

export async function stopExecutor(ipcDirectory = IPC_DIRECTORY) {
  const directory = resolve(ipcDirectory);
  const state = await readControlState(directory);
  if (!state) return false;
  const response = await new Promise((done, reject) => {
    const socket = createConnection(controlAddress(directory, state.nonce));
    socket.setTimeout(10000, () => socket.destroy(new Error('本机控制连接超时。')));
    socket.setEncoding('utf8');
    socket.once('connect', () => socket.write(state.secret + '\n'));
    socket.once('error', reject);
    let message = '';
    socket.on('data', (chunk) => {
      message += chunk;
      if (message.length > 16) socket.destroy(new Error('本机控制响应无效。'));
    });
    socket.once('end', () => done(message));
  });
  if (response !== 'ok\n') throw new Error('本机执行服务拒绝关闭请求。');
  return true;
}

async function main(args) {
  if (args.length === 1 && args[0] === '--help') {
    console.log('用法：node scripts/local-executor/server.mjs [--help | --stop]');
    console.log('本机执行服务监听 http://127.0.0.1:17862，允许 http://localhost:8081。');
    return;
  }
  if (args.length === 1 && args[0] === '--stop') {
    const stopped = await stopExecutor();
    console.log(stopped ? '本机执行服务已关闭。' : '没有找到运行中的本机执行服务。');
    return;
  }
  if (args.length) throw new Error('命令行参数无效。');
  const { close } = await startExecutor({ runSandbox: dockerRunner });
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => {
      void close().catch(() => {
        process.exitCode = 1;
      });
    });
  }
  console.log('本机执行服务已启动：http://127.0.0.1:17862');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(() => {
    console.error('本机执行服务命令失败，请检查参数、控制目录或端口占用。');
    process.exitCode = 1;
  });
}
