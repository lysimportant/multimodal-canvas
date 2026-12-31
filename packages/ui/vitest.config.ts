import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

if (process.platform === 'win32') {
  const vitestTempRoot = fileURLToPath(new URL('../../.local-tests/vitest/ui/', import.meta.url));
  mkdirSync(vitestTempRoot, { recursive: true });
  process.env.TEMP = vitestTempRoot;
  process.env.TMP = vitestTempRoot;
  process.env.TMPDIR = vitestTempRoot;
}

export default defineConfig({
  test: {
    environment: 'jsdom',
    setupFiles: ['./test-setup.ts'],
    restoreMocks: true,
    clearMocks: true,
  },
});
