import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.dirname(fileURLToPath(import.meta.url));

// 根测试配置：按后端/Worker（Node 环境）与前端（jsdom 环境）划分多测试工程
export default defineConfig({
  resolve: {
    alias: {
      '@nbot/shared': path.resolve(rootDir, 'packages/shared/src/index.ts'),
      '@nbot/worker': path.resolve(rootDir, 'packages/worker/src/index.ts'),
    },
  },
  test: {
    // 限制同时启动的嵌入式 PGlite WASM 与 jsdom 并发进程数，避免低内存机器或 Windows 出现并发 OOM
    maxWorkers: 3,
    minWorkers: 1,
    projects: [
      {
        extends: true,
        test: {
          name: 'node-suites',
          environment: 'node',
          include: [
            'packages/shared/tests/**/*.test.ts',
            'packages/worker/tests/**/*.test.ts',
            'apps/server/tests/**/*.test.ts',
          ],
          testTimeout: 30000,
        },
      },
      {
        extends: true,
        plugins: [react()],
        test: {
          name: 'web-suites',
          environment: 'jsdom',
          globals: true,
          setupFiles: [path.resolve(rootDir, 'apps/web/tests/setup.ts')],
          include: [
            'apps/web/tests/**/*.test.{ts,tsx}',
            'apps/web/src/**/*.test.{ts,tsx}',
          ],
          testTimeout: 20000,
        },
      },
    ],
  },
});
