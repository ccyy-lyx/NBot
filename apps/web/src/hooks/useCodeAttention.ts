/** 主人收件箱与同账号设备对账。所有页面、标读和写入都绑定当前账号及服务器版本。 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ErrorCode, type CodeAttentionEventDto, type CodeAttentionGroupDto, type CodeAttentionListDto } from '@nbot/shared';
import { ApiClientError, getApiBaseUrl, isCanonicalPermissionGeneration, type CodeAttentionSummary, type NBotApiClient } from '../lib/api';
import type { NotificationAttentionSnapshot } from '../lib/nativeBridge';
import { readCodeAttentionChange, type WsListener, type WsStateListener } from '../lib/wsClient';
import type { AttentionContextMetadata } from '../lib/wsClient';

const sections = ['pending', 'recent', 'ignored'] as const;
export type AttentionSection = typeof sections[number];
type SectionPages = Record<AttentionSection, CodeAttentionListDto>;
type RequestIdentity = NonNullable<ReturnType<NBotApiClient['captureRequestIdentity']>>;
export type AttentionRenderedEntry = Readonly<{
  selected: CodeAttentionEventDto;
  revision: string;
  visibleRows: readonly CodeAttentionEventDto[];
}>;
export type AttentionVisit = Readonly<{
  id: number;
  ownerId: string;
  sessionId: string;
  identity: RequestIdentity;
  revision: string | null;
  knownIds: readonly string[];
  selected?: CodeAttentionEventDto;
  controller: AbortController;
}>;
type UnknownWriteAction = 'read' | 'ignore' | 'unignore' | 'quiet';
/** 未知写回执保存原事项、动作、原请求归属与预期终态，仅显式核对入口可据此解除阻挡。 */
export type AttentionUnknownWrite = Readonly<{
  id: string;
  action: UnknownWriteAction;
  origin: RequestIdentity;
  expectedState: Readonly<{ readAt?: true; ignoredAt?: boolean; quiet?: boolean }>;
  dataEpoch: string | null;
  permissionGeneration: string | null;
  message: string;
}>;
type Snapshot = {
  summary: CodeAttentionSummary | null;
  pages: SectionPages | null;
  groups: Record<string, CodeAttentionGroupDto>;
  loading: boolean;
  busy: string | null;
  error: string | null;
  denied: boolean;
  preparation: 'pending' | 'ready' | 'failed';
  visitWarning: { visitId: number; sessionId: string; message: string } | null;
  /** 写回执丢失后只读核对仍未确认：后台刷新绝不解除，仅用户显式核对确认生效后清除。 */
  unknownWrite: AttentionUnknownWrite | null;
};

const emptySnapshot: Snapshot = {
  summary: null, pages: null, groups: {}, loading: false, busy: null, error: null, denied: false,
  preparation: 'pending', visitWarning: null, unknownWrite: null,
};
const listError = '暂时无法读取收件箱，请重试。';
const staleCursorCode = 'ATTENTION_CURSOR_STALE';
const unconfirmedWriteMessage = '操作结果未确认，请先刷新核对。';
const confirmedWriteMessage = '操作结果已确认，页面已同步';
const missingPermissionMaterialsMessage = '当前权限信息尚未就绪，请先刷新后再操作。';
// 单次会话访问的分页请求有总上限，服务端异常游标不能造成无限循环。
const maxSessionReadPages = 1000;
const stale = (error: unknown) => error instanceof ApiClientError && error.status === 409 && error.code === staleCursorCode;
const epochStale = (error: unknown) => error instanceof ApiClientError && error.status === 409 && error.code === 'ATTENTION_DATA_EPOCH_STALE';
const permissionStale = (error: unknown) => error instanceof ApiClientError && error.status === 409 && error.code === 'ATTENTION_PERMISSION_GENERATION_STALE';
const unknownWriteResult = (error: unknown) => error instanceof ApiClientError &&
  (error.outcomeUnknown || (error.status === 0 && error.code !== 'SERVICE_CHANGED'));
const settled = (error: unknown) => error instanceof ApiClientError && error.status === 409 && error.code === ErrorCode.ALREADY_RESOLVED;
const missing = (error: unknown) => error instanceof ApiClientError && error.status === 404;

/** 从收件箱响应或实时帧读取可选的协议上下文，用于拒绝旧代响应进入新代。 */
function extractAttentionContext(value: unknown): AttentionContextMetadata {
  if (!value || typeof value !== 'object') return {};
  const record = value as Record<string, unknown>;
  const meta: AttentionContextMetadata = {};
  if (typeof record.sid === 'string' && record.sid) meta.sid = record.sid;
  if (typeof record.dataEpoch === 'string' && record.dataEpoch) meta.dataEpoch = record.dataEpoch;
  if (typeof record.permissionGeneration === 'string' && record.permissionGeneration) {
    meta.permissionGeneration = record.permissionGeneration;
  }
  return meta;
}

