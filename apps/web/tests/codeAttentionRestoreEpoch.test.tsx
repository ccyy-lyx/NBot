/**
 * S23：恢复换代后同 UUID 原卡仍可打开处理（M2-BIZ-12/M2-ENG-12 第 1 次）。
 * 使用真实 AppContent/AuthProvider 与受控 HTTP/WS 契约，验证换代清理、原卡可开、旧帧拒绝与零自动写。
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useEffect } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { ErrorCode, type AuthResp, type CodeApprovalDto, type CodeAttentionEventDto, type CodeAttentionListDto, type CodeMessageDto,
  type CodeQuestionDto, type CodeRecoveryDto, type CodeSessionContext, type CodeSessionDto, type CodeSessionStateDto,
  type CodeWorkspaceStatusDto, type UserSummary, type WsEvent } from '@nbot/shared';
import { AppContent } from '../src/App';
import { AuthProvider, useAuth } from '../src/context/AuthContext';
import { setApiBaseUrl } from '../src/lib/api';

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
  authorization: string | null;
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
  let apiRef: ReturnType<typeof useAuth>['api'] | null = null;
  let tokenRef: string | null = null;
  const requests: RequestLog[] = [];
  const sourceRequests: Array<{ kind: 'approval' | 'question'; scope: 'ordinary' | 'exact'; url: string }> = [];
  const restoreRequests: Array<{ status: number; code: string | null; rawUrl: string }> = [];
  let holdApprovalRead: Promise<Response> | null = null;
  let holdApprovalReadRaw: Promise<Response> | null = null;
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
    const { emitWsEventForTest, setSession, logout, api, accessToken } = useAuth();
    useEffect(() => {
      dispatchWs = emitWsEventForTest;
      applySession = setSession;
      signOut = logout;
      apiRef = api;
      tokenRef = accessToken;
    }, [emitWsEventForTest, setSession, logout, api, accessToken]);
    return null;
  }

  class FakeWebSocket {
    static readonly OPEN = 1;
    static instances: FakeWebSocket[] = [];
    readyState = 0;
    onopen: ((event: Event) => void) | null = null;
    onmessage: ((event: MessageEvent) => void) | null = null;
    onclose: ((event: CloseEvent) => void) | null = null;
    onerror: ((event: Event) => void) | null = null;
    send(_data: string): void {}
    close(): void { this.readyState = 3; }
    constructor(public readonly url: string) {
      FakeWebSocket.instances.push(this);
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
    requests.push({ method, rawUrl, pathname: url.pathname, search: url.search,
      authorization: new Headers(init?.headers).get('Authorization') });
    const parseBody = () => JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;

    if (url.pathname === '/api/v1/auth/status') return ok({ hasOwner: true });
    if (url.pathname === '/api/v1/auth/me') {
      const meUser = activeUserId === otherOwner.id ? otherOwner : owner;
      return ok({ user: meUser, sid, dataEpoch, permissionGeneration });
    }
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
      if (holdApprovalReadRaw && sessionId && !sourceId) {
        approvalReadCalls += 1;
        const held = holdApprovalReadRaw;
        holdApprovalReadRaw = null;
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
    if (url.pathname === '/api/v1/backups/restore' && method === 'POST') {
      restoreRequests.push({ status: 422, code: ErrorCode.VALIDATION_ERROR, rawUrl });
      return fail({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Backup SHA-256 integrity mismatch before decryption',
        userMessage: '备份文件 SHA-256 校验不通过（可能已损坏或被篡改），已拒绝恢复且未改动本地数据',
      }, 422);
    }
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
    get restoreRequests() { return restoreRequests; },
    get context() { return { sid, dataEpoch, permissionGeneration }; },
    currentToken() { return tokenRef; },
    emit(event: WsEvent) { act(() => dispatchWs?.(event)); },
    async restoreBackup() {
      try {
        await apiRef!.restoreBackup({ objectKey: 's23-tampered-backup', confirmed: true }, tokenRef);
        return { status: 200, code: null as string | null };
      } catch (error) {
        const apiError = error as { status?: number; code?: string };
        return { status: apiError.status ?? 0, code: apiError.code ?? null };
      }
    },
    oldSocketOnMessage(index = 0) {
      return FakeWebSocket.instances[index]?.onmessage ?? null;
    },
    socketCount() { return FakeWebSocket.instances.length; },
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
    holdNextOrdinaryApprovalReadRaw() {
      let release!: (response: Response) => void;
      holdApprovalReadRaw = new Promise<Response>((resolve) => { release = resolve; });
      return (response: Response) => release(response);
    },
    forbidden403(message = '无访问权限') {
      return fail({ code: ErrorCode.FORBIDDEN, message: 'owner only', userMessage: message }, 403);
    },
    unauthorized401() {
      return fail({ code: ErrorCode.UNAUTHORIZED, message: 'expired', userMessage: '已过期' }, 401);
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

// S23：恢复预检在推进数据代前拒绝（422）时不误清旧代终态记忆，同代旧帧不能复活已结清事项。
it('keeps settled memory after product restore preflight rejection and rejects old frames in the observation window', async () => {
  const app = createHarness();
  app.reconnect();
  await openInbox();
  await settleApprovalThroughUi();
  await settleQuestionThroughUi();
  const before = { ...app.context };
  const writesBefore = app.attentionWrites.length;
  const result = await app.restoreBackup();
  expect(result).toEqual({ status: 422, code: ErrorCode.VALIDATION_ERROR });
  expect(app.restoreRequests).toHaveLength(1);
  expect(app.restoreRequests[0]!.rawUrl).toBe('/api/v1/backups/restore');
  expect(app.context).toEqual(before);

  app.reconnect();
  const readsBefore = app.sourceRequests.length;
  app.emit({ type: 'code.approval.requested', timestamp: occurredAt, payload: { approval: makeApproval() } });
  app.emit({ type: 'code.question.requested', timestamp: occurredAt, payload: makeQuestion() });
  app.emit({ type: 'code.approval.resolved', timestamp: occurredAt,
    payload: { approvalId: ids.approval, codeSessionId: ids.session, status: 'approved' } });
  app.emit({ type: 'code.question.answered', timestamp: occurredAt, payload: makeQuestion({ status: 'answered', cardClass: 'history' }) });
  await waitFor(() => expect(app.sourceRequests.length).toBeGreaterThan(readsBefore));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 80)); });
  expect(screen.queryByRole('button', { name: '批准执行' })).toBeNull();
  expect(screen.queryByRole('region', { name: '助手提问' })).toBeNull();
  expect(await screen.findByRole('article', { name: '历史审批（只读）' })).toBeInTheDocument();
  expect(await screen.findByRole('region', { name: '历史提问（只读）' })).toBeInTheDocument();
  expect(app.attentionWrites).toHaveLength(writesBefore);
  expect(app.visitsRequests).toBe(0);
  expect(app.batchRequests).toBe(0);
  expect(app.decisionRequests).toBe(1);
  expect(app.answerRequests).toBe(1);
});

// S23：原卡读取挂起期间换到无权身份，旧响应以真实 403 拒绝、旧连接迟到帧均不得进入新身份页面。
it('drops held old-identity original-card response and realtime frames after switching to unauthorized identity', async () => {
  const app = createHarness();
  app.reconnect();
  const dialog = await openInbox();
  fireEvent.click(await within(dialog).findByRole('button', { name: /^恢复审批/ }));
  await waitForWorkbenchReady();
  const oldSocket = app.oldSocketOnMessage(0);
  expect(oldSocket).toBeTypeOf('function');
  const releaseRaw = app.holdNextOrdinaryApprovalReadRaw();
  app.emit({ type: 'code.attention.changed', timestamp: occurredAt,
    payload: { revision: '77', affectedIds: [], refetchAll: false, dataEpoch: 'epoch-1' } });
  await waitFor(() => expect(app.approvalReadCalls).toBeGreaterThan(0));

  app.logout();
  expect(await screen.findByRole('button', { name: /登录 NBot/ })).toBeInTheDocument();
  app.reLogin({ sid: 'sid-unauth', dataEpoch: 'epoch-unauth', permissionGeneration: '1000001', user: otherOwner });
  app.reconnect({ sid: 'sid-unauth', dataEpoch: 'epoch-unauth', permissionGeneration: '1000001' });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 40)); });

  await act(async () => { releaseRaw(app.forbidden403('无访问权限')); });
  await act(async () => {
    oldSocket?.({ data: JSON.stringify({ type: 'code.approval.requested', timestamp: occurredAt,
      payload: { approval: makeApproval({ commandText: '无权迟到审批' }) } }) } as MessageEvent);
  });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 80)); });
  expect(screen.queryByText(/node scripts\/s23-restored\.mjs/)).toBeNull();
  expect(screen.queryByText('无权迟到审批')).toBeNull();
  expect(screen.queryByRole('button', { name: '批准执行' })).toBeNull();
  expect(screen.queryByRole('region', { name: '助手提问' })).toBeNull();
  expect(app.attentionWrites).toHaveLength(0);
  expect(app.visitsRequests).toBe(0);
  expect(app.batchRequests).toBe(0);
  expect(app.decisionRequests).toBe(0);
  expect(app.answerRequests).toBe(0);
});

interface DualRequestLog {
  service: 'A' | 'B' | 'unreachable';
  method: string;
  rawUrl: string;
  pathname: string;
  authorization: string | null;
}

interface DualServiceState {
  label: 'A' | 'B';
  base: string;
  user: UserSummary;
  sid: string;
  dataEpoch: string;
  permissionGeneration: string;
  token: string;
  approval: CodeApprovalDto;
  question: CodeQuestionDto;
  pendingEvents: CodeAttentionEventDto[];
  revision: bigint;
  requests: DualRequestLog[];
  decisionRequests: number;
  answerRequests: number;
  attentionWrites: number;
  visitsRequests: number;
  batchRequests: number;
  loginCalls: number;
  holds: Map<string, { promise: Promise<Response>; resolve: (response: Response) => void }>;
}

function createDualServiceHarness() {
  const baseA = 'http://svc-a.s23.test';
  const baseB = 'http://svc-b.s23.test';
  const unreachableBase = 'http://127.0.0.1:1';
  const tokenA = accessTokenFor('sid-svc-a', 'epoch-svc-a', owner);
  const tokenB = accessTokenFor('sid-svc-b', 'epoch-svc-b', owner);
  const makeService = (
    label: 'A' | 'B', base: string, sid: string, dataEpoch: string, permissionGeneration: string, token: string,
    approvalTitle: string, approvalCommand: string, questionTitle: string,
  ): DualServiceState => ({
    label, base, user: owner, sid, dataEpoch, permissionGeneration, token,
    approval: makeApproval({ id: ids.approval, commandText: approvalCommand, targetPath: `src/${label}-target.ts` }),
    question: makeQuestion({ id: ids.question, title: questionTitle }),
    pendingEvents: [
      { ...approvalEvent, title: approvalTitle },
      { ...questionEvent, title: questionTitle },
    ],
    revision: 20n,
    requests: [], decisionRequests: 0, answerRequests: 0, attentionWrites: 0, visitsRequests: 0, batchRequests: 0,
    loginCalls: 0, holds: new Map(),
  });
  const serviceA = makeService('A', baseA, 'sid-svc-a', 'epoch-svc-a', '2000001', tokenA,
    'A服务旧审批', 'A服务旧审批命令', 'A服务旧提问');
  const serviceB = makeService('B', baseB, 'sid-svc-b', 'epoch-svc-b', '2000002', tokenB,
    'B服务新审批', 'B服务新审批命令', 'B服务新提问');
  const unreachableRequests: DualRequestLog[] = [];
  const ok = (data: unknown, status = 200) => new Response(JSON.stringify({ ok: true, data }), {
    status, headers: { 'content-type': 'application/json' },
  });
  const fail = (body: { code: string; message: string; userMessage: string }, status: number) =>
    new Response(JSON.stringify({ ok: false, error: body }), {
      status, headers: { 'content-type': 'application/json' },
    });
  const counts = (service: DualServiceState) => ({
    unreadCount: service.pendingEvents.filter((item) => !item.readAt).length,
    pendingCount: service.pendingEvents.length,
    ignoredPendingCount: 0,
  });
  const listDto = (service: DualServiceState, sessionId: string | null): CodeAttentionListDto => ({
    revision: String(service.revision), quiet: false, counts: counts(service),
    pending: service.pendingEvents.filter((item) => !sessionId || item.sessionId === sessionId),
    recent: [], ignored: [], nextCursor: null,
  });
  const touch = (service: DualServiceState) => {
    service.revision += 1n;
    return String(service.revision);
  };
  const settleApproval = (service: DualServiceState) => {
    service.approval = { ...service.approval, status: 'approved', cardClass: 'history', decidedAt: occurredAt };
    service.pendingEvents = service.pendingEvents.filter((item) => item.id !== approvalEvent.id);
    touch(service);
  };
  const settleQuestion = (service: DualServiceState) => {
    service.question = { ...service.question, status: 'answered', cardClass: 'history' };
    service.pendingEvents = service.pendingEvents.filter((item) => item.id !== questionEvent.id);
    touch(service);
  };

  class DualSocket {
    static instances: DualSocket[] = [];
    readyState = 0;
    onopen: ((event: Event) => void) | null = null;
    onmessage: ((event: MessageEvent) => void) | null = null;
    onclose: ((event: CloseEvent) => void) | null = null;
    onerror: ((event: Event) => void) | null = null;
    sent: string[] = [];
    authFrame: Record<string, unknown> | null = null;
    closedWith: number | null = null;
    constructor(public readonly url: string) {
      DualSocket.instances.push(this);
      queueMicrotask(() => {
        if (this.readyState !== 0) return;
        this.readyState = 1;
        this.onopen?.(new Event('open'));
      });
    }
    send(data: string): void {
      this.sent.push(data);
      try {
        const parsed = JSON.parse(data) as Record<string, unknown>;
        if (parsed.type === 'auth') this.authFrame = parsed;
      } catch { /* ignore */ }
    }
    close(code = 1000): void {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.closedWith = code;
      const handler = this.onclose;
      this.onclose = null;
      handler?.({ code, reason: '' } as CloseEvent);
    }
    serverSend(frame: unknown): void {
      this.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent);
    }
  }

  vi.stubGlobal('WebSocket', DualSocket);
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const rawUrl = String(input);
    const url = new URL(rawUrl);
    const method = (init?.method ?? 'GET').toUpperCase();
    const authorization = new Headers(init?.headers).get('Authorization');
    if (rawUrl.startsWith(unreachableBase)) {
      unreachableRequests.push({ service: 'unreachable', method, rawUrl, pathname: url.pathname, authorization });
      throw new TypeError('Failed to fetch');
    }
    const service = rawUrl.startsWith(baseA) ? serviceA : rawUrl.startsWith(baseB) ? serviceB : null;
    if (!service) throw new TypeError(`Unexpected service URL: ${rawUrl}`);
    service.requests.push({ service: service.label, method, rawUrl, pathname: url.pathname, authorization });
    const parseBody = () => JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    const holdKey = `${method} ${url.pathname}`;
    if (service.holds.has(holdKey)) {
      const hold = service.holds.get(holdKey)!;
      service.holds.delete(holdKey);
      return hold.promise;
    }
    if (url.pathname === '/api/v1/auth/status') return ok({ hasOwner: true });
    if (url.pathname === '/api/v1/auth/login' && method === 'POST') {
      service.loginCalls += 1;
      return ok(sessionFor(service.sid, service.dataEpoch, service.user));
    }
    if (url.pathname === '/api/v1/auth/me') {
      if (authorization !== `Bearer ${service.token}`) {
        return fail({ code: ErrorCode.UNAUTHORIZED, message: 'unauthorized', userMessage: '登录状态已失效' }, 401);
      }
      return ok({ user: service.user, sid: service.sid, dataEpoch: service.dataEpoch,
        permissionGeneration: service.permissionGeneration });
    }
    if (authorization !== `Bearer ${service.token}`) {
      return fail({ code: ErrorCode.FORBIDDEN, message: 'owner only', userMessage: '无访问权限' }, 403);
    }
    if (url.pathname === '/api/v1/code/attention/counts') {
      return ok({ revision: String(service.revision), quiet: false, counts: counts(service),
        dataEpoch: service.dataEpoch, permissionGeneration: service.permissionGeneration });
    }
    if (url.pathname === '/api/v1/code/attention' && method === 'GET') {
      const sessionId = url.searchParams.get('sessionId');
      return ok({ ...listDto(service, sessionId), dataEpoch: service.dataEpoch,
        permissionGeneration: service.permissionGeneration });
    }
    if (url.pathname === '/api/v1/code/attention/events' && method === 'PATCH') {
      service.attentionWrites += 1;
      const body = parseBody();
      const eventIds = Array.isArray(body.ids) ? body.ids.filter((id): id is string => typeof id === 'string') : [];
      if (body.action === 'read') {
        service.pendingEvents = service.pendingEvents.map((item) => eventIds.includes(item.id) && !item.readAt
          ? { ...item, readAt: occurredAt } : item);
      }
      return ok({ revision: touch(service), changedIds: eventIds, counts: counts(service),
        dataEpoch: service.dataEpoch, permissionGeneration: service.permissionGeneration });
    }
    if (/^\/api\/v1\/code\/attention\/events\/[^/]+\/read$/.test(url.pathname) && method === 'PATCH') {
      service.attentionWrites += 1;
      return ok({ revision: touch(service), changedIds: [decodeURIComponent(url.pathname.split('/').at(-2) ?? '')],
        counts: counts(service), dataEpoch: service.dataEpoch, permissionGeneration: service.permissionGeneration });
    }
    if (url.pathname.startsWith('/api/v1/code/attention/visits')) {
      if (url.pathname.endsWith('/visits/read') || url.pathname.endsWith('/batches/accept') || url.pathname.endsWith('/k-chunks')) {
        service.batchRequests += 1;
      } else {
        service.visitsRequests += 1;
      }
      return fail({ code: 'ATTENTION_VISIT_INVALID', message: 'S23 不应发起访问写', userMessage: 'S23 不应发起访问写' }, 422);
    }
    if (url.pathname === '/api/v1/code/approvals' && method === 'GET') {
      const sessionId = url.searchParams.get('sessionId');
      const sourceId = url.searchParams.get('sourceId');
      const status = url.searchParams.get('status');
      return ok({ items: service.approval.codeSessionId === (sessionId ?? service.approval.codeSessionId) &&
        (!sourceId || service.approval.id === sourceId) && (!status || service.approval.status === status)
        ? [service.approval] : [] });
    }
    if (url.pathname === `/api/v1/code/approvals/${ids.approval}/decision` && method === 'POST') {
      service.decisionRequests += 1;
      parseBody();
      if (service.approval.status === 'pending') settleApproval(service);
      return ok({ approvalId: ids.approval, status: 'approved', decidedAt: occurredAt });
    }
    if (url.pathname === `/api/v1/code/sessions/${ids.session}/questions` && method === 'GET') {
      const sourceId = url.searchParams.get('sourceId');
      const status = url.searchParams.get('status');
      return ok({ items: (!sourceId || service.question.id === sourceId) &&
        (!status || service.question.status === status) ? [service.question] : [] });
    }
    if (url.pathname === `/api/v1/code/questions/${ids.question}/answer` && method === 'POST') {
      service.answerRequests += 1;
      parseBody();
      if (service.question.status === 'pending') settleQuestion(service);
      return ok(service.question);
    }
    if (url.pathname === `/api/v1/code/sessions/${ids.session}/state`) {
      return ok(makeState(service.approval, service.question));
    }
    if (url.pathname === `/api/v1/code/sessions/${ids.session}/context`) return ok(makeContext());
    if (url.pathname === `/api/v1/code/sessions/${ids.session}/recovery`) return ok(makeRecovery());
    if (url.pathname === `/api/v1/code/sessions/${ids.session}/events`) return ok({ items: [], lastSeq: 0, hasMore: false });
    if (url.pathname === `/api/v1/code/sessions/${ids.session}/messages` && method === 'GET') {
      const message: CodeMessageDto = {
        id: ids.initialMessage, codeSessionId: ids.session, senderType: 'owner', workflowSkill: 'auto',
        workflowMode: 'nbot', content: 'S23 双服务消息', events: [], attachments: [], clientMsgId: null, createdAt: occurredAt,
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
        lastSeenAt: occurredAt, agents, pendingApprovalsCount: service.approval.status === 'pending' ? 1 : 0,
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

  const session = sessionFor('sid-svc-a', 'epoch-svc-a', owner);
  setApiBaseUrl(baseA);
  window.localStorage.setItem('nbot.auth.session', JSON.stringify({ ...session, apiBase: baseA }));
  render(
    <AuthProvider initialSession={session} disableAutoWs={false}>
      <AppContent initialPath="/chat" />
    </AuthProvider>,
  );

  const waitSocket = (serviceBase: string) => waitFor(() => {
    const socket = DualSocket.instances.find((item) => item.url === `${serviceBase.replace(/^http/, 'ws')}/ws/client`);
    expect(socket).toBeTruthy();
    expect(socket!.authFrame).toBeTruthy();
    return socket!;
  });
  const holdNext = (service: DualServiceState, method: string, pathname: string) => {
    let resolve!: (response: Response) => void;
    const promise = new Promise<Response>((res) => { resolve = res; });
    service.holds.set(`${method} ${pathname}`, { promise, resolve });
    return (response: Response) => resolve(response);
  };
  return {
    serviceA, serviceB, unreachableBase, unreachableRequests, DualSocket,
    tokenA, tokenB,
    waitSocket,
    holdNext,
    forbidden403: (message = '无访问权限') =>
      fail({ code: ErrorCode.FORBIDDEN, message: 'owner only', userMessage: message }, 403),
    unauthorized401: () =>
      fail({ code: ErrorCode.UNAUTHORIZED, message: 'expired', userMessage: '已过期' }, 401),
    ok,
    fail,
    requests: () => [...serviceA.requests, ...serviceB.requests],
  };
}

// S23：双服务真实隔离——旧服务仍在线而新服务未确认、目标不可达、新服务确认后；旧帧/旧回执/旧凭据不跨服务回流。
it('isolates old service connections, late frames, HTTP receipts and credentials across storage and same-page switches', async () => {
  const app = createDualServiceHarness();
  const { serviceA, serviceB } = app;

  // 1) 服务 A 在线：确认握手、打开收件箱并真实结清 A 审批（留下同 UUID 旧结清记忆）。
  const socketA = await app.waitSocket(serviceA.base);
  expect(socketA.authFrame).toEqual({ type: 'auth', token: app.tokenA, attentionProtocol: 1 });
  act(() => {
    socketA.serverSend({ type: 'ws.connected', timestamp: occurredAt,
      payload: { userId: owner.id, role: owner.role, sid: serviceA.sid, dataEpoch: serviceA.dataEpoch,
        permissionGeneration: serviceA.permissionGeneration } });
  });
  await openInbox();
  await openPendingFromInbox(/^A服务旧审批/);
  await waitForWorkbenchReady();
  fireEvent.click(await screen.findByRole('button', { name: '批准执行' }));
  await screen.findByRole('article', { name: '历史审批（只读）' });
  expect(serviceA.decisionRequests).toBe(1);
  expect(serviceA.approval.status).toBe('approved');
  expect(await screen.findByRole('article', { name: '历史审批（只读）' })).toBeInTheDocument();
  const oldSocketHandler = socketA.onmessage;
  expect(oldSocketHandler).toBeTypeOf('function');

  // 在切换前挂起旧服务的 HTTP 回执（旧计数 401 与旧原卡 200），并准备旧服务迟到帧。
  const releaseOldCounts = app.holdNext(serviceA, 'GET', '/api/v1/code/attention/counts');
  const releaseOldApprovals = app.holdNext(serviceA, 'GET', '/api/v1/code/approvals');
  const beforeSwitchARequests = serviceA.requests.length;
  act(() => {
    socketA.serverSend({ type: 'code.attention.changed', timestamp: occurredAt,
      payload: { revision: '88', affectedIds: [], refetchAll: true, dataEpoch: serviceA.dataEpoch } });
  });
  await waitFor(() => {
    expect(serviceA.requests.some((item) => item.pathname === '/api/v1/code/attention/counts' &&
      item.rawUrl.includes('/code/attention/counts'))).toBe(true);
    expect(serviceA.requests.length).toBeGreaterThanOrEqual(beforeSwitchARequests + 2);
  });

  // 2) 跨标签 storage 事件切到服务 B（旧服务 A 仍在线、新服务 B 尚未确认）：同步停旧连接并清旧会话。
  window.localStorage.setItem('nbot.apiBaseUrl', serviceB.base);
  act(() => { window.dispatchEvent(new StorageEvent('storage', { key: 'nbot.apiBaseUrl' })); });
  expect(await screen.findByRole('button', { name: /登录 NBot/ })).toBeInTheDocument();
  expect(screen.queryByText('A服务旧审批命令')).toBeNull();
  expect(screen.queryByText('A服务旧提问')).toBeNull();
  expect(socketA.closedWith).toBe(1000);
  expect(socketA.readyState).toBe(3);
  const aRequestsAfterSwitch = serviceA.requests.length;
  // 旧服务迟到原卡/结清/失效帧（含缺代际字段）与旧 socket 回调到达，均不得回流。
  act(() => {
    socketA.serverSend({ type: 'code.approval.requested', timestamp: occurredAt,
      payload: { approval: makeApproval({ commandText: 'A迟到审批', targetPath: 'src/A-late.ts' }) } });
    oldSocketHandler?.({ data: JSON.stringify({ type: 'code.approval.requested', timestamp: occurredAt,
      payload: { approval: makeApproval({ commandText: 'A迟到审批', targetPath: 'src/A-late.ts' }) } }) } as MessageEvent);
    oldSocketHandler?.({ data: JSON.stringify({ type: 'code.question.requested', timestamp: occurredAt,
      payload: makeQuestion({ title: 'A迟到提问' }) }) } as MessageEvent);
    oldSocketHandler?.({ data: JSON.stringify({ type: 'code.approval.resolved', timestamp: occurredAt,
      payload: { approvalId: ids.approval, codeSessionId: ids.session, status: 'approved' } }) } as MessageEvent);
    oldSocketHandler?.({ data: JSON.stringify({ type: 'code.attention.changed', timestamp: occurredAt,
      payload: { revision: '999999', affectedIds: [], refetchAll: true } }) } as MessageEvent);
  });
  await waitFor(() => expect(serviceB.requests.some((item) => item.pathname === '/api/v1/auth/status')).toBe(true));
  expect(serviceB.requests.every((item) => item.authorization === null)).toBe(true);
  expect(window.localStorage.getItem('nbot.auth.session')).toBeNull();
  // 旧服务 HTTP 回执（401 与旧 200 原卡）到达时不得触发续期/登出/旧内容回流。
  await act(async () => { releaseOldCounts(app.unauthorized401()); });
  await act(async () => { releaseOldApprovals(app.ok({ items: [makeApproval({ commandText: 'A旧回执审批' })] })); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 80)); });
  expect(screen.queryByText('A迟到审批')).toBeNull();
  expect(screen.queryByText('A迟到提问')).toBeNull();
  expect(screen.queryByText('A旧回执审批')).toBeNull();
  expect(screen.queryByText('A服务旧审批命令')).toBeNull();
  expect(serviceA.requests.length).toBe(aRequestsAfterSwitch);
  expect(await screen.findByRole('button', { name: /登录 NBot/ })).toBeInTheDocument();

  // 3) 同页通过登录页地址表单切到不可达目标：旧归属失效、登录失败且旧凭据不随新地址发送。
  const urlInput = screen.getByLabelText('云端中枢地址');
  fireEvent.change(urlInput, { target: { value: app.unreachableBase } });
  fireEvent.click(screen.getByRole('button', { name: '应用地址' }));
  await waitFor(() => expect(app.unreachableRequests.some((item) => item.pathname === '/api/v1/auth/status')).toBe(true));
  expect(app.unreachableRequests.every((item) => item.authorization === null)).toBe(true);
  fireEvent.change(screen.getByPlaceholderText('例如：owner'), { target: { value: 'owner' } });
  fireEvent.change(screen.getByPlaceholderText('输入密码'), { target: { value: 'S23-Pass-123' } });
  fireEvent.click(screen.getByRole('button', { name: '登录 NBot' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('网络不太顺畅，请稍后再试');
  expect(app.unreachableRequests.some((item) => item.pathname === '/api/v1/auth/login' &&
    item.authorization === null)).toBe(true);
  expect(screen.queryByText('A迟到审批')).toBeNull();
  expect(screen.queryByText('A服务旧审批命令')).toBeNull();

  // 4) 跨标签切回可达的新服务 B 并用 B 自己的凭据登录；确认前拒收业务帧，确认后合法待办与事件正常呈现。
  window.localStorage.setItem('nbot.apiBaseUrl', serviceB.base);
  act(() => { window.dispatchEvent(new StorageEvent('storage', { key: 'nbot.apiBaseUrl' })); });
  await waitFor(() => expect((screen.getByLabelText('云端中枢地址') as HTMLInputElement).value).toBe(serviceB.base));
  fireEvent.click(screen.getByRole('button', { name: '登录 NBot' }));
  await waitFor(() => expect(serviceB.loginCalls).toBe(1));
  const socketB = await app.waitSocket(serviceB.base);
  expect(socketB.authFrame).toEqual({ type: 'auth', token: app.tokenB, attentionProtocol: 1 });
  expect(serviceB.requests.some((item) => item.pathname === '/api/v1/auth/me' &&
    item.authorization === `Bearer ${app.tokenB}`)).toBe(true);
  expect(serviceB.requests.some((item) => item.authorization === `Bearer ${app.tokenA}`)).toBe(false);
  const loginAndConfirmRequests = serviceB.requests.length;
  // 新服务尚未以 ws.connected 确认会话前，业务帧（含缺代际原卡帧）不得进入页面。
  act(() => {
    socketB.serverSend({ type: 'code.approval.requested', timestamp: occurredAt,
      payload: { approval: makeApproval({ commandText: 'B未确认审批', targetPath: 'src/B-unconfirmed.ts' }) } });
  });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 40)); });
  expect(screen.queryByText('B未确认审批')).toBeNull();
  expect(serviceB.decisionRequests).toBe(0);
  // 新服务以自己的 ws.connected 确认当前会话。
  act(() => {
    socketB.serverSend({ type: 'ws.connected', timestamp: occurredAt,
      payload: { userId: owner.id, role: owner.role, sid: serviceB.sid, dataEpoch: serviceB.dataEpoch,
        permissionGeneration: serviceB.permissionGeneration } });
  });
  const dialogB = await openInbox();
  expect(await within(dialogB).findByRole('button', { name: /B服务新审批/ })).toBeInTheDocument();
  expect(within(dialogB).getByRole('button', { name: /B服务新提问/ })).toBeInTheDocument();
  expect(within(dialogB).queryByText(/A服务/)).toBeNull();
  expect(within(dialogB).getByText('2 条待处理')).toBeInTheDocument();
  // 旧服务 B 确认前的迟到帧不再显示；旧服务 A 的旧结清记忆未过滤同 UUID 的 B 待办。
  expect(screen.queryByText('B未确认审批')).toBeNull();

  // 新服务确认后的合法实时事件正常呈现。
  const newEvent: CodeAttentionEventDto = {
    id: '10000000-0000-4000-8000-000000000099', sessionId: ids.session, kind: 'approval',
    title: 'B服务新到审批', sourceId: ids.approval, occurredAt, readAt: null, ignoredAt: null,
  };
  serviceB.pendingEvents = [...serviceB.pendingEvents, newEvent];
  serviceB.revision += 1n;
  act(() => {
    socketB.serverSend({ type: 'code.attention.changed', timestamp: occurredAt,
      payload: { revision: String(serviceB.revision), affectedIds: [], refetchAll: true,
        dataEpoch: serviceB.dataEpoch, permissionGeneration: serviceB.permissionGeneration } });
  });
  expect(await within(dialogB).findByRole('button', { name: /B服务新到审批/ })).toBeInTheDocument();

  // 5) 新代写只落到合法当前归属 B；旧 A 保持原状，零访问/批次写。
  fireEvent.click(within(dialogB).getByRole('button', { name: /B服务新审批/ }));
  await waitForWorkbenchReady();
  fireEvent.click(await screen.findByRole('button', { name: '批准执行' }));
  await screen.findByRole('article', { name: '历史审批（只读）' });
  expect(serviceB.decisionRequests).toBe(1);
  expect(serviceA.decisionRequests).toBe(1);
  expect(serviceB.approval.status).toBe('approved');
  await openPendingFromInbox(/^B服务新提问/);
  await answerPendingQuestionThroughUi();
  expect(serviceB.answerRequests).toBe(1);
  expect(serviceA.answerRequests).toBe(0);
  const decisionRequest = serviceB.requests.find((item) => item.pathname.endsWith('/decision') && item.method === 'POST');
  expect(decisionRequest?.rawUrl.startsWith(serviceB.base)).toBe(true);
  expect(decisionRequest?.authorization).toBe(`Bearer ${app.tokenB}`);
  expect(serviceA.requests.length).toBe(aRequestsAfterSwitch);
  expect(serviceA.requests.every((item) => item.authorization !== `Bearer ${app.tokenB}`)).toBe(true);
  expect(serviceB.requests.every((item) => item.authorization !== `Bearer ${app.tokenA}`)).toBe(true);
  expect(serviceA.visitsRequests).toBe(0);
  expect(serviceA.batchRequests).toBe(0);
  expect(serviceB.visitsRequests).toBe(0);
  expect(serviceB.batchRequests).toBe(0);
  expect(serviceB.requests.length).toBeGreaterThan(loginAndConfirmRequests);
  // 新服务确认后旧服务迟到帧仍不得回流。
  act(() => {
    oldSocketHandler?.({ data: JSON.stringify({ type: 'code.approval.requested', timestamp: occurredAt,
      payload: { approval: makeApproval({ commandText: 'A确认后迟到审批' }) } }) } as MessageEvent);
  });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 60)); });
  expect(screen.queryByText('A确认后迟到审批')).toBeNull();
  expect(screen.queryByText('A服务旧审批命令')).toBeNull();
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

  // 旧代在途响应晚到不得覆盖新代页面。
  app.restorePending();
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

  // 服务地址变化：同步停用旧会话/连接并清缓存，旧服务凭据不得发往新地址；新服务需以自身凭据确认会话。
  app.restorePending();
  const oldToken = app.currentToken();
  window.localStorage.setItem('nbot.apiBaseUrl', 'https://s23-restore.example');
  act(() => { window.dispatchEvent(new StorageEvent('storage', { key: 'nbot.apiBaseUrl' })); });
  expect(await screen.findByRole('button', { name: /登录 NBot/ })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '批准执行' })).toBeNull();
  await waitFor(() => expect(app.requests.some((item) => item.rawUrl.startsWith('https://s23-restore.example/'))).toBe(true));
  const newBaseRequests = app.requests.filter((item) => item.rawUrl.startsWith('https://s23-restore.example/'));
  expect(newBaseRequests.every((item) => item.authorization === null)).toBe(true);
  expect(newBaseRequests.some((item) => item.authorization === `Bearer ${oldToken}`)).toBe(false);
  expect(window.localStorage.getItem('nbot.auth.session')).toBeNull();

  // 换号后旧主人原卡与结清记忆不进入新账号页面。
  app.logout();
  expect(await screen.findByRole('button', { name: /登录 NBot/ })).toBeInTheDocument();
  app.reLogin({ sid: 'sid-other', dataEpoch: 'epoch-other', permissionGeneration: '1000001', user: otherOwner });
  app.reconnect({ sid: 'sid-other', dataEpoch: 'epoch-other', permissionGeneration: '1000001' });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 60)); });
  expect(screen.queryByText(/node scripts\/s23-restored\.mjs/)).toBeNull();
});
