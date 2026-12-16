/**
 * B4-5：生日 / 纪念日主动提醒（apps/server）
 * 每天 09:00（上海时区）检查成员档案的 importantDates，向包含该成员与主人的群聊
 * 写入一条 system 消息；同一天同一日期只提醒一次。通知渠道复用应用内 Chat。
 */
import type { FastifyBaseLogger } from 'fastify';
import { redactSensitiveText } from '@nbot/shared';
import type { DbContext } from '../db/index.js';
import { toChatMessageDto, type ChatMessageRow } from '../routes/conversations.js';
import type { ClientHub } from '../ws/clientHub.js';
import { shanghaiClock } from './botScheduleService.js';

interface ProfileRow {
  [key: string]: unknown;
  user_id: string;
  display_name: string;
  important_dates: Array<{ label?: unknown; date?: unknown }> | null;
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

export function extractMonthDay(value: string): string | null {
  const trimmed = value.trim();
  const ymd = trimmed.match(/^\d{4}[-/.](\d{1,2})[-/.](\d{1,2})/);
  const md = ymd ?? trimmed.match(/(\d{1,2})[-/.](\d{1,2})/);
  if (!md) return null;
  const month = Number(md[1]);
  const day = Number(md[2]);
  if (!Number.isInteger(month) || !Number.isInteger(day)) return null;
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  return `${pad2(month)}-${pad2(day)}`;
}

export class FamilyDateReminderRunner {
  private timer: ReturnType<typeof setInterval> | null = null;
  private paused = false;
  private activeRun: Promise<number> | null = null;

  constructor(
    private readonly options: {
      db: DbContext;
      clientHub: ClientHub;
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

  /** 恢复前暂停提醒任务并等待在途执行完成。 */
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
    const clock = shanghaiClock(now);
    // 09:00–09:05 之间补跑；唯一约束保证不会重复提醒
    if (clock.hour !== 9 || clock.minute > 5) return 0;
    const todayMd = `${pad2(clock.month)}-${pad2(clock.day)}`;
    const sentOn = `${clock.stamp.slice(0, 10)}`;
    const profiles = await this.options.db.query<ProfileRow>(
      `SELECT p.user_id, u.display_name, p.important_dates
       FROM member_profiles p
       JOIN users u ON u.id = p.user_id
       WHERE u.status = 'active'`
    );
    let sent = 0;
    for (const profile of profiles) {
      const dates = Array.isArray(profile.important_dates)
        ? profile.important_dates
        : [];
      for (const item of dates) {
        const label =
          typeof item?.label === 'string' ? item.label.trim() : '';
        const rawDate =
          typeof item?.date === 'string' ? item.date.trim() : '';
        if (!label || !rawDate) continue;
        const monthDay = extractMonthDay(rawDate);
        if (monthDay !== todayMd) continue;
        try {
          const conversationId = await this.findTargetConversation(
            profile.user_id
          );
          if (!conversationId) continue;
          const inserted = await this.options.db.query<{ id: string }>(
            `INSERT INTO family_date_reminders
               (profile_user_id, label, date_md, sent_on, conversation_id)
             VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (profile_user_id, label, date_md, sent_on)
             DO NOTHING
             RETURNING id`,
            [profile.user_id, label, monthDay, sentOn, conversationId]
          );
          if (!inserted[0]) continue;
          const content = `今天是 ${profile.display_name} 的「${label}」。别忘了送上祝福。`;
          const saved = await this.options.db.query<
            ChatMessageRow & Record<string, unknown>
          >(
            `INSERT INTO chat_messages (conversation_id, sender_type, content, meta_json)
             VALUES ($1, 'system', $2, $3::jsonb)
             RETURNING id, conversation_id, sender_type, sender_user_id, sender_bot_id,
                       content, mentions_json, client_msg_id, meta_json, created_at`,
            [
              conversationId,
              content,
              JSON.stringify({ familyDateReminder: true, label, date: monthDay }),
            ]
          );
          await this.options.db.query(
            `UPDATE conversations SET updated_at = NOW() WHERE id = $1`,
            [conversationId]
          );
          const members = await this.options.db.query<{ user_id: string }>(
            `SELECT user_id FROM conversation_members
             WHERE conversation_id = $1 AND member_type = 'user'`,
            [conversationId]
          );
          const message = toChatMessageDto({
            ...saved[0],
            sender_name: '家庭提醒',
          });
          this.options.clientHub.sendToUsers(
            members.map((member) => member.user_id),
            'chat.message',
            { conversationId, message }
          );
          sent += 1;
        } catch (err) {
          this.options.logger?.error(
            {
              err: redactSensitiveText(
                err instanceof Error ? err.message : String(err)
              ),
            },
            '生日/纪念日提醒失败'
          );
        }
      }
    }
    return sent;
  }

  private async findTargetConversation(
    profileUserId: string
  ): Promise<string | null> {
    const ownerRows = await this.options.db.query<{ id: string }>(
      `SELECT id FROM users
       WHERE role = 'owner' AND status = 'active'
       ORDER BY created_at ASC LIMIT 1`
    );
    const ownerId = ownerRows[0]?.id;
    if (!ownerId) return null;
    // 优先：主人与该成员都在的群聊
    const preferred = await this.options.db.query<{ id: string }>(
      `SELECT c.id
       FROM conversations c
       JOIN conversation_members a
         ON a.conversation_id = c.id AND a.member_type = 'user' AND a.user_id = $1
       JOIN conversation_members b
         ON b.conversation_id = c.id AND b.member_type = 'user' AND b.user_id = $2
       WHERE c.kind = 'group' AND c.archived_at IS NULL
       ORDER BY c.updated_at DESC
       LIMIT 1`,
      [ownerId, profileUserId]
    );
    if (preferred[0]?.id) return preferred[0].id;
    // 兜底：主人所在的最近群聊（成员可能还没进群）
    const fallback = await this.options.db.query<{ id: string }>(
      `SELECT c.id
       FROM conversations c
       JOIN conversation_members a
         ON a.conversation_id = c.id AND a.member_type = 'user' AND a.user_id = $1
       WHERE c.kind = 'group' AND c.archived_at IS NULL
       ORDER BY c.updated_at DESC
       LIMIT 1`,
      [ownerId]
    );
    return fallback[0]?.id ?? null;
  }
}
