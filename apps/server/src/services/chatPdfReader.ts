/** 本地上传与公开链接共用的有界 PDF 工作线程入口。 */
import { existsSync } from 'node:fs';
import { Worker } from 'node:worker_threads';
import type { PdfFailure } from '@nbot/shared';
import { pdfError } from '../lib/errors.js';

export const CHAT_PDF_MAX_BYTES = 5_000_000;
export const CHAT_PDF_MAX_PAGES = 50;
export const CHAT_PDF_MAX_TEXT_BYTES = 16_000;
export const LINK_PDF_MAX_BYTES = 1_000_000;
/** 公开链接不再套用本地附件 50 页上限，仍受网络字节、时间与展开资源上界约束。 */
export const LINK_PDF_MAX_PAGES = 10_000;
export const LINK_PDF_MAX_TEXT_CHARS = 8_000;
const READ_TIMEOUT_MS = 10_000;
const MAX_READERS = 2;
let activeReaders = 0;

export type ChatPdfTextLimit =
  | { unit: 'utf8-bytes'; value: number }
  | { unit: 'normalized-chars'; value: number };

/** 调用方必须显式选择策略，避免本地附件与公开链接互相套用限额。 */
export interface ChatPdfPolicy {
  maxBytes: number;
  maxPages: number;
  textLimit: ChatPdfTextLimit;
}

export const LOCAL_CHAT_PDF_POLICY: ChatPdfPolicy = Object.freeze({
  maxBytes: CHAT_PDF_MAX_BYTES,
  maxPages: CHAT_PDF_MAX_PAGES,
  textLimit: Object.freeze({ unit: 'utf8-bytes' as const, value: CHAT_PDF_MAX_TEXT_BYTES }),
});

export const LINK_CHAT_PDF_POLICY: ChatPdfPolicy = Object.freeze({
  maxBytes: LINK_PDF_MAX_BYTES,
  maxPages: LINK_PDF_MAX_PAGES,
  textLimit: Object.freeze({ unit: 'normalized-chars' as const, value: LINK_PDF_MAX_TEXT_CHARS }),
});

export type ChatPdfExtraction =
  | { text: string; pageCount: number; truncated: boolean }
  | { failure: PdfFailure };

const compiledThread = new URL('./chatPdfReaderThread.js', import.meta.url);
const thread = existsSync(compiledThread)
  ? compiledThread
  : new URL('./chatPdfReaderThread.ts', import.meta.url);

/** 转移独占缓冲区，等待线程退出才归还并发名额。 */
export async function readChatPdf(
  bytes: Uint8Array<ArrayBuffer>,
  signal?: AbortSignal,
  timeoutMs = READ_TIMEOUT_MS,
  policy: ChatPdfPolicy = LOCAL_CHAT_PDF_POLICY
): Promise<Extract<ChatPdfExtraction, { text: string }>> {
  if (signal?.aborted) throw pdfError('PDF_INTERRUPTED');
  if (bytes.byteLength > policy.maxBytes) throw pdfError('PDF_TOO_LARGE');
  if (activeReaders >= MAX_READERS) throw pdfError('PDF_BUSY');

  activeReaders++;
  let worker: Worker | undefined;
  let timeout: NodeJS.Timeout | undefined;
  let abort: (() => void) | undefined;
  try {
    const result = await new Promise<ChatPdfExtraction>((resolve) => {
      const deadline = performance.now() + timeoutMs;
      timeout = setTimeout(() => resolve({ failure: 'PDF_TIMEOUT' }), timeoutMs);
      abort = () => resolve({ failure: 'PDF_INTERRUPTED' });
      signal?.addEventListener('abort', abort, { once: true });
      worker = new Worker(thread, {
        // Node 24 在开发模式直接运行源码，部署使用编译后的同名文件。
        execArgv: [],
        workerData: { bytes, policy },
        transferList: [bytes.buffer],
        resourceLimits: { maxOldGenerationSizeMb: 128 },
        stdout: true,
        stderr: true,
      });
      // PDF 内的内容与解析器诊断都不进入 Hub 日志。
      worker.stdout.resume();
      worker.stderr.resume();
      worker.once('message', (message: ChatPdfExtraction) => resolve(
        performance.now() >= deadline ? { failure: 'PDF_TIMEOUT' } : message
      ));
      worker.once('error', () => resolve({ failure: 'PDF_INVALID' }));
      worker.once('exit', () => resolve({ failure: 'PDF_INTERRUPTED' }));
    });
    if ('failure' in result) throw pdfError(result.failure);
    if (signal?.aborted) throw pdfError('PDF_INTERRUPTED');
    return result;
  } finally {
    clearTimeout(timeout);
    if (abort) signal?.removeEventListener('abort', abort);
    try {
      await worker?.terminate();
    } finally {
      activeReaders--;
    }
  }
}
