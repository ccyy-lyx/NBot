/**
 * dsh（DeepSeek CLI）外部代码助手适配器（packages/worker）
 * 对接 dsh --profile acp 原生 ACP 接口。
 */
import { createStandardAcpAdapter } from './acpBase.js';

export const dshAdapter = createStandardAcpAdapter({
  id: 'dsh',
  displayName: 'dsh',
  acpCandidates: [
    { command: 'dsh-acp', args: [] },
    { command: 'dsh', args: ['--profile', 'acp'] },
  ],
});
