import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useEffect } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import type { AuthResp, CodeAttentionEventDto, CodeAttentionGroupDto, CodeAttentionListDto, UserSummary, WsEvent } from '@nbot/shared';
import { AppContent } from '../src/App';
import { AuthProvider, useAuth } from '../src/context/AuthContext';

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

function setup(initial = withPending([approval, question]), initialPath = '/chat', initialResponse?: (url: URL) => Response) {
  let snapshot = initial;
  let notify!: (event: WsEvent) => void;
  let switchUser!: (session: AuthResp) => void;
  let getAttention: ((url: URL) => Response | Promise<Response> | undefined) | undefined = initialResponse;
  const writes: unknown[] = [];
  const requests: URL[] = [];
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
  render(<AuthProvider initialSession={auth()} disableAutoWs><Bridge /><AppContent initialPath={initialPath} /></AuthProvider>);
  return {
    writes, requests,
    update(next: CodeAttentionListDto, notifyPeers = true) {
      snapshot = next;
      if (notifyPeers) act(() => notify({ type: 'code.attention.changed', timestamp: occurredAt,
        payload: { revision: next.revision, affectedIds: [], refetchAll: false } }));
    },
    useResponses(handler: typeof getAttention) { getAttention = handler; },
    switchTo(next: UserSummary) { act(() => switchUser(auth(next))); },
    reconnect() { act(() => notify({ type: 'ws.connected', timestamp: occurredAt, payload: { userId: owner.id, role: owner.role } })); },
  };
}

afterEach(() => {
  window.history.replaceState({}, '', '/');
  window.localStorage.clear();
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
