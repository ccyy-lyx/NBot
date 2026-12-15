/**
 * 本次加载展示当前目录的规则证据、可排除的 NBot 附加项及任务送达状态。
 * 保留既有的会话能力和 MCP 入口，桌面和手机共用规则面板。
 */
import { CheckCircle2, ChevronDown, RefreshCw } from 'lucide-react';
import { createContext, useContext, useEffect, useRef, useState } from 'react';
import type {
  CodeMcpServerDto,
  CodeSessionContext,
  CodeSessionDto,
  CodeWorkflowMode,
  CodeWebSearchMode,
  ContextDeliveryDto,
  ContextFailure,
  RuleRelation,
  SkipReason,
  Topic,
  WorkflowItemId,
  WorkflowSkillId,
} from '@nbot/shared';
import { useIsCompactViewport } from '../hooks/useIsCompactViewport';
import { contextItemApplies, type CodeSessionContextView } from '../hooks/useCodeSessionContext';
import type { ContextQueuedSend } from '../hooks/useCodeSendQueue';
import { MobileSheet } from './MobileSheet';

const WORKFLOW_LABELS: Record<CodeWorkflowMode, string> = {
  nbot: 'NBot 工作流',
  native: '跟随助手原生',
  off: '关闭',
};
const WEB_LABELS: Record<CodeWebSearchMode, string> = {
  inherit: '跟随助手',
  on: '开启',
  off: '关闭',
};
const PERMISSION_LABELS: Record<string, string> = {
  full: '完全访问',
  approval: '需审批',
  readonly: '只读分析',
};

export interface ContextResubmission {
  id: string;
  content: string;
  onDismiss: () => void;
  onSubmit: () => void;
}

type RulesView = Pick<CodeSessionContextView,
  'data' | 'onceExcludedIds' | 'loading' | 'scanning' | 'saving' | 'confirming' | 'denied' | 'error' |
  'selectionNotice' | 'refresh' | 'scan' | 'toggleOnce' | 'toggleSession' | 'clearSession'> &
  Partial<Pick<CodeSessionContextView, 'canScanAfterDenial' | 'clearOnce' | 'receipts'>> & {
    queuedDeliveries: ContextQueuedSend[];
    resubmissions?: ContextResubmission[];
    selectedWorkflowSkill?: WorkflowSkillId;
  };

// 手机与桌面入口属于同一工作台，使用同一个范围和发送选择。
export const CodeRulesView = createContext<RulesView | null>(null);

