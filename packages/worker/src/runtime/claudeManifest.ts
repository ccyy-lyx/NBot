/**
 * Claude 模型能力清单（packages/worker）
 * 职责：打包 T3 Code 的 MIT 模型清单快照，为 Claude ACP 返回的模型补充
 * Reasoning / Context / Fast 档位；模型列表仍只信 ACP 实时返回，不用清单兜底。
 * 手动更新写入 NBOT_HOME/claude/modelManifest.json，下一次探测优先读缓存。
 */
import { promises as fs } from 'node:fs';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type {
  CodeAgentCapabilitiesDto,
  CodeAgentModelDto,
  CodeModelOptionDescriptorDto,
  CodeModelOptionSelection,
} from '@nbot/shared';
import { resolveNbotHome } from './attachments.js';

export interface ClaudeManifestOption {
  value: string;
  label: string;
  isDefault?: boolean;
  description?: string;
}

export interface ClaudeManifestModel {
  slug: string;
  name: string;
  aliases?: string[];
  status?: string;
  profile?: string;
  effort?: { options: ClaudeManifestOption[] };
  fastMode?: boolean;
  contextWindow?: { options: ClaudeManifestOption[] };
  fixedContextTokens?: number;
  /** contextWindow 取值 -> 模型 ID 后缀（如 1m -> "[1m]"），用于真实透传 */
  contextSuffixes?: Record<string, string>;
  thinking?: boolean;
}

export interface ClaudeManifest {
  source: string;
  license?: string;
  attribution?: string;
  version: number | string;
  updatedAt: string;
  claudeMinimumVersion?: string;
  models: ClaudeManifestModel[];
}

const BUNDLED_MANIFEST_URL = new URL('./claudeManifest.json', import.meta.url);

/**
 * 构建期由 `apps/desktop/scripts/prepare-worker-bundle.mjs` 通过 esbuild define 内联的 Claude 清单 JSON 文本；
 * 单文件 `worker.mjs` 随包发布时不带独立 JSON 文件，必须使用内联构建数据；开发/单测未定义时回退读取同目录文件。
 */
declare const __NBOT_BUNDLED_CLAUDE_MANIFEST__: string | undefined;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}

/** 读取构建时打包的 T3 清单快照 */
function readBundledManifest(): ClaudeManifest {
  const text =
    typeof __NBOT_BUNDLED_CLAUDE_MANIFEST__ === 'string'
      ? __NBOT_BUNDLED_CLAUDE_MANIFEST__
      : readFileSync(BUNDLED_MANIFEST_URL, 'utf8');
  const parsed = JSON.parse(text) as unknown;
  if (!isObject(parsed) || !Array.isArray(parsed.models)) {
    throw new Error('claudeManifest.json 格式不合法');
  }
  return parsed as unknown as ClaudeManifest;
}

function cachePath(): string {
  return path.join(resolveNbotHome(), 'claude', 'modelManifest.json');
}

/** 读取清单：优先手动更新缓存，失败回退打包快照 */
export function loadClaudeManifest(): ClaudeManifest {
  try {
    const parsed = JSON.parse(readFileSync(cachePath(), 'utf8')) as unknown;
    if (isObject(parsed) && Array.isArray(parsed.models)) {
      return parsed as unknown as ClaudeManifest;
    }
  } catch {
    // 缓存不存在或损坏时使用打包快照
  }
  return readBundledManifest();
}

