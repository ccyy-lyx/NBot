import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  detectBinary,
  rankCommandCandidates,
  windowsDesktopInstallCandidates,
} from '../src/adapters/acpBase.js';

/**
 * S1：Windows 下 `where` 可能同时返回 npm 无扩展名 shim 与 .cmd 包装；
 * 必须优先选择能被 spawn 的 .exe/.cmd，避免 Codex app-server 启动即 JSONL_RPC_EXITED。
 */
describe.sequential('Windows 命令探测优先真实可执行文件', () => {
  const originalPath = process.env.PATH;

  afterEach(() => {
    process.env.PATH = originalPath;
  });

  it('候选排序：exe > cmd/bat > 其他扩展名 > 无扩展名 > ps1', () => {    const ranked = rankCommandCandidates([
      'C:\\Users\\demo\\AppData\\Roaming\\npm\\codex',
      'C:\\Users\\demo\\AppData\\Roaming\\npm\\codex.ps1',
      'C:\\tools\\codex.cmd',
      'C:\\tools\\codex.exe',
      'C:\\tools\\codex.bat',
      'C:\\Users\\demo\\AppData\\Roaming\\npm\\codex',
    ]);

    expect(ranked).toEqual([
      'C:\\tools\\codex.exe',
      'C:\\tools\\codex.cmd',
      'C:\\tools\\codex.bat',
      'C:\\Users\\demo\\AppData\\Roaming\\npm\\codex',
      'C:\\Users\\demo\\AppData\\Roaming\\npm\\codex.ps1',
    ]);
  });

  it('Windows 桌面/Store 候选包含 Codex 与 OpenCode 已知安装路径', () => {
    const env = {
      LOCALAPPDATA: 'C:\\Users\\demo\\AppData\\Local',
      ProgramFiles: 'C:\\Program Files',
    } as NodeJS.ProcessEnv;
    expect(windowsDesktopInstallCandidates('codex', env)).toEqual(
      expect.arrayContaining([
        'C:\\Users\\demo\\AppData\\Local\\Microsoft\\WindowsApps\\codex.exe',
        'C:\\Users\\demo\\AppData\\Local\\Programs\\codex\\codex.exe',
        'C:\\Program Files\\Codex\\codex.exe',
      ])
    );
    expect(windowsDesktopInstallCandidates('opencode', env)).toEqual(
      expect.arrayContaining([
        'C:\\Users\\demo\\AppData\\Local\\Programs\\opencode\\opencode.exe',
        'C:\\Program Files\\OpenCode\\opencode.exe',
      ])
    );
    expect(windowsDesktopInstallCandidates('claude', env)).toEqual([]);
  });

  it.skipIf(process.platform !== 'win32')(
    'where 同时返回无扩展名 shim 与 cmd 时选中 cmd 并取到版本',
    async () => {
      const dir = mkdtempSync(path.join(os.tmpdir(), 'nbot-detect-'));
      try {
        // npm 风格的无扩展名 shim：Windows 下不能直接 spawn
        writeFileSync(path.join(dir, 'codex'), '#!/bin/sh\nexit 1\n', 'utf8');
        writeFileSync(
          path.join(dir, 'codex.cmd'),
          '@echo off\r\nif "%1"=="--version" (echo 9.9.9-fake) else (echo ok)\r\n',
          'utf8'
        );
        // 只保留临时目录与 System32，隔离本机真实 codex
        process.env.PATH = `${dir};${process.env.SystemRoot}\\System32`;

        const hit = await detectBinary(['codex']);
        expect(hit.found).toBe(true);
        expect(hit.command?.toLowerCase().endsWith('codex.cmd')).toBe(true);
        expect(hit.version).toContain('9.9.9-fake');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    15000
  );
});
