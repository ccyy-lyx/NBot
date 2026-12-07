/**
 * Cursor 外部代码助手适配器（packages/worker）
 * 对接 cursor-agent acp（兼容 agent acp）。
 */
import { createStandardAcpAdapter } from './acpBase.js';

export const cursorAdapter = createStandardAcpAdapter({
  id: 'cursor',
  displayName: 'Cursor',
  acpCandidates: [
    { command: 'cursor-agent', args: ['acp'] },
    { command: 'agent', args: ['acp'] },
  ],
});