/** 把 T3 的完整 manifest 转成 NBot 需要的 Claude 子集 */
export function transformT3Manifest(raw: unknown): ClaudeManifest {
  const root = isObject(raw) ? raw : {};
  const provider = isObject(root.providers)
    ? root.providers.claudeAgent
    : null;
  const claude = isObject(provider) ? provider : {};
  const profiles = isObject(claude.profiles) ? claude.profiles : {};
  const rawModels = Array.isArray(claude.models) ? claude.models : [];
  const models: ClaudeManifestModel[] = [];
  for (const entry of rawModels) {
    if (!isObject(entry)) continue;
    const slug = asString(entry.slug) ?? asString(entry.id);
    if (!slug) continue;
    const profile = isObject(profiles[asString(entry.profile) ?? ''])
      ? (profiles[asString(entry.profile) ?? ''] as Record<string, unknown>)
      : {};
    const capabilities = isObject(profile.capabilities)
      ? profile.capabilities
      : {};
    const descriptors = Array.isArray(capabilities.optionDescriptors)
      ? capabilities.optionDescriptors
      : [];
    const effort = descriptors.find(
      (item) => isObject(item) && item.id === 'effort'
    );
    const fast = descriptors.find(
      (item) => isObject(item) && item.id === 'fastMode'
    );
    const context = descriptors.find(
      (item) => isObject(item) && item.id === 'contextWindow'
    );
    const thinking = descriptors.find(
      (item) => isObject(item) && item.id === 'thinking'
    );
    const adapter = isObject(profile.adapter) ? profile.adapter : {};
    const claudeAdapter = isObject(adapter.claudeCode)
      ? adapter.claudeCode
      : {};
    const fixedContext =
      typeof claudeAdapter.fixedContextWindowTokens === 'number'
        ? claudeAdapter.fixedContextWindowTokens
        : undefined;
    const suffixRecord = isObject(claudeAdapter.modelSuffixes)
      ? claudeAdapter.modelSuffixes
      : null;
    const rawSuffixes =
      suffixRecord && isObject(suffixRecord.contextWindow)
        ? suffixRecord.contextWindow
        : null;
    const contextSuffixes = rawSuffixes
      ? Object.fromEntries(
          Object.entries(rawSuffixes).flatMap(([key, value]) => {
            const suffix = asString(value);
            return suffix ? [[key, suffix]] : [];
          })
        )
      : undefined;
    const optionsOf = (value: unknown): ClaudeManifestOption[] =>
      isObject(value) && Array.isArray(value.options)
        ? value.options.flatMap((option) => {
            if (!isObject(option)) return [];
            const id = asString(option.id) ?? asString(option.value);
            if (!id) return [];
            return [
              {
                value: id,
                label: asString(option.label) ?? id,
                ...(option.isDefault === true ? { isDefault: true } : {}),
                ...(asString(option.description)
                  ? { description: asString(option.description) as string }
                  : {}),
              },
            ];
          })
        : [];
    models.push({
      slug,
      name: asString(entry.name) ?? slug,
      ...(Array.isArray(entry.aliases)
        ? {
            aliases: entry.aliases.filter(
              (alias): alias is string => typeof alias === 'string'
            ),
          }
        : {}),
      ...(asString(entry.status) ? { status: asString(entry.status) as string } : {}),
      ...(asString(entry.profile)
        ? { profile: asString(entry.profile) as string }
        : {}),
      ...(effort
        ? { effort: { options: optionsOf(effort) } }
        : {}),
      ...(fast ? { fastMode: true } : {}),
      ...(context
        ? { contextWindow: { options: optionsOf(context) } }
        : {}),
      ...(fixedContext ? { fixedContextTokens: fixedContext } : {}),
      ...(contextSuffixes ? { contextSuffixes } : {}),
      ...(thinking ? { thinking: true } : {}),
    });
  }
  return {
    source:
      'https://github.com/pingdotgg/t3code/blob/main/apps/server/src/provider/model-manifest.json',
    license: 'MIT',
    attribution:
      'Derived from T3 Code model-manifest.json (MIT). Only Claude Agent capability descriptors are included; this file is not used as a model-list fallback.',
    version:
      typeof root.version === 'number' || typeof root.version === 'string'
        ? root.version
        : 1,
    updatedAt: asString(root.updatedAt) ?? new Date().toISOString(),
    claudeMinimumVersion: '2.1.280',
    models,
  };
}

/** 手动检查更新：拉取 T3 清单、转换并写入本地缓存；失败保留原缓存 */
export async function refreshClaudeManifest(): Promise<{
  version: number | string;
  updatedAt: string;
}> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);
  try {
    const response = await fetch(
      'https://raw.githubusercontent.com/pingdotgg/t3code/main/apps/server/src/provider/model-manifest.json',
      { signal: controller.signal }
    );
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    const raw = (await response.json()) as unknown;
    const manifest = transformT3Manifest(raw);
    const target = cachePath();
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    return { version: manifest.version, updatedAt: manifest.updatedAt };
  } finally {
    clearTimeout(timer);
  }
}

/** 上下文容量的人类可读格式：1_000_000 -> 1M，200_000 -> 200K */
function formatTokens(tokens: number): string {
  if (tokens >= 1_000_000) {
    const millions = tokens / 1_000_000;
    return `${Number.isInteger(millions) ? millions : millions.toFixed(1)}M`;
  }
  return `${Math.round(tokens / 1000)}K`;
}

function versionParts(value: string): number[] {
  return value
    .replace(/^v/i, '')
    .split(/[^0-9]+/)
    .filter(Boolean)
    .map((part) => Number(part) || 0);
}

function versionAtLeast(local: string | undefined, minimum: string | undefined): boolean {
  if (!local || !minimum) return false;
  const a = versionParts(local);
  const b = versionParts(minimum);
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const left = a[i] ?? 0;
    const right = b[i] ?? 0;
    if (left > right) return true;
    if (left < right) return false;
  }
  return true;
}

function modelMatches(model: CodeAgentModelDto, entry: ClaudeManifestModel): boolean {
  const normalize = (value: string): string =>
    value.toLowerCase().replace(/[._]/g, '-');
  const id = normalize(model.id);
  const keys = [entry.slug, ...(entry.aliases ?? [])].map(normalize);
  if (keys.some((key) => key === id)) return true;
  // 只允许“清单 slug + 日期/版本后缀”这种明确前缀匹配；不用 includes，
  // 避免 opus 这类通用别名误命中其它模型。
  return keys.some((key) => id.startsWith(`${key}-`));
}

