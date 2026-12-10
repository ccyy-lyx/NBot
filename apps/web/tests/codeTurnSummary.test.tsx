import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type {
  CodeMessageEventItem,
  CodeStreamEventDto,
} from '@nbot/shared';
import {
  CodeTurnSummary,
  summarizeTurn,
} from '../src/components/CodeTurnSummary';
import { CodeMessageProcess } from '../src/components/CodeMessageProcess';
import { ToolResultCard } from '../src/components/ToolResultCard';
import type { ToolRow } from '../src/components/ToolTimeline';
import { normalizeLegacyEvents } from '../src/lib/codeEvents';

const base = '2026-12-10T10:00:00.000Z';
const at = (seconds: number) =>
  new Date(Date.parse(base) + seconds * 1000).toISOString();

const events: CodeMessageEventItem[] = [
  { kind: 'thought', detail: '先看目录', timestamp: at(0) },
  {
    kind: 'tool_call',
    providerItemId: 'cmd-1',
    eventId: 'e-cmd-1',
    title: 'Get-ChildItem',
    detail: 'README.md',
    commandText: 'Get-ChildItem',
    targetPath: undefined,
    tool: { kind: 'command', name: 'Get-ChildItem', status: 'completed', durationMs: 400 },
    timestamp: at(1),
  },
  {
    kind: 'tool_call',
    providerItemId: 'cmd-2',
    eventId: 'e-cmd-2',
    title: 'Get-ChildItem D:/missing',
    detail: '路径不存在',
    commandText: 'Get-ChildItem D:/missing',
    tool: { kind: 'command', name: 'Get-ChildItem', status: 'failed', durationMs: 200 },
    timestamp: at(2),
  },
  {
    kind: 'diff',
    providerItemId: 'file-1',
    eventId: 'e-file-1',
    title: 'README.md',
    detail: '+NBot 展示验收通过',
    diffText: '+NBot 展示验收通过',
    targetPath: 'README.md',
    tool: { kind: 'file', name: 'README.md', status: 'completed' },
    timestamp: at(3),
  },
  {
    kind: 'tool_call',
    providerItemId: 'mcp-1',
    eventId: 'e-mcp-1',
    title: 'search_repositories',
    detail: '返回 3 个结果',
    tool: { kind: 'mcp', server: 'github', name: 'search_repositories', status: 'completed' },
    timestamp: at(4),
  },
  {
    kind: 'tool_call',
    providerItemId: 'search-1',
    eventId: 'e-search-1',
    title: 'NBot 展示验收通过',
    detail: '来源：example.com/docs',
    tool: { kind: 'search', name: 'NBot 展示验收通过', status: 'completed' },
    timestamp: at(5),
  },
];

