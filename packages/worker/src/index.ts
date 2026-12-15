/**
 * 主力电脑本地开发代理（packages/worker）统一导出入口
 * 职责：可脱离 Tauri 独立运行（headless），供桌面端边车托管与阶段 4 自动化集成测试复用。
 */
import type { CodeAgentId } from '@nbot/shared';
import type { CodingAgentAdapter } from './adapters/acpBase.js';
import { WorkerClient, type WorkerClientOptions } from './client.js';

export * from './pathGuard.js';
export * from './diffBuilder.js';
export * from './approvalGate.js';
export * from './permissionPolicy.js';
export * from './workflowEngine.js';
export * from './adapters/index.js';
export * from './runtime/types.js';
export * from './runtime/contextFiles.js';
export * from './runtime/eventNormalizer.js';
export * from './runtime/sessionManager.js';
export * from './runtime/index.js';
export * from './runtime/defaultRegistry.js';
export * from './client.js';
export * from './installIdentity.js';
export * from './eventArtifact.js';

/** 本地 Worker 运行配置 */
export interface WorkerConfig extends WorkerClientOptions {
  /** 可选自定义适配器覆写 */
  adapterOverrides?: Partial<Record<CodeAgentId, CodingAgentAdapter>>;
}

/** 本地 Worker 运行句柄 */
export interface WorkerRuntime {
  readonly config: WorkerConfig;
  readonly client: WorkerClient;
  start(): Promise<void>;
  stop(): Promise<void>;
}

/** 创建可独立运行的本地 Worker 实例 */
export function createWorkerRuntime(config: WorkerConfig): WorkerRuntime {
  const client = new WorkerClient(config);
  return {
    config,
    client,
    start: () => client.start(),
    stop: () => client.stop(),
  };
}
