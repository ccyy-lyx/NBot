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
import type { ApprovalDecision, CodeApprovalActionType } from '@nbot/shared';
import { buildUnifiedDiff } from './diffBuilder.js';
import type { PathGuard } from './pathGuard.js';

export interface OutboundApprovalPayload {
  sessionId: string;
  workerReqId: string;
  actionType: CodeApprovalActionType;
  targetPath: string | null;
  diffText: string | null;
  commandText: string | null;
}

interface PendingApprovalEntry {
  sessionId: string;
  resolve: (decision: ApprovalDecision) => void;
}

export class ApprovalGate {
  private readonly pathGuard: PathGuard;
  private readonly onEmitRequest: (payload: OutboundApprovalPayload) => boolean;
  private readonly pending = new Map<string, PendingApprovalEntry>();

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

  /**
   * 拦截敏感操作 -> 生成 Diff 上报 Hub -> 永久挂起等待主人决议 -> 仅在 approve 后落盘。
   * 注意：本函数绝不设置任何超时自动放行定时器！
   */
  public async requestAndApply(params: {
    sessionId: string;
    cwd: string;
    actionType: CodeApprovalActionType;
    targetPath?: string;
    newContent?: string;
    commandText?: string;
    /** 若为 false 则仅等待决议由外部工具自行执行（默认 true：网关自身在 approve 后落盘文件） */
    applyFileChangeOnApprove?: boolean;
  }): Promise<{ decision: ApprovalDecision; workerReqId: string; diffText: string | null }> {
    const workerReqId = `apv-${crypto.randomUUID()}`;
    let safeAbsTarget: string | null = null;
    let displayRelPath: string | null = params.targetPath ?? null;
    let diffText: string | null = null;

    if (params.actionType === 'file_write' || params.actionType === 'file_delete') {
      if (!params.targetPath) {
        throw new Error('文件敏感操作必须提供目标文件路径');
      }
      safeAbsTarget = this.pathGuard.assertAuthorized(params.targetPath, params.cwd);
      displayRelPath = path.relative(params.cwd, safeAbsTarget).replace(/\\/g, '/') || params.targetPath;

      const existing = fs.existsSync(safeAbsTarget)
        ? fs.readFileSync(safeAbsTarget, 'utf8')
        : null;

      diffText =
        params.actionType === 'file_delete'
          ? buildUnifiedDiff(displayRelPath, existing ?? '', null)
          : params.newContent !== undefined
            ? buildUnifiedDiff(displayRelPath, existing, params.newContent)
            : `--- a/${displayRelPath}\n+++ b/${displayRelPath}\n（外部代码助手请求修改该文件权限，批准后由助手写入改动）`;
    }

    // 挂起永久等待 Promise（绝无自动批准定时器）
    const decisionPromise = new Promise<ApprovalDecision>((resolve) => {
      this.pending.set(workerReqId, { sessionId: params.sessionId, resolve });
    });

    const sent = this.onEmitRequest({
      sessionId: params.sessionId,
      workerReqId,
      actionType: params.actionType,
      targetPath: displayRelPath,
      diffText,
      commandText: params.commandText ?? null,
    });

    if (!sent) {
      this.pending.delete(workerReqId);
      return { decision: 'abort', workerReqId, diffText };
    }

    const decision = await decisionPromise;

    // 红线 3：仅主人明确 approve 且网关负责落盘、同时存在明确新正文时才写盘；严禁缺正文时用空串清空原文件
    if (
      decision === 'approve' &&
      params.applyFileChangeOnApprove !== false &&
      safeAbsTarget
    ) {
      if (params.actionType === 'file_write' && params.newContent !== undefined) {
        fs.mkdirSync(path.dirname(safeAbsTarget), { recursive: true });
        fs.writeFileSync(safeAbsTarget, params.newContent, 'utf8');
      } else if (params.actionType === 'file_delete' && fs.existsSync(safeAbsTarget)) {
        fs.rmSync(safeAbsTarget, { force: true });
      }
    }

    return { decision, workerReqId, diffText };
  }

  /** 收到 Hub 下发的人工审批决议后解除对应挂起 Promise */
  public resolveDecision(workerReqId: string, decision: ApprovalDecision): boolean {
    const entry = this.pending.get(workerReqId);
    if (!entry) return false;
    this.pending.delete(workerReqId);
    entry.resolve(decision);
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
