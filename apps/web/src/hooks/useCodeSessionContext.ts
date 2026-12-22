/** 管理当前会话的规则快照、可取消的读取、版本化偏好和任务送达证据。 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ContextPrefsSchema, ContextScopeKeySchema,
  type CodeSessionContext, type CodeWorkflowMode, type ContextDeliveryDto, type ContextExclusionReq, type WorkflowItemId, type WorkflowSkillId,
} from '@nbot/shared';
import { ApiClientError, type NBotApiClient } from '../lib/api';
import { readCodeContextChange, type WsListener, type WsStateListener } from '../lib/wsClient';

const emptyView = {
  data: null as CodeSessionContext | null,
  onceExcludedIds: [] as WorkflowItemId[],
  loading: false,
  scanning: false,
  saving: false,
  confirming: false,
  denied: false,
  canScanAfterDenial: false,
  error: null as string | null,
  selectionNotice: null as string | null,
  receipts: {} as Record<string, ContextDeliveryDto>,
};

const prefsChanged = '排除设置已更新，请重新确认后再提交。';
const scopeChanged = '会话工作目录或设置已变化，请核对当前范围后再提交。';

interface Options {
  api: NBotApiClient;
  ownerId: string | null;
  sessionId: string | null;
  workdirAndSettings: string;
  onQueueDeliveryChange?: (sessionId: string) => void;
  subscribeWs: (listener: WsListener) => () => void;
  subscribeWsState: (listener: WsStateListener) => () => void;
}

function errorCode(error: unknown, code: string) {
  return error instanceof ApiClientError && error.code === code;
}

function isDenied(error: unknown) {
  return error instanceof ApiClientError && [401, 403, 404].includes(error.status);
}

/** 读取与响应可能交错，已确认送达和取消的证据不被早期回执覆盖。 */
export function preferContextDelivery(previous: ContextDeliveryDto | undefined, next: ContextDeliveryDto) {
  return previous?.clientMsgId === next.clientMsgId && (previous.state === 'delivered' || previous.state === 'cancelled') ? previous : next;
}

/** 仅按待发送技能缩小 Hub 已提供的附加项。候选的真实性仍以 Hub 与 Worker 的证据为准。 */
export function contextItemApplies(id: WorkflowItemId, workflowMode: CodeWorkflowMode | undefined, skill: WorkflowSkillId) {
  if (workflowMode === 'off' || workflowMode === 'native' || skill === 'none') return false;
  return id.startsWith('project.hint:') || (skill === 'auto' ? id === 'builtin.entry' : id === 'builtin.general' || id === `builtin.skill:${skill}`);
}

