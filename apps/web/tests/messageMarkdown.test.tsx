import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MessageMarkdown } from '../src/components/message/MessageMarkdown';
import {
  hasUnclosedFence,
  splitMarkdownBlocks,
} from '../src/components/message/markdownStreamBlocks';

describe('markdownStreamBlocks', () => {
  it('按空行切块', () => {
    expect(
      splitMarkdownBlocks('# 标题\n\n第一段\n\n- a\n- b')
    ).toEqual(['# 标题', '第一段\n\n- a\n- b']);
  });

  it('代码围栏内的空行不切', () => {
    const text = '说明\n\n```ts\nconst a = 1;\n\nconst b = 2;\n```\n\n结尾';
    expect(splitMarkdownBlocks(text)).toEqual([
      '说明',
      '```ts\nconst a = 1;\n\nconst b = 2;\n```',
      '结尾',
    ]);
  });

  it('列表续行不切', () => {
    expect(splitMarkdownBlocks('- 第一项\n\n  继续说明')).toEqual([
      '- 第一项\n\n  继续说明',
    ]);
  });

  it('跨块语法返回 null', () => {
    expect(splitMarkdownBlocks('<div>原始 HTML</div>')).toBeNull();
    expect(splitMarkdownBlocks('[^1]: 脚注')).toBeNull();
  });

  it('识别未闭合围栏', () => {
    expect(hasUnclosedFence('```ts\nconst a = 1;')).toBe(true);
    expect(hasUnclosedFence('```ts\nconst a = 1;\n```')).toBe(false);
  });
});

describe('MessageMarkdown', () => {
  it('渲染标题/列表/表格/代码块，并提供复制按钮', async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    render(
      <MessageMarkdown
        text={
          '### 改动说明\n\n- 第一项\n- 第二项\n\n| 文件 | 改动 |\n| --- | --- |\n| A.ts | +1 |\n\n```ts\nconst a = 1;\n```'
        }
      />
    );
    expect(screen.getByText('改动说明')).toBeTruthy();
    expect(screen.getByText('第一项')).toBeTruthy();
    expect(document.querySelector('.message-table-wrap table')).toBeTruthy();
    expect(document.querySelector('.message-codeblock .lang')?.textContent).toBe('ts');
    await user.click(screen.getByRole('button', { name: '复制' }));
    expect(writeText).toHaveBeenCalledWith(
      expect.stringContaining('const a = 1;')
    );
    expect(screen.getByText('已复制')).toBeTruthy();
  });

  it('不渲染原始 HTML / javascript 链接 / http 图片', () => {
    const { container } = render(
      <MessageMarkdown
        text={
          '<script>alert(1)</script>\n\n[bad](javascript:alert(1))\n\n[proto](//evil.test/x)\n\n<img src="http://x.test/a.png" onerror="alert(1)">'
        }
      />
    );
    expect(container.querySelector('script')).toBeNull();
    expect(container.querySelector('a[href^="javascript"]')).toBeNull();
    expect(container.querySelector('a[href^="//"]')).toBeNull();
    expect(container.querySelector('img[src^="http:"]')).toBeNull();
  });

  it('旧纯文本单换行保留为换行', () => {
    const { container } = render(
      <MessageMarkdown text={'第一行\n第二行'} />
    );
    expect(container.querySelector('br')).toBeTruthy();
  });

  it('Markdown 的 http 图片不渲染', () => {
    const { container } = render(
      <MessageMarkdown text={'![x](http://x.test/a.png)'} />
    );
    expect(container.querySelector('img')).toBeNull();
  });

  it('未闭合围栏在流式时先按纯文本展示', () => {
    const { container } = render(
      <MessageMarkdown text={'```ts\nconst a = 1;'} isStreaming />
    );
    expect(container.querySelector('.message-streaming-plain')).toBeTruthy();
    expect(container.querySelector('.message-codeblock')).toBeNull();
  });

  it('闭合围栏在流式时按代码块展示', () => {
    const { container } = render(
      <MessageMarkdown text={'```ts\nconst a = 1;\n```'} isStreaming />
    );
    expect(container.querySelector('.message-streaming-plain')).toBeNull();
    expect(container.querySelector('.message-codeblock')).toBeTruthy();
  });
});
