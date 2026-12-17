import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { StrictMode, useEffect } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import type { AuthResp, CodeAttentionEventDto, CodeAttentionGroupDto, CodeAttentionListDto, UserSummary, WsEvent } from '@nbot/shared';
import { AppContent } from '../src/App';
import { AuthProvider, useAuth } from '../src/context/AuthContext';
import { rememberNotificationAttentionSnapshot } from '../src/lib/nativeBridge';

const owner: UserSummary = {
  id: 'owner', username: 'owner', displayName: '主人', role: 'owner', status: 'active', avatarColor: 'slate',
};
const member: UserSummary = { ...owner, id: 'family', username: 'family', role: 'family' };
const occurredAt = '2026-12-14T01:00:00Z';
const approval: CodeAttentionEventDto = {
  id: 'approval-event', sessionId: 'approval-session', kind: 'approval', title: '待审批', sourceId: 'approval-source',
  occurredAt, readAt: null, ignoredAt: null,
};
const question: CodeAttentionEventDto = {
  ...approval, id: 'question-event', sessionId: 'question-session', kind: 'question', title: '待回答', sourceId: 'question-source',
};

function auth(user = owner) {
  return { user, accessToken: `test-${user.id}`, refreshToken: `refresh-${user.id}`, expiresIn: 3600 };
}

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(status === 200 ? { ok: true, data } : { ok: false, error: data }), { status });
}

function error(code: string, status: number) {
  return json({ code, message: code, userMessage: '请求失败' }, status);
}

function empty(revision = '9007199254740992'): CodeAttentionListDto {
  return { revision, quiet: false, counts: { unreadCount: 0, pendingCount: 0, ignoredPendingCount: 0 },
    pending: [], recent: [], ignored: [], nextCursor: null };
}

function withPending(items: CodeAttentionEventDto[], revision?: string): CodeAttentionListDto {
  return { ...empty(revision), pending: items,
    counts: { unreadCount: items.filter((item) => !item.readAt).length, pendingCount: items.length, ignoredPendingCount: 0 } };
}

function setup(initial = withPending([approval, question]), initialPath = '/chat', initialResponse?: (url: URL) => Response | Promise<Response> | undefined,
  initialSourceResponse?: (url: URL) => Response | Promise<Response> | undefined, strict = false) {
  let snapshot = initial;
  let notify!: (event: WsEvent) => void;
  let switchUser!: (session: AuthResp) => void;
  let getAttention: ((url: URL) => Response | Promise<Response> | undefined) | undefined = initialResponse;
  let getSource = initialSourceResponse;
  const writes: unknown[] = [];
  const requests: URL[] = [];
  const sourceRequests: URL[] = [];
  const sessions = [approval, question].map((item) => ({
    id: item.sessionId, title: `原会话 ${item.title}`, projectId: 'project', agentId: 'codex',
    status: 'idle', createdAt: occurredAt, updatedAt: occurredAt,
    relationshipToParent: item.kind === 'question' ? 'subagent' : null,
  }));
  function Bridge() {
    const { emitWsEventForTest, setSession } = useAuth();
    useEffect(() => {
      notify = emitWsEventForTest;
      switchUser = setSession;
    }, [emitWsEventForTest, setSession]);
    return null;
  }
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(String(input), 'http://localhost');
    if (url.pathname.startsWith('/api/v1/code/attention')) {
      requests.push(url);
      if (init?.method === 'PATCH') {
        const body = JSON.parse(String(init.body));
        writes.push(body);
        const override = getAttention?.(url);
        if (override) return override;
        const revision = String(BigInt(snapshot.revision) + 1n);
        if (body.action === 'read') {
          const pending = snapshot.pending.map((item) => body.ids.includes(item.id) ? { ...item, readAt: occurredAt } : item);
          snapshot = { ...snapshot, pending, revision, counts: { ...snapshot.counts,
            unreadCount: snapshot.counts.unreadCount - body.ids.length } };
        } else if ('quiet' in body) {
          snapshot = { ...snapshot, quiet: body.quiet, revision };
          return json(snapshot);
        } else {
          const item = snapshot.recent.flatMap((group) => group.items).concat(snapshot.ignored).find(({ id }) => id === body.ids[0]);
          if (item) snapshot = {
            ...snapshot, revision,
            recent: snapshot.recent.map((group) => group.sessionId === item.sessionId ? { ...group,
              items: body.action === 'ignore' ? group.items.filter(({ id }) => id !== item.id) : [...group.items, { ...item, ignoredAt: null }],
              sourceCount: group.sourceCount + (body.action === 'ignore' ? -1 : 1), cursor: null,
            } : group).filter((group) => group.sourceCount > 0),
            ignored: body.action === 'ignore' ? [{ ...item, ignoredAt: occurredAt }] : [],
          };
        }
        return json({ revision: snapshot.revision, counts: snapshot.counts, changedIds: body.ids });
      }
      const override = getAttention?.(url);
      if (override) return override;
      const sessionId = url.searchParams.get('sessionId');
      const view = url.searchParams.get('view');
      return json({ ...snapshot, pending: snapshot.pending.filter((item) => !sessionId || item.sessionId === sessionId),
        recent: snapshot.quiet ? [] : snapshot.recent.filter((group) => !sessionId || group.sessionId === sessionId),
        nextCursor: view === 'pending' ? snapshot.nextCursor : null });
    }
    if (url.pathname === '/api/v1/code/approvals' || url.pathname.endsWith('/questions') || url.pathname.endsWith('/lineage')) {
      sourceRequests.push(url);
      const override = getSource?.(url);
      if (override) return override;
    }
    if (url.pathname === '/api/v1/code/sessions') {
      return json({ items: [sessions[0]] });
    }
    const session = sessions.find(({ id }) => url.pathname === `/api/v1/code/sessions/${id}/lineage`);
    if (session) return json({ parent: session, children: [], grandchildren: [] });
    if (url.pathname === '/api/v1/code/status') return json({ online: false, projects: [], agents: {} });
    if (url.pathname === '/api/v1/code/approvals') return json({ items: [{
      id: approval.sourceId, codeSessionId: approval.sessionId, workerReqId: 'test-worker',
      actionType: 'terminal_exec', commandText: '原审批卡的命令', status: 'pending', createdAt: occurredAt,
    }] });
    if (url.pathname === `/api/v1/code/sessions/${question.sessionId}/questions`) return json({ items: [{
      id: question.sourceId, codeSessionId: question.sessionId, reqId: 'test-request', title: '原提问卡',
      questions: [], status: 'pending', createdAt: occurredAt,
    }] });
    return json({ items: [] });
  });
  const tree = <AuthProvider initialSession={auth()} disableAutoWs><Bridge /><AppContent initialPath={initialPath} /></AuthProvider>;
  render(strict ? <StrictMode>{tree}</StrictMode> : tree);
  return {
    writes, requests, sourceRequests,
    update(next: CodeAttentionListDto, notifyPeers = true) {
      snapshot = next;
      if (notifyPeers) act(() => notify({ type: 'code.attention.changed', timestamp: occurredAt,
        payload: { revision: next.revision, affectedIds: [], refetchAll: false } }));
    },
    useResponses(handler: typeof getAttention) { getAttention = handler; },
    useSourceResponses(handler: typeof getSource) { getSource = handler; },
    emit(event: WsEvent) { act(() => notify(event)); },
    switchTo(next: UserSummary) { act(() => switchUser(auth(next))); },
    renewOwnerSession() { act(() => switchUser({ ...auth(), accessToken: 'test-owner-renewed' })); },
    reconnect() { act(() => notify({ type: 'ws.connected', timestamp: occurredAt, payload: { userId: owner.id, role: owner.role } })); },
  };
}

