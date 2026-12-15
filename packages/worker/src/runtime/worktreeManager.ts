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
  created?: boolean;
  path?: string;
  branch?: string;
  baseRef?: string;
  baseBranch?: string;
  error?: string;
}

function repoHash(repoPath: string): string {
  return createHash('sha256').update(repoPath).digest('hex').slice(0, 12);
}

function runGitCheck(cwd: string, args: string[]): Promise<boolean> {
  return new Promise((resolve) => {
    execFile('git', args, { cwd, windowsHide: true }, (error) => {
      resolve(!error);
    });
  });
}

export interface WorktreeStatusResult {
  ok: boolean;
  path: string;
  branch: string;
  baseRef: string;
  baseBranch: string;
  status: 'ready' | 'dirty' | 'unpushed' | 'merged' | 'failed';
  dirtyFiles: string[];
  unpushedCommits: number;
  merged: boolean;
  error?: string;
}

export async function getWorktreeStatus(input: {
  repoPath: string;
  worktreePath: string;
  branch: string;
  baseRef: string;
  baseBranch: string;
}): Promise<WorktreeStatusResult> {
  const base: WorktreeStatusResult = {
    ok: true,
    path: input.worktreePath,
    branch: input.branch,
    baseRef: input.baseRef,
    baseBranch: input.baseBranch,
    status: 'ready',
    dirtyFiles: [],
    unpushedCommits: 0,
    merged: false,
  };
  try {
    if (!fs.existsSync(input.worktreePath)) {
      return { ...base, ok: false, status: 'failed', error: 'worktree 目录不存在' };
    }
    const porcelain = await runGit(input.worktreePath, [
      'status',
      '--porcelain',
    ]);
    const dirtyFiles = porcelain
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .slice(0, 200);
    const countText = await runGit(input.repoPath, [
      'rev-list',
      '--count',
      `${input.baseRef}..${input.branch}`,
    ]);
    const unpushedCommits = Number.parseInt(countText, 10) || 0;
    const merged = await runGitCheck(input.repoPath, [
      'merge-base',
      '--is-ancestor',
      input.branch,
      input.baseBranch,
    ]);
    const status: WorktreeStatusResult['status'] =
      dirtyFiles.length > 0
        ? 'dirty'
        : merged
          ? 'merged'
          : unpushedCommits > 0
            ? 'unpushed'
            : 'ready';
    return { ...base, status, dirtyFiles, unpushedCommits, merged };
  } catch (error) {
    return {
      ...base,
      ok: false,
      status: 'failed',
      error:
        error instanceof Error
          ? error.message.slice(0, 2000)
          : '读取 worktree 状态失败',
    };
  }
}

export interface WorktreeMergeResult {
  ok: boolean;
  merged: boolean;
  conflict: boolean;
  conflictFiles: string[];
  mergeCommit?: string;
  error?: string;
}

export async function mergeWorktree(input: {
  repoPath: string;
  branch: string;
  baseBranch: string;
  message: string;
}): Promise<WorktreeMergeResult> {
  try {
    const porcelain = await runGit(input.repoPath, ['status', '--porcelain']);
    if (porcelain.trim()) {
      return {
        ok: false,
        merged: false,
        conflict: false,
        conflictFiles: [],
        error: '主项目有未提交改动，请先提交或暂存后再合并',
      };
    }
    const current = await runGit(input.repoPath, [
      'rev-parse',
      '--abbrev-ref',
      'HEAD',
    ]);
    if (current !== input.baseBranch) {
      return {
        ok: false,
        merged: false,
        conflict: false,
        conflictFiles: [],
        error: `主项目当前在 ${current}，请先切回基线分支 ${input.baseBranch}`,
      };
    }
    const gitDirRaw = await runGit(input.repoPath, ['rev-parse', '--git-dir']);
    const gitDir = path.resolve(input.repoPath, gitDirRaw);
    for (const marker of [
      'MERGE_HEAD',
      'CHERRY_PICK_HEAD',
      'REVERT_HEAD',
      'rebase-merge',
      'rebase-apply',
    ]) {
      if (fs.existsSync(path.join(gitDir, marker))) {
        return {
          ok: false,
          merged: false,
          conflict: false,
          conflictFiles: [],
          error: `主项目有进行中的 Git 操作（${marker}），请先处理`,
        };
      }
    }
    try {
      await runGit(input.repoPath, [
        'merge',
        '--no-ff',
        input.branch,
        '-m',
        input.message,
      ]);
      const mergeCommit = await runGit(input.repoPath, ['rev-parse', 'HEAD']);
      return {
        ok: true,
        merged: true,
        conflict: false,
        conflictFiles: [],
        mergeCommit,
      };
    } catch (error) {
      const conflictText = await runGit(input.repoPath, [
        'diff',
        '--name-only',
        '--diff-filter=U',
      ]).catch(() => '');
      const conflictFiles = conflictText
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .slice(0, 200);
      await runGit(input.repoPath, ['merge', '--abort']).catch(() => undefined);
      return {
        ok: false,
        merged: false,
        conflict: conflictFiles.length > 0,
        conflictFiles,
        error:
          conflictFiles.length > 0
            ? '合并冲突，已中止合并并保留 worktree'
            : error instanceof Error
              ? error.message.slice(0, 2000)
              : '合并失败，已中止',
      };
    }
  } catch (error) {
    return {
      ok: false,
      merged: false,
      conflict: false,
      conflictFiles: [],
      error:
        error instanceof Error ? error.message.slice(0, 2000) : '合并失败',
    };
  }
}

