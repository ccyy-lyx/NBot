/**
 * S2 工作流项目升级接口测试：
 * - 主人可预览/执行，家人 403，Worker 离线 409；
 * - 预览只读、不写清单；执行成功写回版本与文件哈希；
 * - 预览后 bundle 变化/Worker 返回版本变化码均 409，不写库；
 * - 同一项目并发执行只有一个能进入 Worker；
 * - 旧 inject-workflow 接口兼容，并顺带记录本次复制文件清单。
 */
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WorkflowUpgradeReport } from '@nbot/shared';
import { createApp, type ServerBundle } from '../src/app.js';

const OWNER_TOKEN_HEADER = (token: string) => ({
  authorization: `Bearer ${token}`,
});

const PREVIEW_REPORT: WorkflowUpgradeReport = {
  bundleVersion: 'cf-new-version',
  hasManifest: true,
  files: [
    { path: 'AGENTS.md', category: 'update' },
    { path: '.agents/skills/wf-plan/SKILL.md', category: 'latest' },
    { path: '.agents/skills/wf-new/SKILL.md', category: 'add' },
    { path: '.agents/skills/wf-user/SKILL.md', category: 'modified' },
    { path: '.agents/skills/wf-old/SKILL.md', category: 'removed' },
  ],
  counts: {
    add: 1,
    update: 1,
    latest: 1,
    modified: 1,
    unmanaged: 0,
    removed: 1,
    failed: 0,
  },
  manifest: {
    'AGENTS.md': 'a'.repeat(64),
    '.agents/skills/wf-plan/SKILL.md': 'b'.repeat(64),
  },
};

const APPLY_REPORT: WorkflowUpgradeReport = {
  ...PREVIEW_REPORT,
  manifest: {
    'AGENTS.md': 'c'.repeat(64),
    '.agents/skills/wf-plan/SKILL.md': 'd'.repeat(64),
    '.agents/skills/wf-new/SKILL.md': 'e'.repeat(64),
  },
};

let bundle: ServerBundle | null = null;

afterEach(async () => {
  vi.restoreAllMocks();
  if (bundle) {
    await bundle.close();
    bundle = null;
  }
});

async function setupApp(): Promise<{
  bundle: ServerBundle;
  ownerToken: string;
  projectId: string;
}> {
  const appBundle = await createApp({
    databaseUrl: 'pglite://memory',
    logger: false,
    masterKey: 'nbot-upgrade-test-master-key-32bytes!',
    jwtSecret: 'nbot-upgrade-test-jwt-secret-32bytes!!',
    workerToken: 'nbot-upgrade-test-worker-token-2026!',
  });
  bundle = appBundle;
  const owner = await appBundle.app.inject({
    method: 'POST',
    url: '/api/v1/auth/setup-owner',
    payload: {
      username: 'owner_upgrade',
      displayName: '主人',
      password: 'Password#2026',
    },
  });
  expect(owner.statusCode).toBe(201);

  const workerNodeId = randomUUID();
  await appBundle.dbContext.query(
    `INSERT INTO worker_nodes (id, node_key, hostname, platform, online)
     VALUES ($1, $2, $3, $4, true)`,
    [workerNodeId, `upgrade-node-${workerNodeId}`, 'test-host', 'win32']
  );
  const projectId = randomUUID();
  await appBundle.dbContext.query(
    `INSERT INTO authorized_projects (id, worker_node_id, name, abs_path)
     VALUES ($1, $2, $3, $4)`,
    [projectId, workerNodeId, 'demo-repo', 'D:/works/demo-repo']
  );

  return {
    bundle: appBundle,
    ownerToken: owner.json().data.accessToken as string,
    projectId,
  };
}

async function familyToken(
  app: ServerBundle,
  ownerToken: string
): Promise<string> {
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
      username: `family_upgrade_${randomUUID().slice(0, 8)}`,
      password: 'FamilyPass#2026',
      deviceType: 'android',
    },
  });
  expect(join.statusCode).toBe(201);
  return join.json().data.accessToken as string;
}

async function injectionRows(
  app: ServerBundle,
  projectId: string
): Promise<
  Array<{
    bundle_version: string;
    manifest_json: Record<string, string>;
    created_by: string | null;
  }>
