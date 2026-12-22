/**
 * 助手定时推送（apps/server）
 * 职责：按北京时间核对 Cron，让指定助手把一段内容生成后发到单聊或包含它的群聊。
 */
import type { FastifyBaseLogger } from 'fastify';
import {
  ErrorCode,
  redactSensitiveText,
  type BotScheduleDto,
  type ScheduleTargetDto,
} from '@nbot/shared';
import type { DbContext } from '../db/index.js';
import { AppError } from '../lib/errors.js';
import { matchesCronField } from './backupService.js';
import { resolveModelTarget, streamLlmReply } from './llmClient.js';
import { buildChatSearchSupplement } from './webSearch.js';
import { toChatMessageDto, type ChatMessageRow } from '../routes/conversations.js';
import type { ClientHub } from '../ws/clientHub.js';

const WEEKDAY: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

export function shanghaiClock(now: Date): {
  minute: number;
  hour: number;
  day: number;
  month: number;
  weekday: number;
  stamp: string;
} {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Shanghai',
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    weekday: 'short',
  });
  const map: Record<string, string> = {};
  for (const part of fmt.formatToParts(now)) {
    if (part.type !== 'literal') map[part.type] = part.value;
  }
  const minute = Number(map.minute);
  const hour = Number(map.hour);
  const day = Number(map.day);
  const month = Number(map.month);
  return {
    minute,
    hour,
    day,
    month,
    weekday: WEEKDAY[map.weekday] ?? 0,
    stamp: `${map.year}-${map.month}-${map.day} ${map.hour}:${map.minute}`,
  };
}

/** 用北京时间判断 5 段 Cron 是否到点 */
export function matchesCronShanghai(expr: string, now: Date): boolean {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return false;
  const clock = shanghaiClock(now);
  const [minF, hourF, domF, monF, dowF] = parts;
  return (
    matchesCronField(minF, clock.minute) &&
    matchesCronField(hourF, clock.hour) &&
    matchesCronField(domF, clock.day) &&
    matchesCronField(monF, clock.month) &&
    matchesCronField(dowF, clock.weekday)
  );
}

interface ScheduleRow {
  id: string;
  bot_id: string;
  conversation_id: string;
  conversation_title: string;
  conversation_kind: 'dm' | 'group';
  title: string;
  prompt: string;
  cron_expr: string;
  enabled: boolean;
  last_run_at: Date | string | null;
  updated_at: Date | string;
}

