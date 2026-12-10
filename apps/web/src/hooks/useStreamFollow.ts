/**
 * useStreamFollow（apps/web）
 * 职责：流式时跟随底部；用户主动上滚后释放并显示「回到底部」。
 * 规则：
 * - 距底 ≤80px 视为在底部；
 * - 只有仍在跟随时才自动滚到底；
 * - 切换会话 / 发送新消息时重置为跟随。
 */
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type RefObject,
} from 'react';

const BOTTOM_THRESHOLD = 80;

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

export function useStreamFollow({
  containerRef,
  contentKey,
  resetKey,
  enabled = true,
}: {
  containerRef: RefObject<HTMLDivElement | null>;
  contentKey: string | number;
  resetKey: string | number | null;
  enabled?: boolean;
}) {
  const [showPill, setShowPill] = useState(false);
  const followRef = useRef(true);
  const frameRef = useRef<number | null>(null);

  const scrollToBottom = useCallback(
    (smooth = false) => {
      const element = containerRef.current;
      if (!element) return;
      followRef.current = true;
      setShowPill(false);
      element.scrollTo({
        top: element.scrollHeight,
        behavior: smooth && !prefersReducedMotion() ? 'smooth' : 'auto',
      });
    },
    [containerRef]
  );

  const onScroll = useCallback(() => {
    const element = containerRef.current;
    if (!element) return;
    const distance =
      element.scrollHeight - element.scrollTop - element.clientHeight;
    const atBottom = distance <= BOTTOM_THRESHOLD;
    followRef.current = atBottom;
    setShowPill(!atBottom);
  }, [containerRef]);

  useEffect(() => {
    if (!enabled) return;
    if (!followRef.current) return;
    if (frameRef.current !== null) cancelAnimationFrame(frameRef.current);
    frameRef.current = requestAnimationFrame(() => {
      const element = containerRef.current;
      if (!element || !followRef.current) return;
      element.scrollTop = element.scrollHeight;
    });
    return () => {
      if (frameRef.current !== null) {
        cancelAnimationFrame(frameRef.current);
        frameRef.current = null;
      }
    };
  }, [containerRef, contentKey, enabled]);

  useEffect(() => {
    followRef.current = true;
    setShowPill(false);
    const element = containerRef.current;
    if (element) element.scrollTop = element.scrollHeight;
  }, [containerRef, resetKey]);

  return { showPill, onScroll, scrollToBottom };
}
