import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CodeModelSettingsCard } from '../src/components/CodeModelSettingsCard';
import { ApiClientError } from '../src/lib/api';

const mocks = vi.hoisted(() => ({
  api: {
    getCodeStatus: vi.fn(),
    listCodeModelPreferences: vi.fn(),
    saveCodeModelPreferences: vi.fn(),
  },
}));

vi.mock('../src/context/AuthContext', () => ({
  useAuth: () => ({ api: mocks.api }),
}));

const initialPreference = {
  agentId: 'codex',
  hiddenModels: [],
  favoriteModels: [],
  modelOrder: [],
  revision: 1,
  updatedAt: '',
};

function conflict() {
  return new ApiClientError(409, {
    code: 'CONFLICT',
    message: 'conflict',
    userMessage: '另一台设备刚改过模型偏好，请刷新后重试',
  });
}

describe('模型设置页并发冲突', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.api.getCodeStatus.mockResolvedValue({
      agents: { codex: { models: [{ id: 'gpt-sol', name: 'GPT Sol' }] } },
    });
    mocks.api.listCodeModelPreferences.mockResolvedValue({
      items: [initialPreference],
    });
  });

  it('冲突后刷新偏好并保留提示，重试使用新版本', async () => {
    const user = userEvent.setup();
    mocks.api.listCodeModelPreferences
      .mockResolvedValueOnce({ items: [initialPreference] })
      .mockResolvedValueOnce({
        items: [{ ...initialPreference, hiddenModels: ['gpt-sol'], revision: 2 }],
      });
    mocks.api.saveCodeModelPreferences
      .mockRejectedValueOnce(conflict())
      .mockResolvedValueOnce({ ...initialPreference, revision: 3 });

    render(<CodeModelSettingsCard />);
    await user.click(await screen.findByRole('button', { name: '隐藏 GPT Sol' }));

    expect(
      await screen.findByText('另一台设备刚改过模型设置，已刷新；请确认后再次操作')
    ).toBeInTheDocument();
    const showButton = await screen.findByRole('button', { name: '显示 GPT Sol' });
    expect(mocks.api.listCodeModelPreferences).toHaveBeenCalledTimes(2);
    await user.click(showButton);
    await waitFor(() => expect(mocks.api.saveCodeModelPreferences).toHaveBeenCalledTimes(2));
    expect(mocks.api.saveCodeModelPreferences).toHaveBeenLastCalledWith(
      'codex',
      expect.objectContaining({ expectedRevision: 2, hiddenModels: [] })
    );
  });

  it('冲突后刷新失败时禁用操作，刷新成功后才允许重试', async () => {
    const user = userEvent.setup();
    mocks.api.listCodeModelPreferences
      .mockResolvedValueOnce({ items: [initialPreference] })
      .mockRejectedValueOnce(new Error('network failure'))
      .mockResolvedValueOnce({
        items: [{ ...initialPreference, hiddenModels: ['gpt-sol'], revision: 2 }],
      });
    mocks.api.saveCodeModelPreferences
      .mockRejectedValueOnce(conflict())
      .mockResolvedValueOnce({ ...initialPreference, revision: 3 });

    render(<CodeModelSettingsCard />);
    await user.click(await screen.findByRole('button', { name: '隐藏 GPT Sol' }));

    expect(
      await screen.findByText('另一台设备刚改过模型设置，刷新失败；请检查网络后重试')
    ).toBeInTheDocument();
    const blocked = screen.getByRole('button', { name: '隐藏 GPT Sol' });
    expect(blocked).toBeDisabled();
    await user.click(blocked);
    expect(mocks.api.saveCodeModelPreferences).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole('button', { name: '刷新' }));
    const showButton = await screen.findByRole('button', { name: '显示 GPT Sol' });
    await waitFor(() => expect(showButton).toBeEnabled());
    await user.click(showButton);
    await waitFor(() =>
      expect(mocks.api.saveCodeModelPreferences).toHaveBeenCalledTimes(2)
    );
    expect(mocks.api.saveCodeModelPreferences).toHaveBeenLastCalledWith(
      'codex',
      expect.objectContaining({ expectedRevision: 2, hiddenModels: [] })
    );
  });

  it('冲突后重读仍是旧版本时不宣称已刷新，刷新到新版本后才恢复', async () => {
    const user = userEvent.setup();
    mocks.api.listCodeModelPreferences
      .mockResolvedValueOnce({ items: [initialPreference] })
      .mockResolvedValueOnce({ items: [initialPreference] })
      .mockResolvedValueOnce({
        items: [{ ...initialPreference, hiddenModels: ['gpt-sol'], revision: 2 }],
      });
    mocks.api.saveCodeModelPreferences.mockRejectedValueOnce(conflict());

    render(<CodeModelSettingsCard />);
    await user.click(await screen.findByRole('button', { name: '隐藏 GPT Sol' }));

    expect(
      await screen.findByText('读取到的偏好仍是旧版本，未完成刷新；请稍后再次刷新')
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '隐藏 GPT Sol' })).toBeDisabled();
    expect(screen.queryByText('另一台设备刚改过模型设置，已刷新；请确认后再次操作')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '刷新' }));
    const showButton = await screen.findByRole('button', { name: '显示 GPT Sol' });
    expect(showButton).toBeEnabled();
    expect(
      screen.queryByText('读取到的偏好仍是旧版本，未完成刷新；请稍后再次刷新')
    ).not.toBeInTheDocument();
  });

  it('较早开始的刷新迟到时不覆盖刚保存的偏好', async () => {
    const user = userEvent.setup();
    let finishStatus: (value: unknown) => void = () => undefined;
    let finishSave: (value: unknown) => void = () => undefined;
    const status = { agents: { codex: { models: [{ id: 'gpt-sol', name: 'GPT Sol' }] } } };
    mocks.api.getCodeStatus
      .mockResolvedValueOnce(status)
      .mockImplementationOnce(() => new Promise((resolve) => { finishStatus = resolve; }));
    mocks.api.saveCodeModelPreferences.mockImplementationOnce(
      () => new Promise((resolve) => { finishSave = resolve; })
    );

    render(<CodeModelSettingsCard />);
    await user.click(await screen.findByRole('button', { name: '隐藏 GPT Sol' }));
    await user.click(screen.getByRole('button', { name: '刷新' }));
    await act(async () => finishSave({ ...initialPreference, hiddenModels: ['gpt-sol'], revision: 2 }));
    await act(async () => finishStatus(status));
    expect(await screen.findByRole('button', { name: '显示 GPT Sol' })).toBeInTheDocument();
  });
});
