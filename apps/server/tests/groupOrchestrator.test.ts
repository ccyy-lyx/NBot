import http from 'node:http';
import { describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { SILENT_SKIP_MARKER } from '@nbot/shared';
import { createApp } from '../src/app.js';

interface CapturedLlmCall {
  systemPrompt: string;
  messages: Array<{ role: string; content: string }>;
}

/** 启动支持慢速中断、并发检测与沉默跳过场景的 Mock 群聊 LLM 服务 */
function startGroupMockLlm() {
  const calls: CapturedLlmCall[] = [];
  let inFlight = 0;
  let maxConcurrent = 0;
  let mode: 'normal_b' | 'slow_interrupt' | 'roundtable_c' = 'normal_b';
  let slowCallStarted: (() => void) | null = null;
  let abortedCount = 0;
  let abortWaiter: (() => void) | null = null;
  let turnCounter = 0;

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) {
      chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
      messages: Array<{ role: string; content: string }>;
    };
    const systemPrompt =
      body.messages.find((m) => m.role === 'system')?.content ?? '';
    calls.push({ systemPrompt, messages: body.messages });

    inFlight += 1;
    maxConcurrent = Math.max(maxConcurrent, inFlight);
    turnCounter += 1;
    const myTurn = turnCounter;

    const finish = () => {
      inFlight = Math.max(0, inFlight - 1);
    };

    if (mode === 'slow_interrupt' && myTurn >= 2) {
      // 第 2 轮进入流式慢响应，等待外部 /stop 或人类新消息触发 AbortController
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: { content: '正在分析中...' } }] })}\n\n`
      );
      slowCallStarted?.();
      slowCallStarted = null;

      let settled = false;
      const onClose = () => {
        if (settled) return;
        settled = true;
        abortedCount += 1;
        finish();
        if (!res.writableEnded) res.end();
        abortWaiter?.();
        abortWaiter = null;
      };
      res.once('close', onClose);
      req.socket?.once('close', onClose);
      return;
    }

    let replyText = `第 ${myTurn} 轮实质建议：保持简洁可执行。`;

    if (mode === 'normal_b') {
      if (systemPrompt.includes('已触达本轮上限')) {
        replyText = '主控最终汇总：已完成 5 轮分析，综合建议采取分阶段稳妥落地。';
      } else if (systemPrompt.startsWith('你是预算精算师')) {
        // 首次轮到预算精算师时模拟无新观点返回 [[SILENT_SKIP]]，验证服务端静默丢弃不落库
        if (!calls.slice(0, -1).some((c) => c.systemPrompt.startsWith('你是预算精算师'))) {
          replyText = SILENT_SKIP_MARKER;
        } else {
          replyText = '预算精算师补充：把控在 5000 元以内最具性价比。';
        }
      } else if (systemPrompt.startsWith('你是旅行大总管')) {
        replyText = '主控拆解任务，请 @行程策划师 @预算精算师 补充核心方案。';
      } else {
        replyText = `行程策划师方案（第 ${myTurn} 次）：优先动车直达，减少折腾。`;
      }
    } else if (mode === 'roundtable_c') {
      replyText = `圆桌观点 #${myTurn}：建议先对比亮度、投射比与噪音后再决定投影仪型号。`;
    }

    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(
      `data: ${JSON.stringify({ choices: [{ delta: { content: replyText } }] })}\n\n`
    );
    res.write('data: [DONE]\n\n');
    res.end();
    finish();
  });

  return new Promise<{
    baseUrl: string;
    calls: CapturedLlmCall[];
    getMaxConcurrent: () => number;
    getAbortedCount: () => number;
    setMode: (m: typeof mode) => void;
    resetStats: () => void;
    waitForSlowTurn: () => Promise<void>;
    waitForAbort: (minCount?: number) => Promise<void>;
    close: () => Promise<void>;
  }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({
        baseUrl: `http://127.0.0.1:${port}/v1`,
        calls,
        getMaxConcurrent: () => maxConcurrent,
        getAbortedCount: () => abortedCount,
        setMode: (m) => {
          mode = m;
        },
        resetStats: () => {
          calls.length = 0;
          maxConcurrent = 0;
          abortedCount = 0;
          turnCounter = 0;
        },
        waitForSlowTurn: () =>
          new Promise<void>((r) => {
            slowCallStarted = r;
          }),
        waitForAbort: (minCount = 1) =>
          abortedCount >= minCount
            ? Promise.resolve()
            : new Promise<void>((r) => {
                const timer = setTimeout(() => {
                  abortWaiter = null;
                  r();
                }, 800);
                abortWaiter = () => {
                  clearTimeout(timer);
                  r();
                };
              }),
        close: () =>
          new Promise<void>((r) => {
            server.closeAllConnections();
            server.close(() => r());
          }),
      });
    });
  });
}

