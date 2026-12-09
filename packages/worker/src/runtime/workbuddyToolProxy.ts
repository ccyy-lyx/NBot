/**
 * WorkBuddy ACP 工具代理（packages/worker，S9）
 * 职责：接管 codebuddy --acp 的 fs/terminal 客户端请求；所有读写与终端命令
 * 必须先经 PathGuard + 执行前审批，拒绝/断线时零改动、零执行。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type { AcpToolProxy, AcpToolProxyContext } from './acpRuntime.js';
import type { NativeApprovalRequest } from './types.js';
import type { PathGuard } from '../pathGuard.js';

const MAX_READ_BYTES = 256 * 1024;
const MAX_OUTPUT_BYTES = 64 * 1024;
const DEFAULT_TERMINAL_TIMEOUT_MS = 120_000;

export interface WorkbuddyToolProxyOptions {
  maxReadBytes?: number;
  maxOutputBytes?: number;
  terminalTimeoutMs?: number;
}

function approvalOptions(): Array<{ kind: string; label: string; optionId: string }> {
  return [
    { kind: 'allow_once', label: '允许本次', optionId: 'allow_once' },
    { kind: 'reject_once', label: '拒绝', optionId: 'reject_once' },
  ];
}

export class WorkbuddyToolProxy implements AcpToolProxy {
  private readonly maxReadBytes: number;
  private readonly maxOutputBytes: number;
  private readonly terminalTimeoutMs: number;

  constructor(
    private readonly pathGuard: PathGuard,
    options: WorkbuddyToolProxyOptions = {}
  ) {
    this.maxReadBytes = options.maxReadBytes ?? MAX_READ_BYTES;
    this.maxOutputBytes = options.maxOutputBytes ?? MAX_OUTPUT_BYTES;
    this.terminalTimeoutMs =
      options.terminalTimeoutMs ?? DEFAULT_TERMINAL_TIMEOUT_MS;
  }

  public async handle(
    method: string,
    params: Record<string, unknown>,
    context: AcpToolProxyContext
  ): Promise<Record<string, unknown>> {
    if (method === 'fs/read_text_file') {
      return this.readTextFile(params, context);
    }
    if (method === 'fs/write_text_file') {
      return this.writeTextFile(params, context);
    }
    if (method === 'terminal/create') {
      return this.runTerminal(params, context);
    }
    throw new Error(`WorkBuddy 工具代理不支持的请求：${method}`);
  }

  private resolve(params: Record<string, unknown>, cwd: string): string {
    const raw =
      typeof params.path === 'string'
        ? params.path
        : typeof params.filePath === 'string'
          ? params.filePath
          : '';
    if (!raw.trim()) {
      throw new Error('工具代理缺少目标路径，已拒绝执行');
    }
    return path.resolve(cwd, raw);
  }

  private async requestDecision(
    context: AcpToolProxyContext,
    req: Omit<NativeApprovalRequest, 'workerReqId' | 'options' | 'matchKey'>
  ): Promise<boolean> {
    if (!context.requestApproval) {
      return false;
    }
    const workerReqId = `wtool-${crypto.randomUUID()}`;
    const decision = await context.requestApproval({
      ...req,
      workerReqId,
      matchKey: null,
      options: approvalOptions(),
    });
    return decision.decision === 'approve';
  }

  private async readTextFile(
    params: Record<string, unknown>,
    context: AcpToolProxyContext
  ): Promise<Record<string, unknown>> {
    const absPath = this.resolve(params, context.cwd);
    if (!this.pathGuard.isPathAuthorized(absPath)) {
      // 区外读取也必须经过主人审批；拒绝时零读取（仅返回拒绝，不泄漏内容）
      const approved = await this.requestDecision(context, {
        reqId: `read-${crypto.randomUUID()}`,
        actionType: 'file_write',
        targetPath: absPath,
        diffText: `读取工作区外文件：${absPath}`,
        commandText: null,
      });
      if (!approved) {
        throw new Error('主人已拒绝读取工作区外文件');
      }
    }
    const stat = fs.statSync(absPath);
    if (!stat.isFile()) {
      throw new Error(`目标不是普通文件：${absPath}`);
    }
    const raw = fs.readFileSync(absPath);
    const truncated = raw.length > this.maxReadBytes;
    return {
      content: raw.subarray(0, this.maxReadBytes).toString('utf8'),
      truncated,
      size: stat.size,
    };
  }

  private async writeTextFile(
    params: Record<string, unknown>,
    context: AcpToolProxyContext
  ): Promise<Record<string, unknown>> {
    const absPath = this.resolve(params, context.cwd);
    const content =
      typeof params.content === 'string' ? params.content : '';
    const approved = await this.requestDecision(context, {
      reqId: `write-${crypto.randomUUID()}`,
      actionType: 'file_write',
      targetPath: absPath,
      diffText: `写入文件：${absPath}（${content.length} 字符）`,
      commandText: null,
    });
    if (!approved) {
      throw new Error('主人已拒绝写入文件，本地保持零改动');
    }
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, content, 'utf8');
    return { written: true, path: absPath, size: Buffer.byteLength(content) };
  }

  private async runTerminal(
    params: Record<string, unknown>,
    context: AcpToolProxyContext
  ): Promise<Record<string, unknown>> {
    const command =
      typeof params.command === 'string'
        ? params.command
        : typeof params.commandLine === 'string'
          ? params.commandLine
          : '';
    if (!command.trim()) {
      throw new Error('终端请求缺少完整命令，已拒绝执行');
    }
    const approved = await this.requestDecision(context, {
      reqId: `terminal-${crypto.randomUUID()}`,
      actionType: 'terminal_exec',
      targetPath: null,
      diffText: null,
      commandText: command,
    });
    if (!approved) {
      throw new Error('主人已拒绝执行命令，未产生任何改动');
    }
    return this.execCommand(command, context.cwd);
  }

  private execCommand(
    command: string,
    cwd: string
  ): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const isWin = process.platform === 'win32';
      const child = isWin
        ? spawn('cmd.exe', ['/d', '/s', '/c', command], {
            cwd,
            stdio: ['ignore', 'pipe', 'pipe'],
          })
        : spawn('/bin/sh', ['-c', command], {
            cwd,
            stdio: ['ignore', 'pipe', 'pipe'],
          });
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => {
        try {
          if (isWin) {
            spawn('taskkill', ['/pid', String(child.pid), '/T', '/F']);
          } else {
            child.kill('SIGKILL');
          }
        } catch {
          // 忽略已退出进程
        }
        reject(new Error('命令执行超时，已终止进程树'));
      }, this.terminalTimeoutMs);

      child.stdout?.on('data', (chunk) => {
        if (stdout.length < this.maxOutputBytes) {
          stdout += String(chunk).slice(0, this.maxOutputBytes - stdout.length);
        }
      });
      child.stderr?.on('data', (chunk) => {
        if (stderr.length < this.maxOutputBytes) {
          stderr += String(chunk).slice(0, this.maxOutputBytes - stderr.length);
        }
      });
      child.once('error', (err) => {
        clearTimeout(timer);
        reject(new Error(`命令启动失败：${err.message}`));
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        resolve({ exitCode: code ?? -1, stdout, stderr });
      });
    });
  }
}
