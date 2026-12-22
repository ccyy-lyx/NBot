/** 主人「需要你」收件箱。面板展示服务端摘要，审批和提问回原会话处理。 */
import { AlertTriangle, CheckCircle2, ChevronDown, HelpCircle, ShieldAlert, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { CodeAttentionEventDto, CodeAttentionGroupDto, CodeSessionDto } from '@nbot/shared';
import type { AttentionRenderedEntry, useCodeAttention } from '../hooks/useCodeAttention';

type InboxState = Pick<ReturnType<typeof useCodeAttention>,
  'summary' | 'pages' | 'groups' | 'loading' | 'busy' | 'error' | 'denied' | 'refresh' | 'loadPage' | 'loadGroup' | 'update'>
  & Partial<Pick<ReturnType<typeof useCodeAttention>, 'visitSync' | 'capability'>>;
export interface CodeAttentionInboxProps {
  state: InboxState;
  sessions: CodeSessionDto[];
  onClose: () => void;
  onBeforeOpenSession?: (entry: AttentionRenderedEntry) => void;
  onOpenSession: (item: CodeAttentionEventDto) => void;
}

const timeFormat = new Intl.DateTimeFormat('zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const actionClass = 'min-h-9 shrink-0 rounded-lg px-2 text-xs font-medium cursor-pointer hover:underline disabled:cursor-wait disabled:opacity-50';

export function CodeAttentionInbox({ state, sessions, onClose, onBeforeOpenSession, onOpenSession }: CodeAttentionInboxProps) {
  const [showIgnored, setShowIgnored] = useState(false);
  const [expanded, setExpanded] = useState<string[]>([]);
  const panel = useRef<HTMLDialogElement>(null);
  const { summary, pages, groups, loading, busy, error, denied, refresh, loadPage, loadGroup, update,
    visitSync, capability } = state;
  const disabled = Boolean(busy) || loading;
  // S22：能力与访问同步的明确中文状态；断网/无权不画成需升级。
  const capabilityNotice = capability && capability.state !== 'ready' && capability.state !== 'unknown' &&
    capability.state !== 'denied' ? capability.message : null;
  const syncNotice = visitSync && visitSync.message && visitSync.message !== error ? visitSync.message : null;

  useEffect(() => {
    const dialog = panel.current;
    // 原生模态负责键盘焦点、Esc 和归还入口焦点。
    if (dialog && typeof dialog.showModal === 'function') dialog.showModal();
    else if (dialog) dialog.open = true;
    return () => { dialog?.close?.(); };
  }, []);

  const sessionTitle = (id: string) => sessions.find((session) => session.id === id)?.title ?? 'Code 会话';

  /** 只把本次实际展开并显示的行交给入口，折叠组预览不能冒充已见明细。 */
  const openSession = (selected: CodeAttentionEventDto) => {
    if (!pages) return;
    const revision = showIgnored ? pages.ignored.revision : pages.pending.revision;
    const visibleRows = showIgnored ? [] : [...pages.pending.pending];
    if (!showIgnored && !summary?.quiet && pages.recent.revision === revision) {
      for (const preview of pages.recent.recent) {
        if (preview.sourceCount === 1) visibleRows.push(...preview.items);
        else if (expanded.includes(preview.id)) visibleRows.push(...(groups[preview.id] ?? preview).items);
      }
    }
    onBeforeOpenSession?.({ selected, revision, visibleRows });
    onOpenSession(selected);
  };

  const row = (item: CodeAttentionEventDto) => {
    const pending = item.kind === 'approval' || item.kind === 'question';
    const Icon = item.kind === 'approval' ? ShieldAlert : item.kind === 'question' ? HelpCircle
      : item.kind === 'root_completed' ? CheckCircle2 : AlertTriangle;
    return (
      <li key={item.id} className="flex min-w-0 flex-wrap items-center gap-1 rounded-xl px-2" style={{ backgroundColor: 'var(--subtle-bg)' }}>
        <button type="button" onClick={() => openSession(item)} className="flex flex-1 min-w-0 items-center gap-2 p-2 text-left cursor-pointer">
          <Icon size={16} className="shrink-0" aria-hidden />
          <span className="min-w-0">
            <span className="block break-words text-sm font-semibold">{item.title}</span>
            <span className="block break-words text-xs" style={{ color: 'var(--muted)' }}>{sessionTitle(item.sessionId)}</span>
            <span className="block text-xs" style={{ color: 'var(--muted)' }}>
              {item.readAt ? pending ? '已读 · 仍待处理' : '已读' : '未读'} · <time dateTime={item.occurredAt}>{timeFormat.format(new Date(item.occurredAt))}</time>
            </span>
          </span>
        </button>
        {!item.readAt && <button type="button" className={actionClass} disabled={disabled}
          onClick={() => void update({ id: item.id, action: 'read' })}>
          {busy === item.id ? '保存中…' : '标为已读'}
        </button>}
        <button type="button" className={actionClass} disabled={disabled}
          onClick={() => void update({ id: item.id, action: item.ignoredAt ? 'unignore' : 'ignore' })}>
          {item.ignoredAt ? '撤销忽略' : '忽略'}
        </button>
      </li>
    );
  };

  const recentGroup = (preview: CodeAttentionGroupDto) => {
    if (preview.sourceCount === 1) return <ul key={preview.id}>{preview.items.map(row)}</ul>;
    const group = groups[preview.id] ?? preview;
    const isExpanded = expanded.includes(group.id);
    return (
      <div key={group.id} className="rounded-xl border p-2" style={{ borderColor: 'var(--border)' }}>
        <button type="button" aria-expanded={isExpanded} className="flex w-full min-h-10 items-center gap-2 px-1 text-left cursor-pointer"
          onClick={() => {
            setExpanded((current) => isExpanded ? current.filter((id) => id !== group.id) : [...current, group.id]);
            if (!isExpanded && !groups[group.id]) void loadGroup(group.id, false);
          }}>
          <span className="min-w-0 flex-1 break-words text-sm">
            <strong>{preview.items[0]?.title}</strong> · {group.sourceCount} 条
            <span className="block text-xs" style={{ color: 'var(--muted)' }}>
              {sessionTitle(group.sessionId)}{group.unreadCount > 0 ? ` · ${group.unreadCount} 未读` : ''}
            </span>
          </span>
          <ChevronDown aria-hidden size={16} className={isExpanded ? 'rotate-180' : ''} />
        </button>
        {isExpanded && <>
          <ul className="mt-1 grid gap-1.5">{group.items.map(row)}</ul>
          {group.cursor && <button type="button" className={actionClass} disabled={disabled}
            onClick={() => void loadGroup(group.id, true)}>加载更多组内动态</button>}
        </>}
      </div>
    );
  };

  return (
    <dialog ref={panel} aria-label="需要你" aria-modal="true"
      className="fixed inset-x-0 top-[max(1rem,env(safe-area-inset-top))] mx-auto my-0 w-[calc(100%-1.5rem)] max-w-2xl max-h-[88dvh] overflow-hidden rounded-2xl border shadow-2xl backdrop:bg-black/45"
      style={{ backgroundColor: 'var(--card-bg)', borderColor: 'var(--border)', color: 'var(--text)' }}
      onCancel={(event) => { event.preventDefault(); onClose(); }}
      onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div className="flex max-h-[88dvh] flex-col">
        <header className="flex shrink-0 items-center gap-2 border-b px-4 py-2" style={{ borderColor: 'var(--border)' }}>
          <h2 className="mr-auto text-base font-semibold">需要你</h2>
          {!denied && <button type="button" className={actionClass} disabled={loading} onClick={() => void refresh()}>刷新</button>}
          <button type="button" aria-label="关闭收件箱" onClick={onClose} className="grid size-9 place-items-center rounded-lg cursor-pointer">
            <X size={18} aria-hidden />
          </button>
        </header>
        <div className="grid gap-4 overflow-y-auto p-4">
          {denied ? <p role="alert" style={{ color: 'var(--red)' }}>无权查看收件箱。</p> : <>
            {capabilityNotice && <p role="status" className="text-xs" style={{ color: 'var(--muted)' }}>{capabilityNotice}</p>}
            {syncNotice && <p role="status" className="text-xs" style={{ color: 'var(--muted)' }}>{syncNotice}</p>}
            {summary && <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
              <span>{summary.counts.unreadCount} 条未读</span>
              <span>{summary.counts.pendingCount} 条待处理{summary.counts.ignoredPendingCount > 0 && `（${summary.counts.ignoredPendingCount} 条已忽略）`}</span>
              <label className="ml-auto flex min-h-9 items-center gap-1.5 cursor-pointer">
                <input type="checkbox" checked={summary.quiet} disabled={disabled}
                  onChange={(event) => void update({ quiet: event.target.checked })} />免打扰
              </label>
            </div>}
            {error && <div role="alert" className="flex flex-wrap items-center gap-2 rounded-xl px-3 py-1 text-sm"
              style={{ backgroundColor: 'var(--red-soft)', color: 'var(--red)' }}>
              <span>{error}</span>
              <button type="button" className={actionClass} onClick={() => void refresh()}>重试</button>
            </div>}
            {!pages && !error && <p role="status" className="text-sm" style={{ color: 'var(--muted)' }}>正在读取收件箱…</p>}
            {pages && <>
              <div className="flex gap-2 border-b" style={{ borderColor: 'var(--border)' }}>
                <button type="button" className={actionClass} aria-pressed={!showIgnored} onClick={() => setShowIgnored(false)}>收件箱</button>
                <button type="button" className={actionClass} aria-pressed={showIgnored} onClick={() => setShowIgnored(true)}>已忽略</button>
              </div>
              {showIgnored ? <section aria-label="已忽略" className="grid gap-2">
                {pages.ignored.ignored.length > 0 ? <ul className="grid gap-1.5">{pages.ignored.ignored.map(row)}</ul>
                  : <p className="text-sm" style={{ color: 'var(--muted)' }}>没有已忽略事项</p>}
                {pages.ignored.nextCursor && <button type="button" className={actionClass} disabled={disabled}
                  onClick={() => void loadPage('ignored')}>加载更多已忽略事项</button>}
              </section> : <div className="grid gap-4 sm:grid-cols-2">
                <section className="min-w-0">
                  <h3 className="mb-2 text-sm font-semibold">待处理</h3>
                  {pages.pending.pending.length > 0 ? <ul className="grid gap-1.5">{pages.pending.pending.map(row)}</ul>
                    : <p className="text-sm" style={{ color: 'var(--muted)' }}>没有待处理事项</p>}
                  {pages.pending.nextCursor && <button type="button" className={actionClass} disabled={disabled}
                    onClick={() => void loadPage('pending')}>加载更多待处理事项</button>}
                </section>
                <section className="min-w-0">
                  <h3 className="mb-2 text-sm font-semibold">最近动态</h3>
                  {summary?.quiet ? <p className="text-sm" style={{ color: 'var(--muted)' }}>免打扰已开启，最近动态已收起</p>
                    : pages.recent.recent.length > 0 ? <div className="grid gap-1.5">
                      {pages.recent.recent.map(recentGroup)}
                      {pages.recent.nextCursor && <button type="button" className={actionClass} disabled={disabled}
                        onClick={() => void loadPage('recent')}>加载更多最近动态</button>}
                    </div> : <p className="text-sm" style={{ color: 'var(--muted)' }}>没有最近动态</p>}
                </section>
              </div>}
            </>}
          </>}
        </div>
      </div>
    </dialog>
  );
}
