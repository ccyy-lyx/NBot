import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import {
  FamilyDateReminderRunner,
  extractMonthDay,
} from '../src/services/familyDateReminderService.js';

async function createBase() {
  const bundle = await createApp({
    databaseUrl: 'pglite://memory',
    logger: false,
    masterKey: 'nbot-b45-reminder-master-key-32bytes!',
    jwtSecret: 'nbot-b45-reminder-jwt-secret-32bytes!',
    workerToken: 'nbot-b45-reminder-worker-token-2026!',
  });
  const owner = await bundle.dbContext.query<{ id: string }>(
    `INSERT INTO users (username, display_name, role)
     VALUES ('owner_b45', '主人', 'owner') RETURNING id`
  );
  const family = await bundle.dbContext.query<{ id: string }>(
    `INSERT INTO users (username, display_name, role)
     VALUES ('family_b45', '小明', 'family') RETURNING id`
  );
  const conv = await bundle.dbContext.query<{ id: string }>(
    `INSERT INTO conversations (kind, title, created_by)
     VALUES ('group', '家庭群', $1) RETURNING id`,
    [owner[0]!.id]
  );
  await bundle.dbContext.query(
    `INSERT INTO conversation_members (conversation_id, member_type, user_id)
     VALUES ($1, 'user', $2), ($1, 'user', $3)`,
    [conv[0]!.id, owner[0]!.id, family[0]!.id]
  );
  await bundle.dbContext.query(
    `INSERT INTO member_profiles (user_id, important_dates)
     VALUES ($1, $2::jsonb)`,
    [family[0]!.id, JSON.stringify([{ label: '生日', date: '05-20' }])]
  );
  return { bundle, ownerId: owner[0]!.id, familyId: family[0]!.id, convId: conv[0]!.id };
}

describe('B4-5 生日/纪念日提醒', () => {
  it('解析 MM-DD 与 YYYY-MM-DD', () => {
    expect(extractMonthDay('05-20')).toBe('05-20');
    expect(extractMonthDay('1990-05-20')).toBe('05-20');
    expect(extractMonthDay('2026/5/2')).toBe('05-02');
    expect(extractMonthDay('不是日期')).toBeNull();
    expect(extractMonthDay('13-40')).toBeNull();
  });

  it('当天只提醒一次，写入群聊系统消息', async () => {
    const { bundle, convId } = await createBase();
    const runner = new FamilyDateReminderRunner({
      db: bundle.dbContext,
      clientHub: bundle.clientHub,
      enableScheduler: false,
    });
    try {
      const now = new Date('2026-05-20T01:00:00.000Z'); // 上海 09:00
      expect(await runner.runDue(now)).toBe(1);
      expect(await runner.runDue(now)).toBe(0);
      const messages = await bundle.dbContext.query<{
        sender_type: string;
        content: string;
      }>(
        `SELECT sender_type, content FROM chat_messages
         WHERE conversation_id = $1 ORDER BY created_at ASC`,
        [convId]
      );
      expect(messages).toHaveLength(1);
      expect(messages[0]?.sender_type).toBe('system');
      expect(messages[0]?.content).toContain('小明');
      expect(messages[0]?.content).toContain('生日');
      const dedupe = await bundle.dbContext.query(
        `SELECT 1 FROM family_date_reminders WHERE profile_user_id = $1`,
        [(await bundle.dbContext.query<{ id: string }>(`SELECT id FROM users WHERE username = 'family_b45'`))[0]!.id]
      );
      expect(dedupe).toHaveLength(1);

      // 非 09:00 不触发
      expect(await runner.runDue(new Date('2026-05-20T02:00:00.000Z'))).toBe(0);
    } finally {
      runner.close();
      await bundle.app.close();
    }
  });
});
