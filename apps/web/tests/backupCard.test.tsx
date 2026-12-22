import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BackupConfigDto, BackupRunDto, UserSummary } from '@nbot/shared';
import { AppContent } from '../src/App';
import { AuthProvider, useAuth } from '../src/context/AuthContext';
import { getApiBaseGeneration, getApiBaseUrl } from '../src/lib/api';
import { BackupSettingsCard } from '../src/components/BackupSettingsCard';
import { listPendingRestoreRequests, restoreRequestScope, savePendingRestoreRequest } from '../src/lib/backupRestoreRequests';

const envelopeOf = (auth: { user: UserSummary; accessToken: string; refreshToken: string }) => ({
  kind: 'login' as const,
  auth,
  origin: { apiBase: getApiBaseUrl(), serviceGeneration: getApiBaseGeneration() },
});


const __fakeIdbStores: Record<string, Map<unknown, unknown>> = {
  meta: new Map(), sessions: new Map(), tombstones: new Map(),
};
function __resetFakeIdb() {
  for (const store of Object.values(__fakeIdbStores)) store.clear();
}
function __installFakeIdb() {
  const db = {
    objectStoreNames: { contains: (name: string) => name in __fakeIdbStores },
    createObjectStore: (name: string) => {
      if (!(name in __fakeIdbStores)) __fakeIdbStores[name] = new Map();
      return {};
    },
    close: () => undefined,
    transaction: (storeNames: string[], mode: string) => {
      const tx: {
        oncomplete: (() => void) | null; onabort: (() => void) | null; onerror: (() => void) | null;
      } = { oncomplete: null, onabort: null, onerror: null };
      const draft: Record<string, Map<unknown, unknown>> = {};
      for (const name of storeNames) draft[name] = new Map(__fakeIdbStores[name] ?? []);
      let pending = 0;
      let settled = false;
      const maybeDone = () => {
        if (pending === 0 && !settled) {
          queueMicrotask(() => {
            if (pending === 0 && !settled) {
              settled = true;
              if (mode === 'readwrite') {
                for (const name of storeNames) __fakeIdbStores[name] = new Map(draft[name]!);
              }
              tx.oncomplete?.();
            }
          });
        }
      };
      const makeReq = (run: () => unknown) => {
        const req: {
          result: unknown; error: unknown; onsuccess: (() => void) | null; onerror: (() => void) | null;
        } = { result: undefined, error: null, onsuccess: null, onerror: null };
        pending += 1;
        queueMicrotask(() => {
          try {
            req.result = run();
            req.onsuccess?.();
          } catch (error) {
            req.error = error;
            req.onerror?.();
            settled = true;
            tx.onabort?.();
            return;
          }
          pending -= 1;
          maybeDone();
        });
        return req;
      };
      return Object.assign(tx, {
        abort: () => {
          if (!settled) {
            settled = true;
            tx.onabort?.();
          }
        },
        objectStore: (name: string) => ({
          get: (key: unknown) => makeReq(() => draft[name]?.get(key)),
          put: (value: Record<string, unknown>) => makeReq(() => {
            const key = 'key' in value ? value.key : value.id;
            draft[name]!.set(key, value);
            return key;
          }),
          delete: (key: unknown) => makeReq(() => {
            draft[name]?.delete(key);
            return undefined;
          }),
        }),
      });
    },
  };
  vi.stubGlobal('indexedDB', {
    open: () => {
      const req: {
        result: unknown; error: unknown; onsuccess: (() => void) | null; onerror: (() => void) | null;
        onupgradeneeded: (() => void) | null; onblocked: (() => void) | null;
      } = { result: null, error: null, onsuccess: null, onerror: null, onupgradeneeded: null, onblocked: null };
      queueMicrotask(() => {
        req.result = db;
        req.onsuccess?.();
      });
      return req;
    },
  });
}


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
            apiBase: '',
            accessToken: 'owner-token',
            refreshToken: 'r',
            user: ownerUser,
            loginInstanceId: 'login-backupcard-1',
            credentialRevision: 1,
            sid: null,
            dataEpoch: null,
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
            apiBase: '',
            accessToken: 'partner-token',
            refreshToken: 'r',
            user: partnerUser,
            loginInstanceId: 'login-backupcard-2',
            credentialRevision: 1,
            sid: null,
            dataEpoch: null,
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

