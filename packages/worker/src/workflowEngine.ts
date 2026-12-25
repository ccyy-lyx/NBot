/**
 * 内置 coding_flow 零污染工作流引擎（packages/worker）
 * 职责：
 * 1) 读取随仓打包的内置 coding_flow 副本（绝不修改外部参考源目录）；
 * 2) 在内存中将选定技能（auto / 8 项 wf-* / none）包装为跨 7 大外部代码助手一致生效的标准提示前导（零写目标仓库）；
 * 3) 若目标仓库已有 AGENTS.md 或 .agents/rules/项目基线.md，显式宣告项目自有规则优先且严禁覆盖；
 * 4) 支持「校验并刷新内置副本」（任一必备文件缺失保留原副本报错）与「二次确认安全接入目标项目」（绝不覆盖已有同名文件）。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BUILTIN_WORKFLOW_SKILLS,
  CODING_FLOW_PROJECT_BASELINE,
  CODING_FLOW_REQUIRED_FILES,
  type InjectWorkflowResp,
  type CodeWorkflowMode,
  type WorkflowItemId,
  type WorkflowSkillId,
  type WorkflowSkillMeta,
  type WorkflowUpgradeCategory,
  type WorkflowUpgradeFileReport,
  type WorkflowUpgradeReport,
} from '@nbot/shared';
import { resolveCanonicalPath, type PathGuard } from './pathGuard.js';
import { inspectWorkflowReferences } from './workflowReferences.js';

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));

/** 定位随仓打包的只读 builtin-coding-flow 目录 */
export function resolveBuiltinCodingFlowDir(): string {
  const candidates = [
    path.resolve(CURRENT_DIR, '../../shared/builtin-coding-flow'),
    path.resolve(CURRENT_DIR, '../../../shared/builtin-coding-flow'),
    path.resolve(process.cwd(), 'packages/shared/builtin-coding-flow'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(path.join(c, 'AGENTS.md'))) {
      return c;
    }
  }
  return candidates[0];
}

/** 工作流文本扩展名：仅这些文件做换行/BOM 归一，其他文件按原始字节处理 */
const WORKFLOW_TEXT_EXTENSIONS = new Set([
  '.md',
  '.markdown',
  '.txt',
  '.py',
  '.json',
  '.jsonc',
  '.yaml',
  '.yml',
  '.toml',
  '.sh',
  '.bash',
  '.ps1',
  '.bat',
  '.cmd',
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.tsx',
  '.jsx',
  '.css',
  '.html',
  '.htm',
  '.xml',
  '.ini',
  '.cfg',
  '.conf',
]);

/** 工作流文本文件判定：用于版本哈希与复制时的跨平台归一 */
export function isWorkflowTextFile(relativePath: string): boolean {
  return WORKFLOW_TEXT_EXTENSIONS.has(path.extname(relativePath).toLowerCase());
}

/** 统一工作流文本：去掉 UTF-8 BOM，CRLF/CR 统一为 LF（不改变语义） */
export function normalizeWorkflowText(text: string): string {
  return text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
}

/** UTF-16 BOM 文件不按 UTF-8 文本处理，避免错误解码 */
export function isUtf16WorkflowBuffer(buffer: Buffer): boolean {
  return (
    (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) ||
    (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff)
  );
}

export interface LoadedWorkflowBundle {
  sourcePath: string;
  bundleVersion: string;
  skills: WorkflowSkillMeta[];
  /** 核心入口规则与通用工程底线正文 */
  agentsMd: string;
  generalRulesMd: string;
  /** 8 个 wf-* 技能的 SKILL.md 原文映射 */
  skillDocs: Record<string, string>;
  /** 经校验的包内相对路径，供运行时在独立只读副本中按需查阅。 */
  resourceFiles?: string[];
}

/** 从 SKILL.md YAML frontmatter 提取完整单行或多行（>- / |）description 并提炼简短中文摘要 */
function extractSkillDescription(
  skillId: WorkflowSkillId,
  skillMd: string
): string {
  const fallback =
    BUILTIN_WORKFLOW_SKILLS.find((s) => s.id === skillId)?.description ?? '';

  const fmMatch = skillMd.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  const block = fmMatch ? fmMatch[1] : skillMd.slice(0, 1200);
  const lines = block.split(/\r?\n/);

  let rawDesc = '';
  for (let i = 0; i < lines.length; i += 1) {
    const m = lines[i].match(/^description:\s*(.*)$/);
    if (!m) continue;
    const rest = m[1].trim();
    if (rest === '>' || rest === '>-' || rest === '|' || rest === '|-') {
      const parts: string[] = [];
      for (let j = i + 1; j < lines.length; j += 1) {
        if (/^[ \t]+/.test(lines[j])) {
          parts.push(lines[j].trim());
        } else if (lines[j].trim() === '') {
          continue;
        } else {
          break;
        }
      }
      rawDesc = parts.join(' ').trim();
    } else {
      rawDesc = rest.replace(/^["']|["']$/g, '').trim();
    }
    break;
  }

  if (rawDesc) {
    // 优先提取中文括号摘要；若本身就是中文描述则直接截取简短版
    const zhBracket = rawDesc.match(/[（(]([^）)]*[\u4e00-\u9fa5][^）)]*)[）)]/);
    if (zhBracket && zhBracket[1] && zhBracket[1].trim().length >= 4) {
      return zhBracket[1].trim().slice(0, 64);
    }
    if (/[\u4e00-\u9fa5]{4,}/.test(rawDesc)) {
      return rawDesc.slice(0, 64);
    }
  }
  return fallback;
}

