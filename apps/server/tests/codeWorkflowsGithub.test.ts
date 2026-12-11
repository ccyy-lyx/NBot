/**
 * S2/S5 工作流 GitHub 接口测试：
 * - 主人可检查更新，成功落库来源/版本/SHA/检查时间；
 * - Worker 失败/返回不完整时保留旧版本，只更新 last_checked_at/last_error；
 * - Worker 离线 409、家人 403；
 * - 本地源目录刷新标记为 local。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BUILTIN_WORKFLOW_SKILLS } from '@nbot/shared';
import { createApp, type ServerBundle } from '../src/app.js';

const OWNER_TOKEN_HEADER = (token: string) => ({
  authorization: `Bearer ${token}`,
});

const SUCCESS_STATE = {
  sourceKind: 'github',
  bundleVersion: 'cf-9679704bc3ba',
  sourcePath: '/tmp/nbot/workflows/coding_flow/cf-9679704bc3ba',
  upstreamRef: 'main@a5dd882',
  checkedAt: '2026-12-11T10:30:00.000Z',
  lastError: null,
};

let bundle: ServerBundle | null = null;

afterEach(async () => {
  vi.restoreAllMocks();
  if (bundle) {
    await bundle.close();
    bundle = null;
  }
});

async function setupApp(): Promise<{ bundle: ServerBundle; ownerToken: string }> {
  const appBundle = await createApp({
    databaseUrl: 'pglite://memory',
    logger: false,
    masterKey: 'nbot-gh-test-master-key-32bytes!!',
    jwtSecret: 'nbot-gh-test-jwt-secret-32bytes!!',
    workerToken: 'nbot-gh-test-worker-token-2026!',
  });
  bundle = appBundle;
  const owner = await appBundle.app.inject({
    method: 'POST',
    url: '/api/v1/auth/setup-owner',
    payload: {
      username: 'owner_gh',
      displayName: '主人',
      password: 'Password#2026',
    },
  });
  expect(owner.statusCode).toBe(201);
  return {
    bundle: appBundle,
    ownerToken: owner.json().data.accessToken as string,
  };
}

async function getWorkflow(
  app: ServerBundle,
  token: string
): Promise<Record<string, unknown>> {
  const res = await app.app.inject({
    method: 'GET',
    url: '/api/v1/code/workflows',
    headers: OWNER_TOKEN_HEADER(token),
  });
  expect(res.statusCode).toBe(200);
  return res.json().data as Record<string, unknown>;
}

describe('S2/S5 工作流 GitHub 接口', () => {
  it('成功检查更新后落库来源/版本/SHA/检查时间，旧字段保持', async () => {
    const { bundle: app, ownerToken } = await setupApp();
    const initial = await getWorkflow(app, ownerToken);
    expect(initial.sourceKind).toBe('builtin');
    expect(initial.upstreamRef).toBeNull();
    expect(initial.lastCheckedAt).toBeNull();
    expect(initial.lastError).toBeNull();

    vi.spyOn(app.workerHub, 'isOnline').mockReturnValue(true);
    vi.spyOn(app.workerHub, 'callWorkerRpc').mockResolvedValue({
      state: SUCCESS_STATE,
      skills: [...BUILTIN_WORKFLOW_SKILLS],
    });

    const res = await app.app.inject({
      method: 'POST',
      url: '/api/v1/code/workflows/check-github',
      headers: OWNER_TOKEN_HEADER(ownerToken),
    });
    expect(res.statusCode).toBe(200);
    const dto = res.json().data as Record<string, unknown>;
    expect(dto.sourceKind).toBe('github');
    expect(dto.upstreamRef).toBe('main@a5dd882');
    expect(dto.bundleVersion).toBe(SUCCESS_STATE.bundleVersion);
    expect(dto.lastCheckedAt).toBe(SUCCESS_STATE.checkedAt);
    expect(dto.lastError).toBeNull();
    expect(dto.skills).toHaveLength(10);

    const after = await getWorkflow(app, ownerToken);
    expect(after.sourceKind).toBe('github');
    expect(after.upstreamRef).toBe('main@a5dd882');
    expect(after.bundleVersion).toBe(SUCCESS_STATE.bundleVersion);
  });

  it('Worker 失败时保留旧版本，只更新检查时间与失败原因', async () => {
    const { bundle: app, ownerToken } = await setupApp();
    const initial = await getWorkflow(app, ownerToken);
    const initialRefreshedAt = initial.refreshedAt as string;

    vi.spyOn(app.workerHub, 'isOnline').mockReturnValue(true);
    vi.spyOn(app.workerHub, 'callWorkerRpc').mockRejectedValue(
      new Error('网络超时（15 秒），已保留当前版本')
    );

    const res = await app.app.inject({
      method: 'POST',
      url: '/api/v1/code/workflows/check-github',
      headers: OWNER_TOKEN_HEADER(ownerToken),
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.userMessage).toContain('网络超时');

    const after = await getWorkflow(app, ownerToken);
    expect(after.sourceKind).toBe('builtin');
    expect(after.bundleVersion).toBe(initial.bundleVersion);
    expect(after.upstreamRef).toBeNull();
    expect(after.lastError).toContain('网络超时');
    expect(after.lastCheckedAt).toBeTruthy();
    expect(new Date(after.refreshedAt as string).toISOString()).toBe(
      new Date(initialRefreshedAt).toISOString()
    );
  });

  it('Worker 返回状态不完整时返回 502 并保留旧版本', async () => {
    const { bundle: app, ownerToken } = await setupApp();
    vi.spyOn(app.workerHub, 'isOnline').mockReturnValue(true);
    vi.spyOn(app.workerHub, 'callWorkerRpc').mockResolvedValue({});

    const res = await app.app.inject({
      method: 'POST',
      url: '/api/v1/code/workflows/check-github',
      headers: OWNER_TOKEN_HEADER(ownerToken),
    });
    expect(res.statusCode).toBe(502);
    expect(res.json().error.userMessage).toContain('不完整');

    const after = await getWorkflow(app, ownerToken);
    expect(after.sourceKind).toBe('builtin');
    expect(after.lastError).toContain('不完整');
  });

  it('Worker 离线返回 409，不写假状态', async () => {
    const { bundle: app, ownerToken } = await setupApp();
    vi.spyOn(app.workerHub, 'isOnline').mockReturnValue(false);

    const res = await app.app.inject({
      method: 'POST',
      url: '/api/v1/code/workflows/check-github',
      headers: OWNER_TOKEN_HEADER(ownerToken),
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.userMessage).toContain('离线');
  });

  it('家人调用检查更新返回 403', async () => {
    const { bundle: app, ownerToken } = await setupApp();
    const invite = await app.app.inject({
      method: 'POST',
      url: '/api/v1/family/invites',
      headers: OWNER_TOKEN_HEADER(ownerToken),
      payload: { expiresHours: 24, maxUses: 1 },
    });
    expect(invite.statusCode).toBe(201);
    const join = await app.app.inject({
      method: 'POST',
      url: '/api/v1/auth/join-invite',
      payload: {
        inviteCode: invite.json().data.code as string,
        displayName: '家人',
        username: 'family_gh',
        password: 'FamilyPass#2026',
        deviceType: 'android',
      },
    });
    expect(join.statusCode).toBe(201);
    const familyToken = join.json().data.accessToken as string;

    const res = await app.app.inject({
      method: 'POST',
      url: '/api/v1/code/workflows/check-github',
      headers: OWNER_TOKEN_HEADER(familyToken),
    });
    expect(res.statusCode).toBe(403);
  });

  it('本地源目录刷新成功后标记 sourceKind=local 并清空上游/错误', async () => {
    const { bundle: app, ownerToken } = await setupApp();
    vi.spyOn(app.workerHub, 'isOnline').mockReturnValue(true);
    vi.spyOn(app.workerHub, 'callWorkerRpc').mockResolvedValue({
      sourcePath: '../AICodingWorkFlow/coding_flow',
      bundleVersion: 'cf-local123',
      skills: [...BUILTIN_WORKFLOW_SKILLS],
    });

    const res = await app.app.inject({
      method: 'POST',
      url: '/api/v1/code/workflows/refresh',
      headers: OWNER_TOKEN_HEADER(ownerToken),
      payload: { sourcePath: '../AICodingWorkFlow/coding_flow' },
    });
    expect(res.statusCode).toBe(200);
    const dto = res.json().data as Record<string, unknown>;
    expect(dto.sourceKind).toBe('local');
    expect(dto.bundleVersion).toBe('cf-local123');
    expect(dto.upstreamRef).toBeNull();
    expect(dto.lastError).toBeNull();
    expect(dto.lastCheckedAt).toBeTruthy();
  });
});
