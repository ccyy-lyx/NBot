/**
 * dsh SDK 可选通道（packages/worker，默认关闭）
 * 职责：把「默认 ACP」与「可选 SDK」分开。只有同时满足执行前审批绑定、
 * 结构化问答绑定与进程级安全收尾三项门禁时才允许启用；当前版本未取得真实 SDK
 * 证据时保持禁用并返回具体原因，绝不伪造可用能力。
 */
import type {
  CodeAgentCapabilitiesDto,
  CodeAgentId,
  RuntimeKind,
} from '@nbot/shared';
import {
  buildDefaultCapabilities,
  RuntimeError,
  type AgentRuntime,
  type AgentSession,
  type SessionOptions,
} from './types.js';

export interface DshSdkGate {
  /** SDK 审批能在执行前绑定原生调用 ID 与待执行路径/命令 */
  approvalBinding: boolean;
  /** SDK 结构化问答能绑定原生请求与每题 ID */
  questionBinding: boolean;
  /** SDK 退出/断线能完成待审请求、问答与子任务收尾 */
  processShutdown: boolean;
}

export interface DshSdkRuntimeOptions {
  /** 默认 false：dsh 默认走 ACP */
  enabled?: boolean;
  /** 由实测证据给出的门禁结果 */
  gate?: DshSdkGate;
  /** 真实 SDK worker 入口（门禁通过后才会使用） */
  workerScript?: string;
}

export class DshSdkRuntime implements AgentRuntime {
  public readonly id: CodeAgentId = 'dsh';
  public readonly runtimeKind: RuntimeKind = 'dsh-sdk';
  public readonly implementation = 'dsh-sdk-worker';
  private readonly enabled: boolean;
  private readonly gate: DshSdkGate;
  private readonly workerScript?: string;

  constructor(options: DshSdkRuntimeOptions = {}) {
    this.enabled = options.enabled === true;
    this.gate = options.gate ?? {
      approvalBinding: false,
      questionBinding: false,
      processShutdown: false,
    };
    this.workerScript = options.workerScript;
  }

  /** 返回禁用/门禁原因；未满足时绝不报告 ready */
  private gateReason(): string | null {
    if (!this.enabled) {
      return 'DSH_SDK_DISABLED: 默认使用 dsh ACP；SDK 通道需先通过执行前拦截与进程级收尾验证';
    }
    if (!this.gate.approvalBinding) {
      return 'DSH_SDK_GATE_FAILED: SDK 审批无法在执行前绑定原生调用 ID 与待执行路径/命令';
    }
    if (!this.gate.questionBinding) {
      return 'DSH_SDK_GATE_FAILED: SDK 结构化问答无法绑定原生请求与每题 ID';
    }
    if (!this.gate.processShutdown) {
      return 'DSH_SDK_GATE_FAILED: SDK 退出/断线无法完成待审请求、问答与子任务收尾';
    }
    if (!this.workerScript) {
      return 'DSH_SDK_UNAVAILABLE: 本机未提供已验证的 SDK worker 入口，继续使用 dsh ACP';
    }
    return null;
  }

  public async detect(): Promise<{ ready: boolean; version?: string; reason?: string }> {
    const reason = this.gateReason();
    return reason ? { ready: false, reason } : { ready: true };
  }

  public async listCapabilities(): Promise<CodeAgentCapabilitiesDto> {
    const reason = this.gateReason();
    return buildDefaultCapabilities({
      agentId: this.id,
      runtimeKind: this.runtimeKind,
      implementation: this.implementation,
      providerLabel: 'dsh (SDK)',
      reason:
        reason ??
        'SDK 通道已通过门禁，但模型/审批/问答能力仍需按真实握手回读',
      supportsQuestions: reason ? false : true,
      supportsResume: false,
    });
  }

  public async openSession(_options: SessionOptions): Promise<AgentSession> {
    throw new RuntimeError(
      'DSH_SDK_DISABLED',
      this.gateReason() ?? 'DSH SDK 通道尚未开放'
    );
  }

  public async resumeSession(
    _ref: string,
    _options: SessionOptions
  ): Promise<AgentSession> {
    throw new RuntimeError(
      'DSH_SDK_DISABLED',
      this.gateReason() ?? 'DSH SDK 通道尚未开放'
    );
  }
}