/** 校验指定目录是否完整包含全部 10 项必备 coding_flow 核心文件（严格只读） */
export function validateAndLoadWorkflowBundle(
  sourceDir: string
): { ok: true; bundle: LoadedWorkflowBundle } | { ok: false; missingFiles: string[]; reason: string } {
  const absDir = path.resolve(sourceDir);
  if (!fs.existsSync(absDir) || !fs.statSync(absDir).isDirectory()) {
    return {
      ok: false,
      missingFiles: [...CODING_FLOW_REQUIRED_FILES],
      reason: `指定的工作流源目录不存在或无法访问：${sourceDir}`,
    };
  }

  const managed = new Set(listAllowedWorkflowFiles(absDir));
  const { documents, missingFiles } = inspectWorkflowReferences((file) => {
    if (!managed.has(file)) return undefined;
    try {
      return normalizeWorkflowText(fs.readFileSync(path.join(absDir, file), 'utf8'));
    } catch {
      return undefined;
    }
  });

  if (missingFiles.length > 0) {
    return {
      ok: false,
      missingFiles,
      reason: `工作流缺少或无法读取必备文件（${missingFiles.join('、')}），已保留原有版本`,
    };
  }

  const agentsMd = documents.get('AGENTS.md')!;
  const generalRulesMd = documents.get('.agents/rules/通用工程与表达底线.md')!;

  const skillDocs: Record<string, string> = {};
  const skills: WorkflowSkillMeta[] = BUILTIN_WORKFLOW_SKILLS.map((base) => {
    if (base.id === 'auto' || base.id === 'none') {
      return { ...base };
    }
    const content = documents.get(`.agents/skills/${base.id}/SKILL.md`)!;
    skillDocs[base.id] = content;
    return {
      ...base,
      description: extractSkillDescription(base.id, content),
    };
  });

  const bundleVersion = computeWorkflowBundleVersion(absDir);
  return {
    ok: true,
    bundle: {
      sourcePath: absDir,
      bundleVersion,
      skills,
      agentsMd,
      generalRulesMd,
      skillDocs,
      resourceFiles: [...managed].filter((file) => file !== 'AGENTS.md' &&
        (documents.has(file) || /\/(?:resources|scripts)\//.test(file))).sort(),
    },
  };
}

/** 一次任务实际送给外部助手的独立片段。排除项只从候选片段中删除，不生成替代摘要。 */
export interface WorkflowPromptFragment {
  ids: WorkflowItemId[];
  role: 'fixed' | 'builtin' | 'hint' | 'user';
  text: string;
}

export interface WorkflowInjectionReadEvidence {
  itemId: WorkflowItemId;
  at: string;
  purpose: 'injection';
}

export interface WorkflowWrappedPromptResult {
  finalPrompt: string;
  /** 超限直接拒发；成功返回的正文始终完整。 */
  truncated: false;
  workflowDir?: string;
  resourcePaths: string[];
  detectedProjectRules: string[];
  appliedSkill: WorkflowSkillId;
  /** 实际渲染的 NBot 附加项（已排除项永远不在其中） */
  includedIds: WorkflowItemId[];
  fragments: WorkflowPromptFragment[];
  /** 确实从内置包读入并发出的附加项证据，路径提示本身不算读取仓库文件 */
  readEvidence: WorkflowInjectionReadEvidence[];
  /** 内置摘录存在无法安全拆分的混合块时返回阻断码，绝不静默丢安全门禁。 */
  exclusionError?: 'CONTEXT_EXCLUSION_UNSUPPORTED';
}

const PROJECT_HINT_RULES = [
  { id: 'project.hint:agents' as const, relativePath: 'AGENTS.md' },
  { id: 'project.hint:baseline' as const, relativePath: CODING_FLOW_PROJECT_BASELINE },
] as const;

/** 内置文档中指向项目规则文件的路径模式；只对 NBot 控制的摘录使用，绝不改用户原话。 */
type FilterableHintId = 'project.hint:agents' | 'project.hint:baseline' | 'project.hint:claude';
const HINT_DOC_PATTERNS: Array<{ id: FilterableHintId; pattern: RegExp; placeholder: string }> = [
  { id: 'project.hint:baseline', pattern: /项目基线\.md/g, placeholder: '项目规则' },
  { id: 'project.hint:agents', pattern: /AGENTS\.md/g, placeholder: '项目规则文件' },
  { id: 'project.hint:claude', pattern: /CLAUDE\.md/g, placeholder: '项目规则文件' },
];
const STRICT_SAFETY_GATE = /严禁|不得|禁止|不允许|零污染|铁律|红线|始终生效/;
const PURE_HINT_WORDING = /读取|阅读|参见|见|收口在|存在时必读|如有|参考|依据|路径提示|刷新|过期|不存在|已存在/;
const MIXED_ACTION = /执行(?!模式|流程|切片|开发|结果|步骤)|运行|启动|安装|删除|创建|生成|发送|派发|写入|修改/;

function hasExcludedDocRef(text: string, excluded: Set<FilterableHintId>): boolean {
  return HINT_DOC_PATTERNS.some((hint) => excluded.has(hint.id) && new RegExp(hint.pattern.source).test(text));
}

function sanitizeForExcludedHints(text: string, excluded: Set<FilterableHintId>): boolean {
  let output = false;
  for (const hint of HINT_DOC_PATTERNS) {
    if (!excluded.has(hint.id) || !new RegExp(hint.pattern.source).test(text)) continue;
    output = true;
    text = text.replace(hint.pattern, hint.placeholder);
  }
  if (output || excluded.has('project.hint:baseline')) {
    text = text.replace(/项目基线/g, '项目规则');
  }
  return output;
}

/** 清理句内括号后保留仍安全的内容；括号中混合安全约束时仅移除含排除路径的子句。 */
function stripHintParentheticals(line: string, excluded: Set<FilterableHintId>): string {
  return line.replace(/[（(]([^（）()]*)[）)]/g, (whole, inner: string) => {
    if (!hasExcludedDocRef(inner, excluded)) return whole;
    const kept = inner.split(/[，,；;]/u).map((part) => part.trim())
      .filter((part) => part && !hasExcludedDocRef(part, excluded));
    return kept.length ? `（${kept.join('，')}）` : '';
  });
}

function stripHintLinks(line: string, excluded: Set<FilterableHintId>): string {
  return line.replace(/\[([^\]]*)\]\(([^)]*)\)/g, (whole, label: string, target: string) => {
    if (!hasExcludedDocRef(target, excluded)) return whole;
    return hasExcludedDocRef(label, excluded) ? '' : label;
  });
}

