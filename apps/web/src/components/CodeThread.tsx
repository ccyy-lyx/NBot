/**
 * Code 远程工作台主会话视图（apps/web，仅主人挂载）
 * 职责：
 * 1) 顶部展示主力电脑在线/离线态、7 大外部代码助手浮层、当前授权项目与按需接入工作流入口；
 * 2) 当同目录存在 >=2 活跃会话时醒目提示并发覆盖风险（通过审批把控写入顺序）；
 * 3) 嵌入逐行彩色 Diff 永久审批卡片、消息工作流技能标签、10 项带描述下拉；
 * 4) 主力电脑离线时明确禁用发送与语音并提示「主力电脑离线，请先开机连接」，但允许完整查阅历史记录与 Diff。
 */
import {
  AlertTriangle,
  Folder,
  FolderGit2,
  Lock,
  Square,
  Terminal,
} from 'lucide-react';
import { useState } from 'react';
import {
  BUILTIN_WORKFLOW_SKILLS,
  CODE_AGENT_DISPLAY_NAMES,
  getWorkflowSkillMeta,
  type CodeAgentId,
  type CodeApprovalDecision,
  type CodeApprovalDto,
  type CodeMessageDto,
  type CodePermissionRuleDto,
  type CodeSessionDto,
  type CodeWorkspaceStatusDto,
  type InjectWorkflowResp,
  type WorkflowSkillId,
  type WorkflowSkillMeta,
} from '@nbot/shared';
import { useIsCompactViewport } from '../hooks/useIsCompactViewport';
import type { NBotApiClient } from '../lib/api';
import { pickAndAuthorizeProject } from '../lib/desktopBridge';
import { AgentModelControl, type CodeAgentSettingsParams } from './AgentModelControl';
import { ApprovalDiffCard } from './ApprovalDiffCard';
import { ComposerBar } from './ComposerBar';
import { InjectWorkflowModal } from './InjectWorkflowModal';
import { OutsideApprovalCard } from './OutsideApprovalCard';
import { PermissionRulesDialog } from './PermissionRulesDialog';
import { WorkerStatusPopover } from './WorkerStatusPopover';
import { WorkflowSkillDropdown } from './WorkflowSkillDropdown';

export interface CodeThreadProps {
  api: NBotApiClient;
  status: CodeWorkspaceStatusDto | null;
  sessions: CodeSessionDto[];
  activeSession: CodeSessionDto | null;
  messages: CodeMessageDto[];
  approvals: CodeApprovalDto[];
  /** M9 S6：当前工作区「总是允许」规则 */
  rules?: CodePermissionRuleDto[];
  streamingText?: string;
  workflowSkills?: readonly WorkflowSkillMeta[];
  selectedWorkflowSkill: WorkflowSkillId;
  draft: string;
  codeError?: string | null;
  concurrentCount: number;
  onSelectSession: (sessionId: string) => void;
  onCreateSession: (params: {
    projectId: string;
    agentId: CodeAgentId;
    title?: string;
  }) => Promise<void>;
  onWorkflowSkillChange: (skill: WorkflowSkillId) => void;
  onDraftChange: (next: string) => void;
  onSend: (content: string, clientMsgId: string) => Promise<void>;
  onAbort: () => Promise<void>;
  onDecideApproval: (
    approvalId: string,
    decision: CodeApprovalDecision
  ) => Promise<void>;
  /** M9 S6：应用 Agent / 模型 / 思考强度 / 权限 */
  onUpdateSettings: (params: CodeAgentSettingsParams) => Promise<void>;
  /** M9 S6：撤销「总是允许」规则 */
  onRevokeRule: (ruleId: string) => Promise<void>;
  onInjectWorkflow: (projectId: string) => Promise<InjectWorkflowResp>;
  /** S14 桌面端原生授权新本地目录后回调刷新状态 */
  onProjectsChanged?: () => void;
}

