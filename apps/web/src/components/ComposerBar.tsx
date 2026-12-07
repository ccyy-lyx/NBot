/**
 * 悬浮胶囊消息输入与按住说话条（apps/web）
 * 职责：实现语音识别文字「先填入输入框核对、绝不直发」、故障保留原草稿、同步防同帧双击重复提交与修改草稿重置幂等键。
 */
import { ArrowUp, Mic, Square } from 'lucide-react';
import { useCallback, useRef, useState, type ReactNode } from 'react';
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
  onSend: (content: string, clientMsgId: string) => Promise<void>;
  disabled?: boolean;
  disabledHint?: string;
  placeholder?: string;
  /** 左侧扩展槽位（用于 S11 工作流下拉或 S8 发起讨论按钮） */
  leftSlot?: ReactNode;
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
  customVoiceCapture,
}: ComposerBarProps) {
  const [submitting, setSubmitting] = useState(false);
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

  const handleSubmit = async () => {
    const trimmed = draft.trim();
    if (!trimmed || submittingRef.current || disabled) return;

    // 同步互斥锁 + 稳定 clientMsgId 防止同帧双击产生重复消息
    submittingRef.current = true;
    const clientMsgId = pendingMsgIdRef.current ?? makeClientMsgId();
    pendingMsgIdRef.current = clientMsgId;
    setSubmitting(true);
    try {
      await onSend(trimmed, clientMsgId);
      pendingMsgIdRef.current = null;
      onDraftChange('');
    } catch {
      // 保留输入框草稿供用户重试，错误展示交由上层 ChatThread 处理，避免未捕获 Promise 拒绝
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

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
        className="w-full max-w-3xl mx-auto rounded-3xl border px-3 py-2 flex items-end gap-2"
        style={{
          backgroundColor: 'var(--card-bg)',
          borderColor: 'var(--border)',
          boxShadow: 'var(--shadow-pill)',
        }}
      >
        {leftSlot && <div className="shrink-0 pb-0.5">{leftSlot}</div>}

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
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              void handleSubmit();
            }
          }}
          placeholder={disabled && disabledHint ? disabledHint : placeholder}
          aria-label="消息输入框"
          className="flex-1 resize-none bg-transparent outline-none text-sm py-1.5 px-1 max-h-32"
          style={{ color: 'var(--text)' }}
        />

        {/* 按住说话按钮：同时监听 pointerUp / pointerCancel / pointerLeave 杜绝滑出卡死 */}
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

        {/* 炭黑主发送按钮 */}
        <button
          type="button"
          disabled={disabled || submitting || draft.trim().length === 0}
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
      </div>
    </div>
  );
}
