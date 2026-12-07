/**
 * WorkBuddy（CodeBuddy）外部代码助手适配器（packages/worker）
 * 对接 @tencent-ai/codebuddy-code 原生 codebuddy --acp。
 */
import { createStandardAcpAdapter } from './acpBase.js';

export const workbuddyAdapter = createStandardAcpAdapter({
  id: 'workbuddy',
  displayName: 'WorkBuddy',
  acpCandidates: [{ command: 'codebuddy', args: ['--acp'] }],
});
