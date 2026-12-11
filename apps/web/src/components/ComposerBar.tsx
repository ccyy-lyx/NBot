/**
 * 悬浮胶囊消息输入与按住说话条（apps/web）
 * 职责：实现语音识别文字「先填入输入框核对、绝不直发」、故障保留原草稿、同步防同帧双击重复提交与修改草稿重置幂等键。
 */
import { ArrowUp, ImagePlus, Mic, Square, X } from 'lucide-react';
import { useCallback, useRef, useState, type ReactNode } from 'react';
import type { ChatImageAttachment } from '@nbot/shared';
import {
  useVoiceRecorder,
  type CustomVoiceCapture,
} from '../hooks/useVoiceRecorder';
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
    images?: ChatImageAttachment[]
  ) => Promise<void>;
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
}: ComposerBarProps) {
  const isCodeLayout = layout === 'code';
  const [submitting, setSubmitting] = useState(false);
  const [images, setImages] = useState<ChatImageAttachment[]>([]);
  const [imageError, setImageError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const submittingRef = useRef(false);
  const pendingMsgIdRef = useRef<string | null>(null);
  const draftRef = useRef(draft);
  draftRef.current = draft;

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

  const handlePickImage = async (file: File | undefined) => {
    if (!file) return;
    setImageError(null);
    if (images.length >= 3) {
      setImageError('一次最多 3 张图片');
      return;
    }
    try {
      const next = await fileToChatImage(file);
      setImages((prev) => (prev.length >= 3 ? prev : [...prev, next]));
    } catch (err) {
      setImageError(err instanceof Error ? err.message : '这张图片无法添加');
    }
  };

  const handleSubmit = async () => {
    const trimmed = draft.trim();
    if (
      (!trimmed && images.length === 0 && !hasAttachments) ||
      submittingRef.current ||
      disabled
    )
      return;

    // 同步互斥锁 + 稳定 clientMsgId 防止同帧双击产生重复消息
    submittingRef.current = true;
    const clientMsgId = pendingMsgIdRef.current ?? makeClientMsgId();
    pendingMsgIdRef.current = clientMsgId;
    setSubmitting(true);
    const sendingImages = images;
    try {
      await onSend(
        trimmed,
        clientMsgId,
        sendingImages.length > 0 ? sendingImages : undefined
      );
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
      disabled={
        disabled ||
        submitting ||
        (draft.trim().length === 0 && images.length === 0 && !hasAttachments)
      }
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
                onClick={() =>
                  setImages((prev) => prev.filter((_, i) => i !== index))
                }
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

      <div
        data-testid="composer-shell"
        className={`w-full max-w-3xl mx-auto rounded-3xl border px-3 py-2 ${
          isCodeLayout ? 'flex flex-col gap-2' : 'flex items-end gap-2'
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
            {leftSlot && (
              <div className="shrink-0 pb-0.5">{leftSlot}</div>
            )}

            {allowImages && (
              <>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/png,image/jpeg,image/webp,image/gif"
                  className="hidden"
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    e.target.value = '';
                    void handlePickImage(file);
                  }}
                />
                <button
                  type="button"
                  aria-label="添加图片"
                  disabled={disabled || images.length >= 3}
                  onClick={() => fileInputRef.current?.click()}
                  className="w-9 h-9 rounded-full border flex items-center justify-center shrink-0 cursor-pointer disabled:opacity-40"
                  style={{
                    backgroundColor: 'var(--subtle-bg)',
                    borderColor: 'var(--border)',
                  }}
                >
                  <ImagePlus size={16} />
                </button>
              </>
            )}

            {renderTextarea('flex-1')}

            {rightSlot && (
              <div className="shrink-0 pb-0.5">{rightSlot}</div>
            )}

            {voiceButton}
            {sendButton}
          </>
        )}
      </div>
    </div>
  );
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
