/**
 * 纯 JS 逐行 Unified Diff 生成器（packages/worker）
 * 职责：在文件实际落盘或删除前，基于 LCS 精确比对旧/新内容并输出标准 Unified Diff 供三端手机卡片逐行审查。
 */

interface DiffOp {
  type: 'equal' | 'del' | 'add';
  line: string;
}

function splitLines(text: string): string[] {
  if (text.length === 0) return [];
  const normalized = text.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines;
}

/** 计算两段文本行的 LCS 差异序列（对超大文件自动回退按段直出，避免 O(N*M) 内存峰值） */
function computeLineOps(oldLines: string[], newLines: string[]): DiffOp[] {
  const n = oldLines.length;
  const m = newLines.length;

  if (n * m > 250_000) {
    return [
      ...oldLines.map((line): DiffOp => ({ type: 'del', line })),
      ...newLines.map((line): DiffOp => ({ type: 'add', line })),
    ];
  }

  const dp: Uint32Array[] = Array.from(
    { length: n + 1 },
    () => new Uint32Array(m + 1)
  );

  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      if (oldLines[i] === newLines[j]) {
        dp[i][j] = dp[i + 1][j + 1] + 1;
      } else {
        dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
      }
    }
  }

  const ops: DiffOp[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (oldLines[i] === newLines[j]) {
      ops.push({ type: 'equal', line: oldLines[i] });
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ type: 'del', line: oldLines[i] });
      i += 1;
    } else {
      ops.push({ type: 'add', line: newLines[j] });
      j += 1;
    }
  }
  while (i < n) {
    ops.push({ type: 'del', line: oldLines[i] });
    i += 1;
  }
  while (j < m) {
    ops.push({ type: 'add', line: newLines[j] });
    j += 1;
  }
  return ops;
}

/** 生成标准 Unified Diff 文本（含文件头与 @@ 行号块），无差异时返回空提示 */
export function buildUnifiedDiff(
  displayPath: string,
  oldContent: string | null,
  newContent: string | null
): string {
  const safePath = displayPath.replace(/\\/g, '/');
  const oldLines = oldContent !== null ? splitLines(oldContent) : [];
  const newLines = newContent !== null ? splitLines(newContent) : [];

  const ops = computeLineOps(oldLines, newLines);
  const hasChange = ops.some((op) => op.type !== 'equal');
  if (!hasChange) {
    return `--- a/${safePath}\n+++ b/${safePath}\n（文件内容无变化）`;
  }

  const headerOld = oldContent === null ? '/dev/null' : `a/${safePath}`;
  const headerNew = newContent === null ? '/dev/null' : `b/${safePath}`;
  const bodyLines = ops.map((op) => {
    if (op.type === 'del') return `-${op.line}`;
    if (op.type === 'add') return `+${op.line}`;
    return ` ${op.line}`;
  });

  const oldStart = oldLines.length === 0 ? 0 : 1;
  const newStart = newLines.length === 0 ? 0 : 1;

  return [
    `--- ${headerOld}`,
    `+++ ${headerNew}`,
    `@@ -${oldStart},${oldLines.length} +${newStart},${newLines.length} @@`,
    ...bodyLines,
  ].join('\n');
}
