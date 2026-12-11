import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ComposerBar } from '../src/components/ComposerBar';
import type { NBotApiClient } from '../src/lib/api';

const api = {} as unknown as NBotApiClient;

describe('S4 Code 输入区两层布局与键盘契约', () => {
  it('Code 布局为上下两层，输入框独占一行且控件分行', () => {
    render(
      <ComposerBar
        api={api}
        layout="code"
        draft="看一下当前目录"
        onDraftChange={() => undefined}
        onSend={vi.fn()}
        leftSlot={<span>附件</span>}
        metaSlot={<span>工作区/工作流</span>}
        rightSlot={<span>模型/档位</span>}
      />
    );
    const shell = screen.getByTestId('composer-shell');
    expect(shell.className).toContain('flex-col');
    const textarea = screen.getByLabelText('消息输入框');
    expect(textarea.className).toContain('w-full');
    expect(screen.getByText('工作区/工作流')).toBeTruthy();
    expect(screen.getByText('附件')).toBeTruthy();
    expect(screen.getByText('模型/档位')).toBeTruthy();
    // O4：底行永不换行，附件在左、动作固定在右
    expect(screen.getByText('模型/档位').closest('.flex-nowrap')).not.toBeNull();
    expect(screen.getByLabelText('按住说话').className).not.toContain('hidden');
  });

  it('Enter 发送、Shift+Enter 换行、输入法选词不发送', async () => {
    const onSend = vi.fn(async () => undefined);
    render(
      <ComposerBar
        api={api}
        layout="code"
        draft="任务"
        onDraftChange={() => undefined}
        onSend={onSend}
      />
    );
    const textarea = screen.getByLabelText('消息输入框');
    fireEvent.keyDown(textarea, { key: 'Enter', shiftKey: true });
    expect(onSend).not.toHaveBeenCalled();
    fireEvent.keyDown(textarea, { key: 'Enter', isComposing: true });
    expect(onSend).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.keyDown(textarea, { key: 'Enter' });
    });
    expect(onSend).toHaveBeenCalledTimes(1);
  });

  it('离线/空内容时发送按钮禁用，保留草稿', () => {
    render(
      <ComposerBar
        api={api}
        layout="code"
        draft=""
        disabled
        disabledHint="主力电脑离线，请先开机连接"
        onDraftChange={() => undefined}
        onSend={vi.fn()}
      />
    );
    const textarea = screen.getByLabelText('消息输入框');
    expect((textarea as HTMLTextAreaElement).disabled).toBe(true);
    expect(
      (screen.getByLabelText('发送消息') as HTMLButtonElement).disabled
    ).toBe(true);
    expect(screen.getAllByText('主力电脑离线，请先开机连接').length).toBeGreaterThan(0);
  });
});
