/**
 * Code 运行中发送队列 Hook（apps/web）
 * 职责：
 * 1) 运行中默认排队，不中止当前轮次；
 * 2) 一次 flush 只发送队首，成功即出队，失败保留原位等待人工重试；
 * 3) 同会话并发 flush 用 in-flight 锁去重，防止双端重复提交。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { ErrorCode, type CodeQueuedSendDto, type CodeSendQueueLookupDto, type ContextDeliveryDto, type ContextExclusionReq, type WorkflowSkillId } from '@nbot/shared';
import {
  ApiClientError,
  freezeQueueRequestIdentity,
  getQueueRequestIdentityKey,
  isValidQueueRequestIdentity,
  subscribeApiBaseChange,
  type CodeSendMessageResult,
  type NBotApiClient,
  type QueueRequestIdentity,
} from '../lib/api';
import { preferContextDelivery } from './useCodeSessionContext';
import {
  createQueuedCodeSend,
  enqueueQueuedCodeSend,
  headQueuedCodeSend,
  removeQueuedCodeSend,
  updateQueuedCodeSend,
  type EnqueueCodeSendInput,
  type QueuedCodeSend,
} from '../lib/codeSendQueue';

type SendCodeMessageResult = CodeSendMessageResult;
type ServerQueueStatus = 'queued' | 'sending' | 'sent' | 'canceled';

export interface ContextQueuedSend extends QueuedCodeSend {
  contextExclusion?: ContextExclusionReq;
  contextDelivery?: ContextDeliveryDto;
  confirmedUnsent?: boolean;
}

type QueueInput = EnqueueCodeSendInput & Pick<ContextQueuedSend, 'contextExclusion' | 'contextDelivery'>;
interface SubmissionConfirmation {
  accepted: (delivery?: ContextDeliveryDto) => void;
  rejected: (error: unknown) => void;
}

function deliveryFromQueue(item: CodeQueuedSendDto, previous?: ContextDeliveryDto) {
  const delivery = item.contextDelivery;
  return {
    contextDelivery: delivery ? preferContextDelivery(previous, delivery) : previous,
    confirmedUnsent: item.status === 'queued' && item.attempts === 0 && !item.runId && !item.workerAckAt,
  };
}

interface ServerQueueStatusEntry {
  status: ServerQueueStatus | 'deleted';
  error?: string;
  errorNotified?: boolean;
  transportOnly?: boolean;
}

type ServerQueueStatusCache = Record<
  string,
  Record<string, ServerQueueStatusEntry>
>;

/** 终态优先，避免乱序队列事件让已结束的本地项复活。 */
function rememberServerStatus(
  cache: ServerQueueStatusCache,
  sessionId: string,
  clientMsgId: string,
  entry: ServerQueueStatusEntry
): ServerQueueStatusEntry {
  const sessionStatuses = { ...cache[sessionId] };
  const previous = sessionStatuses[clientMsgId];
  if (previous && isTerminalStatus(previous.status)) {
    return previous;
  }

  delete sessionStatuses[clientMsgId];
  sessionStatuses[clientMsgId] = entry;
  const statusIds = Object.keys(sessionStatuses);
  while (statusIds.length > 100) {
    const oldestStatusId = statusIds.shift();
    if (oldestStatusId) delete sessionStatuses[oldestStatusId];
  }

  delete cache[sessionId];
  cache[sessionId] = sessionStatuses;
  const sessionIds = Object.keys(cache);
  while (sessionIds.length > 50) {
    const oldestSessionId = sessionIds.shift();
    if (oldestSessionId) delete cache[oldestSessionId];
  }
  return entry;
}

function isTerminalStatus(status: ServerQueueStatusEntry['status'] | undefined): status is 'sent' | 'canceled' | 'deleted' {
  return status === 'sent' || status === 'canceled' || status === 'deleted';
}

const EMPTY_BY_SESSION: Record<string, ContextQueuedSend[]> = {};

interface QueueInstanceScope {
  readonly id: number;
  readonly key: string | null;
  readonly identity: QueueRequestIdentity | null;
  invalidated: boolean;
  disposed: boolean;
  connection: { online: boolean; epoch: number };
  bySession: Record<string, ContextQueuedSend[]>;
  inFlight: Set<string>;
  serverStatus: ServerQueueStatusCache;
  revision: Record<string, number>;
  snapshotRequest: Record<string, number>;
  enqueuePending: Set<string>;
  enqueueUnknown: Set<string>;
  enqueueDeleting: Set<string>;
  contextConfirmations: Map<string, SubmissionConfirmation>;
  syncedEpoch: Map<string, number>;
  attemptedEpoch: Map<string, number>;
  pendingSync: Map<string, { epoch: number; promise: Promise<void> }>;
}

function createQueueAuthChangedError(): ApiClientError {
  return new ApiClientError(401, {
    code: ErrorCode.UNAUTHORIZED,
    message: 'Queue identity changed',
    userMessage: '登录状态已变化，请重新进入会话',
  });
}

