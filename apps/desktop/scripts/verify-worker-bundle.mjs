#!/usr/bin/env node
/**
 * 桌面端随包 Worker 资源校验脚本（事项 74 · M1/S5）
 * 职责：
 * 1. 静态校验：`worker-bundle-lock.json` 固定的 Node/Cursor/esbuild 版本与 integrity 是否与 package-lock/本机一致；
 *    逐文件核对 `worker/bundle-manifest.json` 的路径、大小与 SHA-256；核对 Node/许可证/Claude 内联/内置工作流/Cursor 资产清单；
 * 2. `--self-test`：把随包资源复制到仓库外的隔离临时目录，以清空 PATH 的最小环境直接运行随包 node.exe + worker.mjs：
 *    验证 `node:sqlite`、内联 Claude 清单读取、按清单定址的内置工作流读取，以及固定 Cursor 子入口可 initialize；
 * 3. `--negative-tests`：在隔离目录中拆掉或篡改组件（不触碰原始产物），确认校验失败且给出修复提示，绝不静默通过。
 *
 * 退出码：0 = 全部通过；1 = 校验失败（带修复提示）。只读取与哈希本地文件，不上传任何数据。
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  cpSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { builtinModules } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_DIR = path.resolve(SCRIPT_DIR, '..');
const REPO_ROOT = path.resolve(DESKTOP_DIR, '..', '..');
const LOCK_PATH = path.join(SCRIPT_DIR, 'worker-bundle-lock.json');
const PACKAGE_LOCK_PATH = path.join(REPO_ROOT, 'package-lock.json');
const DEFAULT_BUNDLE_DIR = path.join(DESKTOP_DIR, 'src-tauri', 'dist', 'resources');
const DEFAULT_CACHE_DIR = process.env.NBOT_BUNDLE_CACHE_DIR?.trim()
  ? path.resolve(process.env.NBOT_BUNDLE_CACHE_DIR.trim())
  : path.join(os.tmpdir(), 'nbot-worker-bundle-cache');
const REPAIR_HINT =
  '请修复或重新安装 NBot 桌面端（构建机请重新运行 npm --prefix apps/desktop run prepare:worker-bundle）';
const WORKFLOW_IGNORED_SEGMENTS = new Set(['.git', 'node_modules', '__pycache__', '.pytest_cache', '.DS_Store']);

function parseArgs(argv) {
  const options = {
    bundleDir: DEFAULT_BUNDLE_DIR,
    cacheDir: DEFAULT_CACHE_DIR,
    selfTest: false,
    negativeTests: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--bundle-dir') options.bundleDir = path.resolve(argv[++i] ?? '');
    else if (arg === '--cache-dir') options.cacheDir = path.resolve(argv[++i] ?? '');
    else if (arg === '--self-test') options.selfTest = true;
    else if (arg === '--negative-tests') options.negativeTests = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error(`未知参数：${arg}`);
  }
  if (!options.bundleDir) throw new Error('--bundle-dir 必须提供有效路径');
  return options;
}

function info(line) {
  process.stdout.write(`[verify-worker-bundle] ${line}\n`);
}

function sha256Buffer(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function sha256File(filePath) {
  return sha256Buffer(readFileSync(filePath));
}

function fail(message) {
  throw new Error(`${message}；${REPAIR_HINT}`);
}

function assert(condition, message) {
  if (!condition) fail(message);
}

/** 随包清单路径必须位于 worker/ 下，拒绝任何绝对路径、盘符、反斜杠与上级目录。 */
function isSafeBundlePath(value) {
  if (typeof value !== 'string' || !value.startsWith('worker/')) return false;
  return value.split('/').every(
    (segment) =>
      segment.length > 0 &&
      segment !== '.' &&
      segment !== '..' &&
      !/[\\:]/.test(segment) &&
      !Array.from(segment).some((ch) => ch.charCodeAt(0) < 0x20)
  );
}

function listFilesRecursive(rootDir, options = {}) {
  const ignoreSegments = options.ignoreSegments ?? new Set();
  const results = [];
  const walk = (dir) => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (ignoreSegments.has(entry.name)) continue;
      const fullPath = path.join(dir, entry.name);
      const stat = lstatSync(fullPath);
      if (stat.isSymbolicLink()) fail(`随包资源中发现符号链接：${path.relative(rootDir, fullPath)}`);
      if (stat.isDirectory()) walk(fullPath);
      else if (stat.isFile()) results.push({ fullPath, relativePath: path.relative(rootDir, fullPath).split(path.sep).join('/') });
    }
  };
  walk(rootDir);
  return results.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
}

function collectPackageIncludeFiles(packageRoot, includeList) {
  const collected = new Map();
  for (const entry of includeList) {
    if (entry === '**/*.js') {
      for (const item of listFilesRecursive(packageRoot)) {
        if (item.relativePath.endsWith('.js')) collected.set(item.relativePath, item.fullPath);
      }
      continue;
    }
    const candidate = path.join(packageRoot, ...entry.split('/'));
    if (!existsSync(candidate)) fail(`随包资产规则引用不存在的文件/目录：${entry}`);
    const stat = lstatSync(candidate);
    if (stat.isSymbolicLink()) fail(`拒绝随包符号链接：${entry}`);
    if (stat.isDirectory()) {
      for (const item of listFilesRecursive(candidate)) {
        collected.set(path.relative(packageRoot, item.fullPath).split(path.sep).join('/'), item.fullPath);
      }
    } else if (stat.isFile()) {
      collected.set(path.relative(packageRoot, candidate).split(path.sep).join('/'), candidate);
    }
  }
  return [...collected.entries()]
    .map(([relativePath, fullPath]) => ({ relativePath, fullPath }))
    .sort((a, b) => a.relativePath.localeCompare(b.relativePath));
}

