import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type {
  CodeAgentCapabilitiesDto,
  CodeModelPreferencesDto,
  CodeSessionDto,
  CodeWorkspaceStatusDto,
} from '@nbot/shared';
import { AgentModelControl } from '../src/components/AgentModelControl';
import { ApiClientError } from '../src/lib/api';

const preferences: CodeModelPreferencesDto = {
  agentId: 'codex',
  hiddenModels: [],
  favoriteModels: [],
  modelOrder: [],
  revision: 1,
  updatedAt: '',
};
const capabilities: CodeAgentCapabilitiesDto = {
  agentId: 'codex',
  runtimeKind: 'codex-app-server',
  implementation: 'test',
  providerLabel: 'Codex',
  models: [{ id: 'gpt-sol', name: 'GPT Sol' }],
  modes: [],
  efforts: [],
  actions: [],
  supportsQuestions: false,
  supportsFork: false,
  supportsResume: true,
  fetchedAt: '',
  source: 'worker',
  modelPreferences: preferences,
};
const status = {
  agents: { codex: { id: 'codex', ready: true, capabilities, models: capabilities.models } },
} as unknown as CodeWorkspaceStatusDto;
const session: CodeSessionDto = {
  id: 'session-test',
  projectId: 'project-test',
  title: '测试会话',
  activeWorkflowSkill: 'auto',
  externalSessionRef: null,
  createdAt: '',
  updatedAt: '',
  agentId: 'codex',
  status: 'idle',
  modelId: 'gpt-sol',
  modelOptions: [],
  permissionMode: 'full',
  projectAbsPath: 'D:/test-project',
};

