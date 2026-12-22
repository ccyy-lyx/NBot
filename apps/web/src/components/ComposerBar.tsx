/**
 * 悬浮胶囊消息输入与按住说话条（apps/web）
 * 职责：实现语音识别文字「先填入输入框核对、绝不直发」、故障保留原草稿、同步防同帧双击重复提交与修改草稿重置幂等键。
 */
import { ArrowUp, FileText, ImagePlus, Mic, Square, X } from 'lucide-react';
import { useCallback, useId, useRef, useState, type ReactNode } from 'react';
import type { ChatImageAttachment } from '@nbot/shared';
import {
  useVoiceRecorder,
  type CustomVoiceCapture,
} from '../hooks/useVoiceRecorder';
import { useChatPdfDraft } from '../hooks/useChatPdfDraft';
import type { NBotApiClient } from '../lib/api';

function makeClientMsgId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `msg-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export interface ComposerBarProps {
  api: NBotApiClient;
  draft: string;
  onDraftChange: (next: string) => void;
  onSend: (
    content: string,
    clientMsgId: string,
    images?: ChatImageAttachment[],
    pdfDraftId?: string
  ) => Promise<void>;
  /** 只有聊天输入框提供 PDF，与当前会话一同挂载。 */
  pdfConversation?: { id: string; kind: 'dm' | 'group' };
  /** 聊天可以附图。代码模式不打开，避免把图片送进代码会话 */
  allowImages?: boolean;
  disabled?: boolean;
  disabledHint?: string;
  placeholder?: string;
  /** 左侧扩展槽位（Code 底行左侧：附件；Chat 单行左侧） */
  leftSlot?: ReactNode;
  /** Code 顶行元信息槽位：工作区 + 工作流（O4） */
  metaSlot?: ReactNode;
  /** 右侧扩展槽位（用于 Code 的权限 / Agent / 模型胶囊） */
  rightSlot?: ReactNode;
  /** 显式布局：Code 使用两层（输入框独占一行 + 控件行）；缺省为 Chat 单行 */
  layout?: 'chat' | 'code';
  /** 外部附件槽已有内容时，允许空文字只发附件 */
  hasAttachments?: boolean;
  /** 可选自定义语音捕获器（用于原生桥接与测试） */
  customVoiceCapture?: CustomVoiceCapture;
}

export function ComposerBar({
  api,
  draft,
  onDraftChange,
  onSend,
  disabled = false,
  disabledHint,
  placeholder = '输入消息，或按住说话转文字后确认发送...',
  leftSlot,
  metaSlot,
  rightSlot,
  customVoiceCapture,
  allowImages = false,
  layout,
  hasAttachments = false,
  pdfConversation,
}: ComposerBarProps) {
  const isCodeLayout = layout === 'code';
  const [submitting, setSubmitting] = useState(false);
  const [images, setImages] = useState<ChatImageAttachment[]>([]);
  const [imageError, setImageError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const pdfInputRef = useRef<HTMLInputElement | null>(null);
  const scanImagePickerRef = useRef(false);
  const pdfNoticeId = useId();
  const submittingRef = useRef(false);
  const pendingMsgIdRef = useRef<string | null>(null);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const pdf = useChatPdfDraft(api, pdfConversation?.id);
  const pdfView = pdf.view;
  const scanDraftId = pdfView?.status === 'no_text' ? pdfView.details.draftId : undefined;
  const hasMessage = Boolean(draft.trim() || images.length || hasAttachments || pdfView?.status === 'readable');
  const canSend = !disabled && hasMessage && (!pdfView || pdfView.status === 'readable');

  const handleTranscript = useCallback(
    (recognizedText: string) => {
      // 将转写结果追加/填入输入框草稿，绝不自动调用 onSend，且重置旧幂等键
      pendingMsgIdRef.current = null;
      const current = draftRef.current;
      const merged = current.trim()
        ? `${current.trimEnd()} ${recognizedText}`
        : recognizedText;
      onDraftChange(merged);
    },
    [onDraftChange]
  );

  const {
    recording,
    transcribing,
    voiceError,
    startRecording,
    stopRecording,
  } = useVoiceRecorder({
    api,
    onTranscript: handleTranscript,
    customCapture: customVoiceCapture,
  });

  const handlePickImage = async (file: File | undefined, replaceScan: boolean) => {
    if (!file) return;
    setImageError(null);
    if (images.length >= 3) {
      setImageError('一次最多 3 张图片');
      return;
    }
    try {
      const next = await fileToChatImage(file);
      pendingMsgIdRef.current = null;
      setImages((prev) => (prev.length >= 3 ? prev : [...prev, next]));
      if (replaceScan && scanDraftId) pdf.remove(scanDraftId);
    } catch (err) {
      setImageError(err instanceof Error ? err.message : '这张图片无法添加');
    }
  };

  const handleSubmit = async () => {
    if (!canSend || submittingRef.current) return;

    // 同步互斥锁 + 稳定 clientMsgId 防止同帧双击产生重复消息
    submittingRef.current = true;
    const clientMsgId = pendingMsgIdRef.current ?? makeClientMsgId();
    pendingMsgIdRef.current = clientMsgId;
    setSubmitting(true);
    const sendingImages = images.length > 0 ? images : undefined;
    const trimmed = draft.trim();
    try {
      if (pdfView?.status === 'readable') {
        await pdf.send((draftId) => onSend(trimmed, clientMsgId, sendingImages, draftId));
      } else {
        await onSend(trimmed, clientMsgId, sendingImages);
      }
      pendingMsgIdRef.current = null;
      onDraftChange('');
      setImages([]);
      setImageError(null);
    } catch {
      // 保留输入框草稿和图片供用户重试，错误展示交由上层 ChatThread 处理
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  const renderTextarea = (extraClass: string) => (
    <textarea
      rows={1}
      value={draft}
      disabled={disabled}
      onChange={(e) => {
        // 用户修改草稿内容后清除旧幂等键，防止新文案复用旧 clientMsgId 被误去重
        pendingMsgIdRef.current = null;
        onDraftChange(e.target.value);
      }}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) return;
        if (e.key === 'Enter' && !e.shiftKey) {
          e.preventDefault();
          void handleSubmit();
        }
      }}
      placeholder={disabled && disabledHint ? disabledHint : placeholder}
      aria-label="消息输入框"
      className={`resize-none bg-transparent outline-none text-sm py-1.5 px-1 max-h-32 min-h-[44px] ${extraClass}`}
      style={{ color: 'var(--text)' }}
    />
  );

  const voiceButton = (
    <button
      type="button"
      disabled={disabled || transcribing}
      onPointerDown={() => {
        if (!customVoiceCapture) {
          void startRecording();
        }
      }}
      onPointerUp={() => {
        if (!customVoiceCapture) {
          stopRecording();
        }
      }}
      onPointerCancel={() => {
        if (!customVoiceCapture) {
          stopRecording();
        }
      }}
      onPointerLeave={() => {
        if (!customVoiceCapture && recording) {
          stopRecording();
        }
      }}
      onClick={() => {
        if (customVoiceCapture) {
          void startRecording();
        }
      }}
      aria-label={
        transcribing ? '正在转文字' : recording ? '松开结束说话' : '按住说话'
      }
      title="按住说话（转文字先填入输入框确认）"
      className="w-9 h-9 rounded-full border flex items-center justify-center shrink-0 cursor-pointer disabled:opacity-40"
      style={{
        backgroundColor: recording ? 'var(--orange-soft)' : 'var(--subtle-bg)',
        borderColor: recording ? 'var(--orange)' : 'var(--border)',
        color: recording ? 'var(--orange)' : 'var(--text)',
      }}
    >
      {recording ? <Square size={14} /> : <Mic size={16} />}
    </button>
  );

  const sendButton = (
    <button
      type="button"
      disabled={!canSend || submitting}
      onClick={() => void handleSubmit()}
      aria-label="发送消息"
      className="w-9 h-9 rounded-full flex items-center justify-center shrink-0 cursor-pointer disabled:opacity-40"
      style={{
        backgroundColor: 'var(--ink-btn)',
        color: 'var(--ink-btn-text)',
      }}
    >
      <ArrowUp size={16} />
    </button>
  );

  return (
    <div className="px-4 pb-4 pt-2 flex flex-col gap-2">
      {disabled && disabledHint && (
        <div
          role="status"
          className="text-center text-xs px-3 py-1.5 rounded-full self-center border"
          style={{
            backgroundColor: 'var(--warn-bg)',
            color: 'var(--warn-text)',
            borderColor: 'var(--warn-border)',
          }}
        >
          {disabledHint}
        </div>
      )}

      {imageError && (
        <div
          role="alert"
          className="text-xs px-3.5 py-2 rounded-2xl border self-center max-w-lg"
          style={{
            backgroundColor: 'var(--red-soft)',
            color: 'var(--red)',
            borderColor: 'var(--red-border)',
          }}
        >
          {imageError}
        </div>
      )}

      {images.length > 0 && (
        <div className="w-full max-w-3xl mx-auto flex flex-wrap gap-2">
          {images.map((img, index) => (
            <div key={`${img.mime}-${index}`} className="relative">
              <img
                alt="待发送图片"
                src={`data:${img.mime};base64,${img.dataBase64}`}
                className="h-16 w-16 rounded-xl object-cover border"
                style={{ borderColor: 'var(--border)' }}
              />
              <button
                type="button"
                aria-label="移除图片"
                onClick={() => {
                  pendingMsgIdRef.current = null;
                  setImages((prev) => prev.filter((_, i) => i !== index));
                }}
                className="absolute -top-1.5 -right-1.5 w-5 h-5 rounded-full flex items-center justify-center cursor-pointer"
                style={{ backgroundColor: 'var(--ink-btn)', color: 'var(--ink-btn-text)' }}
              >
                <X size={12} />
              </button>
            </div>
          ))}
        </div>
      )}

      {voiceError && (
        <div
          role="alert"
          className="text-xs px-3.5 py-2 rounded-2xl border self-center max-w-lg"
          style={{
            backgroundColor: 'var(--red-soft)',
            color: 'var(--red)',
            borderColor: 'var(--red-border)',
          }}
        >
          {voiceError}
        </div>
      )}

      {pdfConversation && !disabled && (
        <p id={pdfNoticeId} className="w-full max-w-3xl mx-auto px-1 text-xs" style={{ color: 'var(--muted)' }}>
          文件会上传到 NBot，提取的文字可能会发给当前使用的模型服务。
          {pdfConversation.kind === 'group' && <span className="block">群成员可见已发送附件的文件名和读取状态。</span>}
        </p>
      )}

      {pdfView && (
        <div
          className="w-full max-w-3xl mx-auto min-w-0 space-y-1.5 rounded-2xl border px-3 py-2 text-xs"
          style={{ backgroundColor: 'var(--card-bg)', borderColor: 'var(--border)', color: 'var(--text)' }}
        >
          <div className="flex items-start gap-2">
            <FileText size={16} className="shrink-0" aria-hidden="true" />
            <div className="flex-1 min-w-0">
              {pdfView.status === 'uploading' && (
                <>
                  <span role="status">PDF 上传中{pdfView.percent !== null ? ` ${pdfView.percent}%` : '…'}</span>
                  <progress aria-label="PDF 上传进度" className="block w-full mt-1" max={100} value={pdfView.percent ?? undefined} />
                </>
              )}
              {pdfView.status === 'reading' && <span role="status">PDF 读取中…</span>}
              {(pdfView.status === 'readable' || pdfView.status === 'no_text') && (
                <div role="status">
                  <p className="font-semibold [overflow-wrap:anywhere]">{pdfView.details.displayName}</p>
                  <p style={{ color: 'var(--muted)' }}>
                    {pdfView.details.pageCount ?? '—'} 页 · {formatPdfSize(pdfView.details.sizeBytes)} · {pdfView.status === 'readable' ? '可读' : '未提取到文字'}
                  </p>
                  {pdfView.details.truncated && <p>只读取了前一部分</p>}
                </div>
              )}
              {pdfView.status === 'unread' && (
                <p role="alert" style={{ color: 'var(--red)' }}>未读取。{pdfView.message}</p>
              )}
            </div>
            <button
              type="button"
              aria-label="移除 PDF"
              disabled={submitting}
              className="shrink-0 p-1 rounded-md cursor-pointer disabled:opacity-40"
              onClick={() => {
                pendingMsgIdRef.current = null;
                pdf.remove();
              }}
            >
              <X size={16} />
            </button>
          </div>
          {pdfView.status === 'no_text' && (
            <>
              <p>可能是扫描件，可以把需要的页面转成图片再发送</p>
              {allowImages && (
                <button
                  type="button"
                  disabled={disabled || images.length >= 3}
                  className="underline cursor-pointer disabled:opacity-40"
                  onClick={() => {
                    scanImagePickerRef.current = true;
                    fileInputRef.current?.click();
                  }}
                >
                  选择图片
                </button>
              )}
            </>
          )}
          {pdfView.status === 'unread' && (
            <button
              type="button"
              disabled={disabled || submitting}
              className="underline cursor-pointer disabled:opacity-40"
              onClick={() => {
                pendingMsgIdRef.current = null;
                void pdf.retry();
              }}
            >
              重试读取 PDF
            </button>
          )}
        </div>
      )}

      <div
        data-testid="composer-shell"
        className={`w-full max-w-3xl mx-auto rounded-3xl border px-3 py-2 ${
          isCodeLayout ? 'flex flex-col gap-2' : 'flex flex-wrap sm:flex-nowrap items-end gap-2'
        }`}
        style={{
          backgroundColor: 'var(--card-bg)',
          borderColor: 'var(--border)',
          boxShadow: 'var(--shadow-pill)',
        }}
      >
        {isCodeLayout ? (
          <>
            {/* O4：顶行放工作区 + 工作流，中间输入框，底行附件在左、动作固定在右且永不换行 */}
            {metaSlot ? (
              <div className="w-full flex items-center gap-1.5 min-w-0 overflow-x-auto pb-0.5">
                {metaSlot}
              </div>
            ) : null}
            {renderTextarea('w-full')}
            <div className="w-full flex items-center gap-1.5 flex-nowrap min-w-0">
              <div className="flex-1 min-w-0 flex items-center gap-1.5 overflow-x-auto">
                {leftSlot ?? null}
              </div>
              <div className="shrink-0 flex items-center gap-1.5 min-w-0">
                {rightSlot ? <div className="min-w-0">{rightSlot}</div> : null}
                {voiceButton}
                {sendButton}
              </div>
            </div>
          </>
        ) : (
          <>
            {renderTextarea('min-w-0 flex-1 basis-full sm:basis-0 sm:order-2')}
            {leftSlot && (
              <div className="shrink-0 pb-0.5 sm:order-1">{leftSlot}</div>
            )}

            {allowImages && (
              <>
                <input
                  ref={fileInputRef}
                  type="file"
                  aria-label="选择图片文件"
                  accept="image/png,image/jpeg,image/webp,image/gif"
                  className="hidden"
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    e.target.value = '';
                    const replaceScan = scanImagePickerRef.current;
                    scanImagePickerRef.current = false;
                    void handlePickImage(file, replaceScan);
                  }}
                />
                <button
                  type="button"
                  aria-label="添加图片"
                  disabled={disabled || images.length >= 3}
                  onClick={() => {
                    scanImagePickerRef.current = false;
                    fileInputRef.current?.click();
                  }}
                  className="w-9 h-9 rounded-full border flex items-center justify-center shrink-0 cursor-pointer disabled:opacity-40 sm:order-1"
                  style={{
                    backgroundColor: 'var(--subtle-bg)',
                    borderColor: 'var(--border)',
                  }}
                >
                  <ImagePlus size={16} />
                </button>
              </>
            )}

            {pdfConversation && (
              <>
                <input
                  ref={pdfInputRef}
                  type="file"
                  aria-label="选择 PDF 文件"
                  accept=".pdf,application/pdf"
                  className="hidden"
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    e.target.value = '';
                    if (!file || submittingRef.current || disabled) return;
                    pendingMsgIdRef.current = null;
                    void pdf.select(file);
                  }}
                />
                <button
                  type="button"
                  aria-label={pdfView ? '更换 PDF' : '添加 PDF'}
                  aria-describedby={disabled ? undefined : pdfNoticeId}
                  title={pdfView ? '更换 PDF' : '添加 PDF'}
                  disabled={disabled || submitting}
                  onClick={() => pdfInputRef.current?.click()}
                  className="w-9 h-9 rounded-full border flex items-center justify-center shrink-0 cursor-pointer disabled:opacity-40 sm:order-1"
                  style={{ backgroundColor: 'var(--subtle-bg)', borderColor: 'var(--border)', color: 'var(--text)' }}
                >
                  <FileText size={16} />
                </button>
              </>
            )}

            {rightSlot && (
              <div className="shrink-0 pb-0.5 sm:order-3">{rightSlot}</div>
            )}

            <div className="ml-auto flex shrink-0 gap-2 sm:ml-0 sm:order-3">
              {voiceButton}
              {sendButton}
            </div>
          </>
        )}
      </div>
    </div>
  );
}

function formatPdfSize(bytes: number): string {
  if (bytes < 1000) return `${bytes} B`;
  return `${new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 }).format(bytes / 1000)} KB`;
}

const IMAGE_MIMES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const;

function readAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(new Error('读取图片失败'));
    reader.readAsDataURL(file);
  });
}

function dataUrlToBase64(dataUrl: string): string {
  const comma = dataUrl.indexOf(',');
  return comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
}

/** 手机原图往往太大，压到最长边 1280 的 JPEG 再发送 */
async function fileToChatImage(file: File): Promise<ChatImageAttachment> {
  if (!IMAGE_MIMES.includes(file.type as (typeof IMAGE_MIMES)[number])) {
    throw new Error('只支持 PNG、JPEG、WEBP 或 GIF');
  }
  if (file.type === 'image/gif') {
    if (file.size > 700_000) {
      throw new Error('动图请换一张小于 700KB 的');
    }
    return { mime: 'image/gif', dataBase64: dataUrlToBase64(await readAsDataUrl(file)) };
  }
  if (file.size <= 500_000) {
    const mime = file.type as ChatImageAttachment['mime'];
    return { mime, dataBase64: dataUrlToBase64(await readAsDataUrl(file)) };
  }
  const dataUrl = await readAsDataUrl(file);
  const compressed = await compressDataUrl(dataUrl);
  if (compressed.length > 900_000) {
    throw new Error('图片压缩后仍然太大，请换一张小一些的');
  }
  return { mime: 'image/jpeg', dataBase64: compressed };
}

function compressDataUrl(dataUrl: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const maxEdge = 1280;
      const scale = Math.min(1, maxEdge / Math.max(img.width, img.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(img.width * scale));
      canvas.height = Math.max(1, Math.round(img.height * scale));
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        reject(new Error('无法压缩这张图片'));
        return;
      }
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      resolve(dataUrlToBase64(canvas.toDataURL('image/jpeg', 0.82)));
    };
    img.onerror = () => reject(new Error('这张图片无法读取'));
    img.src = dataUrl;
  });
}
