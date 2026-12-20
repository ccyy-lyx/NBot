/**
 * S23：恢复换代后同 UUID 原卡仍可打开处理（M2-BIZ-12/M2-ENG-12 第 1 次）。
 * 使用真实 AppContent/AuthProvider 与受控 HTTP/WS 契约，验证换代清理、原卡可开、旧帧拒绝与零自动写。
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useEffect } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import type {
  AuthResp, CodeApprovalDto, CodeAttentionEventDto, CodeAttentionListDto, CodeMessageDto,
  CodeQuestionDto, CodeRecoveryDto, CodeSessionContext, CodeSessionDto, CodeSessionStateDto,
  CodeWorkspaceStatusDto, UserSummary, WsEvent,
} from '@nbot/shared';
import { AppContent } from '../src/App';
import { AuthProvider, useAuth } from '../src/context/AuthContext';

const owner: UserSummary = {
  id: '10000000-0000-4000-8000-000000000001',
  username: 'owner', displayName: '主人', role: 'owner', status: 'active', avatarColor: 'slate',
};
const otherOwner: UserSummary = { ...owner, id: '10000000-0000-4000-8000-000000000002', username: 'other' };
const occurredAt = '2026-12-19T01:00:00Z';
const ids = {
  project: '10000000-0000-4000-8000-000000000010',
  worker: '10000000-0000-4000-8000-000000000011',
  session: '10000000-0000-4000-8000-000000000012',
  approval: '10000000-0000-4000-8000-000000000013',
  approvalEvent: '10000000-0000-4000-8000-000000000014',
  question: '10000000-0000-4000-8000-000000000015',
  questionEvent: '10000000-0000-4000-8000-000000000016',
  run: '10000000-0000-4000-8000-000000000017',
  initialMessage: '10000000-0000-4000-8000-000000000018',
} as const;

const approvalEvent: CodeAttentionEventDto = {
  id: ids.approvalEvent, sessionId: ids.session, kind: 'approval', title: '恢复审批',
  sourceId: ids.approval, occurredAt, readAt: null, ignoredAt: null,
};
const questionEvent: CodeAttentionEventDto = {
  id: ids.questionEvent, sessionId: ids.session, kind: 'question', title: '恢复提问',
  sourceId: ids.question, occurredAt, readAt: null, ignoredAt: null,
};

function base64Url(value: string): string {
  return btoa(value).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

/** 构造带 sid/ep 声明的本地令牌；服务端权威校验由真实浏览器联测承担。 */
function accessTokenFor(sid: string, dataEpoch: string, user = owner): string {
  const header = base64Url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = base64Url(JSON.stringify({ sub: user.id, role: user.role, tv: 1, sid, ep: dataEpoch }));
  return `${header}.${payload}.signature`;
}

function sessionFor(sid: string, dataEpoch: string, user = owner): AuthResp {
  return {
    user,
    accessToken: accessTokenFor(sid, dataEpoch, user),
    refreshToken: `refresh-${sid}-${user.id}`,
  };
}

function makeSession(): CodeSessionDto {
  return {
    id: ids.session, projectId: ids.project, projectName: 'S23 隔离项目', agentId: 'codex', title: 'S23 恢复原卡会话',
    activeWorkflowSkill: 'auto', status: 'running', externalSessionRef: null, permissionMode: 'approval',
    requestedPermissionMode: 'approval', effectivePermissionMode: 'approval', workflowMode: 'nbot',
    webSearchMode: 'inherit', recoveryStatus: 'none', createdAt: occurredAt, updatedAt: occurredAt,
  };
}

function makeApproval(overrides: Partial<CodeApprovalDto> = {}): CodeApprovalDto {
  return {
    id: ids.approval, cardClass: 'active', codeSessionId: ids.session, sessionTitle: 'S23 恢复原卡会话',
    projectName: 'S23 隔离项目', agentId: 'codex', workerReqId: '10000000-0000-4000-8000-000000000021',
    actionType: 'terminal_exec', targetPath: 'src/s23-target.ts',
    diffText: '--- a/src/s23-target.ts\n+++ b/src/s23-target.ts\n+export const restored = true;\n',
    commandText: 'node scripts/s23-restored.mjs', status: 'pending', decidedAt: null, scope: 'inside',
    permissionMode: 'approval', createdAt: occurredAt, ...overrides,
  };
}

