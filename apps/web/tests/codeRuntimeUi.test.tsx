import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import {
  BUILTIN_WORKFLOW_SKILLS,
  type CodeQuestionDto,
  type CodeSessionDto,
  type CodeStreamEventDto,
  type CodeWorkspaceStatusDto,
} from '@nbot/shared';
import { CodePlanPanel } from '../src/components/CodePlanPanel';
import { CodeQuestionCard } from '../src/components/CodeQuestionCard';
import { CodeRuntimeBadge } from '../src/components/CodeRuntimeBadge';
import { CodeThread } from '../src/components/CodeThread';
import { CodeUsageBadge } from '../src/components/CodeUsageBadge';
import { OutsideApprovalCard } from '../src/components/OutsideApprovalCard';
import type { NBotApiClient } from '../src/lib/api';

const now = '2026-12-09T00:00:00.000Z';

const status: CodeWorkspaceStatusDto = {
  online: true,
  nodeId: 'node-1',
  nodeKey: 'primary-pc',
  hostname: 'OWNER-PC',
  platform: 'win32',
  lastSeenAt: now,
  pendingApprovalsCount: 0,
  projects: [
    {
      id: 'proj-1',
      workerNodeId: 'node-1',
      name: 'demo',
      absPath: 'D:/demo',
      activeSessionCount: 1,
      createdAt: now,
    },
  ],
  agents: {} as CodeWorkspaceStatusDto['agents'],
};

const session: CodeSessionDto = {
  id: 'sess-1',
  projectId: 'proj-1',
  projectName: 'demo',
  projectAbsPath: 'D:/demo',
  agentId: 'codex',
  title: 'demo · 原生通道',
  activeWorkflowSkill: 'auto',
  status: 'idle',
  externalSessionRef: 'thread-1',
  permissionMode: 'full',
  modelId: 'gpt-mock',
  reasoningEffort: 'high',
  runtimeKind: 'codex-app-server',
  runtimeImpl: 'codex-app-server',
  runtimeLabel: 'Codex app-server',
  runtimeBadge: 'native',
  requestedPermissionMode: 'full',
  effectivePermissionMode: 'full',
  createdAt: now,
  updatedAt: now,
};

const question: CodeQuestionDto = {
  id: 'q-1',
  codeSessionId: session.id,
  reqId: 'req-q-1',
  title: '需要确认执行范围',
  responseMode: 'blocking',
  status: 'pending',
  questions: [
    {
      id: 'item-1',
      title: '选择目标环境',
      required: true,
      multiple: false,
      allowCustom: true,
      options: [
        { id: 'staging', label: '预发布' },
        { id: 'prod', label: '生产' },
      ],
    },
  ],
  createdAt: now,
};

const planEvent: CodeStreamEventDto = {
  sessionId: session.id,
  seq: 1,
  eventId: 'evt-plan',
  kind: 'plan',
  payload: {
    steps: [
      { id: '1', title: '读取接口', status: 'completed' },
      { id: '2', title: '修复实现', status: 'in_progress' },
    ],
  },
  timestamp: now,
};

const usageEvent: CodeStreamEventDto = {
  sessionId: session.id,
  seq: 2,
  eventId: 'evt-usage',
  kind: 'usage',
  payload: { totalTokens: 1234, inputTokens: 1000, outputTokens: 234, cost: 0.0123 },
  timestamp: now,
};

const subagentEvent: CodeStreamEventDto = {
  sessionId: session.id,
  seq: 3,
  eventId: 'evt-sub',
  kind: 'subagent',
  payload: { id: 'sub-1', title: '子任务：补测试', status: 'started' },
  timestamp: now,
};

