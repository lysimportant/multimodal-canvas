import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const server = fileURLToPath(new URL('./server.mjs', import.meta.url));
const child = spawn(process.execPath, [server], {
  detached: true,
  windowsHide: true,
  stdio: ['ignore', 'pipe', 'ignore'],
});

// The server announces readiness only after HTTP and its private stop channel are listening.
let ready = false;
child.stdout.once('data', () => {
  ready = true;
  child.stdout.destroy();
  child.unref();
  console.log('本地执行器已在后台启动。请在 http://localhost:8081 的助手文件夹中连接。');
});
child.once('error', () => {
  console.error('无法启动本地执行器，请检查 Node.js。');
  process.exitCode = 1;
});
child.once('close', () => {
  if (!ready) {
    console.error('启动未成功。若执行器已在运行，可直接连接。否则请检查端口 17862。');
    process.exitCode = 1;
  }
});
