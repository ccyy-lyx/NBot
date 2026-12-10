import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildDefaultCapabilities,
  createWorkerRuntime,
  normalizeAgentEvent,
  type AgentRuntime,
  type AgentSession,
  type SessionOptions,
} from '@nbot/worker';
import type { CodeAgentModelDto } from '@nbot/shared';
import { createApp } from '../src/app.js';

async function waitFor<T>(
  fn: () => Promise<T | null | undefined>,
  timeoutMs = 5000
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error('等待条件超时');
}

describe('S2 模型级档位：能力缓存、会话校验与落库', () => {
  it('能力接口带 options/catalog；合法档位落库并透传；非法值 400 且原设置不变', async () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'nbot-s2-'));
    const demoRepo = path.join(tmpBase, 'demo-repo');
    fs.mkdirSync(demoRepo, { recursive: true });

    const opens: SessionOptions[] = [];
    const setOptionsCalls: unknown[] = [];
    let capsMode: 'ok' | 'fail' = 'ok';
    const model: CodeAgentModelDto = {
      id: 'gpt-sol',
      name: 'GPT Sol',
      options: [
        {
          id: 'reasoningEffort',
          label: 'Reasoning',
          kind: 'select',
          role: 'reasoning',
          values: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'].map(
            (value) => ({ value, label: value })
          ),
          defaultValue: 'medium',
          currentValue: 'medium',
          source: 'provider',
        },
        {
          id: 'speed',
          label: 'Fast',
          kind: 'select',
          role: 'speed',
          values: [
            { value: 'standard', label: '标准' },
            { value: 'fast', label: '快速' },
            { value: 'priority', label: '优先' },
          ],
          defaultValue: 'standard',
          currentValue: 'standard',
          source: 'provider',
        },
      ],
    };

    const otherModel: CodeAgentModelDto = {
      id: 'gpt-other',
      name: 'GPT Other',
      options: [],
    };

    const fakeSession: AgentSession = {
      externalRef: 'thread-model-1',
      runtimeKind: 'codex-app-server',
      implementation: 'mock-model',
      async *send() {
        yield normalizeAgentEvent({ kind: 'done', content: 'ok' });
      },
      async setOptions(input) {
        setOptionsCalls.push(input);
      },
      async respondApproval() {
        // 本测试不涉及审批
      },
      async cancel() {
        // 本测试不涉及取消
      },
      async close() {
        // 本测试不涉及关闭
      },
    };

    const mockRuntime: AgentRuntime = {
      id: 'codex',
      runtimeKind: 'codex-app-server',
      implementation: 'mock-model',
      async detect() {
        return { ready: true, version: 'mock-model-1' };
      },
      async listCapabilities() {
        if (capsMode === 'fail') {
          return buildDefaultCapabilities({
            agentId: 'codex',
            runtimeKind: 'codex-app-server',
            implementation: 'mock-model',
            providerLabel: 'Codex',
            models: [],
            efforts: [],
            reason: '模拟未登录，无法读取模型目录',
          });
        }
        const capabilities = buildDefaultCapabilities({
          agentId: 'codex',
          runtimeKind: 'codex-app-server',
          implementation: 'mock-model',
          providerLabel: 'Codex',
          models: [model, otherModel],
          efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
          supportsQuestions: true,
          supportsResume: true,
        });
        capabilities.catalog = {
          source: 'codex-model-list',
          fetchedAt: new Date().toISOString(),
          stale: false,
        };
        return capabilities;
      },
      async openSession(options: SessionOptions) {
        opens.push(options);
        return fakeSession;
      },
      async resumeSession(_ref: string, options: SessionOptions) {
        opens.push(options);
        return fakeSession;
      },
    };

    const bundle = await createApp({
      databaseUrl: 'pglite://memory',
      logger: false,
      masterKey: 'nbot-s2-test-master-key-32bytes!!',
      jwtSecret: 'nbot-s2-test-jwt-secret-32bytes!!',
      workerToken: 'nbot-s2-worker-secret-token-2026!',
    });
    let workerRuntime: ReturnType<typeof createWorkerRuntime> | null = null;

    try {
      const ownerRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/auth/setup-owner',
        payload: {
          username: 'owner_s2',
          displayName: '主人',
          password: 'Password#2026',
        },
      });
      const ownerToken: string = ownerRes.json().data.accessToken;
      const auth = { authorization: `Bearer ${ownerToken}` };

      const nodeRows = await bundle.dbContext.query<{ id: string }>(
        `INSERT INTO worker_nodes (node_key, hostname, platform, online)
         VALUES ('primary-pc', 'dev-pc', 'win32', FALSE) RETURNING id`
      );
      const projectRows = await bundle.dbContext.query<{ id: string }>(
        `INSERT INTO authorized_projects (worker_node_id, name, abs_path)
         VALUES ($1, 'demo', $2) RETURNING id`,
        [nodeRows[0].id, demoRepo]
      );

      const addr = await bundle.app.listen({ host: '127.0.0.1', port: 0 });
      const wsBase = addr.replace(/^http/, 'ws');
      workerRuntime = createWorkerRuntime({
        hubWsUrl: `${wsBase}/ws/worker`,
        workerToken: 'nbot-s2-worker-secret-token-2026!',
        nodeKey: 'primary-pc',
        authorizedDirs: [demoRepo],
        runtimes: [mockRuntime],
      });
      await workerRuntime.start();
      await waitFor(async () => {
        const res = await bundle.app.inject({
          method: 'GET',
          url: '/api/v1/code/status',
          headers: auth,
        });
        return res.json().data.online ? true : null;
      });

      // 能力接口：真实返回模型级档位，并写入 Hub 内存缓存
      const capsRes = await bundle.app.inject({
        method: 'GET',
        url: `/api/v1/code/agents/codex/capabilities?cwd=${encodeURIComponent(demoRepo)}`,
        headers: auth,
      });
      expect(capsRes.statusCode).toBe(200);
      const caps = capsRes.json().data;
      expect(caps.catalog?.source).toBe('codex-model-list');
      expect(caps.catalog?.stale).toBe(false);
      // fresh 分支也要带偏好快照，不能只有 cached 分支带
      expect(caps.modelPreferences).toMatchObject({
        agentId: 'codex',
        hiddenModels: [],
        favoriteModels: [],
        modelOrder: [],
        revision: 0,
      });
      const reasoning = caps.models[0].options.find(
        (option: { role: string }) => option.role === 'reasoning'
      );
      expect(reasoning.values.map((value: { value: string }) => value.value)).toContain(
        'ultra'
      );

      // S8：偏好 GET 默认 revision=0；保存后能力目录按账号注入 hidden/favorite/order
      const prefsEmpty = await bundle.app.inject({
        method: 'GET',
        url: '/api/v1/code/model-preferences',
        headers: auth,
      });
      expect(prefsEmpty.statusCode).toBe(200);
      const codexEmpty = prefsEmpty
        .json()
        .data.items.find((item: { agentId: string }) => item.agentId === 'codex');
      expect(codexEmpty.revision).toBe(0);
      expect(codexEmpty.hiddenModels).toEqual([]);

      const savePrefs = await bundle.app.inject({
        method: 'PUT',
        url: '/api/v1/code/agents/codex/model-preferences',
        headers: auth,
        payload: {
          hiddenModels: ['gpt-other'],
          favoriteModels: ['gpt-sol'],
          modelOrder: ['gpt-sol', 'gpt-other'],
          expectedRevision: 0,
        },
      });
      expect(savePrefs.statusCode).toBe(200);
      expect(savePrefs.json().data.revision).toBe(1);

      const capsWithPrefs = await bundle.app.inject({
        method: 'GET',
        url: '/api/v1/code/agents/codex/capabilities',
        headers: auth,
      });
      expect(capsWithPrefs.statusCode).toBe(200);
      // 选择器内收藏/隐藏需要完整偏好快照与 revision，不能只靠模型上的布尔标记
      expect(capsWithPrefs.json().data.modelPreferences).toMatchObject({
        agentId: 'codex',
        hiddenModels: ['gpt-other'],
        favoriteModels: ['gpt-sol'],
        modelOrder: ['gpt-sol', 'gpt-other'],
        revision: 1,
      });
      const preferredModels = capsWithPrefs.json().data.models;
      expect(
        preferredModels.find((item: { id: string }) => item.id === 'gpt-sol')
          ?.favorite
      ).toBe(true);
      expect(
        preferredModels.find((item: { id: string }) => item.id === 'gpt-other')
          ?.hidden
      ).toBe(true);

      const staleConflict = await bundle.app.inject({
        method: 'PUT',
        url: '/api/v1/code/agents/codex/model-preferences',
        headers: auth,
        payload: {
          hiddenModels: [],
          favoriteModels: [],
          modelOrder: [],
          expectedRevision: 0,
        },
      });
      expect(staleConflict.statusCode).toBe(409);
      expect(staleConflict.json().error.code).toBe('CONFLICT');

      // 合法组合：落库为 JSONB 对象，响应转回数组
      const createRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/code/sessions',
        headers: auth,
        payload: {
          projectId: projectRows[0].id,
          agentId: 'codex',
          modelId: 'gpt-sol',
          modelOptions: [
            { id: 'reasoningEffort', value: 'ultra' },
            { id: 'speed', value: 'fast' },
          ],
        },
      });
      expect(createRes.statusCode).toBe(201);
      const session = createRes.json().data;
      expect(session.modelOptions).toEqual([
        { id: 'reasoningEffort', value: 'ultra' },
        { id: 'speed', value: 'fast' },
      ]);

      const stored = await bundle.dbContext.query<{ model_options: Record<string, unknown> }>(
        `SELECT model_options FROM code_sessions WHERE id = $1`,
        [session.id]
      );
      expect(stored[0].model_options).toEqual({
        reasoningEffort: 'ultra',
        speed: 'fast',
      });

      // 非法值：400，且原设置不变
      const invalidRes = await bundle.app.inject({
        method: 'PATCH',
        url: `/api/v1/code/sessions/${session.id}/settings`,
        headers: auth,
        payload: {
          modelId: 'gpt-sol',
          modelOptions: [{ id: 'reasoningEffort', value: 'turbo' }],
        },
      });
      expect(invalidRes.statusCode).toBe(400);
      expect(String(invalidRes.json().error?.userMessage ?? '')).toContain('档位');

      const afterInvalid = await bundle.dbContext.query<{ model_options: Record<string, unknown> }>(
        `SELECT model_options FROM code_sessions WHERE id = $1`,
        [session.id]
      );
      expect(afterInvalid[0].model_options).toEqual({
        reasoningEffort: 'ultra',
        speed: 'fast',
      });

      // 合法切换：下一条消息按新档位透传给运行时
      const patchRes = await bundle.app.inject({
        method: 'PATCH',
        url: `/api/v1/code/sessions/${session.id}/settings`,
        headers: auth,
        payload: {
          modelId: 'gpt-sol',
          modelOptions: [{ id: 'reasoningEffort', value: 'high' }],
        },
      });
      expect(patchRes.statusCode).toBe(200);
      expect(patchRes.json().data.modelOptions).toEqual([
        { id: 'reasoningEffort', value: 'high' },
      ]);

      const sendRes = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/sessions/${session.id}/messages`,
        headers: auth,
        payload: { content: '按新档位执行', clientMsgId: 's2-msg-1' },
      });
      expect(sendRes.statusCode).toBe(201);
      await waitFor(async () => {
        const res = await bundle.app.inject({
          method: 'GET',
          url: '/api/v1/code/sessions',
          headers: auth,
        });
        const row = res
          .json()
          .data.items.find((item: { id: string }) => item.id === session.id);
        return row?.status === 'idle' ? true : null;
      });
      expect(opens.length).toBeGreaterThan(0);
      const lastOptions = opens[opens.length - 1];
      expect(lastOptions.modelOptions).toEqual([
        { id: 'reasoningEffort', value: 'high' },
      ]);

      // 只改模型、不传 options：必须清空旧档位，不能被旧档位卡住 400
      const modelChangeRes = await bundle.app.inject({
        method: 'PATCH',
        url: `/api/v1/code/sessions/${session.id}/settings`,
        headers: auth,
        payload: { modelId: 'gpt-other' },
      });
      expect(modelChangeRes.statusCode).toBe(200);
      expect(modelChangeRes.json().data.modelOptions).toEqual([]);
      const cleared = await bundle.dbContext.query<{
        model_options: Record<string, unknown>;
      }>(
        `SELECT model_options FROM code_sessions WHERE id = $1`,
        [session.id]
      );
      expect(cleared[0].model_options).toEqual({});

      // 刷新失败（Worker 返回空目录 + reason）不能覆盖上次成功目录，必须标 stale
      capsMode = 'fail';
      const staleRes = await bundle.app.inject({
        method: 'GET',
        url: `/api/v1/code/agents/codex/capabilities?refresh=true&cwd=${encodeURIComponent(demoRepo)}`,
        headers: auth,
      });
      expect(staleRes.statusCode).toBe(200);
      const stale = staleRes.json().data;
      expect(stale.models.length).toBeGreaterThan(0);
      expect(stale.catalog?.stale).toBe(true);
    } finally {
      await workerRuntime?.stop();
      await bundle.app.close();
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  }, 30000);
});