function iso(value: Date | string | null): string | null {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toDto(row: ScheduleRow): BotScheduleDto {
  return {
    id: row.id,
    botId: row.bot_id,
    conversationId: row.conversation_id,
    conversationTitle: row.conversation_title,
    conversationKind: row.conversation_kind,
    title: row.title,
    prompt: row.prompt,
    cronExpr: row.cron_expr,
    enabled: row.enabled,
    lastRunAt: iso(row.last_run_at),
    updatedAt: iso(row.updated_at) ?? new Date().toISOString(),
  };
}

const runningIds = new Set<string>();

export class BotScheduleRunner {
  private timer: ReturnType<typeof setInterval> | null = null;
  private paused = false;
  private activeRun: Promise<number> | null = null;

  constructor(
    private readonly options: {
      db: DbContext;
      clientHub: ClientHub;
      masterKey?: string;
      logger?: FastifyBaseLogger;
      enableScheduler?: boolean;
      maintenance?: import('./backupRestoreMaintenance.js').BackupRestoreMaintenance;
    }
  ) {
    if (options.enableScheduler !== false) {
      this.timer = setInterval(() => {
        if (this.paused || this.options.maintenance?.isBlocked) return;
        void this.runDue(new Date()).catch(() => undefined);
      }, 60_000);
      this.timer.unref?.();
    }
  }

  /** 恢复前暂停后台定时推送并等待在途执行完成。 */
  async pauseAndDrain(): Promise<void> {
    this.paused = true;
    await this.activeRun;
  }

  resumeAfterRestore(): void {
    this.paused = false;
  }

  close(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async listTargets(botId: string): Promise<ScheduleTargetDto[]> {
    const rows = await this.options.db.query<{
      id: string;
      title: string;
      kind: 'dm' | 'group';
    }>(
      `SELECT c.id, c.title, c.kind
       FROM conversations c
       JOIN conversation_members bm
         ON bm.conversation_id = c.id AND bm.member_type = 'bot' AND bm.bot_id = $1
       WHERE c.archived_at IS NULL
       ORDER BY c.updated_at DESC`,
      [botId]
    );
    return rows.map((row) => ({ id: row.id, title: row.title, kind: row.kind }));
  }

  async list(botId: string): Promise<BotScheduleDto[]> {
    const rows = await this.options.db.query<ScheduleRow & Record<string, unknown>>(
      `SELECT s.id, s.bot_id, s.conversation_id, c.title AS conversation_title, c.kind AS conversation_kind,
              s.title, s.prompt, s.cron_expr, s.enabled, s.last_run_at, s.updated_at
       FROM bot_schedules s
       JOIN conversations c ON c.id = s.conversation_id
       WHERE s.bot_id = $1
       ORDER BY s.created_at ASC`,
      [botId]
    );
    return rows.map(toDto);
  }

  async create(
    botId: string,
    createdBy: string,
    body: {
      conversationId: string;
      title: string;
      prompt: string;
      cronExpr: string;
      enabled: boolean;
    }
  ): Promise<BotScheduleDto> {
    await this.assertTarget(botId, body.conversationId);
    const rows = await this.options.db.query<{ id: string }>(
      `INSERT INTO bot_schedules (bot_id, conversation_id, title, prompt, cron_expr, enabled, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id`,
      [botId, body.conversationId, body.title, body.prompt, body.cronExpr, body.enabled, createdBy]
    );
    const created = (await this.list(botId)).find((item) => item.id === rows[0]?.id);
    if (!created) {
      throw new AppError({
        statusCode: 500,
        code: ErrorCode.INTERNAL_ERROR,
        message: 'Schedule insert missing',
        userMessage: '定时任务没有保存成功',
      });
    }
    return created;
  }

  async update(
    botId: string,
    scheduleId: string,
    body: {
      conversationId: string;
      title: string;
      prompt: string;
      cronExpr: string;
      enabled: boolean;
    }
  ): Promise<BotScheduleDto> {
    await this.assertTarget(botId, body.conversationId);
    const updated = await this.options.db.query<{ id: string }>(
      `UPDATE bot_schedules
       SET conversation_id = $3, title = $4, prompt = $5, cron_expr = $6, enabled = $7, updated_at = NOW()
       WHERE id = $1 AND bot_id = $2
       RETURNING id`,
      [scheduleId, botId, body.conversationId, body.title, body.prompt, body.cronExpr, body.enabled]
    );
    if (!updated[0]) {
      throw new AppError({
        statusCode: 404,
        code: ErrorCode.NOT_FOUND,
        message: 'Schedule not found',
        userMessage: '没有找到这条定时任务',
      });
    }
    const item = (await this.list(botId)).find((row) => row.id === scheduleId);
    if (!item) {
      throw new AppError({
        statusCode: 404,
        code: ErrorCode.NOT_FOUND,
        message: 'Schedule not found',
        userMessage: '没有找到这条定时任务',
      });
    }
    return item;
  }

  async remove(botId: string, scheduleId: string): Promise<void> {
    const deleted = await this.options.db.query<{ id: string }>(
      `DELETE FROM bot_schedules WHERE id = $1 AND bot_id = $2 RETURNING id`,
      [scheduleId, botId]
    );
    if (!deleted[0]) {
      throw new AppError({
        statusCode: 404,
        code: ErrorCode.NOT_FOUND,
        message: 'Schedule not found',
        userMessage: '没有找到这条定时任务',
      });
    }
  }

  async assertTarget(botId: string, conversationId: string): Promise<void> {
    const rows = await this.options.db.query<{ id: string }>(
      `SELECT c.id
       FROM conversations c
       JOIN conversation_members bm
         ON bm.conversation_id = c.id AND bm.member_type = 'bot' AND bm.bot_id = $2
       WHERE c.id = $1 AND c.archived_at IS NULL`,
      [conversationId, botId]
    );
    if (!rows[0]) {
      throw new AppError({
        statusCode: 400,
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Schedule target conversation does not include this bot',
        userMessage: '只能推送到和这个助手的单聊，或有这个助手的群聊',
      });
    }
  }

  /** 到点的任务逐个执行。同一分钟不重复发。 */
  async runDue(now: Date): Promise<number> {
    if (this.paused || this.options.maintenance?.isBlocked) return 0;
    const run = this.runDueInternal(now);
    this.activeRun = run;
    try {
      return await run;
    } finally {
      if (this.activeRun === run) this.activeRun = null;
    }
  }

  private async runDueInternal(now: Date): Promise<number> {
    const rows = await this.options.db.query<ScheduleRow & Record<string, unknown>>(
      `SELECT s.id, s.bot_id, s.conversation_id, c.title AS conversation_title, c.kind AS conversation_kind,
              s.title, s.prompt, s.cron_expr, s.enabled, s.last_run_at, s.updated_at
       FROM bot_schedules s
       JOIN conversations c ON c.id = s.conversation_id
       WHERE s.enabled = TRUE AND c.archived_at IS NULL`
    );
    const stamp = shanghaiClock(now).stamp;
    let sent = 0;
    for (const row of rows) {
      if (!matchesCronShanghai(row.cron_expr, now)) continue;
      if (row.last_run_at && shanghaiClock(new Date(row.last_run_at)).stamp === stamp) continue;
      if (runningIds.has(row.id)) continue;
      runningIds.add(row.id);
      try {
        const ok = await this.deliver(row, now);
        if (ok) sent += 1;
      } catch (err) {
        this.options.logger?.error(
          { err: redactSensitiveText(err instanceof Error ? err.message : String(err)) },
          '定时推送失败'
        );
      } finally {
        runningIds.delete(row.id);
      }
    }
    return sent;
  }

  private async deliver(row: ScheduleRow, now: Date): Promise<boolean> {
    const bots = await this.options.db.query<{
      id: string;
      name: string;
      system_prompt: string;
      visibility: string;
      provider_id: string | null;
      model_name: string | null;
      avatar_color: string;
    }>(
      `SELECT id, name, system_prompt, visibility, provider_id, model_name, avatar_color
       FROM bots WHERE id = $1 AND archived_at IS NULL`,
      [row.bot_id]
    );
    const bot = bots[0];
    if (!bot) return false;

    const members = await this.options.db.query<{
      user_id: string;
      role: string;
    }>(
      `SELECT u.id AS user_id, u.role
       FROM conversation_members cm
       JOIN users u ON u.id = cm.user_id
       WHERE cm.conversation_id = $1 AND cm.member_type = 'user' AND u.status = 'active'`,
      [row.conversation_id]
    );
    if (bot.visibility === 'owner_only' && members.some((member) => member.role === 'family')) {
      return false;
    }

    const target = await resolveModelTarget(this.options.db, {
      purpose: 'chat_default',
      overrideProviderId: bot.provider_id,
      overrideModelName: bot.model_name,
      masterKey: this.options.masterKey,
    });
    const searchBlock = await buildChatSearchSupplement(
      this.options.db,
      this.options.masterKey,
      row.prompt
    );
    const system = searchBlock
      ? `${bot.system_prompt}\n\n${searchBlock}`
      : bot.system_prompt;
    const reply = await streamLlmReply({
      target,
      dbContext: this.options.db,
      usageContext: {
        conversationId: row.conversation_id,
        botId: bot.id,
        purpose: 'schedule',
      },
      messages: [
        { role: 'system', content: system },
        {
          role: 'user',
          content: `现在是定时推送。请直接写出要发给家人的内容，不要加“好的”这类开场。要求：${row.prompt}`,
        },
      ],
    });
    const content = reply.text.trim();
    if (!content) return false;

    const saved = await this.options.db.query<ChatMessageRow & Record<string, unknown>>(
      `INSERT INTO chat_messages (conversation_id, sender_type, sender_bot_id, content, meta_json)
       VALUES ($1, 'bot', $2, $3, $4::jsonb)
       RETURNING id, conversation_id, sender_type, sender_user_id, sender_bot_id, content, mentions_json, client_msg_id, meta_json, created_at`,
      [
        row.conversation_id,
        bot.id,
        content,
        JSON.stringify({ scheduled: true, scheduleId: row.id }),
      ]
    );
    await this.options.db.query(
      `UPDATE bot_schedules SET last_run_at = $2, updated_at = NOW() WHERE id = $1`,
      [row.id, now.toISOString()]
    );
    await this.options.db.query(
      `UPDATE conversations SET updated_at = NOW() WHERE id = $1`,
      [row.conversation_id]
    );
    const message = toChatMessageDto({ ...saved[0], sender_name: bot.name });
    this.options.clientHub.sendToUsers(
      members.map((member) => member.user_id),
      'chat.message',
      { conversationId: row.conversation_id, message }
    );
    return true;
  }
}
