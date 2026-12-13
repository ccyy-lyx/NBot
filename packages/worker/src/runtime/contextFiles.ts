/**
 * B3-8：仓库规则文件只读扫描（packages/worker）
 * 只返回路径、大小与修改时间，不读取/上传内容；用于 Code 会话「本次加载 → 仓库规则」透视。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import type { CodeContextFileDto, CodeContextScanDto } from '@nbot/shared';

const ROOT_FILES = [
  'AGENTS.md',
  'CLAUDE.md',
  'GEMINI.md',
  '.windsurfrules',
  '.clinerules',
  '.github/copilot-instructions.md',
];
const RULE_DIRS = ['.cursor/rules', '.agents/rules', '.agent/rules'];
const MAX_FILES = 100;

async function addFile(
  cwd: string,
  absolutePath: string,
  files: CodeContextFileDto[]
): Promise<void> {
  if (files.length >= MAX_FILES) return;
  try {
    const stat = await fs.lstat(absolutePath);
    if (!stat.isFile()) return;
    files.push({
      path: absolutePath,
      relativePath: path.relative(cwd, absolutePath).replaceAll('\\', '/'),
      size: stat.size,
      mtime: stat.mtime.toISOString(),
    });
  } catch {
    // 文件不存在/无权限时跳过
  }
}

async function addDirectory(
  cwd: string,
  relativeDir: string,
  files: CodeContextFileDto[]
): Promise<void> {
  const directory = path.join(cwd, relativeDir);
  try {
    const entries = await fs.readdir(directory, {
      withFileTypes: true,
      encoding: 'utf8',
    });
    for (const entry of entries) {
      if (files.length >= MAX_FILES) return;
      if (!entry.isFile() || entry.name.startsWith('.')) continue;
      await addFile(cwd, path.join(directory, entry.name), files);
    }
  } catch {
    // 目录不存在/无权限时跳过
  }
}

export async function scanContextFiles(cwd: string): Promise<CodeContextScanDto> {
  const resolved = path.resolve(cwd);
  const files: CodeContextFileDto[] = [];
  for (const relative of ROOT_FILES) {
    await addFile(resolved, path.join(resolved, relative), files);
  }
  for (const relative of RULE_DIRS) {
    await addDirectory(resolved, relative, files);
  }
  files.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  return {
    cwd: resolved,
    files,
    scannedAt: new Date().toISOString(),
  };
}
