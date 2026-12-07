/**
 * agy（Antigravity）外部代码助手适配器（packages/worker）
 * 对接本机 agy / antigravity-acp 原生 ACP 接口。
 */
import { createStandardAcpAdapter } from './acpBase.js';

export const agyAdapter = createStandardAcpAdapter({
  id: 'agy',
  displayName: 'agy',
  acpCandidates: [
    { command: 'antigravity-acp', args: [] },
    { command: 'agy', args: ['acp'] },
  ],
});
