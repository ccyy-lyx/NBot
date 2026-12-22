#!/usr/bin/env node
/**
 * 桌面端随包 Worker 资源准备脚本（事项 74 · M1/S5）
 * 职责：
 * 1. 按 `worker-bundle-lock.json` 校验并下载官方 Windows x64 便携 Node 24 归档（校验 SHASUMS256 摘要、归档/可执行文件/许可证摘要与版本）；
 * 2. 用 esbuild 把 `packages/worker/src/cli.ts` 打成单文件 ESM `worker/worker.mjs`（包含 @nbot/shared、ws、zod 等必需 JS，关闭拆包），
 *    内联 Claude manifest 构建数据，并把内置工作流解析改为按 `worker/bundle-manifest.json` 清单定址；
 * 3. 拷贝只读内置工作流目录、Cursor 可选 SDK/平台件与第三方许可证，生成逐文件摘要清单 `worker/bundle-manifest.json`；
 * 4. 输出到 `apps/desktop/src-tauri/dist/resources/`（Tauri `bundle.resources` 会映射到安装目录的 `worker/`），不向 Git 提交任何二进制。
 *
 * 约定：仅在 Windows x64 构建机运行；Node 24 归档默认缓存在系统临时目录，可用 NBOT_BUNDLE_CACHE_DIR 覆盖。
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  createReadStream,
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import { builtinModules } from 'node:module';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_DIR = path.resolve(SCRIPT_DIR, '..');
const REPO_ROOT = path.resolve(DESKTOP_DIR, '..', '..');
const LOCK_PATH = path.join(SCRIPT_DIR, 'worker-bundle-lock.json');
const PACKAGE_LOCK_PATH = path.join(REPO_ROOT, 'package-lock.json');
const DEFAULT_OUT_DIR = path.join(DESKTOP_DIR, 'src-tauri', 'dist', 'resources');
const DEFAULT_CACHE_DIR = process.env.NBOT_BUNDLE_CACHE_DIR?.trim()
  ? path.resolve(process.env.NBOT_BUNDLE_CACHE_DIR.trim())
  : path.join(os.tmpdir(), 'nbot-worker-bundle-cache');
const WORKFLOW_IGNORED_SEGMENTS = new Set(['.git', 'node_modules', '__pycache__', '.pytest_cache', '.DS_Store']);

/** 解析命令行参数：--out 指定资源根目录，--cache-dir 指定 Node 归档缓存目录。 */
function parseArgs(argv) {
  const options = { outDir: DEFAULT_OUT_DIR, cacheDir: DEFAULT_CACHE_DIR, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--out') {
      options.outDir = path.resolve(argv[++i] ?? '');
    } else if (arg === '--cache-dir') {
      options.cacheDir = path.resolve(argv[++i] ?? '');
    } else if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }
  if (!options.outDir || !options.cacheDir) throw new Error('--out 与 --cache-dir 必须提供有效路径');
  return options;
}

function log(line) {
  process.stdout.write(`[prepare-worker-bundle] ${line}\n`);
}

function sha256Buffer(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

/** 流式计算文件 SHA-256，避免把 90MB 的 node.exe 整块读入内存。 */
async function sha256File(filePath) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filePath)) hash.update(chunk);
  return hash.digest('hex');
}

function toPosixRelative(fromDir, target) {
  return path.relative(fromDir, target).split(path.sep).join('/');
}

function ensureDir(dir) {
  mkdirSync(dir, { recursive: true });
}

