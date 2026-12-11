/**
 * S3/S6 工作流 GitHub 设置卡片测试：
 * - 展示 GitHub / 内置 / 本地来源与版本、SHA、上次检查、失败原因；
 * - 检查更新成功刷新版本，失败保留旧版本并显示人话原因；
 * - 检查中禁用按钮，防止重复点击；
 * - 本地源目录兜底入口保持可用。
 */
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { WORKFLOW_SKILL_IDS, type WorkflowBundleDto } from '@nbot/shared';
import { NotifyChannelCard } from '../src/components/NotifyChannelCard';
import { ApiClientError } from '../src/lib/api';

const mocks = vi.hoisted(() => ({
  listNotifyChannels: vi.fn(),
  getCodeWorkflows: vi.fn(),
  checkCodeWorkflowsGithub: vi.fn(),
  useBuiltinCodeWorkflows: vi.fn(),
  refreshCodeWorkflows: vi.fn(),
  upsertNotifyChannel: vi.fn(),
  deleteNotifyChannel: vi.fn(),
}));

vi.mock('../src/context/AuthContext', () => ({
  useAuth: () => ({ api: mocks }),
}));

const SKILLS = WORKFLOW_SKILL_IDS.map((id) => ({
  id,
  shortName: id,
  description: `${id} 测试描述`,
}));

const GITHUB_BUNDLE: WorkflowBundleDto = {
  sourcePath: '/tmp/nbot/workflows/coding_flow/cf-9679704bc3ba',
  sourceKind: 'github',
  bundleVersion: 'cf-9679704bc3ba',
  upstreamRef: 'main@a5dd882',
  lastCheckedAt: '2026-12-11T10:30:00.000Z',
  lastError: null,
  skills: SKILLS,
  refreshedAt: '2026-12-11T10:30:00.000Z',
};

const BUILTIN_BUNDLE: WorkflowBundleDto = {
  sourcePath: '/repo/packages/shared/builtin-coding-flow',
  sourceKind: 'builtin',
  bundleVersion: 'cf-builtin',
  upstreamRef: null,
  lastCheckedAt: null,
  lastError: null,
  skills: SKILLS,
  refreshedAt: '2026-12-11T09:00:00.000Z',
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.listNotifyChannels.mockResolvedValue({ items: [] });
  mocks.upsertNotifyChannel.mockResolvedValue({});
  mocks.deleteNotifyChannel.mockResolvedValue(undefined);
});

