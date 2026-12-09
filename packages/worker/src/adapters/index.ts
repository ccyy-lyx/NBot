/**
 * 7 大外部代码助手统一注册中心（packages/worker）
 * 职责：聚合 Codex / Claude Code / Cursor / WorkBuddy / agy / dsh / OpenCode 全部 7 个适配器，
 * 支持单助手失败隔离（某工具未安装仅标不可用，绝不影响其余助手探测与运行）及测试注入 Mock 适配器。
 */
import {
  CODE_AGENT_DISPLAY_NAMES,
  CODE_AGENT_IDS,
  type CodeAgentId,
  type CodeAgentStatusDto,
} from '@nbot/shared';
import type { CodingAgentAdapter } from './acpBase.js';
import { agyAdapter } from './agy.js';
import { claudeAdapter } from './claude.js';
import { codexAdapter } from './codex.js';
import { cursorAdapter } from './cursor.js';
import { dshAdapter } from './dsh.js';
import { opencodeAdapter } from './opencode.js';
import { workbuddyAdapter } from './workbuddy.js';

export * from './acpBase.js';
export {
  agyAdapter,
  claudeAdapter,
  codexAdapter,
  cursorAdapter,
  dshAdapter,
  opencodeAdapter,
  workbuddyAdapter,
};

export function createAdapterRegistry(
  overrides?: Partial<Record<CodeAgentId, CodingAgentAdapter>>
): Record<CodeAgentId, CodingAgentAdapter> {
  return {
    codex: overrides?.codex ?? codexAdapter,
    claude: overrides?.claude ?? claudeAdapter,
    cursor: overrides?.cursor ?? cursorAdapter,
    workbuddy: overrides?.workbuddy ?? workbuddyAdapter,
    agy: overrides?.agy ?? agyAdapter,
    dsh: overrides?.dsh ?? dshAdapter,
    opencode: overrides?.opencode ?? opencodeAdapter,
  };
}

/** 并行探测全部 7 个外部代码助手状态，单个探测异常严格隔离降级为不可用 */
export async function detectAllAgents(
  registry: Record<CodeAgentId, CodingAgentAdapter>
): Promise<Record<CodeAgentId, CodeAgentStatusDto>> {
  const entries = await Promise.all(
    CODE_AGENT_IDS.map(async (id): Promise<[CodeAgentId, CodeAgentStatusDto]> => {
      try {
        const st = await registry[id].detect();
        return [id, st];
      } catch (err) {
        return [
          id,
          {
            id,
            name: CODE_AGENT_DISPLAY_NAMES[id],
            ready: false,
            reason: err instanceof Error ? err.message : '探测异常',
            transport: registry[id].preferredTransport,
          },
        ];
      }
    })
  );
  return Object.fromEntries(entries) as Record<CodeAgentId, CodeAgentStatusDto>;
}
