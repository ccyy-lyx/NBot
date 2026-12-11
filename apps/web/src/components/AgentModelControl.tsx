/**
 * Code 会话的 Agent / 模型 / 思考强度 / 权限胶囊与弹层（apps/web，仅主人挂载）
 * 职责：
 * 1) 输入条上直接展示当前 Agent、模型、思考强度与权限模式；
 * 2) 弹层内按 7 助手就绪状态切换 Agent，按 Agent 能力列模型与思考强度；
 * 3) 权限三选一，并展示当前工作区「总是允许」规则摘要与撤销入口；
 * 4) Agent 切换失败时保留原 Agent，弹层内明确报错。
 */
import {
  ChevronUp,
  Cpu,
  Folder,
  Settings2,
  Shield,
  Terminal,
  X,
} from 'lucide-react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  CODE_AGENT_DISPLAY_NAMES,
  CODE_AGENT_IDS,
  type CodeAgentCapabilitiesDto,
  type CodeAgentId,
  type CodeModelOptionSelection,
  type CodeModelPreferencesDto,
  type CodePermissionMode,
  type CodePermissionRuleDto,
  type CodeSessionDto,
  type CodeWorkspaceStatusDto,
} from '@nbot/shared';
import { useIsCompactViewport } from '../hooks/useIsCompactViewport';
import { ApiClientError } from '../lib/api';
import {
  mergeCapabilityPreferences,
  type CodeModelPreferencePatch,
} from '../lib/codeModelPreferences';
import {
  CODE_PERMISSION_META,
  formatReasoningEffort,
} from './codePermissionMeta';
import { CodeModelPanel, useCodeModelPreferenceController } from './CodeModelPanel';
import { AgentLogo } from './AgentLogo';
import {
  CodeModelDialog,
  CodeModelTrigger,
} from './CodeModelDialog';

export interface CodeAgentSettingsParams {
  agentId: CodeAgentId;
  modelId?: string;
  reasoningEffort?: string;
  modelOptions?: CodeModelOptionSelection[];
  permissionMode: CodePermissionMode;
}

export interface AgentModelControlProps {
  status: CodeWorkspaceStatusDto | null;
  session: CodeSessionDto;
  rules: CodePermissionRuleDto[];
  /** 主力电脑离线时禁止调整，但仍展示当前设置 */
  disabled?: boolean;
  onApply: (params: CodeAgentSettingsParams) => Promise<void>;
  /** 点模型/档位立即生效；不传时保留“改完再点应用”的旧行为 */
  onApplyModel?: (params: CodeAgentSettingsParams) => Promise<void>;
  /** 选择器内收藏/隐藏保存；不传时只做本地展示，便于独立组件测试 */
  onSaveModelPreferences?: (
    agentId: CodeAgentId,
    patch: CodeModelPreferencePatch,
    expectedRevision: number
  ) => Promise<CodeModelPreferencesDto>;
  /** 旧服务端没有偏好快照时按需读取 */
  onLoadModelPreferences?: (
    agentId: CodeAgentId
  ) => Promise<CodeModelPreferencesDto | null>;
  /** 跳转设置页「模型可见性」 */
  onManageModelVisibility?: () => void;
  onLoadCapabilities?: (
    agentId: CodeAgentId,
    refresh?: boolean,
    cwd?: string
  ) => Promise<CodeAgentCapabilitiesDto>;
  onManageRules: () => void;
}

