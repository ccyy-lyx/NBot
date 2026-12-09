/**
 * 工作流只读挂载长测：
 * - 校验内置 coding_flow 复制到临时 NBOT_HOME，目标项目零污染；
 * - 同版本复用、内容变化刷新、完整文本注入不截断；
 * - 拒绝非法版本与符号链接穿越，源目录保持只读不修改。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WorkflowBundleMount } from '../src/runtime/workflowBundle.js';

const SKILL_IDS = [
  'wf-init',
  'wf-fix',
  'wf-clarify',
  'wf-design',
  'wf-plan',
  'wf-execute',
  'wf-review',
  'wf-ship',
] as const;

const AGENTS_MARKER = 'AGENTS_MARKER_AT_END';
const GENERAL_MARKER = 'FULL_GENERAL_MARKER_AT_END';
const SKILL_MARKER = 'FULL_SKILL_MARKER_AT_END';
const REFRESH_MARKER = 'AGENTS_REFRESHED_MARKER';

let tempRoot = '';

function removeDir(target: string): void {
  makeWritableRecursive(target);
  try {
    fs.rmSync(target, { recursive: true, force: true });
  } catch {
    // 测试清理失败不阻塞后续用例
  }
}

/** 递归恢复可写权限，确保 Windows 只读工作流副本可被临时目录清理 */
function makeWritableRecursive(target: string): void {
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

/** 列出目录下所有文件的相对路径（统一 / 分隔） */
function listRelativeFiles(root: string): string[] {
  const result: string[] = [];
  const walk = (dir: string, prefix: string): void => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) {
        result.push(`${relative}@symlink`);
      } else if (entry.isDirectory()) {
        walk(path.join(dir, entry.name), relative);
      } else {
        result.push(relative);
      }
    }
  };
  walk(root, '');
  return result.sort();
}

/** 文件内容快照（用 base64 兼容二进制），用于证明源目录只读 */
function snapshotTree(root: string): Record<string, string> {
  const snapshot: Record<string, string> = {};
  for (const relative of listRelativeFiles(root)) {
    if (relative.endsWith('@symlink')) continue;
    const full = path.join(root, ...relative.split('/'));
    snapshot[relative] = fs.readFileSync(full).toString('base64');
  }
  return snapshot;
}

/** 构造最小但完整的内置 coding_flow 夹具（满足 validateAndLoadWorkflowBundle 的 10 项必备文件） */
function createCodingFlowFixture(sourceDir: string): void {
  fs.mkdirSync(path.join(sourceDir, '.agents', 'rules'), { recursive: true });

  fs.writeFileSync(
    path.join(sourceDir, 'AGENTS.md'),
    `# 测试工作流入口\n\n- 本文件仅用于自动化测试。\n- 入口标记：${AGENTS_MARKER}\n`,
    'utf8'
  );

  // 超过既有 4800 字符截断阈值，且关键标记放在末尾，证明完整注入不截断
  fs.writeFileSync(
    path.join(sourceDir, '.agents', 'rules', '通用工程与表达底线.md'),
    `# 通用工程与表达底线（测试夹具）\n\n${'通用底线填充。'.repeat(1200)}\n\n${GENERAL_MARKER}\n`,
    'utf8'
  );
  fs.writeFileSync(
    path.join(sourceDir, '.agents', 'rules', '项目基线模板.md'),
    '# 项目基线模板（测试夹具）\n',
    'utf8'
  );

  for (const skillId of SKILL_IDS) {
    const skillDir = path.join(sourceDir, '.agents', 'skills', skillId);
    fs.mkdirSync(skillDir, { recursive: true });
    // wf-fix 正文超过既有 3600 字符截断阈值，末尾放置完整注入标记
    const body =
      skillId === 'wf-fix'
        ? `# ${skillId}\n\n${'技能正文填充。'.repeat(1200)}\n\n${SKILL_MARKER}\n`
        : `# ${skillId}\n\n测试技能正文：${skillId}\n`;
    fs.writeFileSync(
      path.join(skillDir, 'SKILL.md'),
      `---\nname: ${skillId}\ndescription: (测试技能 ${skillId}) 用于零污染与完整注入验收\n---\n\n${body}`,
      'utf8'
    );
  }

  fs.writeFileSync(
    path.join(sourceDir, '.agents', 'skills', 'README.md'),
    '# 技能目录说明（测试夹具）\n',
    'utf8'
  );

  const resourceDir = path.join(
    sourceDir,
    '.agents',
    'skills',
    'wf-fix',
    'resources'
  );
  fs.mkdirSync(resourceDir, { recursive: true });
  fs.writeFileSync(
    path.join(resourceDir, '模板.md'),
    '# 资源模板（测试夹具）\n',
    'utf8'
  );

  const scriptDir = path.join(
    sourceDir,
    '.agents',
    'skills',
    'wf-init',
    'scripts'
  );
  fs.mkdirSync(scriptDir, { recursive: true });
  fs.writeFileSync(
    path.join(scriptDir, 'probe_workspace.py'),
    '# 测试脚本\nprint("probe")\n',
    'utf8'
  );
}

