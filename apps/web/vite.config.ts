import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import type { Plugin } from 'vite';
import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import { loveTvSeo } from './seo-build';

// Vitest 将转换缓存放到 os.tmpdir()。Windows 下 Turbo 组合任务的临时目录
// 可能被宿主策略拒绝创建，固定到仓库内的忽略目录可保持单机和 CI 路径一致。
if (process.platform === 'win32') {
  const vitestTempRoot = fileURLToPath(new URL('../../.local-tests/vitest/web', import.meta.url));
  mkdirSync(vitestTempRoot, { recursive: true });
  process.env.TEMP = vitestTempRoot;
  process.env.TMP = vitestTempRoot;
  process.env.TMPDIR = vitestTempRoot;
}

// 保留设置、管理和工作台专用的组件边界，让 Rollup 按实际调用者拆分。
const deferredUiComponents = new Set([
  'table',
  'tree',
  'pagination',
  'radio',
  'result',
  'tag',
  'collapse',
  'auto-complete',
]);

function appBuildVersion(buildId: string): Plugin {
  return {
    name: 'app-build-version',
    apply: 'build',
    generateBundle() {
      this.emitFile({
        type: 'asset',
        fileName: 'version.json',
        source: `${JSON.stringify({ buildId })}\n`,
      });
    },
  };
}

export default defineConfig(({ command }) => {
  const appBuildId =
    command === 'build'
      ? process.env.APP_BUILD_ID?.trim() ||
        `${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`
      : 'dev';

  return {
    define: {
      __APP_BUILD_ID__: JSON.stringify(appBuildId),
    },
    plugins: [tailwindcss(), react(), loveTvSeo(), appBuildVersion(appBuildId)],
    server: {
      port: Number(process.env.WEB_PORT ?? 5173),
    },
    build: {
      rollupOptions: {
        output: {
          onlyExplicitManualChunks: true,
          manualChunks(id, { getModuleInfo }) {
            // 忽略已被 tree-shaking 移除的转导出，避免引入空依赖和循环分包。
            if (!getModuleInfo(id)?.isIncluded) return;
            const path = id.replace(/\\/g, '/');
            if (
              /\/node_modules\/(react|react-dom|scheduler)\//.test(path) ||
              path.includes('commonjsHelpers.js')
            )
              return 'vendor-react';
            if (path.includes('/node_modules/zod/')) return 'vendor-validation';
            if (path.includes('/node_modules/@xyflow/') || /\/node_modules\/d3-[^/]+\//.test(path))
              return 'vendor-canvas-graph';
            if (path.includes('/node_modules/lucide-react/')) return 'vendor-icons';
            const ui = path.match(/\/node_modules\/(antd\/es|@rc-component)\/([^/]+)\//);
            if (ui && !deferredUiComponents.has(ui[2]!)) {
              return ui[1] === 'antd/es' ? 'vendor-ui' : 'vendor-ui-core';
            }
            if (
              /\/node_modules\/(@ant-design|@babel|@emotion|clsx|react-is|is-mobile|stylis)\//.test(
                path,
              )
            )
              return 'vendor-ui-core';
            if (path.includes('/apps/web/src/assistant/')) return 'canvas-assistant';
            if (
              /\/apps\/web\/src\/workspace\/(AssetNode|NodeQuickEditor|WorkflowCanvas|canvas-motion-node|ResourcePanel)\.tsx$/.test(
                path,
              )
            )
              return 'canvas-nodes';
          },
        },
      },
    },
    test: {
      environment: 'jsdom',
      testTimeout: 15_000,
      setupFiles: ['../../packages/ui/test-setup.ts'],
      restoreMocks: true,
      clearMocks: true,
      exclude: ['e2e/**', 'node_modules/**'],
    },
  };
});
