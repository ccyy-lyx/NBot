import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import type {
  CodeAttachmentMetaDto, CodeQueuedSendDto, CodeSendMessageReq, CodeSessionContext, CodeSessionDto,
  ContextDeliveryDto, ContextExclusionUpdate, UserSummary, WorkflowItemId, WsEvent,
} from '@nbot/shared';
import { AppContent } from '../src/App';
import { AuthProvider, useAuth } from '../src/context/AuthContext';
import { getApiBaseGeneration, getApiBaseUrl } from '../src/lib/api';

const envelopeOf = (auth: { user: UserSummary; accessToken: string; refreshToken: string }) => ({
  kind: 'login' as const,
  auth,
  origin: { apiBase: getApiBaseUrl(), serviceGeneration: getApiBaseGeneration() },
});


const __fakeIdbStores: Record<string, Map<unknown, unknown>> = {
  meta: new Map(), sessions: new Map(), tombstones: new Map(),
};
function __resetFakeIdb() {
  for (const store of Object.values(__fakeIdbStores)) store.clear();
}
function __installFakeIdb() {
  const db = {
    objectStoreNames: { contains: (name: string) => name in __fakeIdbStores },
    createObjectStore: (name: string) => {
      if (!(name in __fakeIdbStores)) __fakeIdbStores[name] = new Map();
      return {};
    },
    close: () => undefined,
    transaction: (storeNames: string[], mode: string) => {
      const tx: {
        oncomplete: (() => void) | null; onabort: (() => void) | null; onerror: (() => void) | null;
      } = { oncomplete: null, onabort: null, onerror: null };
      const draft: Record<string, Map<unknown, unknown>> = {};
      for (const name of storeNames) draft[name] = new Map(__fakeIdbStores[name] ?? []);
      let pending = 0;
      let settled = false;
      const maybeDone = () => {
        if (pending === 0 && !settled) {
          queueMicrotask(() => {
            if (pending === 0 && !settled) {
              settled = true;
              if (mode === 'readwrite') {
                for (const name of storeNames) __fakeIdbStores[name] = new Map(draft[name]!);
              }
              tx.oncomplete?.();
            }
          });
        }
      };
      const makeReq = (run: () => unknown) => {
        const req: {
          result: unknown; error: unknown; onsuccess: (() => void) | null; onerror: (() => void) | null;
        } = { result: undefined, error: null, onsuccess: null, onerror: null };
        pending += 1;
        queueMicrotask(() => {
          try {
            req.result = run();
            req.onsuccess?.();
          } catch (error) {
            req.error = error;
            req.onerror?.();
            settled = true;
            tx.onabort?.();
            return;
          }
          pending -= 1;
          maybeDone();
        });
        return req;
      };
      return Object.assign(tx, {
        abort: () => {
          if (!settled) {
            settled = true;
            tx.onabort?.();
          }
        },
        objectStore: (name: string) => ({
          get: (key: unknown) => makeReq(() => draft[name]?.get(key)),
          put: (value: Record<string, unknown>) => makeReq(() => {
            const key = 'key' in value ? value.key : value.id;
            draft[name]!.set(key, value);
            return key;
          }),
          delete: (key: unknown) => makeReq(() => {
            draft[name]?.delete(key);
            return undefined;
          }),
        }),
      });
    },
  };
  vi.stubGlobal('indexedDB', {
    open: () => {
      const req: {
        result: unknown; error: unknown; onsuccess: (() => void) | null; onerror: (() => void) | null;
        onupgradeneeded: (() => void) | null; onblocked: (() => void) | null;
      } = { result: null, error: null, onsuccess: null, onerror: null, onupgradeneeded: null, onblocked: null };
      queueMicrotask(() => {
        req.result = db;
        req.onsuccess?.();
      });
      return req;
    },
  });
}
beforeEach(() => {
  __resetFakeIdb();
  __installFakeIdb();
});



const now = '2026-12-14T01:15:00.000Z';
const skillId = 'builtin.skill:wf-review';
const hintId = 'project.hint:claude';
const sessions = ['甲', '乙'].map((name, index): CodeSessionDto => ({
  id: `context-${index + 1}`, projectId: 'context-project', projectName: '规则测试工作区',
  agentId: 'claude', title: `规则会话${name}`, status: index ? 'idle' : 'running',
  activeWorkflowSkill: 'wf-review', externalSessionRef: null, createdAt: now, updatedAt: now,
}));
const [first, second] = sessions;
const owner: UserSummary = { id: 'owner', username: 'owner', displayName: '主人', role: 'owner', status: 'active', avatarColor: 'slate' };
const family: UserSummary = { ...owner, id: 'family', username: 'family', displayName: '家人', role: 'family' };
const mockAuth = (user = owner) => ({
  user,
  accessToken: `test-${user.id}`,
  refreshToken: `refresh-${user.id}`,
  expiresIn: 3600,
  apiBase: '',
  loginInstanceId: `login-${user.id}`,
  credentialRevision: 1,
  sid: null,
  dataEpoch: null,
});

