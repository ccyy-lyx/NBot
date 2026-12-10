import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type {
  CodeAgentModelDto,
  CodeModelPreferencesDto,
} from '@nbot/shared';
import { CodeModelPanel } from '../src/components/CodeModelPanel';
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
});
