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
