/** 仅在 PDF 工作线程中运行。读取 PDF 已有的文字，不渲染页面或执行附件内容。 */
import { registerHooks } from 'node:module';
import { parentPort, workerData } from 'node:worker_threads';
import type { ChatPdfExtraction } from './chatPdfReader.js';

// pdf.js 在加载时会尝试初始化原生画布。纯文本线程只需要其渲染模块的空矩阵占位。
Object.defineProperty(globalThis, 'DOMMatrix', { value: class UnusedRenderMatrix {} });
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === '@napi-rs/canvas') throw new Error('PDF text reader cannot render');
  return nextResolve(specifier, context);
} });
const { PDFParse, PasswordException } = await import('pdf-parse');

const { bytes, maxPages, maxTextBytes } = workerData as {
  bytes: Uint8Array;
  maxPages: number;
  maxTextBytes: number;
};

async function extractText(): Promise<ChatPdfExtraction> {
  // 只认 PDF 签名，文件后缀和 Content-Type 不作为判断依据。
  if (!/^%PDF-\d\.\d/.test(Buffer.from(bytes.subarray(0, 8)).toString('ascii'))) {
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
    if (info.total > maxPages) return { failure: 'PDF_TOO_MANY_PAGES' };
    if (info.total < 1) return { failure: 'PDF_INVALID' };

    let text = '';
    let usedBytes = 0;
    for (let page = 1; page <= info.total; page++) {
      const result = await parser.getText({ partial: [page], parseHyperlinks: false });
      const pageText = (result.pages[0]?.text ?? '').replaceAll('\0', '').trim();
      if (!pageText) continue;

      // 逐字符计 UTF-8，后续空白不会把恰好到达上限的文件标成截断。
      const segment = text ? `\n\n${pageText}` : pageText;
      for (const char of segment) {
        const charBytes = Buffer.byteLength(char);
        if (usedBytes + charBytes > maxTextBytes) {
          return { text: text.trimEnd(), pageCount: info.total, truncated: true };
        }
        text += char;
        usedBytes += charBytes;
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