export interface WorktreeRemoveResult {
  ok: boolean;
  removed: boolean;
  kept: boolean;
  reasons: string[];
  error?: string;
}

export async function removeWorktree(input: {
  repoPath: string;
  worktreePath: string;
  branch: string;
  baseRef: string;
  baseBranch: string;
  preparedOnly?: boolean;
}): Promise<WorktreeRemoveResult> {
  const status = await getWorktreeStatus(input);
  const reasons: string[] = [];
  if (!status.ok) {
    return {
      ok: false,
      removed: false,
      kept: true,
      reasons: [status.error ?? '无法读取 worktree 状态'],
    };
  }
  if (status.dirtyFiles.length > 0) {
    reasons.push(`有 ${status.dirtyFiles.length} 个未提交文件`);
  }
  if (!status.merged && status.unpushedCommits > 0) {
    reasons.push(`有 ${status.unpushedCommits} 个未推送提交`);
  }
  if (!status.merged) {
    reasons.push(`分支尚未合并到 ${input.baseBranch}`);
  }
  if (reasons.length > 0) {
    return { ok: false, removed: false, kept: true, reasons };
  }
  try {
    if (input.preparedOnly) {
      const porcelain = await runGit(input.worktreePath, ['status', '--porcelain', '--ignored=matching']);
      const head = await runGit(input.worktreePath, ['rev-parse', 'HEAD']);
      if (porcelain || head !== input.baseRef) return { ok: false, removed: false, kept: true, reasons: ['隔离目录存在本机改动'] };
    }
    await runGit(input.repoPath, ['worktree', 'remove', input.worktreePath]);
    await runGit(input.repoPath, ['branch', '-d', input.branch]);
    return { ok: true, removed: true, kept: false, reasons: [] };
  } catch (error) {
    return {
      ok: false,
      removed: false,
      kept: true,
      reasons: [
        error instanceof Error
          ? error.message.slice(0, 2000)
          : '删除 worktree 失败',
      ],
    };
  }
}


export async function createWorktree(input: {
  repoPath: string;
  sessionId: string;
  nbotHome: string;
  reuseExisting?: boolean;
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
      if (input.reuseExisting) {
        const [localRoot, owner, common, repoCommon, gitDir] = await Promise.all([
          runGit(worktreePath, ['rev-parse', '--show-toplevel']),
          runGit(worktreePath, ['symbolic-ref', '--short', 'HEAD']),
          runGit(worktreePath, ['rev-parse', '--path-format=absolute', '--git-common-dir']),
          runGit(repoPath, ['rev-parse', '--path-format=absolute', '--git-common-dir']),
          runGit(worktreePath, ['rev-parse', '--absolute-git-dir']),
        ]);
        if (fs.realpathSync(localRoot) === fs.realpathSync(worktreePath) && owner === branch &&
            fs.realpathSync(common) === fs.realpathSync(repoCommon)) {
          const identity = JSON.parse(await fs.promises.readFile(path.join(gitDir, 'nbot-preparation.json'), 'utf8'));
          if (identity.sessionId === input.sessionId && /^[0-9a-f]{40,64}$/.test(identity.baseRef) &&
              typeof identity.baseBranch === 'string' && identity.baseBranch && !identity.baseBranch.startsWith('-')) {
            const baseline = { path: worktreePath, branch, baseRef: identity.baseRef as string, baseBranch: identity.baseBranch as string };
            const porcelain = await runGit(worktreePath, ['status', '--porcelain', '--ignored=matching']);
            const head = await runGit(worktreePath, ['rev-parse', 'HEAD']);
            if (!porcelain && head === baseline.baseRef) return { ok: true, created: false, ...baseline };
            return { ok: false, error: '已保留原隔离目录，请先检查其中的本机改动' };
          }
        }
      }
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
    if (input.reuseExisting) {
      const gitDir = await runGit(worktreePath, ['rev-parse', '--absolute-git-dir']);
      await fs.promises.writeFile(path.join(gitDir, 'nbot-preparation.json'), JSON.stringify({ sessionId: input.sessionId, baseRef, baseBranch }),
        { flag: 'wx', mode: 0o600, flush: true });
    }
    return {
      ok: true,
      created: true,
      path: worktreePath,
      branch,
      baseRef,
      baseBranch: baseBranch === 'HEAD' ? 'HEAD' : baseBranch,
    };
  } catch (error) {
    // 用户可能已开始编辑刚创建的目录，普通 Git 清理会保留这些改动。
    if (createdPath) await runGit(repoPath, ['worktree', 'remove', worktreePath]).catch(() => undefined);
    if (createdBranch) await runGit(repoPath, ['branch', '-d', branch]).catch(() => undefined);
    return {
      ok: false,
      error:
        error instanceof Error
          ? error.message.slice(0, 2000)
          : '创建 worktree 失败',
    };
  }
}