afterEach(() => {
  window.history.replaceState({}, '', '/');
  window.localStorage.clear();
  delete window.Capacitor;
  vi.restoreAllMocks();
});

async function openInbox() {
  fireEvent.click(await screen.findByRole('button', { name: /打开「需要你」/ }));
  return screen.findByRole('dialog', { name: '需要你' });
}

it('marks only the selected approval read without leaving the list or resolving it', async () => {
  const app = setup();
  const dialog = await openInbox();
  const approvalRow = (await within(dialog).findByRole('button', { name: /待审批/ })).closest('li')!;
  fireEvent.click(within(approvalRow).getByRole('button', { name: '标为已读' }));
  await waitFor(() => expect(app.writes).toEqual([{ action: 'read', ids: [approval.id] }]));
  await within(approvalRow).findByText(/已读 · 仍待处理/);
  expect(within(approvalRow).queryByRole('button', { name: '标为已读' })).toBeNull();
  expect(within(dialog).getByText('2 条待处理')).toBeInTheDocument();
  expect(within(dialog).getByText('1 条未读')).toBeInTheDocument();
  const questionRow = within(dialog).getByRole('button', { name: /待回答/ }).closest('li')!;
  expect(within(questionRow).getByRole('button', { name: '标为已读' })).toBeInTheDocument();
});

it('refreshes a peer inbox after an attention change marks one approval read', async () => {
  const app = setup();
  const dialog = await openInbox();
  await within(dialog).findByRole('button', { name: /待审批/ });
  app.update(withPending([{ ...approval, readAt: occurredAt }, question], '9007199254740993'));
  expect(await within(dialog).findByText(/已读 · 仍待处理/)).toBeInTheDocument();
  expect(within(dialog).getByText('2 条待处理')).toBeInTheDocument();
  expect(within(dialog).getByText('1 条未读')).toBeInTheDocument();
});

// M2-A：打开铃铛只读取。进入原会话标读，换端处理只移除对应事项。
it('keeps read pending events until the corresponding source is resolved', async () => {
  const app = setup();
  const dialog = await openInbox();
  await within(dialog).findByRole('button', { name: /待审批/ });
  expect(app.writes).toEqual([]);
  expect(within(dialog).queryByText(/原审批卡的命令/)).toBeNull();
  fireEvent.click(within(dialog).getByRole('button', { name: /待审批/ }));
  expect(await screen.findByText(/原审批卡的命令/)).toBeInTheDocument();
  await waitFor(() => expect(app.writes).toEqual([{ action: 'read', ids: [approval.id] }]));
  const again = await openInbox();
  expect(await within(again).findByText(/已读 · 仍待处理/)).toBeInTheDocument();
  app.update(withPending([question], '9007199254740994'));
  await waitFor(() => expect(within(again).queryByRole('button', { name: /待审批/ })).toBeNull());
  expect(within(again).getByRole('button', { name: /待回答/ })).toBeInTheDocument();
  fireEvent.click(within(again).getByRole('button', { name: /待回答/ }));
  expect(await screen.findByRole('region', { name: '助手提问' })).toHaveTextContent('原提问卡');
  const finalInbox = await openInbox();
  app.update(empty('9007199254740996'));
  expect(await within(finalInbox).findByText('没有待处理事项')).toBeInTheDocument();
});

// M2-C：角色快照仍为主人但服务端拒绝时，清空已显示内容并关闭入口。
it('clears previous list data and bell counts on a direct-route 403', async () => {
  const app = setup(withPending([approval]), '/code/attention');
  const dialog = await screen.findByRole('dialog', { name: '需要你' });
  await within(dialog).findByRole('button', { name: /待审批/ });
  app.useResponses(() => error('FORBIDDEN', 403));
  fireEvent.click(within(dialog).getByRole('button', { name: '刷新' }));
  expect(await within(dialog).findByRole('alert')).toHaveTextContent('无权查看收件箱');
  expect(within(dialog).queryByText('1 条待处理')).toBeNull();
  expect(within(dialog).queryByRole('button', { name: /待审批/ })).toBeNull();
  expect(screen.queryByRole('button', { name: /打开「需要你」/ })).toBeNull();
});

// 旧请求晚到且版本相邻但超出安全整数时，已结清事项不能复活。
it('discards late responses older than a BigInt revision received on WebSocket', async () => {
  const initial = withPending([approval]);
  const app = setup(initial);
  const dialog = await openInbox();
  await within(dialog).findByRole('button', { name: /待审批/ });
  const release: Array<(response: Response) => void> = [];
  app.useResponses(() => new Promise<Response>((resolve) => release.push(resolve)));
  fireEvent.click(within(dialog).getByRole('button', { name: '刷新' }));
  await waitFor(() => expect(release).toHaveLength(4));
  app.useResponses(undefined);
  app.update(empty('9007199254740993'));
  expect(await within(dialog).findByText('没有待处理事项')).toBeInTheDocument();
  await act(async () => { for (const resolve of release) resolve(json(initial)); });
  expect(within(dialog).queryByRole('button', { name: /待审批/ })).toBeNull();
  expect(within(dialog).getByText('0 条待处理')).toBeInTheDocument();
});

// 失效的分区游标自动回到当前首屏，暂时取数失败时可手动重试。
it('reloads the first page for a stale cursor and retries a failed list read', async () => {
  const app = setup({ ...withPending([approval]), nextCursor: 'old+page=' });
  const dialog = await openInbox();
  const more = await within(dialog).findByRole('button', { name: '加载更多待处理事项' });
  app.update(withPending([question], '9007199254740993'), false);
  app.useResponses((url) => url.searchParams.get('cursor') === 'old+page=' ? error('ATTENTION_CURSOR_STALE', 409) : undefined);
  fireEvent.click(more);
  expect(await within(dialog).findByRole('button', { name: /待回答/ })).toBeInTheDocument();
  expect(within(dialog).queryByRole('button', { name: /待审批/ })).toBeNull();
  expect(app.requests.some((url) => url.searchParams.get('view') === 'pending' && url.searchParams.get('cursor') === 'old+page=')).toBe(true);
  app.useResponses(() => error('INTERNAL_ERROR', 500));
  fireEvent.click(within(dialog).getByRole('button', { name: '刷新' }));
  expect(await within(dialog).findByRole('alert')).toHaveTextContent('暂时无法读取收件箱');
  app.useResponses(undefined);
  app.update(empty('9007199254740994'), false);
  fireEvent.click(within(dialog).getByRole('button', { name: '重试' }));
  expect(await within(dialog).findByText('没有待处理事项')).toBeInTheDocument();
  expect(within(dialog).queryByRole('alert')).toBeNull();
});

// 初次加载失败时保留入口，实际重试后再显示空清单。
it('recovers from a failed first load without inventing zero counts', async () => {
  const app = setup(empty(), '/chat', () => error('INTERNAL_ERROR', 500));
  const dialog = await openInbox();
  expect(await within(dialog).findByRole('alert')).toHaveTextContent('暂时无法读取收件箱');
  expect(within(dialog).queryByText('0 条待处理')).toBeNull();
  expect(within(dialog).queryByText('没有待处理事项')).toBeNull();
  app.useResponses(undefined);
  fireEvent.click(within(dialog).getByRole('button', { name: '重试' }));
  expect(await within(dialog).findByText('没有待处理事项')).toBeInTheDocument();
});

