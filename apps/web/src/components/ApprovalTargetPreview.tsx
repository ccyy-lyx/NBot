/**
 * 审批目标预览：完整命令或逐行 Unified Diff（apps/web，仅主人挂载）
 * 职责：给工作区内审批卡与工作区外三选一卡提供同一套 Diff/命令渲染，避免两种卡片视觉不一致。
 */
import type { CodeApprovalDto } from '@nbot/shared';

export interface ApprovalTargetPreviewProps {
  approval: CodeApprovalDto;
}

export function ApprovalTargetPreview({
  approval,
}: ApprovalTargetPreviewProps) {
  const diffLines = approval.diffText ? approval.diffText.split('\n') : [];

  return (
    <>
      {approval.commandText && (
        <pre
          className="p-3 rounded-2xl overflow-x-auto font-mono text-[11px] leading-relaxed"
          style={{ backgroundColor: 'var(--subtle-bg)' }}
        >
          $ {approval.commandText}
        </pre>
      )}

      {diffLines.length > 0 && (
        <div
          className="rounded-2xl border overflow-x-auto font-mono text-[11px] leading-relaxed"
          style={{
            backgroundColor: 'var(--canvas-bg)',
            borderColor: 'var(--border-soft)',
          }}
        >
          {diffLines.map((line, idx) => {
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
      )}
    </>
  );
}
