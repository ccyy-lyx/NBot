/**
 * M9 Worker 权限策略：工作区内 / 工作区外范围判定、命令路径启发式、规则命中与三档权限矩阵。
 * 职责：把「完全访问 / 需审批 / 只读」与「工作区外本次/总是/不允许」收敛为可单测的纯函数；
 * 真正的挂起与落盘仍由 ApprovalGate 在本地硬阻塞执行。
 */
import path from 'node:path';
import {
  buildApprovalMatchKey,
  type CodeApprovalActionType,
  type CodePermissionMode,
} from '@nbot/shared';
import type { PathGuard } from './pathGuard.js';

export type OperationScope = 'inside' | 'outside';
export type PermissionDecision = 'auto-approve' | 'ask' | 'deny';

export interface SessionPermissionPolicy {
  permissionMode: CodePermissionMode;
  /** 当前工作区已记住的「总是允许」matchKey 集合 */
  ruleMatchKeys: ReadonlySet<string>;
}

export interface ResolvedOperation {
  scope: OperationScope;
  matchKey: string;
  /** 文件操作的规范化绝对路径；终端命令为 null */
  absPath: string | null;
  /** 用于审批卡展示的相对路径（区外/区内都尽量相对当前 cwd） */
  displayPath: string | null;
  normalizedCommand: string | null;
}

function looksLikePathToken(token: string): boolean {
  return (
    /^[A-Za-z]:/.test(token) ||
    token.startsWith('~') ||
    token === '..' ||
    token.startsWith('../') ||
    token.startsWith('..\\') ||
    token.includes('/') ||
    token.includes('\\')
  );
}

/**
 * 命令的工作区外判定（启发式，明确限制）：
 * - 绝对路径 / ../ 逃逸 / 符号链接逃逸 → 区外；
 * - 含 $、*、?、反引号、$( 等无法静态解析的展开 → 保守归区外；
 * - 普通无路径参数（npm test、git status）→ 区内。
 * 不解析脚本内部行为；高风险仓库建议使用「需审批」。
 */
export function commandTouchesOutsideWorkspace(
  command: string,
  cwd: string,
  pathGuard: PathGuard
): boolean {
  if (command.includes('`') || command.includes('$(')) {
    return true;
  }
  const tokens = command.match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
  for (const rawToken of tokens) {
    let token = rawToken.replace(/^["']|["']$/g, '').trim();
    if (!token || /^[|&;<>()]+$/.test(token)) continue;
    if (/^[a-z]+:\/\//i.test(token)) continue;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) continue;
    if (token.startsWith('-')) {
      const eq = token.indexOf('=');
      if (eq === -1) continue;
      token = token.slice(eq + 1).trim();
      if (!token) continue;
    }
    if (/[$*?]/.test(token)) {
      return true;
    }
    if (looksLikePathToken(token)) {
      const resolved = pathGuard.resolveTarget(token, cwd);
      if (!resolved.inside) return true;
    }
  }
  return false;
}

export function resolveOperation(params: {
  actionType: CodeApprovalActionType;
  cwd: string;
  pathGuard: PathGuard;
  targetPath?: string;
  commandText?: string;
}): ResolvedOperation {
  const { actionType, cwd, pathGuard, targetPath, commandText } = params;

  if (actionType === 'terminal_exec') {
    const normalizedCommand = (commandText ?? '').trim();
    const outside = commandTouchesOutsideWorkspace(
      normalizedCommand,
      cwd,
      pathGuard
    );
    return {
      scope: outside ? 'outside' : 'inside',
      matchKey: buildApprovalMatchKey(actionType, null, normalizedCommand),
      absPath: null,
      displayPath: null,
      normalizedCommand,
    };
  }

  const rawTarget = targetPath ?? '';
  const resolved = pathGuard.resolveTarget(rawTarget, cwd);
  const displayPath =
    path.relative(cwd, resolved.absPath).replace(/\\/g, '/') || rawTarget;
  return {
    scope: resolved.inside ? 'inside' : 'outside',
    matchKey: buildApprovalMatchKey(actionType, resolved.absPath, null),
    absPath: resolved.absPath,
    displayPath,
    normalizedCommand: null,
  };
}

export function decidePermission(params: {
  permissionMode: CodePermissionMode;
  scope: OperationScope;
  matchKey: string;
  ruleMatchKeys: ReadonlySet<string>;
}): PermissionDecision {
  const { permissionMode, scope, matchKey, ruleMatchKeys } = params;
  if (permissionMode === 'readonly') {
    return 'deny';
  }
  if (scope === 'inside') {
    return permissionMode === 'full' ? 'auto-approve' : 'ask';
  }
  return ruleMatchKeys.has(matchKey) ? 'auto-approve' : 'ask';
}