describe('会话模型弹层的偏好请求生命周期', () => {
  it.each([
    { start: 1200, end: 390, description: '桌面切手机' },
    { start: 390, end: 1200, description: '手机切桌面' },
  ])('保存中$description仍保留请求与结果', async ({ start, end }) => {
    const user = userEvent.setup();
    const originalWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: start });
    let finishSave: (value: CodeModelPreferencesDto) => void = () => undefined;
    const onSaveModelPreferences = vi.fn(
      () => new Promise<CodeModelPreferencesDto>((resolve) => { finishSave = resolve; })
    );
    const rendered = render(
      <AgentModelControl
        status={status}
        session={session}
        rules={[]}
        onApply={async () => undefined}
        onManageRules={() => undefined}
        onSaveModelPreferences={onSaveModelPreferences}
      />
    );
    try {
      await user.click(screen.getByRole('button', { name: '选择 Agent、模型、思考强度与权限' }));
      if (start < 900) await user.click(screen.getByRole('button', { name: '选择模型与档位' }));
      await user.click(screen.getByRole('button', { name: '收藏 GPT Sol' }));
      await act(async () => {
        Object.defineProperty(window, 'innerWidth', { configurable: true, value: end });
        window.dispatchEvent(new Event('resize'));
      });
      if (end < 900) await user.click(screen.getByRole('button', { name: '选择模型与档位' }));
      expect(screen.getByRole('button', { name: '取消收藏 GPT Sol' })).toBeDisabled();
      await act(async () => finishSave({ ...preferences, favoriteModels: ['gpt-sol'], revision: 2 }));
      expect(screen.getByRole('button', { name: '取消收藏 GPT Sol' })).toBeEnabled();
      expect(onSaveModelPreferences).toHaveBeenCalledTimes(1);
    } finally {
      rendered.unmount();
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: originalWidth });
    }
  });

  it.each([
    { start: 1200, end: 390, description: '桌面切手机' },
    { start: 390, end: 1200, description: '手机切桌面' },
  ])('冲突重读中$description仍保持只读并接收最新偏好', async ({ start, end }) => {
    const user = userEvent.setup();
    const originalWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: start });
    let finishLoad: (value: CodeModelPreferencesDto) => void = () => undefined;
    const onLoadModelPreferences = vi.fn(
      () => new Promise<CodeModelPreferencesDto>((resolve) => { finishLoad = resolve; })
    );
    const onSaveModelPreferences = vi.fn(async () => {
      throw new ApiClientError(409, { code: 'CONFLICT', message: 'conflict', userMessage: '冲突' });
    });
    const rendered = render(
      <AgentModelControl
        status={status}
        session={session}
        rules={[]}
        onApply={async () => undefined}
        onManageRules={() => undefined}
        onSaveModelPreferences={onSaveModelPreferences}
        onLoadModelPreferences={onLoadModelPreferences}
      />
    );
    try {
      await user.click(screen.getByRole('button', { name: '选择 Agent、模型、思考强度与权限' }));
      if (start < 900) await user.click(screen.getByRole('button', { name: '选择模型与档位' }));
      await user.click(screen.getByRole('button', { name: '收藏 GPT Sol' }));
      await waitFor(() => expect(onLoadModelPreferences).toHaveBeenCalledTimes(1));
      await act(async () => {
        Object.defineProperty(window, 'innerWidth', { configurable: true, value: end });
        window.dispatchEvent(new Event('resize'));
      });
      if (end < 900) await user.click(screen.getByRole('button', { name: '选择模型与档位' }));
      expect(screen.getByRole('button', { name: '收藏 GPT Sol' })).toBeDisabled();
      await act(async () => finishLoad({ ...preferences, favoriteModels: ['gpt-sol'], revision: 2 }));
      expect(screen.getByRole('button', { name: '取消收藏 GPT Sol' })).toBeEnabled();
    } finally {
      rendered.unmount();
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: originalWidth });
    }
  });

  it('旧目录响应迟到后切换窄屏仍显示已保存的偏好', async () => {
    const user = userEvent.setup();
    const originalWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1200 });
    let finishLoad: (value: CodeAgentCapabilitiesDto) => void = () => undefined;
    const onLoadCapabilities = vi.fn(
      () => new Promise<CodeAgentCapabilitiesDto>((resolve) => { finishLoad = resolve; })
    );
    const onSaveModelPreferences = vi.fn(async () => ({
      ...preferences, favoriteModels: ['gpt-sol'], revision: 2,
    }));
    let unmount: () => void = () => undefined;
    try {
      ({ unmount } = render(
        <AgentModelControl
          status={status}
          session={session}
          rules={[]}
          onApply={async () => undefined}
          onManageRules={() => undefined}
          onLoadCapabilities={onLoadCapabilities}
          onSaveModelPreferences={onSaveModelPreferences}
        />
      ));
      await user.click(screen.getByRole('button', { name: '选择 Agent、模型、思考强度与权限' }));
      await user.click(screen.getByRole('button', { name: '收藏 GPT Sol' }));
      await waitFor(() => expect(screen.getByRole('button', { name: '取消收藏 GPT Sol' })).toBeEnabled());
      await act(async () => finishLoad(capabilities));
      await act(async () => {
        Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
        window.dispatchEvent(new Event('resize'));
      });
      await user.click(screen.getByRole('button', { name: '选择模型与档位' }));
      expect(screen.getByRole('button', { name: '取消收藏 GPT Sol' })).toBeEnabled();
    } finally {
      unmount();
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: originalWidth });
    }
  });

  it('桌面会话弹层重新打开时清除上次模型搜索', async () => {
    const user = userEvent.setup();
    render(
      <AgentModelControl
        status={status}
        session={session}
        rules={[]}
        onApply={async () => undefined}
        onManageRules={() => undefined}
      />
    );
    const trigger = screen.getByRole('button', { name: '选择 Agent、模型、思考强度与权限' });
    await user.click(trigger);
    await user.type(screen.getByLabelText('搜索模型'), 'sol');
    await user.keyboard('{Escape}');
    await user.click(trigger);
    expect(screen.getByLabelText('搜索模型')).toHaveValue('');
    expect(screen.getByRole('button', { name: 'GPT Sol' })).toBeInTheDocument();
  });

  it('关闭并重开外层弹窗时保留正在保存的状态和结果', async () => {
    const user = userEvent.setup();
    let finishSave: (value: CodeModelPreferencesDto) => void = () => undefined;
    const onSaveModelPreferences = vi.fn(
      () => new Promise<CodeModelPreferencesDto>((resolve) => { finishSave = resolve; })
    );
    render(
      <AgentModelControl
        status={status}
        session={session}
        rules={[]}
        onApply={async () => undefined}
        onManageRules={() => undefined}
        onSaveModelPreferences={onSaveModelPreferences}
      />
    );

    const trigger = screen.getByRole('button', { name: '选择 Agent、模型、思考强度与权限' });
    await user.click(trigger);
    await user.click(screen.getByRole('button', { name: '收藏 GPT Sol' }));
    await user.keyboard('{Escape}');
    await user.click(trigger);
    expect(screen.getByRole('button', { name: '取消收藏 GPT Sol' })).toBeDisabled();
    await act(async () => finishSave({ ...preferences, favoriteModels: ['gpt-sol'], revision: 2 }));
    expect(screen.getByRole('button', { name: '取消收藏 GPT Sol' })).toBeEnabled();
    expect(onSaveModelPreferences).toHaveBeenCalledTimes(1);
  });

  it('冲突重读期间关闭并重开外层弹窗仍保留旧版本保护', async () => {
    const user = userEvent.setup();
    let finishLoad: (value: CodeModelPreferencesDto) => void = () => undefined;
    const onLoadModelPreferences = vi.fn(
      () => new Promise<CodeModelPreferencesDto>((resolve) => { finishLoad = resolve; })
    );
    const onSaveModelPreferences = vi.fn(async () => {
      throw new ApiClientError(409, {
        code: 'CONFLICT', message: 'conflict', userMessage: '冲突',
      });
    });
    render(
      <AgentModelControl
        status={status}
        session={session}
        rules={[]}
        onApply={async () => undefined}
        onManageRules={() => undefined}
        onSaveModelPreferences={onSaveModelPreferences}
        onLoadModelPreferences={onLoadModelPreferences}
      />
    );

    const trigger = screen.getByRole('button', { name: '选择 Agent、模型、思考强度与权限' });
    await user.click(trigger);
    await user.click(screen.getByRole('button', { name: '收藏 GPT Sol' }));
    await waitFor(() => expect(onLoadModelPreferences).toHaveBeenCalledTimes(1));
    await user.keyboard('{Escape}');
    await user.click(trigger);
    expect(screen.getByRole('button', { name: '收藏 GPT Sol' })).toBeDisabled();
    await act(async () => finishLoad({ ...preferences, revision: 2 }));
    expect(screen.getByRole('button', { name: '收藏 GPT Sol' })).toBeEnabled();
  });

  it('过期模型目录会在打开时自动刷新，Codex 不再显示旧 Provider 模型', async () => {
    const user = userEvent.setup();
    const staleCapabilities: CodeAgentCapabilitiesDto = {
      ...capabilities,
      models: [
        { id: 'gemini-4-neon', name: 'Gemini 4 Neon' },
        { id: 'claude-opus-5.5', name: 'Claude Opus 5.5' },
      ],
      catalog: {
        source: 'codex-model-list',
        fetchedAt: '2026-12-10T00:00:00.000Z',
        stale: true,
      },
    };
    const freshCapabilities: CodeAgentCapabilitiesDto = {
      ...capabilities,
      models: [{ id: 'gpt-sol', name: 'GPT Sol' }],
      catalog: {
        source: 'codex-model-list',
        fetchedAt: new Date().toISOString(),
        stale: false,
      },
    };
    const staleStatus = {
      agents: {
        codex: {
          id: 'codex',
          ready: true,
          capabilities: staleCapabilities,
          models: staleCapabilities.models,
        },
      },
    } as unknown as CodeWorkspaceStatusDto;
    const onLoadCapabilities = vi.fn().mockResolvedValue(freshCapabilities);

    render(
      <AgentModelControl
        status={staleStatus}
        session={session}
        rules={[]}
        onApply={async () => undefined}
        onManageRules={() => undefined}
        onLoadCapabilities={onLoadCapabilities}
      />
    );

    await user.click(
      screen.getByRole('button', {
        name: '选择 Agent、模型、思考强度与权限',
      })
    );
    await waitFor(() =>
      expect(onLoadCapabilities).toHaveBeenCalledWith(
        'codex',
        true,
        'D:/test-project'
      )
    );
    expect(
      await screen.findByRole('button', { name: 'GPT Sol' })
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(
        screen.queryByRole('button', { name: 'Gemini 4 Neon' })
      ).not.toBeInTheDocument()
    );
  });

  it('390px 底部弹层内容滚动且操作栏固定，不被权限文案盖住', async () => {
    const user = userEvent.setup();
    const originalWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      value: 390,
    });
    try {
      render(
        <AgentModelControl
          status={status}
          session={session}
          rules={[]}
          onApply={async () => undefined}
          onManageRules={() => undefined}
        />
      );
      await user.click(
        screen.getByRole('button', {
          name: '选择 Agent、模型、思考强度与权限',
        })
      );
      const sheet = screen.getByTestId('mobile-sheet');
      const scroll = screen.getByTestId('agent-model-scroll');
      const footer = screen.getByTestId('agent-model-footer');
      expect(scroll.className).toContain('overflow-y-auto');
      expect(sheet.className).toContain('overflow-hidden');
      expect(scroll.contains(footer)).toBe(false);
      expect(sheet.contains(footer)).toBe(true);
      expect(screen.getByTestId('agent-model-agent-list')).toHaveAttribute(
        'data-compact',
        'true'
      );
      expect(
        within(footer).getByRole('button', { name: '应用设置' })
      ).toBeInTheDocument();
    } finally {
      Object.defineProperty(window, 'innerWidth', {
        configurable: true,
        value: originalWidth,
      });
    }
  });
});