function createQueueScope(
  id: number,
  key: string | null,
  identity: QueueRequestIdentity | null,
  initiallyOnline: boolean
): QueueInstanceScope {
  return {
    id,
    key,
    identity,
    invalidated: false,
    disposed: false,
    connection: { online: initiallyOnline, epoch: 0 },
    bySession: {},
    inFlight: new Set(),
    serverStatus: {},
    revision: {},
    snapshotRequest: {},
    enqueuePending: new Set(),
    enqueueUnknown: new Set(),
    enqueueDeleting: new Set(),
    contextConfirmations: new Map(),
    syncedEpoch: new Map(),
    attemptedEpoch: new Map(),
    pendingSync: new Map(),
  };
}

function rejectScopeConfirmations(scope: QueueInstanceScope): void {
  if (scope.contextConfirmations.size === 0) return;
  const pending = [...scope.contextConfirmations.values()];
  scope.contextConfirmations.clear();
  const error = createQueueAuthChangedError();
  for (const confirmation of pending) confirmation.rejected(error);
}

function deactivateQueueScope(scope: QueueInstanceScope, rejectConfirmations: boolean): void {
  scope.invalidated = true;
  scope.connection = { online: false, epoch: scope.connection.epoch + 1 };
  scope.bySession = {};
  scope.inFlight.clear();
  scope.serverStatus = {};
  scope.revision = {};
  scope.snapshotRequest = {};
  scope.enqueuePending.clear();
  scope.enqueueUnknown.clear();
  scope.enqueueDeleting.clear();
  scope.syncedEpoch.clear();
  scope.attemptedEpoch.clear();
  scope.pendingSync.clear();
  if (rejectConfirmations) rejectScopeConfirmations(scope);
}

export interface UseCodeSendQueueOptions {
  api: Pick<NBotApiClient, 'sendCodeMessage'> &
    Partial<
      Pick<
        NBotApiClient,
        | 'enqueueCodeSendQueue'
        | 'listCodeSendQueue'
        | 'deleteCodeSendQueueItem'
        | 'isQueueRequestIdentityCurrent'
      >
    >;
  /** 当前已证明的队列来源身份；切服/失权/换号/重登/换代时同步作废旧实例。 */
  identity: QueueRequestIdentity | null;
  onSent: (
    sessionId: string,
    result: SendCodeMessageResult,
    workflowSkill: WorkflowSkillId
  ) => void;
  onQueued?: (
    sessionId: string,
    result: Extract<SendCodeMessageResult, { queued: true }>
  ) => void;
  onError: (sessionId: string, message: string) => void;
  onSyncError?: (sessionId: string, message: string) => void;
  onSyncSuccess?: (sessionId: string) => void;
  initiallyOnline?: boolean;
  /**
   * V5-WIN-02 r11（M3-SPEC-09）：队首续发（手动重试、空闲自动排空、WS 正常结束）进入对账/发送前
   * 捕获当前已确认目标与许可守卫；返回 null 表示入口已不可写，函数按「未发送」返回。
   * 对账完成后、占锁与 POST 前再次同步调用，失败时保留队首内容/clientMsgId/状态与原错误。
   */
  captureSendHeadGuard?: (sessionId: string) => (() => boolean) | null;
  /** V5-WIN-02 r11：入队请求同用目标/许可守卫：入口复核并在 401 续期重放前再次复核。 */
  captureEnqueueGuard?: (sessionId: string) => (() => boolean) | null;
}

export interface UseCodeSendQueueResult {
  bySession: Record<string, ContextQueuedSend[]>;
  enqueue: (
    sessionId: string,
    input: QueueInput,
    identity: QueueRequestIdentity,
    confirmation?: SubmissionConfirmation
  ) => void;
  /** 保留已由 /messages 持久化入队的请求，不再重复写 Hub 队列。 */
  retainServerQueued: (
    sessionId: string,
    input: QueueInput,
    status: 'queued' | 'sending',
    identity: QueueRequestIdentity
  ) => void;
  remove: (
    sessionId: string,
    queueItemId: string,
    identity: QueueRequestIdentity,
    delivery?: ContextDeliveryDto
  ) => Promise<ContextQueuedSend | undefined>;
  /** 当前轮次正常结束后调用：只发送队首，失败不自动重投 */
  flush: (
    sessionId: string,
    identity: QueueRequestIdentity,
    options?: { retrySync?: boolean }
  ) => Promise<SendCodeMessageResult | undefined>;
  /** 用户显式重试失败队首（不跳过、不重排） */
  retry: (sessionId: string, identity: QueueRequestIdentity) => Promise<SendCodeMessageResult | undefined>;
  /** O10：从 Hub 持久队列恢复（刷新/换端后调用） */
  hydrate: (sessionId: string, identity: QueueRequestIdentity) => Promise<void>;
  /** 重连或会话切换开始时先阻止发送，直到快照成功对账。 */
  pauseSync: (sessionId: string, identity: QueueRequestIdentity) => void;
  /** 断线后暂停所有已知会话，避免后台终态触发未对账的发送。 */
  pauseAllSync: () => void;
  /** 恢复在线时开启新世代，返回连接是否刚恢复。 */
  resumeSync: () => boolean;
  /** B2-5：消费服务端 code.queue.updated，收口本地排队项 */
  applyServerStatus: (
    sessionId: string,
    clientMsgId: string,
    status: 'queued' | 'sending' | 'sent' | 'canceled',
    identity: QueueRequestIdentity,
    error?: string
  ) => void;
}

