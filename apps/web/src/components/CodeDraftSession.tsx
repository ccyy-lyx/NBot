/**
 * Code 新会话草稿页（apps/web，仅主人挂载）
 * 职责：
 * 1) 草稿不落库：工作区 / Agent / 模型 / 思考强度 / 权限 / 工作流都在前端选好；
 * 2) 首条消息发送时才创建会话，创建后工作区立即锁定；
 * 3) 目标电脑离线、无工作区、无可用助手时明确禁用并说明原因。
 */
import {
  ArrowUp,
  Check,
  Folder,
  FolderPlus,
  Lock,
  Mic,
  Shield,
  Square,
  Terminal,
} from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  BUILTIN_WORKFLOW_SKILLS,
  CODE_AGENT_DISPLAY_NAMES,
  CODE_AGENT_IDS,
  type CodeAgentCapabilitiesDto,
  type CodeAgentId,
  type CodeAgentStatusDto,
  type CodeModelOptionSelection,
  type CodeModelPreferencesDto,
  type CodePermissionMode,
  type CodeWorkspaceStatusDto,
  type RuntimeKind,
  type WorkflowSkillId,
  type WorkflowSkillMeta,
} from '@nbot/shared';
import { useIsCompactViewport } from '../hooks/useIsCompactViewport';
import {
  workerAddWorkspaceOfflineHint,
  workerOfflineDraftBanner,
  workerPermitPendingDraftBanner,
  workerPermitPendingHint,
  type WorkerSurfaceMode,
} from '../lib/codeWorkerCopy';
import { useVoiceRecorder } from '../hooks/useVoiceRecorder';
import type { NBotApiClient } from '../lib/api';
import { ApiClientError } from '../lib/api';
import {
  decorateModelsWithPreferences,
  mergeCapabilityPreferences,
  type CodeModelPreferencePatch,
} from '../lib/codeModelPreferences';
import { defaultSelectionsForModel } from './CodeModelPicker';
import { CodeModelDialog, CodeModelTrigger } from './CodeModelDialog';
import { MobileSheet } from './MobileSheet';
import { WorkflowSkillDropdown } from './WorkflowSkillDropdown';

export interface CodeDraftCreateParams {
  projectId: string;
  agentId: CodeAgentId;
  modelId?: string;
  reasoningEffort?: string;
  modelOptions?: CodeModelOptionSelection[];
  permissionMode: CodePermissionMode;
  /** B2-3：是否在隔离 worktree 运行 */
  worktree?: boolean;
  workflowSkill: WorkflowSkillId;
  title: string;
  content: string;
  clientMsgId: string;
  runtimeKind?: RuntimeKind;
}

export interface CodeDraftSessionProps {
  status: CodeWorkspaceStatusDto | null;
  /**
   * V5-WIN-02 r9：目标电脑是否已确认可派发（同快照 online && canDispatch===true）。
   * online 仍只用于展示；未传时兼容按 online 判定。
   */
  dispatchReady?: boolean;
  /** V5-WIN-02：桌面本地模式用「本机」口径，远程模式用「电脑」口径。 */
  workerSurface?: WorkerSurfaceMode;
  /** 语音转写需要；未传时保留麦克风但会提示不可用（测试/裸组件） */
  api?: NBotApiClient;
  workflowSkills?: readonly WorkflowSkillMeta[];
  initialProjectId?: string | null;
  initialAgentId?: CodeAgentId | null;
  initialRuntimeKind?: RuntimeKind | null;
  /** 恢复放弃后带入的摘要，仍由主人确认再发送。 */
  initialContent?: string;
  onAddWorkspace: () => void;
  onCreateAndSend: (params: CodeDraftCreateParams) => Promise<void>;
  /** 按需读取模型目录；打开/切换助手时调用，失败不阻塞发送 */
  onLoadCapabilities?: (
    agentId: CodeAgentId,
    refresh?: boolean,
    cwd?: string
  ) => Promise<CodeAgentCapabilitiesDto>;
  /** 草稿页选择器内收藏/隐藏保存；不传时只做本地展示 */
  onSaveModelPreferences?: (
    agentId: CodeAgentId,
    patch: CodeModelPreferencePatch,
    expectedRevision: number
  ) => Promise<CodeModelPreferencesDto>;
  /** 跳转设置页「模型可见性」 */
  onManageModelVisibility?: () => void;
}