function context(session: CodeSessionDto, scopeKey: string): CodeSessionContext {
  const addons = [
    { id: skillId, label: 'wf-review', available: true, relativePath: null, read: null },
    { id: hintId, label: 'CLAUDE.md', available: true, relativePath: 'CLAUDE.md', read: null },
  ] as const;
  return {
    sessionId: session.id, scopeKey, source: 'cache', workdirKind: 'project', workerState: 'online',
    addons: [...addons], prefs: { revision: '0', sessionExcludedIds: [] }, latestDelivery: null, failure: null,
    snapshot: {
      lastScannedAt: now, coverage: 'complete', addons: [...addons], checked: ['CLAUDE.md'], skipped: [], relations: [],
      files: [{ id: 'rule:CLAUDE.md', relativePath: 'CLAUDE.md', fileMtime: now, sizeBytes: 20,
        read: { lastReadAt: now, purpose: 'scan' }, externalReadAt: null, scope: 'project' }],
    },
  };
}

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(status < 400 ? { ok: true, data } : { ok: false, error: data }), { status });
}

function failure(status: number, code: string, userMessage = '请求暂未完成') {
  return json({ code, message: code, userMessage }, status);
}

class FakeWebSocket {
  readyState = 0;
  onopen?: (event: Event) => void;

  constructor() {
    queueMicrotask(() => {
      if (this.readyState !== 0) return;
      this.readyState = 1;
      this.onopen?.(new Event('open'));
    });
  }

  send() { return undefined; }
  close() { this.readyState = 3; }
}

type RequestRecord = { sessionId: string; method: string; resource: string; body?: unknown };

