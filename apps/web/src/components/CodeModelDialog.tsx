/**
 * 草稿页模型选择器的触发器与居中弹层（apps/web）
 * 职责：复用 CodeModelPanel 的两栏/两步布局；桌面居中弹层，手机底部弹层。
 * 不负责会话创建与消息发送。
 */
import { X } from 'lucide-react';
import { useEffect } from 'react';
import type {
  CodeAgentId,
  CodeAgentModelDto,
  CodeModelOptionSelection,
} from '@nbot/shared';
import { useIsCompactViewport } from '../hooks/useIsCompactViewport';
import {
  agyModelDisplay,
  findAgyThinkingGroup,
} from '../lib/codeModelVariants';
import { chipsForModel } from './CodeModelPicker';
import {
  CodeModelPanel,
  type CodeModelPanelProps,
} from './CodeModelPanel';

export interface CodeModelDialogProps
  extends Omit<CodeModelPanelProps, 'isCompact'> {
  open: boolean;
  onClose: () => void;
}

/** 草稿页模型胶囊：显示当前模型与已选档位 chips */
export function CodeModelTrigger({
  agentId,
  agentName,
  models,
  selectedModelId,
  selections,
  legacyReasoningEfforts,
  disabled = false,
  onClick,
}: {
  agentId: CodeAgentId;
  agentName: string;
  models: CodeAgentModelDto[];
  selectedModelId: string;
  selections: CodeModelOptionSelection[];
  legacyReasoningEfforts?: string[];
  disabled?: boolean;
  onClick: () => void;
}) {
  const model = models.find((item) => item.id === selectedModelId) ?? null;
  const group = findAgyThinkingGroup(models, agentId, selectedModelId);
  const display = model ? agyModelDisplay(model, agentId) : null;
  const chips = model
    ? [
        ...(group
          ? [
              {
                key: 'agy-thinking',
                label:
                  group.levels.find((level) => level.level === group.selectedLevel)
                    ?.label ?? 'Thinking',
                color: 'var(--link-blue)',
              },
            ]
          : []),
        ...chipsForModel(model, selections, legacyReasoningEfforts),
      ]
    : [];
  return (
    <button
      type="button"
      aria-label="选择模型与档位"
      aria-haspopup="dialog"
      disabled={disabled}
      onClick={onClick}
      className="w-full flex items-center gap-1.5 px-2 py-1 rounded-xl border text-left cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed min-w-0"
      style={{
        backgroundColor: 'var(--canvas-bg)',
        borderColor: 'var(--border)',
        color: 'var(--text)',
      }}
    >
      <span className="min-w-0 flex-1">
        <span className="block text-[11px] font-semibold truncate">
          {display?.name ?? (models.length === 0 ? '默认模型（由助手决定）' : '选择模型')}
        </span>
        <span className="block text-[9.5px] truncate" style={{ color: 'var(--muted)' }}>
          {agentName}
        </span>
      </span>
      <span className="hidden min-[900px]:flex items-center gap-0.5 shrink-0">
        {chips.map((chip) => (
          <span
            key={chip.key}
            className="px-1.5 py-0.5 rounded-full text-[9px] font-semibold"
            style={{
              color: chip.color,
              backgroundColor: 'var(--subtle-bg)',
              border: '1px solid var(--border)',
            }}
          >
            {chip.label}
          </span>
        ))}
      </span>
      <span className="shrink-0 text-[10px]" style={{ color: 'var(--muted)' }}>
        ▴
      </span>
    </button>
  );
}

/** 草稿页桌面居中 / 手机底部弹层；面板内部自己处理两栏或两步 */
export function CodeModelDialog({
  open,
  onClose,
  ...panelProps
}: CodeModelDialogProps) {
  const isCompact = useIsCompactViewport();

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-[70] flex items-end justify-center sm:items-center sm:p-4"
      style={{ backgroundColor: 'rgba(0, 0, 0, 0.36)' }}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-label="模型与档位"
        data-testid={isCompact ? 'mobile-sheet' : undefined}
        className={`${
          isCompact
            ? 'w-[372px] max-w-[100vw] max-h-[86vh] rounded-t-3xl border-b-0'
            : 'w-[min(680px,94vw)] max-h-[86vh] rounded-3xl'
        } overflow-y-auto border p-3 flex flex-col gap-2 text-xs`}
        style={{
          backgroundColor: 'var(--card-bg)',
          borderColor: 'var(--border)',
          boxShadow: '0 18px 48px rgba(0, 0, 0, 0.18)',
        }}
      >
        <div className="flex items-center justify-between gap-2">
          <b className="text-sm">模型与档位</b>
          <button
            type="button"
            aria-label="关闭模型选择器"
            onClick={onClose}
            className="w-7 h-7 rounded-full flex items-center justify-center cursor-pointer"
            style={{ backgroundColor: 'var(--subtle-bg)', color: 'var(--text-2)' }}
          >
            <X size={13} />
          </button>
        </div>
        <CodeModelPanel
          {...panelProps}
          isCompact={isCompact}
          onFinish={onClose}
        />
      </div>
    </div>
  );
}
