/**
 * 工作流测试夹具（packages/worker/tests/fixtures）
 * 职责：生成满足 10 个必备核心文件的最小 coding_flow 目录，供 GitHub 拉取与启动状态测试复用。
 */
import fs from 'node:fs';
import path from 'node:path';

export const WORKFLOW_SKILL_IDS = [
  'wf-init',
  'wf-fix',
  'wf-clarify',
  'wf-design',
  'wf-plan',
  'wf-execute',
  'wf-review',
  'wf-ship',
] as const;

export interface WorkflowFixtureOptions {
  newline?: '\n' | '\r\n';
  bom?: boolean;
  extraFiles?: Record<string, string>;
}

/** 写入完整最小夹具；extraFiles 可追加未知技能/资源文件 */
export function createWorkflowFixture(
  root: string,
  options: WorkflowFixtureOptions = {}
): void {
  const newline = options.newline ?? '\n';
  const bom = options.bom ? '\uFEFF' : '';
  const write = (rel: string, content: string) => {
    const full = path.join(root, ...rel.split('/'));
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, bom + content.split('\n').join(newline), 'utf8');
  };

  write('AGENTS.md', '# AGENTS\n');
  write('.agents/rules/通用工程与表达底线.md', '# 通用底线\n');
  for (const id of WORKFLOW_SKILL_IDS) {
    write(
      `.agents/skills/${id}/SKILL.md`,
      `---\nname: ${id}\ndescription: 测试技能\n---\n\n# ${id}\n`
    );
  }
  write('.agents/skills/wf-plan/resources/实现切片计划模板.md', '# 模板 v1\n');
  write('.agents/skills/wf-init/scripts/probe_workspace.py', '# script v1\n');
  write('.agents/skills/README.md', '# 技能目录说明\n');

  for (const [rel, content] of Object.entries(options.extraFiles ?? {})) {
    write(rel, content);
  }
}

/** 递归恢复可写权限，确保 Windows 只读缓存可被测试清理 */
export function makeWritableRecursive(target: string): void {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(target);
  } catch {
    return;
  }
  if (stat.isSymbolicLink()) return;
  if (stat.isDirectory()) {
    for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      makeWritableRecursive(path.join(target, entry.name));
    }
    try {
      fs.chmodSync(target, 0o755);
    } catch {
      // 忽略
    }
    return;
  }
  try {
    fs.chmodSync(target, 0o644);
  } catch {
    // 忽略
  }
}

/** 删除临时目录；缓存可能只读，先恢复权限 */
export function removeDir(target: string): void {
  makeWritableRecursive(target);
  try {
    fs.rmSync(target, { recursive: true, force: true });
  } catch {
    // 测试清理失败不阻塞后续用例
  }
}

/** 列出目录下所有文件的相对路径（统一 / 分隔），用于断言缓存内容 */
export function listRelativeFiles(root: string): string[] {
  const result: string[] = [];
  const walk = (dir: string, prefix: string): void => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path.join(dir, entry.name), relative);
      else result.push(relative);
    }
  };
  walk(root, '');
  return result.sort();
}
