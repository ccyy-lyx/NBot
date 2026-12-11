import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { CodeSessionDto } from '@nbot/shared';
import { SessionCapabilitiesPopover } from '../src/components/SessionCapabilitiesPopover';
import { WebSearchMenu } from '../src/components/WebSearchMenu';
import { WorkflowModeMenu } from '../src/components/WorkflowModeMenu';

const session: CodeSessionDto = {
  id: 'sess-1',
  projectId: 'proj-1',
  projectName: 'demo-repo',
  agentId: 'codex',
  title: 'demo',
  activeWorkflowSkill: 'auto',
  status: 'idle',
  externalSessionRef: null,
  permissionMode: 'full',
  workflowMode: 'nbot',
  webSearchMode: 'inherit',
  capabilitySnapshot: {
    skills: [
      { name: 'wf-clarify', source: 'coding_flow' },
      { name: 'wf-plan', source: 'coding_flow' },
    ],
    mcpServers: [{ name: 'context7', toolCount: 2, enabled: true }],
    probedAt: '2026-12-11T00:00:00.000Z',
  },
  createdAt: '2026-12-11T00:00:00.000Z',
  updatedAt: '2026-12-11T00:00:00.000Z',
};

describe('O9 会话模式菜单与能力透视', () => {
  it('工作流菜单选择后回调 native，且保留 NBot 工作流选项', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn(async () => undefined);
    render(
      <WorkflowModeMenu value="nbot" onChange={onChange} />
    );
    await user.click(screen.getByRole('button', { name: /工作流：/ }));
    expect(screen.getByText('NBot 工作流')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /跟随助手原生/ }));
    await waitFor(() => expect(onChange).toHaveBeenCalledWith('native'));
  });

  it('联网菜单在助手不支持时置灰并说明原因', () => {
    render(
      <WebSearchMenu
        value="inherit"
        onChange={vi.fn()}
        disabledReason="当前助手暂不支持原生联网开关"
      />
    );
    const trigger = screen.getByRole('button', { name: /联网：/ });
    expect(trigger).toBeDisabled();
    expect(trigger).toHaveAttribute(
      'title',
      '当前助手暂不支持原生联网开关'
    );
  });

  it('本次加载展示工作流、联网、技能数与 MCP 服务', async () => {
    const user = userEvent.setup();
    const onLoadServers = vi.fn(async () => [
      { name: 'context7', toolCount: 2, enabled: true },
      { name: 'github', toolCount: 5, enabled: false },
    ]);
    render(
      <SessionCapabilitiesPopover
        session={session}
        onLoadServers={onLoadServers}
      />
    );
    await user.click(screen.getByRole('button', { name: /本次加载/ }));
    expect(await screen.findByText('Codex 技能 · 2')).toBeInTheDocument();
    expect(screen.getByText('NBot 工作流')).toBeInTheDocument();
    expect(screen.getByText('跟随助手')).toBeInTheDocument();
    expect(screen.getByText('context7')).toBeInTheDocument();
    expect(screen.getByText('github')).toBeInTheDocument();
    expect(onLoadServers).toHaveBeenCalledTimes(1);
  });
});
