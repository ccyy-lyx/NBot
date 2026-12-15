import { useEffect, useRef, useState } from 'react';
import type { ChatPdfDraftDto } from '@nbot/shared';
import { ApiClientError, type NBotApiClient } from '../lib/api';

const FORBIDDEN = '你无权在此会话中使用这个附件';
const UNREAD = '无法读取这个 PDF，请重新选择文件';
const TIMEOUT = '读取 PDF 超时，请拆分文件后重试';
const failureText: ReadonlyMap<string, string> = new Map([
  ['PDF_TOO_LARGE', 'PDF 最大支持 5 MB，请拆分文件后重试'],
  ['PDF_TOO_MANY_PAGES', 'PDF 最多支持 50 页，请拆分文件后重试'],
  ['PDF_ENCRYPTED', '这个 PDF 受密码保护，请换成未加密的文件'],
  ['PDF_INVALID', '无法读取这个 PDF，请检查文件是否损坏'],
  ['PDF_TIMEOUT', TIMEOUT],
  ['PDF_INTERRUPTED', 'PDF 上传或读取中断，请重新选择文件'],
  ['PDF_BUSY', '当前正在处理其他 PDF，请稍后重试'],
  ['PDF_DRAFT_EXPIRED', '这个 PDF 草稿已过期，请重新选择文件'],
  ['PDF_DRAFT_USED', '这个 PDF 草稿已经发送，请重新选择文件'],
  ['PDF_DRAFT_NOT_READY', '这个 PDF 草稿还无法发送，请重新读取'],
]);

/** 附件错误只使用本地固定提示，权限失败隐藏草稿元数据。 */
export function pdfSendError(error: unknown): string | undefined {
  if (!(error instanceof ApiClientError)) return undefined;
  if (error.status === 403) return FORBIDDEN;
  return failureText.get(error.code);
}

type DraftView =
  | { status: 'uploading'; percent: number | null }
  | { status: 'reading' }
  | { status: 'readable' | 'no_text'; details: ChatPdfDraftDto }
  | { status: 'unread'; message: string };

interface UploadAttempt {
  conversationId: string;
  id: string;
  file: File;
  controller: AbortController;
  sending: boolean;
}

function newDraftId(): string {
  // Web 可从 HTTP 打开，此时浏览器可能只提供 getRandomValues。
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function waitForReading(signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, 400);
    signal.addEventListener('abort', abort, { once: true });
  });
}

function cancelAttempt(api: NBotApiClient, attempt: UploadAttempt) {
  attempt.controller.abort();
  // 发消息的事务已经开始时先等回执，避免取消与服务端绑定争抢同一草稿。
  if (!attempt.sending) {
    void api.cancelChatPdfDraft(attempt.conversationId, attempt.id).catch(() => {
      // 本地已移除，离线或已到期的草稿仍由服务端到期清理。
    });
  }
}

/** 一个聊天输入框持有一份 PDF 草稿，由会话切换和发送回执结束它的生命周期。 */
export function useChatPdfDraft(api: NBotApiClient, conversationId?: string) {
  const current = useRef<UploadAttempt | null>(null);
  const [state, setState] = useState<{ attempt: UploadAttempt; view: DraftView } | null>(null);
  const view = state && state.attempt.conversationId === conversationId ? state.view : null;

  useEffect(() => () => {
    const attempt = current.current;
    if (!attempt || attempt.conversationId !== conversationId) return;
    current.current = null;
    cancelAttempt(api, attempt);
  }, [api, conversationId]);

  const remove = (expectedId?: string) => {
    const attempt = current.current;
    if (expectedId && attempt?.id !== expectedId) return;
    current.current = null;
    setState(null);
    if (attempt) cancelAttempt(api, attempt);
  };

  const select = async (file: File) => {
    if (!conversationId) return;
    remove();
    const attempt = { conversationId, id: newDraftId(), file, controller: new AbortController(), sending: false };
    current.current = attempt;
    const signal = attempt.controller.signal;
    const update = (next: DraftView) => {
      if (current.current === attempt) setState({ attempt, view: next });
    };
    update({ status: 'uploading', percent: null });

    try {
      let details: ChatPdfDraftDto | undefined;
      try {
        details = await api.uploadChatPdfDraft(conversationId, attempt.id, file, {
          signal,
          onProgress: (percent) => update({ status: 'uploading', percent }),
          onUploaded: () => update({ status: 'reading' }),
        });
      } catch (error) {
        // 回执丢失或同一上传在途时查原编号，用户明确换文件或重试才分配新编号。
        if (!(error instanceof ApiClientError) ||
          (error.status !== 0 && error.code !== 'PDF_DRAFT_NOT_READY')) throw error;
      }

      const deadline = Date.now() + 15_000;
      while (!details || details.status === 'uploading' || details.status === 'reading') {
        signal.throwIfAborted();
        if (Date.now() >= deadline) {
          update({ status: 'unread', message: TIMEOUT });
          return;
        }
        update(details?.status === 'uploading' ? { status: 'uploading', percent: null } : { status: 'reading' });
        await waitForReading(signal);
        details = await api.getChatPdfDraft(conversationId, attempt.id, signal);
      }

      if (details.status === 'unread') {
        update({ status: 'unread', message: failureText.get(details.failure ?? '') ?? UNREAD });
      } else {
        update({ status: details.status, details });
      }
    } catch (error) {
      if (!signal.aborted) {
        update({ status: 'unread', message: pdfSendError(error) ?? UNREAD });
      }
    }
  };

  const send = async (postMessage: (draftId: string) => Promise<void>) => {
    const attempt = current.current;
    if (!attempt || attempt !== state?.attempt || attempt.conversationId !== conversationId || view?.status !== 'readable') {
      throw new Error('PDF 草稿已变化');
    }
    attempt.sending = true;
    try {
      await postMessage(attempt.id);
      if (current.current === attempt) {
        current.current = null;
        setState(null);
      }
    } catch (error) {
      attempt.sending = false;
      if (current.current !== attempt) {
        cancelAttempt(api, attempt);
      } else {
        const message = pdfSendError(error);
        if (message) setState({ attempt, view: { status: 'unread', message } });
      }
      throw error;
    }
  };

  return {
    view, select, remove, send,
    retry: () => current.current ? select(current.current.file) : undefined,
  };
}