// 另一端先结清的事项会从快照移除，其余待办保持可处理。
it('refreshes the list when a concurrent decision already resolved the ignored item', async () => {
  const app = setup();
  const dialog = await openInbox();
  const item = (await within(dialog).findByRole('button', { name: /待审批/ })).closest('li')!;
  app.update(withPending([question], '9007199254740993'), false);
  app.useResponses((url) => url.pathname.endsWith('/events') ? error('ALREADY_RESOLVED', 409) : undefined);
  fireEvent.click(within(item).getByRole('button', { name: '忽略' }));
  await waitFor(() => expect(within(dialog).queryByRole('button', { name: /待审批/ })).toBeNull());
  expect(within(dialog).getByRole('button', { name: /待回答/ })).toBeInTheDocument();
  expect(within(dialog).queryByRole('alert')).toBeNull();
});

// M2-B：服务端分组分页、手机前台重拉、撤销忽略和免打扰走真实前端入口。
it('pages grouped failures and syncs ignore, quiet mode, and reconnect', async () => {
  const failure = { ...approval, id: 'fail-first', kind: 'failed', sourceId: null, title: '运行失败' } as const;
  const nextFailure = { ...failure, id: 'fail-next', occurredAt: '2026-12-14T01:06:00Z' };
  const anotherFailure = { ...failure, id: 'fail-other', sessionId: question.sessionId };
  const group: CodeAttentionGroupDto = { id: failure.id, sessionId: failure.sessionId, kind: 'failed',
    firstAt: failure.occurredAt, lastAt: nextFailure.occurredAt, sourceCount: 2, unreadCount: 2, items: [failure], cursor: 'next/group' };
  const anotherGroup = { ...group, id: anotherFailure.id, sessionId: anotherFailure.sessionId,
    sourceCount: 1, unreadCount: 1, items: [anotherFailure], cursor: null };
  const initial = { ...withPending([approval]), recent: [group, anotherGroup] };
  const app = setup(initial);
  const dialog = await openInbox();
  const groupRequests: URL[] = [];
  app.useResponses((url) => {
    if (!url.pathname.endsWith(`/groups/${group.id}`)) return undefined;
    groupRequests.push(url);
    return json(url.searchParams.get('cursor') ? { ...group, items: [nextFailure], cursor: null } : group);
  });
  const expand = await within(dialog).findByRole('button', { name: /运行失败 · 2 条/ });
  fireEvent.click(expand);
  const more = await within(dialog).findByRole('button', { name: '加载更多组内动态' });
  await waitFor(() => expect(more).toBeEnabled());
  fireEvent.click(more);
  await waitFor(() => expect(within(dialog).getAllByRole('button', { name: /^运行失败 原会话 待审批/ })).toHaveLength(2));
  expect(within(dialog).getByRole('button', { name: /^运行失败 Code 会话/ })).toBeInTheDocument();
  expect(groupRequests.map((url) => [url.searchParams.get('revision'), url.searchParams.get('cursor')]))
    .toEqual([[initial.revision, null], [initial.revision, 'next/group']]);

  const ignored = { ...nextFailure, ignoredAt: occurredAt };
  app.update({ ...initial, revision: '9007199254740993', ignored: [ignored], recent: [
    { ...group, sourceCount: 1, unreadCount: 1, cursor: null }, anotherGroup,
  ] }, false);
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  fireEvent(document, new Event('visibilitychange'));
  await waitFor(() => expect(within(dialog).queryByRole('button', { name: /运行失败 · 2 条/ })).toBeNull());
  visibility.mockRestore();
  fireEvent.click(within(dialog).getByRole('button', { name: '已忽略' }));
  fireEvent.click(await within(dialog).findByRole('button', { name: '撤销忽略' }));
  expect(await within(dialog).findByText('没有已忽略事项')).toBeInTheDocument();
  expect(app.writes).toContainEqual({ action: 'unignore', ids: [nextFailure.id] });
  fireEvent.click(within(dialog).getByRole('button', { name: '收件箱' }));
  fireEvent.click(await within(dialog).findByRole('checkbox', { name: '免打扰' }));
  expect(await within(dialog).findByText('免打扰已开启，最近动态已收起')).toBeInTheDocument();
  expect(within(dialog).getByRole('button', { name: /待审批/ })).toBeInTheDocument();
  expect(within(dialog).getByText('1 条待处理')).toBeInTheDocument();
  app.update({ ...initial, revision: '9007199254740996', recent: [anotherGroup] }, false);
  app.reconnect();
  await waitFor(() => expect(within(dialog).getByRole('checkbox', { name: '免打扰' })).not.toBeChecked());
  const remaining = within(dialog).getByRole('button', { name: /运行失败 Code 会话/ });
  expect(within(dialog).queryByRole('button', { name: /运行失败 原会话 待审批/ })).toBeNull();
  fireEvent.click(within(remaining.closest('li')!).getByRole('button', { name: '忽略' }));
  expect(await within(dialog).findByText('没有最近动态')).toBeInTheDocument();
  expect(app.writes).toContainEqual({ action: 'ignore', ids: [anotherFailure.id] });
});

// M2-C：同一视图从主人切到家人时立即清理，家人直开由角色门禁拒绝。
it('clears the old owner snapshot when a family member opens the direct path', async () => {
  const app = setup(withPending([approval]), '/code/attention');
  await screen.findByRole('button', { name: /待审批/ });
  const before = app.requests.length;
  app.switchTo(member);
  await screen.findByText('无访问权限');
  expect(screen.queryByRole('button', { name: /打开「需要你」|待审批/ })).toBeNull();
  expect(screen.queryByRole('dialog', { name: '需要你' })).toBeNull();
  expect(app.requests).toHaveLength(before);
});

// 在途会话快照遇到新版本时，仍要标读该次访问已见的精确行，不包含后来新增的行。
it('marks the originally observed event after a newer attention revision arrives', async () => {
  const initial = withPending([approval]);
  const app = setup(initial);
  const dialog = await openInbox();
  const button = await within(dialog).findByRole('button', { name: /^待审批/ });
  let release!: (response: Response) => void;
  app.useResponses((url) => url.searchParams.get('sessionId') === approval.sessionId && !url.searchParams.get('view')
    ? new Promise<Response>((resolve) => { release = resolve; }) : undefined);
  fireEvent.click(button);
  await waitFor(() => expect(release).toBeTypeOf('function'));
  const newItem = { ...approval, id: 'new-approval-event', sourceId: 'new-approval-source' };
  app.update(withPending([approval, newItem], '9007199254740993'));
  app.useResponses(undefined);
  await act(async () => release(json(initial)));
  await waitFor(() => expect(app.writes).toContainEqual({ action: 'read', ids: [approval.id] }));
  expect(app.writes).not.toContainEqual(expect.objectContaining({ ids: expect.arrayContaining([newItem.id]) }));
});

