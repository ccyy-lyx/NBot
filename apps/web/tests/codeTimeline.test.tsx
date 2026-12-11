import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { CodeMessageDto } from '@nbot/shared';
import { CodeTimelineMinimap } from '../src/components/CodeTimelineMinimap';
import {
  deriveCodeTimelineItems,
  plainPreview,
  sampleTimelineItems,
} from '../src/lib/codeTimeline';

function message(
  id: string,
  senderType: CodeMessageDto['senderType'],
  content: string
): CodeMessageDto {
  return {
    id,
    sessionId: 'sess-1',
    senderType,
    content,
    events: [],
    createdAt: '2026-12-11T00:00:00.000Z',
    runId: null,
    workflowSkill: null,
    meta: {},
  } as unknown as CodeMessageDto;
}

const messages: CodeMessageDto[] = [
  message('u1', 'owner', '第一轮：检查登录接口'),
  message('a1', 'agent', '先看路由。'),
  message('a2', 'agent', '## 结论\n登录接口缺少 **过期** 校验，建议补上。'),
  message('u2', 'owner', '第二轮：补测试'),
  message('a3', 'agent', '已新增 `auth.test.ts`，覆盖 3 个用例。'),
  message('u3', 'owner', '第三轮：再跑一次'),
  message('a4', 'agent', ''),
];

describe('Code 会话时间轴纯函数', () => {
  it('按用户消息生成轮次，摘要取该轮最后一条助手正文', () => {
    const items = deriveCodeTimelineItems(messages);
    expect(items).toHaveLength(3);
    expect(items[0]).toMatchObject({
      messageId: 'u1',
      title: '第一轮：检查登录接口',
    });
    expect(items[0].summary).toContain('登录接口缺少');
    expect(items[0].summary).not.toContain('##');
    expect(items[2].summary).toBe('');
  });

  it('少于两个用户轮次不显示导轨', () => {
    expect(deriveCodeTimelineItems(messages.slice(0, 3))).toEqual([]);
  });

  it('长文本截断并去掉 Markdown 标记', () => {
    const text = plainPreview('**加粗** [链接](https://x) `code` ' + 'a'.repeat(200), 40);
    expect(text.startsWith('加粗 链接 code')).toBe(true);
    expect(text.length).toBe(40);
  });

  it('刻度过多时抽样并保留首尾', () => {
    const many = Array.from({ length: 100 }, (_, i) => ({
      messageId: `u${i}`,
      title: `第 ${i} 轮`,
      summary: '',
    }));
    const sampled = sampleTimelineItems(many, 40);
    expect(sampled).toHaveLength(40);
    expect(sampled[0].index).toBe(0);
    expect(sampled[sampled.length - 1].index).toBe(99);
  });
});

describe('Code 时间轴导轨组件', () => {
  const items = deriveCodeTimelineItems(messages);

  it('渲染刻度与上下轮按钮，点击刻度跳转', () => {
    const onJump = vi.fn();
    render(
      <CodeTimelineMinimap items={items} activeIndex={0} onJump={onJump} />
    );
    expect(screen.getByRole('navigation', { name: '会话时间轴' })).toBeTruthy();
    fireEvent.click(
      screen.getByRole('button', { name: /跳到第 2 轮/ })
    );
    expect(onJump).toHaveBeenCalledWith(1);
  });

  it('键盘 ↑/↓/Home/End 可逐轮导航', () => {
    const onJump = vi.fn();
    render(
      <CodeTimelineMinimap items={items} activeIndex={1} onJump={onJump} />
    );
    const rail = screen.getByRole('navigation', { name: '会话时间轴' });
    fireEvent.keyDown(rail, { key: 'ArrowDown' });
    expect(onJump).toHaveBeenLastCalledWith(2);
    fireEvent.keyDown(rail, { key: 'ArrowUp' });
    expect(onJump).toHaveBeenLastCalledWith(0);
    fireEvent.keyDown(rail, { key: 'Home' });
    expect(onJump).toHaveBeenLastCalledWith(0);
    fireEvent.keyDown(rail, { key: 'End' });
    expect(onJump).toHaveBeenLastCalledWith(2);
  });

  it('少于两轮不渲染', () => {
    const { container } = render(
      <CodeTimelineMinimap items={items.slice(0, 1)} activeIndex={0} onJump={vi.fn()} />
    );
    expect(container.firstChild).toBeNull();
  });
});