type AttentionContextComparison = 'none' | 'changed' | 'stale';

/** 比较响应/帧携带的上下文与当前缓存键；错代旧帧直接丢弃，权限代只接受单调递增。 */
function compareAttentionContext(
  meta: AttentionContextMetadata,
  current: AttentionContextMetadata | undefined,
  source: 'response' | 'frame',
): AttentionContextComparison {
  if (!current) return 'none';
  if (meta.sid) {
    if (current.sid && meta.sid !== current.sid) return 'stale';
    if (!current.sid) return 'changed';
  }
  if (meta.dataEpoch) {
    if (!current.dataEpoch) return 'changed';
    if (meta.dataEpoch !== current.dataEpoch) return source === 'frame' ? 'stale' : 'changed';
  }
  if (meta.permissionGeneration) {
    if (!current.permissionGeneration) return 'changed';
    if (meta.permissionGeneration !== current.permissionGeneration) {
      let currentGeneration: bigint | null = null;
      let nextGeneration: bigint | null = null;
      try {
        currentGeneration = BigInt(current.permissionGeneration);
        nextGeneration = BigInt(meta.permissionGeneration);
      } catch {
        currentGeneration = null;
        nextGeneration = null;
      }
      if (currentGeneration === null || nextGeneration === null || nextGeneration <= currentGeneration) return 'stale';
      return 'changed';
    }
  }
  return 'none';
}

function createScope(contextKey: string, dataEpoch: string | null = null) {
  return { contextKey, snapshot: emptySnapshot, controller: new AbortController(), revision: 0n, request: 0, open: false,
    dataEpoch, readWarning: null as string | null, visitSequence: 0, visit: null as AttentionVisit | null,
    activatedVisit: null as number | null };
}

interface Options {
  api: NBotApiClient;
  ownerId: string | null;
  authGeneration: number;
  open: boolean;
  /** 服务地址/账号/登录代/权限代/数据代共同形成的换代键；变化时同步清请求、列表和访问。 */
  contextKey?: string;
  attentionContext?: AttentionContextMetadata;
  /** 显式协议模式：new 时缺任一写材料都阻断且绝不回退旧端点；未传才按已证新版身份推断。 */
  protocolMode?: 'new' | 'legacy';
  onObserveAttentionContext?: (meta: AttentionContextMetadata, source: 'response' | 'frame') => void;
  subscribeWs: (listener: WsListener) => () => void;
  subscribeWsState: (listener: WsStateListener) => () => void;
  onDenied: () => void;
  onSessionUnavailable: (sessionId: string) => void;
}

