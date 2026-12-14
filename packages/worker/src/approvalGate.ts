/**
 * 敏感操作永久暂停审批阻塞网关（packages/worker）
 * 职责：严格落实项目红线 3 / D-06 永久等待铁律：
 * 1) 任何文件写入、删除或终端命令均先生成精确 Unified Diff 并在本地挂起 Promise；
 * 2) **严禁任何 setTimeout 自动批准逻辑**：主机在线期间无限期保持挂起直至主人远程批准/拒绝/中止；
 * 3) 仅在收到 approve 时才真正修改磁盘；reject / abort / 主机断线均保证本地磁盘严格零改动。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  ApprovalDecision,
  CodeApprovalActionType,
  CodePermissionMode,
} from '@nbot/shared';
import { buildUnifiedDiff } from './diffBuilder.js';
import type { PathGuard } from './pathGuard.js';
import {
  decidePermission,
  resolveOperation,
  type SessionPermissionPolicy,
} from './permissionPolicy.js';

export interface OutboundApprovalPayload {
  sessionId: string;
  runId?: string;
  clientMsgId?: string;
  dispatchSeq?: string;
  workerReqId: string;
  actionType: CodeApprovalActionType;
  targetPath: string | null;
  diffText: string | null;
  commandText: string | null;
  /** M9：inside / outside；老 Hub 可忽略 */
  scope: 'inside' | 'outside';
  permissionMode: CodePermissionMode;
  matchKey: string;
  /** S3：provider 原始请求 ID 与完整选项（原生审批卡使用） */
  providerReqId?: string | null;
  options?: Array<{ kind: string; label: string; optionId: string }>;
  /** M1 S7：MCP 服务/工具来源 */
  mcpServer?: string | null;
  mcpTool?: string | null;
}

interface PendingApprovalEntry {
  sessionId: string;
  resolve: (decision: ApprovalDecision) => void;
}

export class ApprovalGate {
  private readonly pathGuard: PathGuard;
  private readonly onEmitRequest: (payload: OutboundApprovalPayload) => boolean;
  private readonly pending = new Map<string, PendingApprovalEntry>();
  private readonly sessionPolicies = new Map<string, SessionPermissionPolicy>();

  constructor(options: {
    pathGuard: PathGuard;
    onEmitRequest: (payload: OutboundApprovalPayload) => boolean;
  }) {
    this.pathGuard = options.pathGuard;
    this.onEmitRequest = options.onEmitRequest;
  }

  public getPendingCount(): number {
    return this.pending.size;
  }

  /** M9：由 Worker 客户端在 code.run_turn / code.session_settings 时写入会话权限与规则快照 */
  public setSessionPolicy(
    sessionId: string,
    policy: {
      permissionMode: CodePermissionMode;
      ruleMatchKeys: Iterable<string>;
    }
  ): void {
    this.sessionPolicies.set(sessionId, {
      permissionMode: policy.permissionMode,
      ruleMatchKeys: new Set(policy.ruleMatchKeys),
    });
  }

  public clearSessionPolicy(sessionId: string): void {
    this.sessionPolicies.delete(sessionId);
  }