/** 下载官方归档到临时文件后原子改名；带超时，避免构建无限挂起。 */
async function downloadFile(url, destPath) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10 * 60 * 1000);
  try {
    const response = await fetch(url, { signal: controller.signal, redirect: 'follow' });
    if (!response.ok || !response.body) {
      throw new Error(`下载失败（HTTP ${response.status}）：${url}`);
    }
    const tempPath = `${destPath}.part-${process.pid}`;
    try {
      await pipeline(Readable.fromWeb(response.body), createWriteStream(tempPath));
      rmSync(destPath, { force: true });
      renameSync(tempPath, destPath);
    } finally {
      rmSync(tempPath, { force: true });
    }
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 加载锁文件、根锁与已安装依赖版本，校验所有固定来源与摘要。
 * 任何版本/完整性不一致立即中止，绝不带着未锁定的依赖打包。
 */
function loadLockContext() {
  const lock = JSON.parse(readFileSync(LOCK_PATH, 'utf8'));
  const packageLock = JSON.parse(readFileSync(PACKAGE_LOCK_PATH, 'utf8'));
  if (lock.schemaVersion !== 1) throw new Error(`不支持的 worker-bundle-lock schemaVersion：${lock.schemaVersion}`);
  const target = lock.target ?? {};
  if (target.platform !== 'win32' || target.arch !== 'x64') {
    throw new Error('worker-bundle-lock 仅允许 Windows x64 目标');
  }
  if (process.platform !== target.platform || process.arch !== target.arch) {
    throw new Error(`当前构建主机为 ${process.platform}-${process.arch}，随包锁要求 ${target.platform}-${target.arch}`);
  }
  const checkPackagePin = (name, expected) => {
    const lockEntry = packageLock.packages?.[`node_modules/${name}`];
    if (!lockEntry) throw new Error(`package-lock.json 缺少依赖：${name}`);
    if (lockEntry.version !== expected.version) {
      throw new Error(`${name} 版本不一致：锁文件 ${expected.version}，package-lock ${lockEntry.version}`);
    }
    if (expected.integrity && lockEntry.integrity !== expected.integrity) {
      throw new Error(`${name} integrity 与 package-lock 不一致`);
    }
    const installedPath = path.join(REPO_ROOT, 'node_modules', ...name.split('/'));
    const installedPkgPath = path.join(installedPath, 'package.json');
    if (!existsSync(installedPkgPath)) {
      throw new Error(`本机未安装 ${name}@${expected.version}，请先在仓库根执行 npm ci`);
    }
    const installedPkg = JSON.parse(readFileSync(installedPkgPath, 'utf8'));
    if (installedPkg.version !== expected.version) {
      throw new Error(`本机 ${name} 版本不一致：期望 ${expected.version}，实际 ${installedPkg.version}`);
    }
    return installedPath;
  };
  const builderDir = checkPackagePin(lock.builder.name, lock.builder);
  const cursorSdkDir = checkPackagePin(lock.cursor.sdk.name, lock.cursor.sdk);
  const cursorPlatformDir = checkPackagePin(lock.cursor.platform.name, lock.cursor.platform);
  const dependencyDirs = new Map();
  for (const dependency of lock.cursor.dependencies) {
    dependencyDirs.set(dependency.name, checkPackagePin(dependency.name, dependency));
  }
  return { lock, packageLock, builderDir, cursorSdkDir, cursorPlatformDir, dependencyDirs };
}

/** 校验官方归档与 SHASUMS256；缓存命中时仍需与锁文件摘要一致。 */
async function ensureNodeArchive(lock, cacheDir) {
  const node = lock.node;
  ensureDir(cacheDir);
  const archivePath = path.join(cacheDir, node.archive);
  const shasumsPath = path.join(cacheDir, `SHASUMS256-v${node.version}.txt`);
  const archiveValid = async () => {
    if (!existsSync(archivePath)) return false;
    const size = statSync(archivePath).size;
    if (size !== node.archiveSize) return false;
    return (await sha256File(archivePath)) === node.archiveSha256;
  };

  let archiveOk = await archiveValid();
  let shasumsVerified = false;
  const verifyShasumsText = (shasumsText) => {
    if (sha256Buffer(Buffer.from(shasumsText, 'utf8')) !== node.shasumsSha256) {
      throw new Error('SHASUMS256.txt 摘要与锁文件不一致，拒绝使用该官方校验清单');
    }
    const line = shasumsText
      .split(/\r?\n/)
      .map((item) => item.trim())
      .find((item) => item.endsWith(`*${node.archive}`) || item.endsWith(` ${node.archive}`));
    if (!line) throw new Error(`SHASUMS256.txt 缺少 ${node.archive} 条目`);
    if (line.split(/\s+/)[0]?.toLowerCase() !== node.archiveSha256) {
      throw new Error('SHASUMS256.txt 中的归档摘要与锁文件不一致');
    }
  };
  if (existsSync(shasumsPath)) {
    try {
      verifyShasumsText(readFileSync(shasumsPath, 'utf8'));
      shasumsVerified = true;
    } catch (error) {
      rmSync(shasumsPath, { force: true });
      log(`本地缓存的官方校验清单无效（${error.message}），将重新下载`);
    }
  }
  if (!shasumsVerified) {
    try {
      await downloadFile(node.shasumsUrl, shasumsPath);
      verifyShasumsText(readFileSync(shasumsPath, 'utf8'));
      shasumsVerified = true;
    } catch (error) {
      rmSync(shasumsPath, { force: true });
      if (!archiveOk) {
        throw new Error(`无法获取官方 SHASUMS256.txt 且本地无已校验归档：${error.message}`);
      }
      log(`警告：未能在线复核官方 SHASUMS256.txt（${error.message}）；继续按锁定官方摘要校验本地归档`);
    }
  }

  if (!archiveOk) {
    log(`下载便携 Node 归档：${node.archiveUrl}`);
    await downloadFile(node.archiveUrl, archivePath);
    archiveOk = await archiveValid();
    if (!archiveOk) {
      rmSync(archivePath, { force: true });
      throw new Error('下载的 Node 归档摘要或大小与锁文件不一致，已删除');
    }
  } else {
    log(`复用已校验的 Node 归档缓存：${node.archive}`);
  }
  return { archivePath, shasumsVerified };
}

/** 从官方归档提取 node.exe 与 LICENSE；执行文件逐项核对摘要、版本与架构。 */
async function ensureNodeBinary(lock, cacheDir, archivePath) {
  const node = lock.node;
  const extractDir = path.join(cacheDir, `node-v${node.version}-win-x64`);
  const extractedExe = path.join(extractDir, ...node.archiveExePath.split('/'));
  const extractedLicense = path.join(extractDir, ...node.archiveLicensePath.split('/'));
  const hashesMatch = async () => {
    if (!existsSync(extractedExe) || !existsSync(extractedLicense)) return false;
    if (statSync(extractedExe).size !== node.nodeExeSize) return false;
    if (statSync(extractedLicense).size !== node.licenseSize) return false;
    return (
      (await sha256File(extractedExe)) === node.nodeExeSha256 &&
      (await sha256File(extractedLicense)) === node.licenseSha256
    );
  };
  if (!(await hashesMatch())) {
    rmSync(extractDir, { recursive: true, force: true });
    ensureDir(extractDir);
    const systemRoot = process.env.SystemRoot || process.env.SYSTEMROOT || 'C:\\Windows';
    const winTar = path.join(systemRoot, 'System32', 'tar.exe');
    if (existsSync(winTar)) {
      execFileSync(
        winTar,
        ['-xf', archivePath, '-C', extractDir, node.archiveExePath, node.archiveLicensePath],
        { stdio: 'pipe' }
      );
    } else {
      // 兜底：用 PowerShell 解压整包到临时目录，再取出所需两文件。
      const pwshDir = path.join(cacheDir, `node-v${node.version}-win-x64-unzip`);
      rmSync(pwshDir, { recursive: true, force: true });
      mkdirSync(pwshDir, { recursive: true });
      execFileSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `Expand-Archive -LiteralPath '${archivePath.replace(/'/g, "''")}' -DestinationPath '${pwshDir.replace(/'/g, "''")}' -Force`,
        ],
        { stdio: 'pipe' }
      );
      const exeSource = path.join(pwshDir, ...node.archiveExePath.split('/'));
      const licenseSource = path.join(pwshDir, ...node.archiveLicensePath.split('/'));
      ensureDir(path.dirname(extractedExe));
      copyFileSync(exeSource, extractedExe);
      copyFileSync(licenseSource, extractedLicense);
    }
    if (!(await hashesMatch())) {
      throw new Error('提取的 node.exe 或许可证摘要/大小与锁文件不一致');
    }
  }
  // 版本与架构实测：防止归档内容与文件名不符。
  const versionOutput = execFileSync(extractedExe, ['--version'], { encoding: 'utf8' }).trim();
  if (versionOutput !== `v${node.version}`) {
    throw new Error(`随包 Node 版本不符：期望 v${node.version}，实际 ${versionOutput}`);
  }
  const platformOutput = execFileSync(
    extractedExe,
    ['-p', "process.platform + ' ' + process.arch"],
    { encoding: 'utf8' }
  ).trim();
  if (platformOutput !== `${node.platform} ${node.arch}`) {
    throw new Error(`随包 Node 平台/架构不符：期望 ${node.platform} ${node.arch}，实际 ${platformOutput}`);
  }
  return { exePath: extractedExe, licensePath: extractedLicense, versionOutput };
}