// 新事项在访问开始后写入且首屏本身已是新版本时，不能扩大这次访问的候选范围。
it('does not mark a new event included in a newer delayed first page', async () => {
  const initial = withPending([approval]);
  const app = setup(initial);
  const dialog = await openInbox();
  let release!: (response: Response) => void;
  app.useResponses((url) => url.searchParams.get('sessionId') === approval.sessionId && !url.searchParams.get('view')
    ? new Promise<Response>((resolve) => { release = resolve; }) : undefined);
  fireEvent.click(await within(dialog).findByRole('button', { name: /^待审批/ }));
  await waitFor(() => expect(release).toBeTypeOf('function'));
  const newItem = { ...approval, id: 'after-visit-event', sourceId: 'after-visit-source' };
  const newer = withPending([approval, newItem], '9007199254740993');
  app.update(newer);
  app.useResponses(undefined);
  await act(async () => release(json(newer)));
  await waitFor(() => expect(app.writes.length).toBeGreaterThan(0));
  expect(app.writes).toEqual([{ action: 'read', ids: [approval.id] }]);
});

// 同次访问在点击时已见到的同会话事项均保留，点击后才出现的事项不能混入。
it('keeps all rendered same-session rows when a newer first page arrives', async () => {
  const second = { ...approval, id: 'second-visible', sourceId: 'second-source' };
  const initial = withPending([approval, second]);
  const app = setup(initial);
  const dialog = await openInbox();
  let release!: (response: Response) => void;
  app.useResponses((url) => url.searchParams.get('sessionId') === approval.sessionId && !url.searchParams.get('view')
    ? new Promise<Response>((resolve) => { release = resolve; }) : undefined);
  fireEvent.click((await within(dialog).findAllByRole('button', { name: /^待审批/ }))[0]);
  await waitFor(() => expect(release).toBeTypeOf('function'));
  const later = { ...approval, id: 'after-entry', sourceId: 'after-entry-source' };
  const newer = withPending([approval, second, later], '9007199254740993');
  app.update(newer);
  app.useResponses(undefined);
  await act(async () => release(json(newer)));
  await waitFor(() => expect(app.writes.length).toBeGreaterThan(0));
  const ids = app.writes.flatMap((write) => (write as { ids: string[] }).ids);
  expect(new Set(ids)).toEqual(new Set([approval.id, second.id]));
  expect(ids).not.toContain(later.id);
});

// 晚到旧首屏仍可证明该版本全部旧行，即使实时水位已经先行提高。
it('collects all old-revision rows when the websocket arrives before the old page', async () => {
  const second = { ...approval, id: 'old-page-second', sourceId: 'old-page-source' };
  const initial = withPending([approval, second]);
  const app = setup(initial);
  const dialog = await openInbox();
  let release!: (response: Response) => void;
  app.useResponses((url) => url.searchParams.get('sessionId') === approval.sessionId && !url.searchParams.get('view')
    ? new Promise<Response>((resolve) => { release = resolve; }) : undefined);
  fireEvent.click((await within(dialog).findAllByRole('button', { name: /^待审批/ }))[0]);
  await waitFor(() => expect(release).toBeTypeOf('function'));
  const later = { ...approval, id: 'old-page-later', sourceId: 'old-page-later-source' };
  app.update(withPending([approval, second, later], '9007199254740993'));
  app.useResponses(undefined);
  await act(async () => release(json(initial)));
  await waitFor(() => expect(app.writes.length).toBeGreaterThan(0));
  expect(app.writes).toEqual([{ action: 'read', ids: [approval.id, second.id] }]);
});

// 原会话查询等待期间发生的新事项不能改变点击时冻结的访问范围。
it('freezes the visit before the lineage request finishes', async () => {
  let release!: (response: Response) => void;
  const app = setup(withPending([approval]), '/chat', undefined, (url) => {
    if (!url.pathname.endsWith('/lineage')) return undefined;
    return new Promise<Response>((resolve) => { release = resolve; });
  });
  const dialog = await openInbox();
  fireEvent.click(await within(dialog).findByRole('button', { name: /^待审批/ }));
  await waitFor(() => expect(release).toBeTypeOf('function'));
  const later = { ...approval, id: 'during-lineage', sourceId: 'during-lineage-source' };
  app.update(withPending([approval, later], '9007199254740993'));
  app.useResponses((url) => url.searchParams.get('sessionId') === approval.sessionId && !url.searchParams.get('view')
    ? json(withPending([approval, later], '9007199254740993')) : undefined);
  const session = { id: approval.sessionId, title: '原会话', projectId: 'project', agentId: 'codex',
    status: 'idle', createdAt: occurredAt, updatedAt: occurredAt };
  await act(async () => release(json({ parent: session, children: [], grandchildren: [] })));
  await waitFor(() => expect(app.writes.length).toBeGreaterThan(0));
  expect(app.writes).toEqual([{ action: 'read', ids: [approval.id] }]);
});

// 冷启动默认会话必须先取得服务端版本，不能让工作台先于首个快照变为可交互。
it('prepares a server snapshot before the cold-start default session becomes interactive', async () => {
  let release!: (response: Response) => void;
  const initial = withPending([approval]);
  const app = setup(initial, '/code', (url) => url.pathname.endsWith('/counts')
    ? new Promise<Response>((resolve) => { release = resolve; }) : undefined);
  await waitFor(() => expect(release).toBeTypeOf('function'));
  expect(screen.queryByText(/原审批卡的命令/)).toBeNull();
  expect(app.writes).toEqual([]);
  await act(async () => release(json(initial)));
  expect(await screen.findByText(/原审批卡的命令/)).toBeInTheDocument();
  await waitFor(() => expect(app.writes).toContainEqual({ action: 'read', ids: [approval.id] }));
});

// 获取初始快照真正失败时不猜测未见 ID，并在工作台给出可执行的恢复提示。
it('shows an incomplete visit in the workbench when no trustworthy snapshot is available', async () => {
  const app = setup(withPending([approval]), '/code', (url) => url.pathname.endsWith('/counts')
    ? error('INTERNAL_ERROR', 500) : undefined);
  expect(await screen.findByText(/原审批卡的命令/)).toBeInTheDocument();
  expect(await screen.findByText(/部分事项.*未.*确认|部分事项.*未能/)).toBeInTheDocument();
  expect(app.writes).toEqual([]);
});

// 旧组游标失效不是成功：已确定的行仍可标读，未覆盖范围需在工作台可见。
it('shows the incomplete result in the workbench when a group cursor becomes stale', async () => {
  const failure = { ...approval, id: 'visible-failure', kind: 'failed', sourceId: null, title: '运行失败' } as const;
  const group: CodeAttentionGroupDto = { id: failure.id, sessionId: failure.sessionId, kind: 'failed',
    firstAt: occurredAt, lastAt: occurredAt, sourceCount: 2, unreadCount: 2, items: [failure], cursor: 'old-group' };
  const app = setup({ ...withPending([approval]), recent: [group] });
  const dialog = await openInbox();
  app.useResponses((url) => url.pathname.endsWith(`/groups/${group.id}`)
    ? error('ATTENTION_CURSOR_STALE', 409) : undefined);
  fireEvent.click(await within(dialog).findByRole('button', { name: /^待审批/ }));
  await waitFor(() => expect(app.writes.some((write) =>
    (write as { ids: string[] }).ids.includes(approval.id))).toBe(true));
  expect((app.writes[0] as { ids: string[] }).ids).toContain(failure.id);
  expect(await screen.findByText(/部分事项.*未.*确认|部分事项.*未能/)).toBeInTheDocument();
});

