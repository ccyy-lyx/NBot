import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { CodeAgentModelDto } from '@nbot/shared';
import {
  CodeModelPicker,
  defaultSelectionsForModel,
} from '../src/components/CodeModelPicker';

const model: CodeAgentModelDto = {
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
        { value: 'xhigh', label: 'Extra High' },
        { value: 'max', label: 'Max' },
        { value: 'ultra', label: 'Ultra' },
      ],
      defaultValue: 'medium',
      source: 'provider',
    },
    {
      id: 'contextWindow',
      label: 'Context',
      kind: 'select',
      role: 'context',
      values: [
        { value: '272k', label: '272K' },
        { value: '1m', label: '1M' },
      ],
      defaultValue: '272k',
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
      source: 'provider',
    },
  ],
};

describe('S3 模型选择器：只渲染模型真实声明的档位', () => {
  it('展示六档 Reasoning、Context 与 Fast，并把选择回传给父组件', async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    render(
      <CodeModelPicker
        agentId="codex"
        agentName="Codex"
        models={[model]}
        selectedModelId="gpt-sol"
        selections={[]}
        onSelect={onSelect}
      />
    );

    await user.click(
      screen.getByRole('button', { name: '选择模型与档位' })
    );
    const dialog = screen.getByRole('dialog', { name: '模型与档位' });

    expect(within(dialog).getByText('GPT Sol')).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Low' })).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Ultra' })).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: '272K' })).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: '1M' })).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: '快速' })).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: '优先' })).toBeInTheDocument();

    await user.click(within(dialog).getByRole('button', { name: 'Ultra' }));
    expect(onSelect).toHaveBeenCalledWith('gpt-sol', [
      { id: 'reasoningEffort', value: 'ultra' },
    ]);
  });

  it('切到不声明 Ultra 的模型时不显示 Ultra，避免把 A 的档位带到 B', async () => {
    const user = userEvent.setup();
    const luna: CodeAgentModelDto = {
      id: 'gpt-luna',
      name: 'GPT Luna',
      options: [
        {
          id: 'reasoningEffort',
          label: 'Reasoning',
          kind: 'select',
          role: 'reasoning',
          values: ['low', 'medium', 'high', 'xhigh', 'max'].map((value) => ({
            value,
            label:
              value === 'xhigh'
                ? 'Extra High'
                : value.charAt(0).toUpperCase() + value.slice(1),
          })),
          defaultValue: 'medium',
          source: 'provider',
        },
      ],
    };
    render(
      <CodeModelPicker
        agentId="codex"
        agentName="Codex"
        models={[model, luna]}
        selectedModelId="gpt-luna"
        selections={[{ id: 'reasoningEffort', value: 'medium' }]}
        onSelect={() => undefined}
      />
    );
    await user.click(
      screen.getByRole('button', { name: '选择模型与档位' })
    );
    const dialog = screen.getByRole('dialog', { name: '模型与档位' });
    expect(
      within(dialog).queryByRole('button', { name: 'Ultra' })
    ).not.toBeInTheDocument();
    expect(
      within(dialog).getByRole('button', { name: 'Max' })
    ).toBeInTheDocument();
  });

  it('Context 选“默认”时移除该档位，而不是回传 provider 不认识的 default 值', async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    render(
      <CodeModelPicker
        agentId="codex"
        agentName="Codex"
        models={[model]}
        selectedModelId="gpt-sol"
        selections={[
          { id: 'reasoningEffort', value: 'medium' },
          { id: 'contextWindow', value: '272k' },
        ]}
        onSelect={onSelect}
      />
    );
    await user.click(
      screen.getByRole('button', { name: '选择模型与档位' })
    );
    const dialog = screen.getByRole('dialog', { name: '模型与档位' });
    await user.click(within(dialog).getByRole('button', { name: '默认' }));
    expect(onSelect).toHaveBeenCalledWith('gpt-sol', [
      { id: 'reasoningEffort', value: 'medium' },
    ]);
  });

  it('默认模型行可清除模型，保留历史会话的默认行为', async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    render(
      <CodeModelPicker
        agentId="codex"
        agentName="Codex"
        models={[model]}
        selectedModelId="gpt-sol"
        selections={[{ id: 'reasoningEffort', value: 'ultra' }]}
        onSelect={onSelect}
      />
    );
    await user.click(
      screen.getByRole('button', { name: '选择模型与档位' })
    );
    const dialog = screen.getByRole('dialog', { name: '模型与档位' });
    await user.click(
      within(dialog).getByRole('button', {
        name: /默认模型（由助手决定）/,
      })
    );
    expect(onSelect).toHaveBeenCalledWith('', []);
  });

  it('非当前模型的 chips 使用自己的默认档位，不串当前模型的 Ultra', async () => {
    const user = userEvent.setup();
    const luna: CodeAgentModelDto = {
      id: 'gpt-luna',
      name: 'GPT Luna',
      options: [
        {
          id: 'reasoningEffort',
          label: 'Reasoning',
          kind: 'select',
          role: 'reasoning',
          values: [
            { value: 'low', label: 'Low' },
            { value: 'medium', label: 'Medium' },
            { value: 'max', label: 'Max' },
          ],
          defaultValue: 'medium',
          source: 'provider',
        },
      ],
    };
    render(
      <CodeModelPicker
        agentId="codex"
        agentName="Codex"
        models={[model, luna]}
        selectedModelId="gpt-sol"
        selections={[{ id: 'reasoningEffort', value: 'ultra' }]}
        onSelect={() => undefined}
      />
    );
    await user.click(
      screen.getByRole('button', { name: '选择模型与档位' })
    );
    const dialog = screen.getByRole('dialog', { name: '模型与档位' });
    const lunaRow = within(dialog).getByRole('button', { name: /GPT Luna/ });
    expect(lunaRow).not.toHaveTextContent('Ultra');
    expect(lunaRow).toHaveTextContent('Medium');
  });

  it('display stale warning and keep explicit reason when directory is unavailable', async () => {
    const user = userEvent.setup();
    render(
      <CodeModelPicker
        agentId="cursor"
        agentName="Cursor"
        models={[]}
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
      />
    );

    await user.click(
      screen.getByRole('button', { name: '选择模型与档位' })
    );
    const dialog = screen.getByRole('dialog', { name: '模型与档位' });
    expect(
      within(dialog).getByText('可能已过期：上次成功目录')
    ).toBeInTheDocument();
    expect(
      within(dialog).getByText('未探测到模型列表；将使用默认模型。')
    ).toBeInTheDocument();
    expect(
      within(dialog).queryByRole('button', { name: /gpt|sonnet/i })
    ).not.toBeInTheDocument();
  });

  it('隐藏模型默认不展示，收藏模型排在最前', async () => {
    const user = userEvent.setup();
    const hidden: CodeAgentModelDto = {
      ...model,
      id: 'hidden-model',
      name: 'Hidden Model',
      hidden: true,
    };
    const favorite: CodeAgentModelDto = {
      ...model,
      id: 'fav-model',
      name: 'Favorite Model',
      favorite: true,
    };
    render(
      <CodeModelPicker
        agentId="codex"
        agentName="Codex"
        models={[model, hidden, favorite]}
        selectedModelId="gpt-sol"
        selections={[]}
        onSelect={() => undefined}
      />
    );

    await user.click(screen.getByRole('button', { name: '选择模型与档位' }));
    const dialog = screen.getByRole('dialog', { name: '模型与档位' });
    expect(within(dialog).queryByText('Hidden Model')).not.toBeInTheDocument();
    const text = dialog.textContent ?? '';
    expect(text.indexOf('Favorite Model')).toBeLessThan(
      text.indexOf('GPT Sol')
    );
  });

  it('旧 Worker 只有 Agent 级强度时，按兜底描述符渲染，不伪造 Context/Fast', () => {
    const legacy = defaultSelectionsForModel(
      { id: 'gpt-old', name: 'GPT Old' },
      ['Low', 'High']
    );
    expect(legacy).toEqual([{ id: 'reasoningEffort', value: 'Low' }]);
    expect(
      defaultSelectionsForModel({ id: 'gpt-old', name: 'GPT Old' })
    ).toEqual([]);
  });

  it('agy 同族思考档合并为一行，选档位回传真实 flat 模型 ID', async () => {
    const user = userEvent.setup();
    const agyModels: CodeAgentModelDto[] = [
      { id: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
      { id: 'gemini-4-neon-medium', name: 'Gemini 4 Neon (Medium)' },
      { id: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' },
      { id: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
    ];
    const onSelect = vi.fn();
    render(
      <CodeModelPicker
        agentId="agy"
        agentName="agy"
        models={agyModels}
        selectedModelId="gemini-4-neon-medium"
        selections={[]}
        onSelect={onSelect}
      />
    );

    await user.click(
      screen.getByRole('button', { name: '选择模型与档位' })
    );
    const dialog = screen.getByRole('dialog', { name: '模型与档位' });
    expect(within(dialog).getByText('Gemini 4 Neon')).toBeInTheDocument();
    expect(
      within(dialog).queryByText('Gemini 4 Neon (High)')
    ).not.toBeInTheDocument();
    expect(
      within(dialog).getByText('Orchestrator (Neon)')
    ).toBeInTheDocument();
    expect(
      within(dialog).getByRole('button', { name: 'Gemini 4 Neon High' })
    ).toBeInTheDocument();
    expect(
      within(dialog).getByRole('button', { name: 'Thinking High' })
    ).toBeInTheDocument();

    await user.click(
      within(dialog).getByRole('button', { name: 'Gemini 4 Neon High' })
    );
    expect(onSelect).toHaveBeenCalledWith('gemini-4-neon-high', []);
  });
});
