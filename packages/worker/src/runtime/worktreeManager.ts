/**
 * B2-3：会话级 Git worktree（Worker 本地执行）。
 * S1 只做创建；合并/安全清理在后续切片补齐。
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

function runGit(
  cwd: string,
  args: string[],
  timeoutMs = 30_000
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      args,
      {
        cwd,
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 2 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        if (error) {
          reject(
            new Error(
              (stderr || stdout || error.message).toString().trim().slice(0, 2000)
            )
          );
          return;
        }
        resolve(stdout.toString().trim());
      }
    );
  });
}

export interface WorktreeCreateResult {
  ok: boolean;
  path?: string;
  branch?: string;
  baseRef?: string;
  baseBranch?: string;
  error?: string;
}

function repoHash(repoPath: string): string {
  return createHash('sha256').update(repoPath).digest('hex').slice(0, 12);
}

export async function createWorktree(input: {
  repoPath: string;
  sessionId: string;
  nbotHome: string;
}): Promise<WorktreeCreateResult> {
  const repoPath = path.resolve(input.repoPath);
  const branch = `nbot/${input.sessionId.slice(0, 8)}`;
  const worktreePath = path.join(
    input.nbotHome,
    'worktrees',
    repoHash(repoPath),
    input.sessionId
  );
  let createdPath = false;
  let createdBranch = false;
  try {
    const top = await runGit(repoPath, [
      'rev-parse',
      '--show-toplevel',
    ]);
    if (path.resolve(top) !== repoPath) {
      return { ok: false, error: '目标目录不是 Git 仓库根目录' };
    }
    const baseBranch = await runGit(repoPath, [
      'rev-parse',
      '--abbrev-ref',
      'HEAD',
    ]);
    const baseRef = await runGit(repoPath, ['rev-parse', 'HEAD']);
    if (fs.existsSync(worktreePath)) {
      return { ok: false, error: 'worktree 目录已存在' };
    }
    try {
      await runGit(repoPath, [
        'show-ref',
        '--verify',
        '--quiet',
        `refs/heads/${branch}`,
      ]);
      return { ok: false, error: `分支 ${branch} 已存在` };
    } catch {
      // 不存在才继续
    }
    await fs.promises.mkdir(path.dirname(worktreePath), { recursive: true });
    await runGit(repoPath, ['worktree', 'add', '-b', branch, worktreePath, baseRef]);
    createdPath = true;
    createdBranch = true;
    return {
      ok: true,
      path: worktreePath,
      branch,
      baseRef,
      baseBranch: baseBranch === 'HEAD' ? 'HEAD' : baseBranch,
    };
  } catch (error) {
    if (createdPath) {
      await runGit(repoPath, ['worktree', 'remove', '--force', worktreePath]).catch(
        () => undefined
      );
    }
    if (createdBranch) {
      await runGit(repoPath, ['branch', '-D', branch]).catch(() => undefined);
    }
    return {
      ok: false,
      error:
        error instanceof Error
          ? error.message.slice(0, 2000)
          : '创建 worktree 失败',
    };
  }
}
