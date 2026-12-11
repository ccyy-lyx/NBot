/**
 * Code 长输出完整内容 artifact（M1 S21）。
 * 文件只落在 Worker 本地 %NBOT_HOME%/code-artifacts/<session>/<event>.txt；
 * Hub 只存引用，按 eventId 通过 RPC 按需读取，不把大内容塞进数据库。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { resolveNbotHome } from './runtime/attachments.js';

export interface EventArtifactMeta {
  relativePath: string;
  byteSize: number;
  encoding: 'utf-8' | 'utf-16le' | 'utf-16be' | 'binary';
  isBinary: boolean;
  sha256: string;
}

function safeSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 160) || 'unknown';
}

export function eventArtifactRoot(nbotHome = resolveNbotHome()): string {
  return path.join(nbotHome, 'code-artifacts');
}

function artifactPath(
  sessionId: string,
  eventId: string,
  nbotHome = resolveNbotHome()
): string {
  return path.join(
    eventArtifactRoot(nbotHome),
    safeSegment(sessionId),
    `${safeSegment(eventId)}.txt`
  );
}

function detectEncoding(content: string): {
  encoding: EventArtifactMeta['encoding'];
  isBinary: boolean;
} {
  if (content.includes('\u0000')) {
    return { encoding: 'binary', isBinary: true };
  }
  if (content.charCodeAt(0) === 0xfeff) {
    return { encoding: 'utf-16le', isBinary: false };
  }
  return { encoding: 'utf-8', isBinary: false };
}

export function writeEventArtifact(
  sessionId: string,
  eventId: string,
  content: string,
  nbotHome = resolveNbotHome()
): EventArtifactMeta {
  const file = artifactPath(sessionId, eventId, nbotHome);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
  const { encoding, isBinary } = detectEncoding(content);
  return {
    relativePath: path.relative(nbotHome, file),
    byteSize: Buffer.byteLength(content, 'utf8'),
    encoding,
    isBinary,
    sha256: crypto.createHash('sha256').update(content, 'utf8').digest('hex'),
  };
}

export function readEventArtifact(
  sessionId: string,
  eventId: string,
  nbotHome = resolveNbotHome()
): { content: string; encoding: string; isBinary: boolean } | null {
  const file = artifactPath(sessionId, eventId, nbotHome);
  const root = eventArtifactRoot(nbotHome);
  if (!file.startsWith(`${root}${path.sep}`)) return null;
  try {
    const content = fs.readFileSync(file, 'utf8');
    const { encoding, isBinary } = detectEncoding(content);
    return { content, encoding, isBinary };
  } catch {
    return null;
  }
}

/** 尽力清理超过保留期的 artifact；失败不影响 Worker 启动。 */
export function cleanupEventArtifacts(
  nbotHome = resolveNbotHome(),
  maxAgeMs = 30 * 24 * 60 * 60 * 1000
): number {
  const root = eventArtifactRoot(nbotHome);
  const cutoff = Date.now() - maxAgeMs;
  let removed = 0;
  try {
    if (!fs.existsSync(root)) return 0;
    for (const sessionDir of fs.readdirSync(root)) {
      const dir = path.join(root, sessionDir);
      if (!fs.statSync(dir).isDirectory()) continue;
      for (const file of fs.readdirSync(dir)) {
        const full = path.join(dir, file);
        try {
          if (fs.statSync(full).mtimeMs < cutoff) {
            fs.rmSync(full, { force: true });
            removed += 1;
          }
        } catch {
          // 单个文件失败继续清理其他文件
        }
      }
    }
  } catch {
    // 清理失败不影响主流程
  }
  return removed;
}