// 冷启动直接进入没有选中行，仍须按真实版本 0 标读本会话全部默认可见待办。
it('marks all same-session unread rows on a cold direct entry at revision zero under StrictMode', async () => {
  const second = { ...approval, id: 'second-direct', sourceId: 'second-direct-source' };
  const ignored = { ...approval, id: 'ignored-direct', ignoredAt: occurredAt };
  const app = setup({ ...withPending([approval, second, question], '0'), ignored: [ignored] }, '/code', undefined, undefined, true);
  await waitFor(() => expect(app.writes.length).toBeGreaterThan(0));
  expect(app.writes).toEqual([{ action: 'read', ids: [approval.id, second.id] }]);
});

// 安卓通知保存的是启动前由服务端取得的版本；冷启动后即使初次预取尚未返回也沿用该边界。
it('keeps the pre-click notification snapshot through a cold start', async () => {
  const listener: { current?: (event: { notification?: { extra?: Record<string, unknown> } }) => void } = {};
  window.Capacitor = { isNativePlatform: () => true, getPlatform: () => 'android', Plugins: { LocalNotifications: {
    requestPermissions: async () => ({ display: 'granted' }), schedule: async () => undefined,
    addListener: (_event, callback) => { listener.current = callback; return { remove: () => undefined }; },
  } } };
  const ref = rememberNotificationAttentionSnapshot({ revision: '0', ownerId: owner.id, sessionId: approval.sessionId, apiBase: '' });
  expect(ref).toBeTruthy();
  let release!: (response: Response) => void;
  const initial = withPending([approval], '0');
  const app = setup(initial, '/chat', (url) => url.pathname.endsWith('/counts')
    ? new Promise<Response>((resolve) => { release = resolve; }) : undefined);
  await waitFor(() => { expect(listener.current).toBeTypeOf('function'); expect(release).toBeTypeOf('function'); });
  act(() => listener.current?.({ notification: { extra: { sessionId: approval.sessionId, attentionSnapshotRef: ref } } }));
  expect(app.writes).toEqual([]);
  await act(async () => release(json(initial)));
  await waitFor(() => expect(app.writes).toEqual([{ action: 'read', ids: [approval.id] }]));
});

// 即使实时帧尚未抵达，点击后生成的新首屏也不能扩张冻结的访问范围。
it('does not include a newer first page when the websocket arrives late', async () => {
  const app = setup(withPending([approval]));
  const dialog = await openInbox();
  let release!: (response: Response) => void;
  app.useResponses((url) => url.searchParams.get('sessionId') === approval.sessionId && !url.searchParams.get('view')
    ? new Promise<Response>((resolve) => { release = resolve; }) : undefined);
  fireEvent.click(await within(dialog).findByRole('button', { name: /^待审批/ }));
  await waitFor(() => expect(release).toBeTypeOf('function'));
  const later = { ...approval, id: 'late-ws-new', sourceId: 'late-ws-source' };
  const newer = withPending([approval, later], '9007199254740993');
  app.update(newer, false);
  app.useResponses(undefined);
  await act(async () => release(json(newer)));
  await waitFor(() => expect(app.writes.length).toBeGreaterThan(0));
  expect(app.writes).toEqual([{ action: 'read', ids: [approval.id] }]);
  expect(await screen.findByText(/部分事项.*未能/)).toBeInTheDocument();
});

// 待办首屏恰满 100 条时续页失效，已确认的首屏行保留并显式提示未覆盖范围。
it('keeps the first hundred rows and warns when the pending partition cursor expires', async () => {
  const pending = [approval, ...Array.from({ length: 99 }, (_, index) => ({ ...approval,
    id: `partition-${index}`, sourceId: `partition-source-${index}` }))];
  const app = setup(withPending(pending));
  const dialog = await openInbox();
  app.useResponses((url) => url.searchParams.get('sessionId') === approval.sessionId && url.searchParams.get('view') === 'pending'
    ? error('ATTENTION_CURSOR_STALE', 409) : undefined);
  fireEvent.click((await within(dialog).findAllByRole('button', { name: /^待审批/ }))[0]);
  await waitFor(() => expect(app.writes.length).toBeGreaterThan(0));
  expect(app.writes).toEqual([{ action: 'read', ids: pending.map((item) => item.id) }]);
  expect(await screen.findByText(/部分事项.*未能/)).toBeInTheDocument();
});

// 超过 100 条时必须先收集同版续页，再分两批写入，不包含其他会话或未来事项。
it('collects a same-revision continuation before writing batches of at most one hundred', async () => {
  const pending = [approval, ...Array.from({ length: 100 }, (_, index) => ({ ...approval,
    id: `batch-${index}`, sourceId: `batch-source-${index}` }))];
  const initial = withPending(pending);
  const app = setup(initial);
  const dialog = await openInbox();
  let continuationCalls = 0;
  app.useResponses((url) => {
    if (url.searchParams.get('sessionId') !== approval.sessionId) return undefined;
    const view = url.searchParams.get('view');
    if (!view) return json({ ...initial, pending: pending.slice(0, 100) });
    if (view === 'pending') {
      continuationCalls += 1;
      return url.searchParams.has('cursor') ? json({ ...initial, pending: pending.slice(100), nextCursor: null })
        : json({ ...initial, pending: pending.slice(0, 100), nextCursor: 'next-pending' });
    }
    return undefined;
  });
  fireEvent.click((await within(dialog).findAllByRole('button', { name: /^待审批/ }))[0]);
  await waitFor(() => expect(app.writes).toHaveLength(2));
  const batches = app.writes as Array<{ action: string; ids: string[] }>;
  expect(continuationCalls).toBe(2);
  expect(batches.map((batch) => batch.ids.length)).toEqual([100, 1]);
  expect(new Set(batches.flatMap((batch) => batch.ids))).toEqual(new Set(pending.map((item) => item.id)));
});

// 批次返回的 changedIds 不完整时，未能从服务端证实为已读的行必须提示。
it('does not call a partial changedIds response a fully confirmed read', async () => {
  const second = { ...approval, id: 'partial-second', sourceId: 'partial-source' };
  const app = setup(withPending([approval, second]));
  const dialog = await openInbox();
  app.useResponses((url) => {
    if (!url.pathname.endsWith('/events')) return undefined;
    app.update(withPending([{ ...approval, readAt: occurredAt }, second], '9007199254740993'), false);
    return json({ revision: '9007199254740993', counts: { unreadCount: 1, pendingCount: 2, ignoredPendingCount: 0 },
      changedIds: [approval.id] });
  });
  fireEvent.click((await within(dialog).findAllByRole('button', { name: /^待审批/ }))[0]);
  await waitFor(() => expect(app.writes).toHaveLength(1));
  expect((app.writes[0] as { ids: string[] }).ids).toEqual([approval.id, second.id]);
  expect(await screen.findByText(/部分事项.*未能/)).toBeInTheDocument();
});

