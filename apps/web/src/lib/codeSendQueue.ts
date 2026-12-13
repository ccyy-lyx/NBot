/**
 * Code 运行中发送队列的纯函数核心（apps/web）
 * 职责：严格 FIFO、按 id 精确删除、失败保留原位；不负责网络与 React 状态。
 */
import type {
  CodeAttachmentMetaDto,
  WorkflowSkillId,
} from '@nbot/shared';

export type QueuedCodeSendStatus = 'queued' | 'sending' | 'failed';

export interface QueuedCodeSend {
  id: string;
  /** Hub 持久队列行 id；未落库时为空 */
  serverId?: string;
  sessionId: string;
  content: string;
  clientMsgId: string;
  attachments?: CodeAttachmentMetaDto[];
  workflowSkill: WorkflowSkillId;
  createdAt: string;
  status: QueuedCodeSendStatus;
  /** /messages 202 已由 Hub 持久化，后续推进与回执由服务端负责。 */
  serverManaged?: boolean;
  error?: string;
}

export interface EnqueueCodeSendInput {
  content: string;
  clientMsgId: string;
  attachments?: CodeAttachmentMetaDto[];
  workflowSkill: WorkflowSkillId;
}

function makeQueueId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `queue-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function createQueuedCodeSend(
  sessionId: string,
  input: EnqueueCodeSendInput
): QueuedCodeSend {
  return {
    id: makeQueueId(),
    sessionId,
    content: input.content,
    clientMsgId: input.clientMsgId,
    attachments: input.attachments,
    workflowSkill: input.workflowSkill,
    createdAt: new Date().toISOString(),
    status: 'queued',
  };
}

export function enqueueQueuedCodeSend(
  list: QueuedCodeSend[],
  item: QueuedCodeSend
): QueuedCodeSend[] {
  return [...list, item];
}

export function removeQueuedCodeSend(
  list: QueuedCodeSend[],
  id: string
): QueuedCodeSend[] {
  return list.filter((item) => item.id !== id);
}

/** 严格 FIFO：永远只看队首，失败时后续任务不得插队 */
export function headQueuedCodeSend(
  list: QueuedCodeSend[]
): QueuedCodeSend | undefined {
  return list[0];
}

export function updateQueuedCodeSend(
  list: QueuedCodeSend[],
  id: string,
  patch: Partial<
    Pick<QueuedCodeSend, 'status' | 'error' | 'serverId' | 'serverManaged'>
  >
): QueuedCodeSend[] {
  return list.map((item) =>
    item.id === id ? { ...item, ...patch, error: patch.error } : item
  );}