  /**
   * M9 权限策略：完全访问下工作区内直接放行；区外/需审批挂起等待主人决议；
   * 区外命中当前工作区「总是允许」matchKey 时直接放行；只读直接拒绝。
   * 注意：本函数绝不设置任何超时自动放行定时器！
   */
  public async requestAndApply(params: {
    sessionId: string;
    runId?: string;
    clientMsgId?: string;
    dispatchSeq?: string;
    cwd: string;
    actionType: CodeApprovalActionType;
    targetPath?: string;
    newContent?: string;
    commandText?: string;
    /** M1 S6：复用 runtime 生成的审批 ID，保证 provider 撤回时能定位同一审批 */
    workerReqId?: string;
    /** 若为 false 则仅等待决议由外部工具自行执行（默认 true：网关自身在 approve 后落盘文件） */
    applyFileChangeOnApprove?: boolean;
    /** S3：provider 原始请求 ID / 选项，供原生审批卡展示与回传 */
    providerReqId?: string | null;
    providerOptions?: Array<{ kind: string; label: string; optionId: string }>;
    /** M1 S7：MCP 服务/工具来源 */
    mcpServer?: string | null;
    mcpTool?: string | null;
  }): Promise<{ decision: ApprovalDecision; workerReqId: string; diffText: string | null }> {
    const workerReqId = params.workerReqId ?? `apv-${crypto.randomUUID()}`;
    const policy =
      this.sessionPolicies.get(params.sessionId) ??
      ({ permissionMode: 'approval', ruleMatchKeys: new Set<string>() } as SessionPermissionPolicy);
    const operation = resolveOperation({
      actionType: params.actionType,
      cwd: params.cwd,
      pathGuard: this.pathGuard,
      targetPath: params.targetPath,
      commandText: params.commandText,
    });

    let diffText: string | null = null;
    if (params.actionType === 'file_write' || params.actionType === 'file_delete') {
      if (!params.targetPath) {
        throw new Error('文件敏感操作必须提供目标文件路径');
      }
      const absTarget = operation.absPath;
      const displayRelPath = operation.displayPath ?? params.targetPath;
      const existing =
        absTarget && fs.existsSync(absTarget)
          ? fs.readFileSync(absTarget, 'utf8')
          : null;
      diffText =
        params.actionType === 'file_delete'
          ? buildUnifiedDiff(displayRelPath, existing ?? '', null)
          : params.newContent !== undefined
            ? buildUnifiedDiff(displayRelPath, existing, params.newContent)
            : `--- a/${displayRelPath}\n+++ b/${displayRelPath}\n（外部代码助手请求修改该文件权限，批准后由助手写入改动）`;
    }

    const decision = decidePermission({
      permissionMode: policy.permissionMode,
      scope: operation.scope,
      matchKey: operation.matchKey,
      ruleMatchKeys: policy.ruleMatchKeys,
    });

    if (decision === 'deny') {
      return { decision: 'reject', workerReqId, diffText };
    }

    if (decision === 'auto-approve') {
      if (params.applyFileChangeOnApprove !== false) {
        this.applyApproved(params, operation.absPath);
      }
      return { decision: 'approve', workerReqId, diffText };
    }

    // 挂起永久等待 Promise（绝无自动批准定时器）
    const decisionPromise = new Promise<ApprovalDecision>((resolve) => {
      this.pending.set(workerReqId, { sessionId: params.sessionId, resolve });
    });

    const sent = this.onEmitRequest({
      sessionId: params.sessionId,
      ...(params.runId ? { runId: params.runId } : {}),
      ...(params.clientMsgId ? { clientMsgId: params.clientMsgId } : {}),
      ...(params.dispatchSeq ? { dispatchSeq: params.dispatchSeq } : {}),
      workerReqId,
      actionType: params.actionType,
      targetPath: operation.displayPath,
      diffText,
      commandText: params.commandText ?? null,
      scope: operation.scope,
      permissionMode: policy.permissionMode,
      matchKey: operation.matchKey,
      providerReqId: params.providerReqId ?? null,
      options: params.providerOptions,
      mcpServer: params.mcpServer ?? null,
      mcpTool: params.mcpTool ?? null,
    });

    if (!sent) {
      this.pending.delete(workerReqId);
      return { decision: 'abort', workerReqId, diffText };
    }

    const approved = await decisionPromise;

    if (approved === 'approve' && params.applyFileChangeOnApprove !== false) {
      this.applyApproved(params, operation.absPath);
    }

    return { decision: approved, workerReqId, diffText };
  }

  /** 仅在 approve / 自动放行时落盘；拒绝、只读、断线均不触碰磁盘 */
  private applyApproved(
    params: {
      actionType: CodeApprovalActionType;
      newContent?: string;
    },
    absTarget: string | null
  ): void {
    if (!absTarget) return;
    if (params.actionType === 'file_write' && params.newContent !== undefined) {
      fs.mkdirSync(path.dirname(absTarget), { recursive: true });
      fs.writeFileSync(absTarget, params.newContent, 'utf8');
    } else if (params.actionType === 'file_delete' && fs.existsSync(absTarget)) {
      fs.rmSync(absTarget, { force: true });
    }
  }

  /** 收到 Hub 下发的人工审批决议后解除对应挂起 Promise */
  public resolveDecision(workerReqId: string, decision: ApprovalDecision): boolean {
    const entry = this.pending.get(workerReqId);
    if (!entry) return false;
    this.pending.delete(workerReqId);
    entry.resolve(decision);
    return true;
  }

  /** M1 S6：provider 撤回工具调用时以 abort 解除挂起，防止旧审批继续消费 */
  public withdraw(workerReqId: string): boolean {
    const entry = this.pending.get(workerReqId);
    if (!entry) return false;
    this.pending.delete(workerReqId);
    entry.resolve('abort');
    return true;
  }

  /** 中止指定会话时立即以 abort 解除该会话全部挂起审批，杜绝已中止任务仍被批准改盘 */
  public rejectBySession(sessionId: string): number {
    let count = 0;
    for (const [id, entry] of this.pending.entries()) {
      if (entry.sessionId === sessionId) {
        this.pending.delete(id);
        entry.resolve('abort');
        count += 1;
      }
    }
    return count;
  }

  /** 断线或停机兜底：强制以 abort 解除全部未放行本地挂起操作，确保离线期间零误改 */
  public rejectAllOnDisconnect(): number {
    let count = 0;
    for (const [id, entry] of this.pending.entries()) {
      this.pending.delete(id);
      entry.resolve('abort');
      count += 1;
    }
    return count;
  }
}