export function CodeThread({
  api,
  status,
  sessions,
  activeSession,
  messages,
  approvals,
  rules = [],
  streamingText = '',
  workflowSkills = BUILTIN_WORKFLOW_SKILLS,
  selectedWorkflowSkill,
  draft,
  codeError,
  concurrentCount,
  onSelectSession,
  onCreateSession,
  onWorkflowSkillChange,
  onDraftChange,
  onSend,
  onAbort,
  onDecideApproval,
  onUpdateSettings,
  onRevokeRule,
  onInjectWorkflow,
  onProjectsChanged,
}: CodeThreadProps) {
  const [injectOpen, setInjectOpen] = useState(false);
  const [rulesOpen, setRulesOpen] = useState(false);
  const isCompact = useIsCompactViewport();
  const workerOnline = Boolean(status?.online);
  const isRunning =
    activeSession?.status === 'running' ||
    activeSession?.status === 'waiting_approval';

  const sessionApprovals = activeSession
    ? approvals.filter((a) => a.codeSessionId === activeSession.id)
    : approvals.filter((a) => a.status === 'pending');
  const outsideApprovals = sessionApprovals.filter(
    (approval) => approval.scope === 'outside'
  );
  const insideApprovals = sessionApprovals.filter(
    (approval) => approval.scope !== 'outside'
  );

  const activeProject = activeSession
    ? status?.projects.find((p) => p.id === activeSession.projectId) ?? null
    : status?.projects[0] ?? null;

  return (
    <div className="flex-1 flex flex-col min-h-0">
      {/* 顶部栏：桌面显示项目/会话标题 + 7 助手浮层；手机改用 AppShell 紧凑面包屑 */}
      {!isCompact && (
      <header
        className="flex px-4 py-3 border-b items-center justify-between gap-2 flex-wrap"
        style={{ borderColor: 'var(--border-soft)' }}
      >
        <div className="flex items-center gap-2 min-w-0">
          <div
            className="w-8 h-8 rounded-full flex items-center justify-center shrink-0"
            style={{ backgroundColor: 'var(--subtle-bg)' }}
          >
            <Terminal size={15} />
          </div>
          <div className="min-w-0">
            <div className="text-sm font-bold truncate">
              {activeSession ? activeSession.title : 'Code 远程工作台'}
            </div>
            <div
              className="text-[11px] truncate"
              style={{ color: 'var(--muted)' }}
            >
              {activeSession
                ? `${activeSession.projectName ?? ''} · ${CODE_AGENT_DISPLAY_NAMES[activeSession.agentId] ?? activeSession.agentId} · 默认零污染目标仓库`
                : '选择或新建已授权本地项目会话，7 大外部助手免内网穿透协作'}
            </div>
          </div>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          {activeSession && (
            <span
              role="status"
              aria-label="工作区已锁定"
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full border text-[11px] font-semibold"
              style={{
                backgroundColor: 'var(--subtle-bg)',
                borderColor: 'var(--border)',
                color: 'var(--text-2)',
              }}
              title="会话创建后工作区固定；如需换目录请新建会话"
            >
              <Lock size={11} />
              <span>工作区已锁定</span>
            </span>
          )}
          {activeProject && workerOnline && (
            <button
              type="button"
              onClick={() => setInjectOpen(true)}
              className="inline-flex items-center gap-1 px-3 py-1.5 rounded-full border text-xs font-semibold cursor-pointer"
              style={{
                backgroundColor: 'var(--card-bg)',
                borderColor: 'var(--border)',
              }}
            >
              <FolderGit2 size={13} />
              <span>接入工作流到项目</span>
            </button>
          )}
          <WorkerStatusPopover
            status={status}
            onCreateSession={onCreateSession}
            onAuthorizeLocalDir={async () => {
              const created = await pickAndAuthorizeProject(api);
              if (created) {
                onProjectsChanged?.();
              }
            }}
          />
        </div>
      </header>
      )}

      {/* 多会话快速切换栏 */}
      {sessions.length > 0 && (
        <div
          className="px-3 min-[900px]:px-4 py-2 border-b flex items-center gap-1.5 overflow-x-auto"
          style={{ borderColor: 'var(--border-soft)' }}
        >
          {sessions.map((s) => {
            const active = activeSession?.id === s.id;
            return (
              <button
                key={s.id}
                type="button"
                onClick={() => onSelectSession(s.id)}
                className="px-3 py-1 rounded-full text-xs font-semibold border shrink-0 cursor-pointer"
                style={{
                  backgroundColor: active
                    ? 'var(--ink-btn)'
                    : 'var(--subtle-bg)',
                  color: active ? 'var(--ink-btn-text)' : 'var(--text)',
                  borderColor: active ? 'var(--ink-btn)' : 'var(--border-soft)',
                }}
              >
                {s.title}
              </button>
            );
          })}
        </div>
      )}

      {/* 同目录 >=2 活跃会话并发覆盖提醒横幅 */}
      {concurrentCount >= 2 && (
        <div
          role="status"
          className="mx-3 min-[900px]:mx-4 mt-3 px-3.5 py-2 rounded-2xl border text-xs flex items-center gap-2"
          style={{
            backgroundColor: 'var(--warn-bg)',
            color: 'var(--warn-text)',
            borderColor: 'var(--warn-border)',
          }}
        >
          <AlertTriangle size={14} className="shrink-0" />
          <span>
            当前目录已有 {concurrentCount}{' '}
            个活跃会话，若同时修改文件可能互相覆盖，请通过审批把控写入顺序
          </span>
        </div>
      )}

      {/* 消息、实时思考步骤与逐行 Diff 审批卡片流 */}
      <div className="flex-1 overflow-y-auto px-3 min-[900px]:px-5 py-4 flex flex-col gap-3.5">
        {outsideApprovals.length > 0 && (
          <div className="flex flex-col gap-2.5">
            {outsideApprovals.map((apv) => (
              <OutsideApprovalCard
                key={apv.id}
                approval={apv}
                workerOnline={workerOnline}
                onDecide={onDecideApproval}
              />
            ))}
          </div>
        )}

        {insideApprovals.length > 0 && (
          <div className="flex flex-col gap-2.5">
            {insideApprovals.map((apv) => (
              <ApprovalDiffCard
                key={apv.id}
                approval={apv}
                workerOnline={workerOnline}
                onDecide={onDecideApproval}
              />
            ))}
          </div>
        )}

        {!activeSession ? (
          <div className="my-auto text-center flex flex-col items-center gap-2 py-8">
            <Terminal size={32} style={{ color: 'var(--muted)' }} />
            <p className="text-sm font-semibold">尚未选择 Code 会话</p>
            <p className="text-xs max-w-sm" style={{ color: 'var(--muted)' }}>
              点击右上角主力电脑状态胶囊，选择已授权本地项目与任意就绪外部助手即可开始远程开发。
            </p>
          </div>
        ) : messages.length === 0 && !streamingText ? (
          <div className="my-auto text-center flex flex-col items-center gap-2 py-8">
            <p className="text-sm font-semibold">{activeSession.title}</p>
            <p className="text-xs max-w-sm" style={{ color: 'var(--muted)' }}>
              直接输入需求并发送即可自动携带所选内置工作流规范（默认零污染目标仓库）；修改文件或执行命令前会先暂停等待你远程审批。
            </p>
          </div>
        ) : (
          messages.map((msg) => {
            if (msg.senderType === 'system') {
              return (
                <div
                  key={msg.id}
                  className="self-center text-xs px-3 py-1.5 rounded-full"
                  style={{
                    backgroundColor: 'var(--subtle-bg)',
                    color: 'var(--text-2)',
                  }}
                >
                  {msg.content}
                </div>
              );
            }

            if (msg.senderType === 'owner') {
              const skillMeta = msg.workflowSkill
                ? getWorkflowSkillMeta(msg.workflowSkill)
                : null;
              return (
                <div
                  key={msg.id}
                  className="self-end max-w-[84%] flex flex-col items-end gap-1"
                >
                  {msg.workflowSkill && (
                    <span
                      className="px-2 py-0.5 rounded-full text-[10px] font-semibold"
                      style={{
                        backgroundColor: 'var(--subtle-bg)',
                        color: 'var(--text-2)',
                      }}
                    >
                      工作流：{msg.workflowSkill}
                      {skillMeta ? `（${skillMeta.shortName}）` : ''}
                    </span>
                  )}
                  <div
                    className="px-4 py-2.5 rounded-3xl rounded-br-md text-sm leading-relaxed whitespace-pre-wrap break-words"
                    style={{
                      backgroundColor: 'var(--user-bubble)',
                      color: 'var(--user-bubble-text)',
                    }}
                  >
                    {msg.content}
                  </div>
                </div>
              );
            }

            return (
              <div
                key={msg.id}
                className="self-start max-w-[90%] flex flex-col gap-1.5"
              >
                <span
                  className="text-xs font-semibold pl-1"
                  style={{ color: 'var(--link-blue)' }}
                >
                  {CODE_AGENT_DISPLAY_NAMES[activeSession.agentId] ??
                    activeSession.agentId}
                </span>
                {msg.events.length > 0 && (
                  <div
                    className="rounded-2xl border px-3 py-2 text-[11px] flex flex-col gap-1"
                    style={{
                      backgroundColor: 'var(--subtle-bg)',
                      borderColor: 'var(--border-soft)',
                      color: 'var(--text-2)',
                    }}
                  >
                    {msg.events.map((ev, i) => (
                      <div key={i} className="truncate">
                        [{ev.kind}] {ev.detail}
                      </div>
                    ))}
                  </div>
                )}
                <div
                  className="px-4 py-2.5 rounded-3xl rounded-bl-md text-sm leading-relaxed whitespace-pre-wrap break-words"
                  style={{
                    backgroundColor: 'var(--bot-bubble)',
                    color: 'var(--bot-bubble-text)',
                  }}
                >
                  {msg.content}
                </div>
              </div>
            );
          })
        )}

        {(streamingText || isRunning) && activeSession && (
          <div className="self-start max-w-[90%] flex flex-col gap-1.5">
            <div className="flex items-center gap-2 pl-1">
              <span
                className="text-xs font-semibold"
                style={{ color: 'var(--link-blue)' }}
              >
                {activeSession.status === 'waiting_approval'
                  ? '已暂停，等待你的远程审批...'
                  : '代码助手正在执行...'}
              </span>
              {workerOnline && (
                <button
                  type="button"
                  onClick={() => void onAbort()}
                  className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full border text-[11px] font-semibold cursor-pointer"
                  style={{
                    backgroundColor: 'var(--card-bg)',
                    borderColor: 'var(--border)',
                  }}
                >
                  <Square size={10} />
                  <span>中止任务</span>
                </button>
              )}
            </div>
            {streamingText && (
              <div
                className="px-4 py-2.5 rounded-3xl rounded-bl-md text-sm whitespace-pre-wrap break-words"
                style={{
                  backgroundColor: 'var(--bot-bubble)',
                  color: 'var(--bot-bubble-text)',
                }}
              >
                {streamingText}
              </div>
            )}
          </div>
        )}

        {codeError && (
          <div
            role="alert"
            className="self-center max-w-md rounded-2xl border px-4 py-2.5 text-xs"
            style={{
              backgroundColor: 'var(--red-soft)',
              color: 'var(--red)',
              borderColor: 'var(--red-border)',
            }}
          >
            {codeError}
          </div>
        )}
      </div>

      {/* 底部输入条：集成 10 项带描述工作流下拉；主机离线时明确禁用发送与语音 */}
      {activeSession && (
        <ComposerBar
          api={api}
          draft={draft}
          onDraftChange={onDraftChange}
          onSend={onSend}
          disabled={!workerOnline}
          disabledHint="主力电脑离线，请先开机连接（当前仅可浏览历史记录）"
          placeholder="直接输入开发任务（免敲 /wf 命令，发送即按所选工作流执行）..."
          leftSlot={
            <div className="flex items-center gap-1.5">
              <span
                aria-label="当前工作区"
                title="会话创建后工作区已锁定；如需换目录请新建会话"
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-full border text-[11px] font-semibold max-w-[160px]"
                style={{
                  backgroundColor: 'var(--subtle-bg)',
                  borderColor: 'var(--border)',
                  color: 'var(--text-2)',
                }}
              >
                <Folder size={11} className="shrink-0" />
                <span className="truncate">
                  {activeProject?.name ?? activeSession.projectName ?? '工作区'}
                </span>
                <Lock size={9} className="shrink-0" />
              </span>
              <WorkflowSkillDropdown
                value={selectedWorkflowSkill}
                options={workflowSkills}
                disabled={!workerOnline}
                onChange={onWorkflowSkillChange}
              />
            </div>
          }
          rightSlot={
            <AgentModelControl
              status={status}
              session={activeSession}
              rules={rules}
              disabled={!workerOnline}
              onApply={onUpdateSettings}
              onManageRules={() => setRulesOpen(true)}
            />
          }
        />
      )}

      {activeProject && (
        <InjectWorkflowModal
          open={injectOpen}
          projectName={activeProject.name}
          projectPath={activeProject.absPath}
          onClose={() => setInjectOpen(false)}
          onConfirmInject={() => onInjectWorkflow(activeProject.id)}
        />
      )}

      <PermissionRulesDialog
        open={rulesOpen}
        rules={rules}
        currentProjectId={activeSession?.projectId ?? null}
        currentProjectName={
          activeProject?.name ?? activeSession?.projectName ?? ''
        }
        onClose={() => setRulesOpen(false)}
        onRevoke={onRevokeRule}
      />
    </div>
  );
}