function effortDescriptor(
  option: ClaudeManifestOption[]
): CodeModelOptionDescriptorDto | null {
  if (option.length === 0) return null;
  const defaultValue =
    option.find((item) => item.isDefault)?.value ?? option[0].value;
  return {
    id: 'effort',
    label: 'Reasoning',
    kind: 'select',
    role: 'reasoning',
    values: option.map((item) => ({
      value: item.value,
      label: item.label,
      ...(item.description ? { description: item.description } : {}),
    })),
    currentValue: defaultValue,
    defaultValue,
    source: 'manifest',
    note: 'T3 Claude manifest',
  };
}

/** 把 contextWindow 选择真实编码进 Claude 模型值（如 opus + [1m]） */
export function applyClaudeContextSuffix(
  modelId: string,
  modelOptions: CodeModelOptionSelection[] | undefined,
  manifest: ClaudeManifest = loadClaudeManifest()
): string {
  const selection = (modelOptions ?? []).find(
    (option) => option.id === 'contextWindow'
  );
  if (!selection) return modelId;
  const entry = manifest.models.find((item) =>
    modelMatches({ id: modelId } as CodeAgentModelDto, item)
  );
  const suffix = entry?.contextSuffixes?.[String(selection.value)];
  if (!suffix) return modelId;
  return modelId.endsWith(suffix) ? modelId : `${modelId}${suffix}`;
}

/** 把清单档位合并进 ACP 返回的模型；只补充 ACP 没声明的角色 */
export function mergeClaudeManifest(
  capabilities: CodeAgentCapabilitiesDto,
  manifest: ClaudeManifest,
  localVersion?: string
): CodeAgentCapabilitiesDto {
  const models = capabilities.models.map((model) => {
    const entry = manifest.models.find((item) => modelMatches(model, item));
    if (!entry) return model;
    const existingRoles = new Set(
      (model.options ?? []).map((option) => option.role)
    );
    const options: CodeModelOptionDescriptorDto[] = [...(model.options ?? [])];
    if (!existingRoles.has('reasoning') && entry.effort) {
      const descriptor = effortDescriptor(entry.effort.options);
      if (descriptor) options.push(descriptor);
    }
    if (!existingRoles.has('speed') && entry.fastMode) {
      options.push({
        id: 'fastMode',
        label: 'Fast',
        kind: 'select',
        role: 'speed',
        values: [
          { value: 'standard', label: '标准' },
          { value: 'fast', label: '快速' },
        ],
        currentValue: 'standard',
        defaultValue: 'standard',
        source: 'manifest',
        note: 'T3 Claude manifest fastMode（布尔语义映射标准/快速）',
      });
    }
    if (!existingRoles.has('context') && entry.contextWindow?.options.length) {
      if (entry.contextWindow.options.length > 1) {
        const defaultValue =
          entry.contextWindow.options.find((item) => item.isDefault)?.value ??
          entry.contextWindow.options[0].value;
        options.push({
          id: 'contextWindow',
          label: 'Context',
          kind: 'select',
          role: 'context',
          values: entry.contextWindow.options.map((item) => ({
            value: item.value,
            label: item.label,
          })),
          currentValue: defaultValue,
          defaultValue,
          source: 'manifest',
          note: 'T3 Claude manifest contextWindow',
        });
      }
    }
    if (!existingRoles.has('other') && entry.thinking) {
      options.push({
        id: 'thinking',
        label: 'Thinking',
        kind: 'boolean',
        role: 'other',
        currentValue: true,
        defaultValue: true,
        source: 'manifest',
        note: 'T3 Claude manifest thinking',
      });
    }
    const contextTag = entry.fixedContextTokens
      ? `固定 ${formatTokens(entry.fixedContextTokens)}`
      : null;
    const tag = contextTag
      ? model.tag
        ? `${model.tag} · ${contextTag}`
        : contextTag
      : model.tag;
    return {
      ...model,
      ...(tag ? { tag } : {}),
      ...(options.length > 0 ? { options } : {}),
    };
  });

  const versionKnown = Boolean(localVersion);
  const stale =
    versionKnown && !versionAtLeast(localVersion, manifest.claudeMinimumVersion);
  const note = stale
    ? `Claude 清单可能已过期：本地版本 ${localVersion ?? '未知'}，清单最低 ${manifest.claudeMinimumVersion ?? '未知'}`
    : versionKnown
      ? '模型列表来自 ACP，档位来自 T3 Claude 清单'
      : '未能读取本机 Claude Code 版本，无法确认清单是否过期；可手动检查更新';
  const applied = models.some((model, index) => {
    const before = capabilities.models[index]?.options?.length ?? 0;
    return (model.options?.length ?? 0) > before;
  });
  return {
    ...capabilities,
    models,
    catalog: {
      source: applied ? 'claude-manifest' : (capabilities.catalog?.source ?? 'acp-session'),
      fetchedAt: capabilities.fetchedAt,
      stale,
      note,
      manifestVersion: String(manifest.version),
    },
  };
}
