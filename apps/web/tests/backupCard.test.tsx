import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { BackupConfigDto, BackupRunDto, UserSummary } from '@nbot/shared';
import { AppContent } from '../src/App';
import { AuthProvider, useAuth } from '../src/context/AuthContext';

const ownerUser: UserSummary = {
  id: '11111111-1111-1111-1111-111111111111',
  username: 'owner',
  displayName: '主人',
  role: 'owner',
  status: 'active',
  avatarColor: 'slate',
};

const partnerUser: UserSummary = {
  id: '22222222-2222-2222-2222-222222222222',
  username: 'partner',
  displayName: '伴侣',
  role: 'family',
  status: 'active',
  avatarColor: 'purple',
};

const sampleConfig: BackupConfigDto = {
  configured: true,
  targetType: 's3_r2',
  endpointMask: 'https://r2.example.com',
  bucket: 'nbot-vault',
  region: 'auto',
  prefix: 'daily',
  hasCredentials: true,
  cronExpr: '0 3 * * *',
  retentionDays: 14,
  enabled: true,
  updatedAt: new Date().toISOString(),
};

const sampleRun: BackupRunDto = {
  id: 'run-1',
  triggerType: 'manual',
  status: 'success',
  objectKey: 'daily/nbot-2026-12-07.nbotbk.enc',
  sizeBytes: 4096,
  sha256Hex: 'abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890',
  errorDetail: null,
  startedAt: new Date().toISOString(),
  finishedAt: new Date().toISOString(),
};

describe('S12 主人异地加密备份卡片、二次确认恢复与家人端严格隐藏验证', () => {
  it('主人可在设置页立即加密备份、二次确认恢复，并在首页接收 backup.failed 实时告警条', async () => {
    const user = userEvent.setup();
    const called = { runNow: 0, restoreKey: '' };

    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (url.includes('/api/v1/settings/backup') && method === 'GET') {
          return new Response(JSON.stringify({ ok: true, data: sampleConfig }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.includes('/api/v1/backups/runs')) {
          return new Response(
            JSON.stringify({
              ok: true,
              data: { items: [sampleRun], lastFailedRun: null },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.includes('/api/v1/backups/run') && method === 'POST') {
          called.runNow += 1;
          return new Response(
            JSON.stringify({ ok: true, data: { run: sampleRun } }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.includes('/api/v1/backups/restore') && method === 'POST') {
          const body = JSON.parse(String(init?.body ?? '{}')) as {
            objectKey: string;
            confirmed: boolean;
          };
          if (body.confirmed) {
            called.restoreKey = body.objectKey;
          }
          return new Response(
            JSON.stringify({
              ok: true,
              data: { run: { ...sampleRun, triggerType: 'restore' } },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(JSON.stringify({ ok: true, data: { items: [] } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      });

    let emitBackupFailed: (() => void) | null = null;
    function Bridge() {
      const { emitWsEventForTest } = useAuth();
      emitBackupFailed = () =>
        emitWsEventForTest({
          type: 'backup.failed',
          timestamp: new Date().toISOString(),
          payload: {
            runId: 'run-fail-1',
            userMessage: '异地加密备份失败，请前往「中枢设置」排查存储配置',
          },
        });
      return null;
    }

    try {
      render(
        <AuthProvider
          disableAutoWs
          initialSession={{
            accessToken: 'owner-token',
            refreshToken: 'r',
            user: ownerUser,
          }}
        >
          <Bridge />
          <AppContent initialPath="/settings" />
        </AuthProvider>
      );

      expect(
        await screen.findByText(/每日加密异地备份与换机恢复/)
      ).toBeInTheDocument();

      // 推送备份失败事件 -> 主人顶部立刻显示失败告警条
      act(() => {
        emitBackupFailed?.();
      });
      expect(
        await screen.findByText(/异地加密备份失败，请前往「中枢设置」排查存储配置/)
      ).toBeInTheDocument();

      // 点击「立即加密备份」 -> 成功后自动消除顶部告警条
      await user.click(screen.getByRole('button', { name: '立即加密备份' }));
      expect(called.runNow).toBe(1);
      expect(await screen.findByText(/加密备份已完成/)).toBeInTheDocument();

      // 点击「从备份恢复」 -> 未勾选确认前禁用按钮 -> 勾选后成功发起恢复
      await user.click(screen.getByRole('button', { name: '从备份恢复' }));
      const confirmBtn = screen.getByRole('button', { name: '确认校验并恢复' });
      expect(confirmBtn).toBeDisabled();
      await user.click(
        screen.getByLabelText(/我已知晓校验通过后将覆盖当前数据/)
      );
      expect(confirmBtn).not.toBeDisabled();
      await user.click(confirmBtn);
      expect(called.restoreKey).toBe('daily/nbot-2026-12-07.nbotbk.enc');
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('普通家人端绝不渲染备份卡片、绝不请求 /backups 接口、且对 backup.failed 告警严格隐藏', async () => {
    const backupRequests: string[] = [];
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input) => {
        const url = String(input);
        if (url.includes('/backup')) {
          backupRequests.push(url);
        }
        return new Response(JSON.stringify({ ok: true, data: { items: [] } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      });

    let emitBackupFailed: (() => void) | null = null;
    function Bridge() {
      const { emitWsEventForTest } = useAuth();
      emitBackupFailed = () =>
        emitWsEventForTest({
          type: 'backup.failed',
          timestamp: new Date().toISOString(),
          payload: {
            userMessage: '异地加密备份失败，请排查',
          },
        });
      return null;
    }

    try {
      render(
        <AuthProvider
          disableAutoWs
          initialSession={{
            accessToken: 'partner-token',
            refreshToken: 'r',
            user: partnerUser,
          }}
        >
          <Bridge />
          <AppContent initialPath="/settings" />
        </AuthProvider>
      );

      expect(await screen.findByText('我的记忆与个人设置')).toBeInTheDocument();
      act(() => {
        emitBackupFailed?.();
      });

      expect(screen.queryByText(/每日加密异地备份/)).not.toBeInTheDocument();
      expect(screen.queryByText(/异地加密备份失败/)).not.toBeInTheDocument();
      expect(backupRequests).toHaveLength(0);
    } finally {
      fetchMock.mockRestore();
    }
  });
});