/** 读取并核对锁定来源与 package-lock / 本机 node_modules 的一致性。 */
function loadAndCheckLockContext() {
  const lock = JSON.parse(readFileSync(LOCK_PATH, 'utf8'));
  const packageLock = JSON.parse(readFileSync(PACKAGE_LOCK_PATH, 'utf8'));
  assert(lock.schemaVersion === 1, `不支持的 worker-bundle-lock schemaVersion：${lock.schemaVersion}`);
  assert(lock.target?.platform === 'win32' && lock.target?.arch === 'x64', '随包锁仅允许 win32-x64 目标');
  const checkPin = (name, expected) => {
    const lockEntry = packageLock.packages?.[`node_modules/${name}`];
    assert(lockEntry, `package-lock.json 缺少依赖：${name}`);
    assert(lockEntry.version === expected.version, `${name} 版本与 package-lock 不一致`);
    assert(lockEntry.integrity === expected.integrity, `${name} integrity 与 package-lock 不一致`);
    const installedPkg = path.join(REPO_ROOT, 'node_modules', ...name.split('/'), 'package.json');
    assert(existsSync(installedPkg), `本机未安装 ${name}，无法核对随包资产来源`);
    const version = JSON.parse(readFileSync(installedPkg, 'utf8')).version;
    assert(version === expected.version, `本机 ${name} 版本与锁文件不一致`);
    return path.dirname(installedPkg);
  };
  checkPin(lock.builder.name, lock.builder);
  checkPin(lock.cursor.sdk.name, lock.cursor.sdk);
  checkPin(lock.cursor.platform.name, lock.cursor.platform);
  const dependencyRoots = new Map();
  for (const dependency of lock.cursor.dependencies) {
    dependencyRoots.set(dependency.name, checkPin(dependency.name, dependency));
  }
  return { lock, packageLock, dependencyRoots };
}

