/**
 * Code 运行中发送队列 Hook（apps/web）
 * 职责：
 * 1) 运行中默认排队，不中止当前轮次；
 * 2) 一次 flush 只发送队首，成功即出队，失败保留原位等待人工重试；
 * 3) 同会话并发 flush 用 in-flight 锁去重，防止双端重复提交。
 */
import { useCallback, useRef, useState } from 'react';
import type { WorkflowSkillId } from '@nbot/shared';
import type { NBotApiClient } from '../lib/api';
import {
  createQueuedCodeSend,
  enqueueQueuedCodeSend,
  headQueuedCodeSend,
  removeQueuedCodeSend,
  updateQueuedCodeSend,
  type EnqueueCodeSendInput,
  type QueuedCodeSend,
} from '../lib/codeSendQueue';

type SendCodeMessageResult = Awaited<
  ReturnType<NBotApiClient['sendCodeMessage']>
>;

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
  onError: (sessionId: string, message: string) => void;
}

export interface UseCodeSendQueueResult {
  bySession: Record<string, QueuedCodeSend[]>;
  enqueue: (sessionId: string, input: EnqueueCodeSendInput) => void;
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
  onError,
}: UseCodeSendQueueOptions): UseCodeSendQueueResult {
  const [bySession, setBySession] = useState<
    Record<string, QueuedCodeSend[]>
  >({});
  // 供事件回调读取最新队列，避免闭包拿到旧列表
  const bySessionRef = useRef(bySession);
  bySessionRef.current = bySession;
  const inFlightRef = useRef<Set<string>>(new Set());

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

  const remove = useCallback(
    (sessionId: string, queueItemId: string) => {
      const target = (bySessionRef.current[sessionId] ?? []).find(
        (item) => item.id === queueItemId
      );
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
      if (!head || head.status === 'sending') return undefined;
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
    [api, onError, onSent]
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
      if (!target) return;
      if (status === 'sent' || status === 'canceled') {
        setBySession((prev) => ({
          ...prev,
          [sessionId]: removeQueuedCodeSend(
            prev[sessionId] ?? [],
            target.id
          ),
        }));
        if (status === 'canceled') {
          onError(sessionId, error || '排队任务已取消，请重发');
        }
        return;
      }
      setBySession((prev) => ({
        ...prev,
        [sessionId]: updateQueuedCodeSend(prev[sessionId] ?? [], target.id, {
          status,
          error: status === 'queued' ? error : undefined,
        }),
      }));
    },
    [onError]
  );

  return { bySession, enqueue, remove, flush, retry, hydrate, applyServerStatus };
}