/**
 * 按行/代码块解析 NBot 内置摘录，先索引再删除或中性化被排除项目路径。
 * 纯路径提示可整行移除；固定安全门禁只中性化路径保留约束；混合操作/代码块/表格无法安全拆分则阻断。
 */
function filterWorkflowExcerpt(text: string, excluded: Set<FilterableHintId>):
  { ok: true; text: string } | { ok: false } {
  if (!text) return { ok: true, text };
  if (![...excluded].some((id) => HINT_DOC_PATTERNS.some((hint) => hint.id === id))) {
    return { ok: true, text };
  }
  const lines = text.split(/\r?\n/);
  const kept: string[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (/^\s*```/.test(line)) {
      const fence: string[] = [line];
      index += 1;
      while (index < lines.length && !/^\s*```/.test(lines[index]!)) {
        fence.push(lines[index]!);
        index += 1;
      }
      if (index < lines.length) fence.push(lines[index]!);
      if (hasExcludedDocRef(fence.join('\n'), excluded)) return { ok: false };
      kept.push(...fence);
      continue;
    }
    if (!hasExcludedDocRef(line, excluded)) {
      kept.push(sanitizeForExcludedHints(line, excluded) ? line : line.replace(
        excluded.has('project.hint:baseline') ? /项目基线/g : /$^/g, '项目规则'
      ));
      continue;
    }
    if (/^\s*\|/.test(line)) return { ok: false };
    const current = stripHintParentheticals(stripHintLinks(line, excluded), excluded);
    if (!hasExcludedDocRef(current, excluded)) {
      kept.push(sanitizeForExcludedHints(current, excluded) ? current : current.replace(/项目基线/g, '项目规则'));
      continue;
    }
    if (STRICT_SAFETY_GATE.test(current)) {
      // 安全门禁同时夹带读取项目规则的混合操作时无法安全拆分，执行前阻断。
      if (/(?:读取|阅读|打开|加载)[^。；\n]{0,30}(?:项目基线\.md|AGENTS\.md|CLAUDE\.md)|(?:项目基线\.md|AGENTS\.md|CLAUDE\.md)[^。；\n]{0,20}(?:读取|阅读|打开|加载)/.test(current)) {
        return { ok: false };
      }
      // 固定安全/零污染门禁只去掉路径，保留门禁本身；绝不按全局删除安全约束。
      const sanitized = current.replace(/项目基线\.md/g, '项目规则')
        .replace(/AGENTS\.md/g, excluded.has('project.hint:agents') ? '项目规则文件' : 'AGENTS.md')
        .replace(/CLAUDE\.md/g, excluded.has('project.hint:claude') ? '项目规则文件' : 'CLAUDE.md')
        .replace(/项目基线/g, '项目规则');
      kept.push(sanitized.replace(/[ \t]{2,}/g, ' '));
      continue;
    }
    const withoutRefs = current.replace(/项目基线\.md/g, '').replace(/AGENTS\.md/g, '').replace(/CLAUDE\.md/g, '');
    if (PURE_HINT_WORDING.test(current) && !MIXED_ACTION.test(withoutRefs)) continue;
    // 无法确认删除路径后仍保留原操作语义的混合块，在接触外部助手前阻断。
    return { ok: false };
  }
  return { ok: true, text: kept.join('\n') };
}

/** 与单个工作流文件相同的 1 MiB 预算，按最终下发文本的 UTF-8 字节核算。 */
const MAX_WORKFLOW_PROMPT_BYTES = 1024 * 1024;

