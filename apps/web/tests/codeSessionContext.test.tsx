import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { expect, it, vi } from 'vitest';
import type { CodeSessionContext, CodeSessionDto, ContextAddonDto } from '@nbot/shared';
import { SessionCapabilitiesPopover } from '../src/components/SessionCapabilitiesPopover';

const scannedAt = '2026-12-14T01:15:00.000Z';
const lastReadAt = '2026-12-14T01:14:58.000Z';
const fileMtime = '2026-12-13T23:10:00.000Z';
const rescannedAt = '2026-12-14T02:01:00.000Z';
const session: CodeSessionDto = {
  id: 'context-session', projectId: 'context-project', agentId: 'claude', title: '规则检查',
  status: 'idle', externalSessionRef: null, activeWorkflowSkill: 'wf-review',
  createdAt: scannedAt, updatedAt: scannedAt,
};
const pathHint: ContextAddonDto = {
  id: 'project.hint:claude', label: 'CLAUDE.md', available: true, relativePath: 'CLAUDE.md', read: null,
};
const general: ContextAddonDto = {
  id: 'builtin.general', label: '通用工程与表达底线', available: true, relativePath: null, read: null,
};

const context: CodeSessionContext = {
  sessionId: session.id, scopeKey: 'a'.repeat(64), workdirKind: 'worktree', workerState: 'online', source: 'cache',
  prefs: { revision: '0', sessionExcludedIds: [] }, addons: [pathHint, general], latestDelivery: null, failure: null,
  snapshot: {
    lastScannedAt: scannedAt, coverage: 'partial', addons: [pathHint, general],
    checked: ['AGENTS.md', 'CLAUDE.md', '.agents/rules'], skipped: [{ relativePath: '.agents/rules', reason: 'budget' }],
    files: ['AGENTS.md', 'CLAUDE.md'].map((relativePath) => ({
      id: `rule:${relativePath}`, relativePath, fileMtime, sizeBytes: 100,
      scope: 'project', read: { lastReadAt, purpose: 'scan' }, externalReadAt: null,
    })),
    relations: [
      { kind: 'duplicate', leftId: 'rule:AGENTS.md', rightId: 'rule:CLAUDE.md', topic: 'precommit_check',
        scope: 'project', preferredId: null, basis: 'same_requirement' },
      { kind: 'overrides', leftId: 'rule:AGENTS.md', rightId: 'builtin.general', topic: 'precommit_check',
        scope: 'project', preferredId: 'rule:AGENTS.md', basis: 'project_over_nbot' },
      { kind: 'possible_conflict', leftId: 'rule:AGENTS.md', rightId: 'rule:CLAUDE.md', topic: 'log_retention',
        scope: 'project', preferredId: null, basis: 'external_priority_unverified' },
    ],
  },
};

function renderPopover(initial: CodeSessionContext, scan = vi.fn<() => Promise<CodeSessionContext>>()) {
  const toggleOnce = vi.fn();
  const toggleSession = vi.fn();
  function Fixture() {
    const [data, setData] = useState(initial);
    const [scanning, setScanning] = useState(false);
    return <SessionCapabilitiesPopover session={session} contextView={{
      data, scanning, loading: false, saving: false, confirming: false, denied: false,
      error: null, selectionNotice: null, onceExcludedIds: [], queuedDeliveries: [],
      refresh: vi.fn(),
      scan: async () => {
        setScanning(true);
        try { setData(await scan()); } finally { setScanning(false); }
      },
      toggleOnce, toggleSession, clearSession: vi.fn(),
    }} />;
  }
  render(<Fixture />);
  return { toggleOnce, toggleSession };
}

async function openPopover() {
  await userEvent.click(screen.getByRole('button', { name: '本次加载' }));
  return within(screen.getByRole('dialog', { name: '本次加载' }));
}

