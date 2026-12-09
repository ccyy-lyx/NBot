/**
 * Code 会话的 Agent / 模型 / 思考强度 / 权限胶囊与弹层（apps/web，仅主人挂载）
 * 职责：
 * 1) 输入条上直接展示当前 Agent、模型、思考强度与权限模式；
 * 2) 弹层内按 7 助手就绪状态切换 Agent，按 Agent 能力列模型与思考强度；
 * 3) 权限三选一，并展示当前工作区「总是允许」规则摘要与撤销入口；
 * 4) Agent 切换失败时保留原 Agent，弹层内明确报错。
 */
import {
  Check,
  ChevronUp,
  Cpu,
  Folder,
  Search,
  Settings2,
  Shield,
  Terminal,
  X,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  CODE_AGENT_DISPLAY_NAMES,
  CODE_AGENT_IDS,
  type CodeAgentId,
  type CodePermissionMode,
  type CodePermissionRuleDto,
  type CodeSessionDto,
  type CodeWorkspaceStatusDto,
} from '@nbot/shared';
import { useIsCompactViewport } from '../hooks/useIsCompactViewport';
import { ApiClientError } from '../lib/api';
import {
  CODE_PERMISSION_META,
  formatReasoningEffort,
} from './codePermissionMeta';

export interface CodeAgentSettingsParams {
  agentId: CodeAgentId;
  modelId?: string;
  reasoningEffort?: string;
  permissionMode: CodePermissionMode;
}

export interface AgentModelControlProps {
  status: CodeWorkspaceStatusDto | null;
  session: CodeSessionDto;
  rules: CodePermissionRuleDto[];
  /** 主力电脑离线时禁止调整，但仍展示当前设置 */
  disabled?: boolean;
  onApply: (params: CodeAgentSettingsParams) => Promise<void>;
  onManageRules: () => void;
}

function agentInitials(id: CodeAgentId): string {
  const name = CODE_AGENT_DISPLAY_NAMES[id] ?? id;
  return name.slice(0, 2);
}

function ruleText(rule: CodePermissionRuleDto): string {
  if (rule.actionType === 'terminal_exec') {
    return rule.commandText ?? '终端命令';
  }
  return rule.targetPath ?? '文件操作';
}

