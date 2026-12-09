/**
 * OpenCode 外部代码助手适配器（packages/worker）
 * 对接本机 `opencode acp` 提供的 ACP v1（JSON-RPC 2.0 over stdio）服务；
 * 未安装或未登录时由 detect 标为不可用，不影响其余助手。
 */
import { createStandardAcpAdapter } from './acpBase.js';

export const opencodeAdapter = createStandardAcpAdapter({
  id: 'opencode',
  displayName: 'OpenCode',
  acpCandidates: [{ command: 'opencode', args: ['acp'] }],
});
