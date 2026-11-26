import { defineConfig } from 'vitest/config';
import { join } from 'path';

export default defineConfig({
  test: {
    include: ['test/**/*.test.{ts,js}'],
    globalSetup: ['test/globalSetup.ts'],
    setupFiles: ['test/setupTempDirs.ts'],
    // Many tests start a DuckDB worker: on a busy machine that alone can take
    // longer than vitest's defaults (5 s per test, 10 s per hook)
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
  resolve: {
    alias: {
      vscode: join(__dirname, 'test', '__mocks__', 'vscode.ts'),
    },
  },
});