function makeQuestion(overrides: Partial<CodeQuestionDto> = {}): CodeQuestionDto {
  return {
    id: ids.question, cardClass: 'active', codeSessionId: ids.session,
    reqId: '10000000-0000-4000-8000-000000000022', title: '恢复后的提问原卡',
    questions: [{ id: 'confirm', title: '是否继续执行恢复后的任务？', required: true, multiple: false, allowCustom: true,
      options: [{ id: 'yes', label: '继续' }, { id: 'no', label: '停止' }] }],
    responseMode: 'blocking', status: 'pending', createdAt: occurredAt,
    closedReason: null, answers: null, ...overrides,
  };
}

function makeState(approval: CodeApprovalDto, question: CodeQuestionDto): CodeSessionStateDto {
  return {
    session: { id: ids.session, status: 'running', activeRunId: ids.run, archivedAt: null, workerNodeId: ids.worker },
    activeRun: { runId: ids.run, status: 'running', lastSeq: 0, currentTool: null, startedAt: occurredAt, endedAt: null },
    lastEventSeq: 0,
    pendingApprovals: approval.status === 'pending' && approval.cardClass === 'active' ? 1 : 0,
    pendingQuestions: question.status === 'pending' && question.cardClass === 'active' ? 1 : 0,
    worker: { online: true, state: 'online', graceMs: 60_000, graceRemainingMs: 60_000 },
  };
}

function makeContext(): CodeSessionContext {
  return {
    sessionId: ids.session, scopeKey: 'b'.repeat(64), source: 'fresh', workerState: 'online', workdirKind: 'project',
    snapshot: { lastScannedAt: occurredAt, coverage: 'complete', files: [], checked: [], skipped: [], relations: [], addons: [] },
    addons: [], prefs: { revision: '1', sessionExcludedIds: [] }, failure: null, latestDelivery: null,
  };
}

function makeRecovery(): CodeRecoveryDto {
  return { sessionId: ids.session, status: 'none', error: null, accountHash: null, checkedAt: occurredAt };
}

interface RequestLog {
  method: string;
  rawUrl: string;
  pathname: string;
  search: string;
}

