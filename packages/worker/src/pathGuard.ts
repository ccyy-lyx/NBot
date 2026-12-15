/**
 * 本地项目目录白名单安全守卫（packages/worker）
 * 职责：对任何待读写或执行命令的本机路径做规范化与符号链接真实路径校验，彻底阻断 ../ 逃逸与未授权目录访问。
 */
import fs from 'node:fs';
import path from 'node:path';

/** 将路径标准化用于白名单前缀比对（Windows 下不区分盘符大小写，统一去除多余尾斜杠） */
function normalizeForCompare(absPath: string): string {
  const resolved = path.resolve(absPath);
  const stripped = resolved.replace(/[\\/]+$/, '') || resolved;
  return process.platform === 'win32' ? stripped.toLowerCase() : stripped;
}

/** 尽可能解析符号链接真实路径；对于尚未新建的目标文件则解析其最近的已存在祖先目录再拼接剩余段 */
export function resolveCanonicalPath(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    const segments: string[] = [];
    let cursor = resolved;
    while (true) {
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        return resolved;
      }
      segments.unshift(path.basename(cursor));
      cursor = parent;
      try {
        const realAncestor = fs.realpathSync(cursor);
        return path.join(realAncestor, ...segments);
      } catch {
        // 继续向上找最近已存在的祖先目录
      }
    }
  }
}

export class PathGuard {
  private authorizedRoots: string[] = [];

  constructor(authorizedDirs: string[]) {
    this.setAuthorizedDirs(authorizedDirs);
  }

  public setAuthorizedDirs(dirs: string[]): void {
    const normalized = new Map<string, string>();
    for (const d of dirs) {
      if (!d || !d.trim()) continue;
      const canonical = resolveCanonicalPath(d.trim());
      normalized.set(normalizeForCompare(canonical), canonical);
    }
    this.authorizedRoots = [...normalized.values()];
  }

  public getAuthorizedDirs(): string[] {
    return [...this.authorizedRoots];
  }

  /** 判断目标路径是否严格位于任意已授权本地目录之内（防 ../ 与软链逃逸） */
  public isPathAuthorized(targetPath: string): boolean {
    if (!targetPath || !targetPath.trim()) return false;
    const candidate = normalizeForCompare(resolveCanonicalPath(targetPath));
    for (const root of this.authorizedRoots) {
      const normRoot = normalizeForCompare(root);
      if (candidate === normRoot) {
        return true;
      }
      const prefix = normRoot.endsWith(path.sep)
        ? normRoot
        : `${normRoot}${path.sep}`;
      if (candidate.startsWith(prefix)) {
        return true;
      }
    }
    return false;
  }

  /** M9：解析路径并返回是否位于授权工作区内；区外路径不抛错，交由权限策略决定是否审批 */
  public resolveTarget(
    targetPath: string,
    baseDir?: string
  ): { absPath: string; inside: boolean } {
    const joined = baseDir ? path.resolve(baseDir, targetPath) : path.resolve(targetPath);
    const canonical = resolveCanonicalPath(joined);
    return { absPath: canonical, inside: this.isPathAuthorized(canonical) };
  }

  /** 强校验路径归属授权白名单；越界立即抛出明确异常 */
  public assertAuthorized(targetPath: string, baseDir?: string): string {
    const joined = baseDir ? path.resolve(baseDir, targetPath) : path.resolve(targetPath);
    const canonical = resolveCanonicalPath(joined);
    if (!this.isPathAuthorized(canonical)) {
      throw new Error(
        `路径安全拦截：目标路径不在已授权本地项目目录白名单内（${targetPath}）`
      );
    }
    return canonical;
  }
}