/**
 * esbuild 插件：把 `workflowEngine.ts` 的 `resolveBuiltinCodingFlowDir` 改为调用 `workflowBundle.ts` 的随包清单解析。
 * 原因：本切片文件预算不含 `workflowEngine.ts`；随包单文件 worker.mjs 里 `import.meta.url` 指向安装目录，
 * 原仓相对候选不存在。插件在发现函数签名漂移时会直接失败，拒绝生成缺工作流的包。
 */
function bundledWorkflowResolverPlugin() {
  const targetPath = path.resolve(REPO_ROOT, 'packages/worker/src/workflowEngine.ts');
  return {
    name: 'nbot-bundled-workflow-resolver',
    setup(build) {
      build.onLoad({ filter: /workflowEngine\.ts$/ }, (args) => {
        if (path.resolve(args.path).toLowerCase() !== targetPath.toLowerCase()) return null;
        const source = readFileSync(args.path, 'utf8');
        const fnPattern =
          /\/\*\* 定位随仓打包的只读 builtin-coding-flow 目录 \*\/\r?\nexport function resolveBuiltinCodingFlowDir\(\): string \{[\s\S]*?\r?\n\}/;
        const matches = source.match(new RegExp(fnPattern.source, 'g')) ?? [];
        if (matches.length !== 1) {
          throw new Error(
            `workflowEngine.ts 中未能唯一定位 resolveBuiltinCodingFlowDir（命中 ${matches.length} 次），拒绝生成不完整的随包 bundle`
          );
        }
        const replaced = source.replace(
          fnPattern,
          `/** 随包单文件态：按 worker/bundle-manifest.json 清单定址只读内置工作流；开发态沿用随仓候选。 */\nexport function resolveBuiltinCodingFlowDir(): string {\n  return __nbotResolveBundledCodingFlowDir();\n}`
        );
        const contents = `import { resolveBundledCodingFlowDir as __nbotResolveBundledCodingFlowDir } from './runtime/workflowBundle.js';\n${replaced}`;
        return { contents, loader: 'ts', resolveDir: path.dirname(args.path) };
      });
    },
  };
}

