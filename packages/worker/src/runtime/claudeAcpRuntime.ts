/**
 * Claude Code 持久 ACP 运行时工厂（packages/worker）
 * 职责：用官方 claude-agent-acp bridge 承载 Claude Code 的原生会话、多轮、Worker 重启续接与审批。
 * 上层 RuntimeKind 沿用 'acp'，实现标识固定为 'claude-agent-acp'，与旧 ACP / 只读 CLI 区分。
 * 本工厂不提供只读 CLI 回退：入口缺失时显式返回 CLAUDE_AGENT_ACP_UNAVAILABLE，由上层决定降级展示。
 */
import type { CodeAgentId } from '@nbot/shared';
import { AcpRuntime, type AcpRuntimeOptions } from './acpRuntime.js';

/** Claude 持久 ACP 工厂参数：命令可注入，便于测试与自定义安装路径 */
export interface ClaudeAcpRuntimeOptions {
  /** 覆盖默认命令（字符串或异步解析函数） */
  command?: string | (() => Promise<string | null>);
  /** 候选命令列表；未显式指定 command 时取第一个 */
  commands?: string[];
  args?: string[];
  env?: Record<string, string>;
  detectVersionArgs?: string[];
}

/**
 * 创建 Claude Code 持久 ACP 运行时。
 * 默认命令为 claude-agent-acp；缺失时 detect() 返回 ready:false 且原因为
 * 'CLAUDE_AGENT_ACP_UNAVAILABLE'，绝不静默回退到只读 CLI。
 */
export function createClaudeAcpRuntime(
  options: ClaudeAcpRuntimeOptions = {}
): AcpRuntime {
  const candidates =
    options.commands && options.commands.length > 0
      ? options.commands
      : ['claude-agent-acp'];
  const command =
    options.command ??
    candidates[0] ??
    'claude-agent-acp';

  const runtimeOptions: AcpRuntimeOptions = {
    id: 'claude' as CodeAgentId,
    implementation: 'claude-agent-acp',
    providerLabel: 'Claude Code (ACP)',
    command,
    args: options.args ?? [],
    env: options.env ?? {},
    runtimeKind: 'acp',
    detectVersionArgs: options.detectVersionArgs ?? ['--version'],
    unavailableReasonCode: 'CLAUDE_AGENT_ACP_UNAVAILABLE',
  };
  return new AcpRuntime(runtimeOptions);
}
