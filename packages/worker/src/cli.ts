/**
 * 本地 Worker 边车进程 CLI 启动入口（packages/worker，供 Tauri 2 桌面端 WorkerSupervisor 或命令行独立运行）
 * 职责：读取环境变量配置并启动反向出站连接至云端 Hub，收到 SIGINT/SIGTERM 时优雅停机并清零所有挂起审批。
 */
import { createWorkerRuntime } from './index.js';

function parseAuthorizedDirs(raw: string | undefined): string[] {
  if (!raw) return [];
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed)) {
        return parsed.map((v) => String(v).trim()).filter(Boolean);
      }
    } catch {
      // 回退按分隔符拆解
    }
  }
  const sep = process.platform === 'win32' ? ';' : ':';
  return trimmed
    .split(sep)
    .map((s) => s.trim())
    .filter(Boolean);
}

async function main(): Promise<void> {
  const hubWsUrl = process.env.NBOT_HUB_WS_URL?.trim();
  const workerToken =
    process.env.NBOT_WORKER_TOKEN?.trim() || process.env.WORKER_TOKEN?.trim();
  const nodeKey = process.env.NBOT_NODE_KEY?.trim() || 'primary-pc';

  if (!hubWsUrl || !workerToken) {
    console.error(
      '[NBot Worker] 缺少必填环境变量 NBOT_HUB_WS_URL 或 NBOT_WORKER_TOKEN，无法连接云端中枢。'
    );
    process.exit(1);
  }

  const runtime = createWorkerRuntime({
    hubWsUrl,
    workerToken,
    nodeKey,
    authorizedDirs: [],
    readOnlyDirs: parseAuthorizedDirs(process.env.NBOT_AUTHORIZED_DIRS),
    codingFlowSourcePath: process.env.CODING_FLOW_SOURCE_PATH?.trim() || undefined,
  });

  const shutdown = async (signal: string) => {
    console.warn(`[NBot Worker] 收到退出信号 ${signal}，正在安全停止在途任务...`);
    try {
      await runtime.stop();
    } finally {
      process.exit(0);
    }
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  await runtime.start();
  console.warn(`[NBot Worker] 已主动反向连接云端中枢（nodeKey=${nodeKey}）。`);
}

main().catch((err) => {
  console.error(
    '[NBot Worker] 启动失败：',
    err instanceof Error ? err.message : String(err)
  );
  process.exit(1);
});
