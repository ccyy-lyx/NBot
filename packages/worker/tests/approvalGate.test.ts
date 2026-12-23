import { execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  ApprovalGate,
  buildUnifiedDiff,
  PathGuard,
  type OutboundApprovalPayload,
} from '../src/index.js';

describe('S10 本地审批永久阻塞网关与 Unified Diff 生成验证', () => {
  // 场景：Unified Diff 精确生成修改、新建与删除差异块
  it('buildUnifiedDiff 准确生成逐行增删对比块', () => {
    const diff = buildUnifiedDiff(
      'README.md',
      '# NBot\n第一行\n',
      '# NBot\n第一行\nNBot 验收测试通过\n'
    );
    expect(diff).toContain('--- a/README.md');
    expect(diff).toContain('+++ b/README.md');
    expect(diff).toContain(' # NBot');
    expect(diff).toContain('+NBot 验收测试通过');

    const delDiff = buildUnifiedDiff('old.txt', '待删内容\n', null);
    expect(delDiff).toContain('+++ /dev/null');
    expect(delDiff).toContain('-待删内容');
  });

  // 场景：永久等待绝无超时自动批准（推进假时钟 10 小时仍保持挂起且磁盘 0 改动），批准落盘、拒绝/断线 0 改动
  it('永久等待 10 小时无自动批准定时器，批准落盘，拒绝与断线本地磁盘严格零改动', async () => {
    vi.useFakeTimers();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nbot-apv-'));
    const readmePath = path.join(tmpDir, 'README.md');
    const originalText = '# Demo Repo\n原始正文\n';
    fs.writeFileSync(readmePath, originalText, 'utf8');

    try {
      const emitted: OutboundApprovalPayload[] = [];
      const gate = new ApprovalGate({
        pathGuard: new PathGuard([tmpDir]),
        onEmitRequest: (p) => {
          emitted.push(p);
          return true;
        },
      });

      // 1. 发起写入申请并推进假时钟 10 小时：必须始终挂起且磁盘零改动
      let settled = false;
      const pendingPromise = gate
        .requestAndApply({
          sessionId: 'sess-1',
          cwd: tmpDir,
          actionType: 'file_write',
          targetPath: 'README.md',
          newContent: `${originalText}NBot 验收测试通过\n`,
        })
        .then((res) => {
          settled = true;
          return res;
        });

      await vi.advanceTimersByTimeAsync(10 * 60 * 60 * 1000);
      expect(settled).toBe(false);
      expect(gate.getPendingCount()).toBe(1);
      expect(fs.readFileSync(readmePath, 'utf8')).toBe(originalText);
      expect(emitted[0].diffText).toContain('+NBot 验收测试通过');

      // 2. 人工 approve 后立即解除阻塞并写入磁盘
      gate.resolveDecision(emitted[0].workerReqId, 'approve');
      const res1 = await pendingPromise;
      expect(res1.decision).toBe('approve');
      expect(fs.readFileSync(readmePath, 'utf8')).toContain('NBot 验收测试通过');

      const afterApprove = fs.readFileSync(readmePath, 'utf8');

      // 3. 发起第二次写入 -> reject -> 磁盘零改动
      const rejectPromise = gate.requestAndApply({
        sessionId: 'sess-1',
        cwd: tmpDir,
        actionType: 'file_write',
        targetPath: 'README.md',
        newContent: '危险覆盖内容',
      });
      gate.resolveDecision(emitted[1].workerReqId, 'reject');
      const res2 = await rejectPromise;
      expect(res2.decision).toBe('reject');
      expect(fs.readFileSync(readmePath, 'utf8')).toBe(afterApprove);

      // 4. 发起第三次删除 -> 断线 rejectAllOnDisconnect -> 磁盘文件完好无损
      const discPromise = gate.requestAndApply({
        sessionId: 'sess-1',
        cwd: tmpDir,
        actionType: 'file_delete',
        targetPath: 'README.md',
      });
      const abortedNum = gate.rejectAllOnDisconnect();
      expect(abortedNum).toBe(1);
      const res3 = await discPromise;
      expect(res3.decision).toBe('abort');
      expect(fs.existsSync(readmePath)).toBe(true);
      expect(fs.readFileSync(readmePath, 'utf8')).toBe(afterApprove);
    } finally {
      vi.useRealTimers();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

/**
 * M2/S10 三级本地审批边界（AC-024/AC-025）：在真实文件与真实命令接缝上逐档断言零越权改动。
 * 命令接缝遵循客户端真实路径：审批网关给出决议后，只有 approve 才由工具侧执行命令文本。
 */
describe('M2/S10 三级本地审批边界（只读 / 授权内外 / 需审批，真实文件与命令接缝）', () => {
  function makeDirs(): { root: string; inside: string; outside: string } {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nbot-apv-boundary-'));
    const inside = path.join(root, 'workspace');
    const outside = path.join(root, 'outside');
    fs.mkdirSync(inside, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    return { root, inside, outside };
  }

  /** 真实命令接缝：仅当网关放行（approve）时才在本机执行命令文本并把执行结果写入标记。 */
  async function runCommandThroughGate(
    gate: ApprovalGate,
    params: {
      sessionId: string;
      cwd: string;
      commandText: string;
    }
  ): Promise<{ decision: string; workerReqId: string }> {
    const result = await gate.requestAndApply({
      sessionId: params.sessionId,
      cwd: params.cwd,
      actionType: 'terminal_exec',
      commandText: params.commandText,
      applyFileChangeOnApprove: false,
    });
    if (result.decision === 'approve') {
      execSync(params.commandText, { cwd: params.cwd, stdio: 'ignore' });
    }
    return { decision: result.decision, workerReqId: result.workerReqId };
  }

  const INSIDE_CMD = `node -e "require('fs').writeFileSync('cmd-inside.txt','executed')"`;

  it('只读档：文件写入、删除与命令全部直接拒绝，零审批请求、零挂起、真实磁盘与命令标记零改动', async () => {
    const { root, inside, outside } = makeDirs();
    try {
      const doc = path.join(inside, 'doc.txt');
      fs.writeFileSync(doc, '原始内容\n', 'utf8');
      const outsideDoc = path.join(outside, 'keep.txt');
      fs.writeFileSync(outsideDoc, '区外原文\n', 'utf8');
      const emitted: OutboundApprovalPayload[] = [];
      const gate = new ApprovalGate({
        pathGuard: new PathGuard([inside]),
        onEmitRequest: (p) => {
          emitted.push(p);
          return true;
        },
      });
      gate.setSessionPolicy('sess-readonly', { permissionMode: 'readonly', ruleMatchKeys: [] });

      const write = await gate.requestAndApply({
        sessionId: 'sess-readonly',
        cwd: inside,
        actionType: 'file_write',
        targetPath: 'doc.txt',
        newContent: '被篡改内容\n',
      });
      expect(write.decision).toBe('reject');
      expect(fs.readFileSync(doc, 'utf8')).toBe('原始内容\n');

      const del = await gate.requestAndApply({
        sessionId: 'sess-readonly',
        cwd: inside,
        actionType: 'file_delete',
        targetPath: 'doc.txt',
      });
      expect(del.decision).toBe('reject');
      expect(fs.existsSync(doc)).toBe(true);
      expect(fs.readFileSync(doc, 'utf8')).toBe('原始内容\n');

      const outsideWrite = await gate.requestAndApply({
        sessionId: 'sess-readonly',
        cwd: inside,
        actionType: 'file_write',
        targetPath: outsideDoc,
        newContent: '越权修改\n',
      });
      expect(outsideWrite.decision).toBe('reject');
      expect(fs.readFileSync(outsideDoc, 'utf8')).toBe('区外原文\n');

      const cmd = await runCommandThroughGate(gate, {
        sessionId: 'sess-readonly',
        cwd: inside,
        commandText: INSIDE_CMD,
      });
      expect(cmd.decision).toBe('reject');
      expect(fs.existsSync(path.join(inside, 'cmd-inside.txt'))).toBe(false);
      expect(fs.readdirSync(inside)).toEqual(['doc.txt']);

      // 只读档不产生挂起审批、不向 Hub 发审批请求。
      expect(gate.getPendingCount()).toBe(0);
      expect(emitted).toHaveLength(0);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('完全访问档：授权内文件写/删与命令直接放行；授权外一律挂起，拒绝零改动、批准才落盘；「总是允许」只匹配同一操作', async () => {
    vi.useFakeTimers();
    const { root, inside, outside } = makeDirs();
    try {
      const emitted: OutboundApprovalPayload[] = [];
      const gate = new ApprovalGate({
        pathGuard: new PathGuard([inside]),
        onEmitRequest: (p) => {
          emitted.push(p);
          return true;
        },
      });
      gate.setSessionPolicy('sess-full', { permissionMode: 'full', ruleMatchKeys: [] });

      // 1) 授权内：文件新建与命令直接放行（零挂起）。
      const created = path.join(inside, 'created.txt');
      const write = await gate.requestAndApply({
        sessionId: 'sess-full',
        cwd: inside,
        actionType: 'file_write',
        targetPath: 'created.txt',
        newContent: '授权内新建\n',
      });
      expect(write.decision).toBe('approve');
      expect(fs.readFileSync(created, 'utf8')).toBe('授权内新建\n');
      expect(gate.getPendingCount()).toBe(0);
      expect(emitted).toHaveLength(0);

      const cmdInside = await runCommandThroughGate(gate, {
        sessionId: 'sess-full',
        cwd: inside,
        commandText: INSIDE_CMD,
      });
      expect(cmdInside.decision).toBe('approve');
      expect(fs.readFileSync(path.join(inside, 'cmd-inside.txt'), 'utf8')).toBe('executed');
      expect(emitted).toHaveLength(0);

      // 授权内删除：直接放行并真实删除。
      const del = await gate.requestAndApply({
        sessionId: 'sess-full',
        cwd: inside,
        actionType: 'file_delete',
        targetPath: 'created.txt',
      });
      expect(del.decision).toBe('approve');
      expect(fs.existsSync(created)).toBe(false);

      // 2) 授权外：挂起等待，绝不自动放行；拒绝后区外文件与区外目录严格零改动。
      const outsideDoc = path.join(outside, 'secret.txt');
      fs.writeFileSync(outsideDoc, '区外原文\n', 'utf8');
      let outsideSettled = false;
      const outsidePending = gate
        .requestAndApply({
          sessionId: 'sess-full',
          cwd: inside,
          actionType: 'file_write',
          targetPath: outsideDoc,
          newContent: '越权写入\n',
        })
        .then((res) => {
          outsideSettled = true;
          return res;
        });
      await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
      expect(outsideSettled).toBe(false);
      expect(gate.getPendingCount()).toBe(1);
      expect(fs.readFileSync(outsideDoc, 'utf8')).toBe('区外原文\n');
      const outsideRequest = emitted[0]!;
      expect(outsideRequest.scope).toBe('outside');
      expect(outsideRequest.permissionMode).toBe('full');
      expect(outsideRequest.diffText).toContain('+越权写入');
      expect(outsideRequest.matchKey.length).toBeGreaterThan(0);
      expect(gate.resolveDecision(outsideRequest.workerReqId, 'reject')).toBe(true);
      const outsideResult = await outsidePending;
      expect(outsideResult.decision).toBe('reject');
      expect(fs.readFileSync(outsideDoc, 'utf8')).toBe('区外原文\n');
      expect(fs.readdirSync(outside)).toEqual(['secret.txt']);

      // 3) 「总是允许」规则：仅精确命中已记住的 matchKey 才直接放行；相似但不同的操作仍需审批。
      const otherOutsideDoc = path.join(outside, 'other.txt');
      gate.setSessionPolicy('sess-full', {
        permissionMode: 'full',
        ruleMatchKeys: [outsideRequest.matchKey],
      });
      const allowed = await gate.requestAndApply({
        sessionId: 'sess-full',
        cwd: inside,
        actionType: 'file_write',
        targetPath: outsideDoc,
        newContent: '规则允许的写入\n',
      });
      expect(allowed.decision).toBe('approve');
      expect(fs.readFileSync(outsideDoc, 'utf8')).toBe('规则允许的写入\n');
      expect(gate.getPendingCount()).toBe(0);

      let otherSettled = false;
      const otherPending = gate
        .requestAndApply({
          sessionId: 'sess-full',
          cwd: inside,
          actionType: 'file_write',
          targetPath: otherOutsideDoc,
          newContent: '未命中规则\n',
        })
        .then((res) => {
          otherSettled = true;
          return res;
        });
      await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
      expect(otherSettled).toBe(false);
      expect(gate.getPendingCount()).toBe(1);
      expect(fs.existsSync(otherOutsideDoc)).toBe(false);
      const otherRequest = emitted.at(-1)!;
      expect(otherRequest.scope).toBe('outside');
      expect(otherRequest.matchKey).not.toBe(outsideRequest.matchKey);
      gate.resolveDecision(otherRequest.workerReqId, 'reject');
      expect((await otherPending).decision).toBe('reject');
      expect(fs.existsSync(otherOutsideDoc)).toBe(false);
    } finally {
      vi.useRealTimers();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('需审批档：授权内外均挂起等待；10 小时无自动放行、拒绝零执行；批准后仅执行被批准的那一个真实命令', async () => {
    vi.useFakeTimers();
    const { root, inside } = makeDirs();
    try {
      const emitted: OutboundApprovalPayload[] = [];
      const gate = new ApprovalGate({
        pathGuard: new PathGuard([inside]),
        onEmitRequest: (p) => {
          emitted.push(p);
          return true;
        },
      });
      gate.setSessionPolicy('sess-approval', { permissionMode: 'approval', ruleMatchKeys: [] });

      // 1) 授权内文件写入：需审批档仍挂起；超时与拒绝后磁盘零改动。
      const doc = path.join(inside, 'approval-doc.txt');
      fs.writeFileSync(doc, '原文\n', 'utf8');
      let writeSettled = false;
      const writePending = gate
        .requestAndApply({
          sessionId: 'sess-approval',
          cwd: inside,
          actionType: 'file_write',
          targetPath: 'approval-doc.txt',
          newContent: '审批后才写入\n',
        })
        .then((res) => {
          writeSettled = true;
          return res;
        });
      await vi.advanceTimersByTimeAsync(10 * 60 * 60 * 1000);
      expect(writeSettled).toBe(false);
      expect(gate.getPendingCount()).toBe(1);
      expect(fs.readFileSync(doc, 'utf8')).toBe('原文\n');
      const writeRequest = emitted[0]!;
      expect(writeRequest.scope).toBe('inside');
      expect(writeRequest.permissionMode).toBe('approval');
      gate.resolveDecision(writeRequest.workerReqId, 'reject');
      expect((await writePending).decision).toBe('reject');
      expect(fs.readFileSync(doc, 'utf8')).toBe('原文\n');

      // 2) 授权外操作：同样挂起（且不因模式是 approval 自动放行）。
      const escapePending = gate.requestAndApply({
        sessionId: 'sess-approval',
        cwd: inside,
        actionType: 'terminal_exec',
        commandText: 'echo hi > ../escape.txt',
        applyFileChangeOnApprove: false,
      });
      await vi.advanceTimersByTimeAsync(1000);
      expect(gate.getPendingCount()).toBe(1);
      const escapeRequest = emitted[1]!;
      expect(escapeRequest.scope).toBe('outside');
      expect(escapeRequest.matchKey.length).toBeGreaterThan(0);
      gate.resolveDecision(escapeRequest.workerReqId, 'reject');
      expect((await escapePending).decision).toBe('reject');
      expect(fs.existsSync(path.join(root, 'escape.txt'))).toBe(false);
      expect(fs.existsSync(path.join(inside, '..', 'escape.txt'))).toBe(false);

      // 3) 真实命令接缝：超时 10 小时也不执行；拒绝不执行；批准后只执行这一条命令并写入真实标记。
      const marker = path.join(inside, 'cmd-approval.txt');
      let cmdSettled = false;
      const cmdPending = runCommandThroughGate(gate, {
        sessionId: 'sess-approval',
        cwd: inside,
        commandText: INSIDE_CMD,
      }).then((res) => {
        cmdSettled = true;
        return res;
      });
      await vi.advanceTimersByTimeAsync(10 * 60 * 60 * 1000);
      expect(cmdSettled).toBe(false);
      expect(gate.getPendingCount()).toBe(1);
      expect(fs.existsSync(marker)).toBe(false);
      const cmdRequest = emitted[2]!;
      expect(cmdRequest.actionType).toBe('terminal_exec');
      expect(cmdRequest.scope).toBe('inside');
      expect(cmdRequest.permissionMode).toBe('approval');
      gate.resolveDecision(cmdRequest.workerReqId, 'reject');
      const rejected = await cmdPending;
      expect(rejected.decision).toBe('reject');
      expect(fs.existsSync(marker)).toBe(false);

      // 批准后的第二条命令：只有这一条被真正执行。
      const approveMarker = path.join(inside, 'cmd-approved.txt');
      const approveCmd = `node -e "require('fs').writeFileSync('cmd-approved.txt','approved')"`;
      const approvePending = runCommandThroughGate(gate, {
        sessionId: 'sess-approval',
        cwd: inside,
        commandText: approveCmd,
      });
      await vi.advanceTimersByTimeAsync(1000);
      expect(gate.getPendingCount()).toBe(1);
      expect(fs.existsSync(approveMarker)).toBe(false);
      const approveRequest = emitted[3]!;
      gate.resolveDecision(approveRequest.workerReqId, 'approve');
      const approved = await approvePending;
      expect(approved.decision).toBe('approve');
      expect(fs.readFileSync(approveMarker, 'utf8')).toBe('approved');
      expect(fs.existsSync(marker)).toBe(false);
      expect(gate.getPendingCount()).toBe(0);
      expect(emitted).toHaveLength(4);
    } finally {
      vi.useRealTimers();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