describe('S3 Code 执行摘要、时间线与结果卡', () => {
  it('按合并后的行统计命令/文件/其他工具与失败数', () => {
    const metrics = summarizeTurn(events);
    expect(metrics.commands).toBe(2);
    expect(metrics.files).toBe(1);
    expect(metrics.otherTools).toBe(2);
    expect(metrics.failed).toBe(1);
    expect(metrics.durationMs).toBe(5000);
    expect(summarizeTurn(events, at(10)).durationMs).toBe(10000);
  });

  it('默认折叠，展开后显示分类时间线与失败状态', async () => {
    const user = userEvent.setup();
    render(<CodeTurnSummary events={events} />);
    expect(screen.getByText('本轮执行摘要')).toBeTruthy();
    expect(screen.getByText(/运行 2 条命令/)).toBeTruthy();
    expect(screen.getByText(/修改 1 个文件/)).toBeTruthy();
    expect(screen.getByText(/1 个失败/)).toBeTruthy();
    expect(screen.queryByText('Get-ChildItem')).toBeNull();

    await user.click(screen.getByRole('button', { name: /本轮执行摘要/ }));
    expect(screen.getAllByText('Get-ChildItem').length).toBeGreaterThan(0);
    expect(screen.getAllByText('README.md').length).toBeGreaterThan(0);
    expect(screen.getByText('github · search_repositories')).toBeTruthy();
    expect(screen.getAllByText(/失败原因见下方结果卡/).length).toBeGreaterThan(0);
  });

  it('思考默认折叠，不把 [thought] 原始行铺进消息', async () => {
    const user = userEvent.setup();
    render(<CodeMessageProcess events={events} />);
    expect(screen.queryByText(/\[thought\]/)).toBeNull();
    expect(screen.getByText(/思考过程（1 条/)).toBeTruthy();
    expect(screen.queryByText('先看目录')).toBeNull();
    await user.click(screen.getByRole('button', { name: /思考过程/ }));
    expect(screen.getByText('先看目录')).toBeTruthy();
  });

  it('旧消息 40 个 thought 碎块合并后只显示 1 条思考卡', async () => {
    const user = userEvent.setup();
    const legacy = Array.from({ length: 40 }, (_, index) => ({
      kind: 'thought' as const,
      eventId: `legacy-${index}`,
      detail: `片段${index}`,
      timestamp: at(index),
    }));
    const merged = normalizeLegacyEvents(legacy);
    expect(merged).toHaveLength(1);
    expect(merged[0].eventCount).toBe(40);
    render(<CodeMessageProcess events={merged} />);
    expect(screen.getByText(/思考过程（1 条/)).toBeTruthy();
    expect(screen.queryByText('片段0')).toBeNull();
    await user.click(screen.getByRole('button', { name: /思考过程/ }));
    expect(
      screen.getByText(
        (content) => content.includes('片段0') && content.includes('片段39')
      )
    ).toBeTruthy();
  });

  it('结果卡可按 eventId 读取完整输出', async () => {
    const user = userEvent.setup();
    const row: ToolRow = {
      key: 'e-long',
      kind: 'command',
      title: 'npm test',
      detail: '部分输出',
      commandText: 'npm test',
      eventId: 'e-long',
      timestamp: at(1),
      status: 'completed',
      tool: { kind: 'command', status: 'completed', truncated: true },
    };
    const loaded: CodeStreamEventDto = {
      sessionId: 's1',
      seq: 1,
      eventId: 'e-long',
      kind: 'tool_call',
      content: '完整输出：全部通过',
      timestamp: at(2),
    };
    const onLoadEvent = vi.fn(async () => loaded);
    render(<ToolResultCard row={row} onLoadEvent={onLoadEvent} />);
    expect(screen.getByText('npm test')).toBeTruthy();
    expect(screen.getByText('部分输出')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: /展开完整输出/ }));
    await waitFor(() => {
      expect(onLoadEvent).toHaveBeenCalledWith('e-long');
      expect(screen.getByText(/完整输出：全部通过/)).toBeTruthy();
    });
  });

  it('Cursor 无正文时显示可点的 cursor-agent 回退入口', async () => {
    const user = userEvent.setup();
    const onFallback = vi.fn();
    render(
      <CodeMessageProcess
        events={[
          {
            kind: 'error',
            detail: '当前 Cursor 通道未返回助手正文，请重试',
            timestamp: at(1),
          },
        ]}
        onFallbackCursorAgent={onFallback}
      />
    );
    const button = screen.getByRole('button', { name: /改用 cursor-agent 新建会话/ });
    await user.click(button);
    expect(onFallback).toHaveBeenCalledTimes(1);
  });

  it('二进制/UTF-16 输出只显示附件卡，不把原文塞进正文', () => {
    const row: ToolRow = {
      key: 'e-bin',
      kind: 'command',
      title: 'cat binary',
      detail: '\u0000\u0001秘密二进制',
      commandText: 'cat binary',
      eventId: 'e-bin',
      timestamp: at(1),
      status: 'completed',
      contentKind: 'binary',
      tool: { kind: 'command', status: 'completed' },
    };
    render(<ToolResultCard row={row} />);
    expect(screen.getByText(/二进制/)).toBeTruthy();
    expect(screen.queryByText(/秘密二进制/)).toBeNull();
    expect(screen.getByRole('button', { name: /读取并下载/ })).toBeTruthy();
  });
});
