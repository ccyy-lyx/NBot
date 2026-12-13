import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { MessageMeta } from '../src/components/message/MessageMeta';

class FakeUtterance {
  text: string;
  lang = '';
  rate = 1;
  voice: unknown = null;
  onend: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(text: string) {
    this.text = text;
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('B4-2 回复朗读', () => {
  it('点击朗读调用系统语音，再次点击停止', () => {
    const speak = vi.fn();
    const cancel = vi.fn();
    const speechSynthesis = {
      speak,
      cancel,
      getVoices: () => [{ lang: 'zh-CN', name: 'Chinese' }],
    };
    vi.stubGlobal('SpeechSynthesisUtterance', FakeUtterance);
    Object.defineProperty(window, 'speechSynthesis', {
      configurable: true,
      value: speechSynthesis,
    });

    render(<MessageMeta text="第一句。第二句。" />);
    fireEvent.click(screen.getByText('朗读'));
    expect(speak).toHaveBeenCalledTimes(1);
    const utterance = speak.mock.calls[0]?.[0] as FakeUtterance;
    expect(utterance.text).toContain('第一句');
    expect(utterance.lang).toBe('zh-CN');

    fireEvent.click(screen.getByText('停止'));
    expect(cancel).toHaveBeenCalled();
  });

  it('不支持系统语音时不显示朗读按钮', () => {
    delete (window as unknown as { speechSynthesis?: unknown })
      .speechSynthesis;
    render(<MessageMeta text="hello" />);
    expect(screen.queryByText('朗读')).toBeNull();
  });
});