/** 构造内存中与外部工具无关的统一工作流指令前导（红线 4：严禁向目标目录写入任何工作流文件） */
export function buildWorkflowWrappedPrompt(params: {
  cwd: string;
  userPrompt: string;
  workflowSkill: WorkflowSkillId;
  /** O9：native/off 不注入内置规范；缺省 nbot 保持旧行为 */
  workflowMode?: CodeWorkflowMode;
  bundle: LoadedWorkflowBundle;
  /** Worker 已准备好的只读目录。直接预览本地副本时使用其源目录。 */
  workflowDir?: string;
  /** 独立挂载 API 的旧约定。会话 auto 仍按“本次加载”契约只注入入口正文。 */
  includeAutoRules?: boolean;
  /** 本次任务冻结的排除项；在渲染前从候选片段删除 */
  excludedIds?: readonly WorkflowItemId[];
  /** 已通过无链接同范围探测确认存在的项目提示路径；缺省沿用旧探测 */
  verifiedProjectRules?: readonly string[];
}): WorkflowWrappedPromptResult {
  const {
    cwd, userPrompt, workflowSkill, workflowMode = 'nbot', bundle,
    excludedIds = [], verifiedProjectRules,
  } = params;
  const excluded = new Set<WorkflowItemId>(excludedIds);

  if (workflowMode === 'native' || workflowMode === 'off' || workflowSkill === 'none') {
    return {
      finalPrompt: userPrompt,
      truncated: false,
      resourcePaths: [],
      detectedProjectRules: [],
      appliedSkill: workflowSkill,
      includedIds: [],
      fragments: [{ ids: [], role: 'user', text: userPrompt }],
      readEvidence: [],
    };
  }

  // 只读探测目标项目是否已有自有规则文件（绝不写入或修改）；已排除的路径提示不再探测/提及
  const verified = verifiedProjectRules ? new Set(verifiedProjectRules) : null;
  const detectedProjectRules: string[] = [];
  const activeHintIds: WorkflowItemId[] = [];
  for (const rule of PROJECT_HINT_RULES) {
    if (excluded.has(rule.id)) continue;
    const exists = verified ? verified.has(rule.relativePath) : fs.existsSync(path.join(cwd, rule.relativePath));
    if (exists) {
      detectedProjectRules.push(rule.relativePath);
      activeHintIds.push(rule.id);
    }
  }

  const fragments: WorkflowPromptFragment[] = [];
  const includedIds: WorkflowItemId[] = [];
  const readEvidence: WorkflowInjectionReadEvidence[] = [];
  const now = new Date().toISOString();
  const autoEntryId: WorkflowItemId = 'builtin.entry';
  const skillItemId: WorkflowItemId = `builtin.skill:${workflowSkill}`;
  const activeSkillItem: WorkflowItemId = workflowSkill === 'auto' ? autoEntryId : skillItemId;
  const hintMentioned = excluded.has('project.hint:agents') || excluded.has('project.hint:baseline');
  const filterableHints = new Set<FilterableHintId>(
    [...excluded].filter((id): id is FilterableHintId =>
      id === 'project.hint:agents' || id === 'project.hint:baseline' || id === 'project.hint:claude')
  );
  const unsupportedResult = (): WorkflowWrappedPromptResult => ({
    finalPrompt: ['', '【主人原始任务指令】', userPrompt].join('\n'),
    truncated: false,
    resourcePaths: [],
    detectedProjectRules,
    appliedSkill: workflowSkill,
    includedIds: [],
    fragments: [{ ids: [], role: 'user', text: ['', '【主人原始任务指令】', userPrompt].join('\n') }],
    readEvidence: [],
    exclusionError: 'CONTEXT_EXCLUSION_UNSUPPORTED',
  });

  const fixedLines: string[] = [
    '【NBot 内置编程工作流运行时指令（免斜杠命令 · 跨助手统一生效）】',
  ];
  // 技能标题属于被排除的技能片段，移除技能时连同标题一并移除
  if (!excluded.has(activeSkillItem)) {
    fixedLines.push(`- 当前选用技能：${workflowSkill}`);
  }
  fixedLines.push(
    hintMentioned
      ? '- 【零污染铁律】严禁擅自在当前目标项目目录中新建、修改或覆盖项目自有规则文件或工作流规则目录下的任何工作流文件。'
      : '- 【零污染铁律】严禁擅自在当前目标项目目录中新建、修改或覆盖 `AGENTS.md` 或 `.agents/` 下的任何工作流文件。'
  );
  // 目录可绕过片段排除；有任何排除时一律只发过滤后的正文。
  const workflowDir = excluded.size ? undefined : params.workflowDir ?? bundle.sourcePath;
  const resourcePaths = workflowDir
    ? (bundle.resourceFiles ?? []).map((file) => path.join(workflowDir, file))
    : [];
  if (workflowDir) {
    fixedLines.push(
      `- 工作流版本：${bundle.bundleVersion}，工作流只读目录：${workflowDir}`,
      `- 入口规则文件：${path.join(workflowDir, 'AGENTS.md')}`,
      '- 目标项目已有的自有规则优先。工作流内的相对引用从对应文档所在目录解析，严禁将工作流复制到目标项目。',
      '- 以下技能、规则、资源和脚本按需只读查阅：',
      ...resourcePaths.map((file) => `  - ${file}`)
    );
  }
  if (detectedProjectRules.length > 0) {
    fixedLines.push(
      `- 【项目自有规则优先】检测到当前项目已存在自有规则文件（${detectedProjectRules.join('、')}）：请优先遵守目标项目已有基线与约定，严禁覆盖或忽略项目自有约束。`
    );
  }
  fragments.push({ ids: [], role: 'fixed', text: fixedLines.join('\n') });
  if (activeHintIds.length > 0) includedIds.push(...activeHintIds);

  const documents: Array<{ id: WorkflowItemId; title: string; text: string }> = [
    workflowSkill === 'auto'
      ? { id: autoEntryId, title: '【内置入口：门禁与双通道分流规范】', text: bundle.agentsMd }
      : { id: skillItemId, title: `【指定工作流技能规范：${workflowSkill}（严格按以下阶段与门禁执行）】`,
          text: bundle.skillDocs[workflowSkill] },
  ];
  if (workflowSkill !== 'auto' || params.includeAutoRules) {
    documents.push({ id: 'builtin.general', title: '【通用工程与表达底线】', text: bundle.generalRulesMd });
  }
  for (const { id, title, text } of documents) {
    if (excluded.has(id)) continue;
    if (!text?.trim()) throw new Error(`工作流缺少必备正文：${title}，请重新加载完整版本`);
    const filtered = filterWorkflowExcerpt(text, filterableHints);
    if (!filtered.ok) return unsupportedResult();
    fragments.push({ ids: [id], role: 'builtin', text: ['', title, filtered.text].join('\n') });
    includedIds.push(id);
    readEvidence.push({ itemId: id, at: now, purpose: 'injection' });
  }

  fragments.push({
    ids: [],
    role: 'user',
    text: ['', '【主人原始任务指令】', userPrompt].join('\n'),
  });

  const finalPrompt = fragments.map((fragment) => fragment.text).join('\n');
  const bytes = Buffer.byteLength(finalPrompt, 'utf8');
  if (bytes > MAX_WORKFLOW_PROMPT_BYTES) {
    throw new Error(
      `工作流注入后的任务共 ${bytes} 字节，超过 ${MAX_WORKFLOW_PROMPT_BYTES} 字节上限，已停止发送。请精简工作流或本次任务后重试。`
    );
  }
  return {
    finalPrompt,
    truncated: false,
    workflowDir,
    resourcePaths,
    detectedProjectRules,
    appliedSkill: workflowSkill,
    includedIds: [...new Set(includedIds)],
    fragments,
    readEvidence,
  };
}