/** 递归列出目录下的普通文件（拒绝符号链接），按相对路径排序保证输出稳定。 */
function listFilesRecursive(rootDir, options = {}) {
  const ignoreSegments = options.ignoreSegments ?? new Set();
  const results = [];
  const walk = (dir) => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (ignoreSegments.has(entry.name)) continue;
      const fullPath = path.join(dir, entry.name);
      const stat = lstatSync(fullPath);
      if (stat.isSymbolicLink()) throw new Error(`拒绝随包符号链接：${toPosixRelative(rootDir, fullPath)}`);
      if (stat.isDirectory()) {
        walk(fullPath);
      } else if (stat.isFile()) {
        results.push({ fullPath, relativePath: toPosixRelative(rootDir, fullPath) });
      }
    }
  };
  walk(rootDir);
  return results.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
}

/** 按 include 规则展开某个 npm 包内需要随包的文件：目录全量、单文件、或 `**\/*.js` 匹配。 */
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
    if (!existsSync(candidate)) {
      throw new Error(`随包资产规则引用不存在的文件/目录：${entry}`);
    }
    const stat = lstatSync(candidate);
    if (stat.isSymbolicLink()) throw new Error(`拒绝随包符号链接：${entry}`);
    if (stat.isDirectory()) {
      for (const item of listFilesRecursive(candidate)) {
        const rel = toPosixRelative(packageRoot, item.fullPath);
        collected.set(rel, item.fullPath);
      }
    } else if (stat.isFile()) {
      collected.set(toPosixRelative(packageRoot, candidate), candidate);
    }
  }
  return [...collected.entries()]
    .map(([relativePath, fullPath]) => ({ relativePath, fullPath }))
    .sort((a, b) => a.relativePath.localeCompare(b.relativePath));
}

