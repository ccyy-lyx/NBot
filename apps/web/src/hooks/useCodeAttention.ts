/** 主人收件箱与同账号设备对账。所有页面、标读和写入都绑定当前账号及服务器版本。 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { ErrorCode, type CodeAttentionEventDto, type CodeAttentionGroupDto, type CodeAttentionListDto } from '@nbot/shared';
import { ApiClientError, type CodeAttentionSummary, type NBotApiClient } from '../lib/api';
import { readCodeAttentionChange, type WsListener, type WsStateListener } from '../lib/wsClient';

const sections = ['pending', 'recent', 'ignored'] as const;
export type AttentionSection = typeof sections[number];
type SectionPages = Record<AttentionSection, CodeAttentionListDto>;
type Snapshot = {
  summary: CodeAttentionSummary | null;
  pages: SectionPages | null;
  groups: Record<string, CodeAttentionGroupDto>;
  loading: boolean;
  busy: string | null;
  error: string | null;
  denied: boolean;
};

const emptySnapshot: Snapshot = {
  summary: null, pages: null, groups: {}, loading: false, busy: null, error: null, denied: false,
};
const listError = '暂时无法读取收件箱，请重试。';
const staleCursorCode = 'ATTENTION_CURSOR_STALE';
const stale = (error: unknown) => error instanceof ApiClientError && error.status === 409 && error.code === staleCursorCode;
const settled = (error: unknown) => error instanceof ApiClientError && error.status === 409 && error.code === ErrorCode.ALREADY_RESOLVED;
const missing = (error: unknown) => error instanceof ApiClientError && error.status === 404;

function createScope() {
  return { snapshot: emptySnapshot, controller: new AbortController(), revision: 0n, request: 0, open: false };
}

interface Options {
  api: NBotApiClient;
  ownerId: string | null;
  open: boolean;
  subscribeWs: (listener: WsListener) => () => void;
  subscribeWsState: (listener: WsStateListener) => () => void;
}

export function useCodeAttention({ api, ownerId, open, subscribeWs, subscribeWsState }: Options) {
  const scope = useMemo(createScope, [api, ownerId]);
  const [rendered, setRendered] = useState({ scope, snapshot: emptySnapshot });
  const snapshot = rendered.scope === scope ? rendered.snapshot : emptySnapshot;

  const publish = useCallback((patch: Partial<Snapshot>) => {
    scope.snapshot = { ...scope.snapshot, ...patch };
    setRendered({ scope, snapshot: scope.snapshot });
  }, [scope]);

  const handleFailure = useCallback((error: unknown, text: string | null) => {
    if (error instanceof ApiClientError && error.status === 403) {
      // 清空快照并取消所有本账号在途请求，避免迟到响应恢复主人数据。
      scope.controller.abort();
      publish({ ...emptySnapshot, denied: true });
    } else if (text) {
      publish({ error: text });
    }
  }, [publish, scope]);

  const refresh = useCallback(async () => {
    const signal = scope.controller.signal;
    if (!ownerId || signal.aborted) return;
    const request = ++scope.request;
    const includePages = scope.open;
    publish({ loading: includePages, error: null });

    try {
      // 计数和分区可能跨事务读到不同版本。重新对账一次，保证首屏来自同一版。
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const [summary, pages] = await Promise.all([
          api.getCodeAttentionCounts(signal),
          includePages ? Promise.all(sections.map((view) => api.listCodeAttention({ view }, signal))) : null,
        ]);
        if (signal.aborted || request !== scope.request) return;
        const revision = BigInt(summary.revision);
        const newest = (pages ?? []).reduce((latest, page) => {
          const pageRevision = BigInt(page.revision);
          return pageRevision > latest ? pageRevision : latest;
        }, revision);
        if (newest > scope.revision) scope.revision = newest;
        if (revision < scope.revision || pages?.some((page) => BigInt(page.revision) !== revision)) continue;
        scope.revision = revision;
        if (pages) {
          const [pending, recent, ignored] = pages;
          publish({ summary, pages: { pending, recent, ignored }, groups: {}, loading: false });
        } else {
          publish({ summary, loading: false });
        }
        return;
      }
      publish({ error: listError, loading: false });
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof ApiClientError && error.status === 403) {
        handleFailure(error, null);
      } else if (request === scope.request) {
        publish({ error: listError, loading: false });
      }
    }
  }, [api, ownerId, scope, publish, handleFailure]);

  useEffect(() => {
    if (!ownerId) return;
    scope.controller = new AbortController();
    scope.revision = 0n;
    publish(emptySnapshot);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      if (scope.controller.signal.aborted || timer !== undefined) return;
      timer = setTimeout(() => {
        timer = undefined;
        void refresh();
      }, 40);
    };
    const stopEvents = subscribeWs((event) => {
      if (event.type === 'ws.connected') schedule();
      const change = readCodeAttentionChange(event);
      if (!change || scope.controller.signal.aborted) return;
      // 版本号超过 JS 安全整数范围。失效帧先抬高水位，再合并短时间内的重拉。
      const revision = BigInt(change.revision);
      if (revision < scope.revision) return;
      scope.revision = revision;
      if (change.refetchAll && (!scope.snapshot.summary || BigInt(scope.snapshot.summary.revision) < revision)) {
        publish({ summary: null, pages: null, groups: {} });
      }
      schedule();
    });
    let reconnecting = false;
    const stopStates = subscribeWsState((state) => {
      if (state === 'offline' || state === 'connecting') reconnecting = true;
      else if (reconnecting) {
        reconnecting = false;
        schedule();
      }
    });
    const onVisibility = () => {
      if (document.visibilityState === 'visible') schedule();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      scope.controller.abort();
      clearTimeout(timer);
      stopEvents();
      stopStates();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [ownerId, scope, publish, refresh, subscribeWs, subscribeWsState]);

  useEffect(() => {
    scope.open = open;
    void refresh();
  }, [scope, open, refresh]);

  // 翻页只能追加到发请求的快照；游标失效时统一回到当前各分区首屏。
  const loadPage = async (view: AttentionSection) => {
    const { pages, busy, loading } = scope.snapshot;
    const page = pages?.[view];
    const signal = scope.controller.signal;
    if (!pages || !page?.nextCursor || busy || loading || signal.aborted) return;
    publish({ busy: view, error: null });
    try {
      const next = await api.listCodeAttention({ view, cursor: page.nextCursor }, signal);
      if (signal.aborted) return;
      if (scope.snapshot.pages !== pages) return;
      const revision = BigInt(next.revision);
      if (revision > scope.revision) scope.revision = revision;
      if (next.revision !== page.revision || revision < scope.revision) {
        await refresh();
        return;
      }
      publish({ pages: { ...pages, [view]: { ...next, [view]: [...page[view], ...next[view]] } } });
    } catch (error) {
      if (signal.aborted) return;
      if (stale(error)) await refresh();
      else handleFailure(error, listError);
    } finally {
      if (!signal.aborted) publish({ busy: null });
    }
  };

  const loadGroup = async (id: string, more: boolean) => {
    const { pages, groups, busy, loading } = scope.snapshot;
    const group = groups[id] ?? pages?.recent.recent.find((item) => item.id === id);
    const revision = pages?.recent.revision;
    const signal = scope.controller.signal;
    if (!group || !revision || busy || loading || signal.aborted || (more && !group.cursor)) return;
    publish({ busy: id, error: null });
    try {
      const next = await api.getCodeAttentionGroup(id, { revision, cursor: more ? group.cursor ?? undefined : undefined }, signal);
      if (signal.aborted || scope.snapshot.pages !== pages) return;
      if (BigInt(revision) < scope.revision) {
        await refresh();
        return;
      }
      publish({ groups: { ...groups, [id]: { ...next, items: more ? [...group.items, ...next.items] : next.items } } });
    } catch (error) {
      if (signal.aborted) return;
      if (stale(error) || missing(error)) await refresh();
      else handleFailure(error, listError);
    } finally {
      if (!signal.aborted) publish({ busy: null });
    }
  };

  const update = async (change: { quiet: boolean } | { id: string; action: 'read' | 'ignore' | 'unignore' }) => {
    const signal = scope.controller.signal;
    if (!ownerId || signal.aborted || scope.snapshot.busy) return;
    publish({ busy: 'quiet' in change ? 'quiet' : change.id, error: null });
    try {
      const summary = 'quiet' in change
        ? await api.patchCodeAttentionPreferences(change.quiet, signal)
        : await api.patchCodeAttentionEvents(change.action, [change.id], signal);
      if (signal.aborted) return;
      const revision = BigInt(summary.revision);
      if (revision > scope.revision) scope.revision = revision;
      await refresh();
    } catch (error) {
      if (signal.aborted) return;
      if (stale(error) || settled(error) || missing(error)) await refresh();
      else handleFailure(error, '未能保存收件箱设置，请重试。');
    } finally {
      if (!signal.aborted) publish({ busy: null });
    }
  };

  /** 会话真实加载后只标读同一读取快照中的精确行。 */
  const markSessionRead = useCallback(async (sessionId: string, selected?: CodeAttentionEventDto, visitSignal?: AbortSignal) => {
    const signal = scope.controller.signal;
    const stopped = () => signal.aborted || visitSignal?.aborted;
    if (!ownerId || stopped()) return;
    try {
      const ids = new Set<string>();
      if (selected && !selected.readAt) ids.add(selected.id);
      // 从当前会话首屏建立边界，后续分区分页和组内分页必须仍属于这一版。
      const first = await api.listCodeAttention({ sessionId, limit: 100 }, signal);
      if (stopped() || BigInt(first.revision) < scope.revision) return;
      const add = (items: CodeAttentionEventDto[]) => {
        for (const item of items) if (!item.readAt) ids.add(item.id);
      };
      const collectRecent = async (groups: CodeAttentionGroupDto[]) => {
        for (let group of groups) {
          add(group.items);
          while (group.cursor && !stopped()) {
            group = await api.getCodeAttentionGroup(group.id, { revision: first.revision, cursor: group.cursor, limit: 100 }, signal);
            add(group.items);
          }
        }
      };
      await Promise.all((['pending', 'recent'] as const).map(async (view) => {
        if (first[view].length < 100) {
          if (view === 'pending') add(first.pending);
          else await collectRecent(first.recent);
          return;
        }
        let cursor: string | undefined;
        do {
          const page = await api.listCodeAttention({ sessionId, view, limit: 100, cursor }, signal);
          if (page.revision !== first.revision) throw new ApiClientError(409, {
            code: staleCursorCode, message: 'Session snapshot changed', userMessage: listError,
          });
          if (view === 'pending') add(page.pending);
          else await collectRecent(page.recent);
          cursor = page.nextCursor ?? undefined;
        } while (cursor && !stopped());
      }));
      if (stopped() || BigInt(first.revision) < scope.revision) return;
      const unread = [...ids];
      for (let offset = 0; offset < unread.length && !stopped(); offset += 100) {
        const result = await api.patchCodeAttentionEvents('read', unread.slice(offset, offset + 100), signal);
        if (stopped()) return;
        const revision = BigInt(result.revision);
        if (revision > scope.revision) scope.revision = revision;
      }
      if (unread.length && !stopped()) await refresh();
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof ApiClientError && error.status === 403) handleFailure(error, null);
      else if (!stopped() && (stale(error) || settled(error) || missing(error))) await refresh();
    }
  }, [api, ownerId, scope, handleFailure, refresh]);

  return { ...snapshot, refresh, loadPage, loadGroup, update, markSessionRead };
}
