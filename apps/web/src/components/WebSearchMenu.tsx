/**
 * O9 / S7：Code 联网搜索三态菜单。
 * Codex 之外的助手目前没有可验证的原生联网开关，菜单置灰并说明原因，不发假请求。
 */
import type { CodeWebSearchMode } from '@nbot/shared';
import { SessionModeMenu } from './SessionModeMenu';

const OPTIONS = [
  {
    value: 'inherit' as const,
    label: '跟随助手',
    desc: '不覆盖助手自己的联网设置。',
  },
  {
    value: 'on' as const,
    label: '开启',
    desc: '允许助手使用原生联网搜索；来源会显示在工具卡。',
  },
  {
    value: 'off' as const,
    label: '关闭',
    desc: '本轮不主动使用联网搜索。',
  },
];

export function WebSearchMenu({
  value,
  onChange,
  disabledReason = null,
  pending = false,
}: {
  value: CodeWebSearchMode;
  onChange: (value: CodeWebSearchMode) => Promise<void> | void;
  disabledReason?: string | null;
  pending?: boolean;
}) {
  return (
    <SessionModeMenu
      label="联网"
      value={value}
      options={OPTIONS}
      onChange={onChange}
      disabled={Boolean(disabledReason)}
      disabledReason={disabledReason}
      pending={pending}
    />
  );
}
