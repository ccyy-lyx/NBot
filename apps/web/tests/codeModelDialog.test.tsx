import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import type { CodeModelOptionSelection } from '@nbot/shared';
import { describe, expect, it, vi } from 'vitest';
import type {
  CodeAgentModelDto,
  CodeModelPreferencesDto,
} from '@nbot/shared';
import {
  CodeModelDialog,
  CodeModelTrigger,
} from '../src/components/CodeModelDialog';
import { ApiClientError } from '../src/lib/api';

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

function MobileHarness({
  onSelect,
  onSave,
  onLoad,
}: {
  onSelect: (id: string, options: CodeModelOptionSelection[]) => void;
  onSave?: () => Promise<CodeModelPreferencesDto>;
  onLoad?: () => Promise<CodeModelPreferencesDto | null>;
}) {
  const [open, setOpen] = useState(true);
  const [modelId, setModelId] = useState('gpt-sol');
  const [selections, setSelections] = useState<CodeModelOptionSelection[]>([]);
  return (
    <CodeModelDialog
      open={open}
      onClose={() => setOpen(false)}
      agentId="codex"
      agentName="Codex"
      models={models}
      preferences={preferences}
      selectedModelId={modelId}
      selections={selections}
      onSelect={(id, options) => {
        setModelId(id);
        setSelections(options);
        onSelect(id, options);
      }}
      onSavePreferences={onSave}
      onLoadPreferences={onLoad}
    />
  );
}

function PendingHarness({
  onSave,
  onLoad,
}: {
  onSave: () => Promise<CodeModelPreferencesDto>;
  onLoad?: () => Promise<CodeModelPreferencesDto | null>;
}) {
  const [open, setOpen] = useState(true);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>重新打开</button>
      <CodeModelDialog
        open={open}
        onClose={() => setOpen(false)}
        agentId="codex"
        agentName="Codex"
        models={models}
        preferences={preferences}
        selectedModelId="gpt-sol"
        selections={[]}
        onSelect={() => undefined}
        onSavePreferences={onSave}
        onLoadPreferences={onLoad}
      />
    </>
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

  it('390px 先选模型再选档位，完成关闭弹层', async () => {
    const user = userEvent.setup();
    const originalWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      value: 390,
    });
    const onSelect = vi.fn();
    try {
      render(<MobileHarness onSelect={onSelect} />);
      expect(screen.getByText('1/2 选择模型')).toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: 'GPT Sol' }));
      expect(screen.getByText('2/2 选择档位')).toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: 'High' }));
      expect(onSelect).toHaveBeenCalledWith('gpt-sol', [
        { id: 'reasoningEffort', value: 'high' },
      ]);
      await user.click(screen.getByRole('button', { name: '完成' }));
      expect(
        screen.queryByRole('dialog', { name: '模型与档位' })
      ).not.toBeInTheDocument();
    } finally {
      Object.defineProperty(window, 'innerWidth', {
        configurable: true,
        value: originalWidth,
      });
    }
  });

  it('390px 第二步仍显示冲突提示和重新读取入口', async () => {
    const user = userEvent.setup();
    const originalWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    try {
      const onSave = vi.fn(async () => {
        throw new ApiClientError(409, {
          code: 'CONFLICT', message: 'conflict', userMessage: '冲突',
        });
      });
      const onLoad = vi.fn(async () => {
        throw new Error('network failure');
      });
      render(<MobileHarness onSelect={vi.fn()} onSave={onSave} onLoad={onLoad} />);
      await user.click(screen.getByRole('button', { name: '收藏 GPT Sol' }));
      await waitFor(() =>
        expect(screen.getByText('另一台设备刚改过模型设置，刷新失败；请检查网络后重试')).toBeInTheDocument()
      );
      await user.click(screen.getByRole('button', { name: 'GPT Sol' }));
      expect(screen.getByText('2/2 选择档位')).toBeInTheDocument();
      expect(
        screen.getByText('另一台设备刚改过模型设置，刷新失败；请检查网络后重试')
      ).toBeInTheDocument();
      expect(screen.getByRole('button', { name: '重新读取' })).toBeInTheDocument();
    } finally {
      Object.defineProperty(window, 'innerWidth', {
        configurable: true,
        value: originalWidth,
      });
    }
  });

  it('手机完成后重开从第一步开始且清除上次搜索', async () => {
    const user = userEvent.setup();
    const originalWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    try {
      render(<Harness onSelect={vi.fn()} />);
      const trigger = screen.getByRole('button', { name: '选择模型与档位' });
      await user.click(trigger);
      await user.type(screen.getByLabelText('搜索模型'), 'sol');
      await user.click(screen.getByRole('button', { name: 'GPT Sol' }));
      expect(screen.getByText('2/2 选择档位')).toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: '完成' }));
      await user.click(trigger);
      expect(screen.getByText('1/2 选择模型')).toBeInTheDocument();
      expect(screen.getByLabelText('搜索模型')).toHaveValue('');
      expect(screen.getByRole('button', { name: 'GPT Sol' })).toBeInTheDocument();
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: originalWidth });
    }
  });

  it('保存期间关闭再打开仍保持保存中，并应用迟到的保存结果', async () => {
    const user = userEvent.setup();
    let finishSave: (value: CodeModelPreferencesDto) => void = () => undefined;
    const onSave = vi.fn(
      () => new Promise<CodeModelPreferencesDto>((resolve) => { finishSave = resolve; })
    );
    render(<PendingHarness onSave={onSave} />);
    await user.click(screen.getByRole('button', { name: '收藏 GPT Sol' }));
    await user.click(screen.getByRole('button', { name: '关闭模型选择器' }));
    await user.click(screen.getByRole('button', { name: '重新打开' }));
    expect(screen.getByRole('button', { name: '取消收藏 GPT Sol' })).toBeDisabled();
    await act(async () => finishSave({ ...preferences, favoriteModels: ['gpt-sol'], revision: 2 }));
    expect(screen.getByRole('button', { name: '取消收藏 GPT Sol' })).toBeEnabled();
    expect(onSave).toHaveBeenCalledTimes(1);
  });

  it('冲突重读期间关闭再打开仍禁止用旧版本保存', async () => {
    const user = userEvent.setup();
    let finishReload: (value: CodeModelPreferencesDto) => void = () => undefined;
    const onLoad = vi.fn(
      () => new Promise<CodeModelPreferencesDto>((resolve) => { finishReload = resolve; })
    );
    const onSave = vi.fn(async () => {
      throw new ApiClientError(409, {
        code: 'CONFLICT', message: 'conflict', userMessage: '冲突',
      });
    });
    render(<PendingHarness onSave={onSave} onLoad={onLoad} />);
    await user.click(screen.getByRole('button', { name: '收藏 GPT Sol' }));
    await waitFor(() => expect(onLoad).toHaveBeenCalledTimes(1));
    await user.click(screen.getByRole('button', { name: '关闭模型选择器' }));
    await user.click(screen.getByRole('button', { name: '重新打开' }));
    expect(screen.getByRole('button', { name: '收藏 GPT Sol' })).toBeDisabled();
    await act(async () => finishReload({ ...preferences, revision: 2 }));
    expect(screen.getByRole('button', { name: '收藏 GPT Sol' })).toBeEnabled();
    expect(onSave).toHaveBeenCalledTimes(1);
  });
});