describe('S3 原生运行时 UI：徽标、计划、用量、子代理、提问卡与回退原因', () => {
  it('运行时徽标区分原生/ACP/回退并展示原因', () => {
    const { rerender } = render(
      <CodeRuntimeBadge
        runtimeKind="opencode-server"
        badge="native"
        implementation="opencode-server"
      />
    );
    expect(screen.getByLabelText(/运行通道 OpenCode server（原生）/)).toBeInTheDocument();

    rerender(
      <CodeRuntimeBadge
        runtimeKind="cursor-sdk"
        badge="fallback"
        reason="SDK 未安装，已回退到 ACP"
      />
    );
    const fallback = screen.getByLabelText(/运行通道 Cursor SDK（回退）/);
    expect(fallback).toBeInTheDocument();
    expect(fallback.getAttribute('title')).toContain('SDK 未安装');
  });

  it('计划与用量按真实事件渲染，缺失用量明确显示未提供', () => {
    render(
      <div>
        <CodePlanPanel steps={[{ title: '第一步', status: 'completed' }]} />
        <CodeUsageBadge usage={{ totalTokens: 1234, cost: 0.0123 }} />
        <CodeUsageBadge usage={null} />
      </div>
    );
    expect(screen.getByText('执行计划')).toBeInTheDocument();
    expect(screen.getByText('第一步')).toBeInTheDocument();
    expect(screen.getByText(/1,234 tokens/)).toBeInTheDocument();
    expect(screen.getByText('用量未提供')).toBeInTheDocument();
  });

  it('提问卡校验必填并按原生 questionId/optionId 提交答复', async () => {
    const onAnswer = vi.fn().mockResolvedValue(undefined);
    render(<CodeQuestionCard question={question} onAnswer={onAnswer} />, {
      container: document.body,
    });
    await userEvent.click(screen.getByRole('button', { name: /提交回答/ }));
    expect(await screen.findByText(/请回答「选择目标环境」/)).toBeInTheDocument();
    expect(onAnswer).not.toHaveBeenCalled();

    await userEvent.click(screen.getByLabelText('预发布'));
    await userEvent.click(screen.getByRole('button', { name: /提交回答/ }));
    await waitFor(() => expect(onAnswer).toHaveBeenCalledTimes(1));
    expect(onAnswer.mock.calls[0][0]).toEqual([
      { questionId: 'item-1', optionIds: ['staging'], text: undefined },
    ]);
  });

  it('CodeThread 汇总展示运行时徽标、计划、用量、子代理与未决提问', () => {
    const api = {
      getCodeAgentCapabilities: vi.fn(),
      listCodeQuestions: vi.fn(),
    } as unknown as NBotApiClient;
    render(
      <CodeThread
        api={api}
        status={status}
        sessions={[session]}
        activeSession={session}
        messages={[]}
        approvals={[]}
        questions={[question]}
        runtimeEvents={[planEvent, usageEvent, subagentEvent]}
        workflowSkills={BUILTIN_WORKFLOW_SKILLS}
        selectedWorkflowSkill="auto"
        draft=""
        concurrentCount={1}
        onSelectSession={() => undefined}
        onCreateSession={async () => undefined}
        onWorkflowSkillChange={() => undefined}
        onDraftChange={() => undefined}
        onSend={async () => undefined}
        onAbort={async () => undefined}
        onDecideApproval={async () => undefined}
        onUpdateSettings={async () => undefined}
        onRevokeRule={async () => undefined}
        onInjectWorkflow={async () => ({ copiedFiles: [], skippedExistingFiles: [] })}
        onAnswerQuestion={async () => undefined}
      />
    );
    expect(screen.getByLabelText(/运行通道 Codex app-server（原生）/)).toBeInTheDocument();
    expect(screen.getByText('执行计划')).toBeInTheDocument();
    expect(screen.getByText('修复实现')).toBeInTheDocument();
    expect(screen.getByText(/1,234 tokens/)).toBeInTheDocument();
    expect(screen.getByText('子任务：补测试')).toBeInTheDocument();
    expect(screen.getByText('需要确认执行范围')).toBeInTheDocument();
  });

  it('CodeThread 连接非 online 时显示重连/同步状态条', () => {
    const api = {
      getCodeAgentCapabilities: vi.fn(),
      listCodeQuestions: vi.fn(),
    } as unknown as NBotApiClient;
    const { rerender } = render(
      <CodeThread
        api={api}
        status={status}
        sessions={[session]}
        activeSession={session}
        messages={[]}
        approvals={[]}
        workflowSkills={BUILTIN_WORKFLOW_SKILLS}
        selectedWorkflowSkill="auto"
        draft=""
        concurrentCount={1}
        connectionState="offline"
        onSelectSession={() => undefined}
        onCreateSession={async () => undefined}
        onWorkflowSkillChange={() => undefined}
        onDraftChange={() => undefined}
        onSend={async () => undefined}
        onAbort={async () => undefined}
        onDecideApproval={async () => undefined}
        onUpdateSettings={async () => undefined}
        onRevokeRule={async () => undefined}
        onInjectWorkflow={async () => ({ copiedFiles: [], skippedExistingFiles: [] })}
        onAnswerQuestion={async () => undefined}
      />
    );
    expect(
      screen.getByText(/连接已断开，正在自动重连/)
    ).toBeInTheDocument();

    rerender(
      <CodeThread
        api={api}
        status={status}
        sessions={[session]}
        activeSession={session}
        messages={[]}
        approvals={[]}
        workflowSkills={BUILTIN_WORKFLOW_SKILLS}
        selectedWorkflowSkill="auto"
        draft=""
        concurrentCount={1}
        connectionState="syncing"
        onSelectSession={() => undefined}
        onCreateSession={async () => undefined}
        onWorkflowSkillChange={() => undefined}
        onDraftChange={() => undefined}
        onSend={async () => undefined}
        onAbort={async () => undefined}
        onDecideApproval={async () => undefined}
        onUpdateSettings={async () => undefined}
        onRevokeRule={async () => undefined}
        onInjectWorkflow={async () => ({ copiedFiles: [], skippedExistingFiles: [] })}
        onAnswerQuestion={async () => undefined}
      />
    );
    expect(screen.getByText(/正在同步会话、审批与提问/)).toBeInTheDocument();
  });

  it('停止请求中显示正在停止状态条', () => {
    const api = {
      getCodeAgentCapabilities: vi.fn(),
      listCodeQuestions: vi.fn(),
    } as unknown as NBotApiClient;
    render(
      <CodeThread
        api={api}
        status={status}
        sessions={[session]}
        activeSession={{ ...session, stopRequestedAt: new Date().toISOString() }}
        messages={[]}
        approvals={[]}
        workflowSkills={BUILTIN_WORKFLOW_SKILLS}
        selectedWorkflowSkill="auto"
        draft=""
        concurrentCount={1}
        onSelectSession={() => undefined}
        onCreateSession={async () => undefined}
        onWorkflowSkillChange={() => undefined}
        onDraftChange={() => undefined}
        onSend={async () => undefined}
        onAbort={async () => undefined}
        onDecideApproval={async () => undefined}
        onUpdateSettings={async () => undefined}
        onRevokeRule={async () => undefined}
        onInjectWorkflow={async () => ({ copiedFiles: [], skippedExistingFiles: [] })}
        onAnswerQuestion={async () => undefined}
      />
    );
    expect(
      screen.getByText(/正在停止当前任务，请稍候/)
    ).toBeInTheDocument();
  });

  it('审批卡显示 MCP 来源、下发回执与撤回状态', () => {
    const approval = {
      id: 'apv-1',
      codeSessionId: session.id,
      sessionTitle: 'demo',
      projectName: 'demo',
      agentId: 'codex' as const,
      workerReqId: 'w-1',
      actionType: 'file_write' as const,
      targetPath: 'D:/demo/a.ts',
      diffText: '+a',
      commandText: null,
      status: 'pending' as const,
      scope: 'outside' as const,
      options: [],
      deliveryStatus: 'received' as const,
      mcpServer: 'filesystem',
      mcpTool: 'write_file',
      decidedAt: null,
      createdAt: now,
    };
    const { rerender } = render(
      <OutsideApprovalCard
        approval={approval}
        workerOnline
        onDecide={async () => undefined}
      />
    );
    expect(screen.getByText(/MCP · filesystem \/ write_file/)).toBeInTheDocument();
    expect(screen.getByText('Agent 已收到')).toBeInTheDocument();

    rerender(
      <OutsideApprovalCard
        approval={{ ...approval, status: 'withdrawn' }}
        workerOnline
        onDecide={async () => undefined}
      />
    );
    expect(screen.getByText('工具调用已撤回')).toBeInTheDocument();
  });
});