function createHarness(initial: { sid?: string; dataEpoch?: string; permissionGeneration?: string } = {}) {
  let sid = initial.sid ?? 'sid-epoch-1';
  let dataEpoch = initial.dataEpoch ?? 'epoch-1';
  let permissionGeneration = initial.permissionGeneration ?? '1000001';
  let approval = makeApproval();
  let question = makeQuestion();
  let revision = 10n;
  let pendingEvents: CodeAttentionEventDto[] = [approvalEvent, questionEvent];
  let decisionRequests = 0;
  let answerRequests = 0;
  const attentionWrites: Array<{ path: string; body: Record<string, unknown> }> = [];
  let visitsRequests = 0;
  let batchRequests = 0;
  let dispatchWs: ((event: WsEvent) => void) | null = null;
  let applySession: ((auth: AuthResp) => void) | null = null;
  let signOut: (() => void) | null = null;
  const requests: RequestLog[] = [];
  const sourceRequests: Array<{ kind: 'approval' | 'question'; scope: 'ordinary' | 'exact'; url: string }> = [];
  let holdApprovalRead: Promise<Response> | null = null;
  let approvalReadCalls = 0;
  let stalePendingOverride = false;
  let activeUserId: string | null = owner.id;

  const ok = (data: unknown, status = 200) => new Response(JSON.stringify({ ok: true, data }), {
    status, headers: { 'content-type': 'application/json' },
  });
  const fail = (body: { code: string; message: string; userMessage: string }, status: number) =>
    new Response(JSON.stringify({ ok: false, error: body }), {
      status, headers: { 'content-type': 'application/json' },
    });
  const counts = () => ({
    unreadCount: pendingEvents.filter((item) => !item.readAt).length,
    pendingCount: pendingEvents.length,
    ignoredPendingCount: 0,
  });
  const listDto = (sessionId: string | null): CodeAttentionListDto => ({
    revision: String(revision), quiet: false, counts: activeUserId === owner.id ? counts() : {
      unreadCount: 0, pendingCount: 0, ignoredPendingCount: 0,
    },
    pending: activeUserId === owner.id
      ? pendingEvents.filter((item) => !sessionId || item.sessionId === sessionId)
      : [],
    recent: [], ignored: [], nextCursor: null,
  });
  const touchRevision = () => {
    revision += 1n;
    return String(revision);
  };
  const settleApproval = () => {
    approval = makeApproval({ status: 'approved', cardClass: 'history', decidedAt: occurredAt });
    pendingEvents = pendingEvents.filter((item) => item.id !== approvalEvent.id);
    touchRevision();
  };
  const settleQuestion = () => {
    question = makeQuestion({ status: 'answered', cardClass: 'history' });
    pendingEvents = pendingEvents.filter((item) => item.id !== questionEvent.id);
    touchRevision();
  };

  function Bridge() {
    const { emitWsEventForTest, setSession, logout } = useAuth();
    useEffect(() => {
      dispatchWs = emitWsEventForTest;
      applySession = setSession;
      signOut = logout;
    }, [emitWsEventForTest, setSession, logout]);
    return null;
  }

  class FakeWebSocket {
    static readonly OPEN = 1;
    readyState = 0;
    onopen: ((event: Event) => void) | null = null;
    onmessage: ((event: MessageEvent) => void) | null = null;
    onclose: ((event: CloseEvent) => void) | null = null;
    onerror: ((event: Event) => void) | null = null;
    send(_data: string): void {}
    close(): void { this.readyState = 3; }
    constructor(public readonly url: string) {
      queueMicrotask(() => {
        if (this.readyState !== 0) return;
        this.readyState = 1;
        this.onopen?.(new Event('open'));
      });
    }
  }

  vi.stubGlobal('WebSocket', FakeWebSocket);
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const rawUrl = String(input);
    const url = new URL(rawUrl, 'http://localhost');
    const method = (init?.method ?? 'GET').toUpperCase();
    requests.push({ method, rawUrl, pathname: url.pathname, search: url.search });
    const parseBody = () => JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;

    if (url.pathname === '/api/v1/auth/me') return ok({ user: owner, sid, dataEpoch, permissionGeneration });
    if (url.pathname === '/api/v1/code/attention/counts') {
      return ok({ revision: String(revision), quiet: false, counts: activeUserId === owner.id ? counts() : {
        unreadCount: 0, pendingCount: 0, ignoredPendingCount: 0,
      }, dataEpoch, permissionGeneration });
    }
    if (url.pathname === '/api/v1/code/attention' && method === 'GET') {
      const sessionId = url.searchParams.get('sessionId');
      return ok({ ...listDto(sessionId), dataEpoch, permissionGeneration });
    }
    if (url.pathname === '/api/v1/code/attention/events' && method === 'PATCH') {
      const body = parseBody();
      attentionWrites.push({ path: url.pathname, body });
      const eventIds = Array.isArray(body.ids) ? body.ids.filter((id): id is string => typeof id === 'string') : [];
      if (body.action === 'read') {
        pendingEvents = pendingEvents.map((item) => eventIds.includes(item.id) && !item.readAt
          ? { ...item, readAt: occurredAt } : item);
      }
      const nextRevision = touchRevision();
      return ok({ revision: nextRevision, changedIds: eventIds, counts: counts(), dataEpoch, permissionGeneration });
    }
    if (/^\/api\/v1\/code\/attention\/events\/[^/]+\/read$/.test(url.pathname) && method === 'PATCH') {
      const body = { action: 'read', ids: [decodeURIComponent(url.pathname.split('/').at(-2) ?? '')] };
      attentionWrites.push({ path: url.pathname, body });
      const nextRevision = touchRevision();
      return ok({ revision: nextRevision, changedIds: body.ids, counts: counts(), dataEpoch, permissionGeneration });
    }
    if (url.pathname.startsWith('/api/v1/code/attention/visits')) {
      if (url.pathname.endsWith('/visits/read') || url.pathname.endsWith('/batches/accept') || url.pathname.endsWith('/k-chunks')) {
        batchRequests += 1;
      } else {
        visitsRequests += 1;
      }
      return fail({ code: 'ATTENTION_VISIT_INVALID', message: 'S23 不应发起访问写', userMessage: 'S23 不应发起访问写' }, 422);
    }
    if (url.pathname === '/api/v1/code/approvals' && method === 'GET') {
      const sessionId = url.searchParams.get('sessionId');
      const sourceId = url.searchParams.get('sourceId');
      const status = url.searchParams.get('status');
      sourceRequests.push({ kind: 'approval', scope: sourceId ? 'exact' : 'ordinary', url: url.pathname + url.search });
      if (activeUserId !== owner.id) return ok({ items: [] });
      if (holdApprovalRead && sessionId && !sourceId) {
        approvalReadCalls += 1;
        const held = holdApprovalRead;
        holdApprovalRead = null;
        return held;
      }
      if (stalePendingOverride && sessionId) {
        return ok({ items: [makeApproval()] });
      }
      return ok({ items: approval.codeSessionId === (sessionId ?? approval.codeSessionId) &&
        (!sourceId || approval.id === sourceId) && (!status || approval.status === status) ? [approval] : [] });
    }
    if (url.pathname === `/api/v1/code/approvals/${ids.approval}/decision` && method === 'POST') {
      decisionRequests += 1;
      parseBody();
      if (approval.status === 'pending') settleApproval();
      return ok({ approvalId: ids.approval, status: 'approved', decidedAt: occurredAt });
    }
    if (url.pathname === `/api/v1/code/sessions/${ids.session}/questions` && method === 'GET') {
      const sourceId = url.searchParams.get('sourceId');
      const status = url.searchParams.get('status');
      sourceRequests.push({ kind: 'question', scope: sourceId ? 'exact' : 'ordinary', url: url.pathname + url.search });
      if (activeUserId !== owner.id) return ok({ items: [] });
      if (stalePendingOverride) return ok({ items: [makeQuestion()] });
      return ok({ items: (!sourceId || question.id === sourceId) && (!status || question.status === status) ? [question] : [] });
    }
    if (url.pathname === `/api/v1/code/questions/${ids.question}/answer` && method === 'POST') {
      answerRequests += 1;
      parseBody();
      if (question.status === 'pending') settleQuestion();
      return ok(question);
    }
    if (url.pathname === `/api/v1/code/sessions/${ids.session}/state`) return ok(makeState(approval, question));
    if (url.pathname === `/api/v1/code/sessions/${ids.session}/context`) return ok(makeContext());
    if (url.pathname === `/api/v1/code/sessions/${ids.session}/recovery`) return ok(makeRecovery());
    if (url.pathname === `/api/v1/code/sessions/${ids.session}/events`) return ok({ items: [], lastSeq: 0, hasMore: false });
    if (url.pathname === `/api/v1/code/sessions/${ids.session}/messages` && method === 'GET') {
      const message: CodeMessageDto = {
        id: ids.initialMessage, codeSessionId: ids.session, senderType: 'owner', workflowSkill: 'auto',
        workflowMode: 'nbot', content: 'S23 前置消息', events: [], attachments: [], clientMsgId: null, createdAt: occurredAt,
      };
      return ok({ items: [message] });
    }
    if (url.pathname === `/api/v1/code/sessions/${ids.session}/messages` && method === 'POST') {
      return ok({ message: null, concurrentWarningCount: 0 }, 201);
    }
    if (url.pathname === `/api/v1/code/sessions/${ids.session}/subagents`) return ok({ items: [] });
    if (url.pathname === `/api/v1/code/sessions/${ids.session}/lineage`) {
      return ok({ parent: makeSession(), children: [], grandchildren: [] });
    }
    if (url.pathname === `/api/v1/code/sessions/${ids.session}/worktree`) {
      return ok({ sessionId: ids.session, status: 'none', path: null, branch: null, baseRef: null, baseBranch: null,
        dirtyFiles: [], unpushedCommits: 0, merged: false, referencedBy: [], conflictFiles: [], mergeCommit: null,
        error: null, checkedAt: occurredAt });
    }
    if (url.pathname === '/api/v1/code/status') {
      const agentIds = ['codex', 'claude', 'cursor', 'workbuddy', 'agy', 'dsh', 'opencode'] as const;
      const agents = Object.fromEntries(agentIds.map((id) => [id, { id, name: id, ready: id === 'codex',
        transport: id === 'codex' ? 'acp' : 'cli' }])) as CodeWorkspaceStatusDto['agents'];
      return ok({ online: true, nodeId: ids.worker, nodeKey: 's23-worker', hostname: 's23-isolated', platform: 'win32',
        lastSeenAt: occurredAt, agents, pendingApprovalsCount: approval.status === 'pending' ? 1 : 0,
        projects: [{ id: ids.project, workerNodeId: ids.worker, name: 'S23 隔离项目', absPath: 'C:/s23-isolated/project',
          activeSessionCount: 1, createdAt: occurredAt }] });
    }
    if (url.pathname === '/api/v1/code/sessions') {
      return ok({ items: url.searchParams.get('archived') === '1' ? [] : [makeSession()] });
    }
    if (url.pathname === `/api/v1/code/sessions/${ids.session}`) return ok(makeSession());
    if (url.pathname === '/api/v1/code/workflows') {
      return ok({ sourcePath: 'builtin', sourceKind: 'builtin', bundleVersion: 's23-test', skills: [], refreshedAt: occurredAt });
    }
    if (url.pathname === '/api/v1/code/permission-rules') return ok({ items: [] });
    if (url.pathname === '/api/v1/code/agent-activity') return ok({ items: [] });
    if (url.pathname === '/api/v1/backups/runs') return ok({ items: [], lastFailedRun: null });
    if (url.pathname === '/api/v1/conversations') return ok({ items: [] });
    if (url.pathname === '/api/v1/conversations/options') return ok({ models: [] });
    if (url.pathname === '/api/v1/conversations/archived') return ok({ items: [] });
    if (url.pathname === '/api/v1/bots') return ok({ items: [] });
    if (url.pathname === '/api/v1/code/attention/groups') return ok({ items: [] });
    return ok({ items: [] });
  });

  render(
    <AuthProvider initialSession={sessionFor(sid, dataEpoch)} disableAutoWs={false}>
      <Bridge /><AppContent initialPath="/chat" />
    </AuthProvider>,
  );

  return {
    requests,
    sourceRequests,
    get attentionWrites() { return attentionWrites; },
    get visitsRequests() { return visitsRequests; },
    get batchRequests() { return batchRequests; },
    get decisionRequests() { return decisionRequests; },
    get answerRequests() { return answerRequests; },
    get approvalReadCalls() { return approvalReadCalls; },
    get context() { return { sid, dataEpoch, permissionGeneration }; },
    emit(event: WsEvent) { act(() => dispatchWs?.(event)); },
    reconnect(overrides: { sid?: string; dataEpoch?: string; permissionGeneration?: string } = {}) {
      const meta = { sid, dataEpoch, permissionGeneration, ...overrides };
      act(() => dispatchWs?.({ type: 'ws.connected', timestamp: occurredAt,
        payload: { userId: owner.id, role: owner.role, ...meta } }));
    },
    reLogin(next: { sid: string; dataEpoch: string; permissionGeneration: string; user?: UserSummary }) {
      sid = next.sid;
      dataEpoch = next.dataEpoch;
      permissionGeneration = next.permissionGeneration;
      activeUserId = (next.user ?? owner).id;
      const auth = sessionFor(next.sid, next.dataEpoch, next.user ?? owner);
      act(() => applySession?.(auth));
    },
    logout() {
      activeUserId = null;
      act(() => signOut?.());
    },
    setContext(next: { sid?: string; dataEpoch?: string; permissionGeneration?: string }) {
      if (next.sid !== undefined) sid = next.sid;
      if (next.dataEpoch !== undefined) dataEpoch = next.dataEpoch;
      if (next.permissionGeneration !== undefined) permissionGeneration = next.permissionGeneration;
    },
    restorePending() {
      approval = makeApproval();
      question = makeQuestion();
      pendingEvents = [approvalEvent, questionEvent];
      touchRevision();
    },
    settleApproval() { settleApproval(); },
    settleQuestion() { settleQuestion(); },
    setStalePendingOverride(value: boolean) { stalePendingOverride = value; },
    holdNextOrdinaryApprovalRead() {
      let release!: (response: Response) => void;
      holdApprovalRead = new Promise<Response>((resolve) => { release = resolve; });
      return (value: unknown) => release(ok(value));
    },
    rawOk: ok,
  };
}