export function useCodeAttention({ api, ownerId, authGeneration, open, contextKey, attentionContext, protocolMode,
  onObserveAttentionContext, subscribeWs, subscribeWsState, onDenied, onSessionUnavailable }: Options) {
  const scopeKey = contextKey ?? `${ownerId ?? ''}:${authGeneration}`;
  const scope = useMemo(
    () => ({ ...createScope(scopeKey, attentionContext?.dataEpoch ?? null), api }),
    [api, scopeKey, attentionContext?.dataEpoch]
  );
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const contextRef = useRef(attentionContext);
  contextRef.current = attentionContext;
  // 显式新版模式优先；未传时仅当 sid/dataEpoch/permissionGeneration 三项全无才保留旧兼容夹具分支。
  const newProtocol = protocolMode === 'new' || (protocolMode !== 'legacy' && Boolean(
    attentionContext?.sid || attentionContext?.dataEpoch || attentionContext?.permissionGeneration ||
    scope.dataEpoch || contextRef.current?.sid || contextRef.current?.dataEpoch || contextRef.current?.permissionGeneration
  ));
  const [rendered, setRendered] = useState({ scope, snapshot: emptySnapshot });
  const snapshot = rendered.scope === scope ? rendered.snapshot : emptySnapshot;

  /** 响应携带新上下文时交给上层换代；旧代响应或同批不一致响应直接丢弃。 */
  const responseChangedContext = useCallback((responses: unknown[]): boolean => {
    const meta: AttentionContextMetadata = {};
    for (const response of responses) {
      const next = extractAttentionContext(response);
      for (const key of ['sid', 'dataEpoch', 'permissionGeneration'] as const) {
        const value = next[key];
        if (!value) continue;
        if (meta[key] && meta[key] !== value) return true;
        meta[key] = value;
      }
    }
    if (!Object.keys(meta).length) return false;
    const comparison = compareAttentionContext(meta, contextRef.current, 'response');
    if (comparison === 'stale') return true;
    if (comparison === 'changed') {
      if (onObserveAttentionContext) onObserveAttentionContext(meta, 'response');
      return Boolean(onObserveAttentionContext);
    }
    // 当前呈现快照已证的原数据代：忽略/撤销从这里冻结并随请求及续期补送保持原值。
    if (meta.dataEpoch) scope.dataEpoch = meta.dataEpoch;
    return false;
  }, [onObserveAttentionContext, scope]);

  const publish = useCallback((patch: Partial<Snapshot>) => {
    scope.snapshot = { ...scope.snapshot, ...patch };
    setRendered({ scope, snapshot: scope.snapshot });
  }, [scope]);

  const handleFailure = useCallback((error: unknown, text: string | null) => {
    if (error instanceof ApiClientError && error.status === 403) {
      // 清空快照并取消所有本账号在途请求，避免迟到响应恢复主人数据。
      scope.controller.abort();
      scope.visit?.controller.abort();
      onDenied();
      publish({ ...emptySnapshot, denied: true, preparation: 'failed' });
    } else if (text) {
      publish({ error: text });
    }
  }, [publish, scope, onDenied]);

  /** 后台/只读视图刷新：只更新列表与计数，绝不解除 unknownWrite、提示或 busy 阻挡。 */
  const refreshView = useCallback(async () => {
    const signal = scope.controller.signal;
    if (!ownerId || signal.aborted || scopeRef.current !== scope) return;
    const identity = api.captureRequestIdentity();
    if (!identity || identity.generation !== authGeneration) return;
    const request = ++scope.request;
    const includePages = scope.open;
    /** 后台/只读视图刷新保留既有未确认、访问告警与已确认提示，避免成功快照抹掉提示。 */
    const retainedViewError = () => scope.snapshot.unknownWrite?.message ?? scope.readWarning ??
      (scope.snapshot.error === confirmedWriteMessage ? confirmedWriteMessage : null);
    publish({ loading: includePages, error: retainedViewError() });

    try {
      // 计数和分区可能跨事务读到不同版本。重新对账一次，保证首屏来自同一版。
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const [summary, pages] = await Promise.all([
          api.getCodeAttentionCounts(signal, identity),
          includePages ? Promise.all(sections.map((view) => api.listCodeAttention({ view }, signal, identity))) : null,
        ]);
        if (signal.aborted || request !== scope.request || scopeRef.current !== scope || !api.isRequestIdentityCurrent(identity)) return;
        if (responseChangedContext([summary, ...(pages ?? [])])) {
          if (scopeRef.current === scope) publish({ loading: false });
          return;
        }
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
          publish({ summary, pages: { pending, recent, ignored }, groups: {}, loading: false, preparation: 'ready',
            error: retainedViewError() });
        } else {
          publish({ summary, loading: false, preparation: 'ready', error: retainedViewError() });
        }
        return;
      }
      publish({ error: retainedViewError() ?? listError, loading: false,
        preparation: scope.snapshot.summary ? 'ready' : 'failed' });
    } catch (error) {
      if (signal.aborted || !api.isRequestIdentityCurrent(identity)) return;
      if (error instanceof ApiClientError && error.status === 403) {
        handleFailure(error, null);
      } else if (request === scope.request && scopeRef.current === scope) {
        publish({ error: retainedViewError() ?? listError, loading: false,
          preparation: scope.snapshot.summary ? 'ready' : 'failed' });
      }
    }
  }, [api, ownerId, authGeneration, scope, publish, handleFailure, responseChangedContext]);

  useEffect(() => {
    if (!ownerId) return;
    const controller = new AbortController();
    scope.controller = controller;
    scope.revision = 0n;
    publish(emptySnapshot);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      if (scope.controller.signal.aborted || timer !== undefined) return;
      timer = setTimeout(() => {
        timer = undefined;
        void refreshView();
      }, 40);
    };
    const stopEvents = subscribeWs((event) => {
      if (event.type === 'ws.connected') schedule();
      const change = readCodeAttentionChange(event);
      if (!change || scope.controller.signal.aborted || scopeRef.current !== scope) return;
      const meta: AttentionContextMetadata = {};
      if (change.dataEpoch) meta.dataEpoch = change.dataEpoch;
      if (change.permissionGeneration) meta.permissionGeneration = change.permissionGeneration;
      if (Object.keys(meta).length) {
        const comparison = compareAttentionContext(meta, contextRef.current, 'frame');
        if (comparison === 'stale') return;
        if (comparison === 'changed') {
          onObserveAttentionContext?.(meta, 'frame');
          return;
        }
      }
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
      controller.abort();
      // StrictMode 会立即重建同一 effect；只在真正卸载后终止访问。
      queueMicrotask(() => {
        if (scope.controller === controller) scope.visit?.controller.abort();
      });
      clearTimeout(timer);
      stopEvents();
      stopStates();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [ownerId, scope, publish, refreshView, subscribeWs, subscribeWsState, onObserveAttentionContext]);

  useEffect(() => {
    scope.open = open;
    void refreshView();
  }, [scope, open, refreshView]);

  // 翻页只能追加到发请求的快照；游标失效时统一回到当前各分区首屏。
  const loadPage = async (view: AttentionSection) => {
    const { pages, busy, loading } = scope.snapshot;
    const page = pages?.[view];
    const signal = scope.controller.signal;
    const identity = api.captureRequestIdentity();
    if (!pages || !page?.nextCursor || busy || loading || signal.aborted || scopeRef.current !== scope ||
        !identity || identity.generation !== authGeneration) return;
    publish({ busy: view, error: null });
    try {
      const next = await api.listCodeAttention({ view, cursor: page.nextCursor }, signal, identity);
      if (signal.aborted || !api.isRequestIdentityCurrent(identity) || scopeRef.current !== scope) return;
      if (responseChangedContext([next])) return;
      if (scope.snapshot.pages !== pages) return;
      const revision = BigInt(next.revision);
      if (revision > scope.revision) scope.revision = revision;
      if (next.revision !== page.revision || revision < scope.revision) {
        await refreshView();
        return;
      }
      publish({ pages: { ...pages, [view]: { ...next, [view]: [...page[view], ...next[view]] } } });
    } catch (error) {
      if (signal.aborted || !api.isRequestIdentityCurrent(identity) || scopeRef.current !== scope) return;
      if (stale(error)) await refreshView();
      else handleFailure(error, listError);
    } finally {
      if (!signal.aborted && api.isRequestIdentityCurrent(identity) && scopeRef.current === scope) publish({ busy: null });
    }
  };

  const loadGroup = async (id: string, more: boolean) => {
    const { pages, groups, busy, loading } = scope.snapshot;
    const group = groups[id] ?? pages?.recent.recent.find((item) => item.id === id);
    const revision = pages?.recent.revision;
    const signal = scope.controller.signal;
    const identity = api.captureRequestIdentity();
    if (!group || !revision || busy || loading || signal.aborted || scopeRef.current !== scope ||
        !identity || identity.generation !== authGeneration || (more && !group.cursor)) return;
    publish({ busy: id, error: null });
    try {
      const next = await api.getCodeAttentionGroup(id, { revision, cursor: more ? group.cursor ?? undefined : undefined }, signal, identity);
      if (signal.aborted || !api.isRequestIdentityCurrent(identity) || scopeRef.current !== scope || scope.snapshot.pages !== pages) return;
      if (responseChangedContext([next])) return;
      if (BigInt(revision) < scope.revision) {
        await refreshView();
        return;
      }
      publish({ groups: { ...groups, [id]: { ...next, items: more ? [...group.items, ...next.items] : next.items } } });
    } catch (error) {
      if (signal.aborted || !api.isRequestIdentityCurrent(identity) || scopeRef.current !== scope) return;
      if (stale(error) || missing(error)) await refreshView();
      else handleFailure(error, listError);
    } finally {
      if (!signal.aborted && api.isRequestIdentityCurrent(identity) && scopeRef.current === scope) publish({ busy: null });
    }
  };

  /** 写结果未知时只读核对原事项当前权威状态：覆盖 pending/ignored/recent 及分组明细，不产生任何业务写。 */
  const verifyUnknownEventWrite = useCallback(async (
    unknown: AttentionUnknownWrite,
    verificationIdentity: RequestIdentity,
    signal: AbortSignal,
  ): Promise<'effective' | 'not_effective' | 'unknown'> => {
    const id = unknown.id;
    const action = unknown.action;
    if (action === 'quiet') return 'unknown';
    let observed: CodeAttentionEventDto | undefined;
    let sessionId: string | undefined;
    const pages = scope.snapshot.pages;
    if (pages) {
      const rows = [
        ...pages.pending.pending, ...pages.ignored.ignored,
        ...pages.recent.recent.flatMap((group) => group.items),
      ];
      sessionId = rows.find((item) => item.id === id)?.sessionId;
    }
    if (!sessionId) {
      for (const group of Object.values(scope.snapshot.groups)) {
        const hit = group.items.find((item) => item.id === id);
        if (hit) { sessionId = hit.sessionId; break; }
      }
    }
    const check = (item: CodeAttentionEventDto) => { if (item.id === id) observed = item; };
    let groupBudget = 100;
    const inspectGroup = async (group: CodeAttentionGroupDto, revision: string): Promise<'ok' | 'stop'> => {
      for (const item of group.items ?? []) check(item);
      if (observed) return 'ok';
      let cursor = group.cursor ?? undefined;
      let detailPage = !cursor && group.sourceCount > (group.items?.length ?? 0);
      const seen = new Set<string>();
      for (let guard = 0; guard < 20 && (cursor || detailPage); guard += 1) {
        if (groupBudget <= 0) return 'stop';
        groupBudget -= 1;
        const next = await api.getCodeAttentionGroup(group.id, {
          revision, limit: 100,
          ...(cursor ? { cursor } : {}),
        }, signal, verificationIdentity);
        if (signal.aborted || !api.isRequestIdentityCurrent(verificationIdentity)) return 'stop';
        if (responseChangedContext([next])) return 'stop';
        for (const item of next.items ?? []) check(item);
        if (observed) return 'ok';
        detailPage = false;
        const nextCursor = next.cursor ?? undefined;
        if (!nextCursor || seen.has(nextCursor)) break;
        seen.add(nextCursor);
        cursor = nextCursor;
      }
      return 'ok';
    };
    try {
      for (const view of ['pending', 'ignored', 'recent'] as const) {
        let cursor: string | undefined;
        const seen = new Set<string>();
        for (let pageIndex = 0; pageIndex < 100; pageIndex += 1) {
          const page = await api.listCodeAttention({
            view, limit: 100,
            ...(sessionId ? { sessionId } : {}),
            ...(cursor ? { cursor } : {}),
          }, signal, verificationIdentity);
          if (signal.aborted || !api.isRequestIdentityCurrent(verificationIdentity)) return 'unknown';
          if (responseChangedContext([page])) return 'unknown';
          for (const item of page.pending ?? []) check(item);
          for (const item of page.ignored ?? []) check(item);
          for (const group of page.recent ?? []) for (const item of group.items ?? []) check(item);
          if (observed) break;
          if (view === 'recent') {
            for (const group of page.recent ?? []) {
              const result = await inspectGroup(group, page.revision);
              if (observed) break;
              if (result === 'stop') return 'unknown';
            }
            if (observed) break;
          }
          const nextCursor = page.nextCursor ?? undefined;
          if (!nextCursor || seen.has(nextCursor)) break;
          seen.add(nextCursor);
          cursor = nextCursor;
        }
        if (observed) break;
      }
    } catch {
      return 'unknown';
    }
    if (!observed) return 'unknown';
    if (action === 'read') return observed.readAt ? 'effective' : 'not_effective';
    if (action === 'ignore') return observed.ignoredAt ? 'effective' : 'not_effective';
    return observed.ignoredAt ? 'not_effective' : 'effective';
  }, [api, responseChangedContext, scope]);

  const update = async (change: { quiet: boolean } | { id: string; action: 'read' | 'ignore' | 'unignore' }) => {
    const signal = scope.controller.signal;
    const identity = api.captureRequestIdentity();
    if (!ownerId || signal.aborted || scopeRef.current !== scope || scope.snapshot.busy || scope.snapshot.unknownWrite ||
        !identity || identity.generation !== authGeneration) return;
    // 新版模式：点击时冻结已呈现的数据代与权限代；缺任一必需材料时只读刷新并阻断，绝不回退旧写入口。
    const dataEpoch = scope.dataEpoch ?? contextRef.current?.dataEpoch ?? null;
    const permissionGeneration = contextRef.current?.permissionGeneration ?? null;
    const canonicalPermission = isCanonicalPermissionGeneration(permissionGeneration) ? permissionGeneration : null;
    if (newProtocol && !('quiet' in change) && (!canonicalPermission || !dataEpoch)) {
      publish({ error: missingPermissionMaterialsMessage });
      await refreshView();
      if (scopeRef.current === scope && !signal.aborted) publish({ error: missingPermissionMaterialsMessage });
      return;
    }
    const action: UnknownWriteAction = 'quiet' in change ? 'quiet' : change.action;
    const expectedState = 'quiet' in change
      ? { quiet: change.quiet }
      : change.action === 'read' ? { readAt: true as const } : { ignoredAt: change.action === 'ignore' };
    const pendingUnknown = (): AttentionUnknownWrite => ({
      id: 'quiet' in change ? 'quiet' : change.id,
      action,
      origin: identity,
      expectedState,
      dataEpoch,
      permissionGeneration: canonicalPermission,
      message: unconfirmedWriteMessage,
    });
    const busyLabel = 'quiet' in change ? 'quiet' : change.id;
    publish({ busy: busyLabel, error: null });
    let keepBusy = false;
    try {
      const summary = 'quiet' in change
        ? await api.patchCodeAttentionPreferences(change.quiet, signal, identity)
        : newProtocol
          ? change.action === 'read'
            ? await api.markCodeAttentionEventRead(change.id, signal, identity, permissionGeneration)
            : await api.patchCodeAttentionEvents(change.action, [change.id], signal, identity, dataEpoch, permissionGeneration)
          : change.action === 'read'
            ? await api.patchCodeAttentionEvents('read', [change.id], signal, identity, dataEpoch)
            : await api.patchCodeAttentionEvents(change.action, [change.id], signal, identity, dataEpoch);
      if (signal.aborted || !api.isRequestIdentityCurrent(identity) || scopeRef.current !== scope) return;
      if (responseChangedContext([summary])) return;
      const revision = BigInt(summary.revision);
      if (revision > scope.revision) scope.revision = revision;
      await refreshView();
    } catch (error) {
      if (signal.aborted || !api.isRequestIdentityCurrent(identity) || scopeRef.current !== scope) return;
      if (stale(error) || epochStale(error) || permissionStale(error) || settled(error) || missing(error)) {
        // 409 旧数据代/旧权限代结束原意图：绝不自动续期或重放，只安全重取当前授权状态。
        await refreshView();
        return;
      }
      if (unknownWriteResult(error)) {
        // 写回执丢失：保留原事项/动作/归属与 busy，先只读核对；确认生效才更新，否则明确未确认且不重试。
        const unknown = pendingUnknown();
        const verificationIdentity = api.captureRequestIdentity();
        if (!verificationIdentity || verificationIdentity.generation !== authGeneration ||
            !api.isRequestIdentityCurrent(unknown.origin)) {
          keepBusy = true;
          publish({ error: unconfirmedWriteMessage, unknownWrite: unknown });
          return;
        }
        let outcome: 'effective' | 'not_effective' | 'unknown' = 'unknown';
        if (unknown.action === 'quiet') {
          try {
            const authority = await api.getCodeAttentionCounts(signal, verificationIdentity);
            if (signal.aborted || !api.isRequestIdentityCurrent(verificationIdentity)) return;
            outcome = authority.quiet === expectedState.quiet ? 'effective' : 'not_effective';
          } catch {
            outcome = 'unknown';
          }
        } else {
          outcome = await verifyUnknownEventWrite(unknown, verificationIdentity, signal);
        }
        if (signal.aborted || !api.isRequestIdentityCurrent(identity) || scopeRef.current !== scope) return;
        if (outcome === 'effective') {
          publish({ unknownWrite: null, busy: null, error: confirmedWriteMessage });
          await refreshView();
          if (scopeRef.current === scope && !signal.aborted) publish({ error: confirmedWriteMessage });
          return;
        }
        keepBusy = true;
        publish({ error: unconfirmedWriteMessage, unknownWrite: unknown });
        return;
      }
      handleFailure(error, '未能保存收件箱设置，请重试。');
    } finally {
      if (!keepBusy && !signal.aborted && api.isRequestIdentityCurrent(identity) && scopeRef.current === scope) {
        publish({ busy: null });
      }
    }
  };

  /** 用户显式点击刷新/核对：仅该入口核对原未知写并在确认生效后解除阻挡；后台刷新不经过此函数。 */
  const refresh = useCallback(async () => {
    const unknown = scope.snapshot.unknownWrite;
    if (!unknown) {
      await refreshView();
      return;
    }
    const signal = scope.controller.signal;
    const identity = api.captureRequestIdentity();
    if (!ownerId || signal.aborted || scopeRef.current !== scope || !identity ||
        identity.generation !== authGeneration || !api.isRequestIdentityCurrent(unknown.origin)) {
      await refreshView();
      return;
    }
    let outcome: 'effective' | 'not_effective' | 'unknown' = 'unknown';
    if (unknown.action === 'quiet') {
      try {
        const authority = await api.getCodeAttentionCounts(signal, identity);
        if (signal.aborted || !api.isRequestIdentityCurrent(identity)) return;
        outcome = authority.quiet === unknown.expectedState.quiet ? 'effective' : 'not_effective';
      } catch {
        outcome = 'unknown';
      }
    } else {
      outcome = await verifyUnknownEventWrite(unknown, identity, signal);
    }
    if (signal.aborted || !api.isRequestIdentityCurrent(identity) || scopeRef.current !== scope) return;
    if (outcome === 'effective') {
      publish({ unknownWrite: null, busy: null, error: confirmedWriteMessage });
      await refreshView();
      if (scopeRef.current === scope && !signal.aborted) publish({ error: confirmedWriteMessage });
      return;
    }
    // 未生效或核对失败：保留原事项/归属与清晰的未确认提示，不静默解除、不自动再写。
    const retained: AttentionUnknownWrite = { ...unknown, message: unconfirmedWriteMessage };
    publish({ unknownWrite: retained, busy: unknown.action === 'quiet' ? 'quiet' : unknown.id, error: unconfirmedWriteMessage });
    await refreshView();
    if (scopeRef.current === scope && !signal.aborted) {
      publish({ unknownWrite: retained, busy: unknown.action === 'quiet' ? 'quiet' : unknown.id, error: unconfirmedWriteMessage });
    }
  }, [api, ownerId, authGeneration, scope, publish, refreshView, verifyUnknownEventWrite]);

  /** 点击入口时固定真实服务端版本及当前渲染中已见的行。 */
  const beginVisit = useCallback((sessionId: string, entry?: AttentionRenderedEntry,
    notificationSnapshot?: NotificationAttentionSnapshot | null): AttentionVisit | null => {
    const identity = api.captureRequestIdentity();
    if (!ownerId || !identity || identity.generation !== authGeneration || scopeRef.current !== scope) return null;
    const summary = scope.snapshot.summary;
    const saved = notificationSnapshot && notificationSnapshot.ownerId === ownerId &&
      notificationSnapshot.sessionId === sessionId && notificationSnapshot.apiBase === getApiBaseUrl() &&
      /^(0|[1-9]\d*)$/.test(notificationSnapshot.revision) ? notificationSnapshot.revision : null;
    const revision = notificationSnapshot !== undefined ? saved :
      (summary && BigInt(summary.revision) === scope.revision &&
        (!entry || entry.revision === summary.revision) ? summary.revision : null);
    const known = new Set<string>();
    for (const item of entry?.visibleRows ?? []) {
      if (item.sessionId === sessionId && !item.readAt && !item.ignoredAt) known.add(item.id);
    }
    const selected = entry?.selected.sessionId === sessionId ? entry.selected : undefined;
    if (selected && !selected.readAt && !(summary?.quiet && !selected.ignoredAt &&
        selected.kind !== 'approval' && selected.kind !== 'question')) known.add(selected.id);
    scope.visit?.controller.abort();
    const visit: AttentionVisit = Object.freeze({ id: ++scope.visitSequence, ownerId, sessionId, identity,
      revision, knownIds: Object.freeze([...known]), selected, controller: new AbortController() });
    scope.visit = visit;
    scope.readWarning = null;
    publish({ visitWarning: null, error: null });
    return visit;
  }, [api, ownerId, authGeneration, scope, publish]);

  /** 离开时同步终止旧访问；已进入服务端的请求仍以实际回执为准。 */
  const cancelVisit = useCallback(() => {
    scope.visit?.controller.abort();
    scope.visit = null;
    scope.readWarning = null;
    publish({ visitWarning: null });
  }, [scope, publish]);

  /** 工作台激活后先按冻结版本收集，再分批写入并核对未确认的结果。 */
  const markSessionRead = useCallback(async (visit: AttentionVisit) => {
    // 新版协议（显式 protocolMode 或未传时已证任一身份）一律禁用旧自动 PATCH /events action=read。
    if (newProtocol || contextRef.current?.dataEpoch || scope.dataEpoch) return;
    if (scope.activatedVisit === visit.id) return;
    const signal = visit.controller.signal;
    const stopped = () => signal.aborted || scopeRef.current !== scope || scope.visit !== visit || !api.isRequestIdentityCurrent(visit.identity);
    if (stopped() || visit.ownerId !== ownerId) return;
    scope.activatedVisit = visit.id;
    const ids = new Set(visit.knownIds);
    let remainingPages = maxSessionReadPages;
    let incomplete = visit.revision === null;
    const takePage = () => {
      if (remainingPages > 0) { remainingPages -= 1; return true; }
      incomplete = true;
      return false;
    };
    const warn = (message = '部分事项未能标为已读或确认状态，请打开收件箱查看，或重新进入会话重试。') => {
      if (stopped()) return;
      scope.readWarning = message;
      publish({ error: message, visitWarning: { visitId: visit.id, sessionId: visit.sessionId, message } });
    };
    const isForbidden = (error: unknown) => error instanceof ApiClientError && error.status === 403;
    const addUnread = (item: CodeAttentionEventDto) => {
      if (item.sessionId === visit.sessionId && !item.readAt && !item.ignoredAt) ids.add(item.id);
    };

    // 首屏恰满 100 项也需检查分区下一页；组详情和状态复核共用访问预算。
    const scan = async (first: CodeAttentionListDto, includeIgnored: boolean,
      observe: (row: CodeAttentionEventDto) => void, requireComplete: boolean) => {
      const markIncomplete = () => { if (requireComplete) incomplete = true; };
      const groupsSeen = new Set<string>();
      const groups = async (items: CodeAttentionGroupDto[]) => {
        let failed = false;
        for (const initial of items) {
          if (stopped()) return failed;
          if (initial.sessionId !== visit.sessionId) { markIncomplete(); continue; }
          if (groupsSeen.has(initial.id)) continue;
          groupsSeen.add(initial.id);
          let group = initial;
          const observed = new Set<string>();
          const cursors = new Set<string>();
          while (true) {
            for (const item of group.items) { observe(item); observed.add(item.id); }
            if (!group.cursor) {
            if (observed.size < initial.sourceCount) { markIncomplete(); failed = true; }
              break;
            }
            if (cursors.has(group.cursor) || !takePage()) { markIncomplete(); failed = true; break; }
            cursors.add(group.cursor);
            try {
              group = await api.getCodeAttentionGroup(initial.id,
                { revision: first.revision, cursor: group.cursor, limit: 100 }, signal, visit.identity);
              if (responseChangedContext([group])) return true;
            } catch (error) {
              if (isForbidden(error)) throw error;
              markIncomplete();
              failed = true;
              break;
            }
            if (stopped()) return failed;
            if (group.id !== initial.id || group.sessionId !== visit.sessionId) { markIncomplete(); failed = true; break; }
          }
        }
        return failed;
      };
      first.pending.forEach(observe);
      if (includeIgnored) first.ignored.forEach(observe);
      if (!first.quiet) {
        // 首屏各组都属于同一版本，先保留全部已返回行再请求组内续页。
        first.recent.forEach((group) => group.items.forEach(observe));
        if (await groups(first.recent)) return;
      }
      const views: AttentionSection[] = includeIgnored ? ['pending', 'recent', 'ignored'] : ['pending', 'recent'];
      for (const view of views) {
        if (stopped()) return;
        if ((view === 'recent' && first.quiet) || first[view].length < 100) continue;
        let cursor: string | undefined;
        const cursors = new Set<string>();
        do {
          if ((cursor && cursors.has(cursor)) || !takePage()) { markIncomplete(); return; }
          if (cursor) cursors.add(cursor);
          const page = await api.listCodeAttention({ sessionId: visit.sessionId, view, limit: 100, cursor }, signal, visit.identity);
          if (stopped()) return;
          if (responseChangedContext([page])) return;
          if (page.revision !== first.revision) { markIncomplete(); return; }
          if (view === 'recent') {
            page.recent.forEach((group) => group.items.forEach(observe));
            if (await groups(page.recent)) return;
          }
          else page[view].forEach(observe);
          cursor = page.nextCursor ?? undefined;
        } while (cursor && !stopped());
      }
    };

    // changedIds 只证明本次修改；缺失项必须用当前获权清单再次确认已读。
    const verifyRead = async (unconfirmed: string[]) => {
      const pending = new Set(unconfirmed);
      if (!pending.size) return pending;
      try {
        const current = await api.listCodeAttention({ sessionId: visit.sessionId, limit: 100 }, signal, visit.identity);
        if (stopped()) return pending;
        if (responseChangedContext([current])) return pending;
        current.ignored.forEach((item) => {
          if (item.sessionId === visit.sessionId && item.readAt) pending.delete(item.id);
        });
        current.pending.forEach((item) => { if (item.sessionId === visit.sessionId && item.readAt) pending.delete(item.id); });
        current.recent.forEach((group) => group.items.forEach((item) => {
          if (item.sessionId === visit.sessionId && item.readAt) pending.delete(item.id);
        }));
        if (!pending.size) return pending;
        await scan(current, true, (item) => {
          if (item.sessionId === visit.sessionId && item.readAt) pending.delete(item.id);
        }, false);
      } catch (error) {
        if (isForbidden(error)) throw error;
      }
      return pending;
    };

    try {
      // 首查既确认会话当前仍可访问，也不能把新版本中的未知行补进旧访问。
      const first = await api.listCodeAttention({ sessionId: visit.sessionId, limit: 100 }, signal, visit.identity);
      if (stopped()) return;
      if (responseChangedContext([first])) return;
      if (visit.revision !== null && first.revision === visit.revision) {
        first.pending.forEach(addUnread);
        if (!first.quiet) first.recent.forEach((group) => group.items.forEach(addUnread));
        try { await scan(first, false, addUnread, true); }
        catch (error) {
          if (isForbidden(error)) throw error;
          incomplete = true;
        }
      } else {
        incomplete = true;
      }
      if (stopped()) return;
      const unread = [...ids];
      for (let offset = 0; offset < unread.length && !stopped(); offset += 100) {
        const batch = unread.slice(offset, offset + 100);
        let changed: string[] | null = null;
        let resolved = false;
        for (let attempt = 0; attempt < 2 && !stopped(); attempt += 1) {
          try {
            const result = await api.patchCodeAttentionEvents('read', batch, signal, visit.identity);
            if (stopped()) return;
            if (responseChangedContext([result])) return;
            changed = result.changedIds;
            const revision = BigInt(result.revision);
            if (revision > scope.revision) scope.revision = revision;
            break;
          } catch (error) {
            if (stopped()) return;
            if (isForbidden(error)) throw error;
            if (batch.length === 1 && settled(error)) { resolved = true; break; }
            if (attempt === 1 || (error instanceof ApiClientError &&
                error.status !== 0 && error.status !== 409 && error.status < 500)) break;
          }
        }
        if (resolved) continue;
        const unconfirmed = changed ? batch.filter((id) => !changed?.includes(id)) : batch;
        const pending = await verifyRead(unconfirmed);
        if (stopped()) return;
        if (pending.size) { incomplete = true; break; }
      }
      if (incomplete) warn();
      if (unread.length && !stopped()) await refreshView();
      if (incomplete) warn();
    } catch (error) {
      if (stopped()) return;
      if (isForbidden(error)) {
        handleFailure(error, null);
        publish({ visitWarning: { visitId: visit.id, sessionId: visit.sessionId,
          message: '无权查看这些事项，请检查账号和会话权限，然后重新登录或刷新页面。' } });
      } else {
        if (missing(error)) onSessionUnavailable(visit.sessionId);
        warn();
      }
    }
  }, [api, ownerId, scope, handleFailure, onSessionUnavailable, publish, refreshView, responseChangedContext, newProtocol]);

  return { ...snapshot, refresh, refreshView, loadPage, loadGroup, update, beginVisit, cancelVisit, markSessionRead };
}