> {
  return app.dbContext.query(
    `SELECT bundle_version, manifest_json, created_by
       FROM code_workflow_injections
      WHERE project_id = $1`,
    [projectId]
  );
}

describe('S2 工作流项目升级接口', () => {
  it('预览只读：不写清单，家人 403，离线 409', async () => {
    const { bundle: app, ownerToken, projectId } = await setupApp();
    const isOnline = vi.spyOn(app.workerHub, 'isOnline').mockReturnValue(true);
    const rpc = vi
      .spyOn(app.workerHub, 'callWorkerRpc')
      .mockResolvedValue(PREVIEW_REPORT);

    const preview = await app.app.inject({
      method: 'POST',
      url: `/api/v1/code/projects/${projectId}/workflow-upgrade/preview`,
      headers: OWNER_TOKEN_HEADER(ownerToken),
    });
    expect(preview.statusCode).toBe(200);
    expect(preview.json().data).toMatchObject({
      bundleVersion: 'cf-new-version',
      hasManifest: true,
      counts: PREVIEW_REPORT.counts,
    });
    expect(rpc).toHaveBeenCalledWith(
      'workflow.upgrade_preview',
      { targetDir: 'D:/works/demo-repo', previousManifest: {} },
      15000
    );
    expect(await injectionRows(app, projectId)).toHaveLength(0);

    const family = await familyToken(app, ownerToken);
    const forbidden = await app.app.inject({
      method: 'POST',
      url: `/api/v1/code/projects/${projectId}/workflow-upgrade/preview`,
      headers: OWNER_TOKEN_HEADER(family),
    });
    expect(forbidden.statusCode).toBe(403);

    isOnline.mockReturnValue(false);
    const offline = await app.app.inject({
      method: 'POST',
      url: `/api/v1/code/projects/${projectId}/workflow-upgrade/preview`,
      headers: OWNER_TOKEN_HEADER(ownerToken),
    });
    expect(offline.statusCode).toBe(409);
    expect(offline.json().error.userMessage).toContain('这台电脑当前离线，请先打开并登录 NBot');
    expect(await injectionRows(app, projectId)).toHaveLength(0);
  });

  it('清单中的穿越路径与非法哈希不会传给 Worker', async () => {
    const { bundle: app, ownerToken, projectId } = await setupApp();
    await app.dbContext.query(
      `INSERT INTO code_workflow_injections
         (project_id, bundle_version, manifest_json)
       VALUES ($1, $2, $3::jsonb)`,
      [
        projectId,
        'cf-old-version',
        JSON.stringify({
          '../evil.md': 'a'.repeat(64),
          'AGENTS.md': 'not-a-hash',
          '.agents/skills/wf-plan/SKILL.md': 'b'.repeat(64),
        }),
      ]
    );
    vi.spyOn(app.workerHub, 'isOnline').mockReturnValue(true);
    const rpc = vi
      .spyOn(app.workerHub, 'callWorkerRpc')
      .mockResolvedValue(PREVIEW_REPORT);

    const res = await app.app.inject({
      method: 'POST',
      url: `/api/v1/code/projects/${projectId}/workflow-upgrade/preview`,
      headers: OWNER_TOKEN_HEADER(ownerToken),
    });
    expect(res.statusCode).toBe(200);
    expect(rpc).toHaveBeenCalledWith(
      'workflow.upgrade_preview',
      {
        targetDir: 'D:/works/demo-repo',
        previousManifest: {
          '.agents/skills/wf-plan/SKILL.md': 'b'.repeat(64),
        },
      },
      15000
    );
  });

  it('预览会携带上次清单；执行成功后写回版本与文件哈希', async () => {
    const { bundle: app, ownerToken, projectId } = await setupApp();
    await app.dbContext.query(
      `INSERT INTO code_workflow_injections
         (project_id, bundle_version, manifest_json)
       VALUES ($1, $2, $3::jsonb)`,
      [
        projectId,
        'cf-old-version',
        JSON.stringify({ 'AGENTS.md': 'f'.repeat(64) }),
      ]
    );
    vi.spyOn(app.workerHub, 'isOnline').mockReturnValue(true);
    const rpc = vi
      .spyOn(app.workerHub, 'callWorkerRpc')
      .mockImplementation(async (method) => {
        if (method === 'workflow.state') {
          return { state: { bundleVersion: 'cf-new-version' } };
        }
        return method === 'workflow.upgrade' ? APPLY_REPORT : PREVIEW_REPORT;
      });

    const preview = await app.app.inject({
      method: 'POST',
      url: `/api/v1/code/projects/${projectId}/workflow-upgrade/preview`,
      headers: OWNER_TOKEN_HEADER(ownerToken),
    });
    expect(preview.statusCode).toBe(200);
    expect(rpc).toHaveBeenCalledWith(
      'workflow.upgrade_preview',
      {
        targetDir: 'D:/works/demo-repo',
        previousManifest: { 'AGENTS.md': 'f'.repeat(64) },
      },
      15000
    );

    const apply = await app.app.inject({
      method: 'POST',
      url: `/api/v1/code/projects/${projectId}/workflow-upgrade`,
      headers: OWNER_TOKEN_HEADER(ownerToken),
      payload: {
        confirmed: true,
        expectedBundleVersion: 'cf-new-version',
      },
    });
    expect(apply.statusCode).toBe(200);
    expect(apply.json().data.manifest).toEqual(APPLY_REPORT.manifest);
    expect(rpc).toHaveBeenCalledWith(
      'workflow.upgrade',
      {
        targetDir: 'D:/works/demo-repo',
        previousManifest: { 'AGENTS.md': 'f'.repeat(64) },
        expectedBundleVersion: 'cf-new-version',
      },
      30000
    );

    const rows = await injectionRows(app, projectId);
    expect(rows).toHaveLength(1);
    expect(rows[0].bundle_version).toBe('cf-new-version');
    expect(rows[0].manifest_json).toEqual(APPLY_REPORT.manifest);
    expect(rows[0].created_by).toBeTruthy();
  });

  it('预览后版本变化返回 409，且不调用执行、不写清单', async () => {
    const { bundle: app, ownerToken, projectId } = await setupApp();
    vi.spyOn(app.workerHub, 'isOnline').mockReturnValue(true);
    const rpc = vi
      .spyOn(app.workerHub, 'callWorkerRpc')
      .mockImplementation(async (method) => {
        if (method === 'workflow.state') {
          return { state: { bundleVersion: 'cf-other-version' } };
        }
        return APPLY_REPORT;
      });

    const res = await app.app.inject({
      method: 'POST',
      url: `/api/v1/code/projects/${projectId}/workflow-upgrade`,
      headers: OWNER_TOKEN_HEADER(ownerToken),
      payload: {
        confirmed: true,
        expectedBundleVersion: 'cf-new-version',
      },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.userMessage).toContain('重新预览');
    expect(
      rpc.mock.calls.some(([method]) => method === 'workflow.upgrade')
    ).toBe(false);
    expect(await injectionRows(app, projectId)).toHaveLength(0);
  });

  it('Worker 执行时发现版本变化同样 409，且不写清单', async () => {
    const { bundle: app, ownerToken, projectId } = await setupApp();
    vi.spyOn(app.workerHub, 'isOnline').mockReturnValue(true);
    vi.spyOn(app.workerHub, 'callWorkerRpc').mockImplementation(
      async (method) => {
        if (method === 'workflow.state') {
          return { state: { bundleVersion: 'cf-new-version' } };
        }
        throw new Error(
          'WORKFLOW_UPGRADE_VERSION_CHANGED|工作流已更新，请重新预览'
        );
      }
    );

    const res = await app.app.inject({
      method: 'POST',
      url: `/api/v1/code/projects/${projectId}/workflow-upgrade`,
      headers: OWNER_TOKEN_HEADER(ownerToken),
      payload: {
        confirmed: true,
        expectedBundleVersion: 'cf-new-version',
      },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.userMessage).toBe('工作流已更新，请重新预览');
    expect(await injectionRows(app, projectId)).toHaveLength(0);
  });

  it('同一项目并发执行只允许一个进入 Worker', async () => {
    const { bundle: app, ownerToken, projectId } = await setupApp();
    vi.spyOn(app.workerHub, 'isOnline').mockReturnValue(true);

    let releaseUpgrade: (report: WorkflowUpgradeReport) => void = () => {};
    let markUpgradeStarted: () => void = () => {};
    const upgradeStarted = new Promise<void>((resolve) => {
      markUpgradeStarted = resolve;
    });
    const pendingUpgrade = new Promise<WorkflowUpgradeReport>((resolve) => {
      releaseUpgrade = resolve;
    });
    vi.spyOn(app.workerHub, 'callWorkerRpc').mockImplementation(
      async (method) => {
        if (method === 'workflow.state') {
          return { state: { bundleVersion: 'cf-new-version' } };
        }
        if (method === 'workflow.upgrade') {
          markUpgradeStarted();
          return pendingUpgrade;
        }
        return APPLY_REPORT;
      }
    );

    const payload = {
      confirmed: true,
      expectedBundleVersion: 'cf-new-version',
    };
    const first = app.app.inject({
      method: 'POST',
      url: `/api/v1/code/projects/${projectId}/workflow-upgrade`,
      headers: OWNER_TOKEN_HEADER(ownerToken),
      payload,
    });
    await upgradeStarted;

    const second = await app.app.inject({
      method: 'POST',
      url: `/api/v1/code/projects/${projectId}/workflow-upgrade`,
      headers: OWNER_TOKEN_HEADER(ownerToken),
      payload,
    });
    expect(second.statusCode).toBe(409);
    expect(second.json().error.userMessage).toContain('正在升级工作流');

    releaseUpgrade(APPLY_REPORT);
    const firstRes = await first;
    expect(firstRes.statusCode).toBe(200);
    expect(await injectionRows(app, projectId)).toHaveLength(1);
  });

  it('旧 inject-workflow 兼容，并合并记录本次复制文件清单', async () => {
    const { bundle: app, ownerToken, projectId } = await setupApp();
    await app.dbContext.query(
      `INSERT INTO code_workflow_injections
         (project_id, bundle_version, manifest_json)
       VALUES ($1, $2, $3::jsonb)`,
      [
        projectId,
        'cf-old-version',
        JSON.stringify({ '.agents/skills/wf-plan/SKILL.md': '9'.repeat(64) }),
      ]
    );
    vi.spyOn(app.workerHub, 'isOnline').mockReturnValue(true);
    const rpc = vi.spyOn(app.workerHub, 'callWorkerRpc').mockResolvedValue({
      copiedFiles: ['AGENTS.md'],
      skippedExistingFiles: ['.agents/skills/wf-plan/SKILL.md'],
      manifest: { 'AGENTS.md': '8'.repeat(64) },
      bundleVersion: 'cf-old-version',
    });

    const res = await app.app.inject({
      method: 'POST',
      url: `/api/v1/code/projects/${projectId}/inject-workflow`,
      headers: OWNER_TOKEN_HEADER(ownerToken),
      payload: { confirmed: true },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.copiedFiles).toEqual(['AGENTS.md']);
    expect(rpc).toHaveBeenCalledWith('workflow.inject', {
      targetDir: 'D:/works/demo-repo',
      confirmed: true,
    });

    const rows = await injectionRows(app, projectId);
    expect(rows).toHaveLength(1);
    expect(rows[0].manifest_json).toEqual({
      '.agents/skills/wf-plan/SKILL.md': '9'.repeat(64),
      'AGENTS.md': '8'.repeat(64),
    });
  });

  it('执行缺少 confirmed=true 返回 400，不写清单', async () => {
    const { bundle: app, ownerToken, projectId } = await setupApp();
    vi.spyOn(app.workerHub, 'isOnline').mockReturnValue(true);
    const res = await app.app.inject({
      method: 'POST',
      url: `/api/v1/code/projects/${projectId}/workflow-upgrade`,
      headers: OWNER_TOKEN_HEADER(ownerToken),
      payload: { expectedBundleVersion: 'cf-new-version' },
    });
    expect(res.statusCode).toBe(400);
    expect(await injectionRows(app, projectId)).toHaveLength(0);
  });
});
