import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { App } from '../src/App';

describe('S0 前端灵偶主题与 Logo 基线验证', () => {
  // 场景：渲染官方 Logo、6 色机甲灵偶并验证深浅色主题切换及持久化
  it('展示官方 Logo 与灵偶头像，并支持手动切换与持久化深浅色主题', async () => {
    const user = userEvent.setup();
    const { unmount } = render(<App />);

    expect(screen.getByAltText('NBot Logo')).toBeInTheDocument();
    expect(screen.getByLabelText('家庭生活助理')).toBeInTheDocument();
    expect(document.documentElement.getAttribute('data-theme')).toBe('light');

    const toggleBtn = screen.getByRole('button', { name: '切换深浅色主题' });
    await user.click(toggleBtn);
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');

    // 重新挂载后仍应保持深色主题
    unmount();
    render(<App />);
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');

    await user.click(screen.getByRole('button', { name: '切换深浅色主题' }));
    expect(document.documentElement.getAttribute('data-theme')).toBe('light');
  });
});
