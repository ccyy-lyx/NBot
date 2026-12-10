/**
 * 注入内容只读预览弹窗（apps/web）
 * 职责：按当前技能向 Worker 请求会注入的完整前导，只读展示来源/版本；
 * 不写目标项目、不执行任务；Worker 离线/超时显示人话原因。
 */
import { useEffect, useState } from 'react';
import { RefreshCw, X } from 'lucide-react';
import {
  BUILTIN_WORKFLOW_SKILLS,
  type WorkflowSkillId,
} from '@nbot/shared';
import { useAuth } from '../context/AuthContext';
import { ApiClientError } from '../lib/api';

interface PreviewState {
  finalPrompt: string;
  sources: string[];
  bundleVersion: string;
  detectedProjectRules: string[];
  truncated: boolean;
}

export function InjectionPreviewModal({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const { api } = useAuth();
  const [skill, setSkill] = useState<WorkflowSkillId>('auto');
  const [preview, setPreview] = useState<PreviewState | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    void api
      .previewCodeInjection({ skill })
      .then((res) => {
        if (!cancelled) setPreview(res);
      })
      .catch((err) => {
        if (cancelled) return;
        setPreview(null);
        setError(
          err instanceof ApiClientError
            ? err.userMessage
            : '无法读取注入内容，请确认主力电脑在线后重试'
        );
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [api, open, skill, refreshTick]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-[70] flex items-center justify-center px-4"
      style={{ backgroundColor: 'rgba(0,0,0,0.34)' }}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="injection-preview-title"
        className="w-full max-w-[760px] max-h-[88vh] rounded-2xl border flex flex-col overflow-hidden"
        style={{ backgroundColor: 'var(--card-bg)', borderColor: 'var(--border)' }}
      >
        <div
          className="flex items-center gap-2 px-4 py-3 border-b"
          style={{ borderColor: 'var(--border)' }}
        >
          <h3 id="injection-preview-title" className="text-sm font-extrabold">
            本次注入内容（只读）
          </h3>
          <span
            className="text-[10px] px-2 py-0.5 rounded-full"
            style={{ backgroundColor: 'var(--green-soft)', color: 'var(--green)' }}
          >
            不写项目文件
          </span>
          <button
            type="button"
            aria-label="关闭注入预览"
            onClick={onClose}
            className="ml-auto w-7 h-7 rounded-full flex items-center justify-center cursor-pointer"
            style={{ backgroundColor: 'var(--subtle-bg)', color: 'var(--text-2)' }}
          >
            <X size={14} />
          </button>
        </div>
        <div className="px-4 py-2.5 border-b flex items-center gap-2 flex-wrap" style={{ borderColor: 'var(--border)' }}>
          <label className="text-[11px] font-semibold" style={{ color: 'var(--text-2)' }}>
            技能
            <select
              value={skill}
              onChange={(event) => setSkill(event.target.value as WorkflowSkillId)}
              className="ml-1 px-2 py-1 rounded-lg border text-[11px]"
              style={{ borderColor: 'var(--border)', backgroundColor: 'var(--card-bg)', color: 'var(--text)' }}
            >
              {BUILTIN_WORKFLOW_SKILLS.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.shortName}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            onClick={() => setRefreshTick((value) => value + 1)}
            className="inline-flex items-center gap-1 px-2 py-1 rounded-full border text-[10.5px] font-semibold cursor-pointer"
            style={{ borderColor: 'var(--border)', color: 'var(--text-2)' }}
          >
            <RefreshCw size={10} /> 重新读取
          </button>
          {preview ? (
            <span className="text-[10px]" style={{ color: 'var(--muted)' }}>
              版本 {preview.bundleVersion}
            </span>
          ) : null}
        </div>
        <div className="flex-1 min-h-0 overflow-auto px-4 py-3 flex flex-col gap-2">
          {loading ? (
            <div className="text-[11.5px]" style={{ color: 'var(--muted)' }}>
              正在从主力电脑读取注入内容…
            </div>
          ) : error ? (
            <div
              role="alert"
              className="rounded-xl border px-3 py-2 text-[11.5px] leading-relaxed"
              style={{
                borderColor: 'var(--red-border)',
                backgroundColor: 'var(--red-soft)',
                color: 'var(--red)',
              }}
            >
              {error}
            </div>
          ) : preview && preview.finalPrompt ? (
            <>
              <div className="flex gap-1.5 flex-wrap">
                {preview.sources.map((source) => (
                  <span
                    key={source}
                    className="text-[10px] px-2 py-0.5 rounded-full"
                    style={{ backgroundColor: 'var(--subtle-bg)', color: 'var(--text-2)' }}
                  >
                    {source}
                  </span>
                ))}
                {preview.truncated ? (
                  <span className="text-[10px] font-semibold" style={{ color: 'var(--orange)' }}>
                    已截断
                  </span>
                ) : null}
              </div>
              <pre
                className="rounded-xl border px-3 py-2 text-[10.5px] leading-relaxed whitespace-pre-wrap break-words"
                style={{
                  borderColor: 'var(--border)',
                  backgroundColor: 'var(--subtle-bg)',
                  color: 'var(--text-2)',
                }}
              >
                {preview.finalPrompt}
              </pre>
              <div className="text-[10px]" style={{ color: 'var(--muted)' }}>
                来源：随仓内置 coding_flow · 只读。项目规则仅做只读检测，不会修改目标目录。
              </div>
            </>
          ) : (
            <div className="text-[11.5px] leading-relaxed" style={{ color: 'var(--muted)' }}>
              当前没有可预览的注入内容。请先在主力电脑点击「刷新内置工作流」，失败时会保留上次版本。
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
