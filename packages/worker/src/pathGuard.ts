/**
 * 本地项目目录白名单安全守卫（packages/worker）
 * 职责：对任何待读写或执行命令的本机路径做规范化与符号链接真实路径校验，彻底阻断 ../ 逃逸与未授权目录访问。
 * 扫描任务额外使用不可变授权快照（代际、规范根与根物理身份）识别授权变更与根被替换。
 */
import fs from 'node:fs';
import path from 'node:path';

/** 将路径标准化用于白名单前缀比对（Windows 下不区分盘符大小写，统一去除多余尾斜杠） */
function normalizeForCompare(absPath: string): string {
  const resolved = path.resolve(absPath);
  const stripped = resolved.replace(/[\\/]+$/, '') || resolved;
  return process.platform === 'win32' ? stripped.toLowerCase() : stripped;
}

function sameNodeIdentity(
  left: { dev: bigint | null; ino: bigint | null },
  right: { dev: bigint; ino: bigint }
): boolean {
  return left.dev !== null && left.ino !== null && left.ino !== 0n &&
    left.dev === right.dev && left.ino === right.ino;
}

/** 尽可能解析符号链接真实路径；对于尚未新建的目标文件则解析其最近的已存在祖先目录再拼接剩余段 */
export function resolveCanonicalPath(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  const realpath = (input: string) => fs.realpathSync.native
    ? fs.realpathSync.native(input)
    : fs.realpathSync(input);
  try {
    return realpath(resolved);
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
        const realAncestor = realpath(cursor);
        return path.join(realAncestor, ...segments);
      } catch {
        // 继续向上找最近已存在的祖先目录
      }
    }
  }
}

/** 授权根快照：规范路径与采集时的设备/文件物理身份，用于读取前复验根未被替换。 */
export interface AuthorizedRootSnapshot {
  canonical: string;
  dev: bigint | null;
  ino: bigint | null;
}

/** 某一次授权绑定；后续所有扫描只使用这一快照，不读取可能已变化的当前白名单。 */
export interface PathGuardSnapshot {
  readonly generation: number;
  readonly roots: readonly AuthorizedRootSnapshot[];
  /** 返回包含目标规范路径的授权根；Windows 大小写和短路径以规范真实路径比对。 */
  findRoot(canonicalPath: string): AuthorizedRootSnapshot | undefined;
  /** 规范路径必须严格位于某个授权根（含根本身）之内。 */
  isAuthorizedCanonical(canonicalPath: string): boolean;
}

function captureRootIdentity(canonical: string): { dev: bigint; ino: bigint } | null {
  try {
    const stat = fs.lstatSync(canonical, { bigint: true });
    if (stat.isSymbolicLink() || stat.ino === 0n) return null;
    return { dev: stat.dev, ino: stat.ino };
  } catch {
    return null;
  }
}

export class PathGuard {
  private authorizedRoots: AuthorizedRootSnapshot[] = [];
  private generation = 0;

  constructor(authorizedDirs: string[]) {
    this.setAuthorizedDirs(authorizedDirs);
  }

  public setAuthorizedDirs(dirs: string[]): void {
    const normalized = new Map<string, AuthorizedRootSnapshot>();
    for (const d of dirs) {
      if (!d || !d.trim()) continue;
      const canonical = resolveCanonicalPath(d.trim());
      const identity = captureRootIdentity(canonical);
      normalized.set(normalizeForCompare(canonical), { canonical, dev: identity?.dev ?? null, ino: identity?.ino ?? null });
    }
    const next = [...normalized.values()];
    const changed = next.length !== this.authorizedRoots.length || next.some((entry, index) => {
      const previous = this.authorizedRoots[index];
      return !previous || previous.canonical !== entry.canonical || previous.dev !== entry.dev || previous.ino !== entry.ino;
    });
    this.authorizedRoots = next;
    // 首次构造或授权清单/根物理身份实际变化时递增代际，扫描据此在读取前拒绝撤权后的工作。
    if (changed || this.generation === 0) this.generation += 1;
  }

  /** 授权代际；每次授权变更（增删目录或根身份变化）递增。 */
  public getAuthorizationGeneration(): number {
    return this.generation;
  }

  /** 取得当前授权快照；调用方应保存整份对象并在后续边界只用它核对。 */
  public snapshot(): PathGuardSnapshot {
    const generation = this.generation;
    const roots: AuthorizedRootSnapshot[] = this.authorizedRoots.map((root) => ({ ...root }));
    const findRoot = (canonicalPath: string): AuthorizedRootSnapshot | undefined => {
      const candidate = normalizeForCompare(canonicalPath);
      let matched: AuthorizedRootSnapshot | undefined;
      let matchedLength = -1;
      for (const root of roots) {
        const normRoot = normalizeForCompare(root.canonical);
        const within = candidate === normRoot || candidate.startsWith(
          normRoot.endsWith(path.sep) ? normRoot : `${normRoot}${path.sep}`
        );
        if (within && normRoot.length > matchedLength) {
          matched = root;
          matchedLength = normRoot.length;
        }
      }
      return matched;
    };
    return {
      generation,
      roots,
      findRoot,
      isAuthorizedCanonical: (canonicalPath: string) => Boolean(findRoot(canonicalPath)),
    };
  }

  public getAuthorizedDirs(): string[] {
    return this.authorizedRoots.map((root) => root.canonical);
  }

  /** 判断目标路径是否严格位于任意已授权本地目录之内（防 ../ 与软链逃逸） */
  public isPathAuthorized(targetPath: string): boolean {
    if (!targetPath || !targetPath.trim()) return false;
    const candidate = normalizeForCompare(resolveCanonicalPath(targetPath));
    for (const root of this.authorizedRoots) {
      const normRoot = normalizeForCompare(root.canonical);
      const prefix = normRoot.endsWith(path.sep) ? normRoot : `${normRoot}${path.sep}`;
      if (candidate !== normRoot && !candidate.startsWith(prefix)) continue;
      // 授权根若已被替换或移走，不再视为原授权目录。
      if (root.dev !== null && root.ino !== null) {
        const current = captureRootIdentity(root.canonical);
        if (!current || !sameNodeIdentity(root, current)) return false;
      }
      return true;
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
