import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { CodeAgentId } from '@nbot/shared';
import {
  createWorkerRuntime,
  type CodingAgentAdapter,
} from '@nbot/worker';
import { createApp } from '../src/app.js';

/** 构造可控延迟的 Mock 外部代码助手适配器，记录收到的真实 Prompt 并支持同目录多会话并行验证 */
function makeMockAgentAdapter(
  id: CodeAgentId,
  name: string,
  opts: {
    delayMs?: number;
    captured: Array<{ sessionId: string; cwd: string; prompt: string; workflowSkill: string }>;
  }
): CodingAgentAdapter {
  return {
    id,
    displayName: name,
    preferredTransport: 'acp',
    async detect() {
      return { id, name, ready: true, version: 'mock-1.0', transport: 'acp' };
    },
    async *runTurn(ctx) {
      opts.captured.push({
        sessionId: ctx.sessionId,
        cwd: ctx.cwd,
        prompt: ctx.prompt,
        workflowSkill: ctx.workflowSkill,
      });
      yield { kind: 'thought', content: `${name} 正在只读分析 ${path.basename(ctx.cwd)}` };
      if (opts.delayMs) {
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, opts.delayMs);
          ctx.signal.addEventListener(
            'abort',
            () => {
              clearTimeout(t);
              resolve();
            },
            { once: true }
          );
        });
      }
      if (ctx.signal.aborted) return;
      yield { kind: 'text', content: `${name} 已完成只读分析（技能=${ctx.workflowSkill}）` };
      yield {
        kind: 'done',
        content: `${name} 已完成只读分析（技能=${ctx.workflowSkill}）`,
        externalSessionRef: `mock-${id}-ref`,
      };
    },
  };
}