function setup(initialUser = owner, initialPath = '/code') {
  const records: RequestRecord[] = [];
  const bySession = new Map([[first.id, context(first, 'a'.repeat(64))], [second.id, context(second, 'b'.repeat(64))]]);
  const deliveries = new Map<string, ContextDeliveryDto>();
  const sessionRows = sessions.map((session) => ({ ...session }));
  const queue: CodeQueuedSendDto[] = [];
  const controls: {
    nextQueueState: ContextDeliveryDto['state'];
    deleteAllowed: boolean;
    override?: (record: RequestRecord) => Response | Promise<Response> | undefined;
  } = { nextQueueState: 'pending', deleteAllowed: true };
  let user = initialUser;
  let notify!: (event: WsEvent) => void;
  let setUser!: (next: UserSummary) => Promise<boolean>;

  function Bridge() {
    const { emitWsEventForTest, setSession } = useAuth();
    notify = emitWsEventForTest;
    setUser = (next) => { user = next; return setSession(envelopeOf(mockAuth(next))); };
    return null;
  }

  function recordDelivery(sessionId: string, clientMsgId: string, state: ContextDeliveryDto['state'], ids: WorkflowItemId[]) {
    const result: ContextDeliveryDto = {
      clientMsgId, state, effectiveExcludedIds: ids, includedIds: [], deliveredAt: state === 'delivered' ? now : null,
      reason: state === 'blocked' ? 'CONTEXT_EXCLUSION_UNSUPPORTED' : null,
    };
    deliveries.set(clientMsgId, result);
    bySession.get(sessionId)!.latestDelivery = result;
    const queued = queue.find((item) => item.clientMsgId === clientMsgId);
    if (queued) queued.contextDelivery = result;
    return result;
  }

  vi.stubGlobal('WebSocket', FakeWebSocket);
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(String(input), 'http://localhost');
    const method = init?.method ?? 'GET';
    if (url.pathname === '/api/v1/auth/me') return json({ user });
    if (url.pathname === '/api/v1/code/status') {
      return json({ online: true, nodeId: 'local-node', projects: [{ id: first.projectId, name: first.projectName,
        workerNodeId: 'local-node', absPath: 'D:/fixture', activeSessionCount: 1 }], agents: {} });
    }
    if (url.pathname === '/api/v1/code/sessions') return json({ items: url.search ? [] : sessionRows });
    const [, sessionId, resource] = /^\/api\/v1\/code\/sessions\/([^/]+)\/(.+)$/.exec(url.pathname) ?? [];
    const data = sessionId ? bySession.get(sessionId) : undefined;
    if (!data) return json({ items: [] });
    const record = { sessionId, resource, method, body: init?.body ? JSON.parse(String(init.body)) : undefined };
    records.push(record);
    const override = controls.override?.(record);
    if (override) return override;
    if (resource === 'context') return json(data);
    if (resource === 'context/scan') return json({ ...data, source: 'fresh' });
    if (resource === 'context/exclusions') {
      const body = record.body as ContextExclusionUpdate;
      if (body.scopeKey !== data.scopeKey) return failure(409, 'CONTEXT_SCOPE_CHANGED');
      if (body.expectedRevision !== data.prefs.revision) return failure(409, 'CONTEXT_PREFS_STALE');
      data.prefs = { revision: String(BigInt(data.prefs.revision) + 1n), sessionExcludedIds: body.sessionExcludedIds };
      return json(data.prefs);
    }
    if (resource.startsWith('context/deliveries/')) {
      const delivery = deliveries.get(decodeURIComponent(resource.split('/').at(-1)!));
      return delivery ? json(delivery) : failure(404, 'NOT_FOUND');
    }
    if (resource === 'state') return json({ session: sessionRows.find((session) => session.id === sessionId) });
    if (resource === 'send-queue' && method === 'GET') return json({ items: queue.filter((item) => item.sessionId === sessionId) });
    if (resource.startsWith('send-queue/') && method === 'DELETE') {
      const itemId = decodeURIComponent(resource.slice('send-queue/'.length));
      const index = queue.findIndex((item) => item.id === itemId);
      const item = queue[index];
      if (!item) return json({ deleted: false, status: 'not_found' });
      if (!controls.deleteAllowed) item.status = 'sending';
      if (item.status === 'sending') return json({ deleted: false, status: 'sending' });
      recordDelivery(sessionId, item.clientMsgId, 'cancelled', item.contextDelivery?.effectiveExcludedIds ?? []);
      queue.splice(index, 1);
      return json({ deleted: true, status: 'deleted', deletedId: item.id });
    }
    if (method === 'POST' && ['send-queue', 'messages'].includes(resource)) {
      const body = record.body as CodeSendMessageReq;
      const ids = [...new Set([...(body.contextExclusion?.onceExcludedIds ?? []), ...data.prefs.sessionExcludedIds])];
      const contextDelivery = ids.length ? recordDelivery(sessionId, body.clientMsgId, resource === 'send-queue' ? controls.nextQueueState : 'pending', ids) : undefined;
      if (resource === 'send-queue') {
        const item: CodeQueuedSendDto = {
          id: `queue-${body.clientMsgId}`, sessionId, clientMsgId: body.clientMsgId, content: body.content,
          workflowSkill: body.workflowSkill ?? 'wf-review', attachments: body.attachments ?? [], status: 'queued',
          position: queue.length + 1, error: null, attempts: 0, createdAt: now, contextDelivery,
        };
        queue.push(item);
        return json(item, 201);
      }
      return json({ concurrentWarningCount: 1, contextDelivery, message: {
        id: `message-${body.clientMsgId}`, codeSessionId: sessionId, clientMsgId: body.clientMsgId,
        senderType: 'owner', content: body.content, workflowSkill: body.workflowSkill, contextDelivery, events: [], createdAt: now,
      } }, 201);
    }
    return json({ items: [] });
  });
  render(<AuthProvider initialSession={mockAuth(initialUser)}><Bridge /><AppContent initialPath={initialPath} /></AuthProvider>);

  return {
    records, bySession, queue, controls,
    async switchUser(next: UserSummary) { await act(async () => { await setUser(next); }); },
    publish(sessionId: string, change: 'scanned' | 'prefs' | 'delivery', clientMsgId?: string, scopeKey = bySession.get(sessionId)!.scopeKey) {
      act(() => notify({ type: 'code.context.changed', timestamp: now, payload: { sessionId, scopeKey, change, clientMsgId } }));
    },
    publishQueue(sessionId: string, clientMsgId: string, status: CodeQueuedSendDto['status']) {
      const item = queue.find((queued) => queued.clientMsgId === clientMsgId);
      if (item) item.status = status;
      act(() => notify({ type: 'code.queue.updated', timestamp: now, payload: { sessionId, clientMsgId, status } }));
    },
    deliver(sessionId: string, clientMsgId: string, state: ContextDeliveryDto['state']) {
      recordDelivery(sessionId, clientMsgId, state, deliveries.get(clientMsgId)?.effectiveExcludedIds ?? []);
      this.publish(sessionId, 'delivery', clientMsgId);
    },
    makeIdle(sessionId: string) {
      sessionRows.find((session) => session.id === sessionId)!.status = 'idle';
      act(() => notify({ type: 'code.session.status', timestamp: now, payload: { sessionId, status: 'idle' } }));
    },
  };
}

async function selectSession(session: CodeSessionDto) {
  await waitFor(() => expect(screen.getAllByRole('button', { name: new RegExp(session.title) })
    .some((button) => button.dataset.navAction === 'select-session')).toBe(true));
  await userEvent.click(screen.getAllByRole('button', { name: new RegExp(session.title) })
    .find((button) => button.dataset.navAction === 'select-session')!);
}

async function openContext() {
  await userEvent.click(await screen.findByRole('button', { name: '本次加载' }));
  return within(screen.getByRole('dialog', { name: '本次加载' }));
}