describe('S3/S6 工作流 GitHub 设置卡片', () => {
  it('展示 GitHub 来源、版本、SHA 与上次检查时间', async () => {
    mocks.getCodeWorkflows.mockResolvedValue(GITHUB_BUNDLE);
    render(<NotifyChannelCard />);

    expect(await screen.findByText('GitHub')).toBeTruthy();
    expect(screen.getByText('cf-9679704bc3ba')).toBeTruthy();
    expect(screen.getByText('main@a5dd882')).toBeTruthy();
    expect(screen.getByText(/共 10 项技能/)).toBeTruthy();
    expect(
      screen.getByRole('button', { name: /从 GitHub 检查更新/ })
    ).toBeTruthy();
    expect(screen.getByLabelText('本地 coding_flow 源目录')).toBeTruthy();
  });

  it('检查更新成功刷新版本并显示成功提示', async () => {
    const user = userEvent.setup();
    mocks.getCodeWorkflows.mockResolvedValue(GITHUB_BUNDLE);
    mocks.checkCodeWorkflowsGithub.mockResolvedValue({
      ...GITHUB_BUNDLE,
      bundleVersion: 'cf-new00000001',
      upstreamRef: 'main@b1c2d3e',
      lastCheckedAt: '2026-12-11T11:00:00.000Z',
    });
    render(<NotifyChannelCard />);

    const button = await screen.findByRole('button', {
      name: /从 GitHub 检查更新/,
    });
    await user.click(button);

    expect(
      await screen.findByText(/已从 GitHub 检查并启用/)
    ).toBeTruthy();
    expect(screen.getByText('cf-new00000001')).toBeTruthy();
    expect(screen.getByText('main@b1c2d3e')).toBeTruthy();
    expect(mocks.checkCodeWorkflowsGithub).toHaveBeenCalledTimes(1);
  });

  it('检查中禁用按钮，防止重复点击', async () => {
    const user = userEvent.setup();
    let resolveCheck: (value: WorkflowBundleDto) => void = () => undefined;
    const pending = new Promise<WorkflowBundleDto>((resolve) => {
      resolveCheck = resolve;
    });
    mocks.getCodeWorkflows.mockResolvedValue(GITHUB_BUNDLE);
    mocks.checkCodeWorkflowsGithub.mockReturnValue(pending);
    render(<NotifyChannelCard />);

    const button = await screen.findByRole('button', {
      name: /从 GitHub 检查更新/,
    });
    await user.click(button);

    const busyButton = screen.getByRole('button', { name: /正在检查/ });
    expect(busyButton).toBeDisabled();
    expect(
      screen.getByRole('button', { name: /查看注入内容/ })
    ).toBeDisabled();
    expect(
      screen.getByRole('button', { name: /回滚到内置/ })
    ).toBeDisabled();
    await user.click(busyButton);
    expect(mocks.checkCodeWorkflowsGithub).toHaveBeenCalledTimes(1);

    resolveCheck({ ...GITHUB_BUNDLE, bundleVersion: 'cf-after-check' });
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: /从 GitHub 检查更新/ })
      ).not.toBeDisabled()
    );
  });

  it('重复检查同一版本显示已是最新', async () => {
    const user = userEvent.setup();
    mocks.getCodeWorkflows.mockResolvedValue(GITHUB_BUNDLE);
    mocks.checkCodeWorkflowsGithub.mockResolvedValue(GITHUB_BUNDLE);
    render(<NotifyChannelCard />);

    await screen.findByText('cf-9679704bc3ba');
    await user.click(
      screen.getByRole('button', { name: /从 GitHub 检查更新/ })
    );

    expect(
      await screen.findByText(/已是最新（main@a5dd882）/)
    ).toBeTruthy();
    expect(screen.getByText('cf-9679704bc3ba')).toBeTruthy();
  });

  it('展示本机缓存来源与 SHA，且不覆盖本地输入框', async () => {
    mocks.getCodeWorkflows.mockResolvedValue({
      ...GITHUB_BUNDLE,
      sourceKind: 'cache',
      sourcePath: 'C:/Users/me/.nbot/workflows/coding_flow/cf-9679704bc3ba',
    });
    render(<NotifyChannelCard />);
    expect(await screen.findByText('本机缓存')).toBeTruthy();
    expect(screen.getByText('main@a5dd882')).toBeTruthy();
    expect(
      (screen.getByLabelText('本地 coding_flow 源目录') as HTMLInputElement)
        .value
    ).toBe('../AICodingWorkFlow/coding_flow');
  });

  it('展示本地源目录来源并回填本地路径', async () => {
    mocks.getCodeWorkflows.mockResolvedValue({
      ...GITHUB_BUNDLE,
      sourceKind: 'local',
      sourcePath: '../AICodingWorkFlow/coding_flow',
      upstreamRef: null,
    });
    render(<NotifyChannelCard />);
    expect(await screen.findByText('本地源目录')).toBeTruthy();
    expect(
      (screen.getByLabelText('本地 coding_flow 源目录') as HTMLInputElement)
        .value
    ).toBe('../AICodingWorkFlow/coding_flow');
  });

  it('回滚到内置成功并禁用回滚按钮', async () => {
    const user = userEvent.setup();
    mocks.getCodeWorkflows.mockResolvedValue(GITHUB_BUNDLE);
    mocks.useBuiltinCodeWorkflows.mockResolvedValue(BUILTIN_BUNDLE);
    render(<NotifyChannelCard />);

    await screen.findByText('cf-9679704bc3ba');
    const rollback = screen.getByRole('button', { name: /回滚到内置/ });
    expect(rollback).not.toBeDisabled();
    await user.click(rollback);

    expect(await screen.findByText(/已回滚到随仓内置/)).toBeTruthy();
    expect(screen.getByText('随仓内置')).toBeTruthy();
    expect(
      screen.getByRole('button', { name: /回滚到内置/ })
    ).toBeDisabled();
  });

  it('内置状态默认禁用回滚按钮', async () => {
    mocks.getCodeWorkflows.mockResolvedValue(BUILTIN_BUNDLE);
    render(<NotifyChannelCard />);
    expect(await screen.findByText('随仓内置')).toBeTruthy();
    expect(
      screen.getByRole('button', { name: /回滚到内置/ })
    ).toBeDisabled();
  });

  it('回滚失败保留 GitHub 版本并显示原因', async () => {
    const user = userEvent.setup();
    mocks.getCodeWorkflows.mockResolvedValue(GITHUB_BUNDLE);
    mocks.useBuiltinCodeWorkflows.mockRejectedValue(
      new ApiClientError(400, {
        code: 'VALIDATION_ERROR',
        message: 'rollback failed',
        userMessage: '回滚随仓内置工作流失败，已保留当前版本',
      })
    );
    render(<NotifyChannelCard />);

    await screen.findByText('cf-9679704bc3ba');
    await user.click(screen.getByRole('button', { name: /回滚到内置/ }));

    expect(
      await screen.findByText(/回滚随仓内置工作流失败/)
    ).toBeTruthy();
    expect(screen.getByText('cf-9679704bc3ba')).toBeTruthy();
    expect(screen.getByText('GitHub')).toBeTruthy();
  });

  it('检查失败保留旧版本并显示人话原因', async () => {
    const user = userEvent.setup();
    mocks.getCodeWorkflows.mockResolvedValue(GITHUB_BUNDLE);
    mocks.checkCodeWorkflowsGithub.mockRejectedValue(
      new ApiClientError(400, {
        code: 'VALIDATION_ERROR',
        message: 'upstream failed',
        userMessage: '网络超时（15 秒），已保留当前版本',
      })
    );
    render(<NotifyChannelCard />);

    await screen.findByText('cf-9679704bc3ba');
    await user.click(
      screen.getByRole('button', { name: /从 GitHub 检查更新/ })
    );

    expect(await screen.findByText(/网络超时/)).toBeTruthy();
    expect(screen.getByText('cf-9679704bc3ba')).toBeTruthy();
  });

  it('检查失败后重新读取 DTO，更新时间与错误不留在旧值', async () => {
    const user = userEvent.setup();
    mocks.getCodeWorkflows
      .mockResolvedValueOnce(GITHUB_BUNDLE)
      .mockResolvedValueOnce({
        ...GITHUB_BUNDLE,
        bundleVersion: 'cf-after-failed-check',
        lastCheckedAt: '2026-12-11T11:00:00.000Z',
        lastError: '网络超时（15 秒），已保留当前版本',
      });
    mocks.checkCodeWorkflowsGithub.mockRejectedValue(
      new ApiClientError(400, {
        code: 'VALIDATION_ERROR',
        message: 'timeout',
        userMessage: '网络超时（15 秒），已保留当前版本',
      })
    );
    render(<NotifyChannelCard />);

    await screen.findByText('cf-9679704bc3ba');
    await user.click(
      screen.getByRole('button', { name: /从 GitHub 检查更新/ })
    );

    expect(await screen.findByText('cf-after-failed-check')).toBeTruthy();
    expect(screen.getByText(/网络超时/)).toBeTruthy();
  });

  it('内置空态显示尚未检查，且不把内置路径写进本地输入框', async () => {
    mocks.getCodeWorkflows.mockResolvedValue(BUILTIN_BUNDLE);
    render(<NotifyChannelCard />);

    expect(await screen.findByText('随仓内置')).toBeTruthy();
    expect(screen.getByText('cf-builtin')).toBeTruthy();
    expect(screen.getAllByText('尚未检查').length).toBeGreaterThan(0);
    expect(screen.getByText('—')).toBeTruthy();
    expect(
      (screen.getByLabelText('本地 coding_flow 源目录') as HTMLInputElement)
        .value
    ).toBe('../AICodingWorkFlow/coding_flow');
  });

  it('服务端 lastError 直接展示为红色原因', async () => {
    mocks.getCodeWorkflows.mockResolvedValue({
      ...GITHUB_BUNDLE,
      lastError: '上游缺少 1 个必备核心文件（wf-plan/SKILL.md）',
    });
    render(<NotifyChannelCard />);

    expect(
      await screen.findByText(/上游缺少 1 个必备核心文件/)
    ).toBeTruthy();
    expect(screen.getByText('cf-9679704bc3ba')).toBeTruthy();
  });
});
