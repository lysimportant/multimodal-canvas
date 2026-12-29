import { randomBytes } from 'node:crypto';
import tailwindcss from '@tailwindcss/vite';
import type { Plugin } from 'vite';
import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import { loveTvSeo } from './seo-build';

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
    test: {
      environment: 'jsdom',
      setupFiles: ['../../packages/ui/test-setup.ts'],
      restoreMocks: true,
      clearMocks: true,
      exclude: ['e2e/**', 'node_modules/**'],
    },
  };
});