/** 核验唯一已过滤片段清单：排除项不得以摘要、路径提示或替代模板重新出现。 */
export function verifyWorkflowWrappedExclusions(
  wrapped: WorkflowWrappedPromptResult,
  excludedIds: readonly WorkflowItemId[],
  params: { workflowSkill: WorkflowSkillId; workflowMode?: CodeWorkflowMode }
): string | null {
  if (!excludedIds.length) return null;
  const excluded = new Set<WorkflowItemId>(excludedIds);
  if (wrapped.includedIds.some((id) => excluded.has(id))) return 'EXCLUDED_ITEM_INCLUDED';
  if (wrapped.fragments.some((fragment) => fragment.ids.some((id) => excluded.has(id)))) return 'EXCLUDED_FRAGMENT_RENDERED';
  if (wrapped.readEvidence.some((item) => excluded.has(item.itemId))) return 'EXCLUDED_READ_EVIDENCE';
  if (wrapped.readEvidence.some((item) => !wrapped.includedIds.includes(item.itemId) ||
      item.purpose !== 'injection' || item.itemId.startsWith('project.hint:') ||
      !Number.isFinite(Date.parse(item.at)))) return 'INVALID_READ_EVIDENCE';
  if (excluded.has('project.hint:agents') && wrapped.detectedProjectRules.includes('AGENTS.md')) return 'EXCLUDED_HINT_REMAINS';
  if (excluded.has('project.hint:baseline') && wrapped.detectedProjectRules.includes('.agents/rules/项目基线.md')) return 'EXCLUDED_HINT_REMAINS';
  if (params.workflowMode !== undefined && params.workflowMode !== 'native' && params.workflowMode !== 'off' &&
      params.workflowSkill !== 'none') {
    const skillMarker = `【指定工作流技能规范：${params.workflowSkill}`;
    if (params.workflowSkill !== 'auto' && excluded.has(`builtin.skill:${params.workflowSkill}`) &&
        (wrapped.finalPrompt.includes(skillMarker) || wrapped.finalPrompt.includes(`当前选用技能：${params.workflowSkill}`))) {
      return 'EXCLUDED_SKILL_TITLE_REMAINS';
    }
    if (params.workflowSkill === 'auto' && excluded.has('builtin.entry') &&
        (wrapped.finalPrompt.includes('【内置入口：门禁与双通道分流规范】') || wrapped.finalPrompt.includes('当前选用技能：auto'))) {
      return 'EXCLUDED_ENTRY_REMAINS';
    }
  }
  for (const rule of PROJECT_HINT_RULES) {
    if (!excluded.has(rule.id)) continue;
    const escaped = rule.relativePath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`- 【项目自有规则优先】[^\\n]*${escaped}`).test(wrapped.finalPrompt)) {
      return 'EXCLUDED_HINT_LINE_REMAINS';
    }
  }
  // 所有 NBot 控制的最终片段（用户原文片段除外）复核内置摘录里的等价路径与读文件提示。
  const controlled = wrapped.fragments.filter((fragment) => fragment.role !== 'user')
    .map((fragment) => fragment.text).join('\n');
  if (excluded.has('project.hint:baseline') && /项目基线/.test(controlled)) return 'EXCLUDED_HINT_REMAINS';
  if (excluded.has('project.hint:agents') && /AGENTS\.md/.test(controlled)) return 'EXCLUDED_HINT_REMAINS';
  if (excluded.has('project.hint:claude') && /CLAUDE\.md/.test(controlled)) return 'EXCLUDED_HINT_REMAINS';
  if (wrapped.exclusionError) return wrapped.exclusionError;
  return null;
}

