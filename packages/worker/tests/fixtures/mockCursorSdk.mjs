/**
 * 替身 @cursor/sdk 模块（仅测试使用，packages/worker/tests/fixtures）
 * 通过 NODE_ENV=test + NBOT_CURSOR_SDK_MODULE 注入真实 cursorSdkWorker 子进程，
 * 按输入文本返回真实 SDK 形状的 Run/stream/wait，用于验证接收证据边界。
 */
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let runSeq = 0;

function textOf(message) {
  if (typeof message === 'string') return message;
  if (message && typeof message === 'object' && typeof message.text === 'string') return message.text;
  return '';
}

function assistantItem(runId, text) {
  return {
    type: 'assistant',
    agent_id: 'fake-agent',
    run_id: runId,
    message: { role: 'assistant', content: [{ type: 'text', text }] },
  };
}

function createRun(runId, text) {
  const mode = ['fake-status-only', 'fake-empty-items', 'fake-error-only', 'fake-empty-stream',
    'fake-wait-reject', 'fake-wrong-run', 'fake-cancel-slow'].find((keyword) => text.includes(keyword)) ?? 'success';
  let cancelled = false;
  const run = {
    id: runId,
    agentId: 'fake-agent',
    status: 'running',
    supports: () => true,
    unsupportedReason: () => undefined,
    conversation: async () => [],
    onDidChangeStatus: () => () => {},
    cancel: async () => { cancelled = true; },
    wait: async () => ({ id: runId, status: 'finished', result: `回复：${text}` }),
    async *stream() {
      if (mode === 'fake-status-only') {
        yield { type: 'system', subtype: 'init', agent_id: 'fake-agent', run_id: runId, tools: [] };
        yield { type: 'status', agent_id: 'fake-agent', run_id: runId, status: 'RUNNING' };
        yield { type: 'capability', agent_id: 'fake-agent', run_id: runId, name: 'tools' };
        yield { type: 'status', agent_id: 'fake-agent', run_id: runId, status: 'FINISHED' };
        return;
      }
      if (mode === 'fake-empty-items') {
        yield null;
        yield undefined;
        yield '';
        yield {};
        yield { run_id: runId };
        return;
      }
      if (mode === 'fake-error-only') {
        yield { type: 'status', agent_id: 'fake-agent', run_id: runId, status: 'ERROR', message: '模拟错误' };
        yield { type: 'error', agent_id: 'fake-agent', run_id: runId, message: '模拟错误' };
        return;
      }
      if (mode === 'fake-empty-stream') {
        return;
      }
      if (mode === 'fake-wrong-run') {
        yield assistantItem('other-run', '错误轮次正文');
        return;
      }
      if (mode === 'fake-cancel-slow') {
        yield { type: 'system', subtype: 'init', agent_id: 'fake-agent', run_id: runId };
        await delay(150);
        if (cancelled) return;
        yield assistantItem(runId, '取消后迟到正文');
        return;
      }
      yield { type: 'system', subtype: 'init', agent_id: 'fake-agent', run_id: runId };
      yield assistantItem(runId, `模拟 SDK 收到：${text}`);
      yield { type: 'usage', agent_id: 'fake-agent', run_id: runId, usage: { inputTokens: 1, outputTokens: 1 } };
      yield { type: 'status', agent_id: 'fake-agent', run_id: runId, status: 'FINISHED' };
    },
  };
  if (mode === 'fake-error-only') {
    run.wait = async () => ({ id: runId, status: 'error', error: { message: '模拟错误' } });
  }
  if (mode === 'fake-wait-reject') {
    run.wait = async () => { throw new Error('模拟 wait 失败'); };
  }
  return run;
}

class FakeAgent {
  constructor(options) {
    this.id = 'fake-agent';
    this.options = options;
    this.closed = false;
  }

  static async create(options) {
    return new FakeAgent(options);
  }

  async send(message) {
    const text = textOf(message);
    const runId = `fake-run-${++runSeq}`;
    return createRun(runId, text);
  }

  async cancel() {
    this.cancelled = true;
  }

  close() {
    this.closed = true;
  }
}

export const version = 'fake-sdk-1.0';
export { FakeAgent as Agent };
export default { Agent: FakeAgent, version };
