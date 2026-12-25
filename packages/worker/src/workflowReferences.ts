import { posix } from 'node:path';
import { CODING_FLOW_PROJECT_BASELINE, CODING_FLOW_REQUIRED_FILES } from '@nbot/shared';

/** 将文档引用解析为清单键。只查包内的相对路径，不跟随 URL 或访问目标项目。 */
function resolveReference(document: string, reference: string): string | null {
  let target = reference.trim().split(/[?#]/, 1)[0];
  if (!target) return null;
  try {
    target = decodeURIComponent(target).replaceAll('\\', '/');
  } catch {
    // 本地文件名可以包含字面量百分号。
  }
  if (/^(?:[a-z]+:|\/)/i.test(target) || /[<>〈〉*|]/.test(target)) return null;
  const relative = target.replace(/^\.\//, '');
  const name = relative.startsWith('.agents/')
    ? posix.normalize(relative)
    : posix.join(posix.dirname(document), relative);
  if (name === CODING_FLOW_PROJECT_BASELINE || !posix.extname(name)) return null;
  return name === 'AGENTS.md' || name.startsWith('.agents/') ? name : null;
}

/** 当前随包 Python 脚本的本地导入。只在脚本实际导入时要求相应文件，兼容旧脚本。 */
function* scriptDependencies(file: string, text: string): Iterable<string> {
  for (const match of text.matchAll(/^\s*(?:from|import)\s+(review_scope|review_records|issue_dispositions)\b/gm)) {
    const dir = match[1] === 'review_scope' ? '.agents/skills/_shared' : posix.dirname(file);
    yield `${dir}/${match[1]}.py`;
  }
}

/** 使用同一套引用规则检查内存中的 GitHub 快照与本地受管清单。Set 同时处理重复引用和环。 */
export function inspectWorkflowReferences(read: (file: string) => string | undefined) {
  const required = new Set<string>(CODING_FLOW_REQUIRED_FILES);
  const documents = new Map<string, string>();
  const missingFiles: string[] = [];
  for (const file of required) {
    const text = read(file);
    if (!text?.trim() || text.includes('\0')) {
      missingFiles.push(file);
      continue;
    }
    documents.set(file, text);
    if (file.endsWith('.py')) {
      for (const dependency of scriptDependencies(file, text)) required.add(dependency);
      continue;
    }
    if (!/\.md(?:own)?$/i.test(file)) continue;
    // Markdown 链接相对于引用文档，内联路径只认工作流目录，避免误认项目文档和开发样例。
    const links = text.matchAll(/\]\(\s*<?([^()\r\n>]+?)>?(?:\s+"[^"\r\n]*")?\)/g);
    const paths = text.matchAll(/`((?:\.\.?\/)*(?:\.agents|resources|scripts|_shared|rules|skills)\/[^`\r\n]+)`/g);
    for (const match of [...links, ...paths]) {
      const dependency = resolveReference(file, match[1]);
      if (dependency) required.add(dependency);
    }
  }
  return { documents, missingFiles };
}
