import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { StrictMode, useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type {
  CodeAgentModelDto,
  CodeModelPreferencesDto,
} from '@nbot/shared';
import { CodeModelPanel } from '../src/components/CodeModelPanel';
import { ApiClientError } from '../src/lib/api';
import type { CodeModelPreferencePatch } from '../src/lib/codeModelPreferences';

const models: CodeAgentModelDto[] = [
  {
    id: 'gpt-sol',
    name: 'GPT Sol',
    tag: '推荐',
    options: [
      {
        id: 'reasoningEffort',
        label: 'Reasoning',
        kind: 'select',
        role: 'reasoning',
        values: [
          { value: 'low', label: 'Low' },
          { value: 'medium', label: 'Medium' },
          { value: 'high', label: 'High' },
        ],
        defaultValue: 'medium',
        source: 'provider',
      },
    ],
  },
  {
    id: 'gpt-luna',
    name: 'GPT Luna',
    tag: '快速',
    options: [
      {
        id: 'reasoningEffort',
        label: 'Reasoning',
        kind: 'select',
        role: 'reasoning',
        values: [
          { value: 'low', label: 'Low' },
          { value: 'medium', label: 'Medium' },
        ],
        defaultValue: 'medium',
        source: 'provider',
      },
    ],
  },
];

const preferences: CodeModelPreferencesDto = {
  agentId: 'codex',
  hiddenModels: [],
  favoriteModels: [],
  modelOrder: [],
  revision: 2,
  updatedAt: '',
};

describe('CodeModelPanel 两栏与偏好操作', () => {
  it('桌面渲染左模型右档位，搜索与收藏/隐藏按钮可用', async () => {
    const user = userEvent.setup();
    const onSavePreferences = vi.fn(async (patch: CodeModelPreferencePatch) => ({
      ...preferences,
      ...patch,
      revision: 3,
    }));
    render(
      <CodeModelPanel
        agentId="codex"
        agentName="Codex"
        models={models}
        preferences={preferences}
        selectedModelId="gpt-sol"
        selections={[{ id: 'reasoningEffort', value: 'medium' }]}
        onSelect={() => undefined}
        onSavePreferences={onSavePreferences}
        isCompact={false}
      />
    );

    expect(screen.getByRole('button', { name: 'GPT Sol' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'GPT Luna' })).toBeInTheDocument();
    expect(screen.getByText('Reasoning')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'High' })).toBeInTheDocument();

    await user.type(screen.getByLabelText('搜索模型'), 'luna');
    expect(
      screen.queryByRole('button', { name: 'GPT Sol' })
    ).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'GPT Luna' })).toBeInTheDocument();
    await user.clear(screen.getByLabelText('搜索模型'));

    await user.click(screen.getByRole('button', { name: '收藏 GPT Sol' }));
    await waitFor(() => {
      expect(onSavePreferences).toHaveBeenCalledWith(
        {
          hiddenModels: [],
          favoriteModels: ['gpt-sol'],
          modelOrder: [],
        },
        2
      );
    });
    expect(
      await screen.findByRole('button', { name: '取消收藏 GPT Sol' })
    ).toBeInTheDocument();
  });

  it('隐藏非当前模型后进入已隐藏分组，可恢复', async () => {
    const user = userEvent.setup();
    const onSavePreferences = vi.fn(async (patch: CodeModelPreferencePatch) => ({
      ...preferences,
      ...patch,
      revision: 3,
    }));
    render(
      <CodeModelPanel
        agentId="codex"
        agentName="Codex"
        models={models}
        preferences={preferences}
        selectedModelId="gpt-sol"
        selections={[{ id: 'reasoningEffort', value: 'medium' }]}
        onSelect={() => undefined}
        onSavePreferences={onSavePreferences}
        isCompact={false}
      />
    );

    await user.click(screen.getByRole('button', { name: '隐藏 GPT Luna' }));
    await waitFor(() => {
      expect(onSavePreferences).toHaveBeenCalledWith(
        {
          hiddenModels: ['gpt-luna'],
          favoriteModels: [],
          modelOrder: [],
        },
        2
      );
    });

    expect(screen.queryByRole('button', { name: 'GPT Luna' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /已隐藏/ }));
    const dialog = screen.getByRole('button', { name: /已隐藏/ }).parentElement as HTMLElement;
    expect(within(dialog).getByText('GPT Luna')).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: '恢复' }));
    await waitFor(() => {
      expect(onSavePreferences).toHaveBeenLastCalledWith(
        {
          hiddenModels: [],
          favoriteModels: [],
          modelOrder: [],
        },
        3
      );
    });
    expect(
      await screen.findByRole('button', { name: 'GPT Luna' })
    ).toBeInTheDocument();
  });

  it('隐藏当前模型时保留模型并标注已隐藏', () => {
    const hiddenPreferences: CodeModelPreferencesDto = {
      ...preferences,
      hiddenModels: ['gpt-sol'],
    };
    render(
      <CodeModelPanel
        agentId="codex"
        agentName="Codex"
        models={models}
        preferences={hiddenPreferences}
        selectedModelId="gpt-sol"
        selections={[{ id: 'reasoningEffort', value: 'medium' }]}
        onSelect={() => undefined}
        isCompact={false}
      />
    );

    expect(screen.getAllByText('已隐藏').length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: 'GPT Sol' })).toBeInTheDocument();
  });

  it('父级在偏好 loader pending 时重渲染，不会取消回退或卡在“正在读取”', async () => {
    const user = userEvent.setup();
    let resolveLoader: ((value: CodeModelPreferencesDto) => void) | null = null;
    const loader = vi.fn(
      () =>
        new Promise<CodeModelPreferencesDto>((resolve) => {
          resolveLoader = resolve;
        })
    );
    function Harness() {
      const [, setTick] = useState(0);
      return (
        <div>
          <button type="button" onClick={() => setTick((value) => value + 1)}>
            触发父级重渲染
          </button>
          <CodeModelPanel
            agentId="codex"
            agentName="Codex"
            models={models}
            preferences={null}
            selectedModelId="gpt-sol"
            selections={[{ id: 'reasoningEffort', value: 'medium' }]}
            onSelect={() => undefined}
            onLoadPreferences={() => loader()}
            onSavePreferences={async (patch: CodeModelPreferencePatch) => ({
              ...preferences,
              ...patch,
              revision: 3,
            })}
            isCompact={false}
          />
        </div>
      );
    }
    render(<Harness />);

    await user.click(screen.getByRole('button', { name: '触发父级重渲染' }));
    expect(loader).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolveLoader?.({ ...preferences, revision: 2 });
    });
    await waitFor(() => {
      expect(
        screen.getByRole('button', { name: '收藏 GPT Sol' })
      ).toBeEnabled();
    });
    expect(loader).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('正在读取模型偏好…')).not.toBeInTheDocument();
  });

  it('搜索框里的方向键/Home 不被模型列表导航抢走', async () => {
    const user = userEvent.setup();
    render(
      <CodeModelPanel
        agentId="codex"
        agentName="Codex"
        models={models}
        preferences={preferences}
        selectedModelId="gpt-sol"
        selections={[{ id: 'reasoningEffort', value: 'medium' }]}
        onSelect={() => undefined}
        isCompact={false}
      />
    );

    const search = screen.getByLabelText('搜索模型');
    search.focus();
    await user.keyboard('{ArrowDown}{Home}');
    expect(search).toHaveFocus();
  });

  it('agy 组行在设置页已隐藏一档时，收藏仍按整组全量 ID 生效', async () => {
    const user = userEvent.setup();
    const agyModels: CodeAgentModelDto[] = [
      { id: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' },
      { id: 'gemini-4-neon-medium', name: 'Gemini 4 Neon (Medium)' },
      { id: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
    ];
    const agyPreferences: CodeModelPreferencesDto = {
      ...preferences,
      agentId: 'agy',
      hiddenModels: ['gemini-4-neon-high'],
    };
    const onSavePreferences = vi.fn(async (patch: CodeModelPreferencePatch) => ({
      ...agyPreferences,
      ...patch,
      revision: 3,
    }));
    render(
      <CodeModelPanel
        agentId="agy"
        agentName="agy"
        models={agyModels}
        preferences={agyPreferences}
        selectedModelId="gemini-4-neon-medium"
        selections={[]}
        onSelect={() => undefined}
        onSavePreferences={onSavePreferences}
        isCompact={false}
      />
    );

    await user.click(
      screen.getByRole('button', { name: '收藏 Gemini 4 Neon' })
    );
    expect(onSavePreferences).toHaveBeenCalledWith(
      {
        hiddenModels: ['gemini-4-neon-high'],
        favoriteModels: [
          'gemini-4-neon-low',
          'gemini-4-neon-medium',
          'gemini-4-neon-high',
        ],
        modelOrder: [],
      },
      2
    );
  });

  it('键盘方向键可在模型之间移动焦点', async () => {
    const user = userEvent.setup();
    render(
      <CodeModelPanel
        agentId="codex"
        agentName="Codex"
        models={models}
        preferences={preferences}
        selectedModelId="gpt-sol"
        selections={[{ id: 'reasoningEffort', value: 'medium' }]}
        onSelect={() => undefined}
        isCompact={false}
      />
    );

    const sol = screen.getByRole('button', { name: 'GPT Sol' });
    const luna = screen.getByRole('button', { name: 'GPT Luna' });
    sol.focus();
    await user.keyboard('{ArrowDown}');
    expect(luna).toHaveFocus();
    await user.keyboard('{ArrowUp}');
    expect(sol).toHaveFocus();
  });

  it('点击「管理模型可见性」交给父级跳转设置页', async () => {
    const user = userEvent.setup();
    const onManageVisibility = vi.fn();
    render(
      <CodeModelPanel
        agentId="codex"
        agentName="Codex"
        models={models}
        preferences={preferences}
        selectedModelId="gpt-sol"
        selections={[{ id: 'reasoningEffort', value: 'medium' }]}
        onSelect={() => undefined}
        onManageVisibility={onManageVisibility}
        isCompact={false}
      />
    );

    await user.click(screen.getByRole('button', { name: '管理模型可见性' }));
    expect(onManageVisibility).toHaveBeenCalledTimes(1);
  });

  it('保存中禁用刷新，迟到的旧偏好快照不会覆盖新 revision', async () => {
    const user = userEvent.setup();
    let resolveSave: ((value: CodeModelPreferencesDto) => void) | null = null;
    const onSavePreferences = vi.fn(
      () =>
        new Promise<CodeModelPreferencesDto>((resolve) => {
          resolveSave = resolve;
        })
    );
    const baseProps = {
      agentId: 'codex' as const,
      agentName: 'Codex',
      models,
      selectedModelId: 'gpt-sol',
      selections: [{ id: 'reasoningEffort', value: 'medium' }],
      onSelect: () => undefined,
      onRefresh: vi.fn(),
      onSavePreferences,
      isCompact: false,
    };
    const { rerender } = render(
      <CodeModelPanel {...baseProps} preferences={preferences} />
    );

    await user.click(screen.getByRole('button', { name: '收藏 GPT Sol' }));
    expect(
      screen.getByRole('button', { name: '刷新模型目录' })
    ).toBeDisabled();
    await act(async () => {
      resolveSave?.({
        ...preferences,
        favoriteModels: ['gpt-sol'],
        revision: 3,
      });
    });
    expect(
      await screen.findByRole('button', { name: '取消收藏 GPT Sol' })
    ).toBeInTheDocument();

    // 迟到的旧能力快照 revision=2 不应把已保存的 revision=3 打回去
    rerender(<CodeModelPanel {...baseProps} preferences={preferences} />);
    expect(
      screen.getByRole('button', { name: '取消收藏 GPT Sol' })
    ).toBeInTheDocument();
  });

  it('409 冲突时回滚收藏并提示刷新，不静默覆盖', async () => {
    const user = userEvent.setup();
    const onRefresh = vi.fn();
    const onSavePreferences = vi.fn(async () => {
      throw new ApiClientError(409, {
        code: 'CONFLICT',
        message: 'conflict',
        userMessage: '另一台设备刚改过模型偏好，请刷新后重试',
      });
    });
    render(
      <CodeModelPanel
        agentId="codex"
        agentName="Codex"
        models={models}
        preferences={preferences}
        selectedModelId="gpt-sol"
        selections={[{ id: 'reasoningEffort', value: 'medium' }]}
        onSelect={() => undefined}
        onSavePreferences={onSavePreferences}
        onRefresh={onRefresh}
        isCompact={false}
      />
    );

    await user.click(screen.getByRole('button', { name: '收藏 GPT Sol' }));
    expect(
      await screen.findByText(
        '另一台设备刚改过模型设置，请确认最新状态后再次操作'
      )
    ).toBeInTheDocument();
    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(
      screen.getByRole('button', { name: '收藏 GPT Sol' })
    ).toBeDisabled();
  });

  it('409 后重新读取失败时提示失败，旧版本不能继续保存', async () => {
    const user = userEvent.setup();
    const onLoadPreferences = vi.fn(async () => {
      throw new Error('network failure');
    });
    const onRefresh = vi.fn();
    const onSavePreferences = vi.fn(async () => {
      throw new ApiClientError(409, {
        code: 'CONFLICT',
        message: 'conflict',
        userMessage: '另一台设备刚改过模型偏好，请刷新后重试',
      });
    });
    render(
      <CodeModelPanel
        agentId="codex"
        agentName="Codex"
        models={models}
        preferences={preferences}
        selectedModelId="gpt-sol"
        selections={[]}
        onSelect={() => undefined}
        onLoadPreferences={onLoadPreferences}
        onSavePreferences={onSavePreferences}
        onRefresh={onRefresh}
        isCompact={false}
      />
    );

    await user.click(screen.getByRole('button', { name: '收藏 GPT Sol' }));
    expect(
      await screen.findByText('另一台设备刚改过模型设置，刷新失败；请检查网络后重试')
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '收藏 GPT Sol' })).toBeDisabled();
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it('409 后读取到更旧版本时拒绝将旧快照当成刷新成功', async () => {
    const user = userEvent.setup();
    const onSavePreferences = vi.fn(async () => {
      throw new ApiClientError(409, {
        code: 'CONFLICT', message: 'conflict', userMessage: '冲突',
      });
    });
    render(
      <CodeModelPanel
        agentId="codex"
        agentName="Codex"
        models={models}
        preferences={preferences}
        selectedModelId="gpt-sol"
        selections={[]}
        onSelect={() => undefined}
        onLoadPreferences={async () => ({ ...preferences, revision: 1 })}
        onSavePreferences={onSavePreferences}
        isCompact={false}
      />
    );
    await user.click(screen.getByRole('button', { name: '收藏 GPT Sol' }));
    expect(
      await screen.findByText('另一台设备刚改过模型设置，读取到旧数据；请刷新后重试')
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '收藏 GPT Sol' })).toBeDisabled();
  });

  it('重读失败后收到新偏好快照时恢复可操作并更新提示', async () => {
    const user = userEvent.setup();
    const onSavePreferences = vi.fn(async () => {
      throw new ApiClientError(409, {
        code: 'CONFLICT', message: 'conflict', userMessage: '冲突',
      });
    });
    const shared = {
      agentId: 'codex' as const,
      agentName: 'Codex',
      models,
      selectedModelId: 'gpt-sol',
      selections: [],
      onSelect: () => undefined,
      onLoadPreferences: async () => { throw new Error('network failure'); },
      onSavePreferences,
      isCompact: false,
    };
    const { rerender } = render(<CodeModelPanel {...shared} preferences={preferences} />);
    await user.click(screen.getByRole('button', { name: '收藏 GPT Sol' }));
    await screen.findByText('另一台设备刚改过模型设置，刷新失败；请检查网络后重试');
    rerender(
      <CodeModelPanel
        {...shared}
        preferences={{ ...preferences, favoriteModels: ['gpt-luna'], revision: 3 }}
      />
    );
    expect(
      await screen.findByText('另一台设备刚改过模型设置，已刷新；请确认后再次操作')
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '收藏 GPT Sol' })).toBeEnabled();
    expect(screen.getByRole('button', { name: '取消收藏 GPT Luna' })).toBeInTheDocument();
  });

  it('409 后等待读取成功才提示已刷新，重试使用最新版本', async () => {
    const user = userEvent.setup();
    let finishReload: (value: CodeModelPreferencesDto) => void = () => undefined;
    const onLoadPreferences = vi.fn(
      () => new Promise<CodeModelPreferencesDto>((resolve) => { finishReload = resolve; })
    );
    const onSavePreferences = vi.fn()
      .mockRejectedValueOnce(new ApiClientError(409, {
        code: 'CONFLICT',
        message: 'conflict',
        userMessage: '另一台设备刚改过模型偏好，请刷新后重试',
      }))
      .mockResolvedValueOnce({ ...preferences, favoriteModels: ['gpt-sol'], revision: 4 });
    render(
      <CodeModelPanel
        agentId="codex"
        agentName="Codex"
        models={models}
        preferences={preferences}
        selectedModelId="gpt-sol"
        selections={[]}
        onSelect={() => undefined}
        onLoadPreferences={onLoadPreferences}
        onSavePreferences={onSavePreferences}
        isCompact={false}
      />
    );

    await user.click(screen.getByRole('button', { name: '收藏 GPT Sol' }));
    expect(
      await screen.findByText('另一台设备刚改过模型设置，请确认最新状态后再次操作')
    ).toBeInTheDocument();
    expect(screen.queryByText('另一台设备刚改过模型设置，已刷新；请确认后再次操作')).not.toBeInTheDocument();

    await act(async () => finishReload({ ...preferences, revision: 3 }));
    expect(
      await screen.findByText('另一台设备刚改过模型设置，已刷新；请确认后再次操作')
    ).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '收藏 GPT Sol' }));
    expect(onSavePreferences).toHaveBeenLastCalledWith(
      expect.objectContaining({ favoriteModels: ['gpt-sol'] }),
      3
    );
  });

  it('409 重读期间旧快照不会解除保护或取消最新偏好读取', async () => {
    const user = userEvent.setup();
    let finishReload: (value: CodeModelPreferencesDto) => void = () => undefined;
    const onLoadPreferences = vi.fn(
      () => new Promise<CodeModelPreferencesDto>((resolve) => { finishReload = resolve; })
    );
    const onSavePreferences = vi.fn(async () => {
      throw new ApiClientError(409, {
        code: 'CONFLICT', message: 'conflict', userMessage: '冲突',
      });
    });
    const shared = {
      agentId: 'codex' as const,
      agentName: 'Codex',
      models,
      selectedModelId: 'gpt-sol',
      selections: [],
      onSelect: () => undefined,
      onLoadPreferences,
      onSavePreferences,
      isCompact: false,
    };
    const { rerender } = render(<CodeModelPanel {...shared} preferences={preferences} />);
    await user.click(screen.getByRole('button', { name: '收藏 GPT Sol' }));
    await waitFor(() => expect(onLoadPreferences).toHaveBeenCalledTimes(1));
    rerender(<CodeModelPanel {...shared} preferences={{ ...preferences }} />);
    expect(screen.getByRole('button', { name: '收藏 GPT Sol' })).toBeDisabled();
    await act(async () => finishReload({ ...preferences, revision: 3 }));
    expect(
      await screen.findByText('另一台设备刚改过模型设置，已刷新；请确认后再次操作')
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '收藏 GPT Sol' })).toBeEnabled();
  });

  it('较新快照先到、旧保存随后冲突时直接使用较新快照', async () => {
    const user = userEvent.setup();
    let failSave: (reason: Error) => void = () => undefined;
    const onSavePreferences = vi.fn()
      .mockImplementationOnce(() => new Promise<CodeModelPreferencesDto>((_resolve, reject) => { failSave = reject; }))
      .mockResolvedValueOnce({ ...preferences, favoriteModels: ['gpt-sol', 'gpt-luna'], revision: 4 });
    const onLoadPreferences = vi.fn(async () => { throw new Error('network failure'); });
    const shared = {
      agentId: 'codex' as const,
      agentName: 'Codex',
      models,
      selectedModelId: 'gpt-sol',
      selections: [],
      onSelect: () => undefined,
      onLoadPreferences,
      onSavePreferences,
      isCompact: false,
    };
    const { rerender } = render(<CodeModelPanel {...shared} preferences={preferences} />);
    await user.click(screen.getByRole('button', { name: '收藏 GPT Sol' }));
    rerender(
      <CodeModelPanel
        {...shared}
        preferences={{ ...preferences, favoriteModels: ['gpt-luna'], revision: 3 }}
      />
    );
    await act(async () => failSave(new ApiClientError(409, {
      code: 'CONFLICT', message: 'conflict', userMessage: '冲突',
    })));
    expect(screen.getByText('另一台设备刚改过模型设置，已刷新；请确认后再次操作')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '取消收藏 GPT Luna' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '收藏 GPT Sol' })).toBeEnabled();
    expect(onLoadPreferences).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: '收藏 GPT Sol' }));
    expect(onSavePreferences).toHaveBeenLastCalledWith(
      expect.objectContaining({ favoriteModels: ['gpt-luna', 'gpt-sol'] }),
      3
    );
  });

  it('冲突重读期间切走再切回，保留该助手的旧版本保护', async () => {
    const user = userEvent.setup();
    let finishReload: (value: CodeModelPreferencesDto) => void = () => undefined;
    const pending = new Promise<CodeModelPreferencesDto>((resolve) => { finishReload = resolve; });
    const onLoadPreferences = vi.fn(() => pending);
    const onSavePreferences = vi.fn(async () => {
      throw new ApiClientError(409, {
        code: 'CONFLICT', message: 'conflict', userMessage: '冲突',
      });
    });
    const shared = {
      models,
      selectedModelId: 'gpt-sol',
      selections: [],
      onSelect: () => undefined,
      onLoadPreferences,
      onSavePreferences,
      isCompact: false,
    };
    const { rerender } = render(
      <CodeModelPanel {...shared} agentId="codex" agentName="Codex" preferences={preferences} />
    );
    await user.click(screen.getByRole('button', { name: '收藏 GPT Sol' }));
    await waitFor(() => expect(onLoadPreferences).toHaveBeenCalledTimes(1));
    rerender(
      <CodeModelPanel {...shared} agentId="claude" agentName="Claude" preferences={{ ...preferences, agentId: 'claude' }} />
    );
    rerender(
      <CodeModelPanel {...shared} agentId="codex" agentName="Codex" preferences={preferences} />
    );
    expect(screen.getByRole('button', { name: '收藏 GPT Sol' })).toBeDisabled();
    await waitFor(() => expect(onLoadPreferences).toHaveBeenCalledTimes(2));
    await act(async () => finishReload({ ...preferences, revision: 3 }));
    expect(screen.getByRole('button', { name: '收藏 GPT Sol' })).toBeEnabled();
  });

  it('保存未结束时切走再切回，不允许对同一助手重复保存', async () => {
    const user = userEvent.setup();
    let finishSave: (value: CodeModelPreferencesDto) => void = () => undefined;
    const onSavePreferences = vi.fn(
      () => new Promise<CodeModelPreferencesDto>((resolve) => { finishSave = resolve; })
    );
    const shared = {
      models,
      selectedModelId: 'gpt-sol',
      selections: [],
      onSelect: () => undefined,
      onSavePreferences,
      isCompact: false,
    };
    const { rerender } = render(
      <CodeModelPanel {...shared} agentId="codex" agentName="Codex" preferences={preferences} />
    );
    await user.click(screen.getByRole('button', { name: '收藏 GPT Sol' }));
    rerender(
      <CodeModelPanel {...shared} agentId="claude" agentName="Claude" preferences={{ ...preferences, agentId: 'claude' }} />
    );
    rerender(
      <CodeModelPanel {...shared} agentId="codex" agentName="Codex" preferences={preferences} />
    );
    expect(screen.getByRole('button', { name: '取消收藏 GPT Sol' })).toBeDisabled();
    await act(async () => finishSave({ ...preferences, favoriteModels: ['gpt-sol'], revision: 3 }));
    expect(screen.getByRole('button', { name: '取消收藏 GPT Sol' })).toBeEnabled();
    expect(onSavePreferences).toHaveBeenCalledTimes(1);
  });

  it('保存进行中收到同 revision 的迟到快照不覆盖乐观收藏', async () => {
    const user = userEvent.setup();
    let finishSave: (value: CodeModelPreferencesDto) => void = () => undefined;
    const onSavePreferences = vi.fn(
      () => new Promise<CodeModelPreferencesDto>((resolve) => { finishSave = resolve; })
    );
    const shared = {
      models,
      selectedModelId: 'gpt-sol',
      selections: [],
      onSelect: () => undefined,
      onSavePreferences,
      isCompact: false,
    };
    const { rerender } = render(
      <CodeModelPanel {...shared} agentId="codex" agentName="Codex" preferences={preferences} />
    );
    await user.click(screen.getByRole('button', { name: '收藏 GPT Sol' }));
    expect(screen.getByRole('button', { name: '取消收藏 GPT Sol' })).toBeDisabled();
    rerender(
      <CodeModelPanel
        {...shared}
        agentId="codex"
        agentName="Codex"
        preferences={{ ...preferences }}
      />
    );
    expect(screen.getByRole('button', { name: '取消收藏 GPT Sol' })).toBeDisabled();
    await act(async () => finishSave({ ...preferences, favoriteModels: ['gpt-sol'], revision: 2 }));
    expect(screen.getByRole('button', { name: '取消收藏 GPT Sol' })).toBeEnabled();
  });

  it('旧服务端保存中切换助手，慢 loader 在 500 回滚后才返回也不复活乐观值', async () => {
    const user = userEvent.setup();
    let rejectSave: (err: Error) => void = () => undefined;
    let finishSecondLoad: (value: CodeModelPreferencesDto) => void = () => undefined;
    const onSavePreferences = vi.fn(
      () => new Promise<CodeModelPreferencesDto>((_resolve, reject) => { rejectSave = reject; })
    );
    const onLoadPreferences = vi.fn()
      .mockResolvedValueOnce({ ...preferences, revision: 1 })
      .mockImplementationOnce(
        () => new Promise<CodeModelPreferencesDto>((resolve) => {
          finishSecondLoad = resolve;
        })
      )
      .mockResolvedValue({ ...preferences, revision: 1 });
    const onPreferencesSaved = vi.fn();
    const shared = {
      models,
      selectedModelId: 'gpt-sol',
      selections: [],
      onSelect: () => undefined,
      onSavePreferences,
      onLoadPreferences,
      onPreferencesSaved,
      isCompact: false,
    };
    const { rerender } = render(
      <CodeModelPanel {...shared} agentId="codex" agentName="Codex" preferences={null} />
    );
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '收藏 GPT Sol' })).toBeEnabled()
    );
    await user.click(screen.getByRole('button', { name: '收藏 GPT Sol' }));
    expect(screen.getByRole('button', { name: '取消收藏 GPT Sol' })).toBeDisabled();

    rerender(
      <CodeModelPanel
        {...shared}
        agentId="claude"
        agentName="Claude"
        preferences={{ ...preferences, agentId: 'claude' }}
      />
    );
    rerender(
      <CodeModelPanel {...shared} agentId="codex" agentName="Codex" preferences={null} />
    );
    await waitFor(() => expect(onLoadPreferences).toHaveBeenCalledTimes(2));
    expect(screen.getByRole('button', { name: '取消收藏 GPT Sol' })).toBeDisabled();

    await act(async () => {
      rejectSave(new ApiClientError(500, {
        code: 'INTERNAL_ERROR',
        message: 'save failed',
        userMessage: '保存模型设置失败',
      }));
    });
    // 回滚后 loader 仍 pending，按钮暂时禁用是预期；关键是失败值不能重新出现
    await waitFor(() =>
      expect(screen.getByText('保存模型设置失败')).toBeInTheDocument()
    );
    expect(screen.queryByRole('button', { name: '取消收藏 GPT Sol' })).not.toBeInTheDocument();

    // 失败回滚后，较早发起的 loader 才返回同版本旧快照，不能把失败收藏复活
    await act(async () => finishSecondLoad({ ...preferences, revision: 1 }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '收藏 GPT Sol' })).toBeEnabled()
    );
    expect(screen.queryByRole('button', { name: '取消收藏 GPT Sol' })).not.toBeInTheDocument();
    expect(
      onPreferencesSaved.mock.calls.some(
        ([saved]) => saved.favoriteModels.includes('gpt-sol')
      )
    ).toBe(false);

    rerender(
      <CodeModelPanel
        {...shared}
        agentId="claude"
        agentName="Claude"
        preferences={{ ...preferences, agentId: 'claude' }}
      />
    );
    rerender(
      <CodeModelPanel {...shared} agentId="codex" agentName="Codex" preferences={null} />
    );
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '收藏 GPT Sol' })).toBeEnabled()
    );
    expect(screen.queryByRole('button', { name: '取消收藏 GPT Sol' })).not.toBeInTheDocument();
  });

  it.each([
    ['空偏好', null],
    ['其他助手偏好', { ...preferences, agentId: 'claude' as const }],
  ])('409 后读取到%s时不宣称刷新成功', async (_label, loaded) => {
    const user = userEvent.setup();
    const onSavePreferences = vi.fn(async () => {
      throw new ApiClientError(409, {
        code: 'CONFLICT',
        message: 'conflict',
        userMessage: '另一台设备刚改过模型偏好，请刷新后重试',
      });
    });
    render(
      <CodeModelPanel
        agentId="codex"
        agentName="Codex"
        models={models}
        preferences={preferences}
        selectedModelId="gpt-sol"
        selections={[]}
        onSelect={() => undefined}
        onLoadPreferences={async () => loaded}
        onSavePreferences={onSavePreferences}
        isCompact={false}
      />
    );
    await user.click(screen.getByRole('button', { name: '收藏 GPT Sol' }));
    expect(
      await screen.findByText('另一台设备刚改过模型设置，刷新失败；请检查网络后重试')
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '收藏 GPT Sol' })).toBeDisabled();
  });

  it('冲突重读时切换助手，迟到结果不会污染新助手', async () => {
    const user = userEvent.setup();
    let finishReload: (value: CodeModelPreferencesDto) => void = () => undefined;
    const onLoadPreferences = vi.fn(
      () => new Promise<CodeModelPreferencesDto>((resolve) => { finishReload = resolve; })
    );
    const onRefresh = vi.fn();
    const onSavePreferences = vi.fn(async () => {
      throw new ApiClientError(409, {
        code: 'CONFLICT',
        message: 'conflict',
        userMessage: '另一台设备刚改过模型偏好，请刷新后重试',
      });
    });
    const sharedProps = {
      models,
      selectedModelId: 'gpt-sol',
      selections: [],
      onSelect: () => undefined,
      onLoadPreferences,
      onSavePreferences,
      onRefresh,
      isCompact: false,
    };
    const { rerender } = render(
      <CodeModelPanel {...sharedProps} agentId="codex" agentName="Codex" preferences={preferences} />
    );
    await user.click(screen.getByRole('button', { name: '收藏 GPT Sol' }));
    await waitFor(() => expect(onLoadPreferences).toHaveBeenCalledTimes(1));
    rerender(
      <CodeModelPanel
        {...sharedProps}
        agentId="claude"
        agentName="Claude"
        preferences={{ ...preferences, agentId: 'claude', revision: 3 }}
      />
    );
    await act(async () => finishReload({ ...preferences, favoriteModels: ['gpt-sol'], revision: 4 }));
    expect(screen.queryByText(/另一台设备刚改过模型设置/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '收藏 GPT Sol' })).toBeInTheDocument();
    expect(onRefresh).not.toHaveBeenCalled();
  });

  it('保存过程中切换助手，迟到成功不会污染新助手', async () => {
    const user = userEvent.setup();
    let finishSave: (value: CodeModelPreferencesDto) => void = () => undefined;
    const onSavePreferences = vi.fn(
      () => new Promise<CodeModelPreferencesDto>((resolve) => { finishSave = resolve; })
    );
    const onPreferencesSaved = vi.fn();
    const shared = {
      models,
      selectedModelId: 'gpt-sol',
      selections: [],
      onSelect: () => undefined,
      onSavePreferences,
      onPreferencesSaved,
      isCompact: false,
    };
    const { rerender } = render(
      <CodeModelPanel {...shared} agentId="codex" agentName="Codex" preferences={preferences} />
    );
    await user.click(screen.getByRole('button', { name: '收藏 GPT Sol' }));
    rerender(
      <CodeModelPanel
        {...shared}
        agentId="claude"
        agentName="Claude"
        preferences={{ ...preferences, agentId: 'claude' }}
      />
    );
    await act(async () => finishSave({ ...preferences, favoriteModels: ['gpt-sol'], revision: 3 }));
    expect(screen.getByRole('button', { name: '收藏 GPT Sol' })).toBeEnabled();
    expect(onPreferencesSaved).not.toHaveBeenCalled();
  });

  it('保存过程中切换助手，迟到冲突不触发旧助手重读或提示', async () => {
    const user = userEvent.setup();
    let failSave: (reason: Error) => void = () => undefined;
    const onSavePreferences = vi.fn(
      () => new Promise<CodeModelPreferencesDto>((_resolve, reject) => { failSave = reject; })
    );
    const onLoadPreferences = vi.fn(async () => preferences);
    const onRefresh = vi.fn();
    const shared = {
      models,
      selectedModelId: 'gpt-sol',
      selections: [],
      onSelect: () => undefined,
      onSavePreferences,
      onLoadPreferences,
      onRefresh,
      isCompact: false,
    };
    const { rerender } = render(
      <CodeModelPanel {...shared} agentId="codex" agentName="Codex" preferences={preferences} />
    );
    await user.click(screen.getByRole('button', { name: '收藏 GPT Sol' }));
    rerender(
      <CodeModelPanel
        {...shared}
        agentId="claude"
        agentName="Claude"
        preferences={{ ...preferences, agentId: 'claude' }}
      />
    );
    await act(async () => failSave(new ApiClientError(409, {
      code: 'CONFLICT', message: 'conflict', userMessage: '冲突',
    })));
    expect(screen.queryByText(/另一台设备刚改过模型设置/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '收藏 GPT Sol' })).toBeEnabled();
    expect(onLoadPreferences).not.toHaveBeenCalled();
    expect(onRefresh).not.toHaveBeenCalled();
  });

  it('旧助手保存结束时不会结束新助手正在进行的保存', async () => {
    const user = userEvent.setup();
    let finishOld: (value: CodeModelPreferencesDto) => void = () => undefined;
    let finishNew: (value: CodeModelPreferencesDto) => void = () => undefined;
    const onSavePreferences = vi.fn()
      .mockImplementationOnce(() => new Promise<CodeModelPreferencesDto>((resolve) => { finishOld = resolve; }))
      .mockImplementationOnce(() => new Promise<CodeModelPreferencesDto>((resolve) => { finishNew = resolve; }));
    const shared = {
      models,
      selectedModelId: 'gpt-sol',
      selections: [],
      onSelect: () => undefined,
      onSavePreferences,
      isCompact: false,
    };
    const { rerender } = render(
      <CodeModelPanel {...shared} agentId="codex" agentName="Codex" preferences={preferences} />
    );
    await user.click(screen.getByRole('button', { name: '收藏 GPT Sol' }));
    rerender(
      <CodeModelPanel
        {...shared}
        agentId="claude"
        agentName="Claude"
        preferences={{ ...preferences, agentId: 'claude' }}
      />
    );
    const newFavorite = screen.getByRole('button', { name: '收藏 GPT Sol' });
    expect(newFavorite).toBeEnabled();
    await user.click(newFavorite);
    expect(onSavePreferences).toHaveBeenCalledTimes(2);
    await act(async () => finishOld({ ...preferences, favoriteModels: ['gpt-sol'], revision: 3 }));
    expect(screen.getByRole('button', { name: '取消收藏 GPT Sol' })).toBeDisabled();
    await act(async () => finishNew({ ...preferences, agentId: 'claude', favoriteModels: ['gpt-sol'], revision: 3 }));
    expect(screen.getByRole('button', { name: '取消收藏 GPT Sol' })).toBeEnabled();
  });

  it('同助手较旧的保存响应不会覆盖先到的较新快照', async () => {
    const user = userEvent.setup();
    let finishSave: (value: CodeModelPreferencesDto) => void = () => undefined;
    const onSavePreferences = vi.fn(
      () => new Promise<CodeModelPreferencesDto>((resolve) => { finishSave = resolve; })
    );
    const onPreferencesSaved = vi.fn();
    const shared = {
      agentId: 'codex' as const,
      agentName: 'Codex',
      models,
      selectedModelId: 'gpt-sol',
      selections: [],
      onSelect: () => undefined,
      onSavePreferences,
      onPreferencesSaved,
      isCompact: false,
    };
    const { rerender } = render(<CodeModelPanel {...shared} preferences={preferences} />);
    await user.click(screen.getByRole('button', { name: '收藏 GPT Sol' }));
    rerender(
      <CodeModelPanel
        {...shared}
        preferences={{ ...preferences, favoriteModels: ['gpt-luna'], revision: 4 }}
      />
    );
    await act(async () => finishSave({ ...preferences, favoriteModels: ['gpt-sol'], revision: 3 }));
    expect(screen.getByRole('button', { name: '取消收藏 GPT Luna' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '收藏 GPT Sol' })).toBeInTheDocument();
    expect(onPreferencesSaved).not.toHaveBeenCalled();
  });

  it('StrictMode 下 409 后能完成偏好重读并刷新提示', async () => {
    const user = userEvent.setup();
    const onLoadPreferences = vi.fn(async () => ({ ...preferences, revision: 3 }));
    const onRefresh = vi.fn();
    const onSavePreferences = vi.fn(async () => {
      throw new ApiClientError(409, {
        code: 'CONFLICT', message: 'conflict', userMessage: '冲突',
      });
    });
    render(
      <StrictMode>
        <CodeModelPanel
          agentId="codex"
          agentName="Codex"
          models={models}
          preferences={preferences}
          selectedModelId="gpt-sol"
          selections={[]}
          onSelect={() => undefined}
          onLoadPreferences={onLoadPreferences}
          onSavePreferences={onSavePreferences}
          onRefresh={onRefresh}
          isCompact={false}
        />
      </StrictMode>
    );
    await user.click(screen.getByRole('button', { name: '收藏 GPT Sol' }));
    expect(
      await screen.findByText('另一台设备刚改过模型设置，已刷新；请确认后再次操作')
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '收藏 GPT Sol' })).toBeEnabled();
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it('StrictMode 下首次读取偏好能结束加载', async () => {
    const onLoadPreferences = vi.fn(async () => preferences);
    render(
      <StrictMode>
        <CodeModelPanel
          agentId="codex"
          agentName="Codex"
          models={models}
          preferences={null}
          selectedModelId="gpt-sol"
          selections={[]}
          onSelect={() => undefined}
          onLoadPreferences={onLoadPreferences}
          onSavePreferences={async () => preferences}
          isCompact={false}
        />
      </StrictMode>
    );
    await waitFor(() => expect(screen.getByRole('button', { name: '收藏 GPT Sol' })).toBeEnabled());
    expect(screen.queryByText('正在读取模型偏好…')).not.toBeInTheDocument();
  });

  it('500/网络失败时回滚并保留原选择，不阻塞模型/档位', async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    const onSavePreferences = vi.fn(async () => {
      throw new ApiClientError(500, {
        code: 'INTERNAL',
        message: 'Internal Server Error',
        userMessage: '网络不太顺畅，请稍后再试',
      });
    });
    render(
      <CodeModelPanel
        agentId="codex"
        agentName="Codex"
        models={models}
        preferences={preferences}
        selectedModelId="gpt-sol"
        selections={[{ id: 'reasoningEffort', value: 'medium' }]}
        onSelect={onSelect}
        onSavePreferences={onSavePreferences}
        isCompact={false}
      />
    );

    await user.click(screen.getByRole('button', { name: '隐藏 GPT Luna' }));
    expect(
      await screen.findByText('网络不太顺畅，请稍后再试')
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'GPT Luna' })
    ).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'High' }));
    expect(onSelect).toHaveBeenCalledWith('gpt-sol', [
      { id: 'reasoningEffort', value: 'high' },
    ]);
  });

  it('旧服务端 409 后会重新读取偏好，避免卡在旧 revision', async () => {
    const user = userEvent.setup();
    const onLoadPreferences = vi.fn()
      .mockResolvedValueOnce(preferences)
      .mockResolvedValueOnce({ ...preferences, revision: 3 });
    const onSavePreferences = vi.fn(async () => {
      throw new ApiClientError(409, {
        code: 'CONFLICT',
        message: 'conflict',
        userMessage: '另一台设备刚改过模型偏好，请刷新后重试',
      });
    });
    render(
      <CodeModelPanel
        agentId="codex"
        agentName="Codex"
        models={models}
        preferences={null}
        selectedModelId="gpt-sol"
        selections={[{ id: 'reasoningEffort', value: 'medium' }]}
        onSelect={() => undefined}
        onLoadPreferences={onLoadPreferences}
        onSavePreferences={onSavePreferences}
        isCompact={false}
      />
    );

    await waitFor(() => {
      expect(onLoadPreferences).toHaveBeenCalledTimes(1);
    });
    await user.click(screen.getByRole('button', { name: '收藏 GPT Sol' }));
    await waitFor(() => {
      expect(onLoadPreferences).toHaveBeenCalledTimes(2);
    });
    expect(
      screen.getByText('另一台设备刚改过模型设置，已刷新；请确认后再次操作')
    ).toBeInTheDocument();
  });

  it.each(['失败', '旧版本'] as const)('旧服务端冲突重读返回%s后可手动刷新并使用新版本重试', async (outcome) => {
    const user = userEvent.setup();
    const onLoadPreferences = vi.fn().mockResolvedValueOnce(preferences);
    if (outcome === '失败') onLoadPreferences.mockRejectedValueOnce(new Error('network failure'));
    else onLoadPreferences.mockResolvedValueOnce({ ...preferences, revision: 1 });
    onLoadPreferences.mockResolvedValueOnce({ ...preferences, favoriteModels: ['gpt-luna'], revision: 3 });
    const onSavePreferences = vi.fn()
      .mockRejectedValueOnce(new ApiClientError(409, {
        code: 'CONFLICT', message: 'conflict', userMessage: '冲突',
      }))
      .mockImplementationOnce(async (patch: CodeModelPreferencePatch) => ({
        ...preferences, ...patch, revision: 4,
      }));
    render(
      <CodeModelPanel
        agentId="codex"
        agentName="Codex"
        models={models}
        preferences={null}
        selectedModelId="gpt-sol"
        selections={[]}
        onSelect={() => undefined}
        onLoadPreferences={onLoadPreferences}
        onSavePreferences={onSavePreferences}
        onRefresh={() => undefined}
        isCompact={false}
      />
    );
    await waitFor(() => expect(screen.getByRole('button', { name: '收藏 GPT Sol' })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: '收藏 GPT Sol' }));
    await screen.findByText(outcome === '失败'
      ? '另一台设备刚改过模型设置，刷新失败；请检查网络后重试'
      : '另一台设备刚改过模型设置，读取到旧数据；请刷新后重试');
    expect(screen.getByRole('button', { name: '收藏 GPT Sol' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: '刷新模型目录' }));
    await screen.findByText('另一台设备刚改过模型设置，已刷新；请确认后再次操作');
    await user.click(screen.getByRole('button', { name: '收藏 GPT Sol' }));
    expect(onLoadPreferences).toHaveBeenCalledTimes(3);
    expect(onSavePreferences).toHaveBeenLastCalledWith(
      expect.objectContaining({ favoriteModels: ['gpt-luna', 'gpt-sol'] }), 3
    );
  });

  it('初次读取偏好失败时无目录刷新接口也能重试', async () => {
    const user = userEvent.setup();
    const onLoadPreferences = vi.fn()
      .mockRejectedValueOnce(new Error('network failure'))
      .mockResolvedValueOnce(preferences);
    render(
      <CodeModelPanel
        agentId="codex"
        agentName="Codex"
        models={models}
        preferences={null}
        selectedModelId="gpt-sol"
        selections={[]}
        onSelect={() => undefined}
        onLoadPreferences={onLoadPreferences}
        onSavePreferences={async (patch) => ({ ...preferences, ...patch, revision: 3 })}
        isCompact={false}
      />
    );
    const retry = await screen.findByRole('button', { name: '重新读取模型偏好' });
    expect(screen.getByRole('button', { name: '收藏 GPT Sol' })).toBeDisabled();
    await user.click(retry);
    await waitFor(() => expect(screen.getByRole('button', { name: '收藏 GPT Sol' })).toBeEnabled());
    expect(onLoadPreferences).toHaveBeenCalledTimes(2);
  });

  it('旧服务端无偏好快照时按需读取一次，保存沿用读取到的 revision', async () => {
    const user = userEvent.setup();
    const loaded: CodeModelPreferencesDto = {
      ...preferences,
      hiddenModels: ['gpt-luna'],
      revision: 5,
    };
    const onLoadPreferences = vi.fn(async () => loaded);
    const onSavePreferences = vi.fn(async (patch: CodeModelPreferencePatch) => ({
      ...loaded,
      ...patch,
      revision: 6,
    }));
    render(
      <CodeModelPanel
        agentId="codex"
        agentName="Codex"
        models={models}
        preferences={null}
        selectedModelId="gpt-sol"
        selections={[{ id: 'reasoningEffort', value: 'medium' }]}
        onSelect={() => undefined}
        onLoadPreferences={onLoadPreferences}
        onSavePreferences={onSavePreferences}
        isCompact={false}
      />
    );

    await waitFor(() => {
      expect(onLoadPreferences).toHaveBeenCalledTimes(1);
    });
    expect(
      screen.queryByRole('button', { name: 'GPT Luna' })
    ).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '收藏 GPT Sol' }));
    expect(onSavePreferences).toHaveBeenCalledWith(
      {
        hiddenModels: ['gpt-luna'],
        favoriteModels: ['gpt-sol'],
        modelOrder: [],
      },
      5
    );
  });

  it('偏好不可用时只读提示，但仍可选模型/档位', async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    render(
      <CodeModelPanel
        agentId="codex"
        agentName="Codex"
        models={models}
        preferences={null}
        selectedModelId="gpt-sol"
        selections={[{ id: 'reasoningEffort', value: 'medium' }]}
        onSelect={onSelect}
        isCompact={false}
      />
    );

    expect(
      screen.getByText(
        '当前服务端未返回偏好快照；可先选模型/档位，收藏/隐藏请到设置页管理。'
      )
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '收藏 GPT Sol' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'GPT Luna' }));
    expect(onSelect).toHaveBeenCalledWith('gpt-luna', [
      { id: 'reasoningEffort', value: 'medium' },
    ]);
  });

  it('目录为空时显示原因，不伪造模型', () => {
    render(
      <CodeModelPanel
        agentId="cursor"
        agentName="Cursor"
        models={[]}
        preferences={preferences}
        catalog={{
          source: 'cursor-sdk',
          fetchedAt: new Date().toISOString(),
          stale: true,
          note: '上次成功目录',
        }}
        selectedModelId=""
        selections={[]}
        emptyHint="未探测到模型列表"
        onSelect={() => undefined}
        isCompact={false}
      />
    );

    expect(
      screen.getByText('未探测到模型列表；将使用默认模型。')
    ).toBeInTheDocument();
    expect(
      screen.getByText('可能已过期：上次成功目录')
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /gpt|sonnet/i })
    ).not.toBeInTheDocument();
  });
});