export function useCodeSessionContext({ api, ownerId, sessionId, workdirAndSettings, onQueueDeliveryChange, subscribeWs, subscribeWsState }: Options) {
  // 这些依赖定义同一个页面可见范围的生命周期，改变即废弃在途操作。
  const scope = useMemo(() => ({
    view: emptyView, controller: new AbortController(), read: 0, epoch: 0, hasRead: false, checkingScope: false,
    deliveryReads: new Map<string, object>(),
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [api, ownerId, sessionId, workdirAndSettings]);
  const active = useRef(scope);
  active.current = scope;
  const [rendered, setRendered] = useState({ scope, view: emptyView });
  const view = rendered.scope === scope ? rendered.view : emptyView;

  const isCurrent = useCallback((signal: AbortSignal) => active.current === scope && !signal.aborted, [scope]);
  const publish = useCallback((patch: Partial<typeof emptyView>) => {
    scope.view = { ...scope.view, ...patch };
    setRendered({ scope, view: scope.view });
  }, [scope]);

  const hideDenied = useCallback((canScanAfterDenial: boolean) => {
    scope.epoch += 1;
    scope.read += 1;
    scope.deliveryReads.clear();
    scope.checkingScope = false;
    publish({ ...emptyView, denied: true, canScanAfterDenial });
  }, [publish, scope]);

  const applyContext = useCallback((data: CodeSessionContext) => {
    scope.checkingScope = false;
    if (data.failure === 'CONTEXT_DIR_FORBIDDEN') {
      hideDenied(true);
      return;
    }
    const prior = scope.view.data;
    if (prior && prior.scopeKey !== data.scopeKey) {
      // 工作目录由 Hub 确定。范围切换使旧勾选、回执和在途写入失效。
      scope.epoch += 1;
      scope.deliveryReads.clear();
      publish({ ...emptyView, data, selectionNotice: scopeChanged });
      return;
    }
    if (prior && BigInt(prior.prefs.revision) > BigInt(data.prefs.revision)) data = { ...data, prefs: prior.prefs };
    if (prior?.source === 'fresh' && prior.snapshot?.lastScannedAt === data.snapshot?.lastScannedAt &&
        data.workerState === 'online' && !data.failure) data = { ...data, source: 'fresh' };
    if (data.latestDelivery) {
      const delivery = data.latestDelivery;
      data = { ...data, latestDelivery: preferContextDelivery(scope.view.receipts[delivery.clientMsgId] ?? prior?.latestDelivery ?? undefined, delivery) };
    }
    publish({ data, loading: false, denied: false, canScanAfterDenial: false, error: null });
  }, [hideDenied, publish, scope]);

  const validContext = useCallback((data: CodeSessionContext | null) => Boolean(data?.sessionId === sessionId &&
    ContextScopeKeySchema.safeParse(data.scopeKey).success && ContextPrefsSchema.safeParse(data.prefs).success && Array.isArray(data.addons)), [sessionId]);

  const refresh = useCallback(async () => {
    if (!ownerId || !sessionId) return;
    const signal = scope.controller.signal;
    if (!isCurrent(signal)) return;
    const read = ++scope.read;
    if (!scope.view.data && !scope.view.denied) publish({ loading: true });
    try {
      const result = await api.getCodeContext(sessionId, signal);
      if (!isCurrent(signal) || read !== scope.read) return;
      scope.hasRead = true;
      if (validContext(result)) applyContext(result);
      else publish({ loading: false, error: '当前中枢暂未提供规则透视。' });
    } catch (error) {
      if (!isCurrent(signal) || read !== scope.read) return;
      scope.hasRead = true;
      if (isDenied(error)) hideDenied(errorCode(error, 'CONTEXT_DIR_FORBIDDEN'));
      else publish({ loading: false, error: '读取本次加载失败，请重试。' });
    }
  }, [api, applyContext, hideDenied, isCurrent, ownerId, publish, scope, sessionId, validContext]);

  const rememberDelivery = useCallback((delivery: ContextDeliveryDto) => {
    const receipts = { ...scope.view.receipts };
    const current = scope.view.data;
    const previous = receipts[delivery.clientMsgId] ?? current?.latestDelivery ?? undefined;
    delete receipts[delivery.clientMsgId];
    const verified = preferContextDelivery(previous, delivery);
    receipts[delivery.clientMsgId] = verified;
    const oldest = Object.keys(receipts);
    while (oldest.length > 50) delete receipts[oldest.shift()!];
    publish({ receipts, ...(current?.latestDelivery?.clientMsgId === delivery.clientMsgId ? {
      data: { ...current, latestDelivery: receipts[delivery.clientMsgId] },
    } : {}) });
    return verified;
  }, [publish, scope]);

  /** 实时送达通知用消息标识单独对账，旧范围只触发当前上下文的重读。 */
  const refreshDelivery = useCallback(async (clientMsgId: string, scopeKey: string) => {
    if (!sessionId || scope.view.data?.scopeKey !== scopeKey) return;
    const epoch = scope.epoch;
    const signal = scope.controller.signal;
    const request = {};
    scope.deliveryReads.set(clientMsgId, request);
    const stillCurrent = () => isCurrent(signal) && scope.epoch === epoch && scope.deliveryReads.get(clientMsgId) === request;
    try {
      const delivery = await api.getCodeContextDelivery(sessionId, clientMsgId, signal);
      if (stillCurrent() && delivery?.clientMsgId === clientMsgId) return rememberDelivery(delivery);
    } catch (error) {
      if (!stillCurrent()) return;
      // 单条回执 404 表示该任务没有证据，不能当成会话失权。
      if (error instanceof ApiClientError && [401, 403].includes(error.status)) hideDenied(false);
      else if (!(error instanceof ApiClientError && error.status === 404)) publish({ error: '送达记录暂未同步，请重试。' });
    } finally {
      if (scope.deliveryReads.get(clientMsgId) === request) scope.deliveryReads.delete(clientMsgId);
    }
  }, [api, hideDenied, isCurrent, publish, rememberDelivery, scope, sessionId]);

  useEffect(() => {
    if (!ownerId || !sessionId) return;
    const controller = new AbortController();
    scope.controller = controller;
    const stopEvents = subscribeWs((event) => {
      const change = readCodeContextChange(event);
      if (change?.sessionId === sessionId) {
        // 新范围通知一到就作废旧写入响应，读回的 scopeKey 才决定当前显示。
        if (scope.view.data && change.scopeKey !== scope.view.data.scopeKey && change.change !== 'delivery') scope.checkingScope = true;
        void refresh().then(() => {
          if (!isCurrent(controller.signal) || scope.view.denied || change.change !== 'delivery' || !change.clientMsgId) return;
          if (scope.view.data?.scopeKey === change.scopeKey) void refreshDelivery(change.clientMsgId, change.scopeKey);
          // 运输 sent 后的阻断会恢复活动队列；读取服务端快照以恢复入口。
          onQueueDeliveryChange?.(sessionId);
        });
      } else if (event.type === 'worker.status' || event.type === 'ws.connected') void refresh();
    });
    let disconnected = false;
    const stopStates = subscribeWsState((state) => {
      if (state === 'offline' || state === 'connecting') disconnected = true;
      else if (disconnected) {
        disconnected = false;
        void refresh();
      }
    });
    const onVisible = () => { if (document.visibilityState === 'visible') void refresh(); };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    void refresh();
    return () => {
      controller.abort();
      stopEvents();
      stopStates();
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
    };
  }, [isCurrent, onQueueDeliveryChange, ownerId, refresh, refreshDelivery, scope, sessionId, subscribeWs, subscribeWsState]);

  const handleWriteError = useCallback((error: unknown, fallback: string) => {
    if (isDenied(error)) {
      hideDenied(errorCode(error, 'CONTEXT_DIR_FORBIDDEN'));
    } else if (errorCode(error, 'CONTEXT_PREFS_STALE')) {
      publish({ selectionNotice: prefsChanged });
      void refresh();
    } else if (errorCode(error, 'CONTEXT_SCOPE_CHANGED')) {
      scope.epoch += 1;
      scope.deliveryReads.clear();
      publish({ ...emptyView, selectionNotice: scopeChanged });
      void refresh();
    } else {
      publish({ error: error instanceof ApiClientError ? error.userMessage : fallback });
    }
  }, [hideDenied, publish, refresh, scope]);

  const scan = useCallback(async () => {
    if (!ownerId || !sessionId || scope.view.scanning) return;
    const signal = scope.controller.signal;
    const epoch = scope.epoch;
    const scopeKey = scope.view.data?.scopeKey;
    if (!isCurrent(signal)) return;
    const scanRead = scope.read;
    publish({ scanning: true, error: null });
    try {
      const result = await api.scanCodeContext(sessionId, signal);
      if (!isCurrent(signal) || scope.epoch !== epoch) return;
      if (!validContext(result) || (scopeKey && scopeKey !== result.scopeKey) || scope.checkingScope ||
          (!scopeKey && (scope.view.data?.scopeKey ?? result.scopeKey) !== result.scopeKey)) {
        await refresh();
        return;
      }
      if (scope.read !== scanRead && scope.view.data?.snapshot && result.snapshot &&
          scope.view.data.snapshot.lastScannedAt > result.snapshot.lastScannedAt) return;
      scope.read += 1;
      applyContext(result);
    } catch (error) {
      if (isCurrent(signal) && scope.epoch === epoch) handleWriteError(error, '扫描规则失败，请重试。');
    } finally {
      if (isCurrent(signal)) publish({ scanning: false });
    }
  }, [api, applyContext, handleWriteError, isCurrent, ownerId, publish, refresh, scope, sessionId, validContext]);

  /** 会话偏好由服务端版本保护。清空允许移除旧范围已无法识别的附加项。 */
  const saveSession = useCallback(async (itemId?: WorkflowItemId) => {
    const { data, saving, confirming } = scope.view;
    if (!sessionId || !data || saving || confirming || scope.checkingScope || (itemId && !data.addons.some((item) => item.id === itemId && item.available))) return;
    const signal = scope.controller.signal;
    if (!isCurrent(signal)) return;
    const epoch = scope.epoch;
    const { revision, sessionExcludedIds } = data.prefs;
    const selected = !itemId ? [] : sessionExcludedIds.includes(itemId)
      ? sessionExcludedIds.filter((id) => id !== itemId) : [...sessionExcludedIds, itemId];
    publish({ saving: true, error: null, selectionNotice: null });
    try {
      const prefs = await api.saveCodeContextExclusions(sessionId, { scopeKey: data.scopeKey, expectedRevision: revision, sessionExcludedIds: selected }, signal);
      const current = scope.view.data;
      if (!isCurrent(signal) || scope.epoch !== epoch || current?.scopeKey !== data.scopeKey) return;
      if (scope.checkingScope) {
        await refresh();
        return;
      }
      if (BigInt(prefs.revision) >= BigInt(current.prefs.revision)) {
        publish({ data: { ...current, prefs } });
      }
    } catch (error) {
      if (isCurrent(signal) && scope.epoch === epoch) handleWriteError(error, '保存会话排除失败，请重试。');
    } finally {
      if (isCurrent(signal)) publish({ saving: false });
    }
  }, [api, handleWriteError, isCurrent, publish, refresh, scope, sessionId]);

  const toggleOnce = (id: WorkflowItemId) => {
    const { data, confirming, onceExcludedIds } = scope.view;
    if (confirming || scope.checkingScope || !data?.addons.some((item) => item.id === id && item.available)) return;
    publish({ onceExcludedIds: onceExcludedIds.includes(id) ? onceExcludedIds.filter((item) => item !== id) : [...onceExcludedIds, id] });
  };

  /** 直发与排队共用点击时的范围和版本，只在服务端受理后消费一次选择。 */
  const prepareSubmission = (targetSessionId: string, options: {
    workflowSkill: WorkflowSkillId; workflowMode?: CodeWorkflowMode;
  }) => {
    const signal = scope.controller.signal;
    if (targetSessionId !== sessionId || !isCurrent(signal)) throw new Error('请重新打开会话后发送。');
    const { data, denied, onceExcludedIds, saving, confirming } = scope.view;
    if (denied) throw new Error('你无权使用这条会话的规则。');
    if (saving || confirming) throw new Error('正在确认排除或发送结果，请稍候重试。');
    if (scope.checkingScope || (!scope.hasRead && !data)) throw new Error('正在读取本次加载，请稍候重试。');
    const contextExclusion: ContextExclusionReq | undefined = data ? {
      scopeKey: data.scopeKey, prefsRevision: data.prefs.revision,
      onceExcludedIds: onceExcludedIds.filter((id) => contextItemApplies(id, options.workflowMode, options.workflowSkill)),
    } : undefined;
    const epoch = scope.epoch;
    if (contextExclusion) publish({ confirming: true, selectionNotice: null });
    const sameRange = () => isCurrent(signal) && scope.epoch === epoch && (!data || scope.view.data?.scopeKey === data.scopeKey);
    return {
      contextExclusion,
      accepted: (delivery?: ContextDeliveryDto, queued = false) => {
        const accepted = queued || (delivery?.state !== 'blocked' && delivery?.state !== 'cancelled');
        if (!sameRange()) return accepted;
        publish({ confirming: false, ...(accepted ? { onceExcludedIds: [] } : {}) });
        if (delivery && !scope.checkingScope) {
          rememberDelivery(delivery);
          const current = scope.view.data;
          if (current && (!current.latestDelivery || current.latestDelivery.clientMsgId === data?.latestDelivery?.clientMsgId)) {
            publish({ data: { ...current, latestDelivery: scope.view.receipts[delivery.clientMsgId] } });
          }
        }
        if (delivery || scope.checkingScope) void refresh();
        return accepted;
      },
      rejected: (error: unknown) => {
        if (!sameRange()) return;
        publish({ confirming: false });
        if (error instanceof ApiClientError && (error.code.startsWith('CONTEXT_') || isDenied(error))) {
          handleWriteError(error, '任务排除设置暂不可用，请重试。');
        }
      },
    };
  };

  return {
    ...view, refresh, scan, prepareSubmission, toggleOnce,
    toggleSession: (id: WorkflowItemId) => saveSession(id), clearSession: () => saveSession(),
    clearOnce: () => { if (!scope.view.confirming) publish({ onceExcludedIds: [] }); },
    refreshDelivery,
  };
}

export type CodeSessionContextView = ReturnType<typeof useCodeSessionContext>;
