/**
 * Claude Code 外部代码助手适配器（packages/worker）
 * 优先走 claude-agent-acp；未安装时降级只读计划模式（--permission-mode plan，经 stdin 传 Prompt 防命令注入）。
 */
import { createStandardAcpAdapter } from './acpBase.js';

export const claudeAdapter = createStandardAcpAdapter({
  id: 'claude',
  displayName: 'Claude Code',
  acpCandidates: [{ command: 'claude-agent-acp', args: [] }],
  cliFallback: {
    command: 'claude',
    // 严格锁死只读 plan 权限模式并通过 stdin 传 Prompt，绝不绕过 ApprovalGate 改盘，亦无 cmd.exe 参数注入风险
    args: ['--print', '--permission-mode', 'plan', '--output-format', 'stream-json'],
  },
});
