import { describe, expect, it } from 'vitest';
import { DshSdkRuntime } from '../src/runtime/dshSdkRuntime.js';

describe('S13 dsh SDK 可选通道：默认关闭、门禁未通过显式禁用且不伪造能力', () => {
  it('默认关闭时 detect 返回 DSH_SDK_DISABLED，能力目录带原因且无模型/问答', async () => {
    const runtime = new DshSdkRuntime();
    const status = await runtime.detect();
    expect(status.ready).toBe(false);
    expect(status.reason).toContain('DSH_SDK_DISABLED');

    const caps = await runtime.listCapabilities();
    expect(caps.source).toBe('default');
    expect(caps.supportsQuestions).toBe(false);
    expect(caps.models).toEqual([]);
    expect(caps.reason).toContain('默认使用 dsh ACP');

    await expect(
      runtime.openSession({
        nbotSessionId: 'sdk-1',
        cwd: process.cwd(),
        permissionMode: 'approval',
      })
    ).rejects.toThrow(/DSH_SDK_DISABLED/);
  });

  it('开启但门禁缺项时保持禁用并逐项给出原因', async () => {
    const runtime = new DshSdkRuntime({
      enabled: true,
      gate: {
        approvalBinding: false,
        questionBinding: true,
        processShutdown: true,
      },
    });
    const status = await runtime.detect();
    expect(status.ready).toBe(false);
    expect(status.reason).toContain('审批无法在执行前绑定');
  });

  it('门禁全通过但缺少已验证 worker 入口时仍不报告可用', async () => {
    const runtime = new DshSdkRuntime({
      enabled: true,
      gate: {
        approvalBinding: true,
        questionBinding: true,
        processShutdown: true,
      },
    });
    const status = await runtime.detect();
    expect(status.ready).toBe(false);
    expect(status.reason).toContain('DSH_SDK_UNAVAILABLE');
  });
});