// 第一批已经确认、第二批两次失败时不能重复前一批或悄悄发送后续批次。
it('keeps the confirmed first batch and warns after the second batch fails twice', async () => {
  const pending = [approval, ...Array.from({ length: 100 }, (_, index) => ({ ...approval,
    id: `failed-batch-${index}`, sourceId: `failed-batch-source-${index}` }))];
  const initial = withPending(pending);
  const app = setup(initial);
  const dialog = await openInbox();
  let eventAttempts = 0;
  app.useResponses((url) => {
    if (url.pathname.endsWith('/events')) {
      eventAttempts += 1;
      return eventAttempts > 1 ? error('INTERNAL_ERROR', 500) : undefined;
    }
    if (url.searchParams.get('sessionId') !== approval.sessionId) return undefined;
    const view = url.searchParams.get('view');
    if (!view) return json({ ...initial, pending: pending.slice(0, 100) });
    if (view === 'pending') return url.searchParams.has('cursor')
      ? json({ ...initial, pending: pending.slice(100), nextCursor: null })
      : json({ ...initial, pending: pending.slice(0, 100), nextCursor: 'next-pending' });
    return undefined;
  });
  fireEvent.click((await within(dialog).findAllByRole('button', { name: /^待审批/ }))[0]);
  await waitFor(() => expect(app.writes).toHaveLength(3));
  const batches = app.writes as Array<{ ids: string[] }>;
  expect(batches.map((batch) => batch.ids.length)).toEqual([100, 1, 1]);
  expect(batches[1].ids).toEqual(batches[2].ids);
  expect(await screen.findByText(/部分事项.*未能/)).toBeInTheDocument();
  app.useResponses(undefined);
  const refreshed = await openInbox();
  await waitFor(() => expect(within(refreshed).getAllByText(/已读 · 仍待处理/)).toHaveLength(100));
});

// 写入已落库但回执丢失时，重试原 ID 并通过服务端读态确认，不扩大候选集。
it('reconciles a lost receipt against the server with the same event ID', async () => {
  const app = setup(withPending([approval]));
  const dialog = await openInbox();
  let attempts = 0;
  app.useResponses((url) => {
    if (!url.pathname.endsWith('/events')) return undefined;
    attempts += 1;
    if (attempts === 1) {
      app.update(withPending([{ ...approval, readAt: occurredAt }], '9007199254740993'), false);
      return error('INTERNAL_ERROR', 500);
    }
    return json({ revision: '9007199254740993', changedIds: [],
      counts: { unreadCount: 0, pendingCount: 1, ignoredPendingCount: 0 } });
  });
  fireEvent.click(await within(dialog).findByRole('button', { name: /^待审批/ }));
  await waitFor(() => expect(app.writes).toHaveLength(2));
  expect(app.writes).toEqual([{ action: 'read', ids: [approval.id] }, { action: 'read', ids: [approval.id] }]);
  await waitFor(() => expect(app.requests.filter((url) => url.searchParams.get('sessionId') === approval.sessionId).length).toBeGreaterThanOrEqual(2));
  expect(screen.queryByText(/部分事项.*未能/)).toBeNull();
});

// 失权首查不能写旧候选，工作台也不能保留原审批卡。
it('clears source cards and writes nothing when session entry is forbidden', async () => {
  const app = setup(withPending([approval]));
  const dialog = await openInbox();
  app.useResponses((url) => url.searchParams.get('sessionId') === approval.sessionId && !url.searchParams.get('view')
    ? error('FORBIDDEN', 403) : undefined);
  fireEvent.click(await within(dialog).findByRole('button', { name: /^待审批/ }));
  expect(await screen.findByText(/无权查看这些事项/)).toBeInTheDocument();
  expect(app.writes).toEqual([]);
  expect(screen.queryByText(/原审批卡的命令/)).toBeNull();
});

// 组内续页 409 后，只重试此前收集到的行，不能把刷新期间新增事项一起标读。
it('keeps the observed event when a group cursor expires during session entry', async () => {
  const failure = { ...approval, id: 'older-failure', kind: 'failed', sourceId: null, title: '运行失败' } as const;
  const group: CodeAttentionGroupDto = { id: failure.id, sessionId: failure.sessionId, kind: 'failed',
    firstAt: occurredAt, lastAt: occurredAt, sourceCount: 2, unreadCount: 2, items: [failure], cursor: 'old-group' };
  const app = setup({ ...withPending([approval]), recent: [group] });
  const dialog = await openInbox();
  const button = await within(dialog).findByRole('button', { name: /^待审批/ });
  app.useResponses((url) => url.pathname.endsWith(`/groups/${group.id}`)
    ? error('ATTENTION_CURSOR_STALE', 409) : undefined);
  fireEvent.click(button);
  await waitFor(() => expect(app.writes.some((write) =>
    (write as { ids?: string[] }).ids?.includes(approval.id))).toBe(true));
});

// 服务端错误地重复组内游标时应停止翻页，仍可标读已观察到的行。
it('stops a repeated group cursor instead of retrying it indefinitely', async () => {
  const failure = { ...approval, id: 'cursor-failure', kind: 'failed', sourceId: null, title: '运行失败' } as const;
  const group: CodeAttentionGroupDto = { id: failure.id, sessionId: failure.sessionId, kind: 'failed',
    firstAt: occurredAt, lastAt: occurredAt, sourceCount: 2, unreadCount: 2, items: [failure], cursor: 'repeated' };
  const app = setup({ ...withPending([approval]), recent: [group] });
  const dialog = await openInbox();
  let calls = 0;
  app.useResponses((url) => {
    if (!url.pathname.endsWith(`/groups/${group.id}`)) return undefined;
    calls += 1;
    return calls < 5 ? json(group) : error('ATTENTION_CURSOR_STALE', 409);
  });
  fireEvent.click(await within(dialog).findByRole('button', { name: /^待审批/ }));
  await waitFor(() => expect(app.writes.some((write) =>
    (write as { ids?: string[] }).ids?.includes(approval.id))).toBe(true));
  expect(calls).toBe(1);
  const refreshed = await openInbox();
  expect(await within(refreshed).findByRole('alert')).toHaveTextContent('部分事项未能标为已读');
});

// 同一访问的待办分区续页重复游标时，不能重复请求或越过原访问边界。
it('stops a repeated pending-page cursor and marks only observed events', async () => {
  const pending = [approval, ...Array.from({ length: 99 }, (_, index) => ({ ...approval,
    id: `pending-${index}`, sourceId: `source-${index}` }))];
  const app = setup(withPending(pending));
  const dialog = await openInbox();
  let calls = 0;
  app.useResponses((url) => {
    if (url.searchParams.get('sessionId') !== approval.sessionId || url.searchParams.get('view') !== 'pending') return undefined;
    calls += 1;
    return calls < 5 ? json({ ...withPending(pending), nextCursor: 'repeated-page' }) : error('ATTENTION_CURSOR_STALE', 409);
  });
  fireEvent.click((await within(dialog).findAllByRole('button', { name: /^待审批/ }))[0]);
  await waitFor(() => expect(app.writes.some((write) =>
    (write as { ids?: string[] }).ids?.includes(approval.id))).toBe(true));
  expect(calls).toBe(2);
});

