import '@testing-library/jest-dom/vitest';
import { cleanup } from '@testing-library/react';
import { afterEach } from 'vitest';

// 每个组件用例结束后清理 DOM 与本地存储，避免测试间状态串扰
afterEach(() => {
  cleanup();
  window.localStorage.clear();
  document.documentElement.setAttribute('data-theme', 'light');
});
