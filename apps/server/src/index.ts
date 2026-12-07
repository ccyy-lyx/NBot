/**
 * NBot 云端中枢服务进程入口
 * 职责：自动加载本地 .env（不存在时静默跳过）、启动 Fastify HTTP + WebSocket 服务，并处理优雅停机信号。
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.js';

function loadLocalEnvIfPresent(): void {
  if (typeof process.loadEnvFile !== 'function') return;
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  // 依次兼容仓库根目录 .env 与 apps/server/.env（npm workspaces 运行时 cwd 位于子包目录）
  const candidates = [
    path.resolve(currentDir, '../../../.env'),
    path.resolve(currentDir, '../.env'),
  ];
  for (const envPath of candidates) {
    try {
      process.loadEnvFile(envPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw err;
      }
    }
  }
}

async function bootstrap() {
  loadLocalEnvIfPresent();
  const host = process.env.HOST ?? '0.0.0.0';
  const port = Number(process.env.PORT ?? 3001);

  const bundle = await createApp({
    logger: true,
    autoMigrate: true,
  });

  await bundle.app.listen({ host, port });

  const shutdown = async () => {
    await bundle.close();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

bootstrap().catch((err) => {
  console.error('NBot 服务启动失败：', err);
  process.exit(1);
});