function selection(dialog: ReturnType<typeof within>, group: string, label: string) {
  return within(dialog.getByRole('group', { name: group })).getByRole('checkbox', { name: label });
}

function expectAlertText(message: string): HTMLElement {
  const text = screen.getByText(message, { exact: true });
  const alert = text.closest<HTMLElement>('[role="alert"]');
  expect(alert).not.toBeNull();
  expect(alert).toHaveTextContent(message);
  return alert!;
}

async function submit(content: string) {
  fireEvent.change(screen.getByRole('textbox', { name: '消息输入框' }), { target: { value: content } });
  await userEvent.click(screen.getByRole('button', { name: '发送消息' }));
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.history.replaceState({}, '', '/');
});

// M3-B 排队与直发都使用同一份版本化约定，排队成功只消费一次选择。
it('绑定一次和会话排除，区分待发、阻断、未知和真实送达', async () => {
  const app = setup();
  await selectSession(first);
  let dialog = await openContext();
  await dialog.findByRole('group', { name: 'wf-review' });
  await userEvent.click(selection(dialog, 'CLAUDE.md · NBot 路径提示', '本会话不注入'));
  await waitFor(() => expect(selection(dialog, 'CLAUDE.md · NBot 路径提示', '本会话不注入')).toBeChecked());
  await userEvent.click(selection(dialog, 'wf-review', '本次不注入'));
  await userEvent.keyboard('{Escape}');
  await submit('第一条排队任务');
  await waitFor(() => expect(app.queue).toHaveLength(1));
  const queued = app.queue[0];
  expect(app.records.find((r) => r.resource === 'context/exclusions')?.body).toEqual({
    expectedRevision: '0', scopeKey: 'a'.repeat(64), sessionExcludedIds: [hintId],
  });
  expect(app.records.find((r) => r.method === 'POST' && r.resource === 'send-queue')?.body).toMatchObject({
    contextExclusion: { scopeKey: 'a'.repeat(64), prefsRevision: '1', onceExcludedIds: [skillId] },
  });
  dialog = await openContext();
  expect(await dialog.findByText('待发')).toBeVisible();
  expect(dialog.queryByText('已送达')).toBeNull();
  expect(selection(dialog, 'wf-review', '本次不注入')).not.toBeChecked();
  expect(selection(dialog, 'CLAUDE.md · NBot 路径提示', '本会话不注入')).toBeChecked();
  app.deliver(first.id, queued.clientMsgId, 'blocked');
  expect(await dialog.findByText('已阻断')).toBeVisible();
  expect(app.queue).toHaveLength(1);
  app.deliver(first.id, queued.clientMsgId, 'delivered');
  expect(await within(await dialog.findByRole('region', { name: '最近送达结果' })).findByText('已送达')).toBeVisible();
  expect(app.records.some((r) => r.resource === `context/deliveries/${queued.clientMsgId}`)).toBe(true);

  await userEvent.keyboard('{Escape}');
  app.makeIdle(first.id);
  await submit('第二条直接发送');
  const directRecord = () => app.records.find((r) => r.method === 'POST' && r.resource === 'messages');
  await waitFor(() => expect(directRecord()?.body).toMatchObject({
    contextExclusion: { scopeKey: 'a'.repeat(64), prefsRevision: '1', onceExcludedIds: [] },
  }));
  const direct = directRecord()!.body as CodeSendMessageReq;
  dialog = await openContext();
  app.deliver(first.id, direct.clientMsgId, 'unknown');
  expect(await dialog.findByText('送达未确认')).toBeVisible();
  await userEvent.keyboard('{Escape}');
  app.makeIdle(first.id);
  await submit('新输入的独立任务');
  await waitFor(() => expect(app.records.filter((r) => r.method === 'POST' && r.resource === 'messages')).toHaveLength(2));
  await selectSession(second);
  dialog = await openContext();
  await dialog.findByRole('group', { name: 'wf-review' });
  expect(selection(dialog, 'CLAUDE.md · NBot 路径提示', '本会话不注入')).not.toBeChecked();
  expect(dialog.queryByText('已送达')).toBeNull();
});

