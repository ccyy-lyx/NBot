/**
 * 默认原生运行时注册（packages/worker）
 * 职责：按通道能力注册 Codex / OpenCode / Cursor / agy / dsh / WorkBuddy / Claude；
 * 旧 adapters/* 仍由 WorkerClient 保留为 ACP/CLI 回退。dsh SDK 默认关闭。
 */
import os from 'node:os';
import path from 'node:path';
import type { AgentRuntime } from './types.js';
import type { PathGuard } from '../pathGuard.js';
import { CodexAppServerRuntime } from './codexAppServerRuntime.js';
import { OpenCodeServerRuntime } from './opencodeServerRuntime.js';
import { CursorSdkRuntime } from './cursorSdkRuntime.js';
import { AcpRuntime } from './acpRuntime.js';
import { createClaudeAcpRuntime } from './claudeAcpRuntime.js';
import { createWorkbuddyRuntime } from './workbuddyRuntime.js';
import { DshSdkRuntime } from './dshSdkRuntime.js';
import { resolveNbotHome } from './attachments.js';

export interface DefaultWorkerRuntimesOptions {
  pathGuard: PathGuard;
  /** dsh SDK 默认关闭；只有显式开关且门禁通过才启用 */
  dshSdkEnabled?: boolean;
  codexCommand?: string;
  opencodeCommand?: string;
  cursorCommand?: string;
  agyCommand?: string;
  dshCommand?: string;
  claudeCommand?: string;
  workbuddyCommand?: string;
}

export function createDefaultWorkerRuntimes(
  options: DefaultWorkerRuntimesOptions
): AgentRuntime[] {
  const nbotHome = resolveNbotHome();
  const dshHome = path.join(nbotHome, 'dsh');
  return [
    new CodexAppServerRuntime(
      options.codexCommand ? { command: options.codexCommand } : undefined
    ),
    new OpenCodeServerRuntime(
      options.opencodeCommand
        ? { command: options.opencodeCommand }
        : undefined
    ),
    new CursorSdkRuntime(
      options.cursorCommand ? { command: options.cursorCommand } : undefined
    ),
    new AcpRuntime({
      id: 'agy',
      implementation: 'agy-acp',
      providerLabel: 'Antigravity (ACP)',
      command: options.agyCommand ?? 'agy',
      args: ['acp'],
      runtimeKind: 'acp',
      unavailableReasonCode:
        'AGY_ACP_UNAVAILABLE: 本机未安装 agy 或未登录，无法启用 Antigravity ACP',
    }),
    new AcpRuntime({
      id: 'dsh',
      implementation: 'dsh-acp',
      providerLabel: 'DeepSeek Harness (ACP)',
      command: options.dshCommand ?? 'dsh',
      args: ['--profile', 'acp'],
      env: { DSH_HOME: dshHome },
      runtimeKind: 'acp',
      unavailableReasonCode:
        'DSH_ACP_UNAVAILABLE: 本机未安装 dsh 或未完成登录，无法启用 DeepSeek Harness ACP',
    }),
    createWorkbuddyRuntime({
      pathGuard: options.pathGuard,
      command: options.workbuddyCommand,
    }),
    createClaudeAcpRuntime(
      options.claudeCommand ? { command: options.claudeCommand } : undefined
    ),
    new DshSdkRuntime({ enabled: options.dshSdkEnabled === true }),
  ];
}

/** 保留给测试/诊断：本机平台信息，不含凭据 */
export function describeWorkerHost(): {
  hostname: string;
  platform: string;
} {
  return { hostname: os.hostname(), platform: process.platform };
}