beforeEach(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nbot-workflow-'));
});

afterEach(() => {
  removeDir(tempRoot);
});

describe('S11 工作流目录：只读挂载与零污染', () => {
  it('prepare 复制到临时 NBOT_HOME，源目录与 clean-repo 均无新增，prompt 含完整正文和路径', () => {
    const sourceDir = path.join(tempRoot, 'coding-flow');
    createCodingFlowFixture(sourceDir);
    const sourceBefore = snapshotTree(sourceDir);

    const project = path.join(tempRoot, 'clean-project');
    fs.mkdirSync(path.join(project, 'src'), { recursive: true });
    fs.writeFileSync(path.join(project, 'README.md'), '# 干净项目\n', 'utf8');
    fs.writeFileSync(path.join(project, 'src', 'index.ts'), 'export {};\n', 'utf8');
    const projectBefore = listRelativeFiles(project);

    const home = path.join(tempRoot, 'nbot-home');
    const mount = new WorkflowBundleMount({ nbotHome: home });
    const bundle = mount.prepare(sourceDir, 'v-test-1');

    // 版本、技能清单与必备文件
    expect(bundle.version).toBe('v-test-1');
    expect(bundle.skills).toHaveLength(10);
    expect(bundle.skills.map((skill) => skill.id)).toEqual(
      expect.arrayContaining([...SKILL_IDS, 'auto', 'none'])
    );
    expect(bundle.dir.toLowerCase()).toBe(
      path
        .join(fs.realpathSync(home), 'workflows', 'coding_flow', 'v-test-1')
        .toLowerCase()
    );
    expect(mount.mountedDir).toBe(bundle.dir);
    expect(fs.existsSync(path.join(bundle.dir, 'AGENTS.md'))).toBe(true);
    expect(
      fs.existsSync(
        path.join(bundle.dir, '.agents', 'rules', '通用工程与表达底线.md')
      )
    ).toBe(true);
    expect(
      fs.existsSync(
        path.join(
          bundle.dir,
          '.agents',
          'skills',
          'wf-init',
          'scripts',
          'probe_workspace.py'
        )
      )
    ).toBe(true);

    // 只读副本是纯净复制：不混入 manifest 等额外文件
    expect(listRelativeFiles(bundle.dir)).toEqual(listRelativeFiles(sourceDir));

    // 目标项目零污染：文件列表一份不差，根 AGENTS.md / .agents 都不存在
    const projectAfter = listRelativeFiles(project);
    expect(projectAfter).toEqual(projectBefore);
    expect(mount.assertNoProjectPollution(projectBefore, projectAfter)).toEqual(
      []
    );
    expect(fs.existsSync(path.join(project, 'AGENTS.md'))).toBe(false);
    expect(fs.existsSync(path.join(project, '.agents'))).toBe(false);

    // 源目录只读：未新增 manifest、未 chmod、文件内容完全不变
    expect(snapshotTree(sourceDir)).toEqual(sourceBefore);
    expect(
      fs.existsSync(path.join(sourceDir, '.nbot-bundle.json'))
    ).toBe(false);

    // 完整文本注入：wf-fix 正文与通用底线都超过旧截断阈值，末尾标记必须存在
    const injection = mount.buildPromptInjection(bundle, {
      workflowSkill: 'wf-fix',
      userPrompt: '请修复登录问题',
      cwd: project,
      detectedProjectRules: ['AGENTS.md'],
    });
    expect(injection.appliedSkill).toBe('wf-fix');
    expect(injection.workflowDir).toBe(bundle.dir);
    expect(injection.entryPath).toBe(path.join(bundle.dir, 'AGENTS.md'));
    expect(injection.finalPrompt).toContain(SKILL_MARKER);
    expect(injection.finalPrompt).toContain(GENERAL_MARKER);
    expect(injection.finalPrompt).toContain(bundle.dir);
    expect(injection.finalPrompt).toContain(
      path.join(bundle.dir, 'AGENTS.md')
    );
    expect(injection.finalPrompt).toContain('严禁');
    expect(injection.finalPrompt).toContain('请修复登录问题');
    expect(injection.finalPrompt).toContain('目标项目已有的自有规则');

    const resourcePath = path.join(
      bundle.dir,
      '.agents',
      'skills',
      'wf-fix',
      'resources',
      '模板.md'
    );
    const scriptPath = path.join(
      bundle.dir,
      '.agents',
      'skills',
      'wf-init',
      'scripts',
      'probe_workspace.py'
    );
    expect(injection.resourcePaths).toContain(resourcePath);
    expect(injection.resourcePaths).toContain(scriptPath);
    expect(injection.finalPrompt).toContain(resourcePath);
    expect(injection.finalPrompt).toContain(scriptPath);

    // auto 注入 AGENTS.md 与通用底线全文；none 只保留主人原始指令
    const autoInjection = mount.buildPromptInjection(bundle, {
      workflowSkill: 'auto',
      userPrompt: '继续',
    });
    expect(autoInjection.finalPrompt).toContain(AGENTS_MARKER);
    expect(autoInjection.finalPrompt).toContain(GENERAL_MARKER);

    const noneInjection = mount.buildPromptInjection(bundle, {
      workflowSkill: 'none',
      userPrompt: '自由对话',
    });
    expect(noneInjection.finalPrompt).toBe('自由对话');
  });

  it('同版本复用、源内容变化后刷新；额外目录能力按 provider 声明返回', () => {
    const sourceDir = path.join(tempRoot, 'coding-flow');
    createCodingFlowFixture(sourceDir);
    const home = path.join(tempRoot, 'nbot-home');
    const mount = new WorkflowBundleMount({ nbotHome: home });

    const notPrepared = new WorkflowBundleMount({
      nbotHome: path.join(tempRoot, 'other-home'),
    });
    expect(
      notPrepared.additionalDirectoriesSupported({ additionalDirectories: true })
    ).toEqual([]);

    const bundle = mount.prepare(sourceDir, 'v-reuse');
    const firstMtime = fs.statSync(path.join(bundle.dir, 'AGENTS.md')).mtimeMs;

    expect(
      mount.additionalDirectoriesSupported({ additionalDirectories: true })
    ).toEqual([bundle.dir]);
    expect(
      mount.additionalDirectoriesSupported({
        supportsAdditionalDirectories: true,
      })
    ).toEqual([bundle.dir]);
    expect(
      mount.additionalDirectoriesSupported({
        features: { additionalDirectories: true },
      })
    ).toEqual([bundle.dir]);
    expect(mount.additionalDirectoriesSupported({})).toEqual([]);
    expect(
      mount.additionalDirectoriesSupported({ additionalDirectories: false })
    ).toEqual([]);

    // 同源同版本第二次 prepare 直接复用已有只读副本，不重写文件
    const reused = mount.prepare(sourceDir, 'v-reuse');
    expect(reused.dir).toBe(bundle.dir);
    expect(fs.statSync(path.join(reused.dir, 'AGENTS.md')).mtimeMs).toBe(
      firstMtime
    );

    // 源内容变化后，同版本目录必须刷新（只读副本先恢复可写再替换）
    fs.appendFileSync(
      path.join(sourceDir, 'AGENTS.md'),
      `\n${REFRESH_MARKER}\n`,
      'utf8'
    );
    const refreshed = mount.prepare(sourceDir, 'v-reuse');
    expect(refreshed.dir).toBe(bundle.dir);
    expect(
      fs.readFileSync(path.join(refreshed.dir, 'AGENTS.md'), 'utf8')
    ).toContain(REFRESH_MARKER);
  });

  it('拒绝非法版本号与符号链接穿越，零污染断言能识别新增规则文件', () => {
    const sourceDir = path.join(tempRoot, 'coding-flow');
    createCodingFlowFixture(sourceDir);
    const home = path.join(tempRoot, 'nbot-home');
    const mount = new WorkflowBundleMount({ nbotHome: home });
    const bundle = mount.prepare(sourceDir, 'v-safe');

    expect(() => mount.prepare(sourceDir, '../escape')).toThrow(/版本号/);
    expect(() => mount.prepare(sourceDir, '..')).toThrow(/版本号/);
    expect(() => mount.prepare(sourceDir, 'C:\\evil')).toThrow(/版本号/);
    expect(
      fs.existsSync(path.join(home, 'workflows', 'coding_flow', 'escape'))
    ).toBe(false);

    // 零污染助手：新增根 AGENTS.md 或 .agents/ 文件必须抛错
    expect(() => mount.assertNoProjectPollution([], ['AGENTS.md'])).toThrow(
      /零污染/
    );
    expect(() =>
      mount.assertNoProjectPollution([], ['.agents/rules/项目基线.md'])
    ).toThrow(/零污染/);
    expect(
      mount.assertNoProjectPollution(
        ['README.md'],
        ['README.md', 'src/index.ts']
      )
    ).toEqual(['src/index.ts']);

    // 源目录中混入指向外部的 junction/symlink，必须在复制前拒绝
    const outsideDir = path.join(tempRoot, 'outside-secret');
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'secret\n', 'utf8');
    const linkPath = path.join(sourceDir, '.agents', 'leak-link');
    let linked = false;
    try {
      fs.symlinkSync(
        outsideDir,
        linkPath,
        process.platform === 'win32' ? 'junction' : 'dir'
      );
      linked = true;
    } catch {
      linked = false;
    }
    expect(linked).toBe(true);

    try {
      expect(() => mount.prepare(sourceDir, 'v-traversal')).toThrow(
        /符号链接|穿越|拒绝/
      );
      expect(
        fs.existsSync(
          path.join(home, 'workflows', 'coding_flow', 'v-traversal')
        )
      ).toBe(false);
    } finally {
      try {
        fs.rmdirSync(linkPath);
      } catch {
        // junction 已不存在
      }
    }

    // 已挂载的安全版本不受失败刷新影响
    expect(
      fs.readFileSync(path.join(bundle.dir, 'AGENTS.md'), 'utf8')
    ).toContain(AGENTS_MARKER);
  });
});
