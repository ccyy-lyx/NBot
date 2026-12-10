import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { InjectionPreviewModal } from '../src/components/InjectionPreviewModal';

const previewMock = vi.hoisted(() => vi.fn());

vi.mock('../src/context/AuthContext', () => ({
  useAuth: () => ({
    api: { previewCodeInjection: previewMock },
  }),
}));

describe('S9 设置页注入内容只读预览', () => {
  it('打开后显示来源、版本与只读正文，切换技能重新读取', async () => {
    const user = userEvent.setup();
    previewMock.mockResolvedValue({
      finalPrompt: '【NBot 内置编程工作流运行时指令】\n技能：auto\n【主人原始任务指令】\n示例任务',
      sources: ['固定前导', '内置 AGENTS.md 入口门禁摘要'],
      bundleVersion: 'cf-abc123',
      detectedProjectRules: ['AGENTS.md'],
      truncated: false,
    });
    render(<InjectionPreviewModal open onClose={vi.fn()} />);
    expect(await screen.findByText(/NBot 内置编程工作流运行时指令/)).toBeTruthy();
    expect(screen.getByText(/cf-abc123/)).toBeTruthy();
    expect(screen.getByText('固定前导')).toBeTruthy();
    expect(screen.getByText(/不写项目文件/)).toBeTruthy();

    await user.selectOptions(screen.getByLabelText('技能'), 'wf-review');
    await waitFor(() =>
      expect(previewMock).toHaveBeenLastCalledWith({ skill: 'wf-review' })
    );
  });

  it('Worker 离线显示人话错误，不显示假内容', async () => {
    previewMock.mockRejectedValue(new Error('offline'));
    render(<InjectionPreviewModal open onClose={vi.fn()} />);
    expect(
      await screen.findByText(/无法读取注入内容，请确认主力电脑在线后重试/)
    ).toBeTruthy();
  });

  it('没有可预览内容时显示空态说明', async () => {
    previewMock.mockResolvedValue({
      finalPrompt: '',
      sources: [],
      bundleVersion: 'cf-empty',
      detectedProjectRules: [],
      truncated: false,
    });
    render(<InjectionPreviewModal open onClose={vi.fn()} />);
    expect(
      await screen.findByText(/当前没有可预览的注入内容/)
    ).toBeTruthy();
  });
});
