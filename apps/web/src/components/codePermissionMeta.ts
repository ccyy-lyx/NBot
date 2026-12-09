/**
 * Code 权限/操作类型的统一中文文案（apps/web）
 * 职责：让会话设置、权限规则弹窗、区外审批卡共用同一套标签，避免同一模式出现多种叫法。
 */
import type {
  CodeApprovalActionType,
  CodePermissionMode,
} from '@nbot/shared';

export const CODE_PERMISSION_META: Record<
  CodePermissionMode,
  { label: string; shortLabel: string; description: string }
> = {
  full: {
    label: '完全访问',
    shortLabel: '完全访问',
    description:
      '工作区内写文件、删文件、执行命令免审批；工作区外操作仍会逐次询问。高风险仓库或命令建议改用「需审批」。',
  },
  approval: {
    label: '需审批',
    shortLabel: '需审批',
    description:
      '工作区内和工作区外的敏感操作都要暂停，等你批准后才会改动本地文件。',
  },
  readonly: {
    label: '只读分析',
    shortLabel: '只读',
    description: '只允许阅读和分析，拒绝写文件、删文件和执行命令。',
  },
};

export const CODE_ACTION_LABELS: Record<CodeApprovalActionType, string> = {
  file_write: '修改 / 写入本地文件',
  file_delete: '删除本地文件',
  terminal_exec: '执行终端命令',
};

const EFFORT_LABELS: Record<string, string> = {
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra High',
  max: 'Max',
  ultra: 'Ultra',
};

/** 思考强度展示名；未知值原样返回，绝不把 High 伪装成别的档位 */
export function formatReasoningEffort(value: string | null | undefined): string {
  if (!value) return '默认强度';
  return EFFORT_LABELS[value.toLowerCase()] ?? value;
}
