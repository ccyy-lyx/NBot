import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CODE_AGENT_IDS } from '@nbot/shared';
import {
  buildWorkflowWrappedPrompt,
  createAdapterRegistry,
  detectAllAgents,
  injectWorkflowSafely,
  PathGuard,
  resolveBuiltinCodingFlowDir,
  runAcpStdioTurn,
  validateAndLoadWorkflowBundle,
} from '../src/index.js';

describe('S9 本地 Worker：目录白名单、内置 coding_flow 零污染与 6 助手 ACP 协议验证', () => {
  // 场景：PathGuard 严格拦断 ../ 越界访问与未授权目录
  it('PathGuard 放行授权目录内部文件并硬拦截 ../ 逃逸与未授权路径', () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'nbot-pg-'));
    const allowedDir = path.join(tmpBase, 'demo-repo');
    const outsideDir = path.join(tmpBase, 'secret-repo');
    fs.mkdirSync(allowedDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    try {
      const guard = new PathGuard([allowedDir]);
      expect(guard.isPathAuthorized(path.join(allowedDir, 'README.md'))).toBe(
        true
      );
      expect(
        guard.assertAuthorized('src/index.ts', allowedDir).toLowerCase()
      ).toContain('demo-repo');

      // ../ 逃逸必须抛出安全拦截异常
      expect(() =>
        guard.assertAuthorized('../secret-repo/keys.txt', allowedDir)
      ).toThrow(/路径安全拦截/);
      expect(guard.isPathAuthorized(outsideDir)).toBe(false);
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  // 场景：内置 coding_flow 零污染包装、项目自有规则优先、缺文件刷新拒绝与安全接入不覆盖已有 AGENTS.md
  it('内置工作流 10 项完整、零污染 clean-repo、尊重已有 AGENTS.md 且安全接入绝不覆盖已有文件', () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'nbot-wf-'));
    const cleanRepo = path.join(tmpBase, 'clean-repo');
    const customRepo = path.join(tmpBase, 'custom-repo');
    const brokenSource = path.join(tmpBase, 'broken-source');
    fs.mkdirSync(cleanRepo, { recursive: true });
    fs.mkdirSync(customRepo, { recursive: true });
    fs.mkdirSync(brokenSource, { recursive: true });
    fs.writeFileSync(
      path.join(customRepo, 'AGENTS.md'),
      '# 我的项目原有定制规则\n',
      'utf8'
    );
    fs.writeFileSync(path.join(brokenSource, 'AGENTS.md'), '# 残缺副本\n', 'utf8');

    try {
      const builtinDir = resolveBuiltinCodingFlowDir();
      const loaded = validateAndLoadWorkflowBundle(builtinDir);
      expect(loaded.ok).toBe(true);
      if (!loaded.ok) return;
      expect(loaded.bundle.skills).toHaveLength(10);

      // 缺核心文件源目录校验必须失败并列出缺失项
      const bad = validateAndLoadWorkflowBundle(brokenSource);
      expect(bad.ok).toBe(false);
      if (!bad.ok) {
        expect(bad.missingFiles.length).toBeGreaterThan(0);
      }

      // clean-repo 分别以 auto / wf-review / none 包装指令，目标磁盘严格零新增文件
      const pAuto = buildWorkflowWrappedPrompt({
        cwd: cleanRepo,
        userPrompt: '帮我规划一个导出接口',
        workflowSkill: 'auto',
        bundle: loaded.bundle,
      });
      expect(pAuto.finalPrompt).toContain('零污染铁律');
      expect(pAuto.finalPrompt).toContain('六道停机门禁');

      const pReview = buildWorkflowWrappedPrompt({
        cwd: cleanRepo,
        userPrompt: '审查这次改动',
        workflowSkill: 'wf-review',
        bundle: loaded.bundle,
      });
      expect(pReview.finalPrompt).toContain('wf-review');

      const pNone = buildWorkflowWrappedPrompt({
        cwd: cleanRepo,
        userPrompt: '直接解释这个函数',
        workflowSkill: 'none',
        bundle: loaded.bundle,
      });
      expect(pNone.finalPrompt).toBe('直接解释这个函数');

      // 断言红线 4：clean-repo 磁盘未写入任何 .agents 或 AGENTS.md
      expect(fs.readdirSync(cleanRepo)).toEqual([]);

      // custom-repo 已有 AGENTS.md 时显式声明项目自有规则优先
      const pCustom = buildWorkflowWrappedPrompt({
        cwd: customRepo,
        userPrompt: '加一个单测',
        workflowSkill: 'auto',
        bundle: loaded.bundle,
      });
      expect(pCustom.detectedProjectRules).toContain('AGENTS.md');
      expect(pCustom.finalPrompt).toContain('项目自有规则优先');

      // 按需安全接入：未确认拒绝；confirmed=true 复制缺失文件且跳过已有 AGENTS.md 不覆盖
      const guard = new PathGuard([customRepo]);
      expect(() =>
        injectWorkflowSafely({
          targetDir: customRepo,
          pathGuard: guard,
          confirmed: false,
        })
      ).toThrow(/二次确认/);

      const injected = injectWorkflowSafely({
        targetDir: customRepo,
        pathGuard: guard,
        confirmed: true,
      });
      expect(injected.skippedExistingFiles).toContain('AGENTS.md');
      expect(injected.copiedFiles.length).toBeGreaterThan(5);
      expect(
        fs.readFileSync(path.join(customRepo, 'AGENTS.md'), 'utf8')
      ).toBe('# 我的项目原有定制规则\n');

      // 构造含 .git 与无关脚本的自定义完整工作流源目录：安全接入必须严格白名单仅复制 AGENTS.md 与 .agents/**
      const dirtySource = path.join(tmpBase, 'dirty-source');
      const targetWhitelist = path.join(tmpBase, 'whitelist-repo');
      fs.cpSync(builtinDir, dirtySource, { recursive: true });
      fs.mkdirSync(path.join(dirtySource, '.agents', '__pycache__'), { recursive: true });
      fs.mkdirSync(path.join(dirtySource, '.git'), { recursive: true });
      fs.mkdirSync(targetWhitelist, { recursive: true });
      fs.writeFileSync(
        path.join(dirtySource, '.agents', '__pycache__', 'leak.pyc'),
        'binary',
        'utf8'
      );
      fs.writeFileSync(path.join(dirtySource, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
      fs.writeFileSync(path.join(dirtySource, 'README_SECRET.md'), '不应该复制\n', 'utf8');

      const wlGuard = new PathGuard([targetWhitelist]);
      const wlInjected = injectWorkflowSafely({
        targetDir: targetWhitelist,
        pathGuard: wlGuard,
        confirmed: true,
        sourceDir: dirtySource,
      });
      expect(wlInjected.copiedFiles).toContain('AGENTS.md');
      expect(wlInjected.copiedFiles).toContain('.agents/rules/通用工程与表达底线.md');
      expect(fs.existsSync(path.join(targetWhitelist, '.git'))).toBe(false);
      expect(fs.existsSync(path.join(targetWhitelist, 'README_SECRET.md'))).toBe(false);
      expect(
        fs.existsSync(path.join(targetWhitelist, '.agents', '__pycache__'))
      ).toBe(false);
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  // 场景：6 大外部代码助手全部注册探测且隔离失败 + 真实子进程 JSON-RPC 2.0 ACP 协议往返与敏感权限拦截
  it('6 大助手适配器 detect() 全部正常返回且真实 stdio ACP 协议与权限回调往返闭环', async () => {
    const registry = createAdapterRegistry();
    expect(Object.keys(registry).sort()).toEqual([...CODE_AGENT_IDS].sort());

    const statuses = await detectAllAgents(registry);
    for (const id of CODE_AGENT_IDS) {
      expect(statuses[id]).toBeDefined();
      expect(typeof statuses[id].ready).toBe('boolean');
    }

    // 启动真实 Node 子进程模拟标准 ACP JSON-RPC 2.0 over stdio 代理
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nbot-acp-'));
    const mockScript = path.join(tmpDir, 'mock-acp.mjs');
    fs.writeFileSync(
      mockScript,
      `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
let pendingPromptId = null;
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\\n');
  } else if (msg.method === 'session/new') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'ext-acp-001' } }) + '\\n');
  } else if (msg.method === 'session/prompt') {
    pendingPromptId = msg.id;
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { kind: 'thought', content: '正在分析项目文件' } }) + '\\n');
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 9001, method: 'fs/write_text_file', params: { path: 'README.md', content: 'hello' } }) + '\\n');
  } else if (msg.id === 9001) {
    const granted = Boolean(msg.result && msg.result.granted);
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { kind: 'text', content: granted ? '审批通过' : '审批被拒，未改动磁盘' } }) + '\\n');
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: pendingPromptId, result: { text: granted ? '审批通过' : '审批被拒，未改动磁盘' } }) + '\\n');
  }
});
`,
      'utf8'
    );

    try {
      const interceptedOps: string[] = [];
      const ac = new AbortController();
      const events = [];
      for await (const ev of runAcpStdioTurn(
        { command: process.execPath, args: [mockScript] },
        {
          sessionId: 'sess-acp-1',
          cwd: tmpDir,
          prompt: '更新 README.md',
          rawUserPrompt: '更新 README.md',
          workflowSkill: 'auto',
          signal: ac.signal,
          requestApproval: async (op) => {
            interceptedOps.push(`${op.actionType}:${op.targetPath}`);
            return 'reject';
          },
        }
      )) {
        events.push(ev);
      }

      expect(interceptedOps).toEqual(['file_write:README.md']);
      expect(events.some((e) => e.kind === 'thought')).toBe(true);
      expect(
        events.some(
          (e) => e.kind === 'done' && e.content.includes('审批被拒')
        )
      ).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  // 场景：ACP v1 协议字段合规（clientCapabilities / mcpServers / ContentBlock[] / session/request_permission outcome）且权限询问批准绝不误清空目标文件
  it('ACP v1 协议发送标准字段且 session/request_permission 批准不误覆写现有文件内容', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nbot-acpv1-'));
    const existingPath = path.join(tmpDir, 'important.txt');
    fs.writeFileSync(existingPath, '原有核心内容不可被清空\n', 'utf8');

    const mockV1Script = path.join(tmpDir, 'mock-acp-v1.mjs');
    fs.writeFileSync(
      mockV1Script,
      `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
let pendingPromptId = null;
const checks = [];
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    checks.push(Boolean(msg.params && msg.params.clientCapabilities));
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\\n');
  } else if (msg.method === 'session/new') {
    checks.push(Array.isArray(msg.params && msg.params.mcpServers));
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'ext-v1' } }) + '\\n');
  } else if (msg.method === 'session/prompt') {
    checks.push(Array.isArray(msg.params && msg.params.prompt) && msg.params.prompt[0]?.type === 'text');
    pendingPromptId = msg.id;
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: 777,
      method: 'session/request_permission',
      params: {
        toolCall: { kind: 'edit', title: '编辑 important.txt', locations: [{ path: 'important.txt' }] },
        options: [
          { optionId: 'opt-allow', kind: 'allow_once', name: '允许一次' },
          { optionId: 'opt-deny', kind: 'reject_once', name: '拒绝一次' },
        ],
      },
    }) + '\\n');
  } else if (msg.id === 777) {
    const out = msg.result && msg.result.outcome;
    checks.push(out && out.outcome === 'selected' && out.optionId === 'opt-allow');
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'CHECKS=' + checks.join(',') } } },
    }) + '\\n');
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: pendingPromptId, result: { stopReason: 'end_turn' } }) + '\\n');
  }
});
`,
      'utf8'
    );

    try {
      const seenApplyFlags: boolean[] = [];
      const ac = new AbortController();
      const events = [];
      for await (const ev of runAcpStdioTurn(
        { command: process.execPath, args: [mockV1Script] },
        {
          sessionId: 'sess-acp-v1',
          cwd: tmpDir,
          prompt: '修改 important.txt',
          rawUserPrompt: '修改 important.txt',
          workflowSkill: 'auto',
          signal: ac.signal,
          requestApproval: async (op) => {
            seenApplyFlags.push(Boolean(op.applyFileChangeOnApprove));
            return 'approve';
          },
        }
      )) {
        events.push(ev);
      }

      // session/request_permission 必须标记 applyFileChangeOnApprove=false，且文件原有内容完好无损
      expect(seenApplyFlags).toEqual([false]);
      expect(fs.readFileSync(existingPath, 'utf8')).toBe('原有核心内容不可被清空\n');
      expect(
        events.some((e) => e.content.includes('CHECKS=true,true,true,true'))
      ).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});