afterEach(() => {
  window.history.replaceState({}, '', '/');
  window.localStorage.clear();
  delete window.Capacitor;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function openInbox() {
  fireEvent.click(await screen.findByRole('button', { name: /打开「需要你」/ }));
  return screen.findByRole('dialog', { name: '需要你' });
}

async function waitForWorkbenchReady() {
  expect(await screen.findByText('当前轮次运行中，发送时：')).toBeInTheDocument();
}

async function openPendingFromInbox(label: RegExp) {
  const dialog = await openInbox();
  fireEvent.click(await within(dialog).findByRole('button', { name: label }));
}

async function settleApprovalThroughUi() {
  await openPendingFromInbox(/^恢复审批/);
  await waitForWorkbenchReady();
  fireEvent.click(await screen.findByRole('button', { name: '批准执行' }));
  await screen.findByRole('article', { name: '历史审批（只读）' });
}

async function settleQuestionThroughUi() {
  await openPendingFromInbox(/^恢复提问/);
  await waitForWorkbenchReady();
  const card = await screen.findByRole('region', { name: '助手提问' });
  fireEvent.click(within(card).getByLabelText(/继续/));
  fireEvent.click(within(card).getByRole('button', { name: '提交回答' }));
  await waitFor(() => expect(screen.queryByRole('region', { name: '助手提问' })).toBeNull());
  expect(await screen.findByRole('region', { name: '历史提问（只读）' })).toHaveTextContent('已回答');
}

async function answerPendingQuestionThroughUi() {
  await waitForWorkbenchReady();
  const card = await screen.findByRole('region', { name: '助手提问' });
  fireEvent.click(within(card).getByLabelText(/继续/));
  fireEvent.click(within(card).getByRole('button', { name: '提交回答' }));
  await waitFor(() => expect(screen.queryByRole('region', { name: '助手提问' })).toBeNull());
  expect(await screen.findByRole('region', { name: '历史提问（只读）' })).toHaveTextContent('已回答');
}

// S23：恢复成功与开始切换后回滚都换新代，旧代已结清的同 UUID 审批和提问恢复为待办后可开可处理。
it('clears old settled memory on restore generation change and opens restored same-UUID approval and question', async () => {
  const app = createHarness();
  app.reconnect();
  await openInbox();
  await settleApprovalThroughUi();
  await settleQuestionThroughUi();
  expect(app.decisionRequests).toBe(1);
  expect(app.answerRequests).toBe(1);

  // 只读历史原卡可打开，期间不得发起旧 PATCH /events、自动访问或批次写。
  const writesAfterSettle = app.attentionWrites.length;
  expect(await screen.findByRole('article', { name: '历史审批（只读）' })).toBeInTheDocument();
  expect(await screen.findByRole('region', { name: '历史提问（只读）' })).toBeInTheDocument();
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 60)); });
  expect(app.attentionWrites).toHaveLength(writesAfterSettle);
  expect(app.visitsRequests).toBe(0);
  expect(app.batchRequests).toBe(0);

  // 恢复成功：同 UUID 回到待办，服务端换代并重新登录（页面不重载）。
  app.restorePending();
  const writesBeforeReconnect = app.attentionWrites.length;
  app.reLogin({ sid: 'sid-epoch-2', dataEpoch: 'epoch-2', permissionGeneration: '1000001' });
  app.reconnect({ sid: 'sid-epoch-2', dataEpoch: 'epoch-2', permissionGeneration: '1000001' });
  await waitFor(() => expect(screen.getByRole('button', { name: '批准执行' })).toBeInTheDocument());
  expect(screen.getByText(/node scripts\/s23-restored\.mjs/)).toBeInTheDocument();
  // 恢复重连期间没有旧 PATCH /events、自动访问或批次写。
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 60)); });
  expect(app.attentionWrites).toHaveLength(writesBeforeReconnect);
  expect(app.visitsRequests).toBe(0);
  expect(app.batchRequests).toBe(0);
  // 普通入口已重新读取恢复后的活动审批（不带 sourceId）。
  expect(app.sourceRequests.some((item) => item.kind === 'approval' && item.scope === 'ordinary' &&
    item.url.includes('sessionId='))).toBe(true);

  // 处理恢复后的审批。
  fireEvent.click(screen.getByRole('button', { name: '批准执行' }));
  await screen.findByRole('article', { name: '历史审批（只读）' });
  expect(app.decisionRequests).toBe(2);

  // 精确原卡入口打开恢复后的提问并真实回答。
  await openPendingFromInbox(/^恢复提问/);
  await waitFor(() => expect(app.sourceRequests.some((item) => item.kind === 'question' && item.scope === 'exact' &&
    item.url.includes(`sourceId=${ids.question}`))).toBe(true));
  await answerPendingQuestionThroughUi();
  expect(app.answerRequests).toBe(2);
  expect(app.visitsRequests).toBe(0);
  expect(app.batchRequests).toBe(0);

  // 开始切换后回滚：数据代再次推进并换新登录，已结清的同 UUID 再次恢复为待办时不得被旧代记忆过滤。
  app.restorePending();
  app.reLogin({ sid: 'sid-epoch-3', dataEpoch: 'epoch-3', permissionGeneration: '1000001' });
  app.reconnect({ sid: 'sid-epoch-3', dataEpoch: 'epoch-3', permissionGeneration: '1000001' });
  await waitFor(() => expect(screen.getByRole('button', { name: '批准执行' })).toBeInTheDocument());
  fireEvent.click(screen.getByRole('button', { name: '批准执行' }));
  await screen.findByRole('article', { name: '历史审批（只读）' });
  expect(app.decisionRequests).toBe(3);
  await openPendingFromInbox(/^恢复提问/);
  await answerPendingQuestionThroughUi();
  expect(app.answerRequests).toBe(3);
});