// M3-B 只有取消接口确认未派发才保留原输入供明确重提，重提使用新消息标识和当时的新版选择。
it('保留阻断队列，取消确认后才允许以新选择重提原任务和附件', async () => {
  const app = setup();
  const attachment: CodeAttachmentMetaDto = { id: 'fixture-file', name: '测试附件.txt', mime: 'text/plain', size: 3 };
  const d = app.bySession.get(first.id)!;
  const delivery: ContextDeliveryDto = { clientMsgId: 'old-task', state: 'blocked', effectiveExcludedIds: [skillId], includedIds: [],
    deliveredAt: null, reason: 'CONTEXT_EXCLUSION_UNSUPPORTED' };
  d.latestDelivery = delivery;
  app.queue.push({ id: 'old-queue', sessionId: first.id, clientMsgId: 'old-task', content: '待重提的任务',
    workflowSkill: 'wf-review', attachments: [attachment], position: 1, error: null,
    status: 'queued', attempts: 0, createdAt: now, contextDelivery: delivery });
  app.controls.deleteAllowed = false;
  await selectSession(first);
  const remove = await screen.findByRole('button', { name: '删除排队任务 待重提的任务' });
  await userEvent.click(remove);
  await waitFor(() => expect(app.records.filter((r) => r.method === 'DELETE')).toHaveLength(1));
  await waitFor(() => expect(remove).not.toBeInTheDocument());
  expect(screen.queryByRole('button', { name: '按当前选择重新排队' })).toBeNull();
  expect(app.queue).toHaveLength(1);
  app.controls.deleteAllowed = true;
  // 队列变回确认未派发后，沿用原有实时队列状态帧更新取消入口。
  app.publishQueue(first.id, 'old-task', 'queued');
  app.publish(first.id, 'delivery', 'old-task');
  await userEvent.click(await screen.findByRole('button', { name: '删除排队任务 待重提的任务' }));
  let dialog = await openContext();
  const resubmit = await dialog.findByRole('button', { name: '按当前选择重新排队' });
  expect(await dialog.findByText('已取消')).toBeVisible();
  expect(app.queue).toHaveLength(0);
  expect(app.records.filter((r) => r.resource === 'send-queue' && r.method === 'POST')).toHaveLength(0);
  await userEvent.click(resubmit);
  await waitFor(() => expect(app.queue).toHaveLength(1));
  const body = app.records.find((r) => r.resource === 'send-queue' && r.method === 'POST')?.body as CodeSendMessageReq;
  expect(body).toMatchObject({ content: '待重提的任务', attachments: [attachment], contextExclusion: { onceExcludedIds: [] } });
  expect(body.clientMsgId).not.toBe('old-task');
  dialog = within(screen.getByRole('dialog', { name: '本次加载' }));
  expect(dialog.queryByRole('button', { name: '按当前选择重新排队' })).toBeNull();
});

it('已收运输回执的阻断队列由服务端确认取消后保留附件并使用新 ID 重提', async () => {
  const app = setup();
  const attachment: CodeAttachmentMetaDto = { id: 'blocked-file', name: '原附件.txt', mime: 'text/plain', size: 3 };
  const receipt: ContextDeliveryDto = { clientMsgId: 'blocked-after-ack', state: 'blocked', effectiveExcludedIds: [skillId],
    includedIds: [], deliveredAt: null, reason: 'CONTEXT_EXCLUSION_UNSUPPORTED' };
  app.bySession.get(first.id)!.latestDelivery = receipt;
  app.queue.push({ id: 'blocked-queue', sessionId: first.id, clientMsgId: receipt.clientMsgId, content: '运输后阻断任务',
    workflowSkill: 'wf-review', attachments: [attachment], position: 1, status: 'queued', attempts: 1,
    workerAckAt: now, runId: 'old-run', createdAt: now, contextDelivery: receipt });
  await selectSession(first);
  await userEvent.click(await screen.findByRole('button', { name: '删除排队任务 运输后阻断任务' }));
  await waitFor(() => expect(app.records.some((r) => r.method === 'DELETE' && r.resource === 'send-queue/blocked-queue')).toBe(true));
  const dialog = await openContext();
  await userEvent.click(await dialog.findByRole('button', { name: '按当前选择重新排队' }));
  await waitFor(() => expect(app.queue).toHaveLength(1));
  const body = app.records.find((r) => r.method === 'POST' && r.resource === 'send-queue')?.body as CodeSendMessageReq;
  expect(body).toMatchObject({ content: '运输后阻断任务', attachments: [attachment],
    contextExclusion: { scopeKey: 'a'.repeat(64), prefsRevision: '0', onceExcludedIds: [] } });
  expect(body.clientMsgId).not.toBe(receipt.clientMsgId);
});

it('在线端先收到 sent 运输状态后仍能看到后续恢复的阻断队列', async () => {
  const app = setup();
  const receipt: ContextDeliveryDto = { clientMsgId: 'live-ack', state: 'pending', effectiveExcludedIds: [skillId],
    includedIds: [], deliveredAt: null, reason: null };
  app.queue.push({ id: 'live-queue', sessionId: first.id, clientMsgId: receipt.clientMsgId, content: '在线运输后阻断',
    workflowSkill: 'wf-review', attachments: [], position: 1, status: 'sending', attempts: 1,
    workerAckAt: null, runId: 'live-run', createdAt: now, contextDelivery: receipt });
  await selectSession(first);
  await screen.findByText('在线运输后阻断');
  app.publishQueue(first.id, receipt.clientMsgId, 'sent');
  await waitFor(() => expect(screen.queryByText('在线运输后阻断')).toBeNull());
  app.queue[0].status = 'queued';
  app.queue[0].workerAckAt = now;
  app.deliver(first.id, receipt.clientMsgId, 'blocked');
  app.publishQueue(first.id, receipt.clientMsgId, 'queued');
  expect(await screen.findByRole('button', { name: '删除排队任务 在线运输后阻断' })).toBeVisible();
});