// M3-A 判断必须相互独立，部分未检查需给出范围和原因，缓存不能把探测时间冒充读过。
it('显示三种规则关系、范围及独立的扫描、读取和文件修改时间', async () => {
  renderPopover(context);
  const dialog = await openPopover();
  expect(dialog.getByText(/当前工作目录.*隔离工作目录/)).toBeVisible();
  expect(dialog.getByText('上次结果')).toBeVisible();
  expect(dialog.getByText(/内容重复.*提交前检查/)).toBeVisible();
  expect(dialog.getByText(/明确覆盖.*提交前检查/)).toBeVisible();
  expect(dialog.getByText(/可能冲突.*日志保留/)).toBeVisible();
  expect(dialog.getByText(/AGENTS\.md 优先.*项目约定优先于 NBot/)).toBeVisible();
  expect(dialog.getByText(/优先顺序由外部助手决定，NBot 未证实/)).toBeVisible();
  expect(dialog.getByText(/部分未检查/)).toBeVisible();
  await userEvent.click(dialog.getByText('检查范围与跳过原因'));
  expect(dialog.getByText(/超出扫描预算/)).toBeVisible();
  const times = (label: string) => dialog.getAllByText(label).map((node) => node.parentElement?.querySelector('time')?.dateTime);
  expect(times('上次扫描成功')).toEqual([scannedAt]);
  expect(times('NBot 上次读取')).toEqual([lastReadAt, lastReadAt]);
  expect(times('文件修改时间')).toEqual([fileMtime, fileMtime]);
  expect(dialog.getAllByText('外部助手读取时间未知')).toHaveLength(2);
});

// M3-A 首次缓存为空，刷新从扫描中进入成功；随后的离线失败保留原时间并允许重试。
it('区分首次无记录、扫描中、成功更新和本机离线的旧结果', async () => {
  let finishScan!: (value: CodeSessionContext) => void;
  const scan = vi.fn<() => Promise<CodeSessionContext>>()
    .mockImplementationOnce(() => new Promise((resolve) => { finishScan = resolve; }))
    .mockResolvedValueOnce({ ...context, workerState: 'offline', failure: 'WORKER_OFFLINE' })
    .mockResolvedValueOnce({ ...context, source: 'fresh', snapshot: { ...context.snapshot!, lastScannedAt: rescannedAt } });
  renderPopover({ ...context, snapshot: null, addons: [], source: 'none' }, scan);
  const dialog = await openPopover();
  expect(dialog.getByText('尚无扫描记录')).toBeVisible();
  expect(dialog.getByText('当前没有 NBot 附加项')).toBeVisible();
  await userEvent.click(dialog.getByRole('button', { name: '刷新扫描' }));
  expect(dialog.getByRole('button', { name: '扫描中…' })).toBeDisabled();
  await act(async () => finishScan({ ...context, source: 'fresh' }));
  expect(dialog.getByText('上次扫描成功').parentElement?.querySelector('time')).toHaveAttribute('datetime', scannedAt);
  await userEvent.click(dialog.getByRole('button', { name: '刷新扫描' }));
  expect(dialog.getByText(/主力电脑离线/)).toBeVisible();
  expect(dialog.getByText('上次结果')).toBeVisible();
  expect(dialog.getByText('上次扫描成功').parentElement?.querySelector('time')).toHaveAttribute('datetime', scannedAt);
  await userEvent.click(dialog.getByRole('button', { name: '刷新扫描' }));
  expect(dialog.getByText('上次扫描成功').parentElement?.querySelector('time')).toHaveAttribute('datetime', rescannedAt);
  expect(dialog.queryByText(/主力电脑离线/)).toBeNull();
});

// M3-C 同一个文件的原生读取行是证据，NBot 真正可控的路径提示才提供选择。
it('原生规则无开关，只通过 NBot 附加项排除路径提示', async () => {
  const { toggleOnce, toggleSession } = renderPopover(context);
  const dialog = await openPopover();
  const rules = within(dialog.getByRole('list', { name: '仓库规则文件' }));
  expect(rules.getByText('CLAUDE.md')).toBeVisible();
  expect(rules.getAllByText('仅提示，外部助手自带读取不受 NBot 拦截').length).toBeGreaterThan(0);
  expect(rules.queryByRole('checkbox')).toBeNull();
  const hint = within(dialog.getByRole('group', { name: 'CLAUDE.md · NBot 路径提示' }));
  await userEvent.click(hint.getByRole('checkbox', { name: '本次不注入' }));
  await userEvent.click(hint.getByRole('checkbox', { name: '本会话不注入' }));
  expect(toggleOnce).toHaveBeenCalledWith('project.hint:claude');
  expect(toggleSession).toHaveBeenCalledWith('project.hint:claude');
});
