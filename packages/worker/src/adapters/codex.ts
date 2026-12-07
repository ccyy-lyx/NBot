/**
 * Codex 外部代码助手适配器（packages/worker）
 * 优先走 codex-acp（JSON-RPC 2.0 over stdio）；未安装时降级只读沙箱模式（--sandbox read-only，经 stdin 传 Prompt 防命令注入）。
 */
import { createStandardAcpAdapter } from './acpBase.js';

export const codexAdapter = createStandardAcpAdapter({
  id: 'codex',
  displayName: 'Codex',
  acpCandidates: [{ command: 'codex-acp', args: [] }],
  cliFallback: {
    command: 'codex',
    // 严格锁死只读沙箱并通过 stdin 传 Prompt，绝不绕过 ApprovalGate 擅自修改本地磁盘，亦无 cmd.exe 参数注入风险
    args: ['exec', '--sandbox', 'read-only', '--json', '-'],
  },
});