export function SessionCapabilitiesPopover({
  session,
  onLoadServers,
  contextView,
}: {
  session: CodeSessionDto;
  onLoadServers?: () => Promise<CodeMcpServerDto[]>;
  // CodeThread 仍传入旧的读取回调。工作台中的规则与发送共用同一份状态。
  onLoadContext?: () => Promise<CodeSessionContext>;
  contextView?: RulesView;
}) {
  const [open, setOpen] = useState(false);
  const [servers, setServers] = useState<CodeMcpServerDto[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showAllSkills, setShowAllSkills] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const isCompact = useIsCompactViewport();
  const workbenchContext = useContext(CodeRulesView);
  const rules = contextView ?? workbenchContext;

  const snapshot = session.capabilitySnapshot ?? null;
  const skills = snapshot?.skills ?? [];

  const refresh = async () => {
    if (!onLoadServers) return;
    setLoading(true);
    setError(null);
    try {
      setServers((await onLoadServers()) ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : '读取 MCP 服务失败');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!open) return;
    void refresh();
    const onMouseDown = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onMouseDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
      document.removeEventListener('keydown', onKeyDown);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const content = (
    <div className="flex flex-col gap-3 text-[11px]">
      {rules && <SessionRules view={rules} session={session} />}
      {!rules?.denied && <div className="flex flex-col gap-3">
      <div className="grid grid-cols-2 gap-2">
        <Info label="工作流" value={WORKFLOW_LABELS[session.workflowMode ?? 'nbot']} />
        <Info label="联网" value={WEB_LABELS[session.webSearchMode ?? 'inherit']} />
        <Info
          label="权限"
          value={PERMISSION_LABELS[session.permissionMode ?? 'full'] ?? '完全访问'}
        />
        <Info label="助手" value={session.agentId} />
      </div>

      <div className="flex flex-col gap-1.5">
        <div className="flex items-center justify-between">
          <b>Codex 技能 · {skills.length}</b>
          {skills.length > 8 && (
            <button
              type="button"
              onClick={() => setShowAllSkills((value) => !value)}
              className="text-[10px] font-semibold cursor-pointer"
              style={{ color: 'var(--link-blue)' }}
            >
              {showAllSkills ? '收起' : `展开全部 ${skills.length}`}
            </button>
          )}
        </div>
        {skills.length === 0 ? (
          <div className="rounded-xl px-2.5 py-2" style={{ backgroundColor: 'var(--subtle-bg)', color: 'var(--muted)' }}>
            {snapshot
              ? snapshot.reason ?? '本次未探测到技能'
              : '尚未探测；发送一条消息后自动读取。'}
          </div>
        ) : (
          <div className="flex flex-wrap gap-1">
            {(showAllSkills ? skills : skills.slice(0, 8)).map((skill) => (
              <span
                key={`${skill.name}-${skill.source ?? ''}`}
                className="px-2 py-0.5 rounded-full border text-[10px]"
                style={{ borderColor: 'var(--border)', color: 'var(--text-2)' }}
                title={skill.source}
              >
                {skill.name}
              </span>
            ))}
          </div>
        )}
      </div>

      <div className="flex flex-col gap-1.5">
        <div className="flex items-center justify-between">
          <b>MCP 服务 · {servers.length}</b>
          <button
            type="button"
            onClick={() => void refresh()}
            disabled={loading}
            className="inline-flex items-center gap-1 text-[10px] font-semibold cursor-pointer disabled:opacity-50"
            style={{ color: 'var(--link-blue)' }}
          >
            <RefreshCw size={10} className={loading ? 'animate-spin' : ''} />
            {loading ? '读取中…' : '刷新'}
          </button>
        </div>
        {error ? (
          <div className="rounded-xl px-2.5 py-2" style={{ backgroundColor: 'var(--red-soft)', color: 'var(--red)' }}>
            {error}
          </div>
        ) : servers.length === 0 ? (
          <div className="rounded-xl px-2.5 py-2" style={{ backgroundColor: 'var(--subtle-bg)', color: 'var(--muted)' }}>
            {loading ? '正在读取…' : '未探测到 MCP 服务'}
          </div>
        ) : (
          <ul className="flex flex-col gap-1">
            {servers.map((server) => (
              <li key={server.name} className="flex items-center gap-1.5 truncate">
                <CheckCircle2
                  size={10}
                  style={{ color: server.enabled ? 'var(--green)' : 'var(--muted)' }}
                />
                <span className="truncate">{server.name}</span>
                <span className="ml-auto shrink-0" style={{ color: 'var(--muted)' }}>
                  {server.toolCount} 个工具
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>

      {snapshot?.reason && (
        <div className="rounded-xl px-2.5 py-2 text-[10px]" style={{ backgroundColor: 'var(--warn-bg)', color: 'var(--warn-text)' }}>
          探测提示：{snapshot.reason}
        </div>
      )}
      </div>}
    </div>
  );

  return (
    <div ref={rootRef} className="relative shrink-0">
      <button
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => {
          if (!open && rules && !rules.loading) void rules.refresh();
          setOpen(!open);
        }}
        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full border text-[11px] font-semibold cursor-pointer"
        style={{
          backgroundColor: 'var(--card-bg)',
          borderColor: 'var(--border)',
          color: 'var(--text-2)',
        }}
      >
        <span>本次加载</span>
        <ChevronDown size={11} />
      </button>

      {open && !isCompact && (
        <div
          role="dialog"
          aria-label="本次加载"
          className="absolute right-0 top-full z-40 mt-2 max-h-[min(70dvh,48rem)] w-[32rem] max-w-[92vw] overflow-y-auto overscroll-contain rounded-2xl border p-4 [scrollbar-color:var(--muted)_var(--card-bg)]"
          style={{
            backgroundColor: 'var(--card-bg)',
            borderColor: 'var(--border)',
            boxShadow: 'var(--shadow-pop)',
          }}
        >
          {content}
        </div>
      )}

      {isCompact && (
        <MobileSheet open={open} title="本次加载" onClose={() => setOpen(false)}>
          {content}
        </MobileSheet>
      )}
    </div>
  );
}

const relationLabels: Record<RuleRelation['kind'], string> = {
  duplicate: '内容重复', overrides: '明确覆盖', possible_conflict: '可能冲突',
};
const topicLabels: Record<Topic, string> = {
  precommit_check: '提交前检查', log_retention: '日志保留', formatting: '格式规范', testing: '测试', workspace_writes: '工作区写入',
};
const ruleScopeLabels = { project: '项目范围', directory: '目录范围', agent: '当前助手', unknown: '适用范围未知' };
const skipLabels: Record<SkipReason, string> = {
  inaccessible: '无法读取', linked: '跳过链接', oversize: '文件过大', budget: '超出扫描预算',
  unsupported_format: '规则格式未识别', unknown_scope: '适用范围无法确认',
};
const failureLabels: Record<ContextFailure, string> = {
  WORKER_OFFLINE: '主力电脑离线，连接后可以重新扫描。',
  WORKER_INSTALL_MISMATCH: '当前连接的电脑与会话归属不符，请连接授权这条会话的电脑。',
  CONTEXT_UNSUPPORTED: '当前主力电脑暂不支持规则扫描，请更新后重试。',
  CONTEXT_DIR_UNAVAILABLE: '暂时无法打开当前工作目录，请检查目录后重试。',
  CONTEXT_DIR_FORBIDDEN: '你无权查看这条会话的规则，请检查目录授权。',
  CONTEXT_SCAN_TIMEOUT: '扫描超时，请重试。',
  CONTEXT_SCOPE_CHANGED: '会话工作目录或设置已变化，请重新扫描。',
};
const deliveryLabels: Record<ContextDeliveryDto['state'], string> = {
  pending: '待发', blocked: '已阻断', delivered: '已送达', cancelled: '已取消', unknown: '送达未确认',
};
const dateTime = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
});
const actionClass = 'min-h-8 rounded-lg border px-2.5 font-semibold cursor-pointer disabled:opacity-50';
const actionStyle = { borderColor: 'var(--border)', color: 'var(--link-blue)' };
const muted = { color: 'var(--muted)' };

function ContextTime({ value }: { value?: string | null }) {
  return value ? <time dateTime={value}>{dateTime.format(new Date(value))}</time> : <>暂无记录</>;
}

function SessionRules({ view, session }: { view: RulesView; session: CodeSessionDto }) {
  const { data, loading, scanning, saving, confirming, denied, error, selectionNotice, onceExcludedIds } = view;
  const readOnly = Boolean(session.archivedAt);
  const skill = view.selectedWorkflowSkill ?? session.activeWorkflowSkill;
  const applies = (id: WorkflowItemId) => contextItemApplies(id, session.workflowMode, skill);
  const addons = data?.addons.filter(({ id }) => applies(id)) ?? [];
  const failure = data?.failure ?? (data?.workerState === 'offline' ? 'WORKER_OFFLINE'
    : data?.workerState === 'unsupported' ? 'CONTEXT_UNSUPPORTED' : null);
  const snapshot = data?.snapshot;
  const selectedElsewhere = data?.prefs.sessionExcludedIds.some((id) => applies(id) && !addons.some((item) => item.id === id && item.available));
  const unavailableOnce = onceExcludedIds.some((id) => applies(id) && !addons.some((item) => item.id === id && item.available));
  const queued = view.queuedDeliveries.flatMap((item) => {
    const receipt = view.receipts?.[item.clientMsgId] ?? item.contextDelivery;
    if (receipt && receipt.clientMsgId === data?.latestDelivery?.clientMsgId) return [];
    return receipt || item.status === 'failed' ? [{ item, receipt }] : [];
  });

  return <section aria-label="规则与送达" className="flex flex-col gap-3 text-xs leading-relaxed">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h2 className="font-semibold">仓库规则</h2>
      {!readOnly && (!denied || view.canScanAfterDenial) && (
        <button type="button" className={`${actionClass} inline-flex items-center gap-1.5`} style={actionStyle}
          disabled={loading || scanning} onClick={() => void view.scan()}>
          <RefreshCw size={12} aria-hidden className={scanning ? 'animate-spin' : ''} />
          {scanning ? '扫描中…' : '刷新扫描'}
        </button>
      )}
    </div>
    {denied ? <p role="alert" style={{ color: 'var(--red)' }}>你无权查看这条会话的规则或设置排除。</p> : <>
      {data && <p style={muted}>当前工作目录 · {data.workdirKind === 'worktree' ? '隔离工作目录' : '项目根目录'}</p>}
      {(error || failure) && <div role="alert" className="rounded-xl px-3 py-2" style={{ backgroundColor: 'var(--warn-bg)', color: 'var(--warn-text)' }}>
        {failure && <p>{failureLabels[failure]}</p>}
        {error && <p>{error} <button type="button" className="cursor-pointer font-semibold underline" onClick={() => void view.refresh()}>重试读取</button></p>}
      </div>}
      {selectionNotice && <p role="status" style={{ color: 'var(--warn-text)' }}>{selectionNotice}</p>}
      {!data && loading && <p role="status" style={muted}>正在读取规则记录…</p>}
      {data && !snapshot && <p className="rounded-xl px-3 py-2" style={{ backgroundColor: 'var(--subtle-bg)' }}>尚无扫描记录</p>}
      {snapshot && <RuleSnapshot snapshot={snapshot} cached={data.source === 'cache' || scanning || Boolean(failure || error)} />}
      {data && <>
        <section className="flex flex-col gap-2" aria-label="NBot 附加项">
          <h3 className="font-semibold">NBot 附加项</h3>
          {addons.length === 0 && <p style={muted}>当前没有 NBot 附加项</p>}
          {(selectedElsewhere || unavailableOnce) && <p style={{ color: 'var(--warn-text)' }}>有已选附加项在当前范围不可用，请扫描确认或清除相应选择。</p>}
          {selectedElsewhere && !readOnly && <button type="button" className={`${actionClass} self-start`} style={actionStyle}
            disabled={saving || confirming} onClick={() => void view.clearSession()}>清除会话排除</button>}
          {unavailableOnce && !readOnly && <button type="button" className={`${actionClass} self-start`} style={actionStyle}
            disabled={confirming} onClick={view.clearOnce}>清除本次排除</button>}
          {addons.map((addon) => {
            const name = addon.relativePath ? `${addon.relativePath} · NBot 路径提示` : addon.label;
            return <fieldset key={addon.id} className="min-w-0 rounded-xl border px-3 pb-2" style={{ borderColor: 'var(--border)' }}>
              <legend className="max-w-full px-1 font-semibold [overflow-wrap:anywhere]">{name}</legend>
              {addon.read && <p style={muted}>NBot 上次读取 <ContextTime value={addon.read.lastReadAt} /></p>}
              {addon.available ? <div className="flex flex-wrap gap-x-5">
                <label className="flex min-h-8 items-center gap-1.5"><input type="checkbox" checked={onceExcludedIds.includes(addon.id)}
                  disabled={readOnly || confirming} onChange={() => view.toggleOnce(addon.id)} />本次不注入</label>
                <label className="flex min-h-8 items-center gap-1.5"><input type="checkbox" checked={data.prefs.sessionExcludedIds.includes(addon.id)}
                  disabled={readOnly || saving || confirming} onChange={() => void view.toggleSession(addon.id)} />本会话不注入</label>
              </div> : <p style={muted}>当前不可选</p>}
            </fieldset>;
          })}
        </section>
        <section className="flex flex-col gap-2" aria-label="任务送达">
          <h3 className="font-semibold">任务送达</h3>
          {data.latestDelivery && <section aria-label="最近送达结果">
            <DeliveryStatus delivery={data.latestDelivery} />
          </section>}
          {!data.latestDelivery && queued.length === 0 && <p style={muted}>暂无送达记录</p>}
          {queued.map(({ item, receipt }) => <div key={item.id} className="min-w-0">
            <p className="truncate" title={item.content}>{item.content}</p>
            {receipt ? <DeliveryStatus delivery={receipt} /> : <p style={{ color: 'var(--warn-text)' }}>{item.error}</p>}
          </div>)}
          {!readOnly && view.resubmissions?.map((resubmission) => <div key={resubmission.id} className="rounded-xl border p-2.5" style={{ borderColor: 'var(--border)' }}>
            <p className="truncate" title={resubmission.content}>{resubmission.content}</p>
            <p style={muted}>原排队任务已取消。确认当前选择后可以重新排队。</p>
            <div className="mt-2 flex flex-wrap gap-2">
              <button type="button" className={actionClass} style={actionStyle} disabled={saving || confirming}
                onClick={resubmission.onSubmit}>按当前选择重新排队</button>
              <button type="button" className={actionClass} style={actionStyle} disabled={confirming}
                onClick={resubmission.onDismiss}>放弃重提</button>
            </div>
          </div>)}
        </section>
      </>}
    </>}
  </section>;
}

/** 只渲染 Worker 可证明的相对路径、关系和时间。 */
function RuleSnapshot({ snapshot, cached }: { snapshot: NonNullable<CodeSessionContext['snapshot']>; cached: boolean }) {
  const titles = new Map([...snapshot.files.map(({ id, relativePath }) => [id, relativePath] as const),
    ...snapshot.addons.map(({ id, label }) => [id, label] as const)]);
  return <div className="flex min-w-0 flex-col gap-2 rounded-xl border px-3 py-2.5" style={{ borderColor: 'var(--border)' }}>
    <div className="flex flex-wrap justify-between gap-1.5">
      <div><b>上次扫描成功</b> <ContextTime value={snapshot.lastScannedAt} /></div>
      {cached && <span className="rounded-md px-1.5" style={{ backgroundColor: 'var(--subtle-bg)', ...muted }}>上次结果</span>}
    </div>
    {snapshot.coverage === 'partial' && <p style={{ color: 'var(--warn-text)' }}>部分未检查</p>}
    {snapshot.relations.length > 0 ? <ul aria-label="规则关系" className="flex flex-col gap-2">
      {snapshot.relations.map((relation) => {
        const left = titles.get(relation.leftId);
        const right = titles.get(relation.rightId);
        const preferred = relation.preferredId ? titles.get(relation.preferredId) : null;
        const basis = relation.basis === 'same_requirement' ? '在适用范围内提出相同要求。'
          : relation.basis === 'project_over_nbot' ? `${preferred} 优先。项目约定优先于 NBot 通用建议。`
            : '优先顺序由外部助手决定，NBot 未证实。';
        return <li key={`${relation.kind}:${relation.leftId}:${relation.rightId}:${relation.topic}:${relation.scope}`}>
          <h3 className="font-semibold" style={relation.kind === 'possible_conflict' ? { color: 'var(--warn-text)' } : undefined}>
            {relationLabels[relation.kind]} · {topicLabels[relation.topic]}
          </h3>
          <p className="[overflow-wrap:anywhere]" style={muted}>{left} 与 {right} · {ruleScopeLabels[relation.scope]}</p>
          <p>{basis}</p>
        </li>;
      })}
    </ul> : <p style={muted}>在已检查范围内未发现重复或冲突</p>}
    <details className="rounded-lg px-2 py-1 [overflow-wrap:anywhere]" style={{ backgroundColor: 'var(--subtle-bg)' }}>
      <summary className="cursor-pointer font-semibold">检查范围与跳过原因</summary>
      <p>已检查 {snapshot.checked.length ? snapshot.checked.join('、') : '暂无可确认范围'}</p>
      {snapshot.skipped.length > 0 && <ul className="mt-1" style={muted}>
        {snapshot.skipped.map(({ relativePath, reason }, index) => <li key={`${relativePath}:${reason}:${index}`}>
          {relativePath ?? '其余候选规则'} · {skipLabels[reason]}
        </li>)}
      </ul>}
    </details>
    {snapshot.files.length ? <ul aria-label="仓库规则文件" className="flex flex-col gap-2">
      {snapshot.files.map((file) => <li key={file.id} className="border-t pt-2" style={{ borderColor: 'var(--border-soft)' }}>
        <code className="font-semibold [overflow-wrap:anywhere]">{file.relativePath}</code> <span style={muted}>· {ruleScopeLabels[file.scope]}</span>
        <div className="grid gap-x-3 gap-y-0.5 sm:grid-cols-2" style={muted}>
          <div><span>NBot 上次读取</span> <ContextTime value={file.read?.lastReadAt} /></div>
          <div><span>文件修改时间</span> <ContextTime value={file.fileMtime} /></div>
        </div>
        {file.externalReadAt === null && <p style={muted}>外部助手读取时间未知</p>}
        <p style={muted}>仅提示，外部助手自带读取不受 NBot 拦截</p>
      </li>)}
    </ul> : <p style={muted}>在已检查范围内没有找到仓库规则文件</p>}
  </div>;
}

/** 只有 Worker 确认实际送出时，展示已生效的附加项和送达时间。 */
function DeliveryStatus({ delivery }: { delivery: ContextDeliveryDto }) {
  const { state, effectiveExcludedIds, deliveredAt, reason } = delivery;
  const label = (id: string) => id.startsWith('builtin.skill:') ? id.slice('builtin.skill:'.length)
    : ({ 'builtin.entry': '内置工作流入口', 'builtin.general': '通用工程与表达底线',
      'project.hint:agents': 'AGENTS.md 路径提示', 'project.hint:baseline': '项目基线路径提示',
      'project.hint:claude': 'CLAUDE.md 路径提示' } as Record<string, string>)[id] ?? id;
  return <div className="rounded-xl px-3 py-2 [overflow-wrap:anywhere]" style={{ backgroundColor: 'var(--subtle-bg)' }}>
    <div className="flex flex-wrap gap-x-2">
      <b style={{ color: state === 'delivered' ? 'var(--green)' : state === 'blocked' || state === 'unknown' ? 'var(--warn-text)' : undefined }}>{deliveryLabels[state]}</b>
      {state === 'delivered' && <ContextTime value={deliveredAt} />}
    </div>
    {state === 'delivered' && <>
      <p>实际未注入 {effectiveExcludedIds.map(label).join('、') || '无'}</p>
      {delivery.includedIds.length > 0 && <p>已注入 {delivery.includedIds.map(label).join('、')}</p>}
    </>}
    {state === 'pending' && <p style={muted}>已保存任务选择，正在等待送达确认。</p>}
    {state === 'blocked' && <p>{reason === 'CONTEXT_SCOPE_CHANGED' ? '工作目录已变化，当前任务无法按原选择发出。' : '当前运行通道无法保证按选择排除。'} 可尝试在队列中取消；确认取消后才能按当前选择重新提交。</p>}
    {state === 'unknown' && <p style={muted}>送达结果尚未确认，请先核对原任务，暂不能取消后重新提交。</p>}
  </div>;
}

function Info({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-xl px-2.5 py-2" style={{ backgroundColor: 'var(--subtle-bg)' }}>
      <div className="text-[9.5px]" style={{ color: 'var(--muted)' }}>
        {label}
      </div>
      <div className="text-[11px] font-semibold truncate">{value}</div>
    </div>
  );
}
