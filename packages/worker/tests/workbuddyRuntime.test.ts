import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { PathGuard } from '../src/pathGuard.js';
import { WorkbuddyToolProxy } from '../src/runtime/workbuddyToolProxy.js';
import { createWorkbuddyRuntime } from '../src/runtime/workbuddyRuntime.js';
import type { NativeApprovalRequest } from '../src/runtime/types.js';

function approval(
  decision: 'approve' | 'reject',
  seen: NativeApprovalRequest[]
) {
  return async (req: NativeApprovalRequest) => {
    seen.push(req);
    return { decision, optionId: decision === 'approve' ? 'allow_once' : 'reject_once' };
  };
}

describe('S9 WorkBuddy 工具代理：fs/terminal 全部经 PathGuard 与执行前审批', () => {
  it('区内读取直接返回，区外读取必须审批且拒绝时不泄漏内容', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nbot-wb-'));
    const insideFile = path.join(root, 'a.txt');
    fs.writeFileSync(insideFile, 'hello', 'utf8');
    const outsideFile = path.join(path.dirname(root), `outside-${Date.now()}.txt`);
    fs.writeFileSync(outsideFile, 'secret', 'utf8');
    const proxy = new WorkbuddyToolProxy(new PathGuard([root]));

    const inside = await proxy.handle(
      'fs/read_text_file',
      { path: insideFile },
      { cwd: root }
    );
    expect(inside.content).toBe('hello');

    const seen: NativeApprovalRequest[] = [];
    const rejected = proxy.handle(
      'fs/read_text_file',
      { path: outsideFile },
      { cwd: root, requestApproval: approval('reject', seen) }
    );
    await expect(rejected).rejects.toThrow(/拒绝读取/);
    expect(seen[0].targetPath).toContain('outside-');
    expect(seen[0].actionType).toBe('file_write');
  });

  it('写入拒绝零改动、批准后落盘；路径穿越按区外处理', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nbot-wb-'));
    const proxy = new WorkbuddyToolProxy(new PathGuard([root]));
    const target = path.join(root, 'sub', 'new.txt');

    const seen: NativeApprovalRequest[] = [];
    await expect(
      proxy.handle(
        'fs/write_text_file',
        { path: target, content: 'x' },
        { cwd: root, requestApproval: approval('reject', seen) }
      )
    ).rejects.toThrow(/拒绝写入/);
    expect(fs.existsSync(target)).toBe(false);

    await proxy.handle(
      'fs/write_text_file',
      { path: target, content: 'approved' },
      { cwd: root, requestApproval: approval('approve', seen) }
    );
    expect(fs.readFileSync(target, 'utf8')).toBe('approved');

    const outsideTarget = path.join(path.dirname(root), `escape-${Date.now()}.txt`);
    const traverseSeen: NativeApprovalRequest[] = [];
    await expect(
      proxy.handle(
        'fs/write_text_file',
        { path: `../${path.basename(outsideTarget)}`, content: 'evil' },
        { cwd: root, requestApproval: approval('reject', traverseSeen) }
      )
    ).rejects.toThrow(/拒绝写入/);
    expect(fs.existsSync(outsideTarget)).toBe(false);
  });

  it('终端命令拒绝零执行、批准后执行并返回退出码', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nbot-wb-'));
    const proxy = new WorkbuddyToolProxy(new PathGuard([root]));
    const seen: NativeApprovalRequest[] = [];

    await expect(
      proxy.handle(
        'terminal/create',
        { command: 'echo should-not-run' },
        { cwd: root, requestApproval: approval('reject', seen) }
      )
    ).rejects.toThrow(/拒绝执行/);

    const result = await proxy.handle(
      'terminal/create',
      { command: 'echo workbuddy-ok' },
      { cwd: root, requestApproval: approval('approve', seen) }
    );
    expect(String(result.stdout)).toContain('workbuddy-ok');
    expect(result.exitCode).toBe(0);
    expect(seen.every((item) => item.actionType === 'terminal_exec')).toBe(true);
  });

  it('未知工具请求一律拒绝；本机缺少 codebuddy 时运行时显式不可用', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nbot-wb-'));
    const proxy = new WorkbuddyToolProxy(new PathGuard([root]));
    await expect(
      proxy.handle('fs/unsupported', {}, { cwd: root })
    ).rejects.toThrow(/不支持的请求/);

    const runtime = createWorkbuddyRuntime({
      pathGuard: new PathGuard([root]),
      command: 'definitely-missing-codebuddy-xyz',
    });
    const status = await runtime.detect();
    expect(status.ready).toBe(false);
    expect(status.reason).toContain('CODEBUDDY_ACP_UNAVAILABLE');
  });

  it('审批回调缺失时 fail-closed（不写盘、不执行）', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nbot-wb-'));
    const proxy = new WorkbuddyToolProxy(new PathGuard([root]));
    await expect(
      proxy.handle(
        'fs/write_text_file',
        { path: path.join(root, 'x.txt'), content: 'x' },
        { cwd: root }
      )
    ).rejects.toThrow(/拒绝写入/);
    expect(fs.existsSync(path.join(root, 'x.txt'))).toBe(false);
  });
});
