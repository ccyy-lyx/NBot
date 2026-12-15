/**
 * Code 运行中发送队列 Hook（apps/web）
 * 职责：
 * 1) 运行中默认排队，不中止当前轮次；
 * 2) 一次 flush 只发送队首，成功即出队，失败保留原位等待人工重试；
 * 3) 同会话并发 flush 用 in-flight 锁去重，防止双端重复提交。
 */
import { useCallback, useRef, useState } from 'react';
import type { CodeQueuedSendDto, CodeSendQueueLookupDto, ContextDeliveryDto, ContextExclusionReq, WorkflowSkillId } from '@nbot/shared';
import { ApiClientError, type CodeSendMessageResult, type NBotApiClient } from '../lib/api';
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

export interface UseCodeSendQueueOptions {
  api: Pick<NBotApiClient, 'sendCodeMessage'> &
    Partial<
      Pick<
        NBotApiClient,
        | 'enqueueCodeSendQueue'
        | 'listCodeSendQueue'
        | 'deleteCodeSendQueueItem'
      >
    >;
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
}

export interface UseCodeSendQueueResult {
  bySession: Record<string, ContextQueuedSend[]>;
  enqueue: (sessionId: string, input: QueueInput, confirmation?: SubmissionConfirmation) => void;
  /** 保留已由 /messages 持久化入队的请求，不再重复写 Hub 队列。 */
  retainServerQueued: (
    sessionId: string,
    input: QueueInput,
    status: 'queued' | 'sending'
  ) => void;
  remove: (sessionId: string, queueItemId: string, delivery?: ContextDeliveryDto) => Promise<ContextQueuedSend | undefined>;
  /** 当前轮次正常结束后调用：只发送队首，失败不自动重投 */
  flush: (sessionId: string, options?: { retrySync?: boolean }) => Promise<SendCodeMessageResult | undefined>;
  /** 用户显式重试失败队首（不跳过、不重排） */
  retry: (sessionId: string) => Promise<SendCodeMessageResult | undefined>;
  /** O10：从 Hub 持久队列恢复（刷新/换端后调用） */
  hydrate: (sessionId: string) => Promise<void>;
  /** 重连或会话切换开始时先阻止发送，直到快照成功对账。 */
  pauseSync: (sessionId: string) => void;
  /** 断线后暂停所有已知会话，避免后台终态触发未对账的发送。 */
  pauseAllSync: () => void;
  /** 恢复在线时开启新世代，返回连接是否刚恢复。 */
  resumeSync: () => boolean;
  /** B2-5：消费服务端 code.queue.updated，收口本地排队项 */
  applyServerStatus: (
    sessionId: string,
    clientMsgId: string,
    status: 'queued' | 'sending' | 'sent' | 'canceled',
    error?: string
  ) => void;
}

