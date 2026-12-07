import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const currentDir = path.dirname(fileURLToPath(import.meta.url));

// Vite 6 前端构建配置：集成 React 19、Tailwind CSS v4 与本地联调代理
export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      '@nbot/shared': path.resolve(currentDir, '../../packages/shared/src/index.ts'),
    },
  },
  build: {
    rollupOptions: {
      output: {
        // 拆分三方基础依赖与主人专属 Code 模块为独立分片，提升移动端首屏复用并保持单包体量健康
        manualChunks(id) {
          if (id.includes('node_modules/react/') || id.includes('node_modules/react-dom/')) {
            return 'react';
          }
          if (id.includes('node_modules/lucide-react')) {
            return 'icons';
          }
          if (id.includes('node_modules/zod') || id.includes('node_modules/uqr')) {
            return 'vendor';
          }
          if (
            id.includes('CodeThread') ||
            id.includes('ApprovalDiffCard') ||
            id.includes('WorkflowSkillDropdown') ||
            id.includes('WorkerStatusPopover') ||
            id.includes('InjectWorkflowModal') ||
            id.includes('NotifyChannelCard')
          ) {
            return 'code-workbench';
          }
          return undefined;
        },
      },
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:3001',
        changeOrigin: true,
      },
      '/ws': {
        target: 'ws://127.0.0.1:3001',
        ws: true,
      },
    },
  },
});
