/**
 * Code 运行中发送队列 Hook（apps/web）
 * 职责：
 * 1) 运行中默认排队，不中止当前轮次；
 * 2) 一次 flush 只发送队首，成功即出队，失败保留原位等待人工重试；
 * 3) 同会话并发 flush 用 in-flight 锁去重，防止双端重复提交。
 */
import { useCallback, useRef, useState } from 'react';
import type { WorkflowSkillId } from '@nbot/shared';
import type { CodeSendMessageResult, NBotApiClient } from '../lib/api';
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

interface ServerQueueStatusEntry {
  status: ServerQueueStatus;
  error?: string;
  errorNotified?: boolean;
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
  if (previous?.status === 'sent' || previous?.status === 'canceled') {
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

export interface UseCodeSendQueueOptions {
  api: Pick<NBotApiClient, 'sendCodeMessage'> &
    Partial<
      Pick<
        NBotApiClient,
        | 'enqueueCodeSendQueue'
        | 'listCodeSendQueue'
        | 'deleteCodeSendQueueItem'
        | 'listCodeMessages'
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
}

export interface UseCodeSendQueueResult {
  bySession: Record<string, QueuedCodeSend[]>;
  enqueue: (sessionId: string, input: EnqueueCodeSendInput) => void;
  /** 保留已由 /messages 持久化入队的请求，不再重复写 Hub 队列。 */
  retainServerQueued: (
    sessionId: string,
    input: EnqueueCodeSendInput,
    status: 'queued' | 'sending'
  ) => void;
  remove: (sessionId: string, queueItemId: string) => void;
  /** 当前轮次正常结束后调用：只发送队首，失败不自动重投 */
  flush: (sessionId: string) => Promise<SendCodeMessageResult | undefined>;
  /** 用户显式重试失败队首（不跳过、不重排） */
  retry: (sessionId: string) => Promise<SendCodeMessageResult | undefined>;
  /** O10：从 Hub 持久队列恢复（刷新/换端后调用） */
  hydrate: (sessionId: string) => Promise<void>;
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
}: UseCodeSendQueueOptions): UseCodeSendQueueResult {
  const [bySession, setBySession] = useState<
    Record<string, QueuedCodeSend[]>
  >({});
  // 供事件回调读取最新队列，避免闭包拿到旧列表
  const bySessionRef = useRef(bySession);
  bySessionRef.current = bySession;
  const inFlightRef = useRef<Set<string>>(new Set());
  const serverStatusRef = useRef<ServerQueueStatusCache>({});

  const enqueue = useCallback(
    (sessionId: string, input: EnqueueCodeSendInput) => {
      const item = createQueuedCodeSend(sessionId, input);
      setBySession((prev) => ({
        ...prev,
        [sessionId]: enqueueQueuedCodeSend(prev[sessionId] ?? [], item),
      }));
      // O10：先本地入队保证交互即时，再异步写 Hub；失败不阻塞发送。
      void api
        .enqueueCodeSendQueue?.(sessionId, {
          content: input.content,
          clientMsgId: input.clientMsgId,
          workflowSkill: input.workflowSkill,
          attachments: input.attachments,
        })
        .then((saved) => {
          setBySession((prev) => ({
            ...prev,
            [sessionId]: updateQueuedCodeSend(prev[sessionId] ?? [], item.id, {
              serverId: saved.id,
            }),
          }));
        })
        .catch(() => undefined);
    },
    [api]
  );

  const retainServerQueued = useCallback(
    (
      sessionId: string,
      input: EnqueueCodeSendInput,
      status: 'queued' | 'sending'
    ) => {
      const latest = serverStatusRef.current[sessionId]?.[input.clientMsgId];
      if (latest?.status === 'sent') {
        setBySession((prev) => ({
          ...prev,
          [sessionId]: (prev[sessionId] ?? []).filter(
            (queued) => queued.clientMsgId !== input.clientMsgId
          ),
        }));
        return;
      }
      if (latest?.status === 'canceled') {
        setBySession((prev) => ({
          ...prev,
          [sessionId]: (prev[sessionId] ?? []).filter(
            (queued) => queued.clientMsgId !== input.clientMsgId
          ),
        }));
        if (!latest.errorNotified) {
          onError(sessionId, latest.error || '排队任务已取消，请重发');
          rememberServerStatus(serverStatusRef.current, sessionId, input.clientMsgId, {
            ...latest,
            errorNotified: true,
          });
        }
        return;
      }
      const currentStatus = latest?.status ?? status;
      setBySession((prev) => ({
        ...prev,
        [sessionId]: (() => {
          const current = prev[sessionId] ?? [];
          const appliedStatus =
            serverStatusRef.current[sessionId]?.[input.clientMsgId];
          if (
            appliedStatus?.status === 'sent' ||
            appliedStatus?.status === 'canceled'
          ) {
            return current.filter(
              (queued) => queued.clientMsgId !== input.clientMsgId
            );
          }
          const finalStatus = appliedStatus?.status ?? currentStatus;
          const existing = current.find(
            (queued) => queued.clientMsgId === input.clientMsgId
          );
          return existing
            ? updateQueuedCodeSend(current, existing.id, {
                status: finalStatus,
                error: undefined,
                serverManaged: true,
              })
            : enqueueQueuedCodeSend(current, {
                ...createQueuedCodeSend(sessionId, input),
                status: currentStatus,
                serverManaged: true,
              });
        })(),
      }));

      // 回执可能早于 HTTP 响应到达；只补齐 Hub 行 ID，不覆盖实时状态。
      void api.listCodeSendQueue?.(sessionId).then((snapshot) => {
        const serverItem = snapshot.items.find(
          (queued) => queued.clientMsgId === input.clientMsgId
        );
        const latestStatus =
          serverStatusRef.current[sessionId]?.[input.clientMsgId];
        setBySession((prev) => {
          const current = prev[sessionId] ?? [];
          const local = current.find(
            (queued) => queued.clientMsgId === input.clientMsgId
          );
          if (!local) return prev;
          const currentServerStatus =
            serverStatusRef.current[sessionId]?.[input.clientMsgId];
          if (
            currentServerStatus?.status === 'sent' ||
            currentServerStatus?.status === 'canceled' ||
            latestStatus?.status === 'sent' ||
            latestStatus?.status === 'canceled' ||
            !serverItem
          ) {
            return {
              ...prev,
              [sessionId]: removeQueuedCodeSend(current, local.id),
            };
          }
          return {
            ...prev,
            [sessionId]: updateQueuedCodeSend(current, local.id, {
              serverId: serverItem.id,
              status:
                latestStatus?.status === 'sending' ||
                (!latestStatus && serverItem.status === 'sending')
                  ? 'sending'
                  : 'queued',
              serverManaged: true,
            }),
          };
        });
      }).catch(() => undefined);
    },
    [api, onError]
  );

  const remove = useCallback(
    (sessionId: string, queueItemId: string) => {
      const target = (bySessionRef.current[sessionId] ?? []).find(
        (item) => item.id === queueItemId
      );
      if (target?.serverManaged) {
        if (
          !target.serverId ||
          !api.deleteCodeSendQueueItem ||
          !api.listCodeSendQueue ||
          !api.listCodeMessages
        ) {
          return;
        }
        // sending 项不能由 Hub 删除；查询结果确认仍在队列时继续显示。
        void api
          .deleteCodeSendQueueItem(sessionId, target.serverId)
          .then(() => api.listCodeSendQueue?.(sessionId))
          .then(async (snapshot) => {
            if (!snapshot) return;
            const currentItem = (bySessionRef.current[sessionId] ?? []).find(
              (item) => item.id === queueItemId
            );
            if (!currentItem) return;
            const serverItem = snapshot.items.find(
              (item) => item.clientMsgId === currentItem.clientMsgId
            );
            const savedMessages = serverItem
              ? null
              : await api.listCodeMessages?.(sessionId);
            const messageExists = savedMessages?.items.some(
              (message) => message.clientMsgId === currentItem.clientMsgId
            );
            if (!serverItem) {
              // 活动队列已无此项时，以消息表区分已派发与成功取消。
              rememberServerStatus(serverStatusRef.current, sessionId, currentItem.clientMsgId, {
                status: messageExists ? 'sent' : 'canceled',
                errorNotified: true,
              });
            }
            setBySession((prev) => {
              const current = prev[sessionId] ?? [];
              const local = current.find((item) => item.id === queueItemId);
              if (!local) return prev;
              const next = serverItem
                ? updateQueuedCodeSend(current, local.id, {
                    serverId: serverItem.id,
                    status:
                      serverItem.status === 'sending' ? 'sending' : 'queued',
                    error: undefined,
                    serverManaged: true,
                  })
                : removeQueuedCodeSend(current, local.id);
              return { ...prev, [sessionId]: next };
            });
          })
          .catch(() => undefined);
        return;
      }
      setBySession((prev) => ({
        ...prev,
        [sessionId]: removeQueuedCodeSend(prev[sessionId] ?? [], queueItemId),
      }));
      if (target?.serverId) {
        void api
          .deleteCodeSendQueueItem?.(sessionId, target.serverId)
          .catch(() => undefined);
      }
    },
    [api]
  );

  /** O10：把 Hub 持久队列合并回本地；按 clientMsgId 去重，失败项保持在本地位次 */
  const hydrate = useCallback(
    async (sessionId: string) => {
      if (!api.listCodeSendQueue) return;
      try {
        const result = await api.listCodeSendQueue(sessionId);
        setBySession((prev) => {
          const current = prev[sessionId] ?? [];
          const known = new Set(current.map((item) => item.clientMsgId));
          const restored: QueuedCodeSend[] = result.items
            .filter(
              (item) =>
                !known.has(item.clientMsgId) &&
                Boolean(item.clientMsgId) &&
                typeof item.content === 'string'
            )
            .map((item) => ({
              id: item.id,
              serverId: item.id,
              sessionId,
              content: item.content,
              clientMsgId: item.clientMsgId,
              attachments: item.attachments,
              workflowSkill: item.workflowSkill,
              createdAt: item.createdAt,
              status: 'queued',
            }));
          if (restored.length === 0) return prev;
          return { ...prev, [sessionId]: [...current, ...restored] };
        });
      } catch {
        // 离线/旧服务端：保留本地队列，不打断使用
      }
    },
    [api]
  );

  const sendHead = useCallback(
    async (sessionId: string, allowRetryFailedHead: boolean) => {
      if (inFlightRef.current.has(sessionId)) return undefined;
      const head = headQueuedCodeSend(bySessionRef.current[sessionId] ?? []);
      if (!head || head.status === 'sending' || head.serverManaged) return undefined;
      if (head.status === 'failed' && !allowRetryFailedHead) return undefined;

      inFlightRef.current.add(sessionId);
      setBySession((prev) => ({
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
        setBySession((prev) => ({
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
        setBySession((prev) => ({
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
    [api, onError, onQueued, onSent, retainServerQueued]
  );

  const flush = useCallback(
    (sessionId: string) => sendHead(sessionId, false),
    [sendHead]
  );
  const retry = useCallback(
    (sessionId: string) => sendHead(sessionId, true),
    [sendHead]
  );

  const applyServerStatus = useCallback(
    (
      sessionId: string,
      clientMsgId: string,
      status: 'queued' | 'sending' | 'sent' | 'canceled',
      error?: string
    ) => {
      const current = bySessionRef.current[sessionId] ?? [];
      const target = current.find((item) => item.clientMsgId === clientMsgId);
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
      if (latest.status !== status) return;
      if (status === 'canceled' && !latest.errorNotified) {
        onError(sessionId, error || '排队任务已取消，请重发');
        rememberServerStatus(serverStatusRef.current, sessionId, clientMsgId, {
          ...latest,
          errorNotified: true,
        });
      }
      if (!target) return;
      if (status === 'sent' || status === 'canceled') {
        setBySession((prev) => ({
          ...prev,
          [sessionId]: removeQueuedCodeSend(
            prev[sessionId] ?? [],
            target.id
          ),
        }));
        return;
      }
      setBySession((prev) => ({
        ...prev,
        [sessionId]: updateQueuedCodeSend(prev[sessionId] ?? [], target.id, {
          status,
          error: status === 'queued' ? error : undefined,
          serverManaged: true,
        }),
      }));
    },
    [onError]
  );

  return {
    bySession,
    enqueue,
    retainServerQueued,
    remove,
    flush,
    retry,
    hydrate,
    applyServerStatus,
  };
}
