/**
 * B2-1：父会话内的子任务面板。
 * 只展示父会话下的子任务；子会话本身不进左侧主列表。
 */
import { Clock3, MessageSquare, Square, Waypoints } from 'lucide-react';
import type { CodeSubagentRunDto, CodeSubagentStatus } from '@nbot/shared';

const STATUS_LABEL: Record<CodeSubagentStatus, string> = {
  queued: '排队中',
  running: '运行中',
  waiting_approval: '等待审批',
  waiting_question: '等待回答',
  done: '完成',
  failed: '失败',
  canceled: '已取消',
  timeout: '超时',
  interrupted_offline: '已中断',
};

const STATUS_STYLE: Record<
  CodeSubagentStatus,
  { color: string; background: string }
> = {
  queued: { color: 'var(--muted)', background: 'var(--subtle-bg)' },
  running: { color: 'var(--green)', background: 'var(--green-soft, #dcfce7)' },
  waiting_approval: {
    color: 'var(--warn-text)',
    background: 'var(--warn-bg)',
  },
  waiting_question: {
    color: 'var(--warn-text)',
    background: 'var(--warn-bg)',
  },
  done: { color: 'var(--green)', background: 'var(--green-soft, #dcfce7)' },
  failed: { color: 'var(--red)', background: 'var(--red-soft, #fee2e2)' },
  canceled: { color: 'var(--muted)', background: 'var(--subtle-bg)' },
  timeout: { color: 'var(--red)', background: 'var(--red-soft, #fee2e2)' },
  interrupted_offline: {
    color: 'var(--red)',
    background: 'var(--red-soft, #fee2e2)',
  },
};

const ACTIVE_STATUSES: CodeSubagentStatus[] = [
  'queued',
  'running',
  'waiting_approval',
  'waiting_question',
];

function formatDuration(run: CodeSubagentRunDto): string {
  if (!run.startedAt) return '未开始';
  const start = new Date(run.startedAt).getTime();
  if (!Number.isFinite(start)) return '未开始';
  const end = run.endedAt ? new Date(run.endedAt).getTime() : Date.now();
  if (!Number.isFinite(end) || end < start) return '—';
  const seconds = Math.max(0, Math.round((end - start) / 1000));
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest > 0 ? `${minutes} 分 ${rest} 秒` : `${minutes} 分`;
}

export interface CodeSubagentPanelProps {
  runs: CodeSubagentRunDto[];
  /** 父会话等待中时显示总提示 */
  waiting?: boolean;
  onStop?: (childSessionId: string) => void;
  onOpen?: (childSessionId: string) => void;
}

