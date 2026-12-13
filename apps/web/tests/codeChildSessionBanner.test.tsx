import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { CodeChildSessionBanner } from '../src/components/CodeChildSessionBanner';

describe('B2-6 CodeChildSessionBanner', () => {
  it('显示子任务身份与父会话标题，可返回父会话', () => {
    const onBack = vi.fn();
    render(
      <CodeChildSessionBanner parentTitle="主任务" onBackToParent={onBack} />
    );
    expect(screen.getByText(/子任务 · 父会话《主任务》/)).toBeInTheDocument();
    fireEvent.click(screen.getByText('返回父会话'));
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it('缺父标题时仍显示子任务身份', () => {
    render(<CodeChildSessionBanner />);
    expect(screen.getByText('子任务')).toBeInTheDocument();
    expect(screen.queryByText('返回父会话')).toBeNull();
  });
});
