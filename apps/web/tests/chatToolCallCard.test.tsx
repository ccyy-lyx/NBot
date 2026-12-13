import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { ChatToolCallInfo } from '@nbot/shared';
import {
  ChatToolCallCard,
  readChatToolCalls,
} from '../src/components/message/ChatToolCallCard';
import { ChatMessageRow } from '../src/components/message/ChatMessageRow';

const base: ChatToolCallInfo = {
  callId: 'call-1',
  serverName: '天气服务',
  toolName: 'get_weather',
  status: 'running',
};

describe('B1-4 S5 Chat 工具调用卡', () => {
  it('展示运行中、成功与耗时，展开后显示结果摘要', () => {
    const { rerender } = render(<ChatToolCallCard call={base} />);
    expect(screen.getByText('天气服务 / get_weather')).toBeInTheDocument();
    expect(screen.getByText('运行中')).toBeInTheDocument();

    rerender(
      <ChatToolCallCard
        call={{
          ...base,
          status: 'ok',
          durationMs: 320,
          resultPreview: '上海晴，25℃',
        }}
      />
    );
    expect(screen.getByText('成功')).toBeInTheDocument();
    expect(screen.getByText('320ms')).toBeInTheDocument();
    expect(screen.queryByText('上海晴，25℃')).not.toBeInTheDocument();

    fireEvent.click(
      screen.getByRole('button', {
        name: '工具调用 天气服务 get_weather，成功',
      })
    );
    expect(screen.getByText('上海晴，25℃')).toBeInTheDocument();
  });

  it('失败与未授权状态有明确文案', () => {
    const { rerender } = render(
      <ChatToolCallCard
        call={{ ...base, status: 'error', errorCode: 'MCP_TOOL_ERROR' }}
      />
    );
    expect(screen.getByText('失败')).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole('button', {
        name: '工具调用 天气服务 get_weather，失败',
      })
    );
    expect(screen.getByText('工具调用失败，请稍后重试。')).toBeInTheDocument();
    expect(screen.queryByText(/MCP_TOOL_ERROR/)).not.toBeInTheDocument();

    rerender(<ChatToolCallCard call={{ ...base, status: 'denied' }} />);
    expect(screen.getByText('未授权')).toBeInTheDocument();
  });

  it('失败时优先显示受控中文预览，不显示内部错误码', () => {
    render(
      <ChatToolCallCard
        call={{
          ...base,
          status: 'error',
          errorCode: 'MCP_TOOL_ERROR',
          resultPreview: '工具返回业务失败，未获取到有效结果。',
        }}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: '工具调用 天气服务 get_weather，失败' }));
    expect(screen.getByText('工具返回业务失败，未获取到有效结果。')).toBeInTheDocument();
    expect(screen.queryByText(/MCP_TOOL_ERROR/)).not.toBeInTheDocument();
  });

  it('旧消息中含外部堆栈或状态码的失败预览使用中文兜底', () => {
    render(
      <ChatToolCallCard
        call={{
          ...base,
          status: 'error',
          errorCode: 'MCP_TOOL_ERROR',
          resultPreview: 'Error: upstream HTTP 500\n    at callMcpTool (client.js:42)',
        }}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: '工具调用 天气服务 get_weather，失败' }));
    expect(screen.getByText('工具调用失败，请稍后重试。')).toBeInTheDocument();
    expect(screen.queryByText(/MCP_TOOL_ERROR|HTTP 500|callMcpTool/)).not.toBeInTheDocument();
  });

  it('助手消息行同时渲染工具卡与正文', () => {
    render(
      <ChatMessageRow
        senderName="助手"
        avatarColor="teal"
        content="基于工具结果回答。"
        toolCalls={[{ ...base, status: 'ok', resultPreview: '晴' }]}
      />
    );
    expect(screen.getByText('天气服务 / get_weather')).toBeInTheDocument();
    expect(screen.getByText('基于工具结果回答。')).toBeInTheDocument();
  });

  it('从消息 meta 还原时忽略坏数据', () => {
    expect(
      readChatToolCalls([
        base,
        { callId: 'bad' },
        { ...base, callId: 'call-2', status: 'unknown' },
        null,
      ])
    ).toEqual([base]);
    expect(readChatToolCalls(null)).toEqual([]);
  });
});
