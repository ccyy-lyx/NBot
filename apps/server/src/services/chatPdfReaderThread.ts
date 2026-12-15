/** 仅在 PDF 工作线程中运行。读取 PDF 已有的文字，不渲染页面或执行附件内容。 */
import { registerHooks } from 'node:module';
import { parentPort, workerData } from 'node:worker_threads';
import { inflateSync } from 'node:zlib';
import type { ChatPdfExtraction, ChatPdfPolicy } from './chatPdfReader.js';

// pdf.js 在加载时会尝试初始化原生画布。纯文本线程只需要其渲染模块的空矩阵占位。
Object.defineProperty(globalThis, 'DOMMatrix', { value: class UnusedRenderMatrix {} });
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === '@napi-rs/canvas') throw new Error('PDF text reader cannot render');
  return nextResolve(specifier, context);
} });
const { PDFParse, PasswordException } = await import('pdf-parse');

const { bytes, policy } = workerData as {
  bytes: Uint8Array;
  policy: ChatPdfPolicy;
};

// 在进入 pdf.js 前对每个字节流实施强制展开上限，避免小压缩高展开样本耗尽共享进程内存。
// V8 旧生代限制不覆盖外部 ArrayBuffer，因此这里直接在字节流/过滤解压缩层截断。
const MAX_STREAM_DECODED_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_DECODED_BYTES = 24 * 1024 * 1024;
const MAX_STREAM_COUNT = 4096;
const MAX_INDIRECT_OBJECTS = 50_000;
const STREAM_KEYWORD = Buffer.from('stream', 'ascii');
const ENDSTREAM_KEYWORD = Buffer.from('endstream', 'ascii');

function isPdfWhitespace(byte: number): boolean {
  return byte === 0x00 || byte === 0x09 || byte === 0x0a || byte === 0x0c || byte === 0x0d || byte === 0x20;
}

function isDelimiter(byte: number): boolean {
  return byte === 0x28 || byte === 0x29 || byte === 0x3c || byte === 0x3e || byte === 0x5b ||
    byte === 0x5d || byte === 0x7b || byte === 0x7d || byte === 0x2f || byte === 0x25;
}

function isTokenByte(byte: number): boolean {
  return !isPdfWhitespace(byte) && !isDelimiter(byte);
}

