/**
 * 内置 coding_flow 10 项工作流技能下拉列表（apps/web，仅主人挂载）
 * 职责：收起时仅展示选中项短名（默认「自动按工作流分流（默认）」）；
 * 展开后完整列齐全部 10 项（auto + 8 项 wf-* + none），每项附带通俗简短描述，支持会话中途免命令随时切换。
 */
import { ChevronUp, Sparkles } from 'lucide-react';
import { useState } from 'react';
import {
  BUILTIN_WORKFLOW_SKILLS,
  type WorkflowSkillId,
  type WorkflowSkillMeta,
} from '@nbot/shared';
import { useIsCompactViewport } from '../hooks/useIsCompactViewport';
import { MobileSheet } from './MobileSheet';

export interface WorkflowSkillDropdownProps {
  value: WorkflowSkillId;
  options?: readonly WorkflowSkillMeta[];
  disabled?: boolean;
  onChange: (next: WorkflowSkillId) => void;
}

export function WorkflowSkillDropdown({
  value,
  options = BUILTIN_WORKFLOW_SKILLS,
  disabled = false,
  onChange,
}: WorkflowSkillDropdownProps) {
  const [open, setOpen] = useState(false);
  const isCompact = useIsCompactViewport();
  const effectiveOptions =
    options.length === 10 ? options : BUILTIN_WORKFLOW_SKILLS;
  const current =
    effectiveOptions.find((item) => item.id === value) ?? effectiveOptions[0];

  const optionList = (
    <>
      {effectiveOptions.map((item) => {
        const selected = item.id === value;
        return (
          <button
            key={item.id}
            type="button"
            role="option"
            aria-selected={selected}
            onClick={() => {
              onChange(item.id);
              setOpen(false);
            }}
            className="w-full text-left px-3 py-2 rounded-2xl cursor-pointer flex flex-col gap-0.5 border"
            style={{
              backgroundColor: selected ? 'var(--active-row)' : 'transparent',
              borderColor: selected ? 'var(--ink-btn)' : 'transparent',
            }}
          >
            <span className="text-xs font-semibold">{item.shortName}</span>
            <span
              className="text-[11px] leading-snug"
              style={{ color: 'var(--muted)' }}
            >
              {item.description}
            </span>
          </button>
        );
      })}
    </>
  );

  return (
    <div className="relative">
      {/* 收起态仅显短名，节省手机与桌面输入框空间 */}
      <button
        type="button"
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label="选择内置工作流技能"
        onClick={() => setOpen((v) => !v)}
        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full border text-xs font-semibold cursor-pointer disabled:opacity-40 max-w-[200px]"
        style={{
          backgroundColor: 'var(--subtle-bg)',
          borderColor: 'var(--border)',
          color: 'var(--text)',
        }}
      >
        <Sparkles size={12} className="shrink-0" />
        <span className="truncate">{current.shortName}</span>
        <ChevronUp
          size={12}
          className={`shrink-0 transition-transform ${open ? 'rotate-180' : ''}`}
        />
      </button>

      {/* 展开态：桌面浮层 / 手机底部弹层，均完整列齐 10 项与描述 */}
      {open &&
        (isCompact ? (
          <MobileSheet
            open
            title="内置工作流技能（10 项）"
            onClose={() => setOpen(false)}
          >
            <div
              role="listbox"
              aria-label="内置编程工作流 10 项列表"
              className="flex flex-col gap-1"
            >
              {optionList}
            </div>
          </MobileSheet>
        ) : (
          <div
            role="listbox"
            aria-label="内置编程工作流 10 项列表"
            className="absolute left-0 bottom-full mb-2 w-80 max-w-[90vw] max-h-80 overflow-y-auto rounded-3xl border p-2 z-50 flex flex-col gap-1"
            style={{
              backgroundColor: 'var(--card-bg)',
              borderColor: 'var(--border)',
              boxShadow: 'var(--shadow-pill)',
            }}
          >
            {optionList}
          </div>
        ))}
    </div>
  );
}
