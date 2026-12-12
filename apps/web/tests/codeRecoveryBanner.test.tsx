import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CodeRecoveryDto } from '@nbot/shared';
import { CodeRecoveryBanner } from '../src/components/CodeRecoveryBanner';

function recovery(
  overrides: Partial<CodeRecoveryDto> = {}
): CodeRecoveryDto {
  return {
    sessionId: 'session-1',
    status: 'recovering',
    error: null,
    accountHash: null,
    checkedAt: null,
    ...overrides,
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('B2-4 CodeRecoveryBanner', () => {
  it('断线后待恢复时显示说明，允许重试或确认放弃并新建', () => {
    vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
    const onRetry = vi.fn();
    const onAbandon = vi.fn();
    render(
      <CodeRecoveryBanner
        recovery={recovery({ status: 'pending' })}
        onRetry={onRetry}
        onAbandon={onAbandon}
      />
    );
    expect(screen.getByText(/断线.*待恢复校验/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '重试恢复' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: '放弃并新建' }));
    expect(onAbandon).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '放弃并新建' }));
    expect(onAbandon).toHaveBeenCalledTimes(1);
    expect(window.confirm).toHaveBeenCalledWith(expect.stringMatching(/草稿.*摘要/));
  });

  it('恢复操作进行中，待恢复状态的操作不能重复触发', () => {
    const onRetry = vi.fn();
    const onAbandon = vi.fn();
    render(
      <CodeRecoveryBanner
        recovery={recovery({ status: 'pending' })}
        busy
        onRetry={onRetry}
        onAbandon={onAbandon}
      />
    );
    expect(screen.getByRole('button', { name: '重试恢复' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '放弃并新建' })).toBeDisabled();
  });

  it('待恢复时保留并显示服务端说明的阻断原因', () => {
    render(
      <CodeRecoveryBanner
        recovery={recovery({ status: 'pending', error: '主力电脑离线，无法恢复' })}
      />
    );
    expect(screen.getByText(/主力电脑离线，无法恢复/)).toBeInTheDocument();
  });

  it('恢复中只展示进度，不提供操作', () => {
    render(<CodeRecoveryBanner recovery={recovery()} />);
    expect(screen.getByText('正在恢复上次原生会话…')).toBeInTheDocument();
    expect(screen.queryByText('重试恢复')).toBeNull();
    expect(screen.queryByText('仍然继续')).toBeNull();
  });

  it('账号阻断时确认继续与放弃都需二次确认', () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    const onConfirm = vi.fn();
    const onAbandon = vi.fn();
    render(
      <CodeRecoveryBanner
        recovery={recovery({
          status: 'recovery_blocked',
          error: 'provider 账号与上次不一致',
        })}
        onConfirm={onConfirm}
        onAbandon={onAbandon}
      />
    );
    expect(screen.getByText(/账号与当前不一致或无法校验/)).toBeInTheDocument();
    expect(screen.getByText(/provider 账号与上次不一致/)).toBeInTheDocument();
    fireEvent.click(screen.getByText('仍然继续'));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByText('放弃并新建'));
    expect(onAbandon).toHaveBeenCalledTimes(1);
    expect(window.confirm).toHaveBeenCalledTimes(2);
  });

  it('恢复失败可重试或放弃，错误原因可见', () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    const onRetry = vi.fn();
    const onAbandon = vi.fn();
    render(
      <CodeRecoveryBanner
        recovery={recovery({
          status: 'recovery_failed',
          error: '原生线程已失效',
        })}
        onRetry={onRetry}
        onAbandon={onAbandon}
      />
    );
    expect(screen.getByText(/原生线程已失效/)).toBeInTheDocument();
    expect(screen.getByText(/工具结果未知/)).toBeInTheDocument();
    fireEvent.click(screen.getByText('重试恢复'));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('恢复成功展示提示并在 4 秒后自动关闭', () => {
    vi.useFakeTimers();
    const onDismiss = vi.fn();
    render(
      <CodeRecoveryBanner
        recovery={recovery({ status: 'recovered', accountHash: 'hash-a' })}
        onDismiss={onDismiss}
      />
    );
    expect(screen.getByText(/已恢复上次原生会话/)).toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(4000);
    });
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('已放弃的会话保留摘要接力入口，等待主人主动打开草稿', () => {
    vi.useFakeTimers();
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    const onDismiss = vi.fn();
    const onAbandon = vi.fn();
    render(
      <CodeRecoveryBanner
        recovery={recovery({ status: 'reset_required' })}
        onDismiss={onDismiss}
        onAbandon={onAbandon}
      />
    );
    act(() => vi.advanceTimersByTime(5000));
    expect(onDismiss).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '新建并带摘要' }));
    expect(onAbandon).toHaveBeenCalledTimes(1);
  });
});
