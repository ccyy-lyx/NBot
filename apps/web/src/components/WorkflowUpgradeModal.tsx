/**
 * 已接入项目的清单式工作流升级弹窗（apps/web，仅主人挂载）
 * 职责：
 * 1) 打开先只读预览，按「新增 / 更新 / 已是新版 / 已修改 / 无清单 / 上游移除 / 失败」展示文件清单；
 * 2) 仅用户确认后写盘，写入数量为新增 + 更新；无更新时禁用确认；
 * 3) 显示执行结果、部分失败原因与 409 版本冲突，冲突时要求重新预览。
 */
import { AlertTriangle, CheckCircle2, FolderGit2, X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  WorkflowUpgradeCategory,
  WorkflowUpgradeReport,
} from '@nbot/shared';
import { ApiClientError } from '../lib/api';

const CATEGORY_ORDER: readonly WorkflowUpgradeCategory[] = [
  'add',
  'update',
  'latest',
  'modified',
  'unmanaged',
  'removed',
  'failed',
];

const CATEGORY_META: Record<
  WorkflowUpgradeCategory,
  { label: string; color: string; background: string }
> = {
  add: {
    label: '新增',
    color: 'var(--green)',
    background: 'var(--green-soft)',
  },
  update: {
    label: '更新',
    color: 'var(--link-blue)',
    background: 'var(--subtle-bg)',
  },
  latest: {
    label: '已是新版',
    color: 'var(--text-2)',
    background: 'var(--subtle-bg)',
  },
  modified: {
    label: '跳过·已修改',
    color: 'var(--orange)',
    background: 'var(--orange-soft)',
  },
  unmanaged: {
    label: '跳过·无清单',
    color: 'var(--muted)',
    background: 'var(--subtle-bg)',
  },
  removed: {
    label: '上游已移除',
    color: 'var(--red)',
    background: 'var(--red-soft)',
  },
  failed: {
    label: '失败',
    color: 'var(--red)',
    background: 'var(--red-soft)',
  },
};

const GROUP_TITLES: Record<WorkflowUpgradeCategory, string> = {
  add: '将新增',
  update: '将更新',
  latest: '已是新版',
  modified: '跳过：用户已修改',
  unmanaged: '跳过：无清单',
  removed: '上游已移除（保留不动）',
  failed: '写入失败',
};

const CATEGORY_REASONS: Partial<Record<WorkflowUpgradeCategory, string>> = {
  add: '目标不存在，将直接复制',
  update: '上次 NBot 写入值未变，可安全覆盖',
  latest: '目标内容已等于当前版本，不重复写入',
  modified: '用户改过，与上次 NBot 写入值不一致',
  unmanaged: '没有上次接入清单，保留现状',
  removed: '当前 bundle 已没有该文件，保留原文件不动',
};

export interface WorkflowUpgradeModalProps {
  open: boolean;
  projectId: string | null;
  projectName: string;
  projectPath: string;
  onClose: () => void;
  onPreview: (projectId: string) => Promise<WorkflowUpgradeReport>;
  onApply: (
    projectId: string,
    expectedBundleVersion: string
  ) => Promise<WorkflowUpgradeReport>;
  onApplied?: (report: WorkflowUpgradeReport) => void;
}

type ModalPhase = 'loading' | 'preview' | 'applying' | 'conflict';

function errorMessage(err: unknown, fallback: string): string {
  return err instanceof ApiClientError ? err.userMessage : fallback;
}

