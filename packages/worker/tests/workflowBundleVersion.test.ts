/**
 * P1-1 工作流版本号回归：
 * - 版本号必须覆盖 AGENTS.md + .agents/** 全部受管文件；
 * - 文本按 LF、去 BOM 后参与哈希，LF / CRLF / BOM 同内容应得到同一版本；
 * - 非受管文件不参与版本；
 * - prepare 自动版本写盘为 LF，且同源第二次 prepare 可复用不重写。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  computeWorkflowBundleVersion,
  validateAndLoadWorkflowBundle,
} from '../src/workflowEngine.js';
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

const RESOURCE_REL = '.agents/skills/wf-plan/resources/实现切片计划模板.md';
const SCRIPT_REL = '.agents/skills/wf-init/scripts/probe_workspace.py';
const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);

let tempRoot = '';
let dirSeq = 0;

function createFixture(
  root: string,
  options: { newline?: '\n' | '\r\n'; bom?: boolean } = {}
): void {
  const newline = options.newline ?? '\n';
  const bom = options.bom ? '\uFEFF' : '';
  const write = (rel: string, content: string) => {
    const full = path.join(root, ...rel.split('/'));
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, bom + content.replace(/\n/g, newline), 'utf8');
  };

  write('AGENTS.md', '# AGENTS\n');
  write('.agents/rules/通用工程与表达底线.md', '# 底线\n');
  for (const id of SKILL_IDS) {
    write(
      `.agents/skills/${id}/SKILL.md`,
      `---\nname: ${id}\ndescription: 测试技能\n---\n\n# ${id}\n`
    );
  }
  write(RESOURCE_REL, '# 模板 v1\n');
  write(SCRIPT_REL, '# script v1\n');
}

function makeDir(name: string): string {
  const dir = path.join(tempRoot, `${name}-${dirSeq++}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function versionOf(root: string): string {
  const result = validateAndLoadWorkflowBundle(root);
  if (!result.ok) throw new Error(result.reason);
  return result.bundle.bundleVersion;
}

beforeEach(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nbot-wf-version-'));
});

afterEach(() => {
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

describe('P1-1 工作流版本号：全量受管文件 + 换行/BOM 归一', () => {
  it('resources 或 scripts 变化都会改变版本号', () => {
    const root = makeDir('source');
    createFixture(root);
    const v1 = versionOf(root);

    fs.appendFileSync(
      path.join(root, ...RESOURCE_REL.split('/')),
      '\n资源改动\n',
      'utf8'
    );
    const v2 = versionOf(root);
    expect(v2).not.toBe(v1);

    fs.appendFileSync(
      path.join(root, ...SCRIPT_REL.split('/')),
      '\n# 脚本改动\n',
      'utf8'
    );
    const v3 = versionOf(root);
    expect(v3).not.toBe(v2);
  });

  it('同内容 LF / CRLF / BOM 版本号一致', () => {
    const lf = makeDir('lf');
    const crlf = makeDir('crlf');
    const crlfBom = makeDir('crlf-bom');
    createFixture(lf, { newline: '\n' });
    createFixture(crlf, { newline: '\r\n' });
    createFixture(crlfBom, { newline: '\r\n', bom: true });

    const lfVersion = versionOf(lf);
    expect(versionOf(crlf)).toBe(lfVersion);
    expect(versionOf(crlfBom)).toBe(lfVersion);
  });

  it('非受管文件变化不影响版本号', () => {
    const root = makeDir('source');
    createFixture(root);
    const before = versionOf(root);
    const directHash = computeWorkflowBundleVersion(root);
    expect(directHash).toBe(before);

    fs.writeFileSync(path.join(root, 'README.md'), '# 根 README\n', 'utf8');
    fs.mkdirSync(path.join(root, 'examples'), { recursive: true });
    fs.writeFileSync(path.join(root, 'examples', 'demo.md'), '# 示例\n', 'utf8');

    expect(versionOf(root)).toBe(before);
  });

  it('prepare 自动版本使用全量哈希，复制为 LF 且同源可复用', () => {
    const source = makeDir('source');
    createFixture(source, { newline: '\r\n', bom: true });
    const expectedVersion = versionOf(source);
    const home = makeDir('home');
    const mount = new WorkflowBundleMount({ nbotHome: home });

    const first = mount.prepare(source);
    expect(first.version).toBe(expectedVersion);
    expect(first.dir.toLowerCase()).toBe(
      path
        .join(fs.realpathSync(home), 'workflows', 'coding_flow', expectedVersion)
        .toLowerCase()
    );

    const copiedAgents = fs.readFileSync(path.join(first.dir, 'AGENTS.md'));
    expect(copiedAgents.subarray(0, 3).equals(UTF8_BOM)).toBe(false);
    expect(copiedAgents.toString('utf8')).not.toContain('\r');

    const copiedResource = fs.readFileSync(
      path.join(first.dir, ...RESOURCE_REL.split('/')),
      'utf8'
    );
    expect(copiedResource).not.toContain('\r');

    const firstMtime = fs.statSync(path.join(first.dir, 'AGENTS.md')).mtimeMs;
    const second = mount.prepare(source);
    expect(second.dir).toBe(first.dir);
    expect(fs.statSync(path.join(second.dir, 'AGENTS.md')).mtimeMs).toBe(
      firstMtime
    );
  });

  it('只改 resources 后 prepare 生成新版本目录，旧目录保留', () => {
    const source = makeDir('source');
    createFixture(source);
    const home = makeDir('home');
    const mount = new WorkflowBundleMount({ nbotHome: home });

    const first = mount.prepare(source);
    fs.appendFileSync(
      path.join(source, ...RESOURCE_REL.split('/')),
      '\n资源改动\n',
      'utf8'
    );
    const second = mount.prepare(source);

    expect(second.version).not.toBe(first.version);
    expect(second.dir).not.toBe(first.dir);
    expect(fs.existsSync(first.dir)).toBe(true);
    expect(fs.existsSync(second.dir)).toBe(true);
    expect(
      fs.readFileSync(path.join(second.dir, ...RESOURCE_REL.split('/')), 'utf8')
    ).toContain('资源改动');
  });
});
