/**
 * Code「总是允许」权限规则弹窗（apps/web，仅主人挂载）
 * 职责：
 * 1) 按「当前工作区 / 全部工作区」筛选规则；
 * 2) 展示规则的动作类型、精确路径/命令、使用次数与最近使用时间；
 * 3) 撤销前二次确认，撤销后由上层刷新；规则只按 workspace + matchKey 精确匹配。
 */
import { Folder, ShieldCheck, Terminal, Trash2, X } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import type { CodePermissionRuleDto } from '@nbot/shared';
import { ApiClientError } from '../lib/api';
import { CODE_ACTION_LABELS } from './codePermissionMeta';

export interface PermissionRulesDialogProps {
  open: boolean;
  rules: CodePermissionRuleDto[];
  currentProjectId: string | null;
  currentProjectName: string;
  onClose: () => void;
  onRevoke: (ruleId: string) => Promise<void>;
}

function ruleTarget(rule: CodePermissionRuleDto): string {
  if (rule.actionType === 'terminal_exec') {
    return rule.commandText ?? '终端命令';
  }
  return rule.targetPath ?? '文件操作';
}

export function PermissionRulesDialog({
  open,
  rules,
  currentProjectId,
  currentProjectName,
  onClose,
  onRevoke,
}: PermissionRulesDialogProps) {
  const [filter, setFilter] = useState<'current' | 'all'>('current');
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setFilter(currentProjectId ? 'current' : 'all');
    setConfirmId(null);
    setRevokingId(null);
    setError(null);
  }, [open, currentProjectId]);

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !revokingId) onClose();
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [open, revokingId, onClose]);

  const visibleRules = useMemo(() => {
    if (filter === 'current' && currentProjectId) {
      return rules.filter((rule) => rule.projectId === currentProjectId);
    }
    return rules;
  }, [currentProjectId, filter, rules]);

  if (!open) return null;

  const handleRevoke = async (ruleId: string) => {
    if (revokingId) return;
    setRevokingId(ruleId);
    setError(null);
    try {
      await onRevoke(ruleId);
      setConfirmId(null);
    } catch (err) {
      setError(
        err instanceof ApiClientError
          ? err.userMessage
          : '撤销权限规则失败，请稍后重试'
      );
    } finally {
      setRevokingId(null);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      style={{ backgroundColor: 'rgba(0, 0, 0, 0.32)' }}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !revokingId) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="权限规则"
        className="w-full max-w-2xl max-h-[90vh] min-[900px]:max-h-[80vh] rounded-3xl border p-4 min-[900px]:p-5 flex flex-col gap-3"
        style={{
          backgroundColor: 'var(--card-bg)',
          borderColor: 'var(--border)',
          boxShadow: '0 24px 64px rgba(0, 0, 0, 0.2)',
        }}
      >
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="text-base font-bold">权限规则</h2>
            <p
              className="text-xs leading-relaxed mt-1"
              style={{ color: 'var(--muted)' }}
            >
              这些是你选择「总是允许」后记住的工作区外操作。只匹配完全相同的操作；撤销后下次会重新询问。
            </p>
          </div>
          <button
            type="button"
            aria-label="关闭权限规则"
            disabled={Boolean(revokingId)}
            onClick={onClose}
            className="w-7 h-7 rounded-full flex items-center justify-center shrink-0 cursor-pointer disabled:opacity-40"
            style={{
              backgroundColor: 'var(--subtle-bg)',
              color: 'var(--text-2)',
            }}
          >
            <X size={14} />
          </button>
        </div>

        <div className="flex items-center gap-1.5 flex-wrap">
          <button
            type="button"
            aria-pressed={filter === 'current'}
            onClick={() => setFilter('current')}
            className="px-3 py-1.5 rounded-full border text-[11px] font-semibold cursor-pointer"
            style={{
              backgroundColor:
                filter === 'current' ? 'var(--ink-btn)' : 'var(--card-bg)',
              borderColor:
                filter === 'current' ? 'var(--ink-btn)' : 'var(--border)',
              color:
                filter === 'current'
                  ? 'var(--ink-btn-text)'
                  : 'var(--text-2)',
            }}
          >
            当前工作区 · {currentProjectName || '未选择'}
          </button>
          <button
            type="button"
            aria-pressed={filter === 'all'}
            onClick={() => setFilter('all')}
            className="px-3 py-1.5 rounded-full border text-[11px] font-semibold cursor-pointer"
            style={{
              backgroundColor:
                filter === 'all' ? 'var(--ink-btn)' : 'var(--card-bg)',
              borderColor:
                filter === 'all' ? 'var(--ink-btn)' : 'var(--border)',
              color:
                filter === 'all' ? 'var(--ink-btn-text)' : 'var(--text-2)',
            }}
          >
            全部工作区
          </button>
          <span className="text-[10px]" style={{ color: 'var(--muted)' }}>
            规则按工作区隔离，只在添加它的工作区内生效。
          </span>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto flex flex-col gap-2 pr-0.5">
          {visibleRules.length === 0 ? (
            <div
              className="rounded-2xl px-4 py-6 text-center text-xs leading-relaxed"
              style={{
                backgroundColor: 'var(--subtle-bg)',
                color: 'var(--muted)',
              }}
            >
              {filter === 'current'
                ? '当前工作区还没有「总是允许」规则。工作区外操作会继续逐次询问。'
                : '还没有任何「总是允许」规则。'}
            </div>
          ) : (
            visibleRules.map((rule) => {
              const confirming = confirmId === rule.id;
              const revoking = revokingId === rule.id;
              return (
                <div
                  key={rule.id}
                  className="rounded-2xl border px-3 py-2.5 flex flex-col gap-1.5"
                  style={{ borderColor: 'var(--border-soft)' }}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex flex-col gap-0.5">
                      <span className="text-xs font-semibold flex items-center gap-1">
                        {rule.actionType === 'terminal_exec' ? (
                          <Terminal size={12} />
                        ) : (
                          <Folder size={12} />
                        )}
                        {CODE_ACTION_LABELS[rule.actionType]}
                      </span>
                      <span
                        className="text-[10.5px] break-all"
                        style={{ color: 'var(--text-2)' }}
                      >
                        {ruleTarget(rule)}
                      </span>
                      <span className="text-[10px]" style={{ color: 'var(--muted)' }}>
                        {rule.projectName ?? rule.projectId} · 使用 {rule.useCount} 次
                        {rule.lastUsedAt
                          ? ` · 最近 ${new Date(rule.lastUsedAt).toLocaleString('zh-CN')}`
                          : ''}
                      </span>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      {confirming ? (
                        <>
                          <button
                            type="button"
                            disabled={revoking}
                            onClick={() => void handleRevoke(rule.id)}
                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[10.5px] font-bold cursor-pointer disabled:opacity-40"
                            style={{
                              backgroundColor: 'var(--red-soft)',
                              color: 'var(--red)',
                            }}
                          >
                            <Trash2 size={10} />
                            <span>{revoking ? '撤销中…' : '确认撤销'}</span>
                          </button>
                          <button
                            type="button"
                            disabled={revoking}
                            onClick={() => setConfirmId(null)}
                            className="px-2 py-1 rounded-full border text-[10.5px] font-semibold cursor-pointer disabled:opacity-40"
                            style={{ borderColor: 'var(--border)' }}
                          >
                            取消
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setConfirmId(rule.id)}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full border text-[10.5px] font-semibold cursor-pointer"
                          style={{
                            borderColor: 'var(--border)',
                            color: 'var(--text-2)',
                          }}
                        >
                          <Trash2 size={10} />
                          <span>撤销</span>
                        </button>
                      )}
                    </div>
                  </div>
                  <div
                    className="text-[9.5px] font-mono truncate"
                    style={{ color: 'var(--muted)' }}
                    title={rule.matchKey}
                  >
                    matchKey: {rule.matchKey}
                  </div>
                </div>
              );
            })
          )}
        </div>

        {error && (
          <div
            role="alert"
            className="rounded-xl px-3 py-1.5 text-[10.5px]"
            style={{ backgroundColor: 'var(--red-soft)', color: 'var(--red)' }}
          >
            {error}
          </div>
        )}

        <div
          className="rounded-2xl px-3 py-2 text-[10px] leading-relaxed flex items-start gap-1.5"
          style={{
            backgroundColor: 'var(--subtle-bg)',
            color: 'var(--text-2)',
          }}
        >
          <ShieldCheck size={12} className="shrink-0 mt-0.5" />
          <span>
            规则按「工作区 + 工具 + 标准化绝对路径 + 完整命令」精确匹配，不支持通配符，避免一次放行扩大成永久大权限。
          </span>
        </div>

        <div className="flex justify-end">
          <button
            type="button"
            onClick={onClose}
            className="px-3.5 py-1.5 rounded-full border text-xs font-semibold cursor-pointer"
            style={{ borderColor: 'var(--border)', color: 'var(--text-2)' }}
          >
            关闭
          </button>
        </div>
      </div>
    </div>
  );
}