export function WorkflowUpgradeModal({
  open,
  projectId,
  projectName,
  projectPath,
  onClose,
  onPreview,
  onApply,
  onApplied,
}: WorkflowUpgradeModalProps) {
  const [phase, setPhase] = useState<ModalPhase>('loading');
  const [report, setReport] = useState<WorkflowUpgradeReport | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [applied, setApplied] = useState(false);
  const requestSeq = useRef(0);
  const applyingRef = useRef(false);
  const previewRef = useRef(onPreview);
  const applyRef = useRef(onApply);
  const appliedRef = useRef(onApplied);
  previewRef.current = onPreview;
  applyRef.current = onApply;
  appliedRef.current = onApplied;

  const loadPreview = useCallback(async () => {
    if (!open || !projectId) return;
    const seq = ++requestSeq.current;
    setPhase('loading');
    setReport(null);
    setErrorMsg(null);
    setApplied(false);
    try {
      const next = await previewRef.current(projectId);
      if (seq !== requestSeq.current) return;
      setReport(next);
      setPhase('preview');
    } catch (err) {
      if (seq !== requestSeq.current) return;
      setPhase('preview');
      setErrorMsg(
        errorMessage(err, '无法读取升级预览，请确认主力电脑在线后重试')
      );
    }
  }, [open, projectId]);

  useEffect(() => {
    void loadPreview();
  }, [loadPreview]);

  if (!open) return null;

  const writableCount = report
    ? report.counts.add + report.counts.update
    : 0;
  const applying = phase === 'applying';
  const loading = phase === 'loading';

  const handleClose = () => {
    if (applyingRef.current) return;
    requestSeq.current += 1;
    onClose();
  };

  const handleApply = async () => {
    if (!projectId || !report || applyingRef.current) return;
    applyingRef.current = true;
    setPhase('applying');
    setErrorMsg(null);
    try {
      const next = await applyRef.current(projectId, report.bundleVersion);
      setReport(next);
      setApplied(true);
      setPhase('preview');
      appliedRef.current?.(next);
    } catch (err) {
      const conflict =
        err instanceof ApiClientError &&
        err.status === 409 &&
        err.userMessage.includes('重新预览');
      if (conflict) {
        setPhase('conflict');
        setErrorMsg(err.userMessage);
      } else {
        setPhase('preview');
        setErrorMsg(
          errorMessage(err, '升级工作流失败，请稍后重试；已写入的文件不受影响')
        );
      }
    } finally {
      applyingRef.current = false;
    }
  };

  const visibleCategories = report
    ? CATEGORY_ORDER.filter((category) => report.counts[category] > 0)
    : [];

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="升级已接入工作流"
      className="fixed inset-0 z-50 bg-black/40 flex items-end sm:items-center justify-center p-0 sm:p-4"
    >
      <div
        className="w-full sm:max-w-2xl max-h-[92vh] sm:max-h-[86vh] flex flex-col rounded-t-3xl sm:rounded-3xl border text-xs overflow-hidden"
        style={{
          backgroundColor: 'var(--card-bg)',
          borderColor: 'var(--border)',
          boxShadow: 'var(--shadow-pop)',
        }}
      >
        <div
          className="shrink-0 px-5 pt-4 pb-3 flex items-start justify-between gap-3 border-b"
          style={{ borderColor: 'var(--border-soft)' }}
        >
          <div className="min-w-0">
            <div className="flex items-center gap-2 font-bold text-sm">
              <FolderGit2 size={16} className="shrink-0" />
              <span>{applied ? '工作流升级完成' : '升级已接入工作流'}</span>
            </div>
            <p
              className="mt-1 leading-relaxed break-all"
              style={{ color: 'var(--muted)' }}
            >
              {projectName} · {projectPath}
              {report ? ` · 当前版本 ${report.bundleVersion}` : ''}
            </p>
          </div>
          <button
            type="button"
            onClick={handleClose}
            disabled={applying}
            aria-label="关闭工作流升级弹窗"
            className="w-7 h-7 rounded-full flex items-center justify-center shrink-0 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
            style={{ backgroundColor: 'var(--subtle-bg)' }}
          >
            <X size={14} />
          </button>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto px-5 py-4 flex flex-col gap-3">
          {loading && (
            <div
              role="status"
              className="py-10 text-center leading-relaxed"
              style={{ color: 'var(--muted)' }}
            >
              正在生成升级预览…（预览只读取文件，不会写入目标项目）
            </div>
          )}

          {phase === 'conflict' && (
            <div
              role="alert"
              className="rounded-2xl px-3.5 py-3 leading-relaxed"
              style={{
                backgroundColor: 'var(--red-soft)',
                color: 'var(--red)',
              }}
            >
              <div className="flex items-center gap-1.5 font-semibold">
                <AlertTriangle size={14} />
                <span>预览已过期</span>
              </div>
              <p className="mt-1">
                {errorMsg ?? '工作流已更新，请重新预览'}
                ；本次没有写入任何文件。
              </p>
            </div>
          )}

          {!loading && phase !== 'conflict' && errorMsg && (
            <div
              role="alert"
              className="rounded-2xl px-3.5 py-2.5 leading-relaxed"
              style={{
                backgroundColor: 'var(--red-soft)',
                color: 'var(--red)',
              }}
            >
              {errorMsg}
            </div>
          )}

          {!loading && phase !== 'conflict' && report && (
            <>
              <div
                className="rounded-2xl px-3.5 py-2.5 leading-relaxed"
                style={{
                  backgroundColor: applied
                    ? 'var(--green-soft)'
                    : 'var(--subtle-bg)',
                  color: applied ? 'var(--green)' : 'var(--text-2)',
                }}
              >
                {applied ? (
                  <div className="flex items-center gap-1.5 font-semibold">
                    <CheckCircle2 size={14} />
                    <span>
                      升级完成：新增 {report.counts.add}、更新{' '}
                      {report.counts.update}
                      {report.counts.failed > 0
                        ? `、失败 ${report.counts.failed}`
                        : ''}
                      ；用户已修改、无清单与上游移除文件均未覆盖。
                    </span>
                  </div>
                ) : (
                  <span>
                    预览不会写入任何文件；确认后只写入「新增」与「更新」两类，共{' '}
                    {writableCount} 个文件。
                  </span>
                )}
              </div>

              {!applied && !report.hasManifest && (
                <div
                  className="rounded-2xl px-3.5 py-2.5 leading-relaxed"
                  style={{
                    backgroundColor: 'var(--orange-soft)',
                    color: 'var(--orange)',
                  }}
                >
                  该项目没有上次接入清单：已有同名文件将全部跳过，只复制新增文件；本版不会接管已有文件。
                </div>
              )}

              <div className="flex flex-wrap gap-1.5">
                {CATEGORY_ORDER.map((category) => {
                  const meta = CATEGORY_META[category];
                  const count = report.counts[category];
                  if (category === 'failed' && count === 0) return null;
                  return (
                    <span
                      key={category}
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[10.5px] font-semibold"
                      style={{
                        backgroundColor: meta.background,
                        color: meta.color,
                      }}
                    >
                      {meta.label} {count}
                    </span>
                  );
                })}
              </div>

              {visibleCategories.length === 0 ? (
                <p
                  className="py-4 text-center leading-relaxed"
                  style={{ color: 'var(--muted)' }}
                >
                  没有可写入的文件，已是最新或全部按安全规则跳过。
                </p>
              ) : (
                visibleCategories.map((category) => {
                  const files = report.files.filter(
                    (file) => file.category === category
                  );
                  return (
                    <section key={category} className="flex flex-col gap-1.5">
                      <h3
                        className="text-[11px] font-bold"
                        style={{ color: 'var(--muted)' }}
                      >
                        {GROUP_TITLES[category]}（{files.length}）
                      </h3>
                      {files.map((file) => (
                        <div
                          key={`${category}:${file.path}`}
                          className="rounded-xl px-3 py-2 flex items-start justify-between gap-2"
                          style={{ backgroundColor: 'var(--subtle-bg)' }}
                        >
                          <div className="min-w-0">
                            <div className="font-semibold break-all">
                              {file.path}
                            </div>
                            <div
                              className="mt-0.5 text-[10.5px]"
                              style={{ color: 'var(--muted)' }}
                            >
                              {file.reason ?? CATEGORY_REASONS[category] ?? ''}
                            </div>
                          </div>
                          <span
                            className="shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold"
                            style={{
                              backgroundColor:
                                CATEGORY_META[category].background,
                              color: CATEGORY_META[category].color,
                            }}
                          >
                            {CATEGORY_META[category].label}
                          </span>
                        </div>
                      ))}
                    </section>
                  );
                })
              )}
            </>
          )}
        </div>

        <div
          className="shrink-0 px-5 py-3 flex justify-end gap-2 border-t"
          style={{ borderColor: 'var(--border-soft)' }}
        >
          {phase === 'conflict' ? (
            <>
              <button
                type="button"
                onClick={handleClose}
                className="px-4 py-2 rounded-full border font-semibold cursor-pointer"
                style={{ borderColor: 'var(--border)' }}
              >
                关闭
              </button>
              <button
                type="button"
                onClick={() => void loadPreview()}
                className="px-4 py-2 rounded-full font-semibold cursor-pointer"
                style={{
                  backgroundColor: 'var(--ink-btn)',
                  color: 'var(--ink-btn-text)',
                }}
              >
                重新预览
              </button>
            </>
          ) : applied ? (
            <button
              type="button"
              onClick={handleClose}
              className="px-4 py-2 rounded-full font-semibold cursor-pointer"
              style={{
                backgroundColor: 'var(--ink-btn)',
                color: 'var(--ink-btn-text)',
              }}
            >
              完成
            </button>
          ) : (
            <>
              <button
                type="button"
                onClick={handleClose}
                disabled={applying}
                className="px-4 py-2 rounded-full border font-semibold cursor-pointer disabled:opacity-40"
                style={{ borderColor: 'var(--border)' }}
              >
                取消
              </button>
              <button
                type="button"
                disabled={loading || applying || writableCount === 0}
                onClick={() => void handleApply()}
                className="px-4 py-2 rounded-full font-semibold cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                style={{
                  backgroundColor: 'var(--ink-btn)',
                  color: 'var(--ink-btn-text)',
                }}
              >
                {applying
                  ? '正在写入…'
                  : writableCount === 0
                    ? '没有可写入的文件'
                    : `确认升级（写入 ${writableCount} 个文件）`}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
