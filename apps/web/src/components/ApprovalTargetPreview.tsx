/**
 * 审批目标预览：完整命令或逐行 Unified Diff（apps/web，仅主人挂载）
 * 职责：给工作区内审批卡与工作区外三选一卡提供同一套 Diff/命令渲染，避免两种卡片视觉不一致。
 * O6：长命令/长 Diff 限定高度并在卡片内部滚动；超过 20 行默认折叠，路径与命令整体折行，避免手机横向溢出。
 */
import { useState } from 'react';
import type { CodeApprovalDto } from '@nbot/shared';

export interface ApprovalTargetPreviewProps {
  approval: CodeApprovalDto;
}

const COLLAPSE_AFTER = 20;

export function ApprovalTargetPreview({
  approval,
}: ApprovalTargetPreviewProps) {
  const diffLines = approval.diffText ? approval.diffText.split('\n') : [];
  const [expanded, setExpanded] = useState(false);
  const collapsed = diffLines.length > COLLAPSE_AFTER && !expanded;
  const visibleLines = collapsed ? diffLines.slice(0, COLLAPSE_AFTER) : diffLines;

  return (
    <>
      {approval.commandText && (
        <pre
          className="p-3 rounded-2xl overflow-auto max-h-[40vh] font-mono text-[11px] leading-relaxed whitespace-pre-wrap break-all"
          style={{ backgroundColor: 'var(--subtle-bg)' }}
        >
          $ {approval.commandText}
        </pre>
      )}

      {diffLines.length > 0 && (
        <div className="flex flex-col gap-1 min-w-0">
          <div
            className="rounded-2xl border overflow-auto max-h-[45vh] font-mono text-[11px] leading-relaxed"
            style={{
              backgroundColor: 'var(--canvas-bg)',
              borderColor: 'var(--border-soft)',
            }}
          >
            {visibleLines.map((line, idx) => {
              const isAdd = line.startsWith('+') && !line.startsWith('+++');
              const isDel = line.startsWith('-') && !line.startsWith('---');
              const isHunk = line.startsWith('@@');
              return (
                <div
                  key={idx}
                  className="px-3 py-0.5 whitespace-pre"
                  style={{
                    backgroundColor: isAdd
                      ? 'rgba(16, 185, 129, 0.14)'
                      : isDel
                        ? 'rgba(239, 68, 68, 0.14)'
                        : isHunk
                          ? 'rgba(59, 130, 246, 0.10)'
                          : 'transparent',
                    color: isAdd
                      ? 'var(--green)'
                      : isDel
                        ? 'var(--red)'
                        : isHunk
                          ? 'var(--link-blue)'
                          : 'var(--text)',
                  }}
                >
                  {line || ' '}
                </div>
              );
            })}
          </div>
          {diffLines.length > COLLAPSE_AFTER && (
            <button
              type="button"
              onClick={() => setExpanded((value) => !value)}
              className="self-start px-2 py-1 rounded-full border text-[10px] font-semibold cursor-pointer"
              style={{ borderColor: 'var(--border)', color: 'var(--text-2)' }}
            >
              {collapsed
                ? `展开全部 ${diffLines.length} 行`
                : '收起为前 20 行'}
            </button>
          )}
        </div>
      )}
    </>
  );
}
