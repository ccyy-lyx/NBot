/**
 * 按需将内置 coding_flow 接入当前项目二次确认弹窗（apps/web，仅主人挂载）
 * 职责：向主人说明默认零污染原则及按需写入规则（跳过项目已有同名文件绝不覆盖），仅经显式确认后才发起写入并展示结果清单。
 */
import { FolderGit2, X } from 'lucide-react';
import { useRef, useState } from 'react';
import type { InjectWorkflowResp } from '@nbot/shared';
import { ApiClientError } from '../lib/api';

export interface InjectWorkflowModalProps {
  open: boolean;
  projectName: string;
  projectPath: string;
  onClose: () => void;
  onConfirmInject: () => Promise<InjectWorkflowResp>;
}

export function InjectWorkflowModal({
  open,
  projectName,
  projectPath,
  onClose,
  onConfirmInject,
}: InjectWorkflowModalProps) {
  const [submitting, setSubmitting] = useState(false);
  const [result, setResult] = useState<InjectWorkflowResp | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const submittingRef = useRef(false);

  if (!open) return null;

  const handleConfirm = async () => {
    if (submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    setErrorMsg(null);
    try {
      const res = await onConfirmInject();
      setResult(res);
    } catch (err) {
      setErrorMsg(
        err instanceof ApiClientError
          ? err.userMessage
          : '接入内置工作流失败，请稍后重试'
      );
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="将工作流接入当前项目"
      className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4"
    >
      <div
        className="w-full max-w-md rounded-3xl border p-5 flex flex-col gap-3.5 text-xs"
        style={{
          backgroundColor: 'var(--card-bg)',
          borderColor: 'var(--border)',
        }}
      >
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2 font-bold text-sm">
            <FolderGit2 size={16} />
            <span>将内置工作流接入当前项目</span>
          </div>
          <button
            type="button"
            onClick={() => {
              setResult(null);
              setErrorMsg(null);
              onClose();
            }}
            aria-label="关闭工作流接入弹窗"
            className="w-7 h-7 rounded-full flex items-center justify-center cursor-pointer"
            style={{ backgroundColor: 'var(--subtle-bg)' }}
          >
            <X size={14} />
          </button>
        </div>

        <p className="leading-relaxed" style={{ color: 'var(--text-2)' }}>
          目标项目：<strong>{projectName}</strong>（
          <code className="break-all">{projectPath}</code>）。
        </p>
        <p className="leading-relaxed" style={{ color: 'var(--muted)' }}>
          NBot 平时默认采用内存零污染模式，不会往仓库写文件。仅在你明确点击下方确认后，才会把内置{' '}
          <code>coding_flow</code> 写入该项目供团队共享；若项目已存在{' '}
          <code>AGENTS.md</code> 或其他同名规则文件，系统会自动跳过绝不覆盖。
        </p>

        {errorMsg && (
          <div
            role="alert"
            className="rounded-xl px-3 py-2"
            style={{ backgroundColor: 'var(--red-soft)', color: 'var(--red)' }}
          >
            {errorMsg}
          </div>
        )}

        {result && (
          <div
            className="rounded-2xl px-3 py-2.5 flex flex-col gap-1"
            style={{
              backgroundColor: 'var(--green-soft)',
              color: 'var(--green)',
            }}
          >
            <div className="font-semibold">
              已安全接入：新写入 {result.copiedFiles.length} 个文件，跳过已有{' '}
              {result.skippedExistingFiles.length} 个文件
            </div>
            {result.skippedExistingFiles.length > 0 && (
              <div className="text-[11px]">
                已保护跳过：{result.skippedExistingFiles.join('、')}
              </div>
            )}
          </div>
        )}

        <div className="flex justify-end gap-2 pt-1">
          <button
            type="button"
            onClick={() => {
              setResult(null);
              setErrorMsg(null);
              onClose();
            }}
            className="px-4 py-2 rounded-full border font-semibold cursor-pointer"
            style={{ borderColor: 'var(--border)' }}
          >
            {result ? '完成' : '取消'}
          </button>
          {!result && (
            <button
              type="button"
              disabled={submitting}
              onClick={() => void handleConfirm()}
              className="px-4 py-2 rounded-full font-semibold cursor-pointer disabled:opacity-50"
              style={{
                backgroundColor: 'var(--ink-btn)',
                color: 'var(--ink-btn-text)',
              }}
            >
              {submitting ? '正在安全写入...' : '确认接入（不覆盖已有文件）'}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
