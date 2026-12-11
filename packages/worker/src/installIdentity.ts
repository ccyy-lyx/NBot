/**
 * Worker 安装身份（installId）持久化。
 * 用途：区分“同一台机器重装/替换后的新安装”和旧安装，避免新安装继承旧安装的
 * 工作区授权、待发任务与审批。installId 只存在 Worker 本地，不包含任何凭据。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { resolveNbotHome } from './runtime/attachments.js';

const INSTALL_ID_PATTERN = /^[A-Za-z0-9-]{8,64}$/;

export function resolveInstallIdPath(nbotHome = resolveNbotHome()): string {
  return path.join(nbotHome, 'install.json');
}

/** 读取或创建持久化 installId；文件损坏时生成新的并覆盖。 */
export function loadOrCreateInstallId(nbotHome = resolveNbotHome()): string {
  const file = resolveInstallIdPath(nbotHome);
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as {
      installId?: unknown;
    };
    if (
      typeof parsed.installId === 'string' &&
      INSTALL_ID_PATTERN.test(parsed.installId)
    ) {
      return parsed.installId;
    }
  } catch {
    // 首次启动或文件损坏：走下方生成
  }

  const installId = crypto.randomUUID();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(
    tmp,
    JSON.stringify(
      {
        installId,
        createdAt: new Date().toISOString(),
      },
      null,
      2
    ),
    'utf8'
  );
  fs.renameSync(tmp, file);
  return installId;
}
