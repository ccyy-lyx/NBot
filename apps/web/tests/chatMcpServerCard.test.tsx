import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatMcpServerDto, UserSummary } from '@nbot/shared';
import { AuthProvider } from '../src/context/AuthContext';
import { ChatMcpServerCard } from '../src/components/ChatMcpServerCard';

const ownerUser: UserSummary = {
  id: '11111111-1111-4111-8111-111111111111',
  username: 'owner',
  displayName: '主人',
  role: 'owner',
  status: 'active',
  avatarColor: 'slate',
};

const server: ChatMcpServerDto = {
  id: '33333333-3333-4333-8333-333333333333',
  name: '笔记检索',
  url: 'https://8.8.8.8/mcp',
  tokenMask: '••••oken',
  enabled: true,
  ownerOnly: true,
  allowedTools: [],
  allowPrivateNetwork: false,
  tools: [
    {
      name: 'search_docs',
      description: '只读检索',
      inputSchema: { type: 'object' },
      readOnly: true,
    },
  ],
  lastProbeAt: null,
  lastProbeStatus: 'never',
  lastProbeError: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

function jsonResponse(data: unknown): Response {
  return new Response(JSON.stringify({ ok: true, data }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

function renderCard() {
  return render(
    <AuthProvider
      disableAutoWs
      initialSession={{
        apiBase: '',
        accessToken: 'owner-token',
        refreshToken: 'r',
        user: ownerUser,
        loginInstanceId: 'login-chatmcpservercard-1',
        credentialRevision: 1,
        sid: null,
        dataEpoch: null,
      }}
    >
      <ChatMcpServerCard />
    </AuthProvider>
  );
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('B1-4 Chat MCP 服务器卡片', () => {
  it('展示掩码与只读工具，探测成功后刷新状态', async () => {
    const probed: ChatMcpServerDto = {
      ...server,
      lastProbeAt: '2026-01-02T00:00:00.000Z',
      lastProbeStatus: 'ok',
      tools: [
        ...server.tools,
        {
          name: 'write_doc',
          description: '写入',
          inputSchema: { type: 'object' },
          readOnly: false,
        },
      ],
    };
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.includes('/probe') && method === 'POST') {
        return jsonResponse(probed);
      }
      return jsonResponse({ items: [server] });
    });

    renderCard();

    expect(await screen.findByText('笔记检索')).toBeInTheDocument();
    expect(screen.getByText('令牌：••••oken')).toBeInTheDocument();
    expect(screen.getByText('工具：1 个（只读 1）')).toBeInTheDocument();

    fireEvent.click(
      screen.getByRole('button', { name: '探测 MCP 服务器 笔记检索' })
    );
    expect(
      await screen.findByText('探测成功：2 个工具，其中 1 个只读')
    ).toBeInTheDocument();
    expect(screen.getByText('探测：成功')).toBeInTheDocument();
  });

  it('新建服务器时提交名称、地址与白名单', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input, init) => {
        const url = String(input);
        const method = (init?.method ?? 'GET').toUpperCase();
        if (url.endsWith('/api/v1/chat/mcp/servers') && method === 'POST') {
          return jsonResponse({ ...server, name: '新服务' });
        }
        return jsonResponse({ items: [] });
      });

    renderCard();
    expect(
      await screen.findByText(/还没有 Chat MCP 服务器/)
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /添加服务器/ }));
    fireEvent.change(screen.getByLabelText('MCP 服务器名称'), {
      target: { value: '新服务' },
    });
    fireEvent.change(screen.getByLabelText('MCP 服务器地址'), {
      target: { value: 'https://1.1.1.1/mcp' },
    });
    fireEvent.change(screen.getByLabelText('MCP 工具白名单'), {
      target: { value: 'search_docs, read_page' },
    });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() => {
      const post = fetchMock.mock.calls.find(
        ([input, init]) =>
          String(input).endsWith('/api/v1/chat/mcp/servers') &&
          (init?.method ?? 'GET').toUpperCase() === 'POST'
      );
      expect(post).toBeTruthy();
      const body = JSON.parse(String(post![1]!.body)) as {
        name: string;
        url: string;
        allowedTools: string[];
        ownerOnly: boolean;
      };
      expect(body.name).toBe('新服务');
      expect(body.url).toBe('https://1.1.1.1/mcp');
      expect(body.allowedTools).toEqual(['search_docs', 'read_page']);
      expect(body.ownerOnly).toBe(true);
    });
  });
});
