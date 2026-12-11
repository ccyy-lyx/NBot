/**
 * O9 / S5：Code 工作流三模式菜单。
 */
import type { CodeWorkflowMode } from '@nbot/shared';
import { SessionModeMenu } from './SessionModeMenu';

const OPTIONS = [
  {
    value: 'nbot' as const,
    label: 'NBot 工作流',
    desc: '注入内置 coding_flow 规范，并禁用冲突的 superpowers 插件。',
  },
  {
    value: 'native' as const,
    label: '跟随助手原生',
    desc: '不注入 NBot 规范，由助手使用自己的技能与插件。',
  },
  {
    value: 'off' as const,
    label: '关闭',
    desc: '不注入任何工作流；仅发送主人原始任务。',
  },
];

export function WorkflowModeMenu({
  value,
  onChange,
  disabled = false,
  pending = false,
}: {
  value: CodeWorkflowMode;
  onChange: (value: CodeWorkflowMode) => Promise<void> | void;
  disabled?: boolean;
  pending?: boolean;
}) {
  return (
    <SessionModeMenu
      label="工作流"
      value={value}
      options={OPTIONS}
      onChange={onChange}
      disabled={disabled}
      pending={pending}
    />
  );
}