/** 注入只读预览：复用真实拼接逻辑，额外给出人话来源与版本；绝不写目标项目 */
export function buildWorkflowInjectionPreview(params: {
  cwd: string;
  workflowSkill: WorkflowSkillId;
  workflowMode?: CodeWorkflowMode;
  bundle: LoadedWorkflowBundle;
  workflowDir?: string;
  userPrompt?: string;
  excludedIds?: readonly WorkflowItemId[];
  verifiedProjectRules?: readonly string[];
}): {
  finalPrompt: string;
  sources: string[];
  bundleVersion: string;
  detectedProjectRules: string[];
  truncated: boolean;
} {
  const wrapped = buildWorkflowWrappedPrompt({
    ...params,
    userPrompt: params.userPrompt ?? '（示例任务）',
  });
  if (verifyWorkflowWrappedExclusions(wrapped, params.excludedIds ?? [], params)) {
    throw new Error('工作流无法安全排除选定内容，已停止生成预览');
  }
  const sources: string[] = [];
  if (wrapped.fragments.some((fragment) => fragment.role === 'fixed')) {
    sources.push('固定前导：零污染铁律与项目自有规则优先');
    if (wrapped.includedIds.includes('builtin.entry')) sources.push('内置 AGENTS.md 入口门禁');
    if (wrapped.includedIds.includes(`builtin.skill:${params.workflowSkill}`)) {
      sources.push(`指定技能规范：${params.workflowSkill}`);
    }
    if (wrapped.includedIds.includes('builtin.general')) sources.push('通用工程与表达底线');
    if (wrapped.resourcePaths.length) sources.push('工作流只读资源路径');
    sources.push(...wrapped.detectedProjectRules.map((rule) => `项目规则：${rule}`));
  } else {
    sources.push('不使用工作流（仅发送用户原文）');
  }
  return {
    finalPrompt: wrapped.finalPrompt,
    sources,
    bundleVersion: params.bundle.bundleVersion,
    detectedProjectRules: wrapped.detectedProjectRules,
    truncated: wrapped.truncated,
  };
}

const IGNORED_INJECT_SEGMENTS = new Set([
  '.git',
  'node_modules',
  '__pycache__',
  '.pytest_cache',
  '.DS_Store',
]);

/** 仅白名单收集工作流本体文件（顶层 AGENTS.md 与 .agents/ 目录），严禁复制 .git 或无关缓存产物 */
function listAllowedWorkflowFiles(rootDir: string): string[] {
  const result: string[] = [];
  if (fs.lstatSync(path.join(rootDir, 'AGENTS.md'), { throwIfNoEntry: false })?.isFile()) {
    result.push('AGENTS.md');
  }

  const walk = (prefix: string) => {
    const dir = path.join(rootDir, prefix);
    if (!fs.existsSync(dir)) return;
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (IGNORED_INJECT_SEGMENTS.has(entry.name) || entry.name.endsWith('.pyc')) {
        continue;
      }
      if (prefix === '.agents/rules' && entry.name === CODING_FLOW_PROJECT_BASELINE.split('/').at(-1)) {
        continue;
      }
      const rel = `${prefix}/${entry.name}`;
      if (entry.isDirectory()) {
        walk(rel);
      } else if (entry.isFile()) {
        result.push(rel);
      }
    }
  };

  if (fs.lstatSync(path.join(rootDir, '.agents'), { throwIfNoEntry: false })?.isDirectory()) {
    walk('.agents');
  }
  return result;
}

/**
 * 计算受管文件全量版本哈希：
 * - 覆盖顶层 AGENTS.md 与 .agents/**（与复制白名单一致）；
 * - 按相对路径排序，路径与归一后内容都参与哈希；
 * - 文本统一 LF 且去 BOM，确保 Windows CRLF 与 Linux LF 同内容同版本。
 */
export function computeWorkflowBundleVersion(rootDir: string): string {
  const hash = crypto.createHash('sha256');
  for (const relativePath of listAllowedWorkflowFiles(rootDir).sort()) {
    const fullPath = path.join(rootDir, ...relativePath.split('/'));
    const raw = fs.readFileSync(fullPath);
    hash.update(`F:${relativePath}\0`);
    if (isWorkflowTextFile(relativePath) && !isUtf16WorkflowBuffer(raw)) {
      hash.update(normalizeWorkflowText(raw.toString('utf8')));
    } else {
      hash.update(raw);
    }
    hash.update('\0');
  }
  return `cf-${hash.digest('hex').slice(0, 12)}`;
}

/** 已接入项目清单式升级错误：稳定错误码 + 人话原因 */
export class WorkflowUpgradeError extends Error {
  public readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'WorkflowUpgradeError';
    this.code = code;
  }
}

export interface WorkflowUpgradeParams {
  targetDir: string;
  sourceDir: string;
  bundleVersion: string;
  previousManifest?: Record<string, string> | null;
  pathGuard: PathGuard;
  /** 执行时携带预览版本；不一致拒绝写入 */
  expectedBundleVersion?: string;
}

const UPGRADE_CATEGORIES: readonly WorkflowUpgradeCategory[] = [
  'add',
  'update',
  'latest',
  'modified',
  'unmanaged',
  'removed',
  'failed',
];
const SHA256_PATTERN = /^[0-9a-f]{64}$/i;