// 即使错误游标每次都改变，单次访问也有分页总预算。
it('limits session pagination even when invalid cursors keep changing', async () => {
  const failure = { ...approval, id: 'budget-failure', kind: 'failed', sourceId: null, title: '运行失败' } as const;
  const group: CodeAttentionGroupDto = { id: failure.id, sessionId: failure.sessionId, kind: 'failed',
    firstAt: occurredAt, lastAt: occurredAt, sourceCount: 2, unreadCount: 2, items: [failure], cursor: 'start' };
  const app = setup({ ...withPending([approval]), recent: [group] });
  const dialog = await openInbox();
  let calls = 0;
  app.useResponses((url) => {
    if (!url.pathname.endsWith(`/groups/${group.id}`)) return undefined;
    calls += 1;
    return calls <= 1000 ? json({ ...group, cursor: `next-${calls}` }) : error('ATTENTION_CURSOR_STALE', 409);
  });
  fireEvent.click(await within(dialog).findByRole('button', { name: /^待审批/ }));
  await waitFor(() => expect(app.writes.some((write) =>
    (write as { ids?: string[] }).ids?.includes(approval.id))).toBe(true), { timeout: 10_000 });
  expect(calls).toBe(1000);
});

// 默认明细页没有旧来源时，从铃铛直达仍须精确请求并展示原审批与提问卡。
it.each(['approval', 'question'] as const)('loads an old %s by its source ID outside the default page', async (kind) => {
  const target = kind === 'approval' ? approval : question;
  const source = kind === 'approval'
    ? { id: target.sourceId, codeSessionId: target.sessionId, workerReqId: 'test-worker',
      actionType: 'terminal_exec', commandText: '旧审批原卡', status: 'pending', createdAt: occurredAt }
    : { id: target.sourceId, codeSessionId: target.sessionId, reqId: 'test-request', title: '旧提问原卡',
      questions: [], status: 'pending', createdAt: occurredAt };
  const app = setup(withPending([target]), '/chat', undefined, (url) => {
    if (url.pathname === '/api/v1/code/approvals' || url.pathname.endsWith('/questions')) {
      return json({ items: url.searchParams.get('sourceId') === target.sourceId ? [source] : [] });
    }
    return undefined;
  });
  const dialog = await openInbox();
  fireEvent.click(await within(dialog).findByRole('button', { name: kind === 'approval' ? /待审批/ : /待回答/ }));
  expect(await screen.findByText(kind === 'approval' ? /旧审批原卡/ : /旧提问原卡/)).toBeInTheDocument();
  expect(app.sourceRequests.some((url) => url.searchParams.get('sourceId') === target.sourceId &&
    (kind === 'question' || url.searchParams.get('sessionId') === target.sessionId))).toBe(true);
});

// 实时结清在原事项旧列表返回之前发生时，迟到的 pending 不能恢复可操作审批。
it('does not revive an approval when a stale session response follows its resolved frame', async () => {
  const oldApproval = { id: approval.sourceId, codeSessionId: approval.sessionId, workerReqId: 'test-worker',
    actionType: 'terminal_exec', commandText: '竞态审批原卡', status: 'pending', createdAt: occurredAt };
  const releases: Array<(response: Response) => void> = [];
  const app = setup(withPending([approval]), '/chat', undefined, (url) => {
    if (url.pathname !== '/api/v1/code/approvals') return undefined;
    if (url.searchParams.get('sessionId') === approval.sessionId) {
      return new Promise<Response>((resolve) => { releases.push(resolve); });
    }
    return json({ items: [oldApproval] });
  });
  const dialog = await openInbox();
  fireEvent.click(await within(dialog).findByRole('button', { name: /待审批/ }));
  await waitFor(() => {
    expect(releases.length).toBeGreaterThanOrEqual(2);
    expect(app.sourceRequests.some((url) => url.searchParams.get('sourceId') === approval.sourceId)).toBe(true);
  });
  app.emit({ type: 'code.approval.resolved', timestamp: occurredAt,
    payload: { approvalId: approval.sourceId, codeSessionId: approval.sessionId, status: 'approved' } });
  await act(async () => { for (const release of releases) release(json({ items: [oldApproval] })); });
  await waitFor(() => expect(screen.queryByText('永久等待人工审批')).toBeNull());
});

// 切换会话时，旧访问的首屏回包不能为被离开的会话发出标读。
it('cancels the previous visit before a delayed session read returns', async () => {
  const app = setup();
  const dialog = await openInbox();
  let release!: (response: Response) => void;
  app.useResponses((url) => url.searchParams.get('sessionId') === approval.sessionId && !url.searchParams.get('view')
    ? new Promise<Response>((resolve) => { release = resolve; }) : undefined);
  fireEvent.click(await within(dialog).findByRole('button', { name: /^待审批/ }));
  await waitFor(() => expect(release).toBeTypeOf('function'));
  const nextDialog = await openInbox();
  fireEvent.click(await within(nextDialog).findByRole('button', { name: /^待回答/ }));
  await waitFor(() => expect(app.writes.some((write) => (write as { ids?: string[] }).ids?.includes(question.id))).toBe(true));
  await act(async () => release(json(withPending([approval]))));
  expect(app.writes.some((write) => (write as { ids?: string[] }).ids?.includes(approval.id))).toBe(false);
});

// 同账号令牌变化也会同步取消旧访问；旧首屏释放后不能借新令牌发写入。
it('does not continue an old visit after the same owner session changes', async () => {
  const app = setup(withPending([approval]));
  const dialog = await openInbox();
  let release!: (response: Response) => void;
  app.useResponses((url) => url.searchParams.get('sessionId') === approval.sessionId && !url.searchParams.get('view')
    ? new Promise<Response>((resolve) => { release = resolve; }) : undefined);
  fireEvent.click(await within(dialog).findByRole('button', { name: /^待审批/ }));
  await waitFor(() => expect(release).toBeTypeOf('function'));
  app.renewOwnerSession();
  app.useResponses(undefined);
  await act(async () => release(json(withPending([approval]))));
  expect(app.writes).toEqual([]);
});

// 快速连续点击不同待办时，只有最后一次访问可跳转和标读。
it('keeps the newest visit when repeated inbox clicks return out of order', async () => {
  const releases = new Map<string, (response: Response) => void>();
  const app = setup(withPending([approval, question]), '/chat', undefined, (url) => {
    if (!url.pathname.endsWith('/lineage')) return undefined;
    return new Promise<Response>((resolve) => { releases.set(url.pathname, resolve); });
  });
  const dialog = await openInbox();
  fireEvent.click(await within(dialog).findByRole('button', { name: /^待审批/ }));
  fireEvent.click(within(dialog).getByRole('button', { name: /^待回答/ }));
  const approvalPath = `/api/v1/code/sessions/${approval.sessionId}/lineage`;
  const questionPath = `/api/v1/code/sessions/${question.sessionId}/lineage`;
  await waitFor(() => expect(releases.size).toBe(2));
  const session = { id: question.sessionId, title: '最新访问', projectId: 'project', agentId: 'codex',
    status: 'idle', createdAt: occurredAt, updatedAt: occurredAt, relationshipToParent: 'subagent' };
  await act(async () => releases.get(questionPath)!(json({ parent: session, children: [], grandchildren: [] })));
  expect(await screen.findByText('原提问卡')).toBeInTheDocument();
  await act(async () => releases.get(approvalPath)!(json({ parent: { ...session, id: approval.sessionId }, children: [], grandchildren: [] })));
  await waitFor(() => expect(app.writes.some((write) => (write as { ids?: string[] }).ids?.includes(question.id))).toBe(true));
  expect(app.writes.some((write) => (write as { ids?: string[] }).ids?.includes(approval.id))).toBe(false);
  expect(screen.queryByText(/原审批卡的命令/)).toBeNull();
});

