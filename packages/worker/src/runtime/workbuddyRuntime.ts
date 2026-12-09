/**
 * WorkBuddy 持久 ACP 运行时（packages/worker，S9）
 * 职责：以 `codebuddy --acp` 接入 WorkBuddy，并挂载工具代理（fs/terminal 全部经审批）；
 * 与旧 adapters/workbuddy.ts 使用不同实现标识，保留旧路径回退。
 */
import type { PathGuard } from '../pathGuard.js';
import { AcpRuntime } from './acpRuntime.js';
import { WorkbuddyToolProxy } from './workbuddyToolProxy.js';

export interface WorkbuddyRuntimeOptions {
  pathGuard: PathGuard;
  /** 可注入绝对路径/命令名，默认 codebuddy-acp-server */
  command?: string;
  /** 默认空；旧版通用入口可用 ['--acp'] */
  args?: string[];
  env?: Record<string, string>;
}

export function createWorkbuddyRuntime(
  options: WorkbuddyRuntimeOptions
): AcpRuntime {
  return new AcpRuntime({
    id: 'workbuddy',
    implementation: 'workbuddy-acp',
    providerLabel: 'WorkBuddy (ACP)',
    command: options.command ?? 'codebuddy-acp-server',
    args: options.args ?? [],
    env: options.env,
    runtimeKind: 'acp',
    unavailableReasonCode:
      'CODEBUDDY_ACP_UNAVAILABLE: 本机未安装 codebuddy-acp-server 或未登录，无法启用 WorkBuddy ACP',
    toolProxy: new WorkbuddyToolProxy(options.pathGuard),
  });
}