it('重连对账先看到 sent 后仍以最新阻断活动队列恢复取消入口', async () => {
  const app = setup();
  const receipt: ContextDeliveryDto = { clientMsgId: 'resynced-ack', state: 'pending', effectiveExcludedIds: [skillId],
    includedIds: [], deliveredAt: null, reason: null };
  app.queue.push({ id: 'resynced-queue', sessionId: first.id, clientMsgId: receipt.clientMsgId, content: '对账后阻断',
    workflowSkill: 'wf-review', attachments: [], position: 1, status: 'queued', attempts: 0,
    createdAt: now, contextDelivery: receipt });
  await selectSession(first);
  await screen.findByRole('button', { name: '删除排队任务 对账后阻断' });
  app.controls.override = (r) => r.method === 'GET' && r.resource === 'send-queue'
    ? json({ items: [], statuses: { [receipt.clientMsgId]: { status: 'sent', error: null } } }) : undefined;
  await userEvent.click(await screen.findByRole('button', { name: '本次加载' }));
  app.publish(first.id, 'delivery', receipt.clientMsgId);
  await waitFor(() => expect(screen.queryByRole('button', { name: '删除排队任务 对账后阻断' })).toBeNull());
  app.controls.override = undefined;
  app.queue[0].workerAckAt = now;
  app.deliver(first.id, receipt.clientMsgId, 'blocked');
  expect(await screen.findByRole('button', { name: '删除排队任务 对账后阻断' })).toBeVisible();
});

it('未知送达不调用取消接口且提示先对账', async () => {
  const app = setup();
  const receipt: ContextDeliveryDto = { clientMsgId: 'unknown-task', state: 'unknown', effectiveExcludedIds: [skillId],
    includedIds: [], deliveredAt: null, reason: null };
  app.bySession.get(first.id)!.latestDelivery = receipt;
  app.queue.push({ id: 'unknown-queue', sessionId: first.id, clientMsgId: receipt.clientMsgId, content: '未知送达任务',
    workflowSkill: 'wf-review', attachments: [], position: 1, status: 'queued', attempts: 1,
    workerAckAt: now, runId: 'uncertain-run', createdAt: now, contextDelivery: receipt });
  await selectSession(first);
  await userEvent.click(await screen.findByRole('button', { name: '删除排队任务 未知送达任务' }));
  expectAlertText('部分事项未能标为已读或确认状态，请打开收件箱查看，或重新进入会话重试。');
  expectAlertText('排队任务发送失败：任务尚未确认可以取消，请先核对送达状态，暂不能重新提交');
  expect(app.records.filter((r) => r.method === 'DELETE')).toHaveLength(0);
  expect(app.queue).toHaveLength(1);
});

it('服务端无法证明阻断任务未送达时拒绝取消和重提', async () => {
  const app = setup();
  const receipt: ContextDeliveryDto = { clientMsgId: 'unproven-blocked', state: 'blocked', effectiveExcludedIds: [skillId],
    includedIds: [], deliveredAt: null, reason: 'CONTEXT_EXCLUSION_UNSUPPORTED' };
  app.queue.push({ id: 'unproven-queue', sessionId: first.id, clientMsgId: receipt.clientMsgId, content: '缺少证明任务',
    workflowSkill: 'wf-review', attachments: [], position: 1, status: 'queued', attempts: 1,
    workerAckAt: now, runId: 'old-run', createdAt: now, contextDelivery: receipt });
  app.controls.override = (r) => r.method === 'DELETE'
    ? json({ deletedId: 'unproven-queue', deleted: false, status: 'queued', error: null }) : undefined;
  await selectSession(first);
  await userEvent.click(await screen.findByRole('button', { name: '删除排队任务 缺少证明任务' }));
  expectAlertText('部分事项未能标为已读或确认状态，请打开收件箱查看，或重新进入会话重试。');
  expectAlertText('排队任务发送失败：任务未确认取消，请先核对送达状态，暂不能重新提交');
  expect(app.queue).toHaveLength(1);
  const dialog = await openContext();
  expect(dialog.queryByRole('button', { name: '按当前选择重新排队' })).toBeNull();
});

it('空排除携带范围和版本且无送达回执时普通发送仍成功', async () => {
  const app = setup();
  await selectSession(first);
  app.makeIdle(first.id);
  await submit('普通追问');
  await waitFor(() => expect(app.records.find((r) => r.method === 'POST' && r.resource === 'messages')?.body).toMatchObject({
    content: '普通追问', contextExclusion: { scopeKey: 'a'.repeat(64), prefsRevision: '0', onceExcludedIds: [] },
  }));
  const dialog = await openContext();
  expect(await dialog.findByText('暂无送达记录')).toBeVisible();
});

