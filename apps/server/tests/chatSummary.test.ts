import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import {
  buildSearchSnippet,
  buildSummaryPrompt,
  loadSummaryContext,
  maybeSummarizeConversation,
  searchChatMessages,
  type SummaryMessageRow,
} from '../src/services/chatSummary.js';

function sseResponse(text: string): Response {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`
          )
        );
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({
              choices: [{ delta: {}, finish_reason: 'stop' }],
              usage: { prompt_tokens: 100, completion_tokens: 20 },
            })}\n\n`
          )
        );
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
      },
    }),
    { headers: { 'Content-Type': 'text/event-stream' } }
  );
}

async function createBase() {
  const bundle = await createApp({
    databaseUrl: 'pglite://memory',
    logger: false,
    masterKey: 'nbot-b11-summary-master-key-32bytes!',
    jwtSecret: 'nbot-b11-summary-jwt-secret-32bytes!',
    workerToken: 'nbot-b11-summary-worker-token-2026!',
  });
  const owner = await bundle.dbContext.query<{ id: string }>(
    `INSERT INTO users (username, display_name, role)
     VALUES ('owner_b11', '摘要主人', 'owner') RETURNING id`
  );
  const conversation = await bundle.dbContext.query<{ id: string }>(
    `INSERT INTO conversations (kind, title, created_by)
     VALUES ('dm', '长对话测试', $1) RETURNING id`,
    [owner[0]!.id]
  );
  await bundle.dbContext.query(
    `INSERT INTO conversation_members (conversation_id, member_type, user_id)
     VALUES ($1, 'user', $2)`,
    [conversation[0]!.id, owner[0]!.id]
  );
  return {
    bundle,
    ownerId: owner[0]!.id,
    conversationId: conversation[0]!.id,
  };
}

const target = {
  providerId: '00000000-0000-4000-8000-0000000000b1',
  providerName: 'Mock',
  kind: 'openai_compat' as const,
  baseUrl: 'https://mock.local',
  apiKey: 'sk-test',
  modelName: 'gpt-6.2-sol',
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe('B1-1 Chat 长对话压缩', () => {
  it('超过窗口后生成摘要并只保留最近原文', async () => {
    const { bundle, ownerId, conversationId } = await createBase();
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(sseResponse('已确认：周六十点小花园集合。'));
    try {
      for (let i = 0; i < 60; i += 1) {
        await bundle.dbContext.query(
          `INSERT INTO chat_messages
             (conversation_id, sender_type, sender_user_id, content, created_at)
           VALUES ($1, 'user', $2, $3, $4)`,
          [
            conversationId,
            ownerId,
            `第 ${i} 条：我们约定周六上午十点在小花园集合，带水壶和防晒帽。${'补充上下文。'.repeat(20)}`,
            new Date(Date.now() - (60 - i) * 60_000),
          ]
        );
      }

      const summarized = await maybeSummarizeConversation(bundle.dbContext, {
        conversationId,
        recentLimit: 20,
        target,
      });
      expect(summarized).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      const rows = await bundle.dbContext.query<{
        summary: string;
        covered_message_count: number;
      }>(
        `SELECT summary, covered_message_count
         FROM chat_conversation_summaries WHERE conversation_id = $1`,
        [conversationId]
      );
      expect(rows[0]?.summary).toContain('周六十点小花园');
      expect(rows[0]?.covered_message_count).toBe(40);

      const context = await loadSummaryContext(
        bundle.dbContext,
        conversationId,
        20
      );
      expect(context.summary?.coveredMessageCount).toBe(40);
      expect(context.rows).toHaveLength(20);
      expect(context.rows[0]?.content).toContain('第 40 条');

      const again = await maybeSummarizeConversation(bundle.dbContext, {
        conversationId,
        recentLimit: 20,
        target,
      });
      expect(again).toBe(false);
    } finally {
      await bundle.app.close();
    }
  });

  it('摘要失败时保留旧摘要且不阻塞', async () => {
    const { bundle, ownerId, conversationId } = await createBase();
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('upstream error', { status: 500 })
    );
    try {
      for (let i = 0; i < 60; i += 1) {
        await bundle.dbContext.query(
          `INSERT INTO chat_messages
             (conversation_id, sender_type, sender_user_id, content, created_at)
           VALUES ($1, 'user', $2, $3, $4)`,
          [
            conversationId,
            ownerId,
            `第 ${i} 条：需要被压缩的内容。${'上下文。'.repeat(40)}`,
            new Date(Date.now() - (60 - i) * 60_000),
          ]
        );
      }
      const result = await maybeSummarizeConversation(bundle.dbContext, {
        conversationId,
        recentLimit: 20,
        target,
      });
      expect(result).toBe(false);
      const rows = await bundle.dbContext.query(
        `SELECT 1 FROM chat_conversation_summaries WHERE conversation_id = $1`,
        [conversationId]
      );
      expect(rows).toHaveLength(0);
    } finally {
      await bundle.app.close();
    }
  });

  it('摘要提示包含旧摘要与新记录', () => {
    const messages: SummaryMessageRow[] = [
      {
        id: 'm1',
        sender_type: 'user',
        sender_name: '小明',
        sender_bot_id: null,
        content: '明天九点出发',
        created_at: '2026-01-01T09:00:00.000Z',
      },
    ];
    const prompt = buildSummaryPrompt('旧摘要：周五已确认路线。', messages);
    expect(prompt).toContain('旧摘要：周五已确认路线。');
    expect(prompt).toContain('小明');
    expect(prompt).toContain('明天九点出发');
  });
});