export function AgentModelControl({
  status,
  session,
  rules,
  disabled = false,
  onApply,
  onManageRules,
}: AgentModelControlProps) {
  const [open, setOpen] = useState(false);
  const [draftAgentId, setDraftAgentId] = useState<CodeAgentId>(
    session.agentId
  );
  const [draftModelId, setDraftModelId] = useState(session.modelId ?? '');
  const [draftEffort, setDraftEffort] = useState(
    session.reasoningEffort ?? ''
  );
  const [draftPermission, setDraftPermission] = useState<CodePermissionMode>(
    session.permissionMode ?? 'full'
  );
  const [search, setSearch] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const isCompact = useIsCompactViewport();

  const projectRules = useMemo(
    () => rules.filter((rule) => rule.projectId === session.projectId),
    [rules, session.projectId]
  );
  const currentAgent = status?.agents?.[session.agentId] ?? null;
  const currentModel = currentAgent?.models?.find(
    (model) => model.id === session.modelId
  );
  const modelLabel = session.modelId
    ? currentModel?.name ?? session.modelId
    : '默认模型';
  const permission = CODE_PERMISSION_META[session.permissionMode ?? 'full'];
  const selectedAgent = status?.agents?.[draftAgentId] ?? null;
  const models = useMemo(
    () => selectedAgent?.models ?? [],
    [selectedAgent]
  );
  const efforts = selectedAgent?.reasoningEfforts ?? [];
  const agentLocked =
    session.status === 'running' || session.status === 'waiting_approval';
  const agentChanged = draftAgentId !== session.agentId;

  const filteredModels = useMemo(() => {
    const keyword = search.trim().toLowerCase();
    if (!keyword) return models;
    return models.filter(
      (model) =>
        model.name.toLowerCase().includes(keyword) ||
        model.id.toLowerCase().includes(keyword)
    );
  }, [models, search]);

  // 每次打开都从当前会话重新取快照，避免上次取消的草稿串到下一次
  useEffect(() => {
    if (!open) return;
    setDraftAgentId(session.agentId);
    setDraftModelId(session.modelId ?? '');
    setDraftEffort(session.reasoningEffort ?? '');
    setDraftPermission(session.permissionMode ?? 'full');
    setSearch('');
    setError(null);
  }, [
    open,
    session.agentId,
    session.modelId,
    session.reasoningEffort,
    session.permissionMode,
  ]);

  useEffect(() => {
    if (!open) return;
    const handleMouseDown = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', handleMouseDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleMouseDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open]);

  const selectAgent = (agentId: CodeAgentId) => {
    if (disabled || agentLocked) return;
    setDraftAgentId(agentId);
    // 切 Agent 后模型/强度必须按新助手能力重新选，绝不沿用旧助手模型
    setDraftModelId('');
    setDraftEffort('');
    setError(null);
  };

  const handleApply = async () => {
    if (disabled || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      await onApply({
        agentId: draftAgentId,
        modelId: draftModelId || undefined,
        reasoningEffort: draftEffort || undefined,
        permissionMode: draftPermission,
      });
      setOpen(false);
    } catch (err) {
      setError(
        err instanceof ApiClientError
          ? err.userMessage
          : '更新会话设置失败，请稍后重试'
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div ref={rootRef} className="relative flex flex-wrap items-center gap-1.5">
      <button
        type="button"
        aria-label="权限模式与规则"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        title={permission.description}
        className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-full border text-[11px] font-semibold cursor-pointer"
        style={{
          backgroundColor: 'var(--card-bg)',
          borderColor: 'var(--border)',
          color: 'var(--text-2)',
        }}
      >
        <Shield size={11} />
        <span>{permission.label}</span>
      </button>

      <button
        type="button"
        aria-label="选择 Agent、模型、思考强度与权限"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        title="选择 Agent、模型、思考强度与权限"
        className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-full border text-[11px] font-semibold cursor-pointer max-w-[210px] min-[900px]:max-w-[280px]"
        style={{
          backgroundColor: 'var(--card-bg)',
          borderColor: 'var(--border)',
          color: 'var(--text)',
        }}
      >
        <span
          className="w-4 h-4 rounded-full flex items-center justify-center text-[8.5px] font-bold shrink-0"
          style={{
            backgroundColor: 'var(--ink-btn)',
            color: 'var(--ink-btn-text)',
          }}
        >
          {agentInitials(session.agentId)}
        </span>
        <span className="truncate">
          {CODE_AGENT_DISPLAY_NAMES[session.agentId] ?? session.agentId} ·{' '}
          {modelLabel}
        </span>
        <span className="hidden min-[900px]:inline" style={{ color: 'var(--muted)' }}>
          {formatReasoningEffort(session.reasoningEffort)}
        </span>
        <ChevronUp
          size={12}
          className={`shrink-0 transition-transform ${open ? 'rotate-180' : ''}`}
        />
      </button>

      {open && isCompact && (
        <div
          className="fixed inset-0 z-[59]"
          style={{ backgroundColor: 'rgba(0, 0, 0, 0.36)' }}
          onMouseDown={() => setOpen(false)}
        />
      )}

      {open && (
        <div
          role="dialog"
          aria-label="Agent、模型与权限设置"
          data-testid={isCompact ? 'mobile-sheet' : undefined}
          className={`${
            isCompact
              ? 'fixed left-1/2 -translate-x-1/2 bottom-0 w-[372px] max-w-[100vw] max-h-[620px] z-[60] rounded-t-3xl border-b-0'
              : 'absolute right-0 bottom-full mb-2 w-[min(760px,94vw)] max-h-[72vh] z-50 rounded-3xl'
          } overflow-y-auto border p-3 flex flex-col gap-3 text-xs`}
          style={{
            backgroundColor: 'var(--card-bg)',
            borderColor: 'var(--border)',
            boxShadow: '0 18px 48px rgba(0, 0, 0, 0.18)',
            maxHeight: isCompact
              ? 'min(620px, calc(100vh - 16px))'
              : undefined,
          }}
        >
          <div className="flex items-start justify-between gap-2 flex-wrap">
            <div className="min-w-0">
              <b className="text-sm">Agent、模型与权限</b>
              <div className="text-[10.5px] mt-0.5" style={{ color: 'var(--muted)' }}>
                模型和思考强度来自所选 Agent 本机能力；取不到时不伪造，按默认执行。
              </div>
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              {agentLocked && (
                <span
                  className="px-2 py-1 rounded-full text-[10px] font-semibold"
                  style={{
                    backgroundColor: 'var(--warn-bg)',
                    color: 'var(--warn-text)',
                  }}
                >
                  任务执行中 / 待审批，切换 Agent 已暂锁
                </span>
              )}
              <button
                type="button"
                aria-label="关闭 Agent 设置"
                onClick={() => setOpen(false)}
                className="w-7 h-7 rounded-full flex items-center justify-center cursor-pointer"
                style={{
                  backgroundColor: 'var(--subtle-bg)',
                  color: 'var(--text-2)',
                }}
              >
                <X size={13} />
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 min-[900px]:grid-cols-[160px_minmax(0,1fr)_210px] gap-2 min-h-0">
            {/* Agent 列：7 助手就绪状态 */}
            <div className="flex flex-col gap-1 min-w-0">
              <div className="text-[10.5px] font-semibold px-1" style={{ color: 'var(--muted)' }}>
                外部代码助手
              </div>
              {CODE_AGENT_IDS.map((agentId) => {
                const agent = status?.agents?.[agentId];
                const ready = Boolean(agent?.ready);
                const selected = draftAgentId === agentId;
                return (
                  <button
                    key={agentId}
                    type="button"
                    aria-label={`选择 ${CODE_AGENT_DISPLAY_NAMES[agentId]}`}
                    aria-pressed={selected}
                    disabled={disabled || agentLocked || !ready}
                    onClick={() => selectAgent(agentId)}
                    title={!ready ? agent?.reason : agent?.version}
                    className="w-full text-left px-2 py-1.5 rounded-xl border flex items-center gap-1.5 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                    style={{
                      backgroundColor: selected
                        ? 'var(--active-row)'
                        : 'transparent',
                      borderColor: selected
                        ? 'var(--ink-btn)'
                        : 'transparent',
                    }}
                  >
                    <span
                      className="w-1.5 h-1.5 rounded-full shrink-0"
                      style={{
                        backgroundColor: ready
                          ? 'var(--green)'
                          : 'var(--border)',
                      }}
                    />
                    <span className="min-w-0 flex-1">
                      <span className="block text-[11px] font-semibold truncate">
                        {CODE_AGENT_DISPLAY_NAMES[agentId]}
                      </span>
                      <span
                        className="block text-[9.5px] truncate"
                        style={{ color: 'var(--muted)' }}
                      >
                        {ready ? '就绪' : agent?.reason ?? '不可用'}
                      </span>
                    </span>
                    {selected && <Check size={11} className="shrink-0" />}
                  </button>
                );
              })}
            </div>

            {/* 模型列：按 Agent 能力列出，空列表显示默认模型说明 */}
            <div className="flex flex-col gap-1 min-w-0">
              <div className="text-[10.5px] font-semibold px-1" style={{ color: 'var(--muted)' }}>
                模型
              </div>
              <div
                className="flex items-center gap-1.5 px-2 py-1 rounded-xl border"
                style={{ borderColor: 'var(--border)' }}
              >
                <Search size={11} style={{ color: 'var(--muted)' }} />
                <input
                  aria-label="搜索模型"
                  value={search}
                  disabled={models.length === 0}
                  onChange={(event) => setSearch(event.target.value)}
                  placeholder="搜索模型…"
                  className="flex-1 min-w-0 bg-transparent outline-none text-[11px]"
                  style={{ color: 'var(--text)' }}
                />
              </div>

              <button
                type="button"
                aria-pressed={!draftModelId}
                onClick={() => setDraftModelId('')}
                className="w-full text-left px-2 py-1.5 rounded-xl border cursor-pointer"
                style={{
                  backgroundColor: !draftModelId
                    ? 'var(--active-row)'
                    : 'transparent',
                  borderColor: !draftModelId ? 'var(--ink-btn)' : 'transparent',
                }}
              >
                <span className="block text-[11px] font-semibold">默认模型</span>
                <span className="block text-[9.5px]" style={{ color: 'var(--muted)' }}>
                  由 {CODE_AGENT_DISPLAY_NAMES[draftAgentId]} 自行决定
                </span>
              </button>

              <div className="flex flex-col gap-0.5 max-h-44 overflow-y-auto">
                {filteredModels.map((model) => {
                  const selected = draftModelId === model.id;
                  return (
                    <button
                      key={model.id}
                      type="button"
                      aria-pressed={selected}
                      onClick={() => setDraftModelId(model.id)}
                      className="w-full text-left px-2 py-1.5 rounded-xl border flex items-center gap-2 cursor-pointer"
                      style={{
                        backgroundColor: selected
                          ? 'var(--active-row)'
                          : 'transparent',
                        borderColor: selected
                          ? 'var(--ink-btn)'
                          : 'transparent',
                      }}
                    >
                      <span className="min-w-0 flex-1">
                        <span className="block text-[11px] font-semibold truncate">
                          {model.name}
                        </span>
                        {model.tag && (
                          <span
                            className="block text-[9.5px] truncate"
                            style={{ color: 'var(--muted)' }}
                          >
                            {model.tag}
                          </span>
                        )}
                      </span>
                      {selected && <Check size={11} className="shrink-0" />}
                    </button>
                  );
                })}
              </div>

              {models.length === 0 && (
                <div
                  className="rounded-xl px-2 py-2 text-[10px] leading-relaxed"
                  style={{
                    backgroundColor: 'var(--subtle-bg)',
                    color: 'var(--muted)',
                  }}
                >
                  {selectedAgent?.modelListNote
                    ? `${selectedAgent.modelListNote}；将使用默认模型。`
                    : '该助手暂未上报模型列表，将使用其默认模型。'}
                </div>
              )}
            </div>

            {/* 思考强度 / 权限 / 规则摘要 */}
            <div className="flex flex-col gap-2 min-w-0">
              <div>
                <div className="text-[10.5px] font-semibold px-1 mb-1" style={{ color: 'var(--muted)' }}>
                  思考强度
                </div>
                <div className="flex flex-col gap-0.5">
                  <button
                    type="button"
                    aria-pressed={!draftEffort}
                    onClick={() => setDraftEffort('')}
                    className="w-full text-left px-2 py-1.5 rounded-xl border text-[11px] font-semibold cursor-pointer"
                    style={{
                      backgroundColor: !draftEffort
                        ? 'var(--active-row)'
                        : 'transparent',
                      borderColor: !draftEffort
                        ? 'var(--ink-btn)'
                        : 'transparent',
                    }}
                  >
                    默认强度
                  </button>
                  {efforts.map((effort) => {
                    const selected = draftEffort === effort;
                    return (
                      <button
                        key={effort}
                        type="button"
                        aria-pressed={selected}
                        onClick={() => setDraftEffort(effort)}
                        className="w-full text-left px-2 py-1.5 rounded-xl border text-[11px] font-semibold cursor-pointer"
                        style={{
                          backgroundColor: selected
                            ? 'var(--active-row)'
                            : 'transparent',
                          borderColor: selected
                            ? 'var(--ink-btn)'
                            : 'transparent',
                        }}
                      >
                        {formatReasoningEffort(effort)}
                      </button>
                    );
                  })}
                  {efforts.length === 0 && (
                    <span className="text-[9.5px] px-1" style={{ color: 'var(--muted)' }}>
                      该助手暂未提供强度选项，将使用默认值。
                    </span>
                  )}
                </div>
              </div>

              <div>
                <div className="text-[10.5px] font-semibold px-1 mb-1" style={{ color: 'var(--muted)' }}>
                  权限模式
                </div>
                <div className="flex flex-col gap-0.5">
                  {(Object.keys(CODE_PERMISSION_META) as CodePermissionMode[]).map(
                    (mode) => {
                      const meta = CODE_PERMISSION_META[mode];
                      const selected = draftPermission === mode;
                      return (
                        <button
                          key={mode}
                          type="button"
                          aria-pressed={selected}
                          onClick={() => setDraftPermission(mode)}
                          className="w-full text-left px-2 py-1.5 rounded-xl border cursor-pointer"
                          style={{
                            backgroundColor: selected
                              ? 'var(--active-row)'
                              : 'transparent',
                            borderColor: selected
                              ? 'var(--ink-btn)'
                              : 'transparent',
                          }}
                        >
                          <span className="block text-[11px] font-semibold">
                            {meta.label}
                          </span>
                          <span
                            className="block text-[9.5px] leading-snug"
                            style={{ color: 'var(--muted)' }}
                          >
                            {meta.description}
                          </span>
                        </button>
                      );
                    }
                  )}
                </div>
              </div>

              <div
                className="rounded-2xl px-2.5 py-2 flex flex-col gap-1"
                style={{ backgroundColor: 'var(--subtle-bg)' }}
              >
                <div className="flex items-center justify-between gap-1 text-[10px] font-semibold">
                  <span>当前工作区 · 总是允许</span>
                  <span style={{ color: 'var(--muted)' }}>{projectRules.length} 条</span>
                </div>
                {projectRules.length === 0 ? (
                  <span className="text-[9.5px]" style={{ color: 'var(--muted)' }}>
                    还没有规则；选择「总是允许」后才会生成。
                  </span>
                ) : (
                  projectRules.slice(0, 2).map((rule) => (
                    <span
                      key={rule.id}
                      className="text-[9.5px] truncate flex items-center gap-1"
                      style={{ color: 'var(--text-2)' }}
                      title={ruleText(rule)}
                    >
                      {rule.actionType === 'terminal_exec' ? (
                        <Terminal size={9} />
                      ) : (
                        <Folder size={9} />
                      )}
                      <span className="truncate">{ruleText(rule)}</span>
                    </span>
                  ))
                )}
                <button
                  type="button"
                  onClick={() => {
                    setOpen(false);
                    onManageRules();
                  }}
                  className="mt-0.5 inline-flex items-center gap-1 text-[10px] font-semibold cursor-pointer self-start"
                  style={{ color: 'var(--link-blue)' }}
                >
                  <Settings2 size={10} />
                  <span>管理 / 撤销规则</span>
                </button>
              </div>
            </div>
          </div>

          <div
            className="flex items-center justify-between gap-2 flex-wrap pt-2 border-t"
            style={{ borderColor: 'var(--border-soft)' }}
          >
            <div className="text-[10px] min-w-0" style={{ color: 'var(--muted)' }}>
              {disabled
                ? '主力电脑离线，恢复连接后才能调整会话设置。'
                : agentChanged
                  ? '切换 Agent 会生成交接摘要，旧 Agent 的消息仍保留。'
                  : '写文件、删文件、执行命令等敏感操作按所选权限执行。'}
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                disabled={submitting}
                onClick={() => setOpen(false)}
                className="px-3 py-1.5 rounded-full border text-[11px] font-semibold cursor-pointer disabled:opacity-40"
                style={{ borderColor: 'var(--border)', color: 'var(--text-2)' }}
              >
                取消
              </button>
              <button
                type="button"
                disabled={disabled || submitting}
                onClick={() => void handleApply()}
                className="inline-flex items-center gap-1 px-3.5 py-1.5 rounded-full text-[11px] font-semibold cursor-pointer disabled:opacity-40"
                style={{
                  backgroundColor: 'var(--ink-btn)',
                  color: 'var(--ink-btn-text)',
                }}
              >
                <Cpu size={11} />
                <span>
                  {submitting
                    ? agentChanged
                      ? '正在交接…'
                      : '正在保存…'
                    : agentChanged
                      ? '切换并应用'
                      : '应用设置'}
                </span>
              </button>
            </div>
          </div>

          {error && (
            <div
              role="alert"
              className="rounded-xl px-3 py-1.5 text-[10.5px]"
              style={{
                backgroundColor: 'var(--red-soft)',
                color: 'var(--red)',
              }}
            >
              {error}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