describe('S7 多助手可控群聊：建群隔离、模式 A/B/C 串行编排、沉默跳过与硬打断验证', () => {
  const testMasterKey = 'nbot-s7-test-master-key-32bytes!';
  const testJwtSecret = 'nbot-s7-test-jwt-secret-32bytes!';

  // 场景：完整闭环黄金成功样例 3 —— 私密助手建群隔离、模式 B 5 轮主控收口 + 沉默跳过、/stop 与新消息秒级硬打断、多人家庭群闲聊 0 调用 + 模式 C 6 次上限
  it('私密助手建群拦截、模式权限校验、模式 B 串行与沉默跳过、硬打断与多人家庭群防烧钱全通过', async () => {
    const mock = await startGroupMockLlm();
    const bundle = await createApp({
      databaseUrl: 'pglite://memory',
      logger: false,
      masterKey: testMasterKey,
      jwtSecret: testJwtSecret,
    });

    try {
      const addr = await bundle.app.listen({ host: '127.0.0.1', port: 0 });
      const wsBase = addr.replace(/^http/, 'ws');

      // 1. 初始化主人 + 邀请伴侣
      const ownerRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/auth/setup-owner',
        payload: {
          username: 'owner_s7',
          displayName: '主人',
          password: 'Password#2026',
        },
      });
      const ownerToken: string = ownerRes.json().data.accessToken;

      const invRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/family/invites',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { expiresHours: 24, maxUses: 1 },
      });
      const partnerRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/auth/join-invite',
        payload: {
          inviteCode: invRes.json().data.code,
          displayName: '伴侣',
          username: 'partner',
          password: 'Family#2026',
          deviceType: 'android',
        },
      });
      const partnerToken: string = partnerRes.json().data.accessToken;
      const partnerId: string = partnerRes.json().data.user.id;

      // 写入一条伴侣私密记忆，校验群聊全过程 0 泄露
      await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/memories',
        headers: { authorization: `Bearer ${partnerToken}` },
        payload: { tier: 'private', content: '打算偷偷给主人买一块复古手表' },
      });

      // 配置默认对话模型源
      const provRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/settings/providers',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: {
          name: 'GroupMock',
          kind: 'openai_compat',
          baseUrl: mock.baseUrl,
          apiKey: 'sk-group-mock-key-1234',
          models: ['group-chat'],
        },
      });
      await bundle.app.inject({
        method: 'PUT',
        url: '/api/v1/settings/routes',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: {
          purpose: 'chat_default',
          providerId: provRes.json().data.id,
          modelName: 'group-chat',
        },
      });

      // 创建 3 个开放助手 + 1 个仅主人可见私密助手
      const createBot = async (
        name: string,
        systemPrompt: string,
        visibility: 'family_shared' | 'owner_only' = 'family_shared'
      ) => {
        const r = await bundle.app.inject({
          method: 'POST',
          url: '/api/v1/bots',
          headers: { authorization: `Bearer ${ownerToken}` },
          payload: { name, avatarColor: 'teal', systemPrompt, visibility },
        });
        return r.json().data.id as string;
      };

      const coordBotId = await createBot(
        '旅行大总管',
        '你是旅行大总管，负责统筹拆解与收口。'
      );
      const plannerBotId = await createBot(
        '行程策划师',
        '你是行程策划师，负责路线与交通规划。'
      );
      const budgetBotId = await createBot(
        '预算精算师',
        '你是预算精算师，负责预算评估。'
      );
      const secretBotId = await createBot(
        '个人技术参谋',
        '你是主人的私密技术参谋。',
        'owner_only'
      );

      // 2. 断言：往含普通家人的群拉入 owner_only 助手一律返回 403
      const forbiddenGroup = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/conversations',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: {
          kind: 'group',
          title: '非法混拉群',
          memberUserIds: [partnerId],
          botIds: [coordBotId, secretBotId],
        },
      });
      expect(forbiddenGroup.statusCode).toBe(403);

      // 3. 创建「单人专属参谋群」（仅主人 + 3 助手），先验证默认模式 A（仅 @ 触发且串行）再切模式 B（默认 5 轮）
      const soloGroupRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/conversations',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: {
          kind: 'group',
          title: '专属参谋群',
          memberUserIds: [],
          botIds: [coordBotId, plannerBotId, budgetBotId],
        },
      });
      expect(soloGroupRes.statusCode).toBe(201);
      expect(soloGroupRes.json().data.groupMode).toBe('A');
      const soloGroupId: string = soloGroupRes.json().data.id;

      // 模式 A 无 @ 保持静默（0 次调用），明确 @ 两位助手则串行各回复 1 次即停
      mock.resetStats();
      await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${soloGroupId}/messages`,
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { content: '先记一条备忘', clientMsgId: 's7-mode-a-silent' },
      });
      await bundle.groupOrchestrator.waitForIdle(soloGroupId);
      expect(mock.calls).toHaveLength(0);

      await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${soloGroupId}/messages`,
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: {
          content: '@行程策划师 请看下交通',
          mentionBotIds: [plannerBotId],
          clientMsgId: 's7-mode-a-mention',
        },
      });
      await bundle.groupOrchestrator.waitForIdle(soloGroupId);
      expect(mock.calls).toHaveLength(1);
      expect(mock.getMaxConcurrent()).toBe(1);

      // 模式 B 必须指定主控助手，不传返回 400
      const modeBMissingCoord = await bundle.app.inject({
        method: 'PATCH',
        url: `/api/v1/conversations/${soloGroupId}/mode`,
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { groupMode: 'B' },
      });
      expect(modeBMissingCoord.statusCode).toBe(400);

      const modeBRes = await bundle.app.inject({
        method: 'PATCH',
        url: `/api/v1/conversations/${soloGroupId}/mode`,
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { groupMode: 'B', coordinatorBotId: coordBotId },
      });
      expect(modeBRes.statusCode).toBe(200);
      expect(modeBRes.json().data.groupMode).toBe('B');
      expect(modeBRes.json().data.maxRounds).toBe(5);

      // 建立主人 WS 监听实时协作事件与流式字块，核查无 [[SILENT_SKIP]] 泄露
      const ownerWsEvents: Array<{ type: string; payload: Record<string, unknown> }> = [];
      const ownerWs = new WebSocket(`${wsBase}/ws/client`);
      ownerWs.on('message', (d) => ownerWsEvents.push(JSON.parse(String(d))));
      await new Promise<void>((r) =>
        ownerWs.once('open', () => {
          ownerWs.send(JSON.stringify({ type: 'auth', token: ownerToken }));
          r();
        })
      );
      await new Promise((r) => setTimeout(r, 60));

      // 4. 专属参谋群不加 @ 直接发消息 -> 串行推进 + 静默跳过 [[SILENT_SKIP]] + 第 5 轮主控收口停手
      mock.resetStats();
      mock.setMode('normal_b');
      const soloSend = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${soloGroupId}/messages`,
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: {
          content: '帮我规划国庆五天带家人去云南的省心方案',
          clientMsgId: 's7-solo-b-1',
        },
      });
      expect(soloSend.statusCode).toBe(201);
      expect(soloSend.json().data.collabRunId).toBeTruthy();

      await bundle.groupOrchestrator.waitForIdle(soloGroupId);
      await new Promise((r) => setTimeout(r, 60));

      // 严格串行：最大并发 LLM 调用数必为 1
      expect(mock.getMaxConcurrent()).toBe(1);
      // 隐私硬隔离：群聊上下文绝不含伴侣私密记忆「手表」
      expect(mock.calls.every((c) => !c.systemPrompt.includes('手表'))).toBe(true);

      // 检查落库消息：模式 A 产生 1 条 + 模式 B 产生 5 条 = 6 条助手发言，且模式 B 末条必由主控汇总收口，绝不含 [[SILENT_SKIP]]
      const soloMsgsRes = await bundle.app.inject({
        method: 'GET',
        url: `/api/v1/conversations/${soloGroupId}/messages`,
        headers: { authorization: `Bearer ${ownerToken}` },
      });
      const soloMsgs = soloMsgsRes.json().data.items as Array<{
        senderType: string;
        senderBotId: string | null;
        content: string;
      }>;
      const botMsgs = soloMsgs.filter((m) => m.senderType === 'bot');
      const sysMsgs = soloMsgs.filter((m) => m.senderType === 'system');
      expect(botMsgs).toHaveLength(6);
      // 第 5 轮（本群第 6 条助手发言）必须由主控助手（旅行大总管）汇总收口
      expect(botMsgs[5].senderBotId).toBe(coordBotId);
      expect(botMsgs[5].content).toContain('主控最终汇总');
      expect(sysMsgs.some((m) => m.content.includes('已达本轮协作上限'))).toBe(true);
      expect(
        soloMsgs.some((m) => m.content.includes(SILENT_SKIP_MARKER))
      ).toBe(false);
      // WS 流式字块也绝不泄露 [[SILENT_SKIP]]
      expect(JSON.stringify(ownerWsEvents)).not.toContain(SILENT_SKIP_MARKER);

      const runRows = await bundle.dbContext.query<{
        status: string;
        current_round: number;
      }>(
        `SELECT status, current_round FROM group_collab_runs WHERE conversation_id = $1 ORDER BY started_at DESC LIMIT 1`,
        [soloGroupId]
      );
      expect(runRows[0].status).toBe('max_rounds_reached');
      expect(runRows[0].current_round).toBe(5);

      // 5. 硬打断测试（1）：运行到第 2 轮时调用 POST /stop，旧流立刻 aborted 且队列清空
      mock.resetStats();
      mock.setMode('slow_interrupt');
      const slowWait1 = mock.waitForSlowTurn();
      await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${soloGroupId}/messages`,
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { content: '再出一版避暑方案', clientMsgId: 's7-stop-1' },
      });
      await slowWait1;

      const stopRes = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${soloGroupId}/stop`,
        headers: { authorization: `Bearer ${ownerToken}` },
      });
      expect(stopRes.statusCode).toBe(200);
      await bundle.groupOrchestrator.waitForIdle(soloGroupId);
      await mock.waitForAbort(1);
      expect(mock.getAbortedCount()).toBeGreaterThanOrEqual(1);
      expect(mock.calls.length).toBe(2);

      const stoppedRow = await bundle.dbContext.query<{ status: string }>(
        `SELECT status FROM group_collab_runs WHERE conversation_id = $1 ORDER BY started_at DESC LIMIT 1`,
        [soloGroupId]
      );
      expect(stoppedRow[0].status).toBe('stopped');

      // 6. 硬打断测试（2）：运行到第 2 轮时人类直接发新消息，旧流秒级中止并按新指令重开
      mock.resetStats();
      mock.setMode('slow_interrupt');
      const slowWait2 = mock.waitForSlowTurn();
      await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${soloGroupId}/messages`,
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { content: '改去海边三亚', clientMsgId: 's7-interrupt-old' },
      });
      await slowWait2;

      mock.setMode('normal_b');
      const newDirRes = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${soloGroupId}/messages`,
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: {
          content: '改计划了，只看江浙沪周末两日游',
          clientMsgId: 's7-interrupt-new',
        },
      });
      expect(newDirRes.statusCode).toBe(201);
      await mock.waitForAbort(1);
      expect(mock.getAbortedCount()).toBeGreaterThanOrEqual(1);
      await bundle.groupOrchestrator.waitForIdle(soloGroupId);

      // 7. 创建「双人家庭混合群」（主人 + 伴侣 + 2 开放助手）并验证权限与模式 C 防烧钱
      const familyGroupRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/conversations',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: {
          kind: 'group',
          title: '一家人家庭群',
          memberUserIds: [partnerId],
          botIds: [coordBotId, plannerBotId],
        },
      });
      expect(familyGroupRes.statusCode).toBe(201);
      const familyGroupId: string = familyGroupRes.json().data.id;

      // 伴侣尝试修改 maxRounds 必须返回 403
      const partnerChangeRounds = await bundle.app.inject({
        method: 'PATCH',
        url: `/api/v1/conversations/${familyGroupId}/mode`,
        headers: { authorization: `Bearer ${partnerToken}` },
        payload: { groupMode: 'C', maxRounds: 10 },
      });
      expect(partnerChangeRounds.statusCode).toBe(403);

      // 伴侣切换至模式 C（不传 maxRounds）允许成功，默认 maxRounds 自动切为 6
      const partnerSwitchC = await bundle.app.inject({
        method: 'PATCH',
        url: `/api/v1/conversations/${familyGroupId}/mode`,
        headers: { authorization: `Bearer ${partnerToken}` },
        payload: { groupMode: 'C' },
      });
      expect(partnerSwitchC.statusCode).toBe(200);
      expect(partnerSwitchC.json().data.groupMode).toBe('C');
      expect(partnerSwitchC.json().data.maxRounds).toBe(6);

      // 8. 双人家庭群发日常闲聊（不点发起讨论、不 @主控）-> LLM 调用次数必须严格为 0
      mock.resetStats();
      mock.setMode('roundtable_c');
      const chatterRes = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${familyGroupId}/messages`,
        headers: { authorization: `Bearer ${partnerToken}` },
        payload: {
          content: '晚上谁去买菜呀？',
          clientMsgId: 's7-chatter-1',
          triggerCollab: false,
        },
      });
      expect(chatterRes.statusCode).toBe(201);
      await bundle.groupOrchestrator.waitForIdle(familyGroupId);
      expect(mock.calls).toHaveLength(0);

      // 9. 点击「发起讨论」（triggerCollab: true）-> 圆桌串行最多 6 次发言强制停手
      const collabRes = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${familyGroupId}/messages`,
        headers: { authorization: `Bearer ${partnerToken}` },
        payload: {
          content: '客厅要不要把电视换成投影仪？',
          clientMsgId: 's7-roundtable-1',
          triggerCollab: true,
        },
      });
      expect(collabRes.statusCode).toBe(201);
      await bundle.groupOrchestrator.waitForIdle(familyGroupId);

      expect(mock.getMaxConcurrent()).toBe(1);
      expect(mock.calls).toHaveLength(6);

      const famMsgs = (
        await bundle.app.inject({
          method: 'GET',
          url: `/api/v1/conversations/${familyGroupId}/messages`,
          headers: { authorization: `Bearer ${partnerToken}` },
        })
      ).json().data.items as Array<{ senderType: string; content: string }>;
      expect(famMsgs.filter((m) => m.senderType === 'bot')).toHaveLength(6);
      expect(
        famMsgs.some(
          (m) =>
            m.senderType === 'system' && m.content.includes('已达本轮协作上限')
        )
      ).toBe(true);

      ownerWs.close();
    } finally {
      await bundle.close();
      await mock.close();
    }
  });

  // 场景：验证 M4 审查整改边界 —— 主人专属私密单人群提炼绝不入家庭共享层、模式 A 故障报错不吞没、已归档助手从群成员自动过滤
  it('主人私密单人群记忆提炼强制锁死 private 绝不泄露家人、模式 A 异常正常推送 chat.error 且已归档助手禁设主控', async () => {
    let forceChatError = false;
    const edgeServer = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) {
        chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        model: string;
      };
      if (body.model === 'extract-edge') {
        // 故意返回 shared，验证服务端红线守卫强制收口为 owner private
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify([
                    { tier: 'shared', content: '主人私密技术集群架构机密' },
                  ]),
                },
              },
            ],
          })
        );
        return;
      }
      if (forceChatError) {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Upstream Bad Gateway' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: { content: '已收到私密技术讨论。' } }] })}\n\n`
      );
      res.write('data: [DONE]\n\n');
      res.end();
    });

    const edgeBaseUrl = await new Promise<string>((resolve) => {
      edgeServer.listen(0, '127.0.0.1', () => {
        const addr = edgeServer.address();
        const port = typeof addr === 'object' && addr ? addr.port : 0;
        resolve(`http://127.0.0.1:${port}/v1`);
      });
    });

    const bundle = await createApp({
      databaseUrl: 'pglite://memory',
      logger: false,
      masterKey: testMasterKey,
      jwtSecret: testJwtSecret,
    });

    try {
      const addr = await bundle.app.listen({ host: '127.0.0.1', port: 0 });
      const wsBase = addr.replace(/^http/, 'ws');

      const ownerRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/auth/setup-owner',
        payload: {
          username: 'owner_s7_edge',
          displayName: '主人',
          password: 'Password#2026',
        },
      });
      const ownerToken: string = ownerRes.json().data.accessToken;

      const invRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/family/invites',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { expiresHours: 24, maxUses: 1 },
      });
      const partnerRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/auth/join-invite',
        payload: {
          inviteCode: invRes.json().data.code,
          displayName: '伴侣',
          username: 'partner_web',
          password: 'Family#2026',
          deviceType: 'web',
        },
      });
      const partnerToken: string = partnerRes.json().data.accessToken;

      const provRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/settings/providers',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: {
          name: 'EdgeMock',
          kind: 'openai_compat',
          baseUrl: edgeBaseUrl,
          apiKey: 'sk-edge-test-key-1234',
          models: ['chat-edge', 'extract-edge'],
        },
      });
      const providerId: string = provRes.json().data.id;
      await bundle.app.inject({
        method: 'PUT',
        url: '/api/v1/settings/routes',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { purpose: 'chat_default', providerId, modelName: 'chat-edge' },
      });
      await bundle.app.inject({
        method: 'PUT',
        url: '/api/v1/settings/routes',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: {
          purpose: 'memory_extract',
          providerId,
          modelName: 'extract-edge',
        },
      });

      const privBotRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/bots',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: {
          name: '私密架构顾问',
          avatarColor: 'purple',
          systemPrompt: '你是主人的私密架构顾问。',
          visibility: 'owner_only',
        },
      });
      const privBotId: string = privBotRes.json().data.id;

      const sharedBotRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/bots',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: {
          name: '将被归档助手',
          avatarColor: 'teal',
          systemPrompt: '你是测试助手。',
          visibility: 'family_shared',
        },
      });
      const archivedBotId: string = sharedBotRes.json().data.id;

      // 创建主人专属单人群（含 owner_only 助手）
      const soloPrivGrp = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/conversations',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: {
          kind: 'group',
          title: '主人私密技术参谋群',
          memberUserIds: [],
          botIds: [privBotId, archivedBotId],
        },
      });
      const soloPrivGrpId: string = soloPrivGrp.json().data.id;

      // 1. 发消息给私密助手并触发后台记忆提炼：即使模型输出 shared，也必须被锁死为 private，伴侣 0 泄露
      await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${soloPrivGrpId}/messages`,
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: {
          content: '@私密架构顾问 记录一下生产集群机密',
          mentionBotIds: [privBotId],
          clientMsgId: 's7-priv-mem-1',
        },
      });
      await bundle.groupOrchestrator.waitForIdle(soloPrivGrpId);
      await bundle.memoryExtractor.waitForIdle();

      const partnerMems = await bundle.app.inject({
        method: 'GET',
        url: '/api/v1/memories',
        headers: { authorization: `Bearer ${partnerToken}` },
      });
      expect(JSON.stringify(partnerMems.json())).not.toContain('集群架构机密');

      const ownerPrivMems = await bundle.dbContext.query<{ tier: string }>(
        `SELECT tier FROM memories WHERE content LIKE '%集群架构机密%' AND deleted_at IS NULL`
      );
      expect(ownerPrivMems).toHaveLength(1);
      expect(ownerPrivMems[0].tier).toBe('private');

      // 2. 归档一个群助手后，会话成员列表自动过滤该助手且 PATCH /mode 拒绝设其为主控
      await bundle.app.inject({
        method: 'DELETE',
        url: `/api/v1/bots/${archivedBotId}`,
        headers: { authorization: `Bearer ${ownerToken}` },
      });
      const convList = await bundle.app.inject({
        method: 'GET',
        url: '/api/v1/conversations',
        headers: { authorization: `Bearer ${ownerToken}` },
      });
      const grpDto = (
        convList.json().data.items as Array<{
          id: string;
          members: Array<{ id: string }>;
        }>
      ).find((c) => c.id === soloPrivGrpId);
      expect(grpDto?.members.some((m) => m.id === archivedBotId)).toBe(false);

      const badCoordRes = await bundle.app.inject({
        method: 'PATCH',
        url: `/api/v1/conversations/${soloPrivGrpId}/mode`,
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { groupMode: 'B', coordinatorBotId: archivedBotId },
      });
      expect(badCoordRes.statusCode).toBe(400);

      // 3. 模式 A 上游模型故障时，WS 必须收到 chat.error 提示（绝不静默吞错）
      const wsEvents: Array<{ type: string; payload: Record<string, unknown> }> = [];
      const ws = new WebSocket(`${wsBase}/ws/client`);
      ws.on('message', (d) => wsEvents.push(JSON.parse(String(d))));
      await new Promise<void>((r) =>
        ws.once('open', () => {
          ws.send(JSON.stringify({ type: 'auth', token: ownerToken }));
          r();
        })
      );
      await new Promise((r) => setTimeout(r, 60));

      forceChatError = true;
      await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${soloPrivGrpId}/messages`,
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: {
          content: '@私密架构顾问 测试故障报错',
          mentionBotIds: [privBotId],
          clientMsgId: 's7-mode-a-err-1',
        },
      });
      await bundle.groupOrchestrator.waitForIdle(soloPrivGrpId);
      await new Promise((r) => setTimeout(r, 60));

      expect(
        wsEvents.some(
          (e) =>
            e.type === 'chat.error' &&
            String(e.payload.userMessage ?? '').includes('稍后再试')
        )
      ).toBe(true);

      ws.close();
    } finally {
      await bundle.close();
      await new Promise<void>((r) => {
        edgeServer.closeAllConnections();
        edgeServer.close(() => r());
      });
    }
  });
});
