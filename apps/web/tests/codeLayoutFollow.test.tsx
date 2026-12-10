import { act, render, renderHook, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { useStreamFollow } from '../src/hooks/useStreamFollow';
import { MessageMeta } from '../src/components/message/MessageMeta';

function makeScroller() {
  const element = document.createElement('div');
  Object.defineProperty(element, 'scrollHeight', { configurable: true, value: 1000 });
  Object.defineProperty(element, 'clientHeight', { configurable: true, value: 400 });
  element.scrollTop = 600;
  element.scrollTo = vi.fn((options: ScrollToOptions) => {
    element.scrollTop = Number(options.top ?? 600);
  }) as unknown as typeof element.scrollTo;
  return element;
}

describe('useStreamFollow', () => {
  it('在底部时不显示回到底部；上滚后显示并可恢复跟随', () => {
    const element = makeScroller();
    const ref = { current: element };
    const { result } = renderHook(() =>
      useStreamFollow({ containerRef: ref, contentKey: 1, resetKey: 's1' })
    );
    act(() => result.current.onScroll());
    expect(result.current.showPill).toBe(false);
    element.scrollTop = 100;
    act(() => result.current.onScroll());
    expect(result.current.showPill).toBe(true);
    act(() => result.current.scrollToBottom(false));
    expect(result.current.showPill).toBe(false);
    expect(element.scrollTop).toBe(1000);
  });

  it('resetKey 变化时回到顶部初始的跟随状态', () => {
    const element = makeScroller();
    const ref = { current: element };
    const { result, rerender } = renderHook(
      ({ resetKey }) =>
        useStreamFollow({ containerRef: ref, contentKey: 1, resetKey }),
      { initialProps: { resetKey: 's1' } }
    );
    element.scrollTop = 50;
    act(() => result.current.onScroll());
    expect(result.current.showPill).toBe(true);
    rerender({ resetKey: 's2' });
    expect(result.current.showPill).toBe(false);
    expect(element.scrollTop).toBe(1000);
  });
});

describe('MessageMeta', () => {
  it('复制助手正文并显示已复制', async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    render(
      <MessageMeta text={'改动说明\n\n- 修复 refresh token'} timestamp={'2026-12-10T06:32:11.000Z'} />
    );
    await user.click(screen.getByRole('button', { name: /复制/ }));
    expect(writeText).toHaveBeenCalledWith('改动说明\n\n- 修复 refresh token');
    expect(screen.getByText('已复制')).toBeTruthy();
  });
});
