/**
 * Claude Code 持久 ACP 运行时工厂（packages/worker）
 * 职责：用官方 claude-agent-acp bridge 承载 Claude Code 的原生会话、多轮、Worker 重启续接与审批。
 * 上层 RuntimeKind 沿用 'acp'，实现标识固定为 'claude-agent-acp'，与旧 ACP / 只读 CLI 区分。
 * 本工厂不提供只读 CLI 回退：入口缺失时显式返回 CLAUDE_AGENT_ACP_UNAVAILABLE，由上层决定降级展示。
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { CodeAgentId, CodeAgentCapabilitiesDto, CodeModelOptionSelection } from '@nbot/shared';
import { AcpRuntime, type AcpRuntimeOptions } from './acpRuntime.js';
import {
  applyClaudeContextSuffix,
  loadClaudeManifest,
  mergeClaudeManifest,
} from './claudeManifest.js';

const execFileAsync = promisify(execFile);

/**
 * 读取本机 Claude Code 版本（形如 `2.1.337 (Claude Code)`）。
 * 不能用 claude-agent-acp 的版本（0.115.x），它与 T3 清单的 2.1.x 版本线不同源。
 */
async function detectClaudeCodeVersion(): Promise<string | undefined> {
  const args = ['--version'];
  try {
    const { stdout, stderr } =
      process.platform === 'win32'
        ? await execFileAsync('cmd.exe', ['/d', '/s', '/c', 'claude', ...args], {
            timeout: 5000,
            windowsHide: true,
          })
        : await execFileAsync('claude', args, {
            timeout: 5000,
            windowsHide: true,
          });
    const line = (stdout || stderr).split(/\r?\n/)[0]?.trim();
    return line || undefined;
  } catch {
    return undefined;
  }
}

/** Claude ACP 包装：模型列表来自 ACP，档位用 T3 MIT 清单补齐 */
class ClaudeAcpRuntime extends AcpRuntime {
  /** Context 不是 ACP configOption，而是模型 ID 后缀；由清单声明后缀规则 */
  public override encodeModelValue(
    model: string,
    modelOptions: CodeModelOptionSelection[]
  ): string {
    return applyClaudeContextSuffix(model, modelOptions);
  }

  public override isModelEncodedOption(id: string): boolean {
    return id === 'contextWindow';
  }

  public async listCapabilities(options?: {
    cwd?: string;
    refresh?: boolean;
  }): Promise<CodeAgentCapabilitiesDto> {
    const base = await super.listCapabilities(options);
    const localVersion = await detectClaudeCodeVersion();
    return mergeClaudeManifest(base, loadClaudeManifest(), localVersion);
  }
}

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
  return new ClaudeAcpRuntime(runtimeOptions);
}
