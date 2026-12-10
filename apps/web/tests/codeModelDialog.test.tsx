import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type {
  CodeAgentModelDto,
  CodeModelPreferencesDto,
} from '@nbot/shared';
import {
  CodeModelDialog,
  CodeModelTrigger,
} from '../src/components/CodeModelDialog';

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
];

const preferences: CodeModelPreferencesDto = {
  agentId: 'codex',
  hiddenModels: [],
  favoriteModels: [],
  modelOrder: [],
  revision: 1,
  updatedAt: '',
};

function Harness({ onSelect }: { onSelect: (id: string, options: unknown[]) => void }) {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <CodeModelTrigger
        agentId="codex"
        agentName="Codex"
        models={models}
        selectedModelId="gpt-sol"
        selections={[{ id: 'reasoningEffort', value: 'medium' }]}
        onClick={() => setOpen(true)}
      />
      <CodeModelDialog
        open={open}
        onClose={() => setOpen(false)}
        agentId="codex"
        agentName="Codex"
        models={models}
        preferences={preferences}
        selectedModelId="gpt-sol"
        selections={[{ id: 'reasoningEffort', value: 'medium' }]}
        onSelect={onSelect}
      />
    </div>
  );
}

describe('CodeModelDialog 草稿页居中弹层', () => {
  it('触发器打开居中选择器，点模型回传选择，关闭按钮可收起', async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    render(<Harness onSelect={onSelect} />);

    await user.click(screen.getByRole('button', { name: '选择模型与档位' }));
    const dialog = screen.getByRole('dialog', { name: '模型与档位' });
    expect(dialog).toBeInTheDocument();
    expect(screen.getByLabelText('搜索模型')).toBeInTheDocument();
    expect(screen.getByText('Reasoning')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'GPT Sol' }));
    expect(onSelect).toHaveBeenCalledWith('gpt-sol', [
      { id: 'reasoningEffort', value: 'medium' },
    ]);

    await user.click(screen.getByRole('button', { name: '关闭模型选择器' }));
    await waitFor(() => {
      expect(
        screen.queryByRole('dialog', { name: '模型与档位' })
      ).not.toBeInTheDocument();
    });
  });
});
