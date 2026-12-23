import fs from 'node:fs';
import path from 'node:path';
import { createElement } from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CodeWorkspaceStatusDto } from '@nbot/shared';
import { WorkerStatusPopover } from '../src/components/WorkerStatusPopover';
import type { NBotApiClient } from '../src/lib/api';
import {
  extractFolderDisplayName,
  getWorkerRuntimeStatus,
  isTauriDesktop,
  pickAndAuthorizeProject,
  pickProjectDirectory,
} from '../src/lib/desktopBridge';

const repoRoot = path.resolve(__dirname, '../../..');

const emptyProjectsStatus: CodeWorkspaceStatusDto = {
  online: true,
  nodeId: 'node-1',
  nodeKey: 'primary-pc',
  hostname: 'OWNER-PC',
  platform: 'win32',
  lastSeenAt: new Date().toISOString(),
  pendingApprovalsCount: 0,
  agents: {
    codex: { id: 'codex', name: 'Codex', ready: true, transport: 'acp' },
    claude: { id: 'claude', name: 'Claude Code', ready: true, transport: 'acp' },
    cursor: { id: 'cursor', name: 'Cursor', ready: false, reason: '未安装', transport: 'acp' },
    workbuddy: { id: 'workbuddy', name: 'WorkBuddy', ready: false, reason: '未安装', transport: 'acp' },
    agy: { id: 'agy', name: 'agy', ready: true, transport: 'acp' },
    dsh: { id: 'dsh', name: 'dsh', ready: true, transport: 'acp' },
    opencode: { id: 'opencode', name: 'OpenCode', ready: true, transport: 'acp' },
  },
  projects: [],
};