export function useCodeSendQueue({
  api,
  onSent,
  onQueued,
  onError,
  onSyncError,
  onSyncSuccess,
  initiallyOnline = true,
}: UseCodeSendQueueOptions): UseCodeSendQueueResult {
  const [bySession, setBySession] = useState<
    Record<string, ContextQueuedSend[]>
  >({});
  // 队列 ref 在事件中同步更新，避免 React 延后提交时丢失快照或推送。
  const bySessionRef = useRef(bySession);
  const updateBySession = useCallback(
    (update: (previous: Record<string, ContextQueuedSend[]>) => Record<string, ContextQueuedSend[]>) => {
      const next = update(bySessionRef.current);
      if (next !== bySessionRef.current) {
        bySessionRef.current = next;
        setBySession(next);
      }
    },
    []
  );
  const inFlightRef = useRef<Set<string>>(new Set());
  const serverStatusRef = useRef<ServerQueueStatusCache>({});
  const revisionRef = useRef<Record<string, number>>({});
  const snapshotRequestRef = useRef<Record<string, number>>({});
  const enqueuePendingRef = useRef<Set<string>>(new Set());
  const enqueueUnknownRef = useRef<Set<string>>(new Set());
  const enqueueDeletingRef = useRef<Set<string>>(new Set());
  const contextConfirmations = useRef(new Map<string, SubmissionConfirmation>());
  const settleSubmission = useCallback((itemId: string, result: { delivery?: ContextDeliveryDto; error?: unknown }) => {
    const confirmation = contextConfirmations.current.get(itemId);
    contextConfirmations.current.delete(itemId);
    if (result.error) confirmation?.rejected(result.error);
    else confirmation?.accepted(result.delivery);
  }, []);
  const connectionRef = useRef({ online: initiallyOnline, epoch: 0 });
  const syncedEpochRef = useRef(new Map<string, number>());
  const attemptedEpochRef = useRef(new Map<string, number>());
  const pendingSyncRef = useRef(new Map<string, { epoch: number; promise: Promise<void> }>());

  // 本地操作与实时事件都会使之前发起的队列快照失效。
  const markChanged = useCallback((sessionId: string) => {
    revisionRef.current[sessionId] = (revisionRef.current[sessionId] ?? 0) + 1;
  }, []);

  const pauseSync = useCallback((sessionId: string) => {
    snapshotRequestRef.current[sessionId] = (snapshotRequestRef.current[sessionId] ?? 0) + 1;
    syncedEpochRef.current.delete(sessionId);
    attemptedEpochRef.current.set(sessionId, connectionRef.current.epoch);
    pendingSyncRef.current.delete(sessionId);
  }, []);

  const pauseAllSync = useCallback(() => {
    const { online, epoch } = connectionRef.current;
    if (online) connectionRef.current = { online: false, epoch: epoch + 1 };
  }, []);

  const resumeSync = useCallback(() => {
    const { online, epoch } = connectionRef.current;
    if (online) return false;
    connectionRef.current = { online: true, epoch: epoch + 1 };
    return true;
  }, []);

  const recordTerminal = useCallback((sessionId: string, clientMsgId: string, status: 'sent' | 'canceled', error?: string, transportOnly = false) => {
    const latest = rememberServerStatus(serverStatusRef.current, sessionId, clientMsgId, { status, error, transportOnly });
    if (latest.status === 'canceled' && !latest.errorNotified) {
      latest.errorNotified = true;
      onError(sessionId, latest.error || '排队任务已取消，请重发');
    }
  }, [onError]);

  /** 按 Hub 活动队列对账；较新的事件、操作或请求优先于旧快照。 */
  const readQueueSnapshot = useCallback(
    async (sessionId: string) => {
      if (!api.listCodeSendQueue) return;
      const requestId = (snapshotRequestRef.current[sessionId] ?? 0) + 1;
      snapshotRequestRef.current[sessionId] = requestId;
      const connection = connectionRef.current;
      syncedEpochRef.current.delete(sessionId);
      if (connection.online) attemptedEpochRef.current.set(sessionId, connection.epoch);
      const isCurrent = () => snapshotRequestRef.current[sessionId] === requestId && connectionRef.current === connection;
      try {
        // 一次重读吸收查询期间的新事件；持续变化时保留当前状态等下一次对账。
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const revision = revisionRef.current[sessionId] ?? 0;
          const lookupIds = (bySessionRef.current[sessionId] ?? [])
            .filter((item) => item.serverManaged || item.serverId || enqueueUnknownRef.current.has(item.id))
            .map((item) => item.clientMsgId);
          const result = await api.listCodeSendQueue(sessionId, lookupIds.length > 0 ? lookupIds : undefined);
          if (!isCurrent()) return;
          if ((revisionRef.current[sessionId] ?? 0) !== revision) continue;

          // sent 可能只是运输回执；服务端以活动阻断队列为准，删除/取消终态仍不能复活。
          for (const item of result.items) {
            const prior = serverStatusRef.current[sessionId]?.[item.clientMsgId];
            if (prior?.status === 'sent' && item.status === 'queued' && item.contextDelivery?.state === 'blocked') {
              delete serverStatusRef.current[sessionId]?.[item.clientMsgId];
            }
          }

          const lookups = new Map<string, CodeSendQueueLookupDto>();
          for (const id of lookupIds) {
            const status = result.statuses && Object.hasOwn(result.statuses, id) ? result.statuses[id] : undefined;
            if (!status || result.items.some((item) => item.clientMsgId === id)) continue;
            lookups.set(id, status);
            if (status.status === 'sent' || status.status === 'canceled') {
              recordTerminal(sessionId, id, status.status, status.error ?? undefined);
            }
          }
          for (const item of bySessionRef.current[sessionId] ?? []) {
            if (!enqueueUnknownRef.current.has(item.id) || !contextConfirmations.current.has(item.id)) continue;
            const saved = result.items.find(({ clientMsgId }) => clientMsgId === item.clientMsgId);
            const status = lookups.get(item.clientMsgId)?.status;
            if (!saved && !status) continue;
            settleSubmission(item.id, status === 'not_found' ? { error: new Error('排队任务尚未受理') } : { delivery: saved?.contextDelivery });
          }
          updateBySession((prev) => {
            const current = prev[sessionId] ?? [];
            const active = result.items.filter(
              (item) =>
                Boolean(item.clientMsgId) &&
                typeof item.content === 'string' &&
                (item.status === 'queued' || item.status === 'sending') &&
                !isTerminalStatus(serverStatusRef.current[sessionId]?.[item.clientMsgId]?.status)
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
              if (serverItems.has(item.clientMsgId) || isTerminalStatus(serverStatusRef.current[sessionId]?.[item.clientMsgId]?.status)) {
                enqueueUnknownRef.current.delete(item.id);
                return [];
              }
              const lookup = lookups.get(item.clientMsgId);
              if (lookup?.status === 'not_found' && (item.serverManaged || item.serverId)) {
                enqueueUnknownRef.current.delete(item.id);
                rememberServerStatus(serverStatusRef.current, sessionId, item.clientMsgId, { status: 'deleted' });
                return [];
              }
              if (lookup?.status === 'not_found' && enqueueUnknownRef.current.delete(item.id)) {
                delete serverStatusRef.current[sessionId]?.[item.clientMsgId];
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
          for (const item of bySessionRef.current[sessionId] ?? []) {
            if (item.serverId) enqueueUnknownRef.current.delete(item.id);
          }
          if (connection.online) syncedEpochRef.current.set(sessionId, connection.epoch);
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
    [api, onError, onSyncError, onSyncSuccess, recordTerminal, settleSubmission, updateBySession]
  );

  const hydrate = useCallback((sessionId: string) => {
    const { epoch } = connectionRef.current;
    const promise = readQueueSnapshot(sessionId).finally(() => {
      if (pendingSyncRef.current.get(sessionId)?.promise === promise) {
        pendingSyncRef.current.delete(sessionId);
      }
    });
    pendingSyncRef.current.set(sessionId, { epoch, promise });
    return promise;
  }, [readQueueSnapshot]);

  const enqueue = useCallback(
    (sessionId: string, input: QueueInput, confirmation?: SubmissionConfirmation) => {
      const item: ContextQueuedSend = { ...createQueuedCodeSend(sessionId, input), contextExclusion: input.contextExclusion };
      if (confirmation) contextConfirmations.current.set(item.id, confirmation);
      const statusAtRequest = serverStatusRef.current[sessionId]?.[item.clientMsgId];
      if (api.enqueueCodeSendQueue) enqueuePendingRef.current.add(item.id);
      markChanged(sessionId);
      updateBySession((prev) => ({
        ...prev,
        [sessionId]: enqueueQueuedCodeSend(prev[sessionId] ?? [], item),
      }));
      // 先保留任务输入。带规则选择的任务由 Hub 确认后才消费本次选择。
      void api
        .enqueueCodeSendQueue?.(sessionId, {
          content: input.content,
          clientMsgId: input.clientMsgId,
          workflowSkill: input.workflowSkill,
          attachments: input.attachments,
          ...(input.contextExclusion ? { contextExclusion: input.contextExclusion } : {}),
        })
        .then((saved) => {
          const { status } = saved;
          enqueuePendingRef.current.delete(item.id);
          enqueueUnknownRef.current.delete(item.id);
          settleSubmission(item.id, { delivery: saved.contextDelivery });
          markChanged(sessionId);
          if (status === 'sent' || status === 'canceled') {
            recordTerminal(sessionId, item.clientMsgId, status, saved.error ?? saved.lastError ?? undefined);
            updateBySession((prev) => ({ ...prev, [sessionId]: removeQueuedCodeSend(prev[sessionId] ?? [], item.id) }));
            return;
          }
          const latest = serverStatusRef.current[sessionId]?.[item.clientMsgId];
          if (isTerminalStatus(latest?.status)) return;
          updateBySession((prev) => {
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
          enqueuePendingRef.current.delete(item.id);
          markChanged(sessionId);
          const terminal = serverStatusRef.current[sessionId]?.[item.clientMsgId];
          if (isTerminalStatus(terminal?.status)) {
            settleSubmission(item.id, {});
            return;
          }
          if (error instanceof ApiClientError && error.status >= 400 && error.status < 500) {
            settleSubmission(item.id, { error });
            // 带选择的请求被明确拒绝后保留输入，由主人确认新的范围和选择。
            updateBySession((prev) => ({ ...prev, [sessionId]: (prev[sessionId] ?? []).map((queued) =>
              queued.id === item.id && input.contextExclusion
                ? { ...queued, status: 'failed', confirmedUnsent: true, error: error.userMessage } : queued) }));
            return;
          }
          enqueueUnknownRef.current.add(item.id);
          onError(sessionId, '排队任务提交结果未确认，正在同步');
          void hydrate(sessionId);
        });
    },
    [api, hydrate, markChanged, onError, recordTerminal, settleSubmission, updateBySession]
  );

  const retainServerQueued = useCallback(
    (
      sessionId: string,
      input: QueueInput,
      status: 'queued' | 'sending'
    ) => {
      markChanged(sessionId);
      const latest = serverStatusRef.current[sessionId]?.[input.clientMsgId];
      if (isTerminalStatus(latest?.status)) {
        updateBySession((prev) => ({
          ...prev,
          [sessionId]: (prev[sessionId] ?? []).filter(
            (queued) => queued.clientMsgId !== input.clientMsgId
          ),
        }));
        return;
      }
      updateBySession((prev) => {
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
      void hydrate(sessionId);
    },
    [hydrate, markChanged, updateBySession]
  );

  const remove = useCallback(
    async (sessionId: string, queueItemId: string, delivery?: ContextDeliveryDto) => {
      const target = (bySessionRef.current[sessionId] ?? []).find(
        (item) => item.id === queueItemId
      );
      if (!target) return;
      if (enqueueDeletingRef.current.has(target.id)) return;
      const contextDelivery = delivery ?? target.contextDelivery;
      const hasContext = Boolean(contextDelivery || target.contextExclusion);
      // 阻断可能发生在运输确认之后；证明由删除接口核验，不能以前端推测替代。
      const canRequeue = hasContext && target.status !== 'sending' &&
        ((contextDelivery?.state === 'blocked' && Boolean(target.serverManaged || target.serverId)) ||
          (target.confirmedUnsent && (!contextDelivery || contextDelivery.state === 'pending')));
      if (hasContext && !canRequeue && (target.serverManaged || target.serverId)) {
        onError(sessionId, '任务尚未确认可以取消，请先核对送达状态，暂不能重新提交');
        void hydrate(sessionId);
        return;
      }
      if (enqueueUnknownRef.current.has(target.id) && !target.serverId) {
        onError(sessionId, '任务提交结果未确认，请先重新同步');
        return;
      }
      if (enqueuePendingRef.current.has(target.id) && !target.serverId) {
        onError(sessionId, '任务正在提交，请稍后再删除');
        return;
      }
      markChanged(sessionId);
      if (target.serverManaged || target.serverId) {
        if (!target.serverId || !api.deleteCodeSendQueueItem) return;
        const statusAtRequest = serverStatusRef.current[sessionId]?.[target.clientMsgId];
        enqueueDeletingRef.current.add(target.id);
        return api
          .deleteCodeSendQueueItem(sessionId, target.serverId)
          .then((result) => {
            const latest = serverStatusRef.current[sessionId]?.[target.clientMsgId];
            const current = bySessionRef.current[sessionId]?.find((item) => item.id === target.id);
            if (!result.deleted && result.status !== 'sent' && result.status !== 'canceled' &&
                (latest !== statusAtRequest || current?.status !== target.status)) return;
            markChanged(sessionId);
            if (result.deleted || result.status === 'not_found') {
              rememberServerStatus(serverStatusRef.current, sessionId, target.clientMsgId, { status: 'deleted' });
            } else if (result.status === 'sent' || result.status === 'canceled') {
              recordTerminal(sessionId, target.clientMsgId, result.status, result.error ?? undefined);
            } else {
              if (isTerminalStatus(latest?.status)) return;
              if (hasContext) onError(sessionId, '任务未确认取消，请先核对送达状态，暂不能重新提交');
              const { status } = result;
              updateBySession((prev) => ({
                ...prev,
                [sessionId]: updateQueuedCodeSend(prev[sessionId] ?? [], target.id, { status }),
              }));
              return;
            }
            enqueueUnknownRef.current.delete(target.id);
            updateBySession((prev) => ({ ...prev, [sessionId]: removeQueuedCodeSend(prev[sessionId] ?? [], target.id) }));
            if (result.deleted && canRequeue) return target;
            if (hasContext) onError(sessionId, '任务未确认取消，请先核对送达状态，暂不能重新提交');
          })
          .catch(() => {
            onError(sessionId, '删除排队任务失败，请稍后重试');
            return undefined;
          })
          .finally(() => enqueueDeletingRef.current.delete(target.id));
        return;
      }
      updateBySession((prev) => ({
        ...prev,
        [sessionId]: removeQueuedCodeSend(prev[sessionId] ?? [], queueItemId),
      }));
      if (canRequeue) return target;
    },
    [api, hydrate, markChanged, onError, recordTerminal, updateBySession]
  );

  const sendHead = useCallback(
    async (sessionId: string, allowRetryFailedHead: boolean, retrySync: boolean) => {
      if (inFlightRef.current.has(sessionId)) return undefined;
      const connection = connectionRef.current;
      if (!connection.online) return undefined;
      if (api.listCodeSendQueue && syncedEpochRef.current.get(sessionId) !== connection.epoch) {
        if (!bySessionRef.current[sessionId]?.length) return undefined;
        const pending = pendingSyncRef.current.get(sessionId);
        if (pending?.epoch !== connection.epoch) {
          if (!retrySync && attemptedEpochRef.current.get(sessionId) === connection.epoch) return undefined;
          void hydrate(sessionId);
        }
        while (connectionRef.current === connection) {
          const sync = pendingSyncRef.current.get(sessionId);
          if (sync?.epoch !== connection.epoch) break;
          await sync.promise;
        }
        if (connectionRef.current !== connection || syncedEpochRef.current.get(sessionId) !== connection.epoch ||
            inFlightRef.current.has(sessionId)) return undefined;
      }
      const head = headQueuedCodeSend(bySessionRef.current[sessionId] ?? []);
      if (!head || head.status === 'sending' || head.serverManaged) return undefined;
      // 带排除的本地失败项需要明确取消后重提，不通过旧队列降级通道直发。
      if (bySessionRef.current[sessionId]?.[0]?.contextExclusion) return undefined;
      if (enqueuePendingRef.current.has(head.id) || enqueueUnknownRef.current.has(head.id)) return undefined;
      if (head.status === 'failed' && !allowRetryFailedHead) return undefined;

      inFlightRef.current.add(sessionId);
      markChanged(sessionId);
      updateBySession((prev) => ({
        ...prev,
        [sessionId]: updateQueuedCodeSend(prev[sessionId] ?? [], head.id, {
          status: 'sending',
          error: undefined,
        }),
      }));

      try {
        const result = await api.sendCodeMessage(sessionId, {
          content: head.content,
          workflowSkill: head.workflowSkill,
          clientMsgId: head.clientMsgId,
          attachments: head.attachments,
        });
        if ('queued' in result && result.queued === true) {
          retainServerQueued(
            sessionId,
            {
              content: head.content,
              clientMsgId: head.clientMsgId,
              workflowSkill: head.workflowSkill,
              attachments: head.attachments,
            },
            result.queueStatus
          );
          onQueued?.(sessionId, result);
          return result;
        }
        markChanged(sessionId);
        updateBySession((prev) => ({
          ...prev,
          [sessionId]: removeQueuedCodeSend(prev[sessionId] ?? [], head.id),
        }));
        onSent(sessionId, result, head.workflowSkill);
        return result;
      } catch (err) {
        const message =
          err instanceof Error && err.message
            ? err.message
            : '发送排队任务失败，请稍后重试';
        markChanged(sessionId);
        updateBySession((prev) => ({
          ...prev,
          [sessionId]: updateQueuedCodeSend(prev[sessionId] ?? [], head.id, {
            status: 'failed',
            error: message,
          }),
        }));
        onError(sessionId, message);
        return undefined;
      } finally {
        inFlightRef.current.delete(sessionId);
      }
    },
    [api, hydrate, markChanged, onError, onQueued, onSent, retainServerQueued, updateBySession]
  );

  const flush = useCallback(
    (sessionId: string, options?: { retrySync?: boolean }) => sendHead(sessionId, false, options?.retrySync ?? false),
    [sendHead]
  );
  const retry = useCallback(
    (sessionId: string) => sendHead(sessionId, true, true),
    [sendHead]
  );

  const applyServerStatus = useCallback(
    (
      sessionId: string,
      clientMsgId: string,
      status: 'queued' | 'sending' | 'sent' | 'canceled',
      error?: string
    ) => {
      markChanged(sessionId);
      if (status === 'sent' || status === 'canceled') {
        recordTerminal(sessionId, clientMsgId, status, error, status === 'sent');
        updateBySession((prev) => {
          const current = prev[sessionId] ?? [];
          const next = current.filter((item) => {
            if (item.clientMsgId !== clientMsgId) return true;
            enqueueUnknownRef.current.delete(item.id);
            // 已有队列终态代表原请求曾被受理。HTTP 回包晚到时只补送达证据。
            settleSubmission(item.id, {});
            return false;
          });
          return next.length === current.length ? prev : { ...prev, [sessionId]: next };
        });
        return;
      }
      const latest = rememberServerStatus(
        serverStatusRef.current,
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
        if (latest.status === 'sent' && latest.transportOnly && status === 'queued') void hydrate(sessionId);
        return;
      }
      updateBySession((prev) => {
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
    [hydrate, markChanged, recordTerminal, settleSubmission, updateBySession]
  );

  return {
    bySession,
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