function makeClientMsgId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `code-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

const PERMISSION_OPTIONS: Array<{
  value: CodePermissionMode;
  label: string;
  short: string;
}> = [
  {
    value: 'full',
    label: '完全访问（推荐）',
    short: '工作区内免审批；工作区外逐次询问',
  },
  {
    value: 'approval',
    label: '需审批',
    short: '每次写文件 / 执行命令前都询问',
  },
  {
    value: 'readonly',
    label: '只读分析',
    short: '只读，不写文件、不执行命令',
  },
];

const fieldStyle = {
  backgroundColor: 'var(--canvas-bg)',
  borderColor: 'var(--border)',
  color: 'var(--text)',
} as const;

export function CodeDraftSession({
  status,
  dispatchReady,
  workerSurface = 'remote',
  api,
  workflowSkills = BUILTIN_WORKFLOW_SKILLS,
  initialProjectId,
  initialAgentId,
  initialRuntimeKind,
  initialContent = '',
  onAddWorkspace,
  onCreateAndSend,
  onLoadCapabilities,
  onSaveModelPreferences,
  onManageModelVisibility,
}: CodeDraftSessionProps) {
  const projects = useMemo(() => status?.projects ?? [], [status]);
  const [projectId, setProjectId] = useState(initialProjectId ?? '');
  const [agentId, setAgentId] = useState<CodeAgentId>(
    initialAgentId ?? 'codex'
  );
  const [modelPanelOpen, setModelPanelOpen] = useState(false);
  const [modelId, setModelId] = useState('');
  const [modelOptions, setModelOptions] = useState<CodeModelOptionSelection[]>(
    []
  );
  const [capsByAgent, setCapsByAgent] = useState<
    Partial<Record<CodeAgentId, CodeAgentCapabilitiesDto>>
  >({});
  const knownPreferencesRef = useRef<Partial<Record<CodeAgentId, CodeModelPreferencesDto>>>({});
  // 偏好快照参与渲染，确保目录缺失时也能按最新 hidden/favorite 标记模型
  const [knownPreferences, setKnownPreferences] = useState<
    Partial<Record<CodeAgentId, CodeModelPreferencesDto>>
  >({});
  const rememberPreferences = useCallback((snapshot: CodeModelPreferencesDto) => {
    const known = knownPreferencesRef.current[snapshot.agentId];
    const latest = known && known.revision > snapshot.revision ? known : snapshot;
    knownPreferencesRef.current[snapshot.agentId] = latest;
    setKnownPreferences((previous) => {
      const current = previous[snapshot.agentId];
      if (current && current.revision >= latest.revision) return previous;
      return { ...previous, [snapshot.agentId]: latest };
    });
    return latest;
  }, []);
  const [capLoading, setCapLoading] = useState(false);
  const [capError, setCapError] = useState<string | null>(null);
  const manualDefaultRef = useRef(false);
  // 记录最近一次“自动”选中的模型；用户显式选择后清空，隐藏时不强制切走
  const autoSelectedModelRef = useRef<string | null>(null);
  const [permissionMode, setPermissionMode] =
    useState<CodePermissionMode>('full');
  const [workflowSkill, setWorkflowSkill] =
    useState<WorkflowSkillId>('auto');
  const [worktree, setWorktree] = useState(false);
  const [content, setContent] = useState(initialContent);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [workspaceSheetOpen, setWorkspaceSheetOpen] = useState(false);
  const initialProjectAppliedRef = useRef<string | null>(null);
  const isCompact = useIsCompactViewport();
  const {
    recording,
    transcribing,
    voiceError,
    startRecording,
    stopRecording,
  } = useVoiceRecorder({
    api: api ?? ({} as NBotApiClient),
    onTranscript: (text) => {
      setContent((current) =>
        current.trim() ? `${current.trimEnd()} ${text}` : text
      );
      setError(null);
    },
  });

  const agentStatuses = useMemo(
    () =>
      CODE_AGENT_IDS.map((id) => status?.agents?.[id]).filter(
        (item): item is CodeAgentStatusDto => Boolean(item)
      ),
    [status]
  );
  const readyAgents = useMemo(
    () => agentStatuses.filter((item) => item.ready),
    [agentStatuses]
  );
  const readyAgentIds = useMemo(
    () => readyAgents.map((item) => item.id),
    [readyAgents]
  );
  const currentAgent =
    agentStatuses.find((item) => item.id === agentId) ?? null;
  // 优先用按需探测到的 capabilities（含模型级档位），旧 Worker 回退到 agents_status.models
  const capabilities = capsByAgent[agentId] ?? currentAgent?.capabilities ?? null;
  const currentPreferences =
    knownPreferences[agentId] ?? capabilities?.modelPreferences ?? null;
  const models = useMemo(() => {
    let base = capabilities?.models ?? currentAgent?.models ?? [];
    if (capabilities?.models && capabilities.models.length > 0) {
      base = capabilities.models;
    } else if (capabilities?.catalog?.stale) {
      // 刷新失败（stale）且本次为空时保留上次已知模型，不让空态覆盖旧结果
      base = currentAgent?.models ?? [];
    }
    return currentPreferences
      ? decorateModelsWithPreferences(base, currentPreferences)
      : base;
  }, [capabilities, currentAgent, currentPreferences]);
  const catalog = capabilities?.catalog ?? null;
  const currentProject =
    projects.find((item) => item.id === projectId) ?? null;
  const online = Boolean(status?.online);
  // V5-WIN-02 r9：在线展示与写入许可分离；online 但 canDispatch 非 true/未知时只读浏览、禁用提交。
  const canDispatch = typeof dispatchReady === 'boolean' ? dispatchReady : online;
  const writeAllowed = online && canDispatch;
  const permitPending = online && !canDispatch;
  const writeBlockedHint = !online
    ? workerAddWorkspaceOfflineHint(workerSurface)
    : permitPending
      ? workerPermitPendingHint(workerSurface)
      : undefined;
  const canSend =
    Boolean(currentProject) &&
    Boolean(currentAgent?.ready) &&
    writeAllowed &&
    content.trim().length > 0 &&
    !submitting;

  // 状态更新与目录请求可能交错，状态中已经到达的较新偏好也要参与合并。
  useLayoutEffect(() => {
    const snapshots: CodeModelPreferencesDto[] = [];
    for (const id of CODE_AGENT_IDS) {
      const incoming = status?.agents?.[id]?.capabilities?.modelPreferences;
      if (!incoming || incoming.agentId !== id) continue;
      snapshots.push(rememberPreferences(incoming));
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
  }, [status?.agents, rememberPreferences]);

  // 工作区选择：首次进入可带入行尾「+」指定的目录；之后保留用户手动切换
  useEffect(() => {
    const list = projects;
    if (
      initialProjectId &&
      initialProjectAppliedRef.current !== initialProjectId &&
      list.some((item) => item.id === initialProjectId)
    ) {
      initialProjectAppliedRef.current = initialProjectId;
      setProjectId(initialProjectId);
      return;
    }
    setProjectId((current) =>
      current && list.some((item) => item.id === current)
        ? current
        : list[0]?.id ?? ''
    );
  }, [projects, initialProjectId]);

  // 助手默认选第一个就绪项；当前项失效时自动回退，不伪造就绪状态
  useEffect(() => {
    setAgentId((current) =>
      readyAgentIds.includes(current) ? current : readyAgentIds[0] ?? current
    );
  }, [readyAgentIds]);

  // 切换助手时清空旧助手的模型与档位，避免把 A 的档位带到 B
  useEffect(() => {
    manualDefaultRef.current = false;
    autoSelectedModelRef.current = null;
    setModelId('');
    setModelOptions([]);
    setCapError(null);
  }, [agentId]);

  // 打开草稿页或切换工作区时按需读取该助手的真实目录；失败只提示，不阻塞发送
  useEffect(() => {
    if (!onLoadCapabilities || !currentAgent?.ready) return;
    let cancelled = false;
    setCapLoading(true);
    setCapError(null);
    void onLoadCapabilities(agentId, false, currentProject?.absPath)
      .then((caps) => {
        if (!cancelled) {
          const known = caps.modelPreferences
            ? rememberPreferences(caps.modelPreferences)
            : knownPreferencesRef.current[agentId];
          setCapsByAgent((prev) => ({
            ...prev,
            [agentId]: mergeCapabilityPreferences(
              mergeCapabilityPreferences(caps, known),
              prev[agentId]?.modelPreferences
            ),
          }));
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setCapError(
            err instanceof ApiClientError
              ? err.userMessage
              : err instanceof Error
                ? err.message
                : '读取模型目录失败，请稍后重试'
          );
        }
      })
      .finally(() => {
        if (!cancelled) setCapLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [
    agentId,
    currentAgent?.ready,
    currentProject?.absPath,
    onLoadCapabilities,
    rememberPreferences,
  ]);

  // 目录就绪后默认选中第一个可见模型；隐藏模型不参与自动选择
  useEffect(() => {
    if (manualDefaultRef.current) return;
    if (models.length === 0) {
      autoSelectedModelRef.current = null;
      if (modelId) setModelId('');
      if (modelOptions.length > 0) setModelOptions([]);
      return;
    }
    const current = modelId
      ? models.find((model) => model.id === modelId) ?? null
      : null;
    // 自动选中的模型随后被隐藏：改选可见模型；用户显式选中的隐藏模型仍保留
    const currentAutoHidden =
      Boolean(current?.hidden) && autoSelectedModelRef.current === current?.id;
    // 已显式选中的模型即使被隐藏也保留，避免会话中途被切走
    const fallback =
      models.find((model) => !model.hidden && model.favorite) ??
      models.find((model) => !model.hidden) ??
      null;
    const target = currentAutoHidden ? fallback : current ?? fallback;
    if (target && target.id !== modelId) {
      autoSelectedModelRef.current = target.id;
      setModelId(target.id);
      setModelOptions(
        defaultSelectionsForModel(target, currentAgent?.reasoningEfforts)
      );
    } else if (!target && modelId) {
      // 所有可用模型都被隐藏时不要强行选 models[0]；回落到“默认模型”
      autoSelectedModelRef.current = null;
      setModelId('');
      setModelOptions([]);
    }
  }, [models, modelId, modelOptions.length, currentAgent?.reasoningEfforts]);

  const refreshCapabilities = async () => {
    if (!onLoadCapabilities) return;
    setCapLoading(true);
    setCapError(null);
    try {
      const caps = await onLoadCapabilities(
        agentId,
        true,
        currentProject?.absPath
      );
      const known = caps.modelPreferences
        ? rememberPreferences(caps.modelPreferences)
        : knownPreferencesRef.current[agentId];
      setCapsByAgent((prev) => ({
        ...prev,
        [agentId]: mergeCapabilityPreferences(
          mergeCapabilityPreferences(caps, known),
          prev[agentId]?.modelPreferences
        ),
      }));
    } catch (err) {
      setCapError(
        err instanceof ApiClientError
          ? err.userMessage
          : err instanceof Error
            ? err.message
            : '刷新模型目录失败，请稍后重试'
      );
    } finally {
      setCapLoading(false);
    }
  };

  const handleSend = async () => {
    const trimmed = content.trim();
    if (!trimmed || !canSend || !currentProject) return;
    setSubmitting(true);
    setError(null);
    const firstLine = trimmed.split(/\r?\n/)[0].trim();
    const title =
      firstLine.length > 48 ? `${firstLine.slice(0, 48)}…` : firstLine;
    try {
      await onCreateAndSend({
        projectId: currentProject.id,
        agentId,
        modelId: modelId || undefined,
        modelOptions,
        permissionMode,
        worktree,
        workflowSkill,
        title: title || `${currentProject.name} · ${CODE_AGENT_DISPLAY_NAMES[agentId]}`,
        content: trimmed,
        clientMsgId: makeClientMsgId(),
        runtimeKind: initialRuntimeKind ?? undefined,
      });
    } catch (err) {
      setError(
        err instanceof ApiClientError
          ? err.userMessage
          : err instanceof Error
            ? err.message
            : '创建 Code 会话失败，请重试'
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="flex-1 flex flex-col min-h-0">
      {!isCompact && (
      <header
        className="flex px-4 py-3 border-b items-center justify-between gap-2 flex-wrap"
        style={{ borderColor: 'var(--border-soft)' }}
      >
        <div className="min-w-0">
          <div className="text-xs font-semibold flex items-center gap-1.5 min-w-0">
            <span style={{ color: 'var(--muted)' }}>Code</span>
            <span style={{ color: 'var(--muted)' }}>/</span>
            <span className="truncate">{currentProject?.name ?? '工作区'}</span>
            <span style={{ color: 'var(--muted)' }}>/</span>
            <b className="truncate">新会话</b>
          </div>
          <div className="text-[11px] mt-0.5" style={{ color: 'var(--muted)' }}>
            首条消息发出后工作区将锁定
          </div>
        </div>
      </header>
      )}

      <div className="flex-1 overflow-y-auto px-3 py-4 min-[900px]:px-4 min-[900px]:py-6">
        <div className="w-full max-w-3xl mx-auto flex flex-col gap-4 min-[900px]:gap-5">
          <div className="text-center flex flex-col items-center gap-2 py-2">
            <div
              className="w-11 h-11 rounded-2xl flex items-center justify-center"
              style={{
                backgroundColor: 'var(--subtle-bg)',
                color: 'var(--text-2)',
              }}
            >
              <Terminal size={20} />
            </div>
            <h1 className="text-lg font-bold">今天想改哪个项目？</h1>
            <p
              className="text-xs leading-relaxed max-w-md"
              style={{ color: 'var(--muted)' }}
            >
              选好工作区和代码助手，写下第一条任务。发出后工作区会锁定，保证助手只在你批准的目录里干活。
            </p>
          </div>

          {!online && (
            <div
              role="status"
              className="rounded-2xl border px-3 py-2 text-[11px] text-center"
              style={{
                backgroundColor: 'var(--warn-bg)',
                color: 'var(--warn-text)',
                borderColor: 'var(--warn-border)',
              }}
            >
              {workerOfflineDraftBanner(workerSurface)}
            </div>
          )}

          {permitPending && (
            <div
              role="status"
              className="rounded-2xl border px-3 py-2 text-[11px] text-center"
              style={{
                backgroundColor: 'var(--warn-bg)',
                color: 'var(--warn-text)',
                borderColor: 'var(--warn-border)',
              }}
            >
              {workerPermitPendingDraftBanner(workerSurface)}
            </div>
          )}

          {projects.length === 0 ? (
            <div
              className="rounded-3xl border px-5 py-6 flex flex-col items-center gap-3 text-center"
              style={{
                backgroundColor: 'var(--card-bg)',
                borderColor: 'var(--border)',
              }}
            >
              <Folder size={26} style={{ color: 'var(--muted)' }} />
              <div>
                <h2 className="text-sm font-bold">还没有工作区</h2>
                <p
                  className="text-xs leading-relaxed mt-1 max-w-sm"
                  style={{ color: 'var(--muted)' }}
                >
                  添加一个本地项目目录后，就能在这里选择 7
                  大外部代码助手开始干活。授权目录之外的操作仍会逐次询问你。
                </p>
              </div>
              <button
                type="button"
                onClick={onAddWorkspace}
                disabled={!writeAllowed}
                title={writeBlockedHint}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-full text-xs font-bold cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                style={{
                  backgroundColor: 'var(--ink-btn)',
                  color: 'var(--ink-btn-text)',
                }}
              >
                <FolderPlus size={14} />
                <span>添加第一个工作区</span>
              </button>
            </div>
          ) : (
            <>
              {online && readyAgents.length === 0 && agentStatuses.length > 0 && (
                <div
                  role="status"
                  className="rounded-2xl border px-3 py-2 text-[11px] text-center"
                  style={{
                    backgroundColor: 'var(--warn-bg)',
                    color: 'var(--warn-text)',
                    borderColor: 'var(--warn-border)',
                  }}
                >
                  {workerSurface === 'local'
                    ? '本机在线，但 7 大外部代码助手都未就绪。请先在本机检查安装与登录状态。'
                    : '电脑在线，但 7 大外部代码助手都未就绪。请先在电脑端检查安装与登录状态。'}
                </div>
              )}

              <div
                className="rounded-3xl border p-3 flex flex-col gap-2"
                style={{
                  backgroundColor: 'var(--card-bg)',
                  borderColor: 'var(--border)',
                  boxShadow: 'var(--shadow-pill)',
                }}
              >
                {/* O4：顶行元信息 = 工作区 + 工作流；底行只留权限/助手/模型/语音/发送 */}
                <div className="flex items-center gap-1.5 min-w-0 overflow-x-auto pb-0.5">
                  <button
                    type="button"
                    aria-label="选择工作区"
                    aria-haspopup="dialog"
                    onClick={() => setWorkspaceSheetOpen(true)}
                    className="min-[900px]:hidden inline-flex shrink-0 items-center gap-1 px-2.5 py-1 rounded-full border text-[11px] font-semibold max-w-[150px] cursor-pointer"
                    style={{
                      backgroundColor: 'var(--subtle-bg)',
                      borderColor: 'var(--border)',
                    }}
                    title={currentProject?.absPath}
                  >
                    <Folder size={11} className="shrink-0" />
                    <span className="truncate">
                      {currentProject?.name ?? '工作区'}
                    </span>
                  </button>
                  <div className="hidden min-[900px]:flex items-center gap-1.5 min-w-0">
                  {projects.map((project) => {
                    const selected = project.id === projectId;
                    return (
                      <button
                        key={project.id}
                        type="button"
                        aria-pressed={selected}
                        aria-label={`选择工作区 ${project.name}`}
                        onClick={() => setProjectId(project.id)}
                        title={project.absPath}
                        className="inline-flex shrink-0 items-center gap-1 px-2.5 py-1 rounded-full border text-[11px] font-semibold cursor-pointer"
                        style={{
                          backgroundColor: selected
                            ? 'var(--ink-btn)'
                            : 'var(--card-bg)',
                          borderColor: selected
                            ? 'var(--ink-btn)'
                            : 'var(--border)',
                          color: selected
                            ? 'var(--ink-btn-text)'
                            : 'var(--text)',
                        }}
                      >
                        <Folder size={11} />
                        <span className="max-w-[150px] truncate">
                          {project.name}
                        </span>
                        {project.activeSessionCount > 0 && (
                          <span
                            className="text-[9.5px]"
                            style={{
                              color: selected
                                ? 'rgba(255,255,255,0.7)'
                                : 'var(--muted)',
                            }}
                          >
                            {project.activeSessionCount} 活跃
                          </span>
                        )}
                      </button>
                    );
                  })}
                  <button
                    type="button"
                    onClick={onAddWorkspace}
                    aria-label="添加工作区"
                    disabled={!writeAllowed}
                    title={writeBlockedHint}
                    className="inline-flex shrink-0 items-center gap-1 px-2.5 py-1 rounded-full border border-dashed text-[11px] font-semibold cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                    style={{
                      borderColor: 'var(--border)',
                      color: 'var(--muted)',
                    }}
                  >
                    <FolderPlus size={11} />
                    <span>添加</span>
                  </button>
                  </div>
                  <WorkflowSkillDropdown
                    value={workflowSkill}
                    options={workflowSkills}
                    disabled={!writeAllowed || submitting}
                    onChange={setWorkflowSkill}
                  />
                </div>

                <textarea
                  aria-label="新会话任务输入框"
                  value={content}
                  disabled={!writeAllowed || submitting}
                  onChange={(event) => {
                    setContent(event.target.value);
                    setError(null);
                  }}
                  onKeyDown={(event) => {
                    if (event.nativeEvent.isComposing) return;
                    if (event.key === 'Enter' && !event.shiftKey) {
                      event.preventDefault();
                      void handleSend();
                    }
                  }}
                  rows={3}
                  placeholder="描述你要完成的开发任务（@ 引用文件，$ 使用技能，/ 输入命令）…"
                  className="w-full resize-none bg-transparent outline-none text-sm leading-relaxed"
                  style={{ color: 'var(--text)' }}
                />

                <div className="flex items-center gap-1.5 flex-nowrap min-w-0">
                  <div className="flex-1 min-w-0" />

                  <label className="inline-flex items-center gap-1 shrink-0">
                    <span className="sr-only">选择权限模式</span>
                    <span
                      className="inline-flex items-center gap-1 px-2 py-1 rounded-full border text-[10.5px] font-semibold"
                      style={{
                        backgroundColor: 'var(--subtle-bg)',
                        borderColor: 'var(--border)',
                      }}
                    >
                      <Shield size={10} />
                      <select
                        aria-label="选择权限模式"
                        value={permissionMode}
                        disabled={!writeAllowed || submitting}
                        onChange={(event) =>
                          setPermissionMode(
                            event.target.value as CodePermissionMode
                          )
                        }
                        className="bg-transparent outline-none text-[10.5px] font-semibold cursor-pointer disabled:cursor-not-allowed max-w-[74px] min-[900px]:max-w-none"
                        style={{ color: 'var(--text)' }}
                      >
                        {PERMISSION_OPTIONS.map((option) => (
                          <option key={option.value} value={option.value}>
                            {option.label}
                          </option>
                        ))}
                      </select>
                    </span>
                  </label>

                  <label
                    className="inline-flex items-center gap-1 shrink-0 text-[10.5px] font-semibold"
                    title="在独立目录与分支运行；完成后可合并回主分支"
                  >
                    <input
                      type="checkbox"
                      aria-label="隔离 worktree"
                      checked={worktree}
                      disabled={!writeAllowed || submitting}
                      onChange={(event) => setWorktree(event.target.checked)}
                    />
                    <span>隔离 worktree</span>
                  </label>

                  <label className="inline-flex items-center gap-1 shrink-0">
                    <span className="sr-only">选择代码助手</span>
                    <select
                      aria-label="选择代码助手"
                      value={agentId}
                      disabled={!writeAllowed || submitting}
                      onChange={(event) =>
                        setAgentId(event.target.value as CodeAgentId)
                      }
                      className="px-2 py-1 rounded-full border text-[10.5px] font-semibold cursor-pointer disabled:cursor-not-allowed max-w-[96px] min-[900px]:max-w-none"
                      style={fieldStyle}
                    >
                      {agentStatuses.map((agent) => (
                        <option
                          key={agent.id}
                          value={agent.id}
                          disabled={!agent.ready}
                        >
                          {CODE_AGENT_DISPLAY_NAMES[agent.id] ?? agent.name}
                          {agent.ready ? '' : '（不可用）'}
                        </option>
                      ))}
                    </select>
                  </label>

                  <div className="flex-1 min-w-[90px] max-w-[190px]">
                    <CodeModelTrigger
                      agentId={agentId}
                      agentName={CODE_AGENT_DISPLAY_NAMES[agentId] ?? agentId}
                      models={models}
                      selectedModelId={modelId}
                      selections={modelOptions}
                      legacyReasoningEfforts={currentAgent?.reasoningEfforts}
                      disabled={!writeAllowed || submitting}
                      onClick={() => setModelPanelOpen(true)}
                    />
                  </div>
                  <CodeModelDialog
                    open={modelPanelOpen}
                    onClose={() => setModelPanelOpen(false)}
                    agentId={agentId}
                    agentName={CODE_AGENT_DISPLAY_NAMES[agentId] ?? agentId}
                    models={models}
                    preferences={currentPreferences}
                    catalog={catalog}
                    selectedModelId={modelId}
                    selections={modelOptions}
                    legacyReasoningEfforts={currentAgent?.reasoningEfforts}
                    emptyHint={currentAgent?.modelListNote}
                    disabled={!writeAllowed || submitting}
                    loading={capLoading}
                    error={capError}
                    onSelect={(nextModelId, nextOptions) => {
                      // 用户显式选择“默认模型”时，不要被后续自动选中逻辑改回第一个模型
                      manualDefaultRef.current = nextModelId === '';
                      autoSelectedModelRef.current = null;
                      setModelId(nextModelId);
                      setModelOptions(nextOptions);
                    }}
                    onRefresh={
                      onLoadCapabilities
                        ? () => void refreshCapabilities()
                        : undefined
                    }
                    onSavePreferences={
                      onSaveModelPreferences
                        ? (patch, expectedRevision) =>
                            onSaveModelPreferences(
                              agentId,
                              patch,
                              expectedRevision
                            )
                        : undefined
                    }
                    onLoadPreferences={
                      api
                        ? async () => {
                            const result = await api.listCodeModelPreferences();
                            return (
                              result.items.find(
                                (item) => item.agentId === agentId
                              ) ?? null
                            );
                          }
                        : undefined
                    }
                    onManageVisibility={onManageModelVisibility}
                    onPreferencesSaved={(saved) => {
                      const latest = rememberPreferences(saved);
                      setCapsByAgent((prev) => {
                        const currentCaps = prev[saved.agentId] ?? (saved.agentId === agentId ? capabilities : null);
                        if (!currentCaps) return prev;
                        return {
                          ...prev,
                          [saved.agentId]: mergeCapabilityPreferences(currentCaps, latest),
                        };
                      });
                    }}
                  />

                  <button
                    type="button"
                    aria-label={
                      transcribing
                        ? '正在转文字'
                        : recording
                          ? '松开结束说话'
                          : '按住说话'
                    }
                    disabled={!writeAllowed || submitting || transcribing || !api}
                    onPointerDown={() => {
                      if (!writeAllowed || !api) return;
                      void startRecording();
                    }}
                    onPointerUp={() => stopRecording()}
                    onPointerCancel={() => stopRecording()}
                    onPointerLeave={() => {
                      if (recording) stopRecording();
                    }}
                    className="w-8 h-8 rounded-full border flex items-center justify-center shrink-0 cursor-pointer disabled:opacity-40"
                    style={{
                      backgroundColor: recording
                        ? 'var(--orange-soft)'
                        : 'var(--subtle-bg)',
                      borderColor: recording ? 'var(--orange)' : 'var(--border)',
                      color: recording ? 'var(--orange)' : 'var(--text)',
                    }}
                    title="按住说话（转文字先填入输入框确认）"
                  >
                    {recording ? <Square size={12} /> : <Mic size={14} />}
                  </button>

                  <button
                    type="button"
                    aria-label="发送第一条任务"
                    disabled={!canSend}
                    onClick={() => void handleSend()}
                    className="w-8 h-8 rounded-full flex items-center justify-center shrink-0 cursor-pointer disabled:opacity-40"
                    style={{
                      backgroundColor: 'var(--ink-btn)',
                      color: 'var(--ink-btn-text)',
                    }}
                  >
                    <ArrowUp size={15} strokeWidth={2.5} />
                  </button>
                </div>

                <div
                  className="text-[10.5px] flex items-center gap-1"
                  style={{ color: 'var(--muted)' }}
                >
                  <Shield size={10} />
                  <span>
                    {PERMISSION_OPTIONS.find(
                      (option) => option.value === permissionMode
                    )?.short ?? ''}
                  </span>
                  {currentAgent && !currentAgent.ready && (
                    <span style={{ color: 'var(--red)' }}>
                      · {currentAgent.reason ?? '该助手不可用'}
                    </span>
                  )}
                </div>

              </div>

              <div
                className="flex items-center justify-center gap-1 text-[10.5px]"
                style={{ color: 'var(--muted)' }}
              >
                <Lock size={10} />
                <span>
                  发出第一条消息后，工作区不可再切换；如需换目录请新建会话
                </span>
              </div>
            </>
          )}

          {error && (
            <div
              role="alert"
              className="rounded-2xl border px-3 py-2 text-xs text-center"
              style={{
                backgroundColor: 'var(--red-soft)',
                color: 'var(--red)',
                borderColor: 'var(--red-border)',
              }}
            >
              {error}
            </div>
          )}

          {voiceError && (
            <div
              role="alert"
              className="rounded-2xl border px-3 py-2 text-xs text-center"
              style={{
                backgroundColor: 'var(--red-soft)',
                color: 'var(--red)',
                borderColor: 'var(--red-border)',
              }}
            >
              {voiceError}
            </div>
          )}
        </div>
      </div>

      {isCompact && (
        <MobileSheet
          open={workspaceSheetOpen}
          title="选择工作区"
          onClose={() => setWorkspaceSheetOpen(false)}
        >
          <div className="flex flex-col gap-1.5">
            {projects.map((item) => {
              const selected = item.id === projectId;
              return (
                <button
                  key={item.id}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => {
                    setProjectId(item.id);
                    setWorkspaceSheetOpen(false);
                  }}
                  className="w-full text-left px-3 py-2.5 rounded-2xl border flex items-center gap-2 cursor-pointer"
                  style={{
                    backgroundColor: selected
                      ? 'var(--active-row)'
                      : 'var(--card-bg)',
                    borderColor: selected ? 'var(--ink-btn)' : 'var(--border)',
                  }}
                >
                  <Folder size={14} className="shrink-0" />
                  <span className="min-w-0 flex-1">
                    <span className="block text-xs font-semibold truncate">
                      {item.name}
                    </span>
                    <span
                      className="block text-[10px] truncate"
                      style={{ color: 'var(--muted)' }}
                    >
                      {item.absPath}
                    </span>
                  </span>
                  {selected && <Check size={13} className="shrink-0" />}
                </button>
              );
            })}
            <button
              type="button"
              onClick={() => {
                setWorkspaceSheetOpen(false);
                onAddWorkspace();
              }}
              disabled={!writeAllowed}
              className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-2.5 rounded-2xl border border-dashed text-xs font-semibold cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
              style={{
                borderColor: 'var(--border)',
                color: 'var(--text-2)',
              }}
            >
              <FolderPlus size={13} />
              <span>添加工作区</span>
            </button>
          </div>
        </MobileSheet>
      )}
    </div>
  );
}
