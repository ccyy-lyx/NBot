/**
 * Worker 构建资源复制：把运行时需要的 JSON 快照复制到 dist。
 * tsc 只编译 .ts；Claude 清单必须与 claudeManifest.js 同目录，否则运行时 readFile 失败。
 */
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const assets = ['src/runtime/claudeManifest.json'];
for (const relative of assets) {
  const source = path.join(root, relative);
  if (!existsSync(source)) {
    throw new Error(`missing worker asset: ${relative}`);
  }
  const target = path.join(root, 'dist', relative.replace(/^src[\\/]/, ''));
  mkdirSync(path.dirname(target), { recursive: true });
  copyFileSync(source, target);
}