// 主人可以取消多条尚未派发的任务，后一条不能覆盖先前保留的重提输入。
it('逐条保留已经确认取消的任务供重提', async () => {
  const app = setup();
  for (const content of ['取消后保留甲', '取消后保留乙']) {
    app.queue.push({ id: `queue-${content}`, sessionId: first.id, clientMsgId: content, content,
      workflowSkill: 'wf-review', attachments: [], position: app.queue.length + 1, status: 'queued', attempts: 0, createdAt: now,
      contextDelivery: { clientMsgId: content, state: 'blocked', effectiveExcludedIds: [hintId], includedIds: [],
        deliveredAt: null, reason: 'CONTEXT_EXCLUSION_UNSUPPORTED' } });
  }
  await selectSession(first);
  await userEvent.click(await screen.findByRole('button', { name: '删除排队任务 取消后保留甲' }));
  await userEvent.click(await screen.findByRole('button', { name: '删除排队任务 取消后保留乙' }));
  const dialog = await openContext();
  await waitFor(() => expect(dialog.getAllByRole('button', { name: '按当前选择重新排队' })).toHaveLength(2));
  expect(dialog.getByText('取消后保留甲')).toBeVisible();
  expect(dialog.getByText('取消后保留乙')).toBeVisible();
  expect(app.records.filter((r) => r.resource === 'send-queue' && r.method === 'POST')).toHaveLength(0);
});

// M3-B 另一台设备抢先保存时，冲突后的旧操作不自动重放，新范围与旧回包隔离。
it('遇到过期偏好重新读取并提醒确认，换范围忽略旧写入回包', async () => {
  const app = setup();
  await selectSession(first);
  const dialog = await openContext();
  await dialog.findByRole('group', { name: 'wf-review' });
  app.bySession.get(first.id)!.prefs = { revision: '1', sessionExcludedIds: [hintId] };
  await userEvent.click(selection(dialog, 'wf-review', '本会话不注入'));
  expect(await dialog.findByText(/排除设置已更新，请重新确认/)).toBeVisible();
  expect(selection(dialog, 'wf-review', '本会话不注入')).not.toBeChecked();
  expect(selection(dialog, 'CLAUDE.md · NBot 路径提示', '本会话不注入')).toBeChecked();
  expect(app.records.filter((r) => r.method === 'PUT')).toHaveLength(1);

  let finishWrite!: (response: Response) => void;
  app.controls.override = (r) => r.method === 'PUT' ? new Promise((resolve) => { finishWrite = resolve; }) : undefined;
  await userEvent.click(selection(dialog, 'wf-review', '本会话不注入'));
  await waitFor(() => expect(finishWrite).toBeDefined());
  app.bySession.set(first.id, { ...context(first, 'c'.repeat(64)), snapshot: null, addons: [], source: 'none' });
  app.publish(first.id, 'scanned');
  expect(await dialog.findByText('尚无扫描记录')).toBeVisible();
  await act(async () => finishWrite(json({ revision: '2', sessionExcludedIds: [skillId, hintId] })));
  expect(dialog.queryByRole('group', { name: 'wf-review' })).toBeNull();
  await userEvent.keyboard('{Escape}');
  app.makeIdle(first.id);
  await submit('新工作目录的任务');
  await waitFor(() => expect(app.records.find((r) => r.resource === 'messages' && r.method === 'POST')?.body).toMatchObject({
    contextExclusion: { scopeKey: 'c'.repeat(64), prefsRevision: '0', onceExcludedIds: [] },
  }));
});

// 旧范围的冻结任务仍在队列，需要显示真实阻断而不把旧范围的回执放进当前快照。
it('刷新工作目录变化后的旧冻结队列，并保留当前目录的规则空态', async () => {
  const app = setup();
  const old = app.bySession.get(first.id)!;
  const receipt: ContextDeliveryDto = { clientMsgId: 'frozen-old', state: 'pending', effectiveExcludedIds: [hintId],
    includedIds: [], deliveredAt: null, reason: null };
  old.latestDelivery = receipt;
  const item: CodeQueuedSendDto = { id: 'old-scope-queue', sessionId: first.id, clientMsgId: receipt.clientMsgId,
    content: '旧目录冻结任务', workflowSkill: 'wf-review', attachments: [], position: 1,
    status: 'queued', attempts: 0, createdAt: now, contextDelivery: receipt };
  app.queue.push(item);
  await selectSession(first);
  const dialog = await openContext();
  expect(await dialog.findByText('待发')).toBeVisible();
  app.bySession.set(first.id, { ...context(first, 'c'.repeat(64)), snapshot: null, addons: [], source: 'none' });
  item.contextDelivery = { ...receipt, state: 'blocked', reason: 'CONTEXT_SCOPE_CHANGED' };
  app.publish(first.id, 'delivery', receipt.clientMsgId, old.scopeKey);
  expect(await dialog.findByText('尚无扫描记录')).toBeVisible();
  expect(await dialog.findByText(/工作目录已变化，当前任务无法按原选择发出/)).toBeVisible();
  expect(dialog.queryByRole('region', { name: '最近送达结果' })).toBeNull();
  expect(dialog.queryByRole('list', { name: '仓库规则文件' })).toBeNull();
});

