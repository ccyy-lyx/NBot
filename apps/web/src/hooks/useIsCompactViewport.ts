/**
 * 手机窄屏视口判断（apps/web）
 * 职责：以 900px 为 Code 手机端断点，监听 resize/orientationchange；
 * JSDOM 与真实浏览器都可用，不依赖 matchMedia，方便组件测试显式设置窗口宽度。
 */
import { useEffect, useState } from 'react';

export const CODE_COMPACT_MAX_WIDTH = 899;

function readCompact(maxWidth: number): boolean {
  if (typeof window === 'undefined') return false;
  return window.innerWidth <= maxWidth;
}

export function useIsCompactViewport(
  maxWidth: number = CODE_COMPACT_MAX_WIDTH
): boolean {
  const [compact, setCompact] = useState(() => readCompact(maxWidth));

  useEffect(() => {
    const update = () => setCompact(readCompact(maxWidth));
    update();
    window.addEventListener('resize', update);
    window.addEventListener('orientationchange', update);
    return () => {
      window.removeEventListener('resize', update);
      window.removeEventListener('orientationchange', update);
    };
  }, [maxWidth]);

  return compact;
}