export function CodeSubagentPanel({
  runs,
  waiting = false,
  onStop,
  onOpen,
}: CodeSubagentPanelProps) {
  if (runs.length === 0) return null;
  const activeCount = runs.filter((run) =>
    ACTIVE_STATUSES.includes(run.status)
  ).length;
  return (
    <section
      aria-label="子任务"
      className="mx-4 mt-2 rounded-2xl border p-3 flex flex-col gap-2"
      style={{ borderColor: 'var(--border)', backgroundColor: 'var(--card-bg)' }}
    >
      <div className="flex items-center gap-2 flex-wrap">
        <Waypoints size={14} style={{ color: 'var(--accent)' }} />
        <span className="text-xs font-semibold">
          {waiting
            ? `等待子任务 ${activeCount} 个`
            : `子任务 ${runs.length} 个`}
        </span>
        {waiting && (
          <span
            className="text-[10px] px-1.5 py-0.5 rounded-full"
            style={{
              color: 'var(--warn-text)',
              backgroundColor: 'var(--warn-bg)',
            }}
          >
            完成后自动继续
          </span>
        )}
      </div>
      <div className="flex flex-col gap-1.5">
        {runs.map((run) => {
          const style = STATUS_STYLE[run.status] ?? {
            color: 'var(--muted)',
            background: 'var(--subtle-bg)',
          };
          const active = ACTIVE_STATUSES.includes(run.status);
          return (
            <div
              key={run.id}
              className="rounded-xl border px-2.5 py-2 flex flex-col gap-1"
              style={{ borderColor: 'var(--border-soft)' }}
            >
              <div className="flex items-center gap-2 flex-wrap">
                <button
                  type="button"
                  className="text-left text-[12px] font-semibold truncate min-w-0 flex-1 cursor-pointer"
                  onClick={() => onOpen?.(run.childSessionId)}
                  title="进入子会话时间线"
                >
                  {run.title}
                </button>
                <span
                  className="text-[10px] px-1.5 py-0.5 rounded-full shrink-0"
                  style={{ color: style.color, backgroundColor: style.background }}
                >
                  {STATUS_LABEL[run.status] ?? run.status}
                </span>
                {run.role === 'reviewer' ? (
                  <span
                    className="text-[10px] px-1.5 py-0.5 rounded-full shrink-0"
                    style={{
                      color: 'var(--accent)',
                      backgroundColor: 'var(--subtle-bg)',
                    }}
                  >
                    审查
                  </span>
                ) : null}
                {run.verdict ? (
                  <span
                    className="text-[10px] px-1.5 py-0.5 rounded-full shrink-0"
                    style={{
                      color:
                        run.verdict === 'go' ? 'var(--green)' : 'var(--red)',
                      backgroundColor:
                        run.verdict === 'go'
                          ? 'var(--green-soft, #dcfce7)'
                          : 'var(--red-soft, #fee2e2)',
                    }}
                  >
                    {run.verdict === 'go' ? 'GO' : 'NO-GO'}
                  </span>
                ) : null}
                <span
                  className="text-[10px] inline-flex items-center gap-1 shrink-0"
                  style={{ color: 'var(--muted)' }}
                >
                  <Clock3 size={10} />
                  {formatDuration(run)}
                </span>
                {onOpen && (
                  <button
                    type="button"
                    className="text-[10px] inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full border cursor-pointer shrink-0"
                    style={{ borderColor: 'var(--border)', color: 'var(--text)' }}
                    onClick={() => onOpen(run.childSessionId)}
                  >
                    <MessageSquare size={9} />
                    {active ? '追问' : '继续对话'}
                  </button>
                )}
                {active && onStop && (
                  <button
                    type="button"
                    className="text-[10px] inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full border cursor-pointer shrink-0"
                    style={{
                      borderColor: 'var(--border)',
                      color: 'var(--red)',
                    }}
                    onClick={() => onStop(run.childSessionId)}
                  >
                    <Square size={8} />
                    停止
                  </button>
                )}
              </div>
              {run.resultSummary ? (
                <div
                  className="text-[11px] line-clamp-2 whitespace-pre-wrap break-words"
                  style={{ color: 'var(--text-2)' }}
                >
                  {run.resultSummary}
                </div>
              ) : null}
              {run.errorReason ? (
                <div
                  className="text-[11px] line-clamp-2 whitespace-pre-wrap break-words"
                  style={{ color: 'var(--red)' }}
                >
                  {run.errorReason}
                </div>
              ) : null}
              <div className="text-[9.5px]" style={{ color: 'var(--muted)' }}>
                {/* 失败回退时不能仍显示独立目录，避免误判隔离状态。 */}
                {run.worktreeFallback ? (
                  <>
                    {run.writable ? '可写' : '只读'} ·{' '}
                    <span style={{ color: 'var(--orange, #b45309)' }}>
                      未隔离（已回退主目录）
                    </span>
                  </>
                ) : run.role === 'reviewer'
                  ? '审查 · 只读'
                  : run.writable
                    ? '可写 · 独立 worktree'
                    : '只读'}{' '}
                ·{' '}
                {run.permissionMode === 'readonly'
                  ? '只读权限'
                  : run.permissionMode === 'approval'
                    ? '需审批'
                    : '完全访问'}
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}