describe('S9 Code 远程工作台：主力电脑反向长连、离线拦截、同目录并发、工作流零污染与权限隔离验证', () => {
  const testMasterKey = 'nbot-s9-test-master-key-32bytes!';
  const testJwtSecret = 'nbot-s9-test-jwt-secret-32bytes!';
  const testWorkerToken = 'nbot-s9-worker-secret-token-2026!';

  it('家人 403 拦截、离线 409 不排队、同目录并行计数、clean-repo 零污染三技能切换、刷新回滚与安全接入全通过', async () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'nbot-s9-'));
    const demoRepo = path.join(tmpBase, 'demo-repo');
    const cleanRepo = path.join(tmpBase, 'clean-repo');
    const brokenWfDir = path.join(tmpBase, 'broken-wf');
    fs.mkdirSync(demoRepo, { recursive: true });
    fs.mkdirSync(cleanRepo, { recursive: true });
    fs.mkdirSync(brokenWfDir, { recursive: true });
    fs.writeFileSync(path.join(demoRepo, 'AGENTS.md'), '# 原有项目规范不可覆盖\n', 'utf8');
    fs.writeFileSync(path.join(brokenWfDir, 'AGENTS.md'), '# 缺少 SKILL.md\n', 'utf8');

    const bundle = await createApp({
      databaseUrl: 'pglite://memory',
      logger: false,
      masterKey: testMasterKey,
      jwtSecret: testJwtSecret,
      workerToken: testWorkerToken,
    });

    const captured: Array<{
      sessionId: string;
      cwd: string;
      prompt: string;
      workflowSkill: string;
    }> = [];
    let workerRuntime: ReturnType<typeof createWorkerRuntime> | null = null;

    try {
      const addr = await bundle.app.listen({ host: '127.0.0.1', port: 0 });
      const wsBase = addr.replace(/^http/, 'ws');

      // 1. 初始化主人 + 邀请普通家人，校验普通家人访问任意 /code/* 一律返回 403
      const ownerRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/auth/setup-owner',
        payload: {
          username: 'owner_s9',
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

      for (const url of ['/api/v1/code/status', '/api/v1/code/sessions', '/api/v1/code/workflows']) {
        const deny = await bundle.app.inject({
          method: 'GET',
          url,
          headers: { authorization: `Bearer ${partnerToken}` },
        });
        expect(deny.statusCode).toBe(403);
      }

      // 2. 主力电脑离线时注册项目并尝试建会话：必须返回 409 WORKER_OFFLINE 绝不排队
      const demoProjRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/code/projects',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { name: 'demo-repo', absPath: demoRepo },
      });
      expect(demoProjRes.statusCode).toBe(201);
      const demoProjId: string = demoProjRes.json().data.id;

      const offlineSessionRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/code/sessions',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { projectId: demoProjId, agentId: 'codex' },
      });
      expect(offlineSessionRes.statusCode).toBe(409);
      expect(offlineSessionRes.json().error.code).toBe('WORKER_OFFLINE');

      // 3. 启动 headless Worker 反向长连云端 Hub（注入 2 个就绪 Mock 适配器，验证未安装助手标不可用不影响已就绪助手）
      workerRuntime = createWorkerRuntime({
        hubWsUrl: `${wsBase}/ws/worker`,
        workerToken: testWorkerToken,
        nodeKey: 'primary-pc',
        authorizedDirs: [demoRepo, cleanRepo],
        heartbeatIntervalMs: 30_000,
        adapterOverrides: {
          codex: makeMockAgentAdapter('codex', 'Codex', {
            delayMs: 120,
            captured,
          }),
          claude: makeMockAgentAdapter('claude', 'Claude Code', {
            delayMs: 120,
            captured,
          }),
        },
      });
      await workerRuntime.start();
      await new Promise((r) => setTimeout(r, 80));

      const statusOnline = await bundle.app.inject({
        method: 'GET',
        url: '/api/v1/code/status',
        headers: { authorization: `Bearer ${ownerToken}` },
      });
      expect(statusOnline.statusCode).toBe(200);
      expect(statusOnline.json().data.online).toBe(true);
      expect(statusOnline.json().data.agents.codex.ready).toBe(true);
      expect(statusOnline.json().data.agents.claude.ready).toBe(true);

      // 4. 在 demo-repo 上并发开启 2 个独立会话（Codex + Claude Code），断言互不阻塞且 concurrentWarningCount === 2
      const s1Res = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/code/sessions',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { projectId: demoProjId, agentId: 'codex', title: '架构读代码' },
      });
      expect(s1Res.statusCode).toBe(201);
      const s1Id: string = s1Res.json().data.id;

      const s2Res = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/code/sessions',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { projectId: demoProjId, agentId: 'claude', title: '性能交叉论证' },
      });
      expect(s2Res.statusCode).toBe(201);
      const s2Id: string = s2Res.json().data.id;

      const send1 = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/sessions/${s1Id}/messages`,
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { content: '读一下项目结构', clientMsgId: 'c-s1-1' },
      });
      expect(send1.statusCode).toBe(201);
      expect(send1.json().data.concurrentWarningCount).toBe(1);

      const send2 = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/sessions/${s2Id}/messages`,
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { content: '并行检查路由边界', clientMsgId: 'c-s2-1' },
      });
      expect(send2.statusCode).toBe(201);
      expect(send2.json().data.concurrentWarningCount).toBe(2);

      // 等待两并发会话完成
      const waitForAgentMessage = async (sessionId: string) => {
        const deadline = Date.now() + 5000;
        while (Date.now() < deadline) {
          const response = await bundle.app.inject({
            method: 'GET',
            url: `/api/v1/code/sessions/${sessionId}/messages`,
            headers: { authorization: `Bearer ${ownerToken}` },
          });
          const items = response.json().data.items as Array<{ senderType: string }>;
          if (items.some((item) => item.senderType === 'agent')) return items;
          await new Promise((resolve) => setTimeout(resolve, 40));
        }
        throw new Error(`等待会话 ${sessionId} 的助手消息超时`);
      };
      await Promise.all([waitForAgentMessage(s1Id), waitForAgentMessage(s2Id)]);
      const s1Msgs = (
        await bundle.app.inject({
          method: 'GET',
          url: `/api/v1/code/sessions/${s1Id}/messages`,
          headers: { authorization: `Bearer ${ownerToken}` },
        })
      ).json().data.items as Array<{ senderType: string; content: string }>;
      const s2Msgs = (
        await bundle.app.inject({
          method: 'GET',
          url: `/api/v1/code/sessions/${s2Id}/messages`,
          headers: { authorization: `Bearer ${ownerToken}` },
        })
      ).json().data.items as Array<{ senderType: string; content: string }>;
      expect(s1Msgs.some((m) => m.senderType === 'agent')).toBe(true);
      expect(s2Msgs.some((m) => m.senderType === 'agent')).toBe(true);

      // 5. 黄金成功样例 4：在空目录 clean-repo 依次按默认 auto -> wf-review -> none 派活，验证 Prompt 与标签且零污染磁盘
      const cleanProjRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/code/projects',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { name: 'clean-repo', absPath: cleanRepo },
      });
      const cleanProjId: string = cleanProjRes.json().data.id;

      const cleanSessRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/code/sessions',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { projectId: cleanProjId, agentId: 'codex' },
      });
      expect(cleanSessRes.json().data.activeWorkflowSkill).toBe('auto');
      const cleanSessId: string = cleanSessRes.json().data.id;

      // Turn 1: 默认 auto
      await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/sessions/${cleanSessId}/messages`,
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { content: '新增用户反馈表单', clientMsgId: 'clean-1' },
      });
      await new Promise((r) => setTimeout(r, 260));

      // Turn 2: 中途切 wf-review
      await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/sessions/${cleanSessId}/messages`,
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: {
          content: '帮我审查刚才的设计',
          workflowSkill: 'wf-review',
          clientMsgId: 'clean-2',
        },
      });
      await new Promise((r) => setTimeout(r, 260));

      // Turn 3: 中途切 none（自由对话）
      await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/sessions/${cleanSessId}/messages`,
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: {
          content: '用三句话总结一下',
          workflowSkill: 'none',
          clientMsgId: 'clean-3',
        },
      });
      await new Promise((r) => setTimeout(r, 260));

      const cleanCaptured = captured.filter((c) => c.sessionId === cleanSessId);
      expect(cleanCaptured).toHaveLength(3);
      expect(cleanCaptured[0].workflowSkill).toBe('auto');
      expect(cleanCaptured[0].prompt).toContain('六道停机门禁');
      expect(cleanCaptured[1].workflowSkill).toBe('wf-review');
      expect(cleanCaptured[1].prompt).toContain('wf-review');
      expect(cleanCaptured[2].workflowSkill).toBe('none');
      expect(cleanCaptured[2].prompt).toBe('用三句话总结一下');

      // 核对落库用户消息标签完整
      const cleanMsgs = (
        await bundle.app.inject({
          method: 'GET',
          url: `/api/v1/code/sessions/${cleanSessId}/messages`,
          headers: { authorization: `Bearer ${ownerToken}` },
        })
      ).json().data.items as Array<{
        senderType: string;
        workflowSkill: string | null;
      }>;
      const ownerSkills = cleanMsgs
        .filter((m) => m.senderType === 'owner')
        .map((m) => m.workflowSkill);
      expect(ownerSkills).toEqual(['auto', 'wf-review', 'none']);

      // 红线 4 终极断言：clean-repo 磁盘零新增工作流文件
      expect(fs.readdirSync(cleanRepo)).toEqual([]);

      // 6. 工作流查询 10 项、缺文件刷新保留原副本不覆盖、按需接入跳过已有 AGENTS.md
      const wfListBefore = await bundle.app.inject({
        method: 'GET',
        url: '/api/v1/code/workflows',
        headers: { authorization: `Bearer ${ownerToken}` },
      });
      expect(wfListBefore.statusCode).toBe(200);
      expect(wfListBefore.json().data.skills).toHaveLength(10);
      const prevVersion = wfListBefore.json().data.bundleVersion;

      const badRefresh = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/code/workflows/refresh',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { sourcePath: brokenWfDir },
      });
      expect(badRefresh.statusCode).toBe(400);

      const wfListAfterBad = await bundle.app.inject({
        method: 'GET',
        url: '/api/v1/code/workflows',
        headers: { authorization: `Bearer ${ownerToken}` },
      });
      expect(wfListAfterBad.json().data.bundleVersion).toBe(prevVersion);

      const injectRes = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/projects/${demoProjId}/inject-workflow`,
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { confirmed: true },
      });
      expect(injectRes.statusCode).toBe(200);
      expect(injectRes.json().data.skippedExistingFiles).toContain('AGENTS.md');
      expect(
        fs.readFileSync(path.join(demoRepo, 'AGENTS.md'), 'utf8')
      ).toBe('# 原有项目规范不可覆盖\n');

      // 7. 断开 Worker 连接后：发新消息返 409 WORKER_OFFLINE 且不落库，但历史消息仍完整可读
      await workerRuntime.stop();
      workerRuntime = null;
      await new Promise((r) => setTimeout(r, 80));

      const msgCountBeforeOffline = (
        await bundle.app.inject({
          method: 'GET',
          url: `/api/v1/code/sessions/${cleanSessId}/messages`,
          headers: { authorization: `Bearer ${ownerToken}` },
        })
      ).json().data.items.length;

      const sendOffline = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/sessions/${cleanSessId}/messages`,
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { content: '离线试图派活', clientMsgId: 'offline-try-1' },
      });
      expect(sendOffline.statusCode).toBe(409);
      expect(sendOffline.json().error.code).toBe('WORKER_OFFLINE');

      const msgCountAfterOffline = (
        await bundle.app.inject({
          method: 'GET',
          url: `/api/v1/code/sessions/${cleanSessId}/messages`,
          headers: { authorization: `Bearer ${ownerToken}` },
        })
      ).json().data.items.length;
      expect(msgCountAfterOffline).toBe(msgCountBeforeOffline);
    } finally {
      if (workerRuntime) {
        await workerRuntime.stop();
      }
      await bundle.close();
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });
});