describe('B1-1 中文历史检索', () => {
  it('只返回当前用户所在会话，私聊不串线', async () => {
    const { bundle, ownerId, conversationId } = await createBase();
    const family = await bundle.dbContext.query<{ id: string }>(
      `INSERT INTO users (username, display_name, role)
       VALUES ('family_b11', '家人', 'family') RETURNING id`
    );
    const familyConv = await bundle.dbContext.query<{ id: string }>(
      `INSERT INTO conversations (kind, title, created_by)
       VALUES ('dm', '家人私聊', $1) RETURNING id`,
      [family[0]!.id]
    );
    await bundle.dbContext.query(
      `INSERT INTO conversation_members (conversation_id, member_type, user_id)
       VALUES ($1, 'user', $2)`,
      [familyConv[0]!.id, family[0]!.id]
    );
    await bundle.dbContext.query(
      `INSERT INTO chat_messages (conversation_id, sender_type, sender_user_id, content)
       VALUES ($1, 'user', $2, '周末去爬山，早上七点出发'),
              ($3, 'user', $4, '周末去海边，下午三点出发')`,
      [
        conversationId,
        ownerId,
        familyConv[0]!.id,
        family[0]!.id,
      ]
    );

    const ownerHits = await searchChatMessages(bundle.dbContext, {
      query: '周末',
      userId: ownerId,
    });
    expect(ownerHits).toHaveLength(1);
    expect(ownerHits[0]?.conversationId).toBe(conversationId);
    expect(ownerHits[0]?.snippet).toContain('爬山');

    const familyHits = await searchChatMessages(bundle.dbContext, {
      query: '周末',
      userId: family[0]!.id,
    });
    expect(familyHits).toHaveLength(1);
    expect(familyHits[0]?.conversationId).toBe(familyConv[0]!.id);
    expect(familyHits[0]?.snippet).toContain('海边');

    await bundle.app.close();
  });

  it('LIKE 通配符按字面量搜索，不返回全部', async () => {
    const { bundle, ownerId, conversationId } = await createBase();
    await bundle.dbContext.query(
      `INSERT INTO chat_messages (conversation_id, sender_type, sender_user_id, content)
       VALUES ($1, 'user', $2, '进度 100% 完成'),
              ($1, 'user', $2, '普通消息')`,
      [conversationId, ownerId]
    );
    const hits = await searchChatMessages(bundle.dbContext, {
      query: '100%',
      userId: ownerId,
    });
    expect(hits).toHaveLength(1);
    expect(hits[0]?.content).toContain('100%');

    const all = await searchChatMessages(bundle.dbContext, {
      query: '%',
      userId: ownerId,
    });
    expect(all).toHaveLength(1);
    expect(all[0]?.content).toContain('100%');

    expect(buildSearchSnippet('a'.repeat(300) + '关键字' + 'b'.repeat(300), '关键字')).toContain('关键字');
    await bundle.app.close();
  });
});