// S23：预检失败未换代时不误清旧代终态记忆，普通同代重连旧帧仍不能复活已结清事项。
it('keeps settled memory on same-generation reconnect and rejects stale or wrong-epoch frames', async () => {
  const app = createHarness();
  app.reconnect();
  await openInbox();
  await settleApprovalThroughUi();
  await settleQuestionThroughUi();
  expect(app.decisionRequests).toBe(1);
  expect(app.answerRequests).toBe(1);

  // 普通同代重连（相同 sid/dataEpoch/permissionGeneration）不得清结清记忆。
  app.reconnect();
  app.setStalePendingOverride(true);
  const before = app.sourceRequests.length;
  app.emit({ type: 'code.approval.requested', timestamp: occurredAt, payload: { approval: makeApproval() } });
  app.emit({ type: 'code.question.requested', timestamp: occurredAt, payload: makeQuestion() });
  await waitFor(() => expect(app.sourceRequests.length).toBeGreaterThan(before));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 80)); });
  expect(screen.queryByRole('button', { name: '批准执行' })).toBeNull();
  expect(screen.queryByRole('region', { name: '助手提问' })).toBeNull();
  expect(screen.queryByText(/node scripts\/s23-restored\.mjs/)).toBeNull();
  expect(screen.queryByText('恢复后的提问原卡')).toBeNull();

  // 错代 revision/dataEpoch 帧直接丢弃，不触发刷新也不抬高水位。
  app.setStalePendingOverride(false);
  const attentionReadsBefore = app.requests.filter((item) => item.pathname.startsWith('/api/v1/code/attention')).length;
  app.emit({ type: 'code.attention.changed', timestamp: occurredAt,
    payload: { revision: '999999999999999999', affectedIds: [], refetchAll: true, dataEpoch: 'epoch-old' } });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 80)); });
  expect(app.requests.filter((item) => item.pathname.startsWith('/api/v1/code/attention')).length).toBe(attentionReadsBefore);

  // 同代迟到旧帧只能触发权威重取，仍被当前结清结果过滤。
  app.emit({ type: 'code.attention.changed', timestamp: occurredAt,
    payload: { revision: String(1000), affectedIds: [], refetchAll: true, dataEpoch: 'epoch-1' } });
  await waitFor(() => expect(app.requests.filter((item) => item.pathname.startsWith('/api/v1/code/attention')).length)
    .toBeGreaterThan(attentionReadsBefore));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 60)); });
  expect(screen.queryByRole('button', { name: '批准执行' })).toBeNull();
  expect(screen.queryByRole('region', { name: '助手提问' })).toBeNull();
});