function decodePdfName(raw: string): string {
  return raw.replace(/#([0-9a-fA-F]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}

function findDictionaryStart(buffer: Buffer, streamIndex: number): number {
  let cursor = streamIndex - 1;
  while (cursor >= 0 && isPdfWhitespace(buffer[cursor]!)) cursor--;
  if (cursor < 1 || buffer[cursor] !== 0x3e || buffer[cursor - 1] !== 0x3e) return -1;
  let depth = 0;
  let index = cursor;
  while (index >= 1) {
    if (buffer[index] === 0x3e && buffer[index - 1] === 0x3e) {
      depth++;
      index -= 2;
    } else if (buffer[index] === 0x3c && buffer[index - 1] === 0x3c) {
      depth--;
      if (depth === 0) return index - 1;
      index -= 2;
    } else {
      index -= 1;
    }
  }
  return -1;
}

function resolveStreamLength(buffer: Buffer, dictText: string): number | undefined {
  const match = /\/Length\s+(\d+)(?:\s+(\d+)\s+R)?/.exec(dictText);
  if (!match) return undefined;
  if (!match[2]) return Number(match[1]);
  const needle = Buffer.from(`${match[1]} ${match[2]} obj`, 'ascii');
  let from = 0;
  while (from < buffer.length) {
    const at = buffer.indexOf(needle, from);
    if (at < 0) return undefined;
    from = at + 1;
    if (at > 0 && !isPdfWhitespace(buffer[at - 1]!) && !isDelimiter(buffer[at - 1]!)) continue;
    let cursor = at + needle.length;
    while (cursor < buffer.length && isPdfWhitespace(buffer[cursor]!)) cursor++;
    let digits = '';
    while (cursor < buffer.length && buffer[cursor]! >= 0x30 && buffer[cursor]! <= 0x39) {
      digits += String.fromCharCode(buffer[cursor]!);
      cursor++;
    }
    if (digits && (cursor >= buffer.length || isPdfWhitespace(buffer[cursor]!) || buffer[cursor] === 0x65)) {
      return Number(digits);
    }
  }
  return undefined;
}

function decodeRunLengthBounded(input: Buffer, limit: number): Buffer | 'limit' | undefined {
  const chunks: Buffer[] = [];
  let total = 0;
  let index = 0;
  while (index < input.length) {
    const length = input[index++]!;
    if (length === 128) break;
    if (length < 128) {
      const take = Math.min(length + 1, input.length - index);
      if (total + take > limit) return 'limit';
      chunks.push(input.subarray(index, index + take));
      index += take;
      total += take;
    } else {
      if (index >= input.length) break;
      const count = 257 - length;
      if (total + count > limit) return 'limit';
      chunks.push(Buffer.alloc(count, input[index++]!));
      total += count;
    }
  }
  return Buffer.concat(chunks, total);
}

function decodeAsciiHexBounded(input: Buffer, limit: number): Buffer | 'limit' | undefined {
  const out: number[] = [];
  let high: number | undefined;
  for (const byte of input) {
    if (byte === 0x3e) break;
    if (isPdfWhitespace(byte)) continue;
    const value = byte >= 0x30 && byte <= 0x39 ? byte - 0x30
      : byte >= 0x41 && byte <= 0x46 ? byte - 0x37
        : byte >= 0x61 && byte <= 0x66 ? byte - 0x57 : undefined;
    if (value === undefined) return undefined;
    if (high === undefined) {
      high = value;
    } else {
      if (out.length >= limit) return 'limit';
      out.push((high << 4) | value);
      high = undefined;
    }
  }
  if (high !== undefined) {
    if (out.length >= limit) return 'limit';
    out.push(high << 4);
  }
  return Buffer.from(out);
}

function decodeAscii85Bounded(input: Buffer, limit: number): Buffer | 'limit' | undefined {
  const chunks: Buffer[] = [];
  let total = 0;
  const group: number[] = [];
  const emit = (count: number) => {
    const value = (((group[0]! * 85 + group[1]!) * 85 + group[2]!) * 85 + group[3]!) * 85 + group[4]!;
    const bytes = [
      Math.floor(value / 0x1000000) & 0xff,
      Math.floor(value / 0x10000) & 0xff,
      Math.floor(value / 0x100) & 0xff,
      value & 0xff,
    ].slice(0, count);
    if (total + bytes.length > limit) return false;
    chunks.push(Buffer.from(bytes));
    total += bytes.length;
    return true;
  };
  for (const byte of input) {
    if (isPdfWhitespace(byte)) continue;
    if (byte === 0x7e) break; // ~>
    if (byte === 0x7a && group.length === 0) { // z
      if (total + 4 > limit) return 'limit';
      chunks.push(Buffer.alloc(4));
      total += 4;
      continue;
    }
    if (byte < 0x21 || byte > 0x75) return undefined;
    group.push(byte - 0x21);
    if (group.length === 5) {
      if (!emit(4)) return 'limit';
      group.length = 0;
    }
  }
  if (group.length > 1) {
    const count = group.length - 1;
    while (group.length < 5) group.push(84);
    if (!emit(count)) return 'limit';
  } else if (group.length === 1) {
    return undefined;
  }
  return Buffer.concat(chunks, total);
}

function decodeLzwBounded(input: Buffer, limit: number): Buffer | 'limit' | undefined {
  let bitPos = 0;
  const totalBits = input.length * 8;
  const readBits = (count: number): number => {
    if (bitPos + count > totalBits) return -1;
    let value = 0;
    for (let index = 0; index < count; index++) {
      const bit = (input[bitPos >> 3]! >> (7 - (bitPos & 7))) & 1;
      value = (value << 1) | bit;
      bitPos++;
    }
    return value;
  };
  let codeSize = 9;
  let nextCode = 258;
  let dict: Array<Buffer | undefined> = [];
  const reset = () => {
    dict = new Array<Buffer | undefined>(4096);
    for (let index = 0; index < 256; index++) dict[index] = Buffer.from([index]);
    nextCode = 258;
    codeSize = 9;
  };
  reset();
  let previous: Buffer | undefined;
  const chunks: Buffer[] = [];
  let total = 0;
  while (true) {
    const code = readBits(codeSize);
    if (code < 0) break;
    if (code === 256) { reset(); previous = undefined; continue; }
    if (257 === code) break;
    let entry: Buffer | undefined;
    if (code < nextCode) {
      entry = dict[code];
    } else if (code === nextCode && previous) {
      entry = Buffer.concat([previous, previous.subarray(0, 1)]);
    }
    if (!entry) return undefined;
    total += entry.length;
    if (total > limit) return 'limit';
    chunks.push(entry);
    if (previous && nextCode < 4096) {
      dict[nextCode++] = Buffer.concat([previous, entry.subarray(0, 1)]);
      if (nextCode + 1 === 1 << codeSize && codeSize < 12) codeSize++;
    }
    previous = entry;
  }
  return Buffer.concat(chunks, total);
}

/** 返回 false 表示流展开超出单次或累计硬上限。 */
function withinPdfExpansionLimits(input: Uint8Array): boolean {
  const buffer = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  let remaining = MAX_TOTAL_DECODED_BYTES;
  let streams = 0;
  let cursor = 0;
  while (cursor < buffer.length) {
    const keywordAt = buffer.indexOf(STREAM_KEYWORD, cursor);
    if (keywordAt < 0) break;
    cursor = keywordAt + STREAM_KEYWORD.length;
    const previous = keywordAt > 0 ? buffer[keywordAt - 1]! : 0;
    const next = keywordAt + STREAM_KEYWORD.length < buffer.length
      ? buffer[keywordAt + STREAM_KEYWORD.length]! : 0;
    if (isTokenByte(previous) || isTokenByte(next)) continue;

    let dataStart: number;
    if (next === 0x0d && buffer[keywordAt + 7] === 0x0a) dataStart = keywordAt + 8;
    else if (next === 0x0a) dataStart = keywordAt + 7;
    else if (next === 0x0d) dataStart = keywordAt + 7;
    else continue;

    const dictStart = findDictionaryStart(buffer, keywordAt);
    if (dictStart < 0) continue;
    streams += 1;
    if (streams > MAX_STREAM_COUNT) return false;

    const dictText = buffer.toString('latin1', dictStart, keywordAt);
    const filterMatch = /\/Filter\s*(\[[^\]]*\]|\/[^\s/<>[\]()]+)/.exec(dictText);
    if (!filterMatch) continue;
    const filters = [...filterMatch[1]!.matchAll(/\/([^\s/<>[\]()]+)/g)].map((match) => decodePdfName(match[1]!));
    if (filters.length === 0) continue;

    const length = resolveStreamLength(buffer, dictText);
    let dataEnd: number;
    if (length !== undefined && dataStart + length <= buffer.length) {
      dataEnd = dataStart + length;
    } else {
      const endAt = buffer.indexOf(ENDSTREAM_KEYWORD, dataStart);
      if (endAt < 0) continue;
      dataEnd = endAt;
      if (dataEnd > dataStart && buffer[dataEnd - 1] === 0x0a) dataEnd--;
      if (dataEnd > dataStart && buffer[dataEnd - 1] === 0x0d) dataEnd--;
    }

    let data: Buffer = buffer.subarray(dataStart, dataEnd);
    for (const filter of filters) {
      const budget = Math.min(MAX_STREAM_DECODED_BYTES, remaining);
      if (budget <= 0) return false;
      let decoded: Buffer | undefined;
      if (filter === 'FlateDecode' || filter === 'Fl') {
        try {
          decoded = inflateSync(data, { maxOutputLength: budget + 1 });
        } catch (error) {
          if ((error as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE') return false;
          break;
        }
        if (decoded.length > budget) return false;
      } else if (filter === 'LZWDecode' || filter === 'LZW') {
        const result = decodeLzwBounded(data, budget);
        if (result === 'limit') return false;
        if (!result) break;
        decoded = result;
      } else if (filter === 'RunLengthDecode' || filter === 'RL') {
        const result = decodeRunLengthBounded(data, budget);
        if (result === 'limit') return false;
        if (!result) break;
        decoded = result;
      } else if (filter === 'ASCIIHexDecode' || filter === 'AHx') {
        const result = decodeAsciiHexBounded(data, budget);
        if (result === 'limit') return false;
        if (!result) break;
        decoded = result;
      } else if (filter === 'ASCII85Decode' || filter === 'A85') {
        const result = decodeAscii85Bounded(data, budget);
        if (result === 'limit') return false;
        if (!result) break;
        decoded = result;
      } else if (filter === 'Crypt') {
        continue;
      } else {
        // 图像类编码不再向下展开；其余未知滤镜交给解析器按非法 PDF 处理。
        break;
      }
      if (!decoded) break;
      if (decoded.length > budget) return false;
      remaining -= decoded.length;
      data = decoded;
    }
  }

  const latin = buffer.toString('latin1');
  let objectCount = 0;
  const objectPattern = /\d+\s+\d+\s+obj\b/g;
  while (objectPattern.exec(latin)) {
    objectCount += 1;
    if (objectCount > MAX_INDIRECT_OBJECTS) return false;
  }
  return true;
}

function appendNormalized(state: { text: string }, raw: string, limit: number): boolean {
  const collapsed = raw.replaceAll('\0', '').replace(/\s+/g, ' ');
  for (const character of collapsed) {
    if (character === ' ') {
      if (!state.text || state.text.endsWith(' ')) continue;
      state.text += ' ';
    } else {
      state.text += character;
    }
    if (state.text.length >= limit + 1) return true;
  }
  return false;
}

async function extractText(): Promise<ChatPdfExtraction> {
  // 只认 PDF 签名，文件后缀和 Content-Type 不作为判断依据。
  if (!/^%PDF-\d\.\d/.test(Buffer.from(bytes.subarray(0, 8)).toString('ascii'))) {
    return { failure: 'PDF_INVALID' };
  }
  if (!withinPdfExpansionLimits(bytes)) {
    return { failure: 'PDF_INVALID' };
  }
  const parser = new PDFParse({
    data: bytes,
    verbosity: 0,
    enableXfa: false,
    isEvalSupported: false,
    useWorkerFetch: false,
    disableFontFace: true,
    useSystemFonts: false,
    useWasm: false,
    stopAtErrors: true,
  });
  try {
    const info = await parser.getInfo({ parsePageInfo: false });
    if (info.info?.EncryptFilterName) return { failure: 'PDF_ENCRYPTED' };
    if (info.total > policy.maxPages) return { failure: 'PDF_TOO_MANY_PAGES' };
    if (info.total < 1) return { failure: 'PDF_INVALID' };

    if (policy.textLimit.unit === 'normalized-chars') {
      // 公开链接保持原有“提取 → 空白归一 → 8000 字符”展示语义，避免先按字节截断中文。
      const limit = policy.textLimit.value;
      const state = { text: '' };
      for (let page = 1; page <= info.total; page++) {
        const result = await parser.getText({ partial: [page], parseHyperlinks: false });
        const pageText = result.pages[0]?.text ?? '';
        const segment = state.text ? `\n\n${pageText}` : pageText;
        const reached = appendNormalized(state, segment, limit);
        if (reached) return { text: state.text.slice(0, limit), pageCount: info.total, truncated: true };
      }
      const normalized = state.text.trimEnd();
      return { text: normalized.slice(0, limit), pageCount: info.total, truncated: normalized.length > limit };
    }

    const maxTextBytes = policy.textLimit.value;
    let text = '';
    let usedBytes = 0;
    for (let page = 1; page <= info.total; page++) {
      const result = await parser.getText({ partial: [page], parseHyperlinks: false });
      const pageText = (result.pages[0]?.text ?? '').replaceAll('\0', '').trim();
      if (!pageText) continue;

      // 逐字符计 UTF-8，后续空白不会把恰好到达上限的文件标成截断。
      const segment = text ? `\n\n${pageText}` : pageText;
      for (const character of segment) {
        const characterBytes = Buffer.byteLength(character);
        if (usedBytes + characterBytes > maxTextBytes) {
          return { text: text.trimEnd(), pageCount: info.total, truncated: true };
        }
        text += character;
        usedBytes += characterBytes;
      }
    }
    return { text, pageCount: info.total, truncated: false };
  } catch (error) {
    return { failure: error instanceof PasswordException ? 'PDF_ENCRYPTED' : 'PDF_INVALID' };
  } finally {
    await parser.destroy();
  }
}

parentPort!.postMessage(await extractText());
