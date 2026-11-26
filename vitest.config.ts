import { defineConfig } from 'vitest/config';
import { join } from 'path';

export default defineConfig({
  test: {
    include: ['test/**/*.test.{ts,js}'],
    globalSetup: ['test/globalSetup.ts'],
    setupFiles: ['test/setupTempDirs.ts'],
  },
  resolve: {
    alias: {
      vscode: join(__dirname, 'test', '__mocks__', 'vscode.ts'),
    },
  },
});