// S23：权限代、数据代、服务地址变化以及旧代在途响应都不能进入新代缓存。
it('rotates on permissionGeneration, dataEpoch and service address changes and drops old responses', async () => {
  const app = createHarness();
  app.reconnect();
  await openInbox();
  await settleApprovalThroughUi();
  await settleQuestionThroughUi();

  // 权限代变化：换新代清结清记忆，恢复的同 UUID 待办可再次打开。
  app.restorePending();
  app.setContext({ permissionGeneration: '1000002' });
  app.reconnect({ permissionGeneration: '1000002' });
  await waitFor(() => expect(screen.getByRole('button', { name: '批准执行' })).toBeInTheDocument());
  fireEvent.click(screen.getByRole('button', { name: '批准执行' }));
  await screen.findByRole('article', { name: '历史审批（只读）' });
  expect(app.decisionRequests).toBe(2);

  // 数据代变化：收件箱 HTTP 响应携带新数据代时同样换代并清旧结清记忆。
  app.restorePending();
  app.setContext({ dataEpoch: 'epoch-2' });
  const dialog = await openInbox();
  fireEvent.click(within(dialog).getByRole('button', { name: '刷新' }));
  await waitFor(() => expect(screen.queryByRole('button', { name: '批准执行' })).not.toBeNull());
  fireEvent.click(screen.getByRole('button', { name: '批准执行' }));
  await screen.findByRole('article', { name: '历史审批（只读）' });
  expect(app.decisionRequests).toBe(3);

  // 服务地址变化：新代清空旧缓存与结清记忆，请求使用新地址。
  app.restorePending();
  window.localStorage.setItem('nbot.apiBaseUrl', 'https://s23-restore.example');
  act(() => { window.dispatchEvent(new StorageEvent('storage', { key: 'nbot.apiBaseUrl' })); });
  await waitFor(() => expect(screen.getByRole('button', { name: '批准执行' })).toBeInTheDocument());
  expect(app.requests.some((item) => item.rawUrl.startsWith('https://s23-restore.example/'))).toBe(true);

  // 旧代在途响应晚到不得覆盖新代页面。
  const releaseOld = app.holdNextOrdinaryApprovalRead();
  app.emit({ type: 'code.attention.changed', timestamp: occurredAt,
    payload: { revision: '50', affectedIds: [], refetchAll: false, dataEpoch: 'epoch-2' } });
  await waitFor(() => expect(app.approvalReadCalls).toBeGreaterThan(0));
  app.reLogin({ sid: 'sid-epoch-4', dataEpoch: 'epoch-4', permissionGeneration: '1000003' });
  app.reconnect({ sid: 'sid-epoch-4', dataEpoch: 'epoch-4', permissionGeneration: '1000003' });
  await waitFor(() => expect(screen.getByRole('button', { name: '批准执行' })).toBeInTheDocument());
  await act(async () => {
    releaseOld({ items: [makeApproval({ status: 'approved', cardClass: 'history', commandText: '旧代迟到审批' })] });
  });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 60)); });
  expect(screen.getByRole('button', { name: '批准执行' })).toBeInTheDocument();
  expect(screen.queryByText('旧代迟到审批')).toBeNull();

  // 换号后旧主人原卡与结清记忆不进入新账号页面。
  app.logout();
  expect(await screen.findByRole('button', { name: /登录 NBot/ })).toBeInTheDocument();
  app.reLogin({ sid: 'sid-other', dataEpoch: 'epoch-other', permissionGeneration: '1000001', user: otherOwner });
  app.reconnect({ sid: 'sid-other', dataEpoch: 'epoch-other', permissionGeneration: '1000001' });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 60)); });
  expect(screen.queryByText(/node scripts\/s23-restored\.mjs/)).toBeNull();
});