/** 写出一份带排序的说明性 JSON，避免键顺序漂移。 */
function stringifyStable(value, indent = 2) {
  return `${JSON.stringify(value, null, indent)}\n`;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(
      [
        '用法：node apps/desktop/scripts/prepare-worker-bundle.mjs [--out <dir>] [--cache-dir <dir>]',
        `默认输出：${DEFAULT_OUT_DIR}`,
        `默认缓存：${DEFAULT_CACHE_DIR}`,
        '',
      ].join('\n')
    );
    return;
  }
  // 本脚本只负责 Windows x64 随包资源；其它平台由 Tauri/Cargo 配置拒绝，避免产出假阳性结果。
  const { lock, builderDir, cursorSdkDir, cursorPlatformDir, dependencyDirs } = loadLockContext();
  const esbuild = await import('esbuild');
  const installedEsbuild = JSON.parse(readFileSync(path.join(builderDir, 'package.json'), 'utf8'));
  if (installedEsbuild.version !== lock.builder.version) {
    throw new Error(`esbuild 版本不一致：锁文件 ${lock.builder.version}，实际 ${installedEsbuild.version}`);
  }

  const { archivePath, shasumsVerified } = await ensureNodeArchive(lock, options.cacheDir);
  const nodeBinary = await ensureNodeBinary(lock, options.cacheDir, archivePath);
  log(`Node ${lock.node.version} (${lock.node.arch}) 来源与摘要校验通过；SHASUMS 在线复核=${shasumsVerified ? '是' : '否'}`);

  const outDir = options.outDir;
  rmSync(outDir, { recursive: true, force: true });
  ensureDir(outDir);

  try {
    const workerDir = path.join(outDir, 'worker');
    ensureDir(path.join(workerDir, 'workflows', 'coding_flow'));
    ensureDir(path.join(workerDir, 'licenses'));

    // 1. 拷贝便携 Node 与许可证。
    const nodeDest = path.join(workerDir, 'node.exe');
    copyFileSync(nodeBinary.exePath, nodeDest);
    const nodeLicenseDest = path.join(workerDir, 'licenses', 'node-LICENSE.txt');
    copyFileSync(nodeBinary.licensePath, nodeLicenseDest);

    // 2. 构建单文件 ESM worker.mjs：内联 Claude 清单、注入随包工作流解析。
    const manifestSourcePath = path.join(REPO_ROOT, ...lock.worker.claudeManifest.source.split('/'));
    const manifestText = readFileSync(manifestSourcePath, 'utf8');
    const manifestParsed = JSON.parse(manifestText);
    if (!Array.isArray(manifestParsed.models) || manifestParsed.models.length === 0) {
      throw new Error('claudeManifest.json 未包含有效 models 列表');
    }
    const claudeManifestSha256 = sha256Buffer(Buffer.from(manifestText, 'utf8'));
    const workerOutfile = path.join(workerDir, 'worker.mjs');
    const entryPath = path.join(REPO_ROOT, ...lock.worker.entrySource.split('/'));
    const buildResult = await esbuild.build({
      entryPoints: [entryPath],
      outfile: workerOutfile,
      absWorkingDir: REPO_ROOT,
      bundle: true,
      splitting: false,
      format: 'esm',
      platform: 'node',
      target: ['node24'],
      write: true,
      metafile: true,
      charset: 'utf8',
      logLevel: 'warning',
      alias: {
        '@nbot/shared': path.join(REPO_ROOT, 'packages', 'shared', 'src', 'index.ts'),
      },
      external: lock.worker.allowedRuntimeImports.filter((item) => item !== 'node:*'),
      define: {
        __NBOT_BUNDLED_CLAUDE_MANIFEST__: JSON.stringify(manifestText),
        // 固定 ws 走纯 JS 路径：可选原生加速模块不属于随包资产，禁止从外部 node_modules 探测加载。
        'process.env.WS_NO_BUFFER_UTIL': '"1"',
        'process.env.WS_NO_UTF_8_VALIDATE': '"1"',
      },
      banner: {
        // ws 等 CommonJS 依赖在 ESM 单文件中通过 require() 取内置模块；用 createRequire 按随包入口定址，
        // 让 esbuild 生成的 __require 走真实 Node require，避免动态 require 抛错或误读仓库 node_modules。
        js: [
          '// NBot bundled worker entry (generated by apps/desktop/scripts/prepare-worker-bundle.mjs). Do not edit.',
          "import { createRequire as __nbotCreateRequire } from 'node:module';",
          'const require = __nbotCreateRequire(import.meta.url);',
        ].join('\n'),
      },
      plugins: [bundledWorkflowResolverPlugin()],
    });
    const outputFiles = Object.keys(buildResult.metafile.outputs);
    if (outputFiles.length !== 1) {
      throw new Error(`worker.mjs 必须为单文件输出（关闭拆包），实际输出：${outputFiles.join(', ')}`);
    }
    const outputMeta = buildResult.metafile.outputs[outputFiles[0]];
    const externalImports = [...new Set(outputMeta.imports.filter((item) => item.external).map((item) => item.path))].sort();
    const builtinNames = new Set(builtinModules.map((name) => name.replace(/^node:/, '')));
    for (const specifier of externalImports) {
      const isNodeBuiltin = specifier.startsWith('node:') || builtinNames.has(specifier);
      const isAllowedAsset = lock.worker.allowedRuntimeImports.includes(specifier);
      if (!isNodeBuiltin && !isAllowedAsset) {
        throw new Error(`worker.mjs 出现未列册的外部依赖：${specifier}`);
      }
    }
    const inputs = Object.keys(buildResult.metafile.inputs)
      .map((item) => item.replace(/\\/g, '/'))
      .sort();
    const allowedInputPrefixes = [
      'packages/worker/src/',
      'packages/shared/src/',
      'node_modules/ws/',
      'node_modules/zod/',
    ];
    for (const input of inputs) {
      if (input.includes('node_modules/@cursor/sdk')) {
        throw new Error('Cursor SDK 不应被静态打入 worker.mjs，必须作为随包资产运行时加载');
      }
      if (!allowedInputPrefixes.some((prefix) => input.startsWith(prefix))) {
        throw new Error(`worker.mjs 打包了未列册的源码依赖：${input}`);
      }
    }
    const workerStat = statSync(workerOutfile);
    const workerSha256 = await sha256File(workerOutfile);

    // 3. 拷贝只读内置工作流目录（保留目录语义与相对路径）。
    const workflowSourceDir = path.join(REPO_ROOT, ...lock.worker.builtinWorkflow.source.split('/'));
    const workflowTargetDir = path.join(workerDir, 'workflows', 'coding_flow');
    const workflowFiles = listFilesRecursive(workflowSourceDir, { ignoreSegments: WORKFLOW_IGNORED_SEGMENTS });
    if (workflowFiles.length === 0) throw new Error('内置工作流目录为空，拒绝生成缺少工作流的随包资源');
    const workflowTree = createHash('sha256');
    for (const item of workflowFiles) {
      const target = path.join(workflowTargetDir, ...item.relativePath.split('/'));
      ensureDir(path.dirname(target));
      copyFileSync(item.fullPath, target);
      const itemSha = await sha256File(target);
      workflowTree.update(`${item.relativePath}\0${itemSha}\n`);
    }
    const workflowTreeSha256 = workflowTree.digest('hex');

    // 4. 拷贝 Cursor 可选 SDK、平台件与运行时依赖（显式资产清单固定到锁文件版本）。
    const copyPackage = async (packageRoot, spec, destRoot) => {
      const files = collectPackageIncludeFiles(packageRoot, spec.include);
      if (files.length === 0) throw new Error(`${spec.name} 没有可随包的文件`);
      for (const required of spec.requiredFiles ?? []) {
        if (!files.some((item) => item.relativePath === required)) {
          throw new Error(`${spec.name} 缺少必需资产：${required}`);
        }
      }
      for (const item of files) {
        const target = path.join(destRoot, ...item.relativePath.split('/'));
        ensureDir(path.dirname(target));
        copyFileSync(item.fullPath, target);
      }
      return files.length;
    };
    const cursorSdkDest = path.join(workerDir, 'node_modules', '@cursor', 'sdk');
    const cursorPlatformDest = path.join(workerDir, 'node_modules', '@cursor', 'sdk-win32-x64');
    const cursorSdkFileCount = await copyPackage(cursorSdkDir, lock.cursor.sdk, cursorSdkDest);
    const cursorPlatformFileCount = await copyPackage(cursorPlatformDir, lock.cursor.platform, cursorPlatformDest);
    const dependencyCounts = {};
    for (const dependency of lock.cursor.dependencies) {
      const sourceRoot = dependencyDirs.get(dependency.name);
      const destRoot = path.join(workerDir, 'node_modules', ...dependency.name.split('/'));
      dependencyCounts[dependency.name] = await copyPackage(sourceRoot, dependency, destRoot);
    }

    // 5. 第三方许可证文件（Node、Cursor SDK、zod）。
    const cursorLicenseSource = path.join(cursorSdkDir, 'LICENSE.md');
    const cursorLicenseDest = path.join(workerDir, ...lock.cursor.sdk.licenseBundledAs.replace(/^worker\//, '').split('/'));
    copyFileSync(cursorLicenseSource, cursorLicenseDest);
    const zodSpec = lock.cursor.dependencies.find((item) => item.name === 'zod');
    if (!zodSpec) throw new Error('锁文件未固定 zod 依赖');
    const zodLicenseSource = path.join(dependencyDirs.get('zod'), 'LICENSE');
    const zodLicenseDest = path.join(workerDir, ...zodSpec.licenseBundledAs.replace(/^worker\//, '').split('/'));
    copyFileSync(zodLicenseSource, zodLicenseDest);

    // 6. 生成逐文件清单：所有随包文件都必须按相对路径与摘要列册，供 Rust/校验脚本核对。
    const manifestFiles = [];
    for (const item of listFilesRecursive(workerDir)) {
      const bundlePath = `worker/${item.relativePath}`;
      if (bundlePath === 'worker/bundle-manifest.json') continue;
      const stat = statSync(item.fullPath);
      const role = (() => {
        if (bundlePath === 'worker/node.exe') return 'node';
        if (bundlePath === 'worker/worker.mjs') return 'worker';
        if (bundlePath.startsWith('worker/workflows/')) return 'workflow';
        if (bundlePath.startsWith('worker/node_modules/@cursor/sdk-win32-x64/')) return 'cursor-platform';
        if (bundlePath.startsWith('worker/node_modules/@cursor/sdk/')) return 'cursor-sdk';
        if (bundlePath.startsWith('worker/node_modules/zod/')) return 'cursor-dependency';
        if (bundlePath.startsWith('worker/licenses/')) return 'license';
        return 'asset';
      })();
      manifestFiles.push({
        path: bundlePath,
        role,
        size: stat.size,
        sha256: await sha256File(item.fullPath),
      });
    }
    manifestFiles.sort((a, b) => a.path.localeCompare(b.path));
    const findFile = (bundlePath) => manifestFiles.find((item) => item.path === bundlePath);
    const nodeEntry = findFile(lock.node.bundledExeAs);
    const workerEntry = findFile(lock.worker.output);
    if (!nodeEntry || !workerEntry) throw new Error('生成的随包清单缺少 node.exe 或 worker.mjs');
    if (nodeEntry.sha256 !== lock.node.nodeExeSha256 || nodeEntry.size !== lock.node.nodeExeSize) {
      throw new Error('随包 node.exe 与锁文件摘要不一致');
    }
    const licenseSummary = [
      { name: 'Node.js', path: lock.node.bundledLicenseAs },
      { name: lock.cursor.sdk.name, path: lock.cursor.sdk.licenseBundledAs },
      { name: zodSpec.name, path: zodSpec.licenseBundledAs },
    ].map((item) => {
      const file = findFile(item.path);
      if (!file) throw new Error(`随包许可证缺失：${item.path}`);
      return { ...item, sha256: file.sha256, size: file.size };
    });

    const manifest = {
      schemaVersion: 1,
      generatedBy: 'apps/desktop/scripts/prepare-worker-bundle.mjs',
      target: lock.target,
      node: {
        path: lock.node.bundledExeAs,
        version: lock.node.version,
        runtime: lock.node.runtime,
        sha256: nodeEntry.sha256,
        size: nodeEntry.size,
        source: {
          archiveUrl: lock.node.archiveUrl,
          shasumsUrl: lock.node.shasumsUrl,
          shasumsSha256: lock.node.shasumsSha256,
          archiveSha256: lock.node.archiveSha256,
          shasumsVerified,
        },
      },
      entry: {
        path: lock.worker.output,
        format: lock.worker.format,
        target: lock.worker.target,
        sha256: workerEntry.sha256,
        size: workerEntry.size,
        subModes: lock.worker.subModes,
      },
      claudeManifest: {
        inline: true,
        source: lock.worker.claudeManifest.source,
        sha256: claudeManifestSha256,
        version: manifestParsed.version,
        updatedAt: manifestParsed.updatedAt,
        modelCount: manifestParsed.models.length,
      },
      workflow: {
        path: lock.worker.builtinWorkflow.bundledAs,
        source: lock.worker.builtinWorkflow.source,
        fileCount: workflowFiles.length,
        treeSha256: workflowTreeSha256,
      },
      cursor: {
        sdk: {
          name: lock.cursor.sdk.name,
          version: lock.cursor.sdk.version,
          bundledAs: lock.cursor.sdk.bundledAs,
          entry: lock.cursor.sdk.entry,
          fileCount: cursorSdkFileCount,
        },
        platform: {
          name: lock.cursor.platform.name,
          version: lock.cursor.platform.version,
          bundledAs: lock.cursor.platform.bundledAs,
          fileCount: cursorPlatformFileCount,
        },
        dependencies: lock.cursor.dependencies.map((dependency) => ({
          name: dependency.name,
          version: dependency.version,
          bundledAs: dependency.bundledAs,
          fileCount: dependencyCounts[dependency.name],
        })),
      },
      bundler: {
        name: lock.builder.name,
        version: lock.builder.version,
        singleFile: true,
        bundledModules: lock.worker.bundledModules,
        externalImports,
        inputCounts: {
          worker: inputs.filter((item) => item.startsWith('packages/worker/src/')).length,
          shared: inputs.filter((item) => item.startsWith('packages/shared/src/')).length,
          ws: inputs.filter((item) => item.startsWith('node_modules/ws/')).length,
          zod: inputs.filter((item) => item.startsWith('node_modules/zod/')).length,
        },
      },
      licenses: licenseSummary,
      files: manifestFiles,
    };
    const manifestPath = path.join(workerDir, 'bundle-manifest.json');
    writeFileSync(manifestPath, stringifyStable(manifest));
    const bundleManifestSha256 = await sha256File(manifestPath);

    log(`worker.mjs 构建完成：${workerStat.size} 字节，sha256=${workerSha256}`);
    log(`内置工作流：${workflowFiles.length} 个文件，treeSha256=${workflowTreeSha256}`);
    log(
      `Cursor 资产：sdk=${cursorSdkFileCount} 文件，platform=${cursorPlatformFileCount} 文件，` +
        `dependencies=${JSON.stringify(dependencyCounts)}`
    );
    log(`随包清单：${manifestFiles.length} 个文件，manifest sha256=${bundleManifestSha256}`);
    log(`输出目录：${outDir}`);
  } catch (error) {
    rmSync(outDir, { recursive: true, force: true });
    throw error;
  }
}

main().catch((error) => {
  console.error(`[prepare-worker-bundle] 失败：${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