describe('S14 Tauri 2 桌面端桥接、原生目录授权与 Rust 薄壳规范校验', () => {
  afterEach(() => {
    delete window.__TAURI_INTERNALS__;
    delete window.__TAURI__;
    vi.restoreAllMocks();
  });

  // 场景 1：非桌面浏览器环境平稳隐藏本机目录选择按钮并安全返回 null
  it('普通网页与安卓环境 isTauriDesktop 为 false、安全返回 null 且平滑隐藏桌面授权按钮', async () => {
    const user = userEvent.setup();
    expect(isTauriDesktop()).toBe(false);
    expect(await pickProjectDirectory()).toBeNull();
    expect(await getWorkerRuntimeStatus()).toBeNull();

    render(
      createElement(WorkerStatusPopover, {
        status: emptyProjectsStatus,
        onCreateSession: async () => undefined,
        onAuthorizeLocalDir: async () => undefined,
      })
    );
    await user.click(
      screen.getByRole('button', { name: '主力电脑与 7 大外部助手状态' })
    );
    expect(
      screen.queryByRole('button', { name: /选择并授权本地项目目录/ })
    ).not.toBeInTheDocument();
  });

  // 场景 2：模拟 Tauri 2 桌面环境——原生目录选择、自动注册 authorized_projects、取消返回 null 与状态查询
  it('Tauri 2 桌面环境支持系统文件夹选择并注册 authorized_projects，取消返回 null，且展示桌面授权按钮', async () => {
    const user = userEvent.setup();
    let nextPicked: string | null = 'D:\\repos\\demo-repo';
    const invokeMock = vi.fn(async (cmd: string) => {
      if (cmd === 'pick_project_directory') return nextPicked;
      if (cmd === 'get_worker_runtime_status') {
        return {
          state: 'running',
          restartCount: 0,
          pid: 43210,
          lastError: null,
        };
      }
      return null;
    });
    window.__TAURI_INTERNALS__ = {
      invoke: invokeMock as <T = unknown>(
        cmd: string,
        args?: Record<string, unknown>
      ) => Promise<T>,
    };

    expect(isTauriDesktop()).toBe(true);
    expect(extractFolderDisplayName('D:\\repos\\demo-repo\\')).toBe('demo-repo');
    expect(extractFolderDisplayName('/Users/owner/work/NBot')).toBe('NBot');

    const status = await getWorkerRuntimeStatus();
    expect(status?.state).toBe('running');
    expect(status?.pid).toBe(43210);

    const createAuthorizedProject = vi.fn(async (req: { name: string; absPath: string; installId?: string }) => ({
      id: 'proj-new-1',
      workerNodeId: 'node-1',
      name: req.name,
      absPath: req.absPath,
      activeSessionCount: 0,
      createdAt: new Date().toISOString(),
    }));
    const fakeApi = { createAuthorizedProject } as unknown as NBotApiClient;
    const authorizedTarget = { installId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' };

    // 桌面本机目录授权必须携带已确认本机 installId；缺失目标时在打开选择器前中止
    await expect(pickAndAuthorizeProject(fakeApi)).rejects.toThrow(/本机待确认/);
    expect(
      invokeMock.mock.calls.some(([cmd]) => cmd === 'pick_project_directory')
    ).toBe(false);
    expect(createAuthorizedProject).not.toHaveBeenCalled();

    // 确认选中目录 -> 携带完整 installId 自动注册到云端白名单
    const created = await pickAndAuthorizeProject(fakeApi, authorizedTarget);
    expect(created?.name).toBe('demo-repo');
    expect(createAuthorizedProject).toHaveBeenCalledWith({
      name: 'demo-repo',
      absPath: 'D:\\repos\\demo-repo',
      installId: authorizedTarget.installId,
    });

    // 用户取消弹窗 -> 安全返回 null，绝不误调注册接口
    nextPicked = null;
    const cancelled = await pickAndAuthorizeProject(fakeApi, authorizedTarget);
    expect(cancelled).toBeNull();
    expect(createAuthorizedProject).toHaveBeenCalledTimes(1);

    // 桌面端浮层展示「本机代理边车」运行状态与「重启代理」；未确认本机身份时禁止授权目录并明确提示
    const onAuthSpy = vi.fn(async () => undefined);
    render(
      createElement(WorkerStatusPopover, {
        status: emptyProjectsStatus,
        onCreateSession: async () => undefined,
        onAuthorizeLocalDir: onAuthSpy,
      })
    );
    await user.click(
      screen.getByRole('button', { name: '主力电脑与 7 大外部助手状态' })
    );
    expect(await screen.findByText(/本机代理边车：运行中/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /重启代理/ })).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent(/本机待确认/);
    expect(
      screen.queryByRole('button', { name: /选择并授权本地项目目录/ })
    ).not.toBeInTheDocument();
    expect(onAuthSpy).not.toHaveBeenCalled();
  });

  // 场景 3：静态核对 Tauri 2 配置、图标资产与 Rust 薄壳边界（无聊天/记忆/ACP 业务逻辑）
  it('Tauri 2 配置与 Rust 源码符合薄壳边界、托盘最小化与共用前端路径契约', () => {
    const tauriConf = JSON.parse(
      fs.readFileSync(
        path.join(repoRoot, 'apps/desktop/src-tauri/tauri.conf.json'),
        'utf8'
      )
    ) as {
      productName: string;
      build: { frontendDist: string };
      bundle: { icon: string[] };
    };
    expect(tauriConf.productName).toBe('NBot');
    expect(tauriConf.build.frontendDist).toBe('../../web/dist');
    expect(tauriConf.bundle.icon).toContain('icons/icon.ico');
    expect(tauriConf.bundle.icon).toContain('icons/icon.png');
    expect(
      fs.existsSync(path.join(repoRoot, 'apps/desktop/src-tauri/icons/icon.ico'))
    ).toBe(true);
    expect(
      fs.existsSync(path.join(repoRoot, 'apps/desktop/src-tauri/icons/icon.png'))
    ).toBe(true);

    const cargoToml = fs.readFileSync(
      path.join(repoRoot, 'apps/desktop/src-tauri/Cargo.toml'),
      'utf8'
    );
    expect(cargoToml).toContain('"image-png"');

    const mainRs = fs.readFileSync(
      path.join(repoRoot, 'apps/desktop/src-tauri/src/main.rs'),
      'utf8'
    );
    expect(mainRs).toContain('async fn pick_project_directory');
    expect(mainRs).toContain('get_worker_runtime_status');
    expect(mainRs).toContain('TrayIconBuilder');
    expect(mainRs).toContain('prevent_close');
    expect(mainRs).toContain('RunEvent::Exit');

    const supRs = fs.readFileSync(
      path.join(repoRoot, 'apps/desktop/src-tauri/src/worker_supervisor.rs'),
      'utf8'
    );
    expect(supRs).toContain('WorkerSupervisor');
    expect(supRs).toContain('Condvar');
    expect(supRs).toContain('../../../packages/worker/dist/cli.js');
    // Rust 层严禁出现业务记忆/ACP 编排重写
    expect(supRs).not.toContain('buildMemoryContext');
    expect(supRs).not.toContain('session/request_permission');
  });
});
