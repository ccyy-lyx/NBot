import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createWorkerRuntime, type CodingAgentAdapter } from '@nbot/worker';
import { createApp } from '../src/app.js';

/** 轮询等待审批列表出现指定条数（避免硬编码固定长延迟） */
async function waitForPendingApproval(
  getApprovals: () => Promise<Array<{ id: string; status: string; diffText: string | null }>>
): Promise<{ id: string; status: string; diffText: string | null }> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const list = await getApprovals();
    const pending = list.find((a) => a.status === 'pending');
    if (pending) return pending;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error('Timed out waiting for pending approval');
}

describe('S10 敏感操作永久暂停审批、逐行 Diff 落盘与备用外部通知隔离验证', () => {
  const originalNbotHome = process.env.NBOT_HOME;
  let nbotHome: string;
  beforeAll(() => {
    nbotHome = fs.mkdtempSync(path.join(os.tmpdir(), 'nbot-approval-home-'));
    process.env.NBOT_HOME = nbotHome;
  });
  afterAll(() => {
    if (originalNbotHome === undefined) delete process.env.NBOT_HOME;
    else process.env.NBOT_HOME = originalNbotHome;
    fs.rmSync(nbotHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const testMasterKey = 'nbot-s10-test-master-key-32bytes!';
  const testJwtSecret = 'nbot-s10-test-jwt-secret-32bytes!';
  const testWorkerToken = 'nbot-s10-worker-secret-token-2026!';

  it('挂起期间磁盘 0 改动、Webhook 500 不阻塞主审批、approve 落盘防重提交 409、reject/abort/断线全部 0 改动', async () => {
    // 1. 启动必然返回 HTTP 500 的 Mock 备用外部提醒通道
    let webhookHits = 0;
    const webhookServer = http.createServer(async (req, res) => {
      for await (const _c of req) {
        // 消费请求体
      }
      webhookHits += 1;
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'simulated webhook failure' }));
    });
    const webhookUrl = await new Promise<string>((resolve) => {
      webhookServer.listen(0, '127.0.0.1', () => {
        const addr = webhookServer.address();
        const port = typeof addr === 'object' && addr ? addr.port : 0;
        resolve(`http://127.0.0.1:${port}/hook/secret-token-xyz`);
      });
    });

    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'nbot-s10-'));
    const demoRepo = path.join(tmpBase, 'demo-repo');
    fs.mkdirSync(demoRepo, { recursive: true });
    const readmePath = path.join(demoRepo, 'README.md');
    const initialReadme = '# Demo Repo\n初始说明\n';
    fs.writeFileSync(readmePath, initialReadme, 'utf8');

    const bundle = await createApp({
      databaseUrl: 'pglite://memory',
      logger: false,
      masterKey: testMasterKey,
      jwtSecret: testJwtSecret,
      workerToken: testWorkerToken,
      workerGraceMs: 200,
    });

    // 构造每次运行都尝试追加指定一行到 README.md 的 Mock 外部代码助手
    const mockWriteAdapter: CodingAgentAdapter = {
      id: 'codex',
      displayName: 'Codex',
      preferredTransport: 'acp',
      async detect() {
        return { id: 'codex', name: 'Codex', ready: true, version: 'mock', transport: 'acp' };
      },
      async *runTurn(ctx) {
        const lineToAdd = ctx.rawUserPrompt.trim();
        const current = fs.readFileSync(path.join(ctx.cwd, 'README.md'), 'utf8');
        const decision = ctx.requestApproval
          ? await ctx.requestApproval({
              sessionId: ctx.sessionId,
              actionType: 'file_write',
              targetPath: 'README.md',
              newContent: `${current}${lineToAdd}\n`,
            })
          : 'reject';
        yield {
          kind: 'done',
          content:
            decision === 'approve'
              ? `已批准并写入：${lineToAdd}`
              : `操作未放行（${decision}），本地文件零改动`,
        };
      },
    };

    let workerRuntime: ReturnType<typeof createWorkerRuntime> | null = null;

    try {
      const addr = await bundle.app.listen({ host: '127.0.0.1', port: 0 });
      const wsBase = addr.replace(/^http/, 'ws');

      // 初始化主人 + 邀请伴侣，验证伴侣访问审批与通知设置一律 403
      const ownerRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/auth/setup-owner',
        payload: {
          username: 'owner_s10',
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

      expect(
        (
          await bundle.app.inject({
            method: 'GET',
            url: '/api/v1/code/approvals',
            headers: { authorization: `Bearer ${partnerToken}` },
          })
        ).statusCode
      ).toBe(403);
      expect(
        (
          await bundle.app.inject({
            method: 'GET',
            url: '/api/v1/settings/notifications',
            headers: { authorization: `Bearer ${partnerToken}` },
          })
        ).statusCode
      ).toBe(403);

      // 配置备用外部通知通道（校验响应脱敏，不回显完整明文 URL）
      const chRes = await bundle.app.inject({
        method: 'PUT',
        url: '/api/v1/settings/notifications',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: {
          channelType: 'feishu_webhook',
          name: '测试飞书群机器人',
          endpoint: webhookUrl,
          enabled: true,
        },
      });
      expect(chRes.statusCode).toBe(201);
      expect(JSON.stringify(chRes.json())).not.toContain('secret-token-xyz');

      // 启动 headless Worker
      workerRuntime = createWorkerRuntime({
        hubWsUrl: `${wsBase}/ws/worker`,
        workerToken: testWorkerToken,
        nodeKey: 'primary-pc',
        authorizedDirs: [demoRepo],
        heartbeatIntervalMs: 30_000,
        adapterOverrides: { codex: mockWriteAdapter },
      });
      await workerRuntime.start();
      await new Promise((r) => setTimeout(r, 80));

      const projRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/code/projects',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { name: 'demo-repo', absPath: demoRepo },
      });
      const projId: string = projRes.json().data.id;

      const sessRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/code/sessions',
        headers: { authorization: `Bearer ${ownerToken}` },
        // M9 起新会话默认 full；本用例验证工作区内逐次审批，必须显式选择 approval
        payload: {
          projectId: projId,
          agentId: 'codex',
          title: '审批测试会话',
          permissionMode: 'approval',
        },
      });
      const sessId: string = sessRes.json().data.id;

      const waitForStopAck = async () => {
        await expect.poll(async () => {
          const [row] = await bundle.dbContext.query<{ confirmed: boolean }>(
            `SELECT dispatch_stop_epoch = dispatch_stop_ack_epoch AS confirmed
               FROM code_sessions WHERE id = $1`, [sessId]
          );
          return row?.confirmed;
        }, { timeout: 5000 }).toBe(true);
      };

      const fetchApprovals = async () => {
        const r = await bundle.app.inject({
          method: 'GET',
          url: `/api/v1/code/approvals?sessionId=${sessId}`,
          headers: { authorization: `Bearer ${ownerToken}` },
        });
        return r.json().data.items as Array<{
          id: string;
          status: string;
          diffText: string | null;
        }>;
      };

      // 场景 A（黄金成功样例 2）：触发写 README.md 追加「NBot 验收测试通过」
      await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/sessions/${sessId}/messages`,
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { content: 'NBot 验收测试通过', clientMsgId: 'apv-msg-1' },
      });
      const apv1 = await waitForPendingApproval(fetchApprovals);
      expect(apv1.status).toBe('pending');
      expect(apv1.diffText).toContain('+NBot 验收测试通过');
      // 审批未批准前磁盘严格零改动
      expect(fs.readFileSync(readmePath, 'utf8')).toBe(initialReadme);

      // 确认备用 Webhook 500 仅落入 last_error，绝不阻塞主审批
      await bundle.backupNotifier.waitForIdle();
      expect(webhookHits).toBeGreaterThanOrEqual(1);
      const chList = await bundle.app.inject({
        method: 'GET',
        url: '/api/v1/settings/notifications',
        headers: { authorization: `Bearer ${ownerToken}` },
      });
      expect(chList.json().data.items[0].lastError).toContain('500');

      // 远程批准写入 -> 落盘生效 + 重复提交返回 409 ALREADY_RESOLVED
      const approveRes = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/approvals/${apv1.id}/decision`,
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { decision: 'approve' },
      });
      expect(approveRes.statusCode).toBe(200);
      expect(approveRes.json().data.status).toBe('approved');

      const dupApprove = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/approvals/${apv1.id}/decision`,
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { decision: 'approve' },
      });
      expect(dupApprove.statusCode).toBe(409);
      expect(dupApprove.json().error.code).toBe('ALREADY_RESOLVED');

      await new Promise((r) => setTimeout(r, 120));
      const afterApproveText = fs.readFileSync(readmePath, 'utf8');
      expect(afterApproveText).toContain('NBot 验收测试通过');

      // 场景 B：触发第二次写入 -> reject -> 本地磁盘零改动
      await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/sessions/${sessId}/messages`,
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { content: '绝不该被写入的拒绝行', clientMsgId: 'apv-msg-2' },
      });
      const apv2 = await waitForPendingApproval(fetchApprovals);
      const rejectRes = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/approvals/${apv2.id}/decision`,
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { decision: 'reject' },
      });
      expect(rejectRes.statusCode).toBe(200);
      expect(rejectRes.json().data.status).toBe('rejected');
      await new Promise((r) => setTimeout(r, 100));
      expect(fs.readFileSync(readmePath, 'utf8')).toBe(afterApproveText);

      // 场景 C：触发第三次写入 -> abort -> 会话中止且磁盘零改动
      const thirdSend = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/sessions/${sessId}/messages`,
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { content: '绝不该被写入的中止行', clientMsgId: 'apv-msg-3' },
      });
      expect(thirdSend.statusCode).toBe(201);
      const apv3 = await waitForPendingApproval(fetchApprovals);
      const abortRes = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/approvals/${apv3.id}/decision`,
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { decision: 'abort' },
      });
      expect(abortRes.statusCode).toBe(200);
      expect(abortRes.json().data.status).toBe('aborted');
      await waitForStopAck();
      expect(fs.readFileSync(readmePath, 'utf8')).toBe(afterApproveText);

      // 场景 C2：等待审批中调用 POST /code/sessions/:id/abort -> pending 审批原子转 aborted，后续 approve 返回 409 且磁盘零改动
      const fourthSend = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/sessions/${sessId}/messages`,
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { content: '会话中止绝不该写入的行', clientMsgId: 'apv-msg-3b' },
      });
      expect(fourthSend.statusCode).toBe(201);
      const apv3b = await waitForPendingApproval(fetchApprovals);
      const sessAbortRes = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/sessions/${sessId}/abort`,
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { force: true },
      });
      expect(sessAbortRes.statusCode).toBe(200);
      const lateApprove = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/approvals/${apv3b.id}/decision`,
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { decision: 'approve' },
      });
      expect(lateApprove.statusCode).toBe(409);
      expect(lateApprove.json().error.code).toBe('ALREADY_RESOLVED');
      await waitForStopAck();
      expect(workerRuntime.client.approvalGate.getPendingCount()).toBe(0);
      expect(fs.readFileSync(readmePath, 'utf8')).toBe(afterApproveText);

      // 场景 D：等待审批中主力电脑意外掉线（模拟非正常底层断链而非主动 stop）-> 状态变更为 interrupted_offline、Worker 侧挂起计数清零且磁盘零改动
      const fifthSend = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/sessions/${sessId}/messages`,
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { content: '断线绝不该写入的行', clientMsgId: 'apv-msg-4' },
      });
      expect(fifthSend.statusCode).toBe(201);
      const apv4 = await waitForPendingApproval(fetchApprovals);
      expect(workerRuntime.client.approvalGate.getPendingCount()).toBe(1);
      workerRuntime.client.simulateUnexpectedDisconnectForTest();
      // S1 宽限后 Hub 先标记 interrupted_offline；Worker 重连并收到 abort，再清本地挂起
      await expect.poll(() => workerRuntime!.client.approvalGate.getPendingCount(), { timeout: 6000 }).toBe(0);
      const afterDisc = await fetchApprovals();
      const apv4After = afterDisc.find((a) => a.id === apv4.id);
      expect(apv4After?.status).toBe('interrupted_offline');
      expect(fs.readFileSync(readmePath, 'utf8')).toBe(afterApproveText);
    } finally {
      if (workerRuntime) {
        await workerRuntime.stop();
      }
      await bundle.close();
      await new Promise<void>((r) => {
        webhookServer.closeAllConnections();
        webhookServer.close(() => r());
      });
      fs.rmSync(tmpBase, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});
