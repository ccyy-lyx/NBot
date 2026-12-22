/**
 * 可选备用外部提醒通道异步派发器（apps/server）
 * 职责：当 Code 模式产生待审批操作时，异步即发即忘（5s 超时）向主人配置的 ntfy / 飞书 / 企微 / 通用 Webhook 推送固定安全摘要；
 * 外发内容只允许固定类别、固定标题与服务端审批 UUID，不携带命令、路径、会话/项目标题或任何来源自由文本。
 * 任何外部通道超时、500 或配置错误仅脱敏写入 notification_channels.last_error，绝不阻塞或弄报错主审批流程。
 */
import type { FastifyBaseLogger } from 'fastify';
import {
  redactSensitiveText,
  type CodeApprovalActionType,
  type NotifyChannelType,
} from '@nbot/shared';
import type { DbContext } from '../db/index.js';
import { decryptSecret } from '../lib/crypto.js';

const NOTIFY_TIMEOUT_MS = 5000;

interface ChannelRow {
  id: string;
  channel_type: NotifyChannelType;
  name: string;
  endpoint_enc: string;
  secret_enc: string | null;
}

export interface ApprovalNotifyPayload {
  approvalId: string;
  actionType: CodeApprovalActionType;
}

/** 固定类别标签；未知或脏值一律按最保守的通用审批类别展示，不拼接来源自由文本。 */
function approvalActionLabel(actionType: CodeApprovalActionType): string {
  if (actionType === 'file_delete') return '删除文件';
  if (actionType === 'terminal_exec') return '执行终端命令';
  return '修改/写入文件';
}

/** 外部提醒标题固定为可安全放入 HTTP 头的 ASCII 文案，不接收项目名等可控字段。 */
const FIXED_APPROVAL_TITLE = 'NBot Code Approval';

/** 仅允许服务端审批 UUID 作为跳转标识；非 UUID 输入不进入任何外发字段。 */
function safeApprovalId(value: string): string | null {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
    ? value.toLowerCase()
    : null;
}

function buildWebhookRequest(
  channelType: NotifyChannelType,
  endpoint: string,
  secret: string | null,
  payload: ApprovalNotifyPayload
): { url: string; headers: Record<string, string>; body: string } {
  const actionLabel = approvalActionLabel(payload.actionType);
  const title = FIXED_APPROVAL_TITLE;
  const approvalId = safeApprovalId(payload.approvalId);
  const text = `Code 会话有一项待审批操作（${actionLabel}），请打开 NBot 在对应会话中核对后批准或拒绝。${
    approvalId ? `审批编号：${approvalId}` : ''
  }`;

  if (channelType === 'ntfy') {
    const headers: Record<string, string> = {
      'Content-Type': 'text/plain; charset=utf-8',
      Title: title,
      Priority: 'high',
    };
    if (secret) {
      headers.Authorization = `Bearer ${secret}`;
    }
    return { url: endpoint, headers, body: text };
  }

  if (channelType === 'feishu_webhook') {
    return {
      url: endpoint,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        msg_type: 'text',
        content: { text: `${title}\n${text}` },
      }),
    };
  }

  if (channelType === 'wecom_webhook') {
    return {
      url: endpoint,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        msgtype: 'text',
        text: { content: `${title}\n${text}` },
      }),
    };
  }

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (secret) {
    headers['X-NBot-Webhook-Secret'] = secret;
  }
  return {
    url: endpoint,
    headers,
    body: JSON.stringify({
      event: 'code.approval.requested',
      title,
      message: text,
      approvalId: approvalId ?? '',
      actionType: payload.actionType,
    }),
  };
}

export class BackupNotifier {
  private readonly dbContext: DbContext;
  private readonly logger: FastifyBaseLogger;
  private readonly masterKey?: string;
  private readonly timeoutMs: number;
  private closed = false;
  private pendingTail: Promise<void> = Promise.resolve();
  private inFlight = 0;

  constructor(options: {
    dbContext: DbContext;
    logger: FastifyBaseLogger;
    masterKey?: string;
    timeoutMs?: number;
  }) {
    this.dbContext = options.dbContext;
    this.logger = options.logger;
    this.masterKey = options.masterKey;
    this.timeoutMs = options.timeoutMs ?? NOTIFY_TIMEOUT_MS;
  }

  /** 即发即忘：把备用提醒推送推入后台，绝不抛异常也不阻塞主审批响应 */
  public notifyApprovalAsync(payload: ApprovalNotifyPayload): void {
    if (this.closed) return;
    this.inFlight += 1;
    this.pendingTail = this.pendingTail
      .then(() => this.dispatchAll(payload))
      .catch(() => undefined)
      .finally(() => {
        this.inFlight = Math.max(0, this.inFlight - 1);
      });
  }

  /** 供集成测试等待异步备用通知落盘 last_error */
  public async waitForIdle(): Promise<void> {
    while (this.inFlight > 0) {
      await this.pendingTail;
    }
  }

  public close(): void {
    this.closed = true;
  }

  private async dispatchAll(payload: ApprovalNotifyPayload): Promise<void> {
    if (this.closed) return;
    const channels = await this.dbContext.query<ChannelRow & Record<string, unknown>>(
      `SELECT id, channel_type, name, endpoint_enc, secret_enc
       FROM notification_channels
       WHERE enabled = TRUE`
    );

    await Promise.all(
      channels.map(async (ch) => {
        if (this.closed) return;
        let plainEndpoint = '';
        let plainSecret: string | null = null;
        try {
          plainEndpoint = decryptSecret(ch.endpoint_enc, this.masterKey);
          plainSecret = ch.secret_enc
            ? decryptSecret(ch.secret_enc, this.masterKey)
            : null;
          const req = buildWebhookRequest(
            ch.channel_type,
            plainEndpoint,
            plainSecret,
            payload
          );

          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), this.timeoutMs);
          try {
            const res = await fetch(req.url, {
              method: 'POST',
              headers: req.headers,
              body: req.body,
              signal: controller.signal,
            });
            if (!res.ok) {
              throw new Error(`HTTP ${res.status} ${res.statusText}`);
            }
          } finally {
            clearTimeout(timer);
          }

          if (!this.closed) {
            await this.dbContext.query(
              `UPDATE notification_channels SET last_error = NULL, updated_at = NOW() WHERE id = $1`,
              [ch.id]
            );
          }
        } catch (err) {
          // 红线 5：定向擦除原始 Webhook URL 与密钥后再落库和记日志，杜绝链接携带的 token 泄漏
          let rawErr = err instanceof Error ? err.message : String(err);
          if (plainEndpoint) {
            rawErr = rawErr.replaceAll(plainEndpoint, '[REDACTED_WEBHOOK_URL]');
          }
          if (plainSecret) {
            rawErr = rawErr.replaceAll(plainSecret, '[REDACTED]');
          }
          const safeErr = redactSensitiveText(rawErr).slice(0, 300);
          this.logger.warn(
            { channelId: ch.id, err: safeErr },
            '备用外部提醒推送失败（不影响主审批流程）'
          );
          if (!this.closed) {
            await this.dbContext
              .query(
                `UPDATE notification_channels SET last_error = $1, updated_at = NOW() WHERE id = $2`,
                [safeErr, ch.id]
              )
              .catch(() => undefined);
          }
        }
      })
    );
  }
}
