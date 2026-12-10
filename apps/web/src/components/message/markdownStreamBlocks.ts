/**
 * 流式 Markdown 分块（apps/web）
 * 按空行把文本切成「可以独立渲染」的块，已完成的块不再重复解析。
 * 参考 T3 Code 的 ChatMarkdown 思路（MIT），按 NBot 需要做简化：
 * - 代码围栏内不切；
 * - 空行后的缩进/列表续行不切；
 * - 原始 HTML、脚注、数学等跨块语法直接返回 null，交给整段渲染。
 */

const DOCUMENT_WIDE_SYNTAX = /^ {0,3}(?:<[A-Za-z!?/]|:::|\$\$|\\\[)|\[\^/m;
const REFERENCE_DEFINITION =
  /^ {0,3}\[(?:\\[\s\S]|[^[\]\\])+\]:/m;
const BLANK_LINE = /^[ \t]*$/;
const CONTINUATION = /^(?:[ \t]|(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$))/;
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})[^\n]*$/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;

interface FenceState {
  char: string;
  length: number;
}

function nextFenceState(
  line: string,
  current: FenceState | null
): FenceState | null {
  if (current) {
    const close = FENCE_CLOSE.exec(line)?.[1];
    if (
      close &&
      close[0] === current.char &&
      close.length >= current.length
    ) {
      return null;
    }
    return current;
  }
  const open = FENCE_OPEN.exec(line)?.[1];
  return open ? { char: open[0], length: open.length } : null;
}

/** 最后一段代码围栏是否仍未闭合；流式时用于先按纯文本展示 */
export function hasUnclosedFence(text: string): boolean {
  let fence: FenceState | null = null;
  for (const line of text.split('\n')) {
    fence = nextFenceState(line, fence);
  }
  return fence !== null;
}

/**
 * 返回可独立渲染的 Markdown 块；遇到跨块语法时返回 null。
 * 块之间不包含分隔的空行，渲染时由容器负责间距。
 */
export function splitMarkdownBlocks(text: string): string[] | null {
  if (!text) return [];
  if (
    text.includes('\r') ||
    DOCUMENT_WIDE_SYNTAX.test(text) ||
    REFERENCE_DEFINITION.test(text)
  ) {
    return null;
  }

  const blocks: string[] = [];
  let fence: FenceState | null = null;
  let blockStart = 0;
  let lineStart = 0;
  let afterBlankLine = false;

  for (const line of text.split('\n')) {
    const currentLineStart = lineStart;
    lineStart += line.length + 1;

    if (fence) {
      fence = nextFenceState(line, fence);
      afterBlankLine = false;
      continue;
    }

    if (BLANK_LINE.test(line)) {
      afterBlankLine = true;
      continue;
    }

    if (
      afterBlankLine &&
      currentLineStart > blockStart &&
      !CONTINUATION.test(line)
    ) {
      blocks.push(text.slice(blockStart, currentLineStart).trimEnd());
      blockStart = currentLineStart;
    }
    afterBlankLine = false;
    fence = nextFenceState(line, fence);
  }

  blocks.push(text.slice(blockStart).trimEnd());
  return blocks.filter((block) => block.trim().length > 0);
}