// 直接发送前无法兑现排除时拒绝发送，输入不被 Composer 清除。
it('直发预检阻断保留文字和本次勾选，且没有送达凭证', async () => {
  const app = setup();
  await selectSession(first);
  app.makeIdle(first.id);
  let dialog = await openContext();
  await dialog.findByRole('group', { name: 'wf-review' });
  await userEvent.click(selection(dialog, 'wf-review', '本次不注入'));
  app.controls.override = (r) => r.resource === 'messages' && r.method === 'POST'
    ? failure(409, 'CONTEXT_EXCLUSION_UNSUPPORTED', '当前运行方式还无法应用排除') : undefined;
  await userEvent.keyboard('{Escape}');
  await submit('等可排除后再发送');
  const message = '当前运行方式还无法应用排除';
  const copies = screen.getAllByText(message, { exact: true });
  expect(copies).toHaveLength(2);
  const inlinePrompt = copies.find((item) => item.closest('[role="alert"]'));
  const toastStatus = copies.find((item) => item.closest('[role="status"]'));
  expect(inlinePrompt?.closest('[role="alert"]')).toHaveTextContent(message);
  expect(toastStatus?.closest('[role="status"]')).toHaveTextContent(message);
  expect(screen.getByRole('textbox', { name: '消息输入框' })).toHaveValue('等可排除后再发送');
  dialog = await openContext();
  expect(selection(dialog, 'wf-review', '本次不注入')).toBeChecked();
  expect(dialog.queryByText('已送达')).toBeNull();
  expect(await dialog.findByText('暂无送达记录')).toBeVisible();
  expect(app.records.filter((record) => record.resource === 'messages' && record.method === 'POST')).toHaveLength(1);
});

// 即使会话上一次使用 NBot 工作流，自由对话这条任务也没有 NBot 附加项。
it('选择自由对话后只显示仓库规则，本次不提交旧技能的排除', async () => {
  const app = setup();
  await selectSession(first);
  const dialog = await openContext();
  await dialog.findByRole('group', { name: 'wf-review' });
  await userEvent.click(selection(dialog, 'wf-review', '本次不注入'));
  await userEvent.keyboard('{Escape}');
  await userEvent.click(screen.getByRole('button', { name: '选择内置工作流技能' }));
  await userEvent.click(screen.getByRole('option', { name: /自由对话/ }));
  const free = await openContext();
  expect(await free.findByText('当前没有 NBot 附加项')).toBeVisible();
  expect(free.queryByRole('checkbox')).toBeNull();
  expect(free.getByRole('list', { name: '仓库规则文件' })).toBeVisible();
  await userEvent.keyboard('{Escape}');
  await submit('自由对话任务');
  await waitFor(() => expect(app.records.find((r) => r.resource === 'send-queue' && r.method === 'POST')?.body).toMatchObject({
    workflowSkill: 'none', contextExclusion: { onceExcludedIds: [] },
  }));
});

// M3-C 曾显示的目录和规则在失权或切到家人时立即清空，家人直访不发上下文请求。
it('失权隐藏旧快照，切到家人和家人直开没有规则或回执', async () => {
  const app = setup();
  await selectSession(first);
  const dialog = await openContext();
  expect(await within(await dialog.findByRole('list', { name: '仓库规则文件' })).findByText('CLAUDE.md')).toBeVisible();
  app.controls.override = (r) => r.resource === 'context' ? failure(403, 'FORBIDDEN') : undefined;
  app.publish(first.id, 'prefs');
  expect(await dialog.findByText(/无权查看这条会话/)).toBeVisible();
  expect(dialog.queryByText('CLAUDE.md')).toBeNull();
  const reads = app.records.filter((r) => r.resource.startsWith('context')).length;
  await app.switchUser(family);
  expect(await screen.findByText('无访问权限')).toBeVisible();
  app.publish(first.id, 'scanned');
  expect(screen.queryByRole('button', { name: '本次加载' })).toBeNull();
  expect(screen.queryByText('CLAUDE.md')).toBeNull();
  expect(app.records.filter((r) => r.resource.startsWith('context'))).toHaveLength(reads);
});

it('家人从地址栏直接打开工作台时没有规则请求或旧内容', async () => {
  const app = setup(family, '/code');
  expect(await screen.findByText('无访问权限')).toBeVisible();
  expect(screen.queryByRole('button', { name: '本次加载' })).toBeNull();
  expect(app.records.some((r) => r.resource.startsWith('context'))).toBe(false);
});