function sha256(content: Buffer): string {
  return crypto.createHash('sha256').update(content).digest('hex');
}

/** 只接受顶层 AGENTS.md 与 .agents/ 下安全相对路径 */
function isManagedSafeRelativePath(relativePath: string): boolean {
  if (
    relativePath !== 'AGENTS.md' &&
    !relativePath.startsWith('.agents/')
  ) {
    return false;
  }
  if (
    relativePath.includes('\\') ||
    relativePath.includes('\u0000') ||
    path.isAbsolute(relativePath)
  ) {
    return false;
  }
  return relativePath
    .split('/')
    .every(
      (segment) =>
        Boolean(segment) &&
        segment !== '.' &&
        segment !== '..' &&
        !/[<>:"|?*]/.test(segment)
    );
}

/** 只保留合法的上次清单，避免被篡改的清单触发越界路径 */
function normalizePreviousManifest(
  raw: Record<string, string> | null | undefined
): Record<string, string> {
  if (!raw || typeof raw !== 'object') return {};
  const result: Record<string, string> = {};
  for (const [relativePath, hash] of Object.entries(raw)) {
    if (
      isManagedSafeRelativePath(relativePath) &&
      typeof hash === 'string' &&
      SHA256_PATTERN.test(hash)
    ) {
      result[relativePath] = hash.toLowerCase();
    }
  }
  return result;
}

/** 解析目标文件路径并确保它在项目目录内（含符号链接真实路径） */
function resolveUpgradeTarget(
  targetDir: string,
  relativePath: string
): string {
  const full = path.resolve(targetDir, ...relativePath.split('/'));
  const relative = path.relative(targetDir, full);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new WorkflowUpgradeError(
      'WORKFLOW_UPGRADE_PATH_TRAVERSAL',
      `升级目标越出项目目录，已拒绝：${relativePath}`
    );
  }
  // 目录或文件本身可能是符号链接：按真实路径再校验一次，防止借软链写到项目外
  const canonicalRelative = path.relative(
    resolveCanonicalPath(targetDir),
    resolveCanonicalPath(full)
  );
  if (
    canonicalRelative.startsWith('..') ||
    path.isAbsolute(canonicalRelative)
  ) {
    throw new WorkflowUpgradeError(
      'WORKFLOW_UPGRADE_PATH_TRAVERSAL',
      `升级目标通过符号链接越出项目目录，已拒绝：${relativePath}`
    );
  }
  return full;
}

/** 写入目标文件；失败时尽量恢复旧内容，绝不谎报成功 */
function writeUpgradeTarget(
  targetPath: string,
  content: Buffer,
  previousBytes: Buffer | null
): string | null {
  try {
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, content);
    return null;
  } catch {
    if (previousBytes) {
      try {
        fs.writeFileSync(targetPath, previousBytes);
      } catch {
        // 恢复失败也只能如实报告失败
      }
    } else {
      try {
        fs.rmSync(targetPath, { force: true });
      } catch {
        // 清理失败不掩盖写入错误
      }
    }
    return '文件写入失败，请检查目录权限或文件是否被占用';
  }
}

/**
 * 预览/执行已接入项目的工作流升级。
 * dryRun=true 时绝不写盘；dryRun=false 只写 add/update，其他类一律不动。
 */
