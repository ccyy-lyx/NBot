import { describe, expect, it } from 'vitest';
import { SessionManager } from '../src/runtime/sessionManager.js';
import { buildDefaultCapabilities } from '../src/index.js';
import type {
  AgentEvent,
  AgentRuntime,
  AgentSession,
  SessionOptions,
  TurnInput,
} from '../src/runtime/types.js';

function makeSession(ref: string): AgentSession {
  return {
    externalRef: ref,
    runtimeKind: 'acp',
    implementation: 'mock',
    async *send(_input: TurnInput): AsyncIterable<AgentEvent> {
      yield { eventId: 'e1', kind: 'done', content: 'ok' };
    },
    async respondApproval() {},
    async cancel() {},
    async close() {},
  };
}

describe('R2 Worker 权限变化重建运行时', () => {
  it('权限模式纳入复用比较，降权时续接新受限会话', async () => {
    const opened: SessionOptions[] = [];
    const resumed: SessionOptions[] = [];
    const runtime: AgentRuntime = {
      id: 'codex',
      runtimeKind: 'acp',
      implementation: 'mock',
      async detect() {
        return { ready: true };
      },
      async openSession(options: SessionOptions) {
        opened.push(options);
        return makeSession('thread-1');
      },
      async resumeSession(ref: string, options: SessionOptions) {
        resumed.push(options);
        return makeSession(ref);
      },
      async listCapabilities() {
        return buildDefaultCapabilities({
          agentId: 'codex',
          runtimeKind: 'acp',
          implementation: 'mock',
          providerLabel: 'mock',
          models: [],
          supportsResume: true,
        });
      },
    };
    const manager = new SessionManager();
    await manager.open(runtime, {
      nbotSessionId: 's1',
      cwd: 'D:/repo',
      permissionMode: 'full',
    });
    const { session } = await manager.ensure(
      runtime,
      {
        nbotSessionId: 's1',
        cwd: 'D:/repo',
        permissionMode: 'readonly',
      },
      'thread-1'
    );
    expect(opened).toHaveLength(1);
    expect(resumed).toHaveLength(1);
    expect(resumed[0].permissionMode).toBe('readonly');
    expect(session.externalRef).toBe('thread-1');
  });
});