describe('S11B 恢复请求身份', () => {
  beforeEach(() => {
  window.localStorage.clear();
  __resetFakeIdb();
  __installFakeIdb();
});
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    window.localStorage.clear();
  });

  const ok = (data: unknown) => new Response(JSON.stringify({ ok: true, data }), { status: 200 });
  const fail = (status: number, code: string) => new Response(JSON.stringify({
    ok: false, error: { code, message: 'test', userMessage: '操作暂不可用' },
  }), { status });
  const renderCard = (user = ownerUser) => render(
    <AuthProvider disableAutoWs initialSession={{ apiBase: '', accessToken: 'owner-token', refreshToken: 'r', user, loginInstanceId: 'login-backupcard-3', credentialRevision: 1, sid: null, dataEpoch: null }}>
      <BackupSettingsCard />
    </AuthProvider>
  );
  const confirm = async () => {
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: '从备份恢复' }));
    await user.click(screen.getByLabelText(/我已知晓校验通过后将覆盖当前数据/));
    await user.click(screen.getByRole('button', { name: '确认校验并恢复' }));
  };

  it('确认后先可靠保存随机凭证，提交一次并按同一凭证核对结果', async () => {
    let submitted = '';
    let queries = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/settings/backup')) return ok(sampleConfig);
      if (url.endsWith('/backups/runs')) return ok({ items: [sampleRun], lastFailedRun: null, restoreRequestVersion: 1 });
      if (url.endsWith('/backups/restore/status')) {
        queries += 1;
        expect(JSON.parse(String(init?.body))).toEqual({ requestId: submitted });
        return ok({ request: { requestId: submitted, state: 'confirmed_success', run: sampleRun } });
      }
      if (url.endsWith('/backups/restore')) {
        const body = JSON.parse(String(init?.body)) as { requestId: string; objectKey: string; confirmed: boolean };
        submitted = body.requestId;
        expect(submitted).toMatch(/^[0-9a-f]{8}-[0-9a-f-]{27}$/i);
        expect(body).toEqual({ requestId: submitted, objectKey: sampleRun.objectKey, confirmed: true });
        expect(Object.values(window.localStorage).some((value) => value.includes(submitted) && value.includes(body.objectKey))).toBe(true);
        return ok({ requestId: submitted, run: sampleRun });
      }
      throw new Error(`unexpected request ${url}`);
    });
    renderCard();
    await confirm();
    expect(await screen.findByText(/本次恢复已完成/)).toBeInTheDocument();
    expect(queries).toBe(1);
    expect(Object.values(window.localStorage).some((value) => value.includes(submitted))).toBe(false);
  });

  it('断线、重载和回到前台只查询原凭证，404 仍为未知', async () => {
    let submitted = '';
    let restores = 0;
    const queried: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/settings/backup')) return ok(sampleConfig);
      if (url.endsWith('/backups/runs')) return ok({ items: [sampleRun], lastFailedRun: null, restoreRequestVersion: 1 });
      if (url.endsWith('/backups/restore/status')) {
        queried.push(JSON.parse(String(init?.body)).requestId as string);
        return fail(404, 'NOT_FOUND');
      }
      if (url.endsWith('/backups/restore')) {
        restores += 1;
        submitted = JSON.parse(String(init?.body)).requestId as string;
        throw new TypeError('offline');
      }
      throw new Error(`unexpected request ${url}`);
    });
    const view = renderCard();
    await confirm();
    expect(await screen.findByText(/恢复结果暂时未知/)).toBeInTheDocument();
    view.unmount();
    renderCard();
    await waitFor(() => expect(queried.length).toBeGreaterThanOrEqual(2));
    act(() => window.dispatchEvent(new Event('online')));
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    await waitFor(() => expect(queried.length).toBeGreaterThanOrEqual(3));
    expect(queried.every((id) => id === submitted)).toBe(true);
    expect(restores).toBe(1);
    expect(screen.getByText(/恢复结果暂时未知/)).toBeInTheDocument();
  });

  it.each([
    ['accepted_running', '本次恢复正在进行'],
    ['pending_verification', '正在确认恢复结果'],
    ['confirmed_not_committed', '恢复未完成，原有记录保留'],
  ] as const)('只按精确查询呈现 %s', async (state, text) => {
    let submitted = '';
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/settings/backup')) return ok(sampleConfig);
      if (url.endsWith('/backups/runs')) return ok({ items: [sampleRun], lastFailedRun: null, restoreRequestVersion: 1 });
      if (url.endsWith('/backups/restore/status')) return ok({ request: { requestId: submitted, state, run: {
        ...sampleRun, errorDetail: state === 'confirmed_not_committed' ? '恢复未完成，原有记录保留' : null,
      } } });
      if (url.endsWith('/backups/restore')) {
        submitted = JSON.parse(String(init?.body)).requestId as string;
        return fail(503, 'INTERNAL_ERROR');
      }
      throw new Error(`unexpected request ${url}`);
    });
    renderCard();
    await confirm();
    expect(await screen.findByText(new RegExp(text))).toBeInTheDocument();
  });

  it('另一设备竞争明确未开始，退役本次凭证，不认领对方结果', async () => {
    let queries = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith('/settings/backup')) return ok(sampleConfig);
      if (url.endsWith('/backups/runs')) return ok({ items: [sampleRun], lastFailedRun: null, restoreRequestVersion: 1 });
      if (url.endsWith('/backups/restore/status')) { queries += 1; return fail(404, 'NOT_FOUND'); }
      if (url.endsWith('/backups/restore')) return fail(409, 'CONFLICT');
      throw new Error(`unexpected request ${url}`);
    });
    renderCard();
    await confirm();
    expect(await screen.findByText(/另一.*恢复.*本次未开始/)).toBeInTheDocument();
    expect(queries).toBe(0);
    expect(screen.getByRole('button', { name: '从备份恢复' })).not.toBeDisabled();
  });

  it('保存凭证失败时不发恢复请求', async () => {
    let restores = 0;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('storage denied'); });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith('/settings/backup')) return ok(sampleConfig);
      if (url.endsWith('/backups/runs')) return ok({ items: [sampleRun], lastFailedRun: null, restoreRequestVersion: 1 });
      if (url.endsWith('/backups/restore')) { restores += 1; return ok({}); }
      throw new Error(`unexpected request ${url}`);
    });
    renderCard();
    await confirm();
    expect(await screen.findByText(/无法保存.*凭证/)).toBeInTheDocument();
    expect(restores).toBe(0);
  });

  it('同凭证已绑定时只查询，配置维护失败不阻挡查询', async () => {
    let submitted = '';
    let restores = 0;
    let queries = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/settings/backup')) return fail(503, 'INTERNAL_ERROR');
      if (url.endsWith('/backups/runs')) return ok({ items: [sampleRun], lastFailedRun: null, restoreRequestVersion: 1 });
      if (url.endsWith('/backups/restore/status')) {
        queries += 1;
        expect(JSON.parse(String(init?.body)).requestId).toBe(submitted);
        return ok({ request: { requestId: submitted, state: 'accepted_running', run: sampleRun } });
      }
      if (url.endsWith('/backups/restore')) {
        restores += 1;
        submitted = JSON.parse(String(init?.body)).requestId as string;
        return fail(409, 'RESTORE_REQUEST_BOUND');
      }
      throw new Error(`unexpected request ${url}`);
    });
    renderCard();
    await confirm();
    expect(await screen.findByText(/本次恢复正在进行/)).toBeInTheDocument();
    expect(restores).toBe(1);
    expect(queries).toBe(1);
  });

  it('旧服务端保留原凭证且不查询，升级后在线事件只查原凭证', async () => {
    const entry = savePendingRestoreRequest(restoreRequestScope(ownerUser.id), sampleRun.objectKey!);
    let upgraded = false;
    let restores = 0;
    const queries: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/settings/backup')) return ok(sampleConfig);
      if (url.endsWith('/backups/runs')) return ok({ items: [sampleRun], lastFailedRun: null, ...(upgraded ? { restoreRequestVersion: 1 } : {}) });
      if (url.endsWith('/backups/restore/status')) {
        queries.push(JSON.parse(String(init?.body)).requestId as string);
        return fail(404, 'NOT_FOUND');
      }
      if (url.endsWith('/backups/restore')) { restores += 1; return ok({}); }
      throw new Error(`unexpected request ${url}`);
    });
    renderCard();
    expect(await screen.findByText(/当前服务端暂不支持精确查询/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '从备份恢复' })).toBeDisabled();
    expect(queries).toHaveLength(0);
    upgraded = true;
    act(() => window.dispatchEvent(new Event('online')));
    await waitFor(() => expect(queries).toEqual([entry.requestId]));
    expect(restores).toBe(0);
    expect(listPendingRestoreRequests(restoreRequestScope(ownerUser.id))).toEqual([entry]);
  });

  it('记录读取失败不会降级成旧恢复，也不会丢弃凭证', async () => {
    const scope = restoreRequestScope(ownerUser.id);
    const entry = savePendingRestoreRequest(scope, sampleRun.objectKey!);
    let queries = 0;
    let restores = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith('/settings/backup')) return fail(503, 'INTERNAL_ERROR');
      if (url.endsWith('/backups/runs')) return fail(503, 'INTERNAL_ERROR');
      if (url.endsWith('/backups/restore/status')) { queries += 1; return fail(404, 'NOT_FOUND'); }
      if (url.endsWith('/backups/restore')) { restores += 1; return ok({}); }
      throw new Error(`unexpected request ${url}`);
    });
    renderCard();
    expect(await screen.findByText(/读取备份记录或待查凭证失败/)).toBeInTheDocument();
    expect(screen.getByText(/恢复结果暂时未知/)).toBeInTheDocument();
    expect(screen.getByText('备份记录暂不可用，请刷新状态')).toBeInTheDocument();
    expect(screen.queryByText('暂无成功记录')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '保存备份配置' })).toBeDisabled();
    expect(listPendingRestoreRequests(scope)).toEqual([entry]);
    expect({ queries, restores }).toEqual({ queries: 0, restores: 0 });
  });

  it('过期查询和不匹配的身份不覆盖较新的查询状态', async () => {
    const scope = restoreRequestScope(ownerUser.id);
    const entry = savePendingRestoreRequest(scope, sampleRun.objectKey!);
    let resolveFirst!: (response: Response) => void;
    let queries = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith('/settings/backup')) return ok(sampleConfig);
      if (url.endsWith('/backups/runs')) return ok({ items: [sampleRun], lastFailedRun: null, restoreRequestVersion: 1 });
      if (url.endsWith('/backups/restore/status')) {
        queries += 1;
        if (queries === 1) return new Promise<Response>((resolve) => { resolveFirst = resolve; });
        if (queries === 2) return ok({ request: { requestId: entry.requestId, state: 'pending_verification', run: sampleRun } });
        return ok({ request: { requestId: '33333333-3333-4333-8333-333333333333', state: 'confirmed_success', run: sampleRun } });
      }
      throw new Error(`unexpected request ${url}`);
    });
    renderCard();
    await waitFor(() => expect(queries).toBe(1));
    await userEvent.click(screen.getByRole('button', { name: '重查结果' }));
    expect(await screen.findByText('正在确认恢复结果')).toBeInTheDocument();
    await act(async () => resolveFirst(ok({ request: { requestId: entry.requestId, state: 'confirmed_success', run: sampleRun } })));
    expect(screen.getByText('正在确认恢复结果')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '重查结果' }));
    await waitFor(() => expect(queries).toBe(3));
    expect(screen.getByText('正在确认恢复结果')).toBeInTheDocument();
    expect(listPendingRestoreRequests(scope)).toEqual([entry]);
  });

  it('提交收到未授权时不会续期重放，也不查询', async () => {
    let restores = 0;
    let refreshes = 0;
    let queries = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith('/settings/backup')) return ok(sampleConfig);
      if (url.endsWith('/backups/runs')) return ok({ items: [sampleRun], lastFailedRun: null, restoreRequestVersion: 1 });
      if (url.endsWith('/auth/refresh')) { refreshes += 1; return ok({}); }
      if (url.endsWith('/backups/restore/status')) { queries += 1; return fail(404, 'NOT_FOUND'); }
      if (url.endsWith('/backups/restore')) { restores += 1; return fail(401, 'UNAUTHORIZED'); }
      throw new Error(`unexpected request ${url}`);
    });
    renderCard();
    await confirm();
    expect(await screen.findByText(/登录状态已失效，本次恢复未开始/)).toBeInTheDocument();
    expect({ restores, refreshes, queries }).toEqual({ restores: 1, refreshes: 0, queries: 0 });
  });

  it('换号后旧查询迟到不能展示或删除原账号的待查记录', async () => {
    const oldScope = restoreRequestScope(ownerUser.id);
    const entry = savePendingRestoreRequest(oldScope, sampleRun.objectKey!);
    let resolveOld!: (response: Response) => void;
    let queries = 0;
    let switchOwner!: () => Promise<void>;
    const otherOwner = { ...ownerUser, id: '33333333-3333-4333-8333-333333333333' };
    function Switcher() {
      const { setSession } = useAuth();
      switchOwner = async () => { await setSession(envelopeOf({ accessToken: 'other-token', refreshToken: 'other-refresh', user: otherOwner })); };
      return null;
    }
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith('/settings/backup')) return ok(sampleConfig);
      if (url.endsWith('/backups/runs')) return ok({ items: [sampleRun], lastFailedRun: null, restoreRequestVersion: 1 });
      if (url.endsWith('/backups/restore/status')) {
        queries += 1;
        return new Promise<Response>((resolve) => { resolveOld = resolve; });
      }
      throw new Error(`unexpected request ${url}`);
    });
    render(<AuthProvider disableAutoWs initialSession={{ apiBase: '', accessToken: 'owner-token', refreshToken: 'r', user: ownerUser, loginInstanceId: 'login-backupcard-4', credentialRevision: 1, sid: null, dataEpoch: null }}>
      <Switcher /><BackupSettingsCard />
    </AuthProvider>);
    await waitFor(() => expect(queries).toBe(1));
    await act(async () => { await switchOwner(); });
    await waitFor(() => expect(screen.queryByText(/恢复结果暂时未知/)).not.toBeInTheDocument());
    await act(async () => resolveOld(ok({ request: { requestId: entry.requestId, state: 'confirmed_success', run: sampleRun } })));
    expect(screen.queryByText('本次恢复已完成')).not.toBeInTheDocument();
    expect(listPendingRestoreRequests(oldScope)).toEqual([entry]);
    expect(listPendingRestoreRequests(restoreRequestScope(otherOwner.id))).toEqual([]);
    expect(queries).toBe(1);
  });

  it('查询时权限失效，保留原凭证并提示无权，不提交恢复', async () => {
    const scope = restoreRequestScope(ownerUser.id);
    const entry = savePendingRestoreRequest(scope, sampleRun.objectKey!);
    let restores = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith('/settings/backup')) return ok(sampleConfig);
      if (url.endsWith('/backups/runs')) return ok({ items: [sampleRun], lastFailedRun: null, restoreRequestVersion: 1 });
      if (url.endsWith('/backups/restore/status')) return fail(403, 'FORBIDDEN');
      if (url.endsWith('/backups/restore')) { restores += 1; return ok({}); }
      throw new Error(`unexpected request ${url}`);
    });
    renderCard();
    expect(await screen.findByText('当前账号无权查询恢复结果')).toBeInTheDocument();
    expect(screen.getByText(/恢复结果暂时未知/)).toBeInTheDocument();
    expect(listPendingRestoreRequests(scope)).toEqual([entry]);
    expect(restores).toBe(0);
  });

  it('同一设备的待查凭证按账号和服务端隔离', () => {
    const first = restoreRequestScope(ownerUser.id);
    const entry = savePendingRestoreRequest(first, sampleRun.objectKey!);
    window.localStorage.setItem('nbot.apiBaseUrl', 'https://fictional-hub.example.test');
    const second = restoreRequestScope(ownerUser.id);
    const otherOwner = restoreRequestScope('33333333-3333-4333-8333-333333333333');
    expect(listPendingRestoreRequests(second)).toEqual([]);
    expect(listPendingRestoreRequests(otherOwner)).toEqual([]);
    window.localStorage.removeItem('nbot.apiBaseUrl');
    expect(listPendingRestoreRequests(first)).toEqual([entry]);
  });

  it('同一账号续期时旧提交迟到，终态确认后恢复按钮不会一直锁住', async () => {
    let renew!: () => Promise<void>;
    let resolveRestore!: (response: Response) => void;
    let submitted = '';
    function Renew() {
      const { setSession } = useAuth();
      renew = async () => { await setSession(envelopeOf({ accessToken: 'renewed-token', refreshToken: 'renewed-refresh', user: ownerUser })); };
      return null;
    }
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/settings/backup')) return ok(sampleConfig);
      if (url.endsWith('/backups/runs')) return ok({ items: [sampleRun], lastFailedRun: null, restoreRequestVersion: 1 });
      if (url.endsWith('/backups/restore/status')) return ok({ request: { requestId: submitted, state: 'confirmed_success', run: sampleRun } });
      if (url.endsWith('/backups/restore')) {
        submitted = JSON.parse(String(init?.body)).requestId as string;
        return new Promise<Response>((resolve) => { resolveRestore = resolve; });
      }
      throw new Error(`unexpected request ${url}`);
    });
    render(<AuthProvider disableAutoWs initialSession={{ apiBase: '', accessToken: 'owner-token', refreshToken: 'r', user: ownerUser, loginInstanceId: 'login-backupcard-5', credentialRevision: 1, sid: null, dataEpoch: null }}>
      <Renew /><BackupSettingsCard />
    </AuthProvider>);
    await confirm();
    await waitFor(() => expect(submitted).not.toBe(''));
    await act(async () => { await renew(); });
    expect(await screen.findByText('本次恢复已完成')).toBeInTheDocument();
    await act(async () => resolveRestore(ok({ requestId: submitted, run: sampleRun })));
    await waitFor(() => expect(screen.getByRole('button', { name: '从备份恢复' })).not.toBeDisabled());
  });

  it.each([
    ['备份校验未通过，已拒绝恢复，当前数据未改动', '备份校验未通过，已拒绝恢复，当前数据未改动'],
    ['恢复未完成，原有记录保留', '恢复未完成，原有记录保留'],
    ['untrusted secret detail', '本次恢复未完成，请检查备份后重试'],
  ])('按本次精确绑定的固定失败信息显示非成功反馈：%s', async (detail, expected) => {
    let submitted = '';
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/settings/backup')) return ok(sampleConfig);
      if (url.endsWith('/backups/runs')) return ok({ items: [sampleRun], lastFailedRun: null, restoreRequestVersion: 1 });
      if (url.endsWith('/backups/restore/status')) return ok({ request: {
        requestId: submitted, state: 'confirmed_not_committed',
        run: { ...sampleRun, triggerType: 'restore', status: 'failed', errorDetail: detail },
      } });
      if (url.endsWith('/backups/restore')) {
        submitted = JSON.parse(String(init?.body)).requestId as string;
        return fail(422, 'VALIDATION_ERROR');
      }
      throw new Error(`unexpected request ${url}`);
    });
    renderCard();
    await confirm();
    const feedback = await screen.findByText(expected);
    expect(feedback).toHaveAttribute('role', 'alert');
    expect(feedback).toHaveStyle({ backgroundColor: 'var(--red-soft)', color: 'var(--red)' });
    expect(screen.queryByText('本次恢复已完成')).not.toBeInTheDocument();
    expect(screen.queryByText('untrusted secret detail')).not.toBeInTheDocument();
  });

  it('清理凭证失败时保留精确失败结果和独立的清理提示', async () => {
    let submitted = '';
    const remove = Storage.prototype.removeItem;
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(function (this: Storage, key) {
      if (key.startsWith('nbot.backupRestore.v1.')) throw new Error('denied');
      return remove.call(this, key);
    });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/settings/backup')) return ok(sampleConfig);
      if (url.endsWith('/backups/runs')) return ok({ items: [sampleRun], lastFailedRun: null, restoreRequestVersion: 1 });
      if (url.endsWith('/backups/restore/status')) return ok({ request: {
        requestId: submitted, state: 'confirmed_not_committed',
        run: { ...sampleRun, triggerType: 'restore', status: 'failed', errorDetail: '备份校验未通过，已拒绝恢复，当前数据未改动' },
      } });
      if (url.endsWith('/backups/restore')) {
        submitted = JSON.parse(String(init?.body)).requestId as string;
        return fail(422, 'VALIDATION_ERROR');
      }
      throw new Error(`unexpected request ${url}`);
    });
    renderCard();
    await confirm();
    expect(await screen.findByText('备份校验未通过，已拒绝恢复，当前数据未改动')).toHaveAttribute('role', 'alert');
    expect(screen.getByText(/无法清理本设备的待查凭证/)).toBeInTheDocument();
    expect(screen.queryByText('恢复未完成，原有记录保留')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '重查结果' })).toBeInTheDocument();
    expect(listPendingRestoreRequests(restoreRequestScope(ownerUser.id))).toHaveLength(1);
  });

  it('新的确认结果替换旧提示，成功和失败颜色不同', async () => {
    let submitted = '';
    let attempts = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/settings/backup')) return ok(sampleConfig);
      if (url.endsWith('/backups/runs')) return ok({ items: [sampleRun], lastFailedRun: null, restoreRequestVersion: 1 });
      if (url.endsWith('/backups/restore/status')) return ok({ request: {
        requestId: submitted, state: attempts === 1 ? 'confirmed_not_committed' : 'confirmed_success',
        run: { ...sampleRun, triggerType: 'restore', errorDetail: attempts === 1 ? '备份校验未通过，已拒绝恢复，当前数据未改动' : null },
      } });
      if (url.endsWith('/backups/restore')) {
        attempts += 1;
        submitted = JSON.parse(String(init?.body)).requestId as string;
        return attempts === 1 ? fail(422, 'VALIDATION_ERROR') : ok({ requestId: submitted, run: sampleRun });
      }
      throw new Error(`unexpected request ${url}`);
    });
    renderCard();
    await confirm();
    expect(await screen.findByText('备份校验未通过，已拒绝恢复，当前数据未改动')).toHaveAttribute('role', 'alert');
    await confirm();
    const success = await screen.findByText('本次恢复已完成');
    expect(success).toHaveAttribute('role', 'status');
    expect(success).toHaveStyle({ backgroundColor: 'var(--green-soft)', color: 'var(--green)' });
    expect(screen.queryByText('备份校验未通过，已拒绝恢复，当前数据未改动')).not.toBeInTheDocument();
  });

  it('迟到的 422 不能代替精确查询中的进行中状态', async () => {
    let submitted = '';
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/settings/backup')) return ok(sampleConfig);
      if (url.endsWith('/backups/runs')) return ok({ items: [sampleRun], lastFailedRun: null, restoreRequestVersion: 1 });
      if (url.endsWith('/backups/restore/status')) return ok({ request: { requestId: submitted, state: 'accepted_running', run: sampleRun } });
      if (url.endsWith('/backups/restore')) {
        submitted = JSON.parse(String(init?.body)).requestId as string;
        return fail(422, 'VALIDATION_ERROR');
      }
      throw new Error(`unexpected request ${url}`);
    });
    renderCard();
    await confirm();
    expect(await screen.findByText('本次恢复正在进行')).toBeInTheDocument();
    expect(screen.queryByText(/备份校验未通过/)).not.toBeInTheDocument();
  });

  it('两个待查请求乱序返回时旧请求的终态不会覆盖新请求的主反馈', async () => {
    const first = savePendingRestoreRequest(restoreRequestScope(ownerUser.id), sampleRun.objectKey!);
    const second = { ...first, requestId: '33333333-3333-4333-8333-333333333333' };
    const firstKey = Object.keys(window.localStorage).find((key) => key.includes(first.requestId))!;
    window.localStorage.setItem(firstKey.replace(first.requestId, second.requestId), JSON.stringify(second));
    let resolveOld!: (response: Response) => void;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/settings/backup')) return ok(sampleConfig);
      if (url.endsWith('/backups/runs')) return ok({ items: [sampleRun], lastFailedRun: null, restoreRequestVersion: 1 });
      if (url.endsWith('/backups/restore/status')) {
        const id = JSON.parse(String(init?.body)).requestId as string;
        if (id === first.requestId) return new Promise<Response>((resolve) => { resolveOld = resolve; });
        return ok({ request: { requestId: id, state: 'confirmed_success', run: sampleRun } });
      }
      throw new Error(`unexpected request ${url}`);
    });
    renderCard();
    expect(await screen.findByText('本次恢复已完成')).toBeInTheDocument();
    await act(async () => resolveOld(ok({ request: {
      requestId: first.requestId, state: 'confirmed_not_committed',
      run: { ...sampleRun, errorDetail: '备份校验未通过，已拒绝恢复，当前数据未改动' },
    } })));
    expect(screen.getByText('本次恢复已完成')).toBeInTheDocument();
    expect(screen.queryByText('备份校验未通过，已拒绝恢复，当前数据未改动')).not.toBeInTheDocument();
  });
});