/** 静态校验随包资源与清单；任何缺失、篡改或过期都抛出带修复提示的错误。 */
function verifyStatic(bundleDir, context) {
  const { lock, dependencyRoots } = context;
  const workerDir = path.join(bundleDir, 'worker');
  assert(existsSync(workerDir), `缺少随包资源目录：worker/（${bundleDir}）`);
  const topLevel = readdirSync(bundleDir).filter((name) => name !== 'worker');
  assert(topLevel.length === 0, `随包资源根目录出现未列册条目：${topLevel.join(', ')}`);

  const manifestPath = path.join(workerDir, 'bundle-manifest.json');
  assert(existsSync(manifestPath), '缺少 worker/bundle-manifest.json（随包资源清单）');
  const manifestSha256 = sha256File(manifestPath);
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch (error) {
    fail(`worker/bundle-manifest.json 不是合法 JSON：${error.message}`);
  }
  assert(manifest.schemaVersion === 1, `随包清单 schemaVersion 非法：${manifest.schemaVersion}`);
  assert(manifest.node?.path === lock.node.bundledExeAs, '随包清单 node 路径不是固定 worker/node.exe');
  assert(manifest.node?.version === lock.node.version, '随包清单 Node 版本与锁文件不一致');
  assert(manifest.node?.sha256 === lock.node.nodeExeSha256, '随包清单 Node 摘要与锁文件不一致');
  assert(manifest.node?.size === lock.node.nodeExeSize, '随包清单 Node 大小与锁文件不一致');
  assert(manifest.entry?.path === lock.worker.output, '随包清单 Worker 入口路径不是固定 worker/worker.mjs');
  assert(manifest.entry?.format === 'esm', '随包 Worker 入口必须为 ESM');
  assert(manifest.entry?.target === lock.worker.target, '随包 Worker 目标版本与锁文件不一致');
  assert(
    JSON.stringify(manifest.entry?.subModes) === JSON.stringify(lock.worker.subModes),
    '随包 Worker 固定子模式与锁文件不一致'
  );
  assert(manifest.claudeManifest?.inline === true, 'Claude manifest 必须声明为构建期内联');
  assert(manifest.workflow?.path === lock.worker.builtinWorkflow.bundledAs, '内置工作流路径与锁文件不一致');
  assert(manifest.cursor?.sdk?.version === lock.cursor.sdk.version, 'Cursor SDK 版本与锁文件不一致');
  assert(manifest.cursor?.platform?.version === lock.cursor.platform.version, 'Cursor 平台件版本与锁文件不一致');
  assert(manifest.bundler?.name === lock.builder.name, '打包器名称与锁文件不一致');
  assert(manifest.bundler?.version === lock.builder.version, '打包器版本与锁文件不一致');
  assert(manifest.bundler?.singleFile === true, 'Worker 入口必须单文件输出（关闭拆包）');
  assert(
    JSON.stringify(manifest.bundler?.bundledModules) === JSON.stringify(lock.worker.bundledModules),
    'Worker 打包模块列表与锁文件不一致'
  );

  // 逐文件核对清单：路径安全、大小、摘要，且磁盘上不存在未列册文件。
  assert(Array.isArray(manifest.files) && manifest.files.length > 0, '随包清单 files 不能为空');
  const listed = new Map();
  for (const entry of manifest.files) {
    assert(isSafeBundlePath(entry?.path), `随包清单包含非法路径：${String(entry?.path)}`);
    assert(entry.path !== 'worker/bundle-manifest.json', '随包清单不得列出自身');
    assert(!listed.has(entry.path), `随包清单出现重复路径：${entry.path}`);
    listed.set(entry.path, entry);
    const diskPath = path.join(bundleDir, ...entry.path.split('/'));
    assert(existsSync(diskPath), `随包组件缺失：${entry.path}`);
    const stat = lstatSync(diskPath);
    assert(stat.isFile() && !stat.isSymbolicLink(), `随包组件不是普通文件：${entry.path}`);
    assert(stat.size === entry.size, `随包组件大小不匹配：${entry.path}（期望 ${entry.size}，实际 ${stat.size}）`);
    const actualSha = sha256File(diskPath);
    assert(actualSha === entry.sha256, `随包组件摘要不匹配：${entry.path}`);
  }
  for (const item of listFilesRecursive(bundleDir)) {
    const bundlePath = item.relativePath;
    if (bundlePath === 'worker/bundle-manifest.json') continue;
    assert(listed.has(bundlePath), `随包目录出现未列册文件：${bundlePath}`);
  }

  // 固定入口文件与顶层布局：不允许拆包产物、独立 Claude JSON 或 Cursor 子进程独立脚本。
  const topLevelFiles = listFilesRecursive(workerDir).filter((item) => !item.relativePath.includes('/'));
  const topLevelNames = topLevelFiles.map((item) => item.relativePath).sort();
  assert(
    JSON.stringify(topLevelNames) === JSON.stringify(['bundle-manifest.json', 'node.exe', 'worker.mjs']),
    `worker/ 顶层只允许 node.exe、worker.mjs 与 bundle-manifest.json，实际：${topLevelNames.join(', ')}`
  );
  assert(!listed.has('worker/claudeManifest.json'), 'Claude manifest 不得以独立 JSON 文件随包');
  assert(!listed.has('worker/cursorSdkWorker.js'), 'Cursor 子进程必须复用 worker.mjs 固定子模式，不得拆出独立脚本');
  assert(!listed.has('worker/cli.js'), 'Worker 入口必须是固定 worker/worker.mjs，不得回退旧 cli.js');

  // Node 可执行文件与许可证。
  const nodeEntry = listed.get('worker/node.exe');
  assert(nodeEntry?.role === 'node', 'worker/node.exe 未按 node 角色登记');
  assert(nodeEntry.sha256 === lock.node.nodeExeSha256 && nodeEntry.size === lock.node.nodeExeSize, 'node.exe 与锁定官方摘要不一致');
  const nodeLicense = listed.get(lock.node.bundledLicenseAs);
  assert(nodeLicense?.role === 'license', '缺少随包 Node 许可证');
  assert(nodeLicense.sha256 === lock.node.licenseSha256 && nodeLicense.size === lock.node.licenseSize, '随包 Node 许可证与官方归档摘要不一致');
  const cachedArchive = path.join(context.cacheDir, lock.node.archive);
  if (existsSync(cachedArchive)) {
    assert(statSync(cachedArchive).size === lock.node.archiveSize, '缓存 Node 归档大小与锁文件不一致');
    assert(sha256File(cachedArchive) === lock.node.archiveSha256, '缓存 Node 归档摘要与锁文件不一致');
  }

  // 许可证清单。
  const licensePaths = (manifest.licenses ?? []).map((item) => item.path);
  assert(
    licensePaths.includes(lock.node.bundledLicenseAs) &&
      licensePaths.includes(lock.cursor.sdk.licenseBundledAs) &&
      licensePaths.includes(lock.cursor.dependencies[0]?.licenseBundledAs),
    '随包许可证清单不完整（Node/Cursor SDK/zod）'
  );
  for (const item of manifest.licenses ?? []) {
    const fileEntry = listed.get(item.path);
    assert(fileEntry, `随包许可证未登记到文件清单：${item.path}`);
    assert(fileEntry.sha256 === item.sha256 && fileEntry.size === item.size, `随包许可证摘要不一致：${item.path}`);
  }

  // Worker 入口与依赖扫描。
  const workerEntry = listed.get('worker/worker.mjs');
  assert(workerEntry?.role === 'worker', 'worker/worker.mjs 未按 worker 角色登记');
  assert(workerEntry.sha256 === manifest.entry?.sha256 && workerEntry.size === manifest.entry?.size, 'worker.mjs 与清单 entry 不一致');
  const workerText = readFileSync(path.join(workerDir, 'worker.mjs'), 'utf8');
  assert(workerText.includes(lock.worker.subModes.cursorSdkWorker), 'worker.mjs 缺少固定 Cursor 子模式参数');
  assert(workerText.includes(lock.worker.subModes.selfCheck), 'worker.mjs 缺少只读自检模式参数');
  assert(workerText.includes('bundle-manifest.json'), 'worker.mjs 未包含按清单定址内置工作流的逻辑');
  assert(workerText.includes('createRequire'), 'worker.mjs 缺少单文件 ESM 的 require 兼容垫片');
  const builtinSet = new Set(builtinModules.map((name) => name.replace(/^node:/, '')));
  for (const specifier of manifest.bundler?.externalImports ?? []) {
    const allowed =
      specifier.startsWith('node:') ||
      builtinSet.has(specifier) ||
      lock.worker.allowedRuntimeImports.includes(specifier);
    assert(allowed, `worker.mjs 出现未列册的外部导入：${specifier}`);
  }
  for (const key of ['worker', 'shared', 'ws', 'zod']) {
    assert((manifest.bundler?.inputCounts?.[key] ?? 0) > 0, `worker.mjs 缺少必需打包来源：${key}`);
  }

  // Claude manifest 内联：源摘要与当前源文件一致，内容标记确实编入 worker.mjs。
  const claudeSourcePath = path.join(REPO_ROOT, ...lock.worker.claudeManifest.source.split('/'));
  assert(existsSync(claudeSourcePath), '缺少 Claude manifest 源文件');
  const claudeRaw = readFileSync(claudeSourcePath, 'utf8');
  const claudeParsed = JSON.parse(claudeRaw);
  assert(Array.isArray(claudeParsed.models), 'Claude manifest 源文件缺少 models');
  assert(
    sha256Buffer(Buffer.from(claudeRaw, 'utf8')) === manifest.claudeManifest?.sha256,
    '随包 Claude manifest 内联数据与当前源文件不一致（请重新运行 prepare-worker-bundle）'
  );
  assert(manifest.claudeManifest?.modelCount === claudeParsed.models.length, '随包 Claude manifest 模型数量与源文件不一致');
  assert(manifest.claudeManifest?.updatedAt === claudeParsed.updatedAt, '随包 Claude manifest updatedAt 与源文件不一致');
  const claudeMarker = typeof claudeParsed.updatedAt === 'string' ? claudeParsed.updatedAt : '';
  assert(claudeMarker && workerText.includes(claudeMarker), 'worker.mjs 未包含内联 Claude manifest 数据标记');

  // 内置工作流：目录语义、清单摘要与当前源目录逐文件一致（防止过期包）。
  const workflowRoot = path.join(bundleDir, ...lock.worker.builtinWorkflow.bundledAs.split('/'));
  assert(existsSync(path.join(workflowRoot, 'AGENTS.md')), '随包内置工作流缺少 AGENTS.md');
  const workflowFiles = listFilesRecursive(workflowRoot);
  const workflowListed = manifest.files.filter((item) => item.role === 'workflow');
  assert(workflowFiles.length === workflowListed.length, '随包内置工作流文件数量与清单不一致');
  assert(workflowFiles.length === manifest.workflow?.fileCount, '随包内置工作流文件数量与 workflow 元数据不一致');
  const treeHash = createHash('sha256');
  for (const item of workflowFiles) {
    const entry = listed.get(`${lock.worker.builtinWorkflow.bundledAs}/${item.relativePath}`);
    assert(entry && entry.role === 'workflow', `内置工作流文件未列册：${item.relativePath}`);
    treeHash.update(`${item.relativePath}\0${entry.sha256}\n`);
  }
  assert(treeHash.digest('hex') === manifest.workflow?.treeSha256, '内置工作流目录摘要与清单不一致');
  const workflowSourceRoot = path.join(REPO_ROOT, ...lock.worker.builtinWorkflow.source.split('/'));
  const sourceWorkflowFiles = listFilesRecursive(workflowSourceRoot, { ignoreSegments: WORKFLOW_IGNORED_SEGMENTS });
  assert(sourceWorkflowFiles.length === workflowFiles.length, '随包内置工作流与当前源目录文件数量不一致（缓存过期）');
  for (const sourceItem of sourceWorkflowFiles) {
    const entry = listed.get(`${lock.worker.builtinWorkflow.bundledAs}/${sourceItem.relativePath}`);
    assert(entry, `当前内置工作流新增了未随包文件：${sourceItem.relativePath}`);
    assert(
      sha256File(sourceItem.fullPath) === entry.sha256,
      `随包内置工作流内容已过期：${sourceItem.relativePath}`
    );
  }

  // Cursor 资产：锁文件版本、必需文件、逐文件与已安装来源一致。
  const cursorPackages = [
    { spec: lock.cursor.sdk, root: path.join(REPO_ROOT, 'node_modules', '@cursor', 'sdk') },
    { spec: lock.cursor.platform, root: path.join(REPO_ROOT, 'node_modules', '@cursor', 'sdk-win32-x64') },
    ...lock.cursor.dependencies.map((spec) => ({
      spec,
      root: dependencyRoots.get(spec.name),
    })),
  ];
  for (const { spec, root } of cursorPackages) {
    const destRoot = path.join(bundleDir, ...spec.bundledAs.split('/'));
    assert(existsSync(path.join(destRoot, 'package.json')), `随包 Cursor 资产缺少 package.json：${spec.bundledAs}`);
    const stagedPkg = JSON.parse(readFileSync(path.join(destRoot, 'package.json'), 'utf8'));
    assert(stagedPkg.name === spec.name, `随包 Cursor 资产包名不一致：${spec.bundledAs}`);
    assert(stagedPkg.version === spec.version, `随包 Cursor 资产版本不一致：${spec.name}`);
    const expectedFiles = collectPackageIncludeFiles(root, spec.include);
    const stagedFiles = listFilesRecursive(destRoot);
    assert(
      stagedFiles.length === expectedFiles.length,
      `随包 Cursor 资产文件数异常：${spec.name}（期望 ${expectedFiles.length}，实际 ${stagedFiles.length}）`
    );
    for (const expected of expectedFiles) {
      const stagedEntry = listed.get(`${spec.bundledAs}/${expected.relativePath}`);
      assert(stagedEntry, `随包 Cursor 资产缺少文件：${spec.bundledAs}/${expected.relativePath}`);
      assert(
        stagedEntry.sha256 === sha256File(expected.fullPath),
        `随包 Cursor 资产与已安装来源不一致（缓存过期）：${spec.bundledAs}/${expected.relativePath}`
      );
    }
    for (const required of spec.requiredFiles ?? []) {
      assert(
        existsSync(path.join(destRoot, ...required.split('/'))),
        `随包 Cursor 资产缺少必需运行文件：${spec.bundledAs}/${required}`
      );
    }
  }
  assert(
    existsSync(path.join(bundleDir, ...lock.cursor.sdk.bundledAs.split('/'), ...lock.cursor.sdk.entry.split('/'))),
    '随包 Cursor SDK 缺少 ESM 入口'
  );

  // 只允许已声明的角色值，防止清单角色漂移。
  const allowedRoles = new Set(['node', 'worker', 'workflow', 'cursor-platform', 'cursor-sdk', 'cursor-dependency', 'license']);
  for (const entry of manifest.files) {
    assert(allowedRoles.has(entry.role), `随包清单出现未定义角色：${entry.path} (${entry.role})`);
  }

  return {
    manifest,
    manifestSha256,
    fileCount: manifest.files.length,
    totalBytes: manifest.files.reduce((sum, item) => sum + item.size, 0),
  };
}

