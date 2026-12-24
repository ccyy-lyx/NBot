/**
 * B4-4：Chat 方案一键转交 Code（apps/web）
 * 只允许主人使用；选择已授权工作区后创建 Code 会话并发送带来源的交接内容。
 */
import { Code2, X } from 'lucide-react';
import { useState } from 'react';
import type { AuthorizedProjectDto } from '@nbot/shared';
import { ApiClientError } from '../lib/api';
import { workerOfflineGateTitle, workerPermitPendingHint, type WorkerSurfaceMode } from '../lib/codeWorkerCopy';

export interface ChatToCodeModalProps {
  online: boolean;
  /** V5-WIN-02 r9：同快照写入许可；online 但未确认执行许可时禁用创建并提示等待。 */
  dispatchReady?: boolean;
  /** V5-WIN-02：桌面本地模式用「本机」口径，远程模式用「电脑」口径。 */
  workerSurface?: WorkerSurfaceMode;
  projects: AuthorizedProjectDto[];
  sourceTitle: string;
  initialContent: string;
  onClose: () => void;
  onSubmit: (params: { projectId: string; content: string }) => Promise<void>;
}

export function ChatToCodeModal({
  online,
  dispatchReady,
  workerSurface = 'remote',
  projects,
  sourceTitle,
  initialContent,
  onClose,
  onSubmit,
}: ChatToCodeModalProps) {
  const permitPending = online && typeof dispatchReady === 'boolean' && !dispatchReady;
  const canCreate = online && !permitPending;
  const [projectId, setProjectId] = useState(projects[0]?.id ?? '');
  const [content, setContent] = useState(
    `以下是从 Chat 会话「${sourceTitle}」确认并转交的方案，请在当前工作区执行：\n\n${initialContent}`
  );
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    if (!projectId || !content.trim() || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      await onSubmit({ projectId, content: content.trim() });
    } catch (err) {
      setError(
        err instanceof ApiClientError
          ? err.userMessage
          : err instanceof Error
            ? err.message
            : '转交失败，请稍后重试'
      );
      setSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center px-3"
      style={{ backgroundColor: 'rgba(0,0,0,0.35)' }}
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="转交 Code"
        className="w-full max-w-lg max-h-[82vh] flex flex-col rounded-3xl border shadow-2xl overflow-hidden"
        style={{
          backgroundColor: 'var(--card-bg)',
          borderColor: 'var(--border)',
          color: 'var(--text)',
        }}
        onClick={(event) => event.stopPropagation()}
      >
        <div
          className="flex items-center gap-2 px-4 py-3 border-b"
          style={{ borderColor: 'var(--border)' }}
        >
          <Code2 size={16} />
          <h2 className="text-sm font-semibold flex-1">转交 Code 执行</h2>
          <button
            type="button"
            aria-label="关闭"
            onClick={onClose}
            className="w-8 h-8 rounded-full flex items-center justify-center cursor-pointer"
            style={{ color: 'var(--muted)' }}
          >
            <X size={16} />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-4 flex flex-col gap-3">
          {!online ? (
            <p className="text-xs" style={{ color: 'var(--red)' }}>
              {workerSurface === 'local'
                ? '本机离线，连接后才能新建 Code 会话。'
                : `${workerOfflineGateTitle(workerSurface)}，连接后才能创建 Code 会话。`}
            </p>
          ) : permitPending ? (
            <p className="text-xs" style={{ color: 'var(--warn-text)' }}>
              {workerPermitPendingHint(workerSurface)}
            </p>
          ) : projects.length === 0 ? (
            <p className="text-xs" style={{ color: 'var(--muted)' }}>
              还没有已授权的工作区，请先在 Code 模式添加工作区。
            </p>
          ) : (
            <>
              <div>
                <p className="text-xs font-semibold mb-1.5">选择工作区</p>
                <div className="flex flex-col gap-1.5">
                  {projects.map((project) => (
                    <button
                      key={project.id}
                      type="button"
                      onClick={() => setProjectId(project.id)}
                      className="w-full text-left px-3 py-2 rounded-xl border text-xs cursor-pointer"
                      style={{
                        borderColor:
                          projectId === project.id
                            ? 'var(--accent, #3b82f6)'
                            : 'var(--border)',
                        backgroundColor:
                          projectId === project.id
                            ? 'var(--subtle-bg)'
                            : 'transparent',
                      }}
                    >
                      <span className="font-semibold">{project.name}</span>
                      <span
                        className="block text-[10px] truncate mt-0.5"
                        style={{ color: 'var(--muted)' }}
                      >
                        {project.absPath}
                      </span>
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <p className="text-xs font-semibold mb-1.5">交接内容</p>
                <textarea
                  value={content}
                  onChange={(event) => setContent(event.target.value)}
                  rows={9}
                  maxLength={8000}
                  className="w-full px-3 py-2 rounded-xl border text-xs leading-relaxed resize-y"
                  style={{
                    backgroundColor: 'var(--canvas-bg)',
                    borderColor: 'var(--border)',
                    color: 'var(--text)',
                  }}
                />
                <p className="text-[10px] mt-1" style={{ color: 'var(--muted)' }}>
                  只转交你确认过的内容；请在 Code 中再检查工作区与权限。
                </p>
              </div>
            </>
          )}
          {error && (
            <p className="text-xs" style={{ color: 'var(--red)' }}>
              {error}
            </p>
          )}
        </div>

        <div
          className="flex items-center justify-end gap-2 px-4 py-3 border-t"
          style={{ borderColor: 'var(--border)' }}
        >
          <button
            type="button"
            onClick={onClose}
            className="px-3 py-1.5 rounded-xl border text-xs font-semibold cursor-pointer"
            style={{ borderColor: 'var(--border)' }}
          >
            取消
          </button>
          <button
            type="button"
            disabled={
              submitting ||
              !canCreate ||
              !projectId ||
              !content.trim() ||
              projects.length === 0
            }
            onClick={() => void submit()}
            className="px-3 py-1.5 rounded-xl text-xs font-semibold cursor-pointer disabled:opacity-40"
            style={{
              backgroundColor: 'var(--ink-btn)',
              color: 'var(--ink-btn-text)',
            }}
          >
            {submitting ? '正在转交…' : '创建 Code 会话'}
          </button>
        </div>
      </div>
    </div>
  );
}
