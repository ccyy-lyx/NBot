import { describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type {
  CodeMessageEventItem,
  CodeStreamEventDto,
} from '@nbot/shared';
import type { NBotApiClient } from '../src/lib/api';
import { buildWorkLog, thoughtPreview } from '../src/lib/codeWorkLog';
import { CodeWorkLog } from '../src/components/message/CodeWorkLog';
import { CodeThinkingRow } from '../src/components/message/CodeThinkingRow';
import { ReasoningDetail } from '../src/components/message/ReasoningDetail';

const base = '2026-12-10T10:00:00.000Z';
const at = (seconds: number) =>
  new Date(Date.parse(base) + seconds * 1000).toISOString();

const events: CodeMessageEventItem[] = [
  {
    kind: 'thought',
    eventId: 'thought-1',
    detail: '先复现两个失败用例，再定位 refresh token 的过期分支。',
    eventCount: 80,
    eventIds: ['thought-1'],
    timestamp: at(0),
  },
  {
    kind: 'tool_call',
    providerItemId: 'cmd-1',
    eventId: 'cmd-1',
    title: 'npm test -- --run',
    detail: '2 个失败',
    commandText: 'npm test -- --run',
    tool: { kind: 'command', name: 'npm test', status: 'completed', durationMs: 1200 },
    timestamp: at(1),
  },
  {
    kind: 'diff',
    providerItemId: 'file-1',
    eventId: 'file-1',
    title: 'src/auth/session.ts',
    detail: '+12 −4',
    diffText: '+12 −4',
    targetPath: 'src/auth/session.ts',
    tool: { kind: 'file', name: 'src/auth/session.ts', status: 'completed' },
    timestamp: at(2),
  },
  {
    kind: 'tool_call',
    providerItemId: 'mcp-1',
    eventId: 'mcp-1',
    title: 'get_pull_request',
    detail: '#184',
    tool: { kind: 'mcp', server: 'github', name: 'get_pull_request', status: 'completed' },
    timestamp: at(3),
  },
  {
    kind: 'tool_call',
    providerItemId: 'search-1',
    eventId: 'search-1',
    title: 'refreshToken',
    detail: '8 处',
    tool: { kind: 'search', name: 'refreshToken', status: 'completed' },
    timestamp: at(4),
  },
  {
    kind: 'tool_call',
    providerItemId: 'fail-1',
    eventId: 'fail-1',
    title: 'npm run lint',
    detail: '1 个 error',
    tool: { kind: 'command', name: 'npm run lint', status: 'failed', durationMs: 300 },
    timestamp: at(5),
  },
];

describe('codeWorkLog', () => {
  it('按 T3 口径汇总时长/命令/文件/其他/失败', () => {
    const workLog = buildWorkLog(events, at(330));
    expect(workLog.summary.label).toContain('工作了');
    expect(workLog.summary.label).toContain('运行 2 条命令');
    expect(workLog.summary.label).toContain('修改 1 个文件');
    expect(workLog.summary.label).toContain('2 个其他操作');
    expect(workLog.summary.label).toContain('1 个失败');
    expect(workLog.items.filter((item) => item.kind === 'reasoning')).toHaveLength(1);
    expect(workLog.items.find((item) => item.kind === 'reasoning')?.eventCount).toBe(80);
  });

  it('思考首句优先取加粗标题，并压平 Markdown', () => {
    expect(thoughtPreview('**先复现失败**\n\n然后修')).toBe('先复现失败');
    expect(thoughtPreview('- 先看目录\n- 再跑测试')).toBe('先看目录');
  });

  it('旧工具事件没有 eventId/providerItemId 时也能进入工作日志', () => {
    const workLog = buildWorkLog([
      {
        kind: 'tool_call',
        title: '旧命令',
        detail: '输出',
        tool: { kind: 'command', name: '旧命令', status: 'completed' },
        timestamp: at(0),
      },
    ]);
    expect(workLog.items).toHaveLength(1);
    expect(workLog.items[0].label).toContain('旧命令');
  });
});

describe('CodeWorkLog', () => {
  it('默认只显示一行摘要，展开后显示行式明细与结果卡', async () => {
    const user = userEvent.setup();
    render(<CodeWorkLog events={events} endedAt={at(330)} />);
    expect(screen.getByText(/工作了/)).toBeTruthy();
    expect(screen.queryByText('npm test -- --run')).toBeNull();
    await user.click(screen.getByRole('button', { name: /工作了/ }));
    expect(screen.getAllByText('npm test -- --run').length).toBeGreaterThan(0);
    expect(screen.getAllByText('src/auth/session.ts').length).toBeGreaterThan(0);
    expect(screen.getAllByText('github · get_pull_request').length).toBeGreaterThan(0);
    expect(screen.getAllByText(/1 个失败/).length).toBeGreaterThan(0);
  });
});

describe('CodeThinkingRow', () => {
  const api = {
    getCodeSessionEvent: vi.fn(async (): Promise<{ items: CodeStreamEventDto[] }> => ({
      items: [
        {
          sessionId: 's1',
          seq: 1,
          eventId: 'thought-1',
          kind: 'thought',
          content: '完整思考：先复现两个失败用例。',
          timestamp: base,
        },
      ],
    })),
    listCodeSessionEvents: vi.fn(async () => ({
      items: [],
      lastSeq: 0,
      hasMore: false,
    })),
  } as unknown as NBotApiClient;

  it('结束后显示「已思考（×N）」，点开读取全文', async () => {
    const user = userEvent.setup();
    render(
      <CodeThinkingRow api={api} sessionId="s1" events={events} />
    );
    expect(screen.getByText(/已思考（×80）/)).toBeTruthy();
    expect(screen.queryByText(/完整思考/)).toBeNull();
    await user.click(screen.getByRole('button', { name: /已思考/ }));
    await waitFor(() => {
      expect(screen.getByText(/完整思考：先复现两个失败用例/)).toBeTruthy();
    });
  });

  it('执行中只显示一行预览 + 正在思考', () => {
    render(
      <CodeThinkingRow
        api={api}
        sessionId="s1"
        events={[]}
        live
        streamingThought="先复现两个失败用例。"
      />
    );
    expect(screen.getByText('先复现两个失败用例。')).toBeTruthy();
    expect(screen.getByText('正在思考')).toBeTruthy();
  });

  it('正文开始流式后隐藏思考预览', () => {
    const { container } = render(
      <CodeThinkingRow
        api={api}
        sessionId="s1"
        events={events}
        live
        streamingThought="先复现两个失败用例。"
        visible={false}
      />
    );
    expect(container.querySelector('.code-thinking')).toBeNull();
  });
});

describe('ReasoningDetail', () => {
  it('eventCount 超过 eventIds 时按 runId + providerItemId 读取全部', async () => {
    const listCodeSessionEvents = vi.fn(async () => ({
      items: [
        {
          sessionId: 's1',
          seq: 1,
          eventId: 'thought-1',
          kind: 'thought',
          content: '第一段；',
          timestamp: base,
        },
        {
          sessionId: 's1',
          seq: 80,
          eventId: 'thought-80',
          kind: 'thought',
          content: '第八十段。',
          timestamp: base,
        },
      ],
      lastSeq: 80,
      hasMore: false,
    }));
    const detailApi = {
      getCodeSessionEvent: vi.fn(),
      listCodeSessionEvents,
    } as unknown as NBotApiClient;
    render(
      <ReasoningDetail
        api={detailApi}
        sessionId="s1"
        items={[
          {
            kind: 'thought',
            eventId: 'thought-1',
            eventIds: ['thought-1'],
            eventCount: 80,
            runId: 'run-1',
            providerItemId: 'part-1',
            detail: '预览',
            timestamp: base,
          },
        ]}
      />
    );
    await waitFor(() => {
      expect(screen.getByText(/第一段；第八十段。/)).toBeTruthy();
    });
    expect(listCodeSessionEvents).toHaveBeenCalledWith('s1', 0, 500, {
      kind: 'thought',
      runId: 'run-1',
      providerItemId: 'part-1',
    });
  });
});
