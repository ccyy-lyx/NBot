/**
 * S2/S5 工作流 GitHub 接口测试：
 * - 主人可检查更新，成功落库来源/版本/SHA/检查时间；
 * - Worker 失败/返回不完整时保留旧版本，只更新 last_checked_at/last_error；
 * - Worker 离线 409、家人 403；
 * - 本地源目录刷新标记为 local。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BUILTIN_WORKFLOW_SKILLS, ErrorCode } from '@nbot/shared';
import { createApp, type ServerBundle } from '../src/app.js';
import { AppError } from '../src/lib/errors.js';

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

  it('成功后再失败不会覆盖已启用的 GitHub 版本', async () => {
    const { bundle: app, ownerToken } = await setupApp();
    const isOnline = vi.spyOn(app.workerHub, 'isOnline').mockReturnValue(true);
    const rpc = vi
      .spyOn(app.workerHub, 'callWorkerRpc')
      .mockResolvedValue({
        state: SUCCESS_STATE,
        skills: [...BUILTIN_WORKFLOW_SKILLS],
      });

    const first = await app.app.inject({
      method: 'POST',
      url: '/api/v1/code/workflows/check-github',
      headers: OWNER_TOKEN_HEADER(ownerToken),
    });
    expect(first.statusCode).toBe(200);

    rpc.mockRejectedValue(new Error('网络超时（15 秒），已保留当前版本'));
    isOnline.mockReturnValue(true);
    const second = await app.app.inject({
      method: 'POST',
      url: '/api/v1/code/workflows/check-github',
      headers: OWNER_TOKEN_HEADER(ownerToken),
    });
    expect(second.statusCode).toBe(400);

    const after = await getWorkflow(app, ownerToken);
    expect(after.sourceKind).toBe('github');
    expect(after.bundleVersion).toBe(SUCCESS_STATE.bundleVersion);
    expect(after.upstreamRef).toBe('main@a5dd882');
    expect(after.lastError).toContain('网络超时');
  });

  it('Worker 返回缺失/非法 sourceKind 时按失败处理，不写假 builtin', async () => {
    const { bundle: app, ownerToken } = await setupApp();
    vi.spyOn(app.workerHub, 'isOnline').mockReturnValue(true);
    vi.spyOn(app.workerHub, 'callWorkerRpc').mockResolvedValue({
      state: { ...SUCCESS_STATE, sourceKind: undefined },
      skills: [...BUILTIN_WORKFLOW_SKILLS],
    });

    const res = await app.app.inject({
      method: 'POST',
      url: '/api/v1/code/workflows/check-github',
      headers: OWNER_TOKEN_HEADER(ownerToken),
    });
    expect(res.statusCode).toBe(502);
    expect(res.json().error.userMessage).toContain('不完整');

    const after = await getWorkflow(app, ownerToken);
    expect(after.sourceKind).toBe('builtin');
    expect(after.bundleVersion).not.toBe(SUCCESS_STATE.bundleVersion);
  });

  it('并发检查只放行一个，第二个返回 409', async () => {
    const { bundle: app, ownerToken } = await setupApp();
    vi.spyOn(app.workerHub, 'isOnline').mockReturnValue(true);

    let markStarted: () => void = () => undefined;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    let resolveRpc: (value: unknown) => void = () => undefined;
    const rpcPromise = new Promise<unknown>((resolve) => {
      resolveRpc = resolve;
    });
    vi.spyOn(app.workerHub, 'callWorkerRpc').mockImplementation(async () => {
      markStarted();
      return rpcPromise;
    });

    const first = app.app.inject({
      method: 'POST',
      url: '/api/v1/code/workflows/check-github',
      headers: OWNER_TOKEN_HEADER(ownerToken),
    });
    await started;
    const second = await app.app.inject({
      method: 'POST',
      url: '/api/v1/code/workflows/check-github',
      headers: OWNER_TOKEN_HEADER(ownerToken),
    });
    expect(second.statusCode).toBe(409);
    expect(second.json().error.userMessage).toContain('正在处理');

    // 检查进行中 GET 不做 Worker 同步，避免用旧状态覆盖
    const during = await getWorkflow(app, ownerToken);
    expect(during.sourceKind).toBe('builtin');

    resolveRpc({
      state: SUCCESS_STATE,
      skills: [...BUILTIN_WORKFLOW_SKILLS],
    });
    expect((await first).statusCode).toBe(200);
  });

  it('AppError 用人话 userMessage，英文/路径/堆栈错误回退固定提示', async () => {
    const { bundle: app, ownerToken } = await setupApp();
    vi.spyOn(app.workerHub, 'isOnline').mockReturnValue(true);
    const rpc = vi.spyOn(app.workerHub, 'callWorkerRpc');

    rpc.mockRejectedValue(
      new AppError({
        statusCode: 504,
        code: ErrorCode.INTERNAL_ERROR,
        message: 'Worker RPC timeout',
        userMessage: '主力电脑响应超时，请确认开发电脑在线后重试',
      })
    );
    const timeoutRes = await app.app.inject({
      method: 'POST',
      url: '/api/v1/code/workflows/check-github',
      headers: OWNER_TOKEN_HEADER(ownerToken),
    });
    expect(timeoutRes.statusCode).toBe(400);
    expect(timeoutRes.json().error.userMessage).toContain('主力电脑响应超时');

    rpc.mockRejectedValue(
      new Error("ENOENT: no such file or directory, open 'C:\\Users\\张三\\x'")
    );
    const leakyRes = await app.app.inject({
      method: 'POST',
      url: '/api/v1/code/workflows/check-github',
      headers: OWNER_TOKEN_HEADER(ownerToken),
    });
    expect(leakyRes.statusCode).toBe(400);
    const message = leakyRes.json().error.userMessage as string;
    expect(message).not.toContain('ENOENT');
    expect(message).not.toContain('C:\\Users');
    expect(message).toContain('已保留当前版本');
  });

  it('GET 在线时从 Worker 同步真实来源，离线/失败回退 DB', async () => {
    const { bundle: app, ownerToken } = await setupApp();
    vi.spyOn(app.workerHub, 'isOnline').mockReturnValue(true);
    vi.spyOn(app.workerHub, 'callWorkerRpc').mockImplementation(async (method) => {
      if (method === 'workflow.state') {
        return {
          state: { ...SUCCESS_STATE, sourceKind: 'cache' },
          skills: [...BUILTIN_WORKFLOW_SKILLS],
        };
      }
      throw new Error('unexpected method');
    });

    const synced = await getWorkflow(app, ownerToken);
    expect(synced.sourceKind).toBe('cache');
    expect(synced.upstreamRef).toBe('main@a5dd882');

    const rpc = vi.mocked(app.workerHub.callWorkerRpc);
    rpc.mockRejectedValue(new Error('state failed'));
    const fallback = await getWorkflow(app, ownerToken);
    expect(fallback.sourceKind).toBe('cache');
    expect(fallback.bundleVersion).toBe(SUCCESS_STATE.bundleVersion);
  });

  it('GET 同步对 Worker lastError 脱敏，不把绝对路径写回设置页', async () => {
    const { bundle: app, ownerToken } = await setupApp();
    vi.spyOn(app.workerHub, 'isOnline').mockReturnValue(true);
    vi.spyOn(app.workerHub, 'callWorkerRpc').mockResolvedValue({
      state: {
        ...SUCCESS_STATE,
        sourceKind: 'cache',
        lastError:
          "指定的工作流源目录不存在或无法访问：C:\\Users\\张三\\secret\\coding_flow",
      },
      skills: [...BUILTIN_WORKFLOW_SKILLS],
    });

    const dto = await getWorkflow(app, ownerToken);
    expect(dto.lastError).not.toContain('C:\\Users');
    expect(dto.lastError).not.toContain('张三');
    expect(dto.lastError).toContain('已保留当前版本');
  });

  it('check 成功但缺 upstreamRef 时按失败处理', async () => {
    const { bundle: app, ownerToken } = await setupApp();
    vi.spyOn(app.workerHub, 'isOnline').mockReturnValue(true);
    vi.spyOn(app.workerHub, 'callWorkerRpc').mockResolvedValue({
      state: { ...SUCCESS_STATE, upstreamRef: null },
      skills: [...BUILTIN_WORKFLOW_SKILLS],
    });

    const res = await app.app.inject({
      method: 'POST',
      url: '/api/v1/code/workflows/check-github',
      headers: OWNER_TOKEN_HEADER(ownerToken),
    });
    expect(res.statusCode).toBe(502);
    expect(res.json().error.userMessage).toContain('不完整');
  });

  it('本地刷新失败时错误也走脱敏，不直出源目录路径', async () => {
    const { bundle: app, ownerToken } = await setupApp();
    vi.spyOn(app.workerHub, 'isOnline').mockReturnValue(true);
    vi.spyOn(app.workerHub, 'callWorkerRpc').mockRejectedValue(
      new Error("ENOENT: no such file or directory, open 'C:\\Users\\张三\\x'")
    );

    const res = await app.app.inject({
      method: 'POST',
      url: '/api/v1/code/workflows/refresh',
      headers: OWNER_TOKEN_HEADER(ownerToken),
      payload: { sourcePath: '../AICodingWorkFlow/coding_flow' },
    });
    expect(res.statusCode).toBe(400);
    const message = res.json().error.userMessage as string;
    expect(message).not.toContain('ENOENT');
    expect(message).not.toContain('C:\\Users');
    expect(message).toContain('已保留当前版本');
  });

  it('回滚到内置成功，来源/上游/错误同步更新', async () => {
    const { bundle: app, ownerToken } = await setupApp();
    vi.spyOn(app.workerHub, 'isOnline').mockReturnValue(true);
    vi.spyOn(app.workerHub, 'callWorkerRpc').mockResolvedValue({
      state: {
        sourceKind: 'builtin',
        bundleVersion: 'cf-builtin-new',
        sourcePath: '/repo/packages/shared/builtin-coding-flow',
        upstreamRef: null,
        checkedAt: '2026-12-11T12:00:00.000Z',
        lastError: null,
      },
      skills: [...BUILTIN_WORKFLOW_SKILLS],
    });

    const res = await app.app.inject({
      method: 'POST',
      url: '/api/v1/code/workflows/use-builtin',
      headers: OWNER_TOKEN_HEADER(ownerToken),
    });
    expect(res.statusCode).toBe(200);
    const dto = res.json().data as Record<string, unknown>;
    expect(dto.sourceKind).toBe('builtin');
    expect(dto.upstreamRef).toBeNull();
    expect(dto.lastError).toBeNull();
    expect(dto.bundleVersion).toBe('cf-builtin-new');
  });

  it('回滚失败保留当前 GitHub 版本', async () => {
    const { bundle: app, ownerToken } = await setupApp();
    vi.spyOn(app.workerHub, 'isOnline').mockReturnValue(true);
    const rpc = vi.spyOn(app.workerHub, 'callWorkerRpc');
    rpc.mockResolvedValue({
      state: SUCCESS_STATE,
      skills: [...BUILTIN_WORKFLOW_SKILLS],
    });
    const checked = await app.app.inject({
      method: 'POST',
      url: '/api/v1/code/workflows/check-github',
      headers: OWNER_TOKEN_HEADER(ownerToken),
    });
    expect(checked.statusCode).toBe(200);

    rpc.mockRejectedValue(new Error('回滚随仓内置工作流失败'));
    const failed = await app.app.inject({
      method: 'POST',
      url: '/api/v1/code/workflows/use-builtin',
      headers: OWNER_TOKEN_HEADER(ownerToken),
    });
    expect(failed.statusCode).toBe(400);

    const after = await getWorkflow(app, ownerToken);
    expect(after.sourceKind).toBe('github');
    expect(after.bundleVersion).toBe(SUCCESS_STATE.bundleVersion);
  });

  it('回滚返回非 builtin 或离线时明确失败', async () => {
    const { bundle: app, ownerToken } = await setupApp();
    const online = vi.spyOn(app.workerHub, 'isOnline').mockReturnValue(true);
    vi.spyOn(app.workerHub, 'callWorkerRpc').mockResolvedValue({
      state: { ...SUCCESS_STATE, sourceKind: 'github' },
      skills: [...BUILTIN_WORKFLOW_SKILLS],
    });

    const wrongSource = await app.app.inject({
      method: 'POST',
      url: '/api/v1/code/workflows/use-builtin',
      headers: OWNER_TOKEN_HEADER(ownerToken),
    });
    expect(wrongSource.statusCode).toBe(502);
    expect(wrongSource.json().error.userMessage).toContain('不完整');

    online.mockReturnValue(false);
    const offline = await app.app.inject({
      method: 'POST',
      url: '/api/v1/code/workflows/use-builtin',
      headers: OWNER_TOKEN_HEADER(ownerToken),
    });
    expect(offline.statusCode).toBe(409);
    expect(offline.json().error.userMessage).toContain('离线');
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