function planWorkflowUpgrade(
  params: WorkflowUpgradeParams,
  dryRun: boolean
): WorkflowUpgradeReport {
  if (
    !dryRun &&
    params.expectedBundleVersion &&
    params.expectedBundleVersion !== params.bundleVersion
  ) {
    throw new WorkflowUpgradeError(
      'WORKFLOW_UPGRADE_VERSION_CHANGED',
      '工作流已更新，请重新预览'
    );
  }

  const targetDir = params.pathGuard.assertAuthorized(params.targetDir);
  const previousManifest = normalizePreviousManifest(params.previousManifest);
  const sourceDir = path.resolve(params.sourceDir);
  const validation = validateAndLoadWorkflowBundle(sourceDir);
  if (!validation.ok) {
    throw new WorkflowUpgradeError('WORKFLOW_UPGRADE_INVALID_SOURCE', validation.reason);
  }
  const files: WorkflowUpgradeFileReport[] = [];
  const manifest: Record<string, string> = {};
  const counts = Object.fromEntries(
    UPGRADE_CATEGORIES.map((category) => [category, 0])
  ) as Record<WorkflowUpgradeCategory, number>;

  const sourcePaths = listAllowedWorkflowFiles(sourceDir).sort();
  const sourceSet = new Set(sourcePaths);

  for (const relativePath of sourcePaths) {
    if (!isManagedSafeRelativePath(relativePath)) {
      continue;
    }
    const sourceFull = path.join(sourceDir, ...relativePath.split('/'));
    let sourceBytes: Buffer;
    try {
      sourceBytes = fs.readFileSync(sourceFull);
    } catch {
      throw new WorkflowUpgradeError(
        'WORKFLOW_UPGRADE_SOURCE_UNAVAILABLE',
        `当前工作流文件不可读：${relativePath}`
      );
    }
    const sourceHash = sha256(sourceBytes);
    const targetPath = resolveUpgradeTarget(targetDir, relativePath);

    let targetStat: fs.Stats | null = null;
    try {
      targetStat = fs.lstatSync(targetPath);
    } catch {
      targetStat = null;
    }

    if (!targetStat) {
      if (dryRun) {
        files.push({ path: relativePath, category: 'add' });
        counts.add += 1;
        manifest[relativePath] = sourceHash;
        continue;
      }
      const error = writeUpgradeTarget(targetPath, sourceBytes, null);
      if (error) {
        files.push({
          path: relativePath,
          category: 'failed',
          reason: error,
        });
        counts.failed += 1;
      } else {
        files.push({ path: relativePath, category: 'add' });
        counts.add += 1;
        manifest[relativePath] = sourceHash;
      }
      continue;
    }

    if (targetStat.isSymbolicLink() || !targetStat.isFile()) {
      files.push({
        path: relativePath,
        category: 'failed',
        reason: '目标路径不是普通文件（可能是目录或符号链接），已拒绝',
      });
      counts.failed += 1;
      continue;
    }

    let targetBytes: Buffer;
    try {
      targetBytes = fs.readFileSync(targetPath);
    } catch {
      files.push({
        path: relativePath,
        category: 'failed',
        reason: '目标文件无法读取，请检查权限',
      });
      counts.failed += 1;
      continue;
    }
    const targetHash = sha256(targetBytes);
    const previousHash = previousManifest[relativePath];

    if (previousHash && targetHash === sourceHash) {
      files.push({ path: relativePath, category: 'latest' });
      counts.latest += 1;
      manifest[relativePath] = sourceHash;
      continue;
    }

    if (previousHash && targetHash === previousHash) {
      if (dryRun) {
        files.push({ path: relativePath, category: 'update' });
        counts.update += 1;
        manifest[relativePath] = sourceHash;
        continue;
      }
      const error = writeUpgradeTarget(targetPath, sourceBytes, targetBytes);
      if (error) {
        files.push({
          path: relativePath,
          category: 'failed',
          reason: error,
        });
        counts.failed += 1;
        manifest[relativePath] = previousHash;
      } else {
        files.push({ path: relativePath, category: 'update' });
        counts.update += 1;
        manifest[relativePath] = sourceHash;
      }
      continue;
    }

    if (previousHash) {
      files.push({
        path: relativePath,
        category: 'modified',
        reason: '文件已被用户修改，保留不动',
      });
      counts.modified += 1;
      manifest[relativePath] = previousHash;
      continue;
    }

    files.push({
      path: relativePath,
      category: 'unmanaged',
      reason: '没有上次接入清单，保留现状',
    });
    counts.unmanaged += 1;
  }

  // 上次清单有、当前 bundle 没有：保留文件与清单条目，只报告
  for (const relativePath of Object.keys(previousManifest).sort()) {
    if (sourceSet.has(relativePath)) continue;
    files.push({
      path: relativePath,
      category: 'removed',
      reason: '上游已移除该文件，保留不动',
    });
    counts.removed += 1;
    manifest[relativePath] = previousManifest[relativePath];
  }

  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return {
    bundleVersion: params.bundleVersion,
    hasManifest: Object.keys(previousManifest).length > 0,
    files,
    counts,
    manifest,
  };
}

/** 只读预览：不写目标项目、不写清单 */
export function previewWorkflowUpgrade(
  params: WorkflowUpgradeParams
): WorkflowUpgradeReport {
  return planWorkflowUpgrade(params, true);
}

/** 执行升级：只写 add/update；返回新清单与分类报告 */
export function applyWorkflowUpgrade(
  params: WorkflowUpgradeParams
): WorkflowUpgradeReport {
  return planWorkflowUpgrade(params, false);
}

/**
 * 经主人弹窗二次确认后，按需将内置 coding_flow 安全接入目标项目目录：
 * - 校验目录属于白名单；
 * - 仅复制 AGENTS.md 与 .agents/ 下工作流文件，绝不混入 .git / __pycache__ 等无关文件；
 * - 严格跳过已存在的同名文件（绝不覆盖目标项目已有 AGENTS.md 或规则文件），并清晰回报已复制与已跳过清单。
 */
export function injectWorkflowSafely(params: {
  targetDir: string;
  pathGuard: PathGuard;
  sourceDir?: string;
  confirmed: boolean;
}): InjectWorkflowResp {
  if (params.confirmed !== true) {
    throw new Error('必须经显式二次确认（confirmed=true）后才允许将工作流接入目标项目');
  }
  const safeTarget = params.pathGuard.assertAuthorized(params.targetDir);
  const srcRoot = path.resolve(params.sourceDir ?? resolveBuiltinCodingFlowDir());
  const validation = validateAndLoadWorkflowBundle(srcRoot);
  if (!validation.ok) {
    throw new Error(validation.reason);
  }

  const allFiles = listAllowedWorkflowFiles(srcRoot);
  const copiedFiles: string[] = [];
  const skippedExistingFiles: string[] = [];
  const manifest: Record<string, string> = {};

  for (const rel of allFiles) {
    const srcFile = path.join(srcRoot, rel);
    const dstFile = params.pathGuard.assertAuthorized(rel, safeTarget);
    if (fs.existsSync(dstFile)) {
      skippedExistingFiles.push(rel);
      continue;
    }
    const content = fs.readFileSync(srcFile);
    fs.mkdirSync(path.dirname(dstFile), { recursive: true });
    fs.writeFileSync(dstFile, content);
    copiedFiles.push(rel);
    manifest[rel] = sha256(content);
  }

  return {
    copiedFiles,
    skippedExistingFiles,
    manifest,
    bundleVersion: computeWorkflowBundleVersion(srcRoot),
  };
}
