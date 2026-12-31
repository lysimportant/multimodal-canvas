import { defineConfig } from 'vitest/config';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// 与 Web 测试保持相同的可写临时目录，避免 Windows Turbo 任务在系统 Temp
// 创建 Vitest 转换目录时触发 EPERM。
if (process.platform === 'win32') {
  const vitestTempRoot = fileURLToPath(new URL('../../.local-tests/vitest/api', import.meta.url));
  mkdirSync(vitestTempRoot, { recursive: true });
  process.env.TEMP = vitestTempRoot;
  process.env.TMP = vitestTempRoot;
  process.env.TMPDIR = vitestTempRoot;
}

/** API 测试通过环境变量切换 Provider 和部署模式，文件间必须串行隔离 process.env。 */
export default defineConfig({
  test: {
    fileParallelism: false,
    env: {
      NODE_ENV: 'test',
      RUN_SERVICE: 'memory',
      WORKER_PROVIDER: 'mock',
      // 单测不继承本机真实认证配置；认证用例自行显式注入合成凭据。
      API_AUTH_TOKEN: '',
      API_JWT_SECRET: '',
      // 测试默认固定开发端口，避免仓库根目录 .env 的本地端口覆盖 CORS 默认契约。
      WEB_PORT: '5173',
    },
  },
});