// 标读保存发生冲突时有限重试，第二次仍使用同一批事件 ID。
it('retries a conflicted read at most once with the same event IDs', async () => {
  const app = setup(withPending([approval]));
  const dialog = await openInbox();
  let attempts = 0;
  app.useResponses((url) => url.pathname.endsWith('/events') && ++attempts === 1
    ? error('ATTENTION_CURSOR_STALE', 409) : undefined);
  fireEvent.click(await within(dialog).findByRole('button', { name: /^待审批/ }));
  await waitFor(() => expect(app.writes).toEqual([
    { action: 'read', ids: [approval.id] }, { action: 'read', ids: [approval.id] },
  ]));
});

// 原提问回答帧先到时，默认页和精确补查的旧 pending 都不能使表单重新出现。
it('does not revive a question after an answered frame overtakes both source reads', async () => {
  const source = { id: question.sourceId, codeSessionId: question.sessionId, reqId: 'test-request', title: '竞态提问原卡',
    questions: [], status: 'pending', createdAt: occurredAt };
  const releases: Array<(response: Response) => void> = [];
  const app = setup(withPending([question]), '/chat', undefined, (url) => {
    if (url.pathname === `/api/v1/code/sessions/${question.sessionId}/questions`) {
      return new Promise<Response>((resolve) => { releases.push(resolve); });
    }
    return undefined;
  });
  const dialog = await openInbox();
  fireEvent.click(await within(dialog).findByRole('button', { name: /^待回答/ }));
  await waitFor(() => expect(releases).toHaveLength(2));
  app.emit({ type: 'code.question.answered', timestamp: occurredAt, payload: { ...source, status: 'answered' } });
  await act(async () => { for (const release of releases) release(json({ items: [source] })); });
  expect(screen.queryByRole('region', { name: '助手提问' })).toBeNull();
});

// 精确结果为空或不属于目标会话时，不能拿默认页或错误会话的卡伪装成原事项。
it.each(['empty', 'wrong-session'] as const)('rejects an %s precise source result', async (result) => {
  const invalid = { id: approval.sourceId, codeSessionId: 'other-session', workerReqId: 'test-worker',
    actionType: 'terminal_exec', commandText: '不应展示的卡', status: 'pending', createdAt: occurredAt };
  const app = setup(withPending([approval]), '/chat', undefined, (url) => {
    if (url.pathname === '/api/v1/code/approvals') {
      return json({ items: url.searchParams.get('sourceId') && result === 'wrong-session' ? [invalid] : [] });
    }
    return undefined;
  });
  const dialog = await openInbox();
  fireEvent.click(await within(dialog).findByRole('button', { name: /^待审批/ }));
  expect(await screen.findByText('原事项已处理或无法访问')).toBeInTheDocument();
  expect(screen.queryByText(/不应展示的卡/)).toBeNull();
  expect(app.sourceRequests.some((url) => url.searchParams.get('sourceId') === approval.sourceId)).toBe(true);
});

// 切换账号后释放旧账号的原事项响应，家人页面和内存都不能重新显示原卡。
it('discards an old owner source response after switching to a family account', async () => {
  const source = { id: approval.sourceId, codeSessionId: approval.sessionId, workerReqId: 'test-worker',
    actionType: 'terminal_exec', commandText: '仅主人测试原卡', status: 'pending', createdAt: occurredAt };
  const releases: Array<(response: Response) => void> = [];
  const app = setup(withPending([approval]), '/chat', undefined, (url) => {
    if (url.pathname === '/api/v1/code/approvals' && url.searchParams.has('sessionId')) {
      return new Promise<Response>((resolve) => { releases.push(resolve); });
    }
    return undefined;
  });
  const dialog = await openInbox();
  fireEvent.click(await within(dialog).findByRole('button', { name: /^待审批/ }));
  await waitFor(() => expect(app.sourceRequests.some((url) => url.searchParams.get('sourceId') === approval.sourceId)).toBe(true));
  app.switchTo(member);
  await screen.findByText('无访问权限');
  await act(async () => { for (const release of releases) release(json({ items: [source] })); });
  expect(screen.queryByText(/仅主人测试原卡/)).toBeNull();
  expect(screen.queryByRole('button', { name: /打开「需要你」/ })).toBeNull();
});

// 重连先撤下旧待处理卡，再按原来源重查；服务端空结果不应恢复卡片。
it('rechecks the target after reconnect before showing it as pending again', async () => {
  const app = setup(withPending([approval]));
  const dialog = await openInbox();
  fireEvent.click(await within(dialog).findByRole('button', { name: /^待审批/ }));
  expect(await screen.findByText(/原审批卡的命令/)).toBeInTheDocument();
  const before = app.sourceRequests.length;
  app.useSourceResponses((url) => url.pathname === '/api/v1/code/approvals' ? json({ items: [] }) : undefined);
  app.reconnect();
  await waitFor(() => expect(app.sourceRequests.length).toBeGreaterThan(before));
  await waitFor(() => expect(screen.queryByText(/原审批卡的命令/)).toBeNull());
  expect(screen.queryByText('永久等待人工审批')).toBeNull();
});

// 已结清提问的旧请求帧或落后查询不能重新打开回答表单。
it('keeps a question settled across an old request frame and a later stale fetch', async () => {
  const source = { id: question.sourceId, codeSessionId: question.sessionId, reqId: 'test-request', title: '旧提问帧',
    questions: [], status: 'pending', createdAt: occurredAt };
  const app = setup(withPending([question]), '/chat', undefined, (url) =>
    url.pathname === `/api/v1/code/sessions/${question.sessionId}/questions` ? json({ items: [source] }) : undefined);
  const dialog = await openInbox();
  fireEvent.click(await within(dialog).findByRole('button', { name: /^待回答/ }));
  expect(await screen.findByText('旧提问帧')).toBeInTheDocument();
  app.emit({ type: 'code.question.answered', timestamp: occurredAt, payload: { ...source, status: 'answered' } });
  const before = app.sourceRequests.length;
  app.emit({ type: 'code.question.requested', timestamp: occurredAt, payload: source });
  await waitFor(() => expect(app.sourceRequests.length).toBeGreaterThan(before));
  expect(screen.queryByRole('region', { name: '助手提问' })).toBeNull();
});

// 从聊天切回同一工作台会话时，旧视图中的请求被丢弃后仍需发起当前视图的读取。
it('reloads source cards when navigating to the same session during an in-flight read', async () => {
  const source = { id: approval.sourceId, codeSessionId: approval.sessionId, workerReqId: 'test-worker',
    actionType: 'terminal_exec', commandText: '切换后的审批卡', status: 'pending', createdAt: occurredAt };
  let release!: (response: Response) => void;
  let sessionReads = 0;
  setup(withPending([approval]), '/chat', undefined, (url) => {
    if (url.pathname !== '/api/v1/code/approvals') return undefined;
    if (!url.searchParams.has('sessionId')) return json({ items: [] });
    sessionReads += 1;
    if (sessionReads === 1) return new Promise<Response>((resolve) => { release = resolve; });
    return json({ items: [source] });
  });
  await waitFor(() => expect(release).toBeTypeOf('function'));
  act(() => {
    window.history.pushState({}, '', '/code');
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  await act(async () => release(json({ items: [source] })));
  expect(await screen.findByText(/切换后的审批卡/)).toBeInTheDocument();
  expect(sessionReads).toBeGreaterThanOrEqual(2);
});