/** 构造清空 PATH 的最小环境：不继承系统 Node、NBOT_* 或 Node 加载注入变量。 */
function sanitizedEnv(extra) {
  const preserved = [
    'SystemRoot',
    'SYSTEMROOT',
    'WINDIR',
    'SystemDrive',
    'ComSpec',
    'TEMP',
    'TMP',
    'USERPROFILE',
    'HOMEDRIVE',
    'HOMEPATH',
    'APPDATA',
    'LOCALAPPDATA',
    'PROGRAMDATA',
    'OS',
    'PROCESSOR_ARCHITECTURE',
    'NUMBER_OF_PROCESSORS',
  ];
  const env = {};
  for (const key of preserved) {
    const value = process.env[key];
    if (typeof value === 'string' && value.length > 0) env[key] = value;
  }
  return { ...env, ...extra };
}

function parseLastJsonLine(text) {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      return JSON.parse(lines[i]);
    } catch {
      // 继续向前寻找最后一条 JSON 输出
    }
  }
  return null;
}

/** 读取 Cursor 子进程 initialize 应答；返回 { ready, version, raw } 或超时失败。 */
function probeCursorSubEntry(nodeExe, workerEntry, env, cwd, timeoutMs = 25000) {
  return new Promise((resolve, reject) => {
    const child = spawn(nodeExe, [workerEntry, '--nbot-cursor-sdk-worker'], {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (handler, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.stdin.end();
      } catch {
        // 子进程可能已退出
      }
      const finalize = () => {
        try {
          child.kill();
        } catch {
          // 尽力回收
        }
        handler(value);
      };
      if (child.exitCode !== null) {
        finalize();
        return;
      }
      // 等待子进程真正退出后再清理隔离目录（Windows 上进程仍存活会锁住 cwd）。
      const exitTimer = setTimeout(finalize, 2000);
      child.once('exit', () => {
        clearTimeout(exitTimer);
        finalize();
      });
    };
    const timer = setTimeout(() => {
      finish(reject, new Error(`Cursor 子入口 initialize 超时（stderr=${stderr.slice(0, 400)}）`));
    }, timeoutMs);
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`无法启动 Cursor 子入口：${error.message}`));
    });
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 4096) stderr += chunk.toString('utf8');
    });
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
      const line = stdout.split(/\r?\n/).find((item) => item.trim().startsWith('{'));
      if (!line) return;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        return;
      }
      if (message.id === 1 && message.result) {
        finish(resolve, {
          ready: message.result.ready === true,
          version: typeof message.result.version === 'string' ? message.result.version : null,
          reason: typeof message.result.reason === 'string' ? message.result.reason : undefined,
          stderr: stderr.slice(0, 400),
        });
      } else if (message.id === 1 && message.error) {
        finish(resolve, { ready: false, version: null, reason: String(message.error.message ?? 'initialize error') });
      }
    });
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { client: 'verify-worker-bundle', protocolVersion: 1 } })}\n`
    );
  });
}

/** 将 Windows 绝对路径转为逐字（`\\?\`）写法，用于复现 V5-WIN-01 发布版资源目录形态。 */
function toWindowsVerbatimPath(targetPath) {
  const resolved = path.resolve(targetPath);
  if (resolved.startsWith('\\\\?\\') || resolved.startsWith('\\\\.\\')) return resolved;
  if (resolved.startsWith('\\\\')) return `\\\\?\\UNC\\${resolved.slice(2)}`;
  return `\\\\?\\${resolved}`;
}

/** 关闭 stdin 后等待子进程自行退出的宽限（毫秒）；宽限到期仍未退出则强制结束并回收进程树。 */
const PROBE_STOP_GRACE_MS = 1500;
/** 强制结束或子进程退出后等待 close（stdio 全部关闭）的上限（毫秒），避免管道被占用时自检永久挂住。 */
const PROBE_FORCE_CLOSE_TIMEOUT_MS = 3000;

/** 判断给定 PID 的进程是否仍存活（仅用于探针负例核对子进程是否真正回收）。 */
function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM 表示进程存在但当前无权限操作；其余（如 ESRCH）视为已退出。
    return error?.code === 'EPERM';
  }
}

/**
 * 回归 V5-WIN-01：以给定入口路径直接拉起随包 Worker（设备票模式），验证其进入 main() 并发出
 * `ticket.request`。修复前 Windows 逐字路径会与 `import.meta.url` 比较不相等而静默 exit 0。
 * 只在本机隔离环境运行，不请求真实中枢。
 *
 * M3-ENG-08：超时或收到 ticket.request 后只关闭 stdin 进入宽限回收；宽限到期仍未退出则强制结束
 * （Windows 以 `taskkill /T /F` 回收整棵进程树），并始终等子进程 `close`（全部 stdio 关闭）或
 * 有界超时后才结算，绝不提前清除回收定时器，避免留下孤儿进程或未关闭管道阻塞自检与临时目录清理。
 */
function probeDeviceTicketRequest(nodeExe, workerEntry, env, cwd, timeoutMs = 15000) {
  return new Promise((resolve) => {
    const child = spawn(nodeExe, [workerEntry], {
      cwd,
      env: {
        ...env,
        NBOT_WORKER_AUTH_MODE: 'device-ticket',
        NBOT_HUB_WS_URL: 'ws://127.0.0.1:9/ws/worker',
        NBOT_WORKER_INSTALL_ID: randomUUID(),
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const pid = child.pid;
    let stdout = '';
    let stderr = '';
    let requested = false;
    let settled = false;
    let exited = false;
    let closed = false;
    let exitCode = null;
    let exitSignal = null;
    let timedOut = false;
    let forcedKill = false;
    let stopReason = null;
    let timeoutTimer = null;
    let graceTimer = null;
    let boundTimer = null;

    const settle = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      clearTimeout(graceTimer);
      clearTimeout(boundTimer);
      resolve({
        requested,
        exitCode,
        signal: exitSignal,
        timedOut,
        forcedKill,
        closed,
        stillRunning: !exited,
        pid,
        stdout: stdout.slice(0, 500),
        stderr: stderr.slice(0, 800),
      });
    };

    // 宽限到期仍未退出：强制结束并回收整棵进程树；之后仍等 close，或有界超时后收尾。
    const forceStopChild = () => {
      if (exited || forcedKill) return;
      forcedKill = true;
      if (process.platform === 'win32' && Number.isInteger(pid) && pid > 0) {
        // Windows 普通 child.kill 只作用于直接子进程，无法保证回收整棵进程树。
        try {
          spawnSync(
            path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe'),
            ['/PID', String(pid), '/T', '/F'],
            { windowsHide: true, stdio: 'ignore', timeout: 10000 }
          );
        } catch {
          // taskkill 不可用时退回 child.kill
        }
      }
      try {
        child.kill('SIGKILL');
      } catch {
        // 子进程可能已退出
      }
      if (!boundTimer) {
        // 强制结束后仍以 close 为准；若管道被子孙进程占用导致 close 不来，有界结算避免挂死。
        boundTimer = setTimeout(() => {
          if (!closed && !exited) {
            try {
              child.kill('SIGKILL');
            } catch {
              // 尽力回收
            }
          }
          settle();
        }, PROBE_FORCE_CLOSE_TIMEOUT_MS);
      }
    };

    const stopChild = (reason) => {
      if (stopReason) return;
      stopReason = reason;
      clearTimeout(timeoutTimer);
      try {
        child.stdin.end();
      } catch {
        // 子进程可能已退出
      }
      if (!graceTimer) {
        // 宽限期内保留回收定时器；子进程真正退出（exit/close）前绝不撤销。
        graceTimer = setTimeout(() => {
          if (!exited) forceStopChild();
        }, PROBE_STOP_GRACE_MS);
      }
    };

    timeoutTimer = setTimeout(() => {
      timedOut = true;
      stopChild('timeout');
    }, timeoutMs);

    child.stdin.on('error', () => {
      // 子进程可能已退出，忽略关闭 stdin 时的 EPIPE。
    });
    child.on('error', (error) => {
      stderr += `spawn error: ${error.message}`;
      // 仅启动失败（没有 pid）时可直接结算；kill 失败等错误仍交由宽限/有界定时器收尾。
      if (!pid) {
        exited = true;
        settle();
      }
    });
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
      for (const line of stdout.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('{')) continue;
        try {
          const message = JSON.parse(trimmed);
          // 已超时后到达的迟到取票消息不改变失败结论。
          if (message?.type === 'ticket.request' && !timedOut && !stopReason) {
            requested = true;
            stopChild('ticket');
          }
        } catch {
          // 继续等待完整行
        }
      }
    });
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 4096) stderr += chunk.toString('utf8');
    });
    child.on('exit', (code, signal) => {
      exited = true;
      exitCode = code;
      exitSignal = signal;
      clearTimeout(graceTimer);
      if (!closed && !boundTimer) {
        // 子进程已退出但 stdio 可能被子孙进程占用；有界收尾，避免永久等待 close。
        boundTimer = setTimeout(settle, PROBE_FORCE_CLOSE_TIMEOUT_MS);
      }
    });
    child.on('close', (code, signal) => {
      closed = true;
      exited = true;
      if (exitCode === null && typeof code === 'number') exitCode = code;
      if (!exitSignal && signal) exitSignal = signal;
      settle();
    });
  });
}

/** 将随包资源复制到仓库外临时目录，验证自包含运行不依赖系统 Node 或仓库源码。 */
async function runSelfTest(bundleDir, manifest, lock) {
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'nbot-bundle-selftest-'));
  try {
    const resourcesRoot = path.join(tempRoot, 'resources');
    const workerDest = path.join(resourcesRoot, 'worker');
    cpSync(path.join(bundleDir, 'worker'), workerDest, { recursive: true });
    mkdirSync(path.join(tempRoot, 'empty-path'), { recursive: true });
    mkdirSync(path.join(tempRoot, 'home'), { recursive: true });
    mkdirSync(path.join(tempRoot, 'cwd'), { recursive: true });
    const env = sanitizedEnv({
      PATH: path.join(tempRoot, 'empty-path'),
      NBOT_HOME: path.join(tempRoot, 'home'),
    });
    const nodeExe = path.join(workerDest, 'node.exe');
    const workerEntry = path.join(workerDest, 'worker.mjs');
    const cwd = path.join(tempRoot, 'cwd');

    // 证明清空 PATH 后系统 Node 不可达（避免“其实偷偷用了系统 Node”的假阳性）。
    const systemNodeProbe = spawnSync('node', ['--version'], { env, cwd, encoding: 'utf8', windowsHide: true });
    assert(
      Boolean(systemNodeProbe.error) || systemNodeProbe.status !== 0,
      '隔离环境中仍能通过 PATH 找到系统 Node，无法证明自包含运行'
    );

    const version = execFileSync(nodeExe, ['--version'], { env, cwd, encoding: 'utf8', windowsHide: true }).trim();
    assert(version === `v${lock.node.version}`, `随包 Node 版本不符：期望 v${lock.node.version}，实际 ${version}`);
    const arch = execFileSync(nodeExe, ['-p', "process.platform + ' ' + process.arch"], {
      env,
      cwd,
      encoding: 'utf8',
      windowsHide: true,
    }).trim();
    assert(arch === `${lock.node.platform} ${lock.node.arch}`, `随包 Node 平台/架构不符：${arch}`);

    const selfCheckRaw = execFileSync(nodeExe, [workerEntry, lock.worker.subModes.selfCheck], {
      env,
      cwd,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 30000,
      maxBuffer: 4 * 1024 * 1024,
    });
    const payload = parseLastJsonLine(selfCheckRaw);
    assert(payload && payload.ok === true, `随包 Worker 只读自检未通过：${selfCheckRaw.slice(0, 500)}`);
    assert(payload.bundled === true && payload.entry === 'worker/worker.mjs', '自检未在随包单文件入口执行');
    assert(payload.node?.version === `v${lock.node.version}`, '自检 Node 版本不符');
    assert(payload.sqlite?.ok === true, 'node:sqlite 不可用');
    assert(payload.claudeManifest?.modelCount === manifest.claudeManifest.modelCount, '自检读取的 Claude 清单模型数量不符');
    assert(payload.claudeManifest?.updatedAt === manifest.claudeManifest.updatedAt, '自检读取的 Claude 清单版本不符');
    assert(payload.workflow?.ok === true, `自检内置工作流读取失败：${payload.workflow?.reason ?? 'unknown'}`);
    assert(payload.workflow?.dir === lock.worker.builtinWorkflow.bundledAs, '自检内置工作流未按清单定址到随包目录');
    assert(payload.workflow?.agentsMdBytes > 0, '自检内置工作流入口内容为空');
    assert(payload.cursorSubMode === lock.worker.subModes.cursorSdkWorker, '自检回报的 Cursor 子模式不符');

    const cursor = await probeCursorSubEntry(nodeExe, workerEntry, env, cwd);
    assert(cursor.ready === true, `Cursor 固定子入口未就绪：${cursor.reason ?? 'unknown'}`);

    // V5-WIN-01：Windows 发布版 `resource_dir()` 为 `\\?\` 逐字路径；标准与逐字入口都必须进入 main()。
    if (process.platform === 'win32') {
      const standardProbe = await probeDeviceTicketRequest(nodeExe, workerEntry, env, cwd);
      assert(
        standardProbe.requested === true,
        `标准路径未进入 main() 并发出 ticket.request（exitCode=${standardProbe.exitCode}，stderr=${standardProbe.stderr}）`
      );
      const verbatimEntry = toWindowsVerbatimPath(workerEntry);
      const verbatimProbe = await probeDeviceTicketRequest(nodeExe, verbatimEntry, env, cwd);
      assert(
        verbatimProbe.requested === true,
        `Windows 逐字路径未进入 main() 并发出 ticket.request（entry=${verbatimEntry}，exitCode=${verbatimProbe.exitCode}，stderr=${verbatimProbe.stderr}）`
      );
      // 逐字入口下的只读自检同样须按清单定址内置工作流，证明 workflows 路径不依赖入口前缀。
      const verbatimSelfCheckRaw = execFileSync(
        nodeExe,
        [verbatimEntry, lock.worker.subModes.selfCheck],
        {
          env,
          cwd,
          encoding: 'utf8',
          windowsHide: true,
          timeout: 30000,
          maxBuffer: 4 * 1024 * 1024,
        }
      );
      const verbatimPayload = parseLastJsonLine(verbatimSelfCheckRaw);
      assert(
        verbatimPayload && verbatimPayload.ok === true && verbatimPayload.workflow?.ok === true,
        `Windows 逐字路径下随包自检/工作流定址失败：${verbatimSelfCheckRaw.slice(0, 500)}`
      );
      info(
        `Windows 逐字路径入口回归通过：标准与逐字入口均进入 main() 并发出 ticket.request；workflow=${verbatimPayload.workflow?.dir}`
      );
    }

    info(`自包含实测通过：node=${payload.node.version}/${payload.node.arch}，sqlite=ok，claudeModels=${payload.claudeManifest.modelCount}，workflow=${payload.workflow.dir}（${payload.workflow.skillCount} 技能，${payload.workflow.agentsMdBytes} 字节入口），cursor.ready=${cursor.ready}（version=${cursor.version ?? 'n/a'}）`);
    return { payload, cursor };
  } finally {
    rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

/** 硬链接克隆随包目录（文件内容独立替换时先断开链接，确保不触碰原始产物）。 */
function cloneWithHardlinks(sourceDir, destinationDir) {
  mkdirSync(destinationDir, { recursive: true });
  for (const item of listFilesRecursive(sourceDir)) {
    const target = path.join(destinationDir, ...item.relativePath.split('/'));
    mkdirSync(path.dirname(target), { recursive: true });
    try {
      linkSync(item.fullPath, target);
    } catch {
      cpSync(item.fullPath, target);
    }
  }
}

function replaceFileContent(filePath, content) {
  // 先删再做新文件，破坏硬链接，避免修改原始随包产物。
  rmSync(filePath, { force: true });
  writeFileSync(filePath, content);
}

/** 负例：拆掉或篡改组件后，校验必须失败并给出修复提示；缺工作流时随包运行也应明确报错而非回退。 */
async function runNegativeTests(bundleDir, context) {
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'nbot-bundle-negative-'));
  const results = [];
  let allPassed = true;
  try {
    const cases = [
      {
        name: 'missing-worker-entry',
        mutate(dir) {
          rmSync(path.join(dir, 'worker', 'worker.mjs'));
        },
        expect: /worker\/worker\.mjs|worker\.mjs/,
      },
      {
        name: 'tampered-worker-entry',
        mutate(dir) {
          const file = path.join(dir, 'worker', 'worker.mjs');
          const bytes = Buffer.from(readFileSync(file));
          bytes[bytes.length - 2] ^= 0x01;
          replaceFileContent(file, bytes);
        },
        expect: /worker\.mjs/,
      },
      {
        name: 'missing-manifest',
        mutate(dir) {
          rmSync(path.join(dir, 'worker', 'bundle-manifest.json'));
        },
        expect: /bundle-manifest\.json/,
      },
      {
        name: 'tampered-manifest',
        mutate(dir) {
          const file = path.join(dir, 'worker', 'bundle-manifest.json');
          const parsed = JSON.parse(readFileSync(file, 'utf8'));
          parsed.entry.sha256 = '0'.repeat(64);
          replaceFileContent(file, `${JSON.stringify(parsed, null, 2)}\n`);
        },
        expect: /worker\.mjs|清单/,
      },
      {
        name: 'missing-node-exe',
        mutate(dir) {
          rmSync(path.join(dir, 'worker', 'node.exe'));
        },
        expect: /node\.exe/,
      },
      {
        name: 'tampered-workflow-entry',
        mutate(dir) {
          const file = path.join(dir, 'worker', 'workflows', 'coding_flow', 'AGENTS.md');
          const bytes = Buffer.from(readFileSync(file));
          bytes[10] ^= 0x01;
          replaceFileContent(file, bytes);
        },
        expect: /AGENTS\.md|工作流/,
      },
      {
        name: 'tampered-cursor-asset',
        mutate(dir) {
          const file = path.join(
            dir,
            'worker',
            'node_modules',
            '@cursor',
            'sdk-win32-x64',
            'vendor',
            'tree-sitter',
            'index.js'
          );
          const bytes = Buffer.from(readFileSync(file));
          bytes[bytes.length - 2] ^= 0x01;
          replaceFileContent(file, bytes);
        },
        expect: /tree-sitter\/index\.js|Cursor/,
      },
    ];
    for (const testCase of cases) {
      const clone = path.join(tempRoot, testCase.name);
      cloneWithHardlinks(bundleDir, clone);
      testCase.mutate(clone);
      let caught = null;
      try {
        verifyStatic(clone, context);
      } catch (error) {
        caught = error;
      }
      const passed = Boolean(caught) && testCase.expect.test(caught.message) && caught.message.includes('请修复或重新安装 NBot 桌面端');
      results.push({ name: testCase.name, passed, message: caught ? caught.message : '校验意外通过' });
      if (!passed) allPassed = false;
    }

    // 运行时负例：隔离副本删除工作流入口后，随包 worker 只读自检必须失败并提示修复，绝不回退仓库目录。
    const runtimeClone = path.join(tempRoot, 'runtime-missing-workflow');
    cloneWithHardlinks(bundleDir, runtimeClone);
    rmSync(path.join(runtimeClone, 'worker', 'workflows', 'coding_flow', 'AGENTS.md'));
    mkdirSync(path.join(tempRoot, 'runtime-home'), { recursive: true });
    mkdirSync(path.join(tempRoot, 'runtime-cwd'), { recursive: true });
    mkdirSync(path.join(tempRoot, 'runtime-empty-path'), { recursive: true });
    const runtimeEnv = sanitizedEnv({
      PATH: path.join(tempRoot, 'runtime-empty-path'),
      NBOT_HOME: path.join(tempRoot, 'runtime-home'),
    });
    let runtimeCaught = null;
    try {
      execFileSync(path.join(runtimeClone, 'worker', 'node.exe'), [path.join(runtimeClone, 'worker', 'worker.mjs'), context.lock.worker.subModes.selfCheck], {
        env: runtimeEnv,
        cwd: path.join(tempRoot, 'runtime-cwd'),
        encoding: 'utf8',
        windowsHide: true,
        timeout: 30000,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      runtimeCaught = error;
    }
    const runtimeOutput = runtimeCaught
      ? `${runtimeCaught.stdout ?? ''}\n${runtimeCaught.stderr ?? ''}\n${runtimeCaught.message ?? ''}`
      : '';
    const runtimePassed =
      Boolean(runtimeCaught) && runtimeOutput.includes('请修复或重新安装 NBot 桌面端');
    results.push({
      name: 'runtime-missing-workflow',
      passed: runtimePassed,
      message: runtimePassed ? '随包运行明确报错并提示修复' : '删除工作流后未给出修复提示或意外成功',
    });
    if (!runtimePassed) allPassed = false;

    // 探针超时回收负例（M3-ENG-08）：真实 Windows Node 子进程忽略 stdin 结束且不输出 ticket.request，
    // 探针必须超时返回失败、宽限到期后强制回收进程树，并在返回后不再有存活子进程或未关闭管道。
    const hangDir = path.join(tempRoot, 'probe-timeout');
    mkdirSync(hangDir, { recursive: true });
    const hangFixture = path.join(hangDir, 'hang-child.mjs');
    const hangPidFile = path.join(hangDir, 'hang-child.pid');
    writeFileSync(
      hangFixture,
      [
        "import { writeFileSync } from 'node:fs';",
        'writeFileSync(process.env.NBOT_PROBE_FIXTURE_PID_FILE, String(process.pid));',
        '// 模拟启动卡住：持续保活并忽略 stdin 结束，也不输出 ticket.request。',
        'process.stdin.resume();',
        "process.stdin.on('end', () => {});",
        'setInterval(() => {}, 1000);',
        '',
      ].join('\n')
    );
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    let hangPid = null;
    let hangProbeResult = null;
    let hangProbeElapsedMs = 0;
    let stillRunningAfterGrace = null;
    try {
      const hangEnv = {
        ...runtimeEnv,
        NBOT_PROBE_FIXTURE_PID_FILE: hangPidFile,
      };
      const startedAt = Date.now();
      hangProbeResult = await probeDeviceTicketRequest(
        process.execPath,
        hangFixture,
        hangEnv,
        path.join(tempRoot, 'runtime-cwd'),
        500
      );
      hangProbeElapsedMs = Date.now() - startedAt;
      // 夹具启动后立即写入 PID；轮询等待文件落盘，避免启动较慢时误判为未启动。
      for (let i = 0; i < 40 && hangPid === null; i += 1) {
        if (existsSync(hangPidFile)) {
          const parsed = Number.parseInt(readFileSync(hangPidFile, 'utf8').trim(), 10);
          if (Number.isInteger(parsed) && parsed > 0) hangPid = parsed;
        }
        if (hangPid === null) await wait(50);
      }
      // 复现审查员的反向验证：探针返回后再等一个宽限 + 余量，确认没有残留存活子进程。
      await wait(PROBE_STOP_GRACE_MS + 300);
      stillRunningAfterGrace = hangPid === null ? null : isProcessAlive(hangPid);
      const bounded =
        hangProbeElapsedMs <= 500 + PROBE_STOP_GRACE_MS + PROBE_FORCE_CLOSE_TIMEOUT_MS + 1500;
      const probePassed =
        hangProbeResult?.requested === false &&
        hangProbeResult?.timedOut === true &&
        hangProbeResult?.forcedKill === true &&
        hangProbeResult?.closed === true &&
        hangProbeResult?.stillRunning === false &&
        stillRunningAfterGrace === false &&
        bounded;
      const summary = {
        requested: hangProbeResult?.requested ?? null,
        timedOut: hangProbeResult?.timedOut ?? null,
        exitCode: hangProbeResult?.exitCode ?? null,
        forcedKill: hangProbeResult?.forcedKill ?? null,
        closed: hangProbeResult?.closed ?? null,
        elapsedMs: hangProbeElapsedMs,
        stillRunningAfterGrace,
      };
      results.push({
        name: 'probe-timeout-reaps-child',
        passed: probePassed,
        message: probePassed
          ? `探针超时后已强制回收子进程（elapsedMs=${hangProbeElapsedMs}，stillRunningAfterGrace=false）`
          : `探针超时后未按预期失败或子进程未回收：${JSON.stringify(summary)}`,
      });
      if (!probePassed) allPassed = false;
    } finally {
      // 先红复现时旧探针不会回收子进程，这里兜底清理，避免残留进程锁住临时目录。
      if (hangPid !== null && isProcessAlive(hangPid)) {
        if (process.platform === 'win32') {
          spawnSync(
            path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe'),
            ['/PID', String(hangPid), '/T', '/F'],
            { windowsHide: true, stdio: 'ignore', timeout: 10000 }
          );
        }
        try {
          process.kill(hangPid, 'SIGKILL');
        } catch {
          // 进程可能已退出
        }
        for (let i = 0; i < 100 && isProcessAlive(hangPid); i += 1) {
          await wait(50);
        }
      }
    }
  } finally {
    rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
  for (const result of results) {
    info(`负例 ${result.passed ? '通过' : '失败'}：${result.name} — ${result.message}`);
  }
  return { allPassed, results };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(
      [
        '用法：node apps/desktop/scripts/verify-worker-bundle.mjs [--bundle-dir <dir>] [--cache-dir <dir>] [--self-test] [--negative-tests]',
        `默认随包目录：${DEFAULT_BUNDLE_DIR}`,
        '',
      ].join('\n')
    );
    return;
  }
  const context = { ...loadAndCheckLockContext(), cacheDir: options.cacheDir };
  info(`校验随包目录：${options.bundleDir}`);
  const staticResult = verifyStatic(options.bundleDir, context);
  info(
    `静态校验通过：${staticResult.fileCount} 个文件 / ${staticResult.totalBytes} 字节；manifest sha256=${staticResult.manifestSha256}；Node ${staticResult.manifest.node.version}；Claude 模型 ${staticResult.manifest.claudeManifest.modelCount} 个；工作流 ${staticResult.manifest.workflow.fileCount} 文件`
  );
  if (options.selfTest) {
    await runSelfTest(options.bundleDir, staticResult.manifest, context.lock);
  }
  if (options.negativeTests) {
    const negative = await runNegativeTests(options.bundleDir, context);
    assert(negative.allPassed, '存在未按预期失败的负例');
  }
  info('校验完成：全部通过');
}

main().catch((error) => {
  const detail = error instanceof Error ? error.message : String(error);
  console.error(`[verify-worker-bundle] 校验失败：${detail}`);
  if (process.env.NBOT_VERIFY_DEBUG === '1' && error instanceof Error && error.stack) {
    console.error(error.stack);
  }
  process.exit(1);
});
