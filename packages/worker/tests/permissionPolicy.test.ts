import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildApprovalMatchKey } from '@nbot/shared';
import {
  ApprovalGate,
  PathGuard,
  commandTouchesOutsideWorkspace,
  decidePermission,
  resolveOperation,
  type OutboundApprovalPayload,
} from '../src/index.js';

describe('M9 S3 Worker 权限策略：区内免审批、区外三选一、规则命中与只读', () => {
  it('文件操作区分工作区内外；命令路径启发式识别 ../、绝对路径与变量展开', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'nbot-policy-'));
    const workspace = path.join(base, 'workspace');
    const outside = path.join(base, 'outside');
    fs.mkdirSync(workspace, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    const guard = new PathGuard([workspace]);

    try {
      const inside = resolveOperation({
        actionType: 'file_write',
        cwd: workspace,
        pathGuard: guard,
        targetPath: 'src/a.ts',
      });
      expect(inside.scope).toBe('inside');
      expect(inside.displayPath).toBe('src/a.ts');

      const outsideFile = resolveOperation({
        actionType: 'file_write',
        cwd: workspace,
        pathGuard: guard,
        targetPath: '../outside/note.md',
      });
      expect(outsideFile.scope).toBe('outside');
      expect(outsideFile.absPath).toBe(path.join(outside, 'note.md'));

      expect(commandTouchesOutsideWorkspace('npm test', workspace, guard)).toBe(false);
      expect(commandTouchesOutsideWorkspace('git status', workspace, guard)).toBe(false);
      expect(commandTouchesOutsideWorkspace('rm -rf ..', workspace, guard)).toBe(true);
      expect(
        commandTouchesOutsideWorkspace(`cat ${path.join(outside, 'x.txt')}`, workspace, guard)
      ).toBe(true);
      expect(commandTouchesOutsideWorkspace('echo hi > ../outside/x.txt', workspace, guard)).toBe(true);
      expect(commandTouchesOutsideWorkspace('cat $HOME/secret', workspace, guard)).toBe(true);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it('三档权限矩阵：完全访问区内放行、区外询问、规则命中放行、只读拒绝', () => {
    const matchKey = buildApprovalMatchKey('file_write', 'D:/outside/note.md', null);
    expect(matchKey).toBe(buildApprovalMatchKey('file_write', 'D:/outside/note.md', null));

    expect(
      decidePermission({
        permissionMode: 'full',
        scope: 'inside',
        matchKey,
        ruleMatchKeys: new Set(),
      })
    ).toBe('auto-approve');
    expect(
      decidePermission({
        permissionMode: 'full',
        scope: 'outside',
        matchKey,
        ruleMatchKeys: new Set(),
      })
    ).toBe('ask');
    expect(
      decidePermission({
        permissionMode: 'full',
        scope: 'outside',
        matchKey,
        ruleMatchKeys: new Set([matchKey]),
      })
    ).toBe('auto-approve');
    expect(
      decidePermission({
        permissionMode: 'approval',
        scope: 'inside',
        matchKey,
        ruleMatchKeys: new Set(),
      })
    ).toBe('ask');
    expect(
      decidePermission({
        permissionMode: 'readonly',
        scope: 'inside',
        matchKey,
        ruleMatchKeys: new Set(),
      })
    ).toBe('deny');
  });

  it('ApprovalGate：完全访问区内直接落盘；区外无规则挂起、批准后落盘；规则命中不再询问；只读零改动', async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'nbot-policy-gate-'));
    const workspace = path.join(base, 'workspace');
    const outside = path.join(base, 'outside');
    fs.mkdirSync(workspace, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    const insideFile = path.join(workspace, 'inside.txt');
    const outsideFile = path.join(outside, 'outside.txt');
    fs.writeFileSync(insideFile, 'old\n', 'utf8');
    fs.writeFileSync(outsideFile, 'outside-old\n', 'utf8');
    const guard = new PathGuard([workspace]);
    const emitted: OutboundApprovalPayload[] = [];
    const gate = new ApprovalGate({
      pathGuard: guard,
      onEmitRequest: (p) => {
        emitted.push(p);
        return true;
      },
    });

    try {
      gate.setSessionPolicy('full-session', {
        permissionMode: 'full',
        ruleMatchKeys: [],
      });
      const autoInside = await gate.requestAndApply({
        sessionId: 'full-session',
        cwd: workspace,
        actionType: 'file_write',
        targetPath: 'inside.txt',
        newContent: 'new\n',
      });
      expect(autoInside.decision).toBe('approve');
      expect(emitted).toHaveLength(0);
      expect(fs.readFileSync(insideFile, 'utf8')).toBe('new\n');

      const outsideOp = resolveOperation({
        actionType: 'file_write',
        cwd: workspace,
        pathGuard: guard,
        targetPath: '../outside/outside.txt',
      });
      const pending = gate.requestAndApply({
        sessionId: 'full-session',
        cwd: workspace,
        actionType: 'file_write',
        targetPath: '../outside/outside.txt',
        newContent: 'outside-new\n',
      });
      expect(emitted).toHaveLength(1);
      expect(emitted[0].scope).toBe('outside');
      expect(emitted[0].matchKey).toBe(outsideOp.matchKey);
      gate.resolveDecision(emitted[0].workerReqId, 'approve');
      expect((await pending).decision).toBe('approve');
      expect(fs.readFileSync(outsideFile, 'utf8')).toBe('outside-new\n');

      gate.setSessionPolicy('rule-session', {
        permissionMode: 'full',
        ruleMatchKeys: [outsideOp.matchKey],
      });
      const before = emitted.length;
      const autoOutside = await gate.requestAndApply({
        sessionId: 'rule-session',
        cwd: workspace,
        actionType: 'file_write',
        targetPath: '../outside/outside.txt',
        newContent: 'rule-auto\n',
      });
      expect(autoOutside.decision).toBe('approve');
      expect(emitted.length).toBe(before);
      expect(fs.readFileSync(outsideFile, 'utf8')).toBe('rule-auto\n');

      gate.setSessionPolicy('readonly-session', {
        permissionMode: 'readonly',
        ruleMatchKeys: [],
      });
      const beforeReadonly = emitted.length;
      const readonly = await gate.requestAndApply({
        sessionId: 'readonly-session',
        cwd: workspace,
        actionType: 'file_write',
        targetPath: 'inside.txt',
        newContent: 'should-not-write\n',
      });
      expect(readonly.decision).toBe('reject');
      expect(emitted.length).toBe(beforeReadonly);
      expect(fs.readFileSync(insideFile, 'utf8')).toBe('new\n');
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});