/** 模型档位按 id 排序后比较，避免数组顺序造成误判 */
function selectionKey(
  selections: CodeModelOptionSelection[] | undefined
): string {
  return JSON.stringify(
    [...(selections ?? [])].sort((a, b) => a.id.localeCompare(b.id))
  );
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
  onApplyModel,
  onSaveModelPreferences,
  onLoadModelPreferences,
  onManageModelVisibility,
  onLoadCapabilities,
  onManageRules,
}: AgentModelControlProps) {
  const [open, setOpen] = useState(false);
  const [hasOpened, setHasOpened] = useState(false);
  const [modelPanelOpen, setModelPanelOpen] = useState(false);
  const [draftAgentId, setDraftAgentId] = useState<CodeAgentId>(
    session.agentId
  );
  const [draftModelId, setDraftModelId] = useState(session.modelId ?? '');
  const [draftModelOptions, setDraftModelOptions] = useState<
    CodeModelOptionSelection[]
  >(session.modelOptions ?? []);
  const [draftPermission, setDraftPermission] = useState<CodePermissionMode>(
    session.permissionMode ?? 'full'
  );
  /** O3：按 Agent 保存已浏览的模型/档位，切回时恢复；点「切换并应用」前不写会话 */
  const [draftsByAgent, setDraftsByAgent] = useState<
    Partial<
      Record<CodeAgentId, { modelId: string; options: CodeModelOptionSelection[] }>
    >
  >({});
  const [capsByAgent, setCapsByAgent] = useState<
    Partial<Record<CodeAgentId, CodeAgentCapabilitiesDto>>
  >({});
  const knownPreferencesRef = useRef<Partial<Record<CodeAgentId, CodeModelPreferencesDto>>>({});
  const [capLoading, setCapLoading] = useState(false);
  const [capError, setCapError] = useState<string | null>(null);
  const capRequestRef = useRef(0);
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
  const sessionSelections = session.modelOptions ?? [];
  const sessionReasoning = sessionSelections.find(
    (option) => option.id === 'reasoningEffort'
  )?.value;
  const sessionSpeed = sessionSelections.find(
    (option) => option.id === 'speed'
  )?.value;
  const sessionContext = sessionSelections.find(
    (option) => option.id === 'contextWindow'
  )?.value;
  const sessionSpeedLabel =
    sessionSpeed === 'fast'
      ? '快速'
      : sessionSpeed === 'priority'
        ? '优先'
        : sessionSpeed === 'standard'
          ? '标准'
          : '';
  const sessionContextLabel =
    typeof sessionContext === 'string' && sessionContext !== 'default'
      ? sessionContext.replace(/k$/i, 'K').replace(/m$/i, 'M')
      : '';
  const permission = CODE_PERMISSION_META[session.permissionMode ?? 'full'];
  const selectedAgent = status?.agents?.[draftAgentId] ?? null;
  const selectedCapabilities =
    capsByAgent[draftAgentId] ?? selectedAgent?.capabilities ?? null;
  const models = useMemo(() => {
    if (selectedCapabilities?.models && selectedCapabilities.models.length > 0) {
      return selectedCapabilities.models;
    }
    if (selectedCapabilities?.catalog?.stale) {
      return selectedAgent?.models ?? [];
    }
    return selectedCapabilities?.models ?? selectedAgent?.models ?? [];
  }, [selectedCapabilities, selectedAgent]);
  const catalog = selectedCapabilities?.catalog ?? null;
  const agentLocked =
    session.status === 'running' || session.status === 'waiting_approval';
  const agentChanged = draftAgentId !== session.agentId;

  // 状态推送可能早于在途目录返回，按助手保存已知的最新偏好。
  useLayoutEffect(() => {
    const snapshots: CodeModelPreferencesDto[] = [];
    for (const id of CODE_AGENT_IDS) {
      const incoming = status?.agents?.[id]?.capabilities?.modelPreferences;
      if (!incoming || incoming.agentId !== id) continue;
      const known = knownPreferencesRef.current[id];
      const latest = known && known.revision > incoming.revision ? known : incoming;
      knownPreferencesRef.current[id] = latest;
      snapshots.push(latest);
    }
    if (snapshots.length === 0) return;
    setCapsByAgent((previous) => {
      let merged = previous;
      for (const snapshot of snapshots) {
        const current = previous[snapshot.agentId];
        if (!current) continue;
        const next = mergeCapabilityPreferences(current, snapshot);
        if (next !== current) {
          if (merged === previous) merged = { ...previous };
          merged[snapshot.agentId] = next;
        }
      }
      return merged;
    });
  }, [status?.agents]);

  const loadCapabilities = async (agentId: CodeAgentId, refresh: boolean) => {
    if (!onLoadCapabilities) return;
    const requestId = ++capRequestRef.current;
    setCapLoading(true);
    setCapError(null);
    try {
      const caps = await onLoadCapabilities(
        agentId,
        refresh,
        session.projectAbsPath
      );
      if (requestId !== capRequestRef.current) return;
      const known = knownPreferencesRef.current[agentId];
      setCapsByAgent((prev) => ({
        ...prev,
        [agentId]: mergeCapabilityPreferences(
          mergeCapabilityPreferences(caps, known),
          prev[agentId]?.modelPreferences
        ),
      }));
    } catch (err) {
      if (requestId !== capRequestRef.current) return;
      setCapError(
        err instanceof ApiClientError
          ? err.userMessage
          : '读取模型目录失败，请稍后重试'
      );
    } finally {
      if (requestId === capRequestRef.current) setCapLoading(false);
    }
  };

  useEffect(() => {
    if (open) setHasOpened(true);
    if (!open) setModelPanelOpen(false);
  }, [open]);

  // 每次打开都从当前会话重新取快照，避免上次取消的草稿串到下一次
  useEffect(() => {
    if (!open) return;
    setDraftAgentId(session.agentId);
    setDraftModelId(session.modelId ?? '');
    setDraftModelOptions(session.modelOptions ?? []);
    setDraftsByAgent({});
    setDraftPermission(session.permissionMode ?? 'full');
    setError(null);
    setCapError(null);
  }, [
    open,
    session.agentId,
    session.modelId,
    session.modelOptions,
    session.permissionMode,
  ]);

  // 打开弹层或切换助手时向 Worker 读取真实模型目录（Worker 内部有 60 秒缓存）。
  // 必须带 refresh=true：否则会长期展示上次 Provider 留下的过期目录，
  // 例如切换回 Codex 后仍看到 Gemini/Claude 等旧模型。
  useEffect(() => {
    if (!open || !onLoadCapabilities) return;
    void loadCapabilities(draftAgentId, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, draftAgentId, onLoadCapabilities, session.projectAbsPath]);

  useEffect(() => {
    if (!open) return;
    const handleMouseDown = (event: MouseEvent) => {
      // 内层弹层已 portal 到 body，点击它不应被当成“点了外层外部”
      if (modelPanelOpen) return;
      if (!rootRef.current?.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      // 内层模型弹层打开时，Esc 只关最上层，不要连外层 Agent/权限一起关
      if (event.key === 'Escape' && !modelPanelOpen) setOpen(false);
    };
    document.addEventListener('mousedown', handleMouseDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleMouseDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open, modelPanelOpen]);

  const selectAgent = (agentId: CodeAgentId) => {
    if (disabled || agentLocked) return;
    // O3：先保存当前 Agent 的浏览草稿，再恢复目标 Agent 的草稿；
    // 切回会话 Agent 时恢复会话真实值，取消/关闭则整体丢弃。
    setDraftsByAgent((previous) => ({
      ...previous,
      [draftAgentId]: { modelId: draftModelId, options: draftModelOptions },
    }));
    if (agentId === session.agentId) {
      setDraftModelId(session.modelId ?? '');
      setDraftModelOptions(session.modelOptions ?? []);
    } else {
      const saved = draftsByAgent[agentId];
      setDraftModelId(saved?.modelId ?? '');
      setDraftModelOptions(saved?.options ?? []);
    }
    setDraftAgentId(agentId);
    setCapError(null);
    setError(null);
    setModelPanelOpen(false);
  };

  /** 点模型/档位：会话 Agent 内立即生效；跨 Agent 只更新草稿，等「切换并应用」统一提交 */
  const applyModelSelection = async (
    modelId: string,
    options: CodeModelOptionSelection[]
  ) => {
    setDraftModelId(modelId);
    setDraftModelOptions(options);
    setDraftsByAgent((previous) => ({
      ...previous,
      [draftAgentId]: { modelId, options },
    }));
    if (draftAgentId !== session.agentId) return;
    if (!onApplyModel || disabled || agentLocked) return;
    setSubmitting(true);
    setError(null);
    const reasoning = options.find((option) => option.id === 'reasoningEffort');
    try {
      await onApplyModel({
        agentId: session.agentId,
        permissionMode: session.permissionMode ?? 'full',
        modelId,
        modelOptions: options,
        ...(typeof reasoning?.value === 'string'
          ? { reasoningEffort: reasoning.value }
          : {}),
      });
    } catch (err) {
      setDraftModelId(session.modelId ?? '');
      setDraftModelOptions(session.modelOptions ?? []);
      setError(
        err instanceof ApiClientError
          ? err.userMessage
          : '更新模型设置失败，请稍后重试'
      );
    } finally {
      setSubmitting(false);
    }
  };

  const saveModelPreferences = async (
    patch: CodeModelPreferencePatch,
    expectedRevision: number
  ) => {
    if (!onSaveModelPreferences) {
      throw new Error('当前环境无法保存模型设置');
    }
    return onSaveModelPreferences(draftAgentId, patch, expectedRevision);
  };

  const handleApply = async () => {
    if (disabled || submitting) return;
    setSubmitting(true);
    setError(null);
    const reasoningSelection = draftModelOptions.find(
      (option) => option.id === 'reasoningEffort'
    );
    const reasoningValue =
      typeof reasoningSelection?.value === 'string'
        ? reasoningSelection.value
        : undefined;
    const modelIdChanged = draftModelId !== (session.modelId ?? '');
    const optionsChanged =
      selectionKey(draftModelOptions) !== selectionKey(session.modelOptions);
    const params: CodeAgentSettingsParams = {
      agentId: draftAgentId,
      permissionMode: draftPermission,
    };
    // 只提交真正变化的字段；权限-only 不把旧模型/旧档位重新发回，避免被旧目录卡住
    // 空字符串表示“默认模型（由助手决定）”；不能转成 undefined，否则服务端会保留旧模型
    // O3：跨 Agent 应用时必须把草稿模型/档位一起提交，否则会沿用旧 Agent 的模型。
    if (modelIdChanged || agentChanged) params.modelId = draftModelId;
    if (optionsChanged || agentChanged) params.modelOptions = draftModelOptions;
    if (
      reasoningValue &&
      (optionsChanged || reasoningValue !== (session.reasoningEffort ?? ''))
    ) {
      params.reasoningEffort = reasoningValue;
    }
    try {
      await onApply(params);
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

  const preferenceController = useCodeModelPreferenceController({
    agentId: draftAgentId,
    preferences: selectedCapabilities?.modelPreferences ?? null,
    disabled: disabled || agentLocked || submitting,
    enabled: open,
    onSavePreferences: onSaveModelPreferences ? saveModelPreferences : undefined,
    onLoadPreferences: onLoadModelPreferences
      ? () => onLoadModelPreferences(draftAgentId)
      : undefined,
    onRefresh: () => void loadCapabilities(draftAgentId, true),
    onPreferencesSaved: (saved) => {
      const known = knownPreferencesRef.current[saved.agentId];
      if (!known || saved.revision >= known.revision) {
        knownPreferencesRef.current[saved.agentId] = saved;
      }
      const latest = knownPreferencesRef.current[saved.agentId];
      setCapsByAgent((prev) => {
        const currentCaps = prev[saved.agentId] ?? status?.agents?.[saved.agentId]?.capabilities;
        if (!currentCaps) return prev;
        return { ...prev, [saved.agentId]: mergeCapabilityPreferences(currentCaps, latest) };
      });
    },
  });

  return (
    <div ref={rootRef} className="relative flex flex-nowrap items-center gap-1.5 min-w-0">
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
        <span className="hidden min-[900px]:inline">{permission.label}</span>
      </button>

      <button
        type="button"
        aria-label="选择 Agent、模型、思考强度与权限"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        title="选择 Agent、模型、思考强度与权限"
        className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-full border text-[11px] font-semibold cursor-pointer max-w-[150px] min-[900px]:max-w-[280px] min-w-0"
        style={{
          backgroundColor: 'var(--card-bg)',
          borderColor: 'var(--border)',
          color: 'var(--text)',
        }}
      >
        <span
          className="w-4 h-4 rounded-full flex items-center justify-center shrink-0"
          style={{
            backgroundColor: 'var(--subtle-bg)',
            color: 'var(--ink-btn)',
          }}
        >
          <AgentLogo agentId={session.agentId} size={12} />
        </span>
        <span className="truncate">
          {CODE_AGENT_DISPLAY_NAMES[session.agentId] ?? session.agentId} ·{' '}
          {modelLabel}
        </span>
        <span className="hidden min-[900px]:inline" style={{ color: 'var(--muted)' }}>
          {formatReasoningEffort(
            typeof sessionReasoning === 'string'
              ? sessionReasoning
              : session.reasoningEffort
          )}
          {sessionSpeedLabel ? ` · ${sessionSpeedLabel}` : ''}
          {sessionContextLabel ? ` · ${sessionContextLabel}` : ''}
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

      {(open || hasOpened) && (
        <div
          role="dialog"
          aria-label="Agent、模型与权限设置"
          aria-hidden={!open}
          data-testid={isCompact ? 'mobile-sheet' : undefined}
          className={`${
            isCompact
              ? 'fixed left-1/2 -translate-x-1/2 bottom-0 w-[372px] max-w-[100vw] max-h-[620px] z-[60] rounded-t-3xl border-b-0'
              : 'absolute right-0 bottom-full mb-2 w-[min(940px,96vw)] max-h-[72vh] z-50 rounded-3xl'
          } overflow-hidden border p-3 flex flex-col gap-3 text-xs`}
          style={{
            display: open ? undefined : 'none',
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

          <div
            data-testid="agent-model-scroll"
            className="flex-1 min-h-0 overflow-y-auto flex flex-col gap-3"
          >
            <div className="grid grid-cols-1 min-[900px]:grid-cols-[56px_minmax(0,1fr)_210px] gap-2 min-h-0">
              {/* O5：Agent 列桌面只显示 Logo 图标栏；手机改为横向图标条 */}
              <div className="flex flex-col gap-1 min-w-0 items-center">
                <div className="hidden min-[900px]:block text-[9.5px] font-semibold" style={{ color: 'var(--muted)' }}>
                  助手
                </div>
                <div
                  data-testid="agent-model-agent-list"
                  data-compact={isCompact ? 'true' : 'false'}
                  className={
                    isCompact
                      ? 'w-full flex items-center gap-1.5 overflow-x-auto pb-0.5 min-w-0'
                      : 'flex flex-col gap-1.5 min-w-0'
                  }
                >
              {CODE_AGENT_IDS.map((agentId) => {
                const agent = status?.agents?.[agentId];
                const ready = Boolean(agent?.ready);
                const selected = draftAgentId === agentId;
                const name = CODE_AGENT_DISPLAY_NAMES[agentId];
                return (
                  <button
                    key={agentId}
                    type="button"
                    aria-label={`选择 ${name}`}
                    aria-pressed={selected}
                    disabled={disabled || agentLocked || !ready}
                    onClick={() => selectAgent(agentId)}
                    title={`${name} · ${ready ? '就绪' : agent?.reason ?? '不可用'}`}
                    className={`relative shrink-0 w-10 h-10 min-[900px]:w-11 min-[900px]:h-11 rounded-xl border flex items-center justify-center cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed ${
                      isCompact ? '' : 'mx-auto'
                    }`}
                    style={{
                      backgroundColor: selected
                        ? 'var(--active-row)'
                        : 'transparent',
                      borderColor: selected
                        ? 'var(--ink-btn)'
                        : 'transparent',
                      color: 'var(--text-2)',
                    }}
                  >
                    <AgentLogo agentId={agentId} size={20} />
                    <span
                      aria-hidden="true"
                      className="absolute right-1 bottom-1 w-1.5 h-1.5 rounded-full"
                      style={{
                        backgroundColor: ready ? 'var(--green)' : 'var(--border)',
                      }}
                    />
                    {selected && (
                      <span
                        aria-hidden="true"
                        className="absolute -right-1.5 top-1/2 -translate-y-1/2 w-0.5 h-5 rounded-full"
                        style={{ backgroundColor: 'var(--ink-btn)' }}
                      />
                    )}
                  </button>
                );
              })}
                </div>
              </div>

            {/* 模型列：按 Agent 能力列出模型与模型级档位 */}
            <div className="flex flex-col gap-1 min-w-0">
              <div className="text-[10.5px] font-semibold px-1" style={{ color: 'var(--muted)' }}>
                模型与档位
              </div>
              {agentChanged && (
                <div
                  className="mx-1 rounded-lg px-2 py-1 text-[9.5px] leading-relaxed"
                  style={{
                    backgroundColor: 'var(--warn-bg)',
                    color: 'var(--warn-text)',
                    border: '1px dashed var(--warn-border)',
                  }}
                >
                  点下方「切换并应用」后生效；可以继续比较其他 Agent 的模型与档位。
                </div>
              )}
              {isCompact ? (
                <>
                  <CodeModelTrigger
                    agentId={draftAgentId}
                    agentName={CODE_AGENT_DISPLAY_NAMES[draftAgentId]}
                    models={models}
                    selectedModelId={draftModelId}
                    selections={draftModelOptions}
                    legacyReasoningEfforts={selectedAgent?.reasoningEfforts}
                    disabled={disabled || agentLocked || submitting}
                    onClick={() => setModelPanelOpen(true)}
                  />
                  <CodeModelDialog
                    open={open && modelPanelOpen}
                    preferenceController={preferenceController}
                    onClose={() => setModelPanelOpen(false)}
                    agentId={draftAgentId}
                    agentName={CODE_AGENT_DISPLAY_NAMES[draftAgentId]}
                    models={models}
                    preferences={selectedCapabilities?.modelPreferences ?? null}
                    catalog={catalog}
                    selectedModelId={draftModelId}
                    selections={draftModelOptions}
                    legacyReasoningEfforts={selectedAgent?.reasoningEfforts}
                    emptyHint={selectedAgent?.modelListNote}
                    disabled={disabled || agentLocked || submitting}
                    loading={capLoading}
                    error={capError}
                    deferApply={agentChanged}
                    onSelect={(modelId, options) => {
                      void applyModelSelection(modelId, options);
                    }}
                    onRefresh={() => void loadCapabilities(draftAgentId, true)}
                    onManageVisibility={onManageModelVisibility}
                  />
                </>
              ) : (
                <CodeModelPanel
                  active={open}
                  preferenceController={preferenceController}
                  agentId={draftAgentId}
                  agentName={CODE_AGENT_DISPLAY_NAMES[draftAgentId]}
                  models={models}
                  preferences={selectedCapabilities?.modelPreferences ?? null}
                  catalog={catalog}
                  selectedModelId={draftModelId}
                  selections={draftModelOptions}
                  legacyReasoningEfforts={selectedAgent?.reasoningEfforts}
                  emptyHint={selectedAgent?.modelListNote}
                  disabled={disabled || agentLocked || submitting}
                  loading={capLoading}
                  error={capError}
                  deferApply={agentChanged}
                  onSelect={(modelId, options) => {
                    void applyModelSelection(modelId, options);
                  }}
                  onRefresh={() => void loadCapabilities(draftAgentId, true)}
                  onManageVisibility={onManageModelVisibility}
                />
              )}
            </div>

            {/* 权限 / 规则摘要 */}
            <div className="flex flex-col gap-2 min-w-0">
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

          <div
            data-testid="agent-model-footer"
            className="shrink-0 flex items-center justify-between gap-2 flex-wrap pt-2 border-t"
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
        </div>
      )}
    </div>
  );
}
