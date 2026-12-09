/**
 * 原生运行时注册表（packages/worker）
 * 职责：按 Agent 与实现标识选路；区分官方 ACP、旧 ACP 与只读 CLI。
 * 旧 adapters/* 保留为 ACP/CLI 回退，本注册表只承载持久原生运行时。
 */
import type { CodeAgentId, RuntimeKind } from '@nbot/shared';
import type { AgentRuntime, RuntimeStatus } from './types.js';

export class RuntimeRegistry {
  private readonly byAgent = new Map<CodeAgentId, AgentRuntime[]>();

  public register(runtime: AgentRuntime): void {
    const list = this.byAgent.get(runtime.id) ?? [];
    // 同一实现重复注册时后注册覆盖（便于测试注入）
    const index = list.findIndex(
      (r) =>
        r.runtimeKind === runtime.runtimeKind &&
        r.implementation === runtime.implementation
    );
    if (index >= 0) {
      list[index] = runtime;
    } else {
      list.push(runtime);
    }
    this.byAgent.set(runtime.id, list);
  }

  public resolve(
    agentId: CodeAgentId,
    runtimeKind?: RuntimeKind | null
  ): AgentRuntime | undefined {
    const list = this.byAgent.get(agentId) ?? [];
    if (runtimeKind) {
      return list.find((r) => r.runtimeKind === runtimeKind);
    }
    // 默认优先返回原生运行时（注册顺序由 createDefaultRuntimeRegistry 决定）
    return list[0];
  }

  public list(agentId: CodeAgentId): AgentRuntime[] {
    return [...(this.byAgent.get(agentId) ?? [])];
  }

  public all(): AgentRuntime[] {
    return [...this.byAgent.values()].flat();
  }

  public async detectAll(): Promise<
    Partial<Record<CodeAgentId, RuntimeStatus>>
  > {
    const result: Partial<Record<CodeAgentId, RuntimeStatus>> = {};
    for (const [agentId, runtimes] of this.byAgent.entries()) {
      for (const runtime of runtimes) {
        try {
          result[agentId] = await runtime.detect();
          if (result[agentId]?.ready) break;
        } catch (err) {
          result[agentId] = {
            ready: false,
            reason: err instanceof Error ? err.message : String(err),
          };
        }
      }
    }
    return result;
  }
}

export function createRuntimeRegistry(
  runtimes: AgentRuntime[] = []
): RuntimeRegistry {
  const registry = new RuntimeRegistry();
  for (const runtime of runtimes) registry.register(runtime);
  return registry;
}
