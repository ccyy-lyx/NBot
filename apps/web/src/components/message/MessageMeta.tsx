/**
 * MessageMeta（apps/web）
 * 职责：助手消息 hover 时显示复制、朗读与时间；不占正式内容空间。
 * B4-2：优先使用系统语音，长文本按句切分串行朗读，停止时取消后续请求。
 */
import { useEffect, useRef, useState } from 'react';
import { Check, Copy, Square, Volume2 } from 'lucide-react';
import { copyTextToClipboard } from '../../lib/clipboard';

function formatTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
  });
}

function splitForSpeech(text: string): string[] {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (!normalized) return [];
  const chunks: string[] = [];
  let rest = normalized;
  while (rest.length > 0) {
    if (rest.length <= 900) {
      chunks.push(rest);
      break;
    }
    const window = rest.slice(0, 900);
    const cut = Math.max(
      window.lastIndexOf('。'),
      window.lastIndexOf('！'),
      window.lastIndexOf('？'),
      window.lastIndexOf('；'),
      window.lastIndexOf('\n'),
      window.lastIndexOf('. '),
      window.lastIndexOf(', ')
    );
    const end = cut >= 300 ? cut + 1 : 900;
    chunks.push(rest.slice(0, end).trim());
    rest = rest.slice(end).trim();
  }
  return chunks;
}

export function MessageMeta({
  text,
  timestamp,
  className,
}: {
  text: string;
  timestamp?: string;
  className?: string;
}) {
  const [copied, setCopied] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const generationRef = useRef(0);
  const time = timestamp ? formatTime(timestamp) : '';
  const speechSupported =
    typeof window !== 'undefined' && 'speechSynthesis' in window;

  useEffect(() => {
    return () => {
      generationRef.current += 1;
      if (speechSupported) window.speechSynthesis.cancel();
    };
  }, [speechSupported]);

  const copy = async () => {
    if (!text.trim()) return;
    try {
      await copyTextToClipboard(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    } catch {
      // 浏览器不允许时保持静默
    }
  };

  const stopSpeaking = () => {
    generationRef.current += 1;
    if (speechSupported) window.speechSynthesis.cancel();
    setSpeaking(false);
  };

  const speak = () => {
    if (!speechSupported || !text.trim()) return;
    if (speaking) {
      stopSpeaking();
      return;
    }
    const chunks = splitForSpeech(text);
    if (chunks.length === 0) return;
    const generation = ++generationRef.current;
    window.speechSynthesis.cancel();
    const voices = window.speechSynthesis.getVoices();
    const chineseVoice = voices.find((voice) =>
      voice.lang.toLowerCase().startsWith('zh')
    );
    setSpeaking(true);

    const speakChunk = (index: number) => {
      if (generationRef.current !== generation) return;
      if (index >= chunks.length) {
        setSpeaking(false);
        return;
      }
      const utterance = new SpeechSynthesisUtterance(chunks[index]);
      utterance.lang = 'zh-CN';
      utterance.rate = 1;
      if (chineseVoice) utterance.voice = chineseVoice;
      utterance.onend = () => speakChunk(index + 1);
      utterance.onerror = () => {
        if (generationRef.current === generation) setSpeaking(false);
      };
      window.speechSynthesis.speak(utterance);
    };
    speakChunk(0);
  };

  return (
    <div
      className={['message-meta', className].filter(Boolean).join(' ')}
      aria-label="消息操作"
    >
      <button type="button" onClick={() => void copy()} disabled={!text.trim()}>
        {copied ? <Check size={12} /> : <Copy size={12} />}
        <span>{copied ? '已复制' : '复制'}</span>
      </button>
      {speechSupported && (
        <button
          type="button"
          onClick={speak}
          disabled={!text.trim()}
          aria-pressed={speaking}
          title={speaking ? '停止朗读' : '朗读这条回复'}
        >
          {speaking ? <Square size={12} /> : <Volume2 size={12} />}
          <span>{speaking ? '停止' : '朗读'}</span>
        </button>
      )}
      {time ? (
        <>
          <span className="message-meta-dot">·</span>
          <span className="message-meta-time">{time}</span>
        </>
      ) : null}
    </div>
  );
}
