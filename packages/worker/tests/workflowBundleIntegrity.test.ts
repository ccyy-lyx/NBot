import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PathGuard } from '../src/pathGuard.js';
import { WorkflowBundleMount } from '../src/runtime/workflowBundle.js';
import {
  applyWorkflowUpgrade,
  computeWorkflowBundleVersion,
  normalizeWorkflowText,
  previewWorkflowUpgrade,
  resolveBuiltinCodingFlowDir,
  validateAndLoadWorkflowBundle,
} from '../src/workflowEngine.js';
import { createWorkflowFixture, listRelativeFiles, removeDir } from './fixtures/workflowFixture.js';

const builtin = resolveBuiltinCodingFlowDir();
const root = fileURLToPath(new URL('../../../', import.meta.url));
let temp: string;

beforeEach(() => {
  temp = fs.mkdtempSync(path.join(os.tmpdir(), 'nbot-workflow-integrity-'));
});

afterEach(() => removeDir(temp));

describe('内置工作流及按引用加载的运行资源', () => {
  it('与 coding_flow e9d73ef 同步的 48 个通用文件逐一一致，工作树、加载器和只读副本版本相同', () => {
    const expected = listRelativeFiles(path.join(root, '.agents'))
      .filter((file) => file !== 'rules/项目基线.md' && !file.includes('__pycache__/'))
      .map((file) => `.agents/${file}`);
    expected.push('AGENTS.md');
    expect(expected).toHaveLength(48);
    expect(listRelativeFiles(builtin)).toEqual(expected.sort());
    for (const file of expected) {
      const original = fs.readFileSync(path.join(root, file), 'utf8');
      const packaged = fs.readFileSync(path.join(builtin, file), 'utf8');
      expect(normalizeWorkflowText(packaged) === normalizeWorkflowText(original), file).toBe(true);
    }
    const loaded = validateAndLoadWorkflowBundle(builtin);
    if (!loaded.ok) throw new Error(loaded.reason);
    expect(loaded.bundle.skills).toHaveLength(10);
    expect(loaded.bundle.bundleVersion).toBe('cf-3c41035d7faa');
    const prepared = new WorkflowBundleMount(temp).prepare(builtin);
    expect(prepared.version).toBe(loaded.bundle.bundleVersion);
    expect(computeWorkflowBundleVersion(prepared.dir)).toBe(prepared.version);
    expect(listRelativeFiles(prepared.dir)).toEqual(expected);
  });

  it('逐一移除入口、技能、规则、模板、检查单和脚本依赖均被拒绝并指出具体文件，恢复后可加载', () => {
    const source = path.join(temp, 'source');
    fs.cpSync(builtin, source, { recursive: true });
    for (const file of listRelativeFiles(source)) {
      const full = path.join(source, file);
      const content = fs.readFileSync(full);
      fs.unlinkSync(full);
      const result = validateAndLoadWorkflowBundle(source);
      expect(result.ok, file).toBe(false);
      if (!result.ok) {
        expect(result.missingFiles).toContain(file);
        expect(result.reason).toContain(file);
      }
      fs.writeFileSync(full, content);
    }
    expect(validateAndLoadWorkflowBundle(source).ok).toBe(true);
  });

  it('同名副本切换时模拟最后一步失败，保留此前可读的完整目录并允许重试', () => {
    const source = path.join(temp, 'source');
    createWorkflowFixture(source);
    const mount = new WorkflowBundleMount(temp);
    const previous = mount.prepare(source, 'legacy');
    const before = computeWorkflowBundleVersion(previous.dir);
    fs.appendFileSync(path.join(source, 'AGENTS.md'), '新版');
    const rename = fs.renameSync;
    const spy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (path.basename(String(from)).startsWith('.tmp-') && to === previous.dir) {
        throw new Error('模拟副本切换失败');
      }
      rename(from, to);
    });
    try {
      expect(() => mount.prepare(source, 'legacy')).toThrow('模拟副本切换失败');
    } finally {
      spy.mockRestore();
    }
    expect(computeWorkflowBundleVersion(previous.dir)).toBe(before);
    const updated = mount.prepare(source, 'legacy');
    expect(computeWorkflowBundleVersion(updated.dir)).toBe(computeWorkflowBundleVersion(source));
    expect(fs.readdirSync(mount.rootDir)).toEqual(['legacy']);
  });

  it('兼容旧包，按相对路径递归校验新引用，忽略锚点、外链和可选项目文件', () => {
    const source = path.join(temp, 'source');
    createWorkflowFixture(source);
    const mount = new WorkflowBundleMount(temp);
    const previous = mount.prepare(source);
    const skill = '.agents/skills/wf-design/SKILL.md';
    const template = '.agents/skills/wf-design/resources/方案 模板.md';
    const checklist = '.agents/skills/wf-review/resources/新检查单.md';
    const script = '.agents/skills/wf-design/scripts/check.py';
    const imported = '.agents/skills/wf-design/scripts/issue_dispositions.py';
    const child = '.agents/skills/wf-design/scripts/local_helper.py';
    const baseline = '.agents/rules/项目基线.md';
    createWorkflowFixture(source, { extraFiles: {
      [skill]: [
        '读取 `scripts/check.py` 核对脚本的按需依赖',
        '[方案](resources/方案%20模板.md#验收)',
        '[终稿][final]',
        '[final](resources/方案%20模板.md)',
        '[项目](../../rules/项目基线.md) [外链](https://example.org/file.md) [同页](#检查)',
        '`.agents/rules/项目基线.md` 与 `.docs/修护/本次任务.md` 由项目提供',
      ].join('\n'),
      [template]: '[回链](../SKILL.md) [验收](../../wf-review/resources/新检查单.md)',
      [checklist]: '# 已在另一份模板里回链\n',
      [script]: 'import local_helper\nfrom issue_dispositions import AXES\n',
      [child]: '# 只有被实际导入时才成为必需文件\n',
      [baseline]: '# 可选项目文件\n',
    } });
    const withBaseline = computeWorkflowBundleVersion(source);
    fs.unlinkSync(path.join(source, baseline));
    expect(computeWorkflowBundleVersion(source)).toBe(withBaseline);
    fs.writeFileSync(path.join(source, baseline), '# 可选项目文件\n');
    const target = path.join(temp, 'project');
    fs.mkdirSync(target);
    const params = {
      sourceDir: source, targetDir: target, bundleVersion: computeWorkflowBundleVersion(source),
      pathGuard: new PathGuard([target]),
    };
    expect(() => previewWorkflowUpgrade(params)).toThrow(imported);
    expect(() => applyWorkflowUpgrade(params)).toThrow(imported);
    expect(fs.readdirSync(target)).toEqual([]);
    expect(() => mount.prepare(source, previous.version)).toThrow(imported);
    expect(mount.mountedDir).toBe(previous.dir);
    expect(computeWorkflowBundleVersion(previous.dir)).toBe(previous.version);
    fs.writeFileSync(path.join(source, imported), '# 已恢复\n');
    expect(validateAndLoadWorkflowBundle(source)).toMatchObject({ ok: true });
    const prepared = mount.prepare(source);
    expect(prepared.version).toBe(computeWorkflowBundleVersion(source));
    expect(fs.existsSync(path.join(prepared.dir, baseline))).toBe(false);
  });
});