export function useCodeSendQueue({
  api,
  identity,
  onSent,
  onQueued,
  onError,
  onSyncError,
  onSyncSuccess,
  initiallyOnline = true,
  captureSendHeadGuard,
  captureEnqueueGuard,
}: UseCodeSendQueueOptions): UseCodeSendQueueResult {
  const validIdentity =
    isValidQueueRequestIdentity(identity) &&
    (!api.isQueueRequestIdentityCurrent || api.isQueueRequestIdentityCurrent(identity))
      ? identity
      : null;
  const nextKey = validIdentity ? getQueueRequestIdentityKey(validIdentity) : null;
  const scopeSeqRef = useRef(0);
  const activeScopeRef = useRef<QueueInstanceScope | null>(null);
  if (!activeScopeRef.current || activeScopeRef.current.key !== nextKey) {
    if (activeScopeRef.current) {
      // 渲染期同步停用旧作用域并清空表；待决 confirmation 交由 effect 清理阶段拒绝，避免渲染期触发父组件 setState。
      deactivateQueueScope(activeScopeRef.current, false);
    }
    scopeSeqRef.current += 1;
    activeScopeRef.current = createQueueScope(
      scopeSeqRef.current,
      nextKey,
      validIdentity ? freezeQueueRequestIdentity(validIdentity) : null,
      Boolean(validIdentity && initiallyOnline)
    );
  }
  const activeScope = activeScopeRef.current;
  const [queueState, setQueueState] = useState<{
    scopeId: number;
    bySession: Record<string, ContextQueuedSend[]>;
  }>(() => ({ scopeId: activeScope.id, bySession: EMPTY_BY_SESSION }));
  const visibleBySession = queueState.scopeId === activeScope.id ? queueState.bySession : EMPTY_BY_SESSION;

  useEffect(() => {
    const scope = activeScope;
    scope.disposed = false;
    if (!scope.invalidated) {
      setQueueState((prev) =>
        prev.scopeId === scope.id ? prev : { scopeId: scope.id, bySession: scope.bySession }
      );
    }
    return () => {
      scope.disposed = true;
      rejectScopeConfirmations(scope);
    };
  }, [activeScope]);

  useEffect(() => {
    return subscribeApiBaseChange(() => {
      const previous = activeScopeRef.current;
      if (previous && !previous.invalidated) {
        deactivateQueueScope(previous, true);
      }
      scopeSeqRef.current += 1;
      const next = createQueueScope(scopeSeqRef.current, null, null, false);
      activeScopeRef.current = next;
      setQueueState({ scopeId: next.id, bySession: EMPTY_BY_SESSION });
    });
  }, []);

  const isScopeCurrent = useCallback(
    (scope: QueueInstanceScope): scope is QueueInstanceScope & { key: string; identity: QueueRequestIdentity } => {
      if (scope.invalidated || scope.disposed || !scope.key || !scope.identity) return false;
      if (activeScopeRef.current !== scope) return false;
      if (api.isQueueRequestIdentityCurrent && !api.isQueueRequestIdentityCurrent(scope.identity)) {
        return false;
      }
      return true;
    },
    [api]
  );

  // 只比较调用者传入的原身份与当前活跃作用域；绝不拿当前身份认领旧裸 sessionId。
  const resolveScopeForIdentity = useCallback(
    (candidate: QueueRequestIdentity | null | undefined) => {
      if (!isValidQueueRequestIdentity(candidate)) return null;
      const scope = activeScopeRef.current;
      if (!scope || !isScopeCurrent(scope)) return null;
      if (getQueueRequestIdentityKey(candidate) !== scope.key) return null;
      return scope;
    },
    [isScopeCurrent]
  );

  const updateBySession = useCallback(
    (
      scope: QueueInstanceScope,
      update: (previous: Record<string, ContextQueuedSend[]>) => Record<string, ContextQueuedSend[]>
    ) => {
      if (!isScopeCurrent(scope)) return;
      const next = update(scope.bySession);
      if (next !== scope.bySession) {
        scope.bySession = next;
        setQueueState({ scopeId: scope.id, bySession: next });
      }
    },
    [isScopeCurrent]
  );

  const settleSubmission = useCallback(
    (scope: QueueInstanceScope, itemId: string, result: { delivery?: ContextDeliveryDto; error?: unknown }) => {
      if (!isScopeCurrent(scope)) return;
      const confirmation = scope.contextConfirmations.get(itemId);
      scope.contextConfirmations.delete(itemId);
      if (result.error) confirmation?.rejected(result.error);
      else confirmation?.accepted(result.delivery);
    },
    [isScopeCurrent]
  );

  // 本地操作与实时事件都会使之前发起的队列快照失效。
  const markChanged = useCallback((scope: QueueInstanceScope, sessionId: string) => {
    scope.revision[sessionId] = (scope.revision[sessionId] ?? 0) + 1;
  }, []);

  const pauseSync = useCallback(
    (sessionId: string, targetIdentity: QueueRequestIdentity) => {
      const scope = resolveScopeForIdentity(targetIdentity);
      if (!scope) return;
      scope.snapshotRequest[sessionId] = (scope.snapshotRequest[sessionId] ?? 0) + 1;
      scope.syncedEpoch.delete(sessionId);
      scope.attemptedEpoch.set(sessionId, scope.connection.epoch);
      scope.pendingSync.delete(sessionId);
    },
    [resolveScopeForIdentity]
  );

  const pauseAllSync = useCallback(() => {
    const scope = activeScopeRef.current;
    if (!scope) return;
    const { online, epoch } = scope.connection;
    if (online) scope.connection = { online: false, epoch: epoch + 1 };
  }, []);

  const resumeSync = useCallback(() => {
    const scope = activeScopeRef.current;
    if (!scope || !isScopeCurrent(scope)) return false;
    const { online, epoch } = scope.connection;
    if (online) return false;
    scope.connection = { online: true, epoch: epoch + 1 };
    return true;
  }, [isScopeCurrent]);

  const recordTerminal = useCallback(
    (
      scope: QueueInstanceScope,
      sessionId: string,
      clientMsgId: string,
      status: 'sent' | 'canceled',
      error?: string,
      transportOnly = false
    ) => {
      if (!isScopeCurrent(scope)) return;
      const latest = rememberServerStatus(scope.serverStatus, sessionId, clientMsgId, { status, error, transportOnly });
      if (latest.status === 'canceled' && !latest.errorNotified) {
        latest.errorNotified = true;
        onError(sessionId, latest.error || '排队任务已取消，请重发');
      }
    },
    [isScopeCurrent, onError]
  );

  /** 按 Hub 活动队列对账；较新的事件、操作或请求优先于旧快照。 */
  const readQueueSnapshot = useCallback(
    async (scope: QueueInstanceScope, sessionId: string) => {
      if (!api.listCodeSendQueue || !isScopeCurrent(scope)) return;
      const frozenIdentity = scope.identity;
      const requestId = (scope.snapshotRequest[sessionId] ?? 0) + 1;
      scope.snapshotRequest[sessionId] = requestId;
      const connection = scope.connection;
      scope.syncedEpoch.delete(sessionId);
      if (connection.online) scope.attemptedEpoch.set(sessionId, connection.epoch);
      const isCurrent = () =>
        isScopeCurrent(scope) &&
        scope.snapshotRequest[sessionId] === requestId &&
        scope.connection === connection;
      try {
        // 一次重读吸收查询期间的新事件；持续变化时保留当前状态等下一次对账。
        for (let attempt = 0; attempt < 2; attempt += 1) {
          if (!isCurrent()) return;
          const revision = scope.revision[sessionId] ?? 0;
          const lookupIds = (scope.bySession[sessionId] ?? [])
            .filter((item) => item.serverManaged || item.serverId || scope.enqueueUnknown.has(item.id))
            .map((item) => item.clientMsgId);
          const result = await api.listCodeSendQueue(
            sessionId,
            lookupIds.length > 0 ? lookupIds : undefined,
            frozenIdentity
          );
          if (!isCurrent()) return;
          if ((scope.revision[sessionId] ?? 0) !== revision) continue;

          // sent 可能只是运输回执；服务端以活动阻断队列为准，删除/取消终态仍不能复活。
          for (const item of result.items) {
            const prior = scope.serverStatus[sessionId]?.[item.clientMsgId];
            if (prior?.status === 'sent' && item.status === 'queued' && item.contextDelivery?.state === 'blocked') {
              delete scope.serverStatus[sessionId]?.[item.clientMsgId];
            }
          }

          const lookups = new Map<string, CodeSendQueueLookupDto>();
          for (const id of lookupIds) {
            const status = result.statuses && Object.hasOwn(result.statuses, id) ? result.statuses[id] : undefined;
            if (!status || result.items.some((item) => item.clientMsgId === id)) continue;
            lookups.set(id, status);
            if (status.status === 'sent' || status.status === 'canceled') {
              recordTerminal(scope, sessionId, id, status.status, status.error ?? undefined);
            }
          }
          for (const item of scope.bySession[sessionId] ?? []) {
            if (!scope.enqueueUnknown.has(item.id) || !scope.contextConfirmations.has(item.id)) continue;
            const saved = result.items.find(({ clientMsgId }) => clientMsgId === item.clientMsgId);
            const status = lookups.get(item.clientMsgId)?.status;
            if (!saved && !status) continue;
            settleSubmission(
              scope,
              item.id,
              status === 'not_found' ? { error: new Error('排队任务尚未受理') } : { delivery: saved?.contextDelivery }
            );
          }
          if (!isCurrent()) return;
          updateBySession(scope, (prev) => {
            const current = prev[sessionId] ?? [];
            const active = result.items.filter(
              (item) =>
                Boolean(item.clientMsgId) &&
                typeof item.content === 'string' &&
                (item.status === 'queued' || item.status === 'sending') &&
                !isTerminalStatus(scope.serverStatus[sessionId]?.[item.clientMsgId]?.status)
            );
            const serverItems = new Map(active.map((item) => [item.clientMsgId, item]));
            const known = new Map(current.map((item) => [item.clientMsgId, item]));
            // Hub 已落库项按服务端 FIFO 排列；尚未同步的本地项保留原有次序。
            const reconciled: ContextQueuedSend[] = active.map((item) => ({
                ...known.get(item.clientMsgId),
                id: known.get(item.clientMsgId)?.id ?? item.id,
                serverId: item.id,
                sessionId,
                content: item.content,
                clientMsgId: item.clientMsgId,
                attachments: item.attachments,
                workflowSkill: item.workflowSkill,
                createdAt: item.createdAt,
                status: item.status === 'sending' ? 'sending' : 'queued',
                error: item.error ?? undefined,
                serverManaged: true,
                ...deliveryFromQueue(item, known.get(item.clientMsgId)?.contextDelivery),
            }));
            const remaining = current.flatMap((item) => {
              if (serverItems.has(item.clientMsgId) || isTerminalStatus(scope.serverStatus[sessionId]?.[item.clientMsgId]?.status)) {
                scope.enqueueUnknown.delete(item.id);
                return [];
              }
              const lookup = lookups.get(item.clientMsgId);
              if (lookup?.status === 'not_found' && (item.serverManaged || item.serverId)) {
                scope.enqueueUnknown.delete(item.id);
                rememberServerStatus(scope.serverStatus, sessionId, item.clientMsgId, { status: 'deleted' });
                return [];
              }
              if (lookup?.status === 'not_found' && scope.enqueueUnknown.delete(item.id)) {
                delete scope.serverStatus[sessionId]?.[item.clientMsgId];
                if (item.contextExclusion) return [{ ...item, status: 'failed' as const, confirmedUnsent: true, error: '任务尚未受理，可取消后按当前选择重新排队' }];
                return [{ ...item, serverId: undefined, serverManaged: false, status: 'queued' as const, error: undefined }];
              }
              if (lookup?.status === 'queued' || lookup?.status === 'sending') {
                return [{ ...item, status: lookup.status, serverManaged: true }];
              }
              return [item];
            });
            const next = [...reconciled, ...remaining];
            return next.length === current.length && next.every((item, index) => item === current[index])
              ? prev : { ...prev, [sessionId]: next };
          });
          for (const item of scope.bySession[sessionId] ?? []) {
            if (item.serverId) scope.enqueueUnknown.delete(item.id);
          }
          if (!isCurrent()) return;
          if (connection.online) scope.syncedEpoch.set(sessionId, connection.epoch);
          onSyncSuccess?.(sessionId);
          return;
        }
        if (isCurrent()) {
          (onSyncError ?? onError)(sessionId, '队列状态正在变化，请重新打开会话同步');
        }
      } catch {
        // 对账失败保留当前队列，并明确提示可重试。
        if (isCurrent()) {
          (onSyncError ?? onError)(sessionId, '同步排队任务失败，请检查网络后重新打开会话');
        }
      }
    },
    [api, isScopeCurrent, onError, onSyncError, onSyncSuccess, recordTerminal, settleSubmission, updateBySession]
  );

  const hydrate = useCallback(
    (sessionId: string, targetIdentity: QueueRequestIdentity) => {
      const scope = resolveScopeForIdentity(targetIdentity);
      if (!scope) return Promise.resolve();
      const { epoch } = scope.connection;
      const promise = readQueueSnapshot(scope, sessionId).finally(() => {
        // 只清理原实例自己的 pendingSync 记录；旧实例 finally 绝不能删除新实例同 sessionId 记录。
        if (scope.pendingSync.get(sessionId)?.promise === promise) {
          scope.pendingSync.delete(sessionId);
        }
      });
      scope.pendingSync.set(sessionId, { epoch, promise });
      return promise;
    },
    [readQueueSnapshot, resolveScopeForIdentity]
  );

  const enqueue = useCallback(
    (
      sessionId: string,
      input: QueueInput,
      targetIdentity: QueueRequestIdentity,
      confirmation?: SubmissionConfirmation
    ) => {
      // V5-WIN-02 r11（M3-SPEC-09）：入队入口先核对目标/许可；对账与重试窗口内由守卫兜底。
      const mayEnqueue = captureEnqueueGuard ? captureEnqueueGuard(sessionId) : undefined;
      if (mayEnqueue === null) {
        confirmation?.rejected(createQueueAuthChangedError());
        return;
      }
      const scope = resolveScopeForIdentity(targetIdentity);
      if (!scope) {
        confirmation?.rejected(createQueueAuthChangedError());
        return;
      }
      if (mayEnqueue && !mayEnqueue()) {
        confirmation?.rejected(createQueueAuthChangedError());
        return;
      }
      const frozenIdentity = scope.identity;
      const item: ContextQueuedSend = { ...createQueuedCodeSend(sessionId, input), contextExclusion: input.contextExclusion };
      if (confirmation) scope.contextConfirmations.set(item.id, confirmation);
      const statusAtRequest = scope.serverStatus[sessionId]?.[item.clientMsgId];
      if (api.enqueueCodeSendQueue) scope.enqueuePending.add(item.id);
      markChanged(scope, sessionId);
      updateBySession(scope, (prev) => ({
        ...prev,
        [sessionId]: enqueueQueuedCodeSend(prev[sessionId] ?? [], item),
      }));
      // 先保留任务输入。带规则选择的任务由 Hub 确认后才消费本次选择。
      const enqueuePayload = {
        content: input.content,
        clientMsgId: input.clientMsgId,
        workflowSkill: input.workflowSkill,
        attachments: input.attachments,
        ...(input.contextExclusion ? { contextExclusion: input.contextExclusion } : {}),
      };
      const request = api.enqueueCodeSendQueue
        ? mayEnqueue
          ? api.enqueueCodeSendQueue(sessionId, enqueuePayload, frozenIdentity, {
              beforeAuthReplay: mayEnqueue,
            })
          : api.enqueueCodeSendQueue(sessionId, enqueuePayload, frozenIdentity)
        : undefined;
      if (!request) return;
      void request
        .then((saved) => {
          scope.enqueuePending.delete(item.id);
          scope.enqueueUnknown.delete(item.id);
          if (!isScopeCurrent(scope)) return;
          const { status } = saved;
          settleSubmission(scope, item.id, { delivery: saved.contextDelivery });
          markChanged(scope, sessionId);
          if (status === 'sent' || status === 'canceled') {
            recordTerminal(scope, sessionId, item.clientMsgId, status, saved.error ?? saved.lastError ?? undefined);
            updateBySession(scope, (prev) => ({ ...prev, [sessionId]: removeQueuedCodeSend(prev[sessionId] ?? [], item.id) }));
            return;
          }
          const latest = scope.serverStatus[sessionId]?.[item.clientMsgId];
          if (isTerminalStatus(latest?.status)) return;
          updateBySession(scope, (prev) => {
            const current = prev[sessionId] ?? [];
            if (!current.some((queued) => queued.id === item.id)) return prev;
            return {
              ...prev,
              [sessionId]: current.map((known) => known.id !== item.id ? known : {
                ...known,
                serverId: saved.id,
                serverManaged: true,
                ...(!known.serverManaged ? deliveryFromQueue(saved, known.contextDelivery) : {}),
                status: latest !== statusAtRequest && (latest?.status === 'queued' || latest?.status === 'sending')
                  ? latest.status
                  : known.serverManaged ? known.status : status,
              }),
            };
          });
        })
        .catch((error: unknown) => {
          scope.enqueuePending.delete(item.id);
          if (!isScopeCurrent(scope)) return;
          markChanged(scope, sessionId);
          const terminal = scope.serverStatus[sessionId]?.[item.clientMsgId];
          if (isTerminalStatus(terminal?.status)) {
            settleSubmission(scope, item.id, {});
            return;
          }
          if (error instanceof ApiClientError && error.status >= 400 && error.status < 500) {
            settleSubmission(scope, item.id, { error });
            // 带选择的请求被明确拒绝后保留输入，由主人确认新的范围和选择。
            updateBySession(scope, (prev) => ({ ...prev, [sessionId]: (prev[sessionId] ?? []).map((queued) =>
              queued.id === item.id && input.contextExclusion
                ? { ...queued, status: 'failed', confirmedUnsent: true, error: error.userMessage } : queued) }));
            return;
          }
          scope.enqueueUnknown.add(item.id);
          onError(sessionId, '排队任务提交结果未确认，正在同步');
          void hydrate(sessionId, frozenIdentity);
        });
    },
    [api, captureEnqueueGuard, hydrate, isScopeCurrent, markChanged, onError, recordTerminal, resolveScopeForIdentity, settleSubmission, updateBySession]
  );

  const retainServerQueued = useCallback(
    (
      sessionId: string,
      input: QueueInput,
      status: 'queued' | 'sending',
      targetIdentity: QueueRequestIdentity
    ) => {
      const scope = resolveScopeForIdentity(targetIdentity);
      if (!scope) return;
      markChanged(scope, sessionId);
      const latest = scope.serverStatus[sessionId]?.[input.clientMsgId];
      if (isTerminalStatus(latest?.status)) {
        updateBySession(scope, (prev) => ({
          ...prev,
          [sessionId]: (prev[sessionId] ?? []).filter(
            (queued) => queued.clientMsgId !== input.clientMsgId
          ),
        }));
        return;
      }
      updateBySession(scope, (prev) => {
        const current = prev[sessionId] ?? [];
        const existing = current.find((queued) => queued.clientMsgId === input.clientMsgId);
        const pushedStatus = latest?.status === 'queued' || latest?.status === 'sending' ? latest.status : status;
        const currentStatus = existing?.serverManaged ? existing.status : pushedStatus;
        const added: ContextQueuedSend = {
          ...createQueuedCodeSend(sessionId, input), status: currentStatus, serverManaged: true,
          contextExclusion: input.contextExclusion, contextDelivery: input.contextDelivery,
        };
        const next = existing
          ? current.map((item) => item !== existing ? item : { ...item, status: currentStatus, serverManaged: true,
              contextDelivery: input.contextDelivery ? preferContextDelivery(item.contextDelivery, input.contextDelivery) : item.contextDelivery })
          : enqueueQueuedCodeSend(current, added);
        return { ...prev, [sessionId]: next };
      });

      // 确认 Hub 队列行与回执；对账保护避免慢查询覆盖实时状态。
      void hydrate(sessionId, scope.identity);
    },
    [hydrate, markChanged, resolveScopeForIdentity, updateBySession]
  );

  const remove = useCallback(
    async (sessionId: string, queueItemId: string, targetIdentity: QueueRequestIdentity, delivery?: ContextDeliveryDto) => {
      const scope = resolveScopeForIdentity(targetIdentity);
      if (!scope) return undefined;
      const frozenIdentity = scope.identity;
      const target = (scope.bySession[sessionId] ?? []).find(
        (item) => item.id === queueItemId
      );
      if (!target) return;
      if (scope.enqueueDeleting.has(target.id)) return;
      const contextDelivery = delivery ?? target.contextDelivery;
      const hasContext = Boolean(contextDelivery || target.contextExclusion);
      // 阻断可能发生在运输确认之后；证明由删除接口核验，不能以前端推测替代。
      const canRequeue = hasContext && target.status !== 'sending' &&
        ((contextDelivery?.state === 'blocked' && Boolean(target.serverManaged || target.serverId)) ||
          (target.confirmedUnsent && (!contextDelivery || contextDelivery.state === 'pending')));
      if (hasContext && !canRequeue && (target.serverManaged || target.serverId)) {
        onError(sessionId, '任务尚未确认可以取消，请先核对送达状态，暂不能重新提交');
        void hydrate(sessionId, frozenIdentity);
        return;
      }
      if (scope.enqueueUnknown.has(target.id) && !target.serverId) {
        onError(sessionId, '任务提交结果未确认，请先重新同步');
        return;
      }
      if (scope.enqueuePending.has(target.id) && !target.serverId) {
        onError(sessionId, '任务正在提交，请稍后再删除');
        return;
      }
      markChanged(scope, sessionId);
      if (target.serverManaged || target.serverId) {
        if (!target.serverId || !api.deleteCodeSendQueueItem) return;
        const statusAtRequest = scope.serverStatus[sessionId]?.[target.clientMsgId];
        scope.enqueueDeleting.add(target.id);
        return api
          .deleteCodeSendQueueItem(sessionId, target.serverId, frozenIdentity)
          .then((result) => {
            if (!isScopeCurrent(scope)) return undefined;
            const latest = scope.serverStatus[sessionId]?.[target.clientMsgId];
            const current = scope.bySession[sessionId]?.find((item) => item.id === target.id);
            if (!result.deleted && result.status !== 'sent' && result.status !== 'canceled' &&
                (latest !== statusAtRequest || current?.status !== target.status)) return;
            markChanged(scope, sessionId);
            if (result.deleted || result.status === 'not_found') {
              rememberServerStatus(scope.serverStatus, sessionId, target.clientMsgId, { status: 'deleted' });
            } else if (result.status === 'sent' || result.status === 'canceled') {
              recordTerminal(scope, sessionId, target.clientMsgId, result.status, result.error ?? undefined);
            } else {
              if (isTerminalStatus(latest?.status)) return;
              if (hasContext) onError(sessionId, '任务未确认取消，请先核对送达状态，暂不能重新提交');
              const { status } = result;
              updateBySession(scope, (prev) => ({
                ...prev,
                [sessionId]: updateQueuedCodeSend(prev[sessionId] ?? [], target.id, { status }),
              }));
              return;
            }
            scope.enqueueUnknown.delete(target.id);
            updateBySession(scope, (prev) => ({ ...prev, [sessionId]: removeQueuedCodeSend(prev[sessionId] ?? [], target.id) }));
            if (result.deleted && canRequeue) return target;
            if (hasContext) onError(sessionId, '任务未确认取消，请先核对送达状态，暂不能重新提交');
          })
          .catch(() => {
            if (!isScopeCurrent(scope)) return undefined;
            onError(sessionId, '删除排队任务失败，请稍后重试');
            return undefined;
          })
          .finally(() => scope.enqueueDeleting.delete(target.id));
        return;
      }
      updateBySession(scope, (prev) => ({
        ...prev,
        [sessionId]: removeQueuedCodeSend(prev[sessionId] ?? [], queueItemId),
      }));
      if (canRequeue) return target;
    },
    [api, hydrate, isScopeCurrent, markChanged, onError, recordTerminal, resolveScopeForIdentity, updateBySession]
  );

  const sendHead = useCallback(
    async (
      sessionId: string,
      targetIdentity: QueueRequestIdentity,
      allowRetryFailedHead: boolean,
      retrySync: boolean
    ) => {
      // V5-WIN-02 r11（M3-SPEC-09）：入口先捕获当前已确认目标与许可守卫；入口已不可写时不启动对账或发送。
      const maySend = captureSendHeadGuard ? captureSendHeadGuard(sessionId) : undefined;
      if (maySend === null) return undefined;
      const scope = resolveScopeForIdentity(targetIdentity);
      if (!scope) return undefined;
      const frozenIdentity = scope.identity;
      if (scope.inFlight.has(sessionId)) return undefined;
      const connection = scope.connection;
      if (!connection.online) return undefined;
      if (api.listCodeSendQueue && scope.syncedEpoch.get(sessionId) !== connection.epoch) {
        if (!scope.bySession[sessionId]?.length) return undefined;
        const pending = scope.pendingSync.get(sessionId);
        if (pending?.epoch !== connection.epoch) {
          if (!retrySync && scope.attemptedEpoch.get(sessionId) === connection.epoch) return undefined;
          void hydrate(sessionId, frozenIdentity);
        }
        while (isScopeCurrent(scope) && scope.connection === connection) {
          const sync = scope.pendingSync.get(sessionId);
          if (sync?.epoch !== connection.epoch) break;
          await sync.promise;
        }
        if (!isScopeCurrent(scope) || scope.connection !== connection || scope.syncedEpoch.get(sessionId) !== connection.epoch ||
            scope.inFlight.has(sessionId)) return undefined;
      }
      const head = headQueuedCodeSend(scope.bySession[sessionId] ?? []);
      if (!head || head.status === 'sending' || head.serverManaged) return undefined;
      // 带排除的本地失败项需要明确取消后重提，不通过旧队列降级通道直发。
      if (scope.bySession[sessionId]?.[0]?.contextExclusion) return undefined;
      if (scope.enqueuePending.has(head.id) || scope.enqueueUnknown.has(head.id)) return undefined;
      if (head.status === 'failed' && !allowRetryFailedHead) return undefined;
      // 对账/同步等待结束后、占锁与 POST 前同步复核当前目标与许可：
      // 切机或失去许可时直接返回“未发送”，保留对账后的队首内容、clientMsgId、状态与原错误，绝不置 sending。
      if (maySend && !maySend()) return undefined;

      scope.inFlight.add(sessionId);
      markChanged(scope, sessionId);
      updateBySession(scope, (prev) => ({
        ...prev,
        [sessionId]: updateQueuedCodeSend(prev[sessionId] ?? [], head.id, {
          status: 'sending',
          error: undefined,
        }),
      }));

      try {
        const result = maySend
          ? await api.sendCodeMessage(
              sessionId,
              {
                content: head.content,
                workflowSkill: head.workflowSkill,
                clientMsgId: head.clientMsgId,
                attachments: head.attachments,
              },
              { beforeAuthReplay: maySend }
            )
          : await api.sendCodeMessage(sessionId, {
              content: head.content,
              workflowSkill: head.workflowSkill,
              clientMsgId: head.clientMsgId,
              attachments: head.attachments,
            });
        if (!isScopeCurrent(scope)) return undefined;
        if ('queued' in result && result.queued === true) {
          retainServerQueued(
            sessionId,
            {
              content: head.content,
              clientMsgId: head.clientMsgId,
              workflowSkill: head.workflowSkill,
              attachments: head.attachments,
            },
            result.queueStatus,
            frozenIdentity
          );
          onQueued?.(sessionId, result);
          return result;
        }
        markChanged(scope, sessionId);
        updateBySession(scope, (prev) => ({
          ...prev,
          [sessionId]: removeQueuedCodeSend(prev[sessionId] ?? [], head.id),
        }));
        onSent(sessionId, result, head.workflowSkill);
        return result;
      } catch (err) {
        if (!isScopeCurrent(scope)) return undefined;
        const message =
          err instanceof Error && err.message
            ? err.message
            : '发送排队任务失败，请稍后重试';
        markChanged(scope, sessionId);
        updateBySession(scope, (prev) => ({
          ...prev,
          [sessionId]: updateQueuedCodeSend(prev[sessionId] ?? [], head.id, {
            status: 'failed',
            error: message,
          }),
        }));
        onError(sessionId, message);
        return undefined;
      } finally {
        scope.inFlight.delete(sessionId);
      }
    },
    [api, captureSendHeadGuard, hydrate, isScopeCurrent, markChanged, onError, onQueued, onSent, resolveScopeForIdentity, retainServerQueued, updateBySession]
  );

  const flush = useCallback(
    (sessionId: string, targetIdentity: QueueRequestIdentity, options?: { retrySync?: boolean }) =>
      sendHead(sessionId, targetIdentity, false, options?.retrySync ?? false),
    [sendHead]
  );
  const retry = useCallback(
    (sessionId: string, targetIdentity: QueueRequestIdentity) =>
      sendHead(sessionId, targetIdentity, true, true),
    [sendHead]
  );

  const applyServerStatus = useCallback(
    (
      sessionId: string,
      clientMsgId: string,
      status: 'queued' | 'sending' | 'sent' | 'canceled',
      targetIdentity: QueueRequestIdentity,
      error?: string
    ) => {
      const scope = resolveScopeForIdentity(targetIdentity);
      if (!scope) return;
      markChanged(scope, sessionId);
      if (status === 'sent' || status === 'canceled') {
        recordTerminal(scope, sessionId, clientMsgId, status, error, status === 'sent');
        updateBySession(scope, (prev) => {
          const current = prev[sessionId] ?? [];
          const next = current.filter((item) => {
            if (item.clientMsgId !== clientMsgId) return true;
            scope.enqueueUnknown.delete(item.id);
            // 已有队列终态代表原请求曾被受理。HTTP 回包晚到时只补送达证据。
            settleSubmission(scope, item.id, {});
            return false;
          });
          return next.length === current.length ? prev : { ...prev, [sessionId]: next };
        });
        return;
      }
      const latest = rememberServerStatus(
        scope.serverStatus,
        sessionId,
        clientMsgId,
        {
          status,
          error,
          errorNotified: false,
        }
      );
      if (latest.status !== status) {
        // 运输 sent 后的 queued 通知本身不是证明，先重拉服务端活动队列。
        if (latest.status === 'sent' && latest.transportOnly && status === 'queued') void hydrate(sessionId, scope.identity);
        return;
      }
      updateBySession(scope, (prev) => {
        const current = prev[sessionId] ?? [];
        const latestTarget = current.find((item) => item.clientMsgId === clientMsgId);
        if (!latestTarget) return prev;
        return {
          ...prev,
          [sessionId]: updateQueuedCodeSend(current, latestTarget.id, {
            status,
            error: status === 'queued' ? error : undefined,
            serverManaged: true,
          }),
        };
      });
    },
    [hydrate, markChanged, recordTerminal, resolveScopeForIdentity, settleSubmission, updateBySession]
  );

  return {
    bySession: visibleBySession,
    enqueue,
    retainServerQueued,
    remove,
    flush,
    retry,
    hydrate,
    pauseSync,
    pauseAllSync,
    resumeSync,
    applyServerStatus,
  };
}
