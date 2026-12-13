/**
 * B3-3：「需要你」事件收件箱（apps/web 最小版）
 * 聚合待审批、待回答与最近中断/失败会话；不支持推送 outbox，仅应用内查看。
 */
import { AlertTriangle, CheckCircle2, HelpCircle, ShieldAlert, X } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import type {
  CodeApprovalDto,
  CodeQuestionDto,
  CodeSessionDto,
} from '@nbot/shared';

export interface CodeAttentionInboxProps {
  open: boolean;
  approvals: CodeApprovalDto[];
  questions: CodeQuestionDto[];
  sessions: CodeSessionDto[];
  onClose: () => void;
  onOpenSession: (sessionId: string) => void;
}

type InboxItem = {
  id: string;
  sessionId: string;
  sessionTitle: string;
  kind: 'approval' | 'question' | 'failed' | 'interrupted';
  title: string;
  detail: string;
  createdAt: string;
};

function sessionTitle(
  sessions: CodeSessionDto[],
  sessionId: string
): string {
  return (
    sessions.find((session) => session.id === sessionId)?.title ??
    '未知会话'
  );
}

export function CodeAttentionInbox({
  open,
  approvals,
  questions,
  sessions,
  onClose,
  onOpenSession,
}: CodeAttentionInboxProps) {
  const [dnd, setDnd] = useState(false);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  const needsYou = useMemo<InboxItem[]>(() => {
    const items: InboxItem[] = [];
    for (const approval of approvals.filter((item) => item.status === 'pending')) {
      items.push({
        id: `approval-${approval.id}`,
        sessionId: approval.codeSessionId,
        sessionTitle: sessionTitle(sessions, approval.codeSessionId),
        kind: 'approval',
        title: `待审批：${approval.actionType}`,
        detail:
          approval.targetPath ??
          approval.commandText ??
          approval.feedback ??
          '打开会话查看审批详情',
        createdAt: approval.createdAt,
      });
    }
    for (const question of questions.filter((item) => item.status === 'pending')) {
      items.push({
        id: `question-${question.id}`,
        sessionId: question.codeSessionId,
        sessionTitle: sessionTitle(sessions, question.codeSessionId),
        kind: 'question',
        title: `待回答：${question.title ?? '助手提问'}`,
        detail:
          question.questions?.[0]?.title ??
          question.questions?.[0]?.message ??
          '打开会话回答问题',
        createdAt: question.createdAt,
      });
    }
    return items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }, [approvals, questions, sessions]);

  const recent = useMemo<InboxItem[]>(() => {
    return sessions
      .filter(
        (session) =>
          session.status === 'failed' ||
          session.status === 'interrupted_offline' ||
          session.status === 'aborted'
      )
      .slice(0, 10)
      .map((session) => ({
        id: `session-${session.id}`,
        sessionId: session.id,
        sessionTitle: session.title,
        kind:
          session.status === 'interrupted_offline'
            ? ('interrupted' as const)
            : ('failed' as const),
        title:
          session.status === 'interrupted_offline'
            ? '连接中断'
            : session.status === 'aborted'
              ? '已中止'
              : '运行失败',
        detail: '打开会话查看原因并决定是否重试',
        createdAt: session.updatedAt,
      }));
  }, [sessions]);

  if (!open) return null;

  const renderItem = (item: InboxItem) => {
    const icon =
      item.kind === 'approval' ? (
        <ShieldAlert size={14} style={{ color: 'var(--orange)' }} />
      ) : item.kind === 'question' ? (
        <HelpCircle size={14} style={{ color: 'var(--link-blue)' }} />
      ) : (
        <AlertTriangle size={14} style={{ color: 'var(--red)' }} />
      );
    return (
      <button
        key={item.id}
        type="button"
        onClick={() => {
          onOpenSession(item.sessionId);
          onClose();
        }}
        className="w-full text-left px-3 py-2.5 rounded-2xl flex items-start gap-2 cursor-pointer hover:opacity-80"
        style={{ backgroundColor: 'var(--subtle-bg)' }}
      >
        <span className="mt-0.5 shrink-0">{icon}</span>
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-2 text-xs font-semibold">
            <span className="truncate">{item.sessionTitle}</span>
            <span
              className="ml-auto shrink-0 text-[10px] font-normal"
              style={{ color: 'var(--muted)' }}
            >
              {new Date(item.createdAt).toLocaleString('zh-CN', {
                month: '2-digit',
                day: '2-digit',
                hour: '2-digit',
                minute: '2-digit',
              })}
            </span>
          </span>
          <span className="block text-[11px] mt-0.5 truncate">
            {item.title}
          </span>
          <span
            className="block text-[10px] mt-0.5 truncate"
            style={{ color: 'var(--muted)' }}
          >
            {item.detail}
          </span>
        </span>
      </button>
    );
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center px-3 pt-[8vh]"
      style={{ backgroundColor: 'rgba(0,0,0,0.35)' }}
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Code 事件收件箱"
        className="w-full max-w-lg max-h-[76vh] flex flex-col rounded-3xl border shadow-2xl overflow-hidden"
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
          <span className="text-sm font-semibold flex-1">
            需要你 · {needsYou.length}
          </span>
          <label className="text-[10px] flex items-center gap-1 cursor-pointer" style={{ color: 'var(--muted)' }}>
            <input
              type="checkbox"
              checked={dnd}
              onChange={(event) => setDnd(event.target.checked)}
            />
            免打扰
          </label>
          <button
            type="button"
            aria-label="关闭收件箱"
            onClick={onClose}
            className="w-8 h-8 rounded-full flex items-center justify-center cursor-pointer"
            style={{ color: 'var(--muted)' }}
          >
            <X size={16} />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-3 flex flex-col gap-3">
          {needsYou.length === 0 ? (
            <p className="text-xs text-center py-6" style={{ color: 'var(--muted)' }}>
              <CheckCircle2 size={14} className="inline mr-1" />
              当前没有待审批或待回答
            </p>
          ) : (
            <div className="flex flex-col gap-1.5">{needsYou.map(renderItem)}</div>
          )}

          {!dnd && recent.length > 0 && (
            <div className="flex flex-col gap-1.5">
              <p className="text-[11px] font-semibold" style={{ color: 'var(--muted)' }}>
                最近中断 / 失败
              </p>
              {recent.map(renderItem)}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
