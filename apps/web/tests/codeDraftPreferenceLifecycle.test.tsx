import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { CodeAgentCapabilitiesDto, CodeWorkspaceStatusDto } from '@nbot/shared';
import { CodeDraftSession } from '../src/components/CodeDraftSession';
import type { NBotApiClient } from '../src/lib/api';
import type { CodeModelPreferencePatch } from '../src/lib/codeModelPreferences';

describe('草稿页模型偏好的请求时序', () => {
  it('状态更新带来较新偏好后，旧的首次目录不能回退模型标记', async () => {
    const models = [{ id: 'a', name: 'Model A' }, { id: 'b', name: 'Model B' }];
    const preference = {
      agentId: 'codex' as const, hiddenModels: [], favoriteModels: [], modelOrder: [], revision: 1, updatedAt: '',
    };
    const capabilities: CodeAgentCapabilitiesDto = {
      agentId: 'codex', runtimeKind: 'codex-app-server', implementation: 'test', providerLabel: 'Codex',
      models, modes: [], efforts: [], actions: [], supportsQuestions: false, supportsFork: false,
      supportsResume: true, fetchedAt: '', source: 'worker', modelPreferences: preference,
    };
    const makeStatus = (caps: CodeAgentCapabilitiesDto) => ({
      online: true,
      projects: [{ id: 'proj', name: 'demo', absPath: 'D:/demo', workerNodeId: 'node', activeSessionCount: 0, createdAt: '' }],
      agents: { codex: { id: 'codex', name: 'Codex', ready: true, models, capabilities: caps } },
    } as unknown as CodeWorkspaceStatusDto);
    let finishCapabilities: (value: CodeAgentCapabilitiesDto) => void = () => undefined;
    const onLoadCapabilities = vi.fn(
      () => new Promise<CodeAgentCapabilitiesDto>((resolve) => { finishCapabilities = resolve; })
    );
    const common = {
      initialProjectId: 'proj',
      onAddWorkspace: () => undefined,
      onCreateAndSend: async () => undefined,
      onLoadCapabilities,
    };
    const rendered = render(<CodeDraftSession {...common} status={makeStatus(capabilities)} />);
    const trigger = await screen.findByRole('button', { name: '选择模型与档位' });
    await waitFor(() => expect(trigger).toHaveTextContent('Model A'));
    rendered.rerender(<CodeDraftSession {...common} status={makeStatus({
      ...capabilities,
      models: [models[0], { ...models[1], hidden: true }],
      modelPreferences: { ...preference, hiddenModels: ['b'], revision: 2 },
    })} />);
    await act(async () => finishCapabilities({ ...capabilities, models: [models[1]] }));
    await waitFor(() => expect(trigger).not.toHaveTextContent('Model B'));
  });

  it('状态目录先自动选中模型后，较新偏好隐藏该模型时应改选可见模型', async () => {
    const models = [{ id: 'a', name: 'Model A' }, { id: 'b', name: 'Model B' }];
    const preference = {
      agentId: 'codex' as const,
      hiddenModels: ['a'],
      favoriteModels: [],
      modelOrder: [],
      revision: 2,
      updatedAt: '',
    };
    const status = {
      online: true,
      projects: [{ id: 'proj', name: 'demo', absPath: 'D:/demo', workerNodeId: 'node', activeSessionCount: 0, createdAt: '' }],
      agents: { codex: { id: 'codex', name: 'Codex', ready: true, models } },
    } as unknown as CodeWorkspaceStatusDto;
    let finishCapabilities: (value: CodeAgentCapabilitiesDto) => void = () => undefined;
    const onLoadCapabilities = vi.fn(
      () => new Promise<CodeAgentCapabilitiesDto>((resolve) => { finishCapabilities = resolve; })
    );

    render(
      <CodeDraftSession
        status={status}
        initialProjectId="proj"
        onAddWorkspace={() => undefined}
        onCreateAndSend={async () => undefined}
        onLoadCapabilities={onLoadCapabilities}
      />
    );
    const trigger = await screen.findByRole('button', { name: '选择模型与档位' });
    await waitFor(() => expect(trigger).toHaveTextContent('Model A'));
    await act(async () => finishCapabilities({
      agentId: 'codex',
      runtimeKind: 'codex-app-server',
      implementation: 'test',
      providerLabel: 'Codex',
      models,
      modes: [],
      efforts: [],
      actions: [],
      supportsQuestions: false,
      supportsFork: false,
      supportsResume: true,
      fetchedAt: '',
      source: 'worker',
      modelPreferences: preference,
    }));
    await waitFor(() => expect(trigger).toHaveTextContent('Model B'));
    expect(trigger).not.toHaveTextContent('Model A');
  });

  it('没有能力目录时隐藏自动选中的模型后应改选可见模型', async () => {
    const user = userEvent.setup();
    const models = [{ id: 'a', name: 'Model A' }, { id: 'b', name: 'Model B' }];
    const status = {
      online: true,
      projects: [{ id: 'proj', name: 'demo', absPath: 'D:/demo', workerNodeId: 'node', activeSessionCount: 0, createdAt: '' }],
      agents: { codex: { id: 'codex', name: 'Codex', ready: true, models } },
    } as unknown as CodeWorkspaceStatusDto;
    const saved = {
      agentId: 'codex' as const,
      hiddenModels: ['a'],
      favoriteModels: [],
      modelOrder: [],
      revision: 1,
      updatedAt: '',
    };
    const current = {
      agentId: 'codex' as const,
      hiddenModels: [],
      favoriteModels: [],
      modelOrder: [],
      revision: 0,
      updatedAt: '',
    };
    const api = {
      listCodeModelPreferences: vi.fn(async () => ({ items: [current] })),
    } as unknown as NBotApiClient;
    const onSaveModelPreferences = vi.fn(async () => saved);

    render(
      <CodeDraftSession
        status={status}
        api={api}
        initialProjectId="proj"
        onAddWorkspace={() => undefined}
        onCreateAndSend={async () => undefined}
        onSaveModelPreferences={onSaveModelPreferences}
      />
    );
    const trigger = await screen.findByRole('button', { name: '选择模型与档位' });
    await waitFor(() => expect(trigger).toHaveTextContent('Model A'));
    await user.click(trigger);
    const dialog = screen.getByRole('dialog', { name: '模型与档位' });
    await user.click(await within(dialog).findByRole('button', { name: '隐藏 Model A' }));
    await waitFor(() => expect(onSaveModelPreferences).toHaveBeenCalled());
    await waitFor(() => expect(trigger).toHaveTextContent('Model B'));
  });

  it('用户显式选择的模型后来被隐藏时仍保留，不强制切换', async () => {
    const user = userEvent.setup();
    const models = [{ id: 'a', name: 'Model A' }, { id: 'b', name: 'Model B' }];
    const status = {
      online: true,
      projects: [{ id: 'proj', name: 'demo', absPath: 'D:/demo', workerNodeId: 'node', activeSessionCount: 0, createdAt: '' }],
      agents: { codex: { id: 'codex', name: 'Codex', ready: true, models } },
    } as unknown as CodeWorkspaceStatusDto;
    const hiddenPreference = {
      agentId: 'codex' as const,
      hiddenModels: ['a'],
      favoriteModels: [],
      modelOrder: [],
      revision: 2,
      updatedAt: '',
    };

    const rendered = render(
      <CodeDraftSession
        status={status}
        initialProjectId="proj"
        onAddWorkspace={() => undefined}
        onCreateAndSend={async () => undefined}
      />
    );
    const trigger = await screen.findByRole('button', { name: '选择模型与档位' });
    await waitFor(() => expect(trigger).toHaveTextContent('Model A'));
    await user.click(trigger);
    const dialog = screen.getByRole('dialog', { name: '模型与档位' });
    await user.click(await within(dialog).findByRole('button', { name: 'Model A' }));
    rendered.rerender(
      <CodeDraftSession
        status={{
          ...status,
          agents: {
            codex: {
              id: 'codex',
              name: 'Codex',
              ready: true,
              models,
              capabilities: {
                agentId: 'codex',
                runtimeKind: 'codex-app-server',
                implementation: 'test',
                providerLabel: 'Codex',
                models: [{ ...models[0], hidden: true }, models[1]],
                modes: [],
                efforts: [],
                actions: [],
                supportsQuestions: false,
                supportsFork: false,
                supportsResume: true,
                fetchedAt: '',
                source: 'worker',
                modelPreferences: hiddenPreference,
              },
            },
          },
        } as unknown as CodeWorkspaceStatusDto}
        initialProjectId="proj"
        onAddWorkspace={() => undefined}
        onCreateAndSend={async () => undefined}
      />
    );
    await waitFor(() => expect(trigger).toHaveTextContent('Model A'));
    expect(trigger).not.toHaveTextContent('Model B');
  });

  it('首次目录迟到时保留已保存的偏好，避免自动选中已隐藏模型', async () => {
    const user = userEvent.setup();
    const preference = {
      agentId: 'codex' as const,
      hiddenModels: [],
      favoriteModels: [],
      modelOrder: [],
      revision: 1,
      updatedAt: '',
    };
    const models = [{ id: 'a', name: 'Model A' }, { id: 'b', name: 'Model B' }];
    const status = {
      online: true,
      projects: [{ id: 'proj', name: 'demo', absPath: 'D:/demo', workerNodeId: 'node', activeSessionCount: 0, createdAt: '' }],
      agents: { codex: { id: 'codex', name: 'Codex', ready: true, models } },
    } as unknown as CodeWorkspaceStatusDto;
    const api = {
      listCodeModelPreferences: vi.fn(async () => ({ items: [preference] })),
    } as unknown as NBotApiClient;
    let finishCapabilities: (value: CodeAgentCapabilitiesDto) => void = () => undefined;
    const onLoadCapabilities = vi.fn(
      () => new Promise<CodeAgentCapabilitiesDto>((resolve) => { finishCapabilities = resolve; })
    );
    const onSaveModelPreferences = vi.fn(async (_agent: string, patch: CodeModelPreferencePatch) => ({
      ...preference, ...patch, revision: 2,
    }));
    const lateCapabilities: CodeAgentCapabilitiesDto = {
      agentId: 'codex',
      runtimeKind: 'codex-app-server',
      implementation: 'test',
      providerLabel: 'Codex',
      models: [models[1]],
      modes: [],
      efforts: [],
      actions: [],
      supportsQuestions: false,
      supportsFork: false,
      supportsResume: true,
      fetchedAt: '',
      source: 'worker',
      modelPreferences: preference,
    };

    render(
      <CodeDraftSession
        status={status}
        api={api}
        initialProjectId="proj"
        onAddWorkspace={() => undefined}
        onCreateAndSend={async () => undefined}
        onLoadCapabilities={onLoadCapabilities}
        onSaveModelPreferences={onSaveModelPreferences}
      />
    );
    const trigger = await screen.findByRole('button', { name: '选择模型与档位' });
    await user.click(trigger);
    const dialog = screen.getByRole('dialog', { name: '模型与档位' });
    await user.click(await within(dialog).findByRole('button', { name: '隐藏 Model B' }));
    await waitFor(() => expect(onSaveModelPreferences).toHaveBeenCalledWith(
      'codex', expect.objectContaining({ hiddenModels: ['b'] }), 1
    ));
    await act(async () => finishCapabilities(lateCapabilities));
    await waitFor(() => expect(trigger).not.toHaveTextContent('Model B'));
    expect(within(dialog).queryByRole('button', { name: 'Model B' })).not.toBeInTheDocument();
  });
});
