import { render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { UserSummary } from '@nbot/shared';
import { AuthProvider } from '../src/context/AuthContext';
import { ChatUsageCard } from '../src/components/ChatUsageCard';

const ownerUser: UserSummary = {
  id: '11111111-1111-4111-8111-111111111111',
  username: 'owner',
  displayName: '主人',
  role: 'owner',
  status: 'active',
  avatarColor: 'slate',
};

const familyUser: UserSummary = {
  ...ownerUser,
  id: '22222222-2222-4222-8222-222222222222',
  username: 'family',
  displayName: '家人',
  role: 'family',
};

function jsonResponse(data: unknown): Response {
  return new Response(JSON.stringify({ ok: true, data }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('M1 S20 Chat 用量卡片', () => {
  it('展示 Token、未知调用与按模型汇总', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/usage/chat/summary')) {
        return jsonResponse({
          summary: {
            totalCalls: 2,
            successCalls: 2,
            errorCalls: 0,
            abortedCalls: 0,
            unknownCalls: 1,
            inputTokens: 100,
            outputTokens: 20,
            cachedInputTokens: 30,
            cacheWriteTokens: 0,
          },
          byModel: [
            {
              key: 'gpt-6.2-sol',
              totalCalls: 2,
              successCalls: 2,
              errorCalls: 0,
              abortedCalls: 0,
              unknownCalls: 1,
              inputTokens: 100,
              outputTokens: 20,
              cachedInputTokens: 30,
              cacheWriteTokens: 0,
            },
          ],
          byPurpose: [],
        });
      }
      return jsonResponse({
        items: [],
        summary: {
          totalCalls: 2,
          successCalls: 2,
          errorCalls: 0,
          abortedCalls: 0,
          unknownCalls: 1,
          inputTokens: 100,
          outputTokens: 20,
          cachedInputTokens: 30,
          cacheWriteTokens: 0,
        },
        nextCursor: null,
      });
    });

    render(
      <AuthProvider
        disableAutoWs
        initialSession={{
          accessToken: 'owner-token',
          refreshToken: 'r',
          user: ownerUser,
        }}
      >
        <ChatUsageCard />
      </AuthProvider>
    );

    expect(await screen.findByText('聊天用量')).toBeInTheDocument();
    expect(await screen.findByText('2 次调用')).toBeInTheDocument();
    expect(await screen.findByText('gpt-6.2-sol')).toBeInTheDocument();
    expect(await screen.findByText(/上游未返回用量/)).toBeInTheDocument();
  });

  it('家人卡片提示只看本人，空态不补假 0', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      const summary = {
        totalCalls: 0,
        successCalls: 0,
        errorCalls: 0,
        abortedCalls: 0,
        unknownCalls: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
      };
      if (url.includes('/usage/chat/summary')) {
        return jsonResponse({ summary, byModel: [], byPurpose: [] });
      }
      return jsonResponse({ items: [], summary, nextCursor: null });
    });

    render(
      <AuthProvider
        disableAutoWs
        initialSession={{
          accessToken: 'family-token',
          refreshToken: 'r',
          user: familyUser,
        }}
      >
        <ChatUsageCard />
      </AuthProvider>
    );

    expect(await screen.findByText(/只显示你本人的调用/)).toBeInTheDocument();
    expect(await screen.findByText(/暂无用量/)).toBeInTheDocument();
  });
});
