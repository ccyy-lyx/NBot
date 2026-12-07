/**
 * 按住说话语音录音与转文字 Hook（apps/web）
 * 职责：采集浏览器 MediaRecorder（预留 Capacitor 安卓原生录音桥接），校验 >=1s 后上传转写；
 * 通过 pendingStartRef / stopRequestedRef / mountedRef 消除快速松手与卸载时的 getUserMedia 竞态及麦克风轨道泄漏。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiClientError, type NBotApiClient } from '../lib/api';
import {
  isAndroidNative,
  startNativeVoiceRecording,
  stopNativeVoiceRecording,
} from '../lib/nativeBridge';

const MIN_RECORD_MS = 1000;

export interface VoiceCaptureResult {
  blob: Blob;
  durationMs: number;
}

/** 可注入的录音捕获器（供 S13 Capacitor 原生录音与 Vitest 单元测试替换） */
export type CustomVoiceCapture = () => Promise<VoiceCaptureResult>;

export interface UseVoiceRecorderOptions {
  api: NBotApiClient;
  onTranscript: (text: string) => void;
  customCapture?: CustomVoiceCapture;
}

export function useVoiceRecorder({
  api,
  onTranscript,
  customCapture,
}: UseVoiceRecorderOptions) {
  const [recording, setRecording] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const [voiceError, setVoiceError] = useState<string | null>(null);

  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const startTimeRef = useRef<number>(0);
  const pendingStartRef = useRef<boolean>(false);
  const stopRequestedRef = useRef<boolean>(false);
  const nativeRecordingRef = useRef<boolean>(false);
  const stoppingNativeRef = useRef<boolean>(false);
  const mountedRef = useRef<boolean>(true);

  const cleanupTracks = useCallback(() => {
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    recorderRef.current = null;
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      stopRequestedRef.current = true;
      // 卸载或切走页面时同步终止安卓原生录音，杜绝麦克风句柄泄漏
      if (nativeRecordingRef.current) {
        nativeRecordingRef.current = false;
        void stopNativeVoiceRecording();
      }
      if (recorderRef.current && recorderRef.current.state !== 'inactive') {
        try {
          recorderRef.current.stop();
        } catch {
          // 忽略卸载时已停止的录音器
        }
      }
      cleanupTracks();
    };
  }, [cleanupTracks]);

  const submitAudio = useCallback(
    async (blob: Blob, durationMs: number) => {
      if (!mountedRef.current) return;
      if (durationMs < MIN_RECORD_MS) {
        setVoiceError('未听清，请重试');
        return;
      }
      setTranscribing(true);
      setVoiceError(null);
      try {
        const res = await api.transcribeVoice(blob, durationMs);
        if (!mountedRef.current) return;
        if (!res.text.trim()) {
          setVoiceError('未听清，请重试');
          return;
        }
        // 只回调填入输入框，严禁自动触发发送
        onTranscript(res.text.trim());
      } catch (err) {
        if (!mountedRef.current) return;
        if (err instanceof ApiClientError) {
          setVoiceError(err.userMessage);
        } else {
          setVoiceError('语音转文字暂时不可用，请直接打字发送');
        }
      } finally {
        if (mountedRef.current) {
          setTranscribing(false);
        }
      }
    },
    [api, onTranscript]
  );

  /** 开始按住说话（严格防重复触发、防快速重按竞态与异步授权期间松手泄漏） */
  const startRecording = useCallback(async () => {
    if (
      recording ||
      transcribing ||
      pendingStartRef.current ||
      stoppingNativeRef.current
    ) {
      return;
    }
    setVoiceError(null);
    stopRequestedRef.current = false;

    if (customCapture) {
      pendingStartRef.current = true;
      setRecording(true);
      try {
        const captured = await customCapture();
        if (!mountedRef.current) return;
        setRecording(false);
        pendingStartRef.current = false;
        await submitAudio(captured.blob, captured.durationMs);
      } catch {
        if (mountedRef.current) {
          setRecording(false);
          setVoiceError('语音转文字暂时不可用，请直接打字发送');
        }
        pendingStartRef.current = false;
      }
      return;
    }

    // 安卓原生壳环境优先走 Capacitor 原生麦克风录音（权限被拒返友好中文提示，绝不闪退）
    if (isAndroidNative()) {
      pendingStartRef.current = true;
      const started = await startNativeVoiceRecording();
      pendingStartRef.current = false;
      if (!mountedRef.current) {
        if (started.ok) {
          void stopNativeVoiceRecording();
        }
        return;
      }
      if (!started.ok) {
        setVoiceError(started.userMessage);
        return;
      }
      if (stopRequestedRef.current) {
        void stopNativeVoiceRecording();
        setRecording(false);
        setVoiceError('未听清，请重试');
        return;
      }
      nativeRecordingRef.current = true;
      setRecording(true);
      return;
    }

    if (
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices?.getUserMedia ||
      typeof MediaRecorder === 'undefined'
    ) {
      setVoiceError('当前设备不支持网页录音，请直接打字发送');
      return;
    }

    pendingStartRef.current = true;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      pendingStartRef.current = false;

      // 若用户在麦克风授权异步返回前已经松手或离开页面，立刻释放轨道并按短按处理
      if (!mountedRef.current || stopRequestedRef.current) {
        stream.getTracks().forEach((t) => t.stop());
        if (mountedRef.current) {
          setRecording(false);
          setVoiceError('未听清，请重试');
        }
        return;
      }

      streamRef.current = stream;
      chunksRef.current = [];
      const recorder = new MediaRecorder(stream);
      recorderRef.current = recorder;
      startTimeRef.current = Date.now();

      recorder.ondataavailable = (ev) => {
        if (ev.data.size > 0) {
          chunksRef.current.push(ev.data);
        }
      };

      recorder.onstop = () => {
        const durationMs = Date.now() - startTimeRef.current;
        const blob = new Blob(chunksRef.current, {
          type: recorder.mimeType || 'audio/webm',
        });
        cleanupTracks();
        if (mountedRef.current) {
          void submitAudio(blob, durationMs);
        }
      };

      recorder.start();
      setRecording(true);
    } catch {
      pendingStartRef.current = false;
      cleanupTracks();
      if (mountedRef.current) {
        setRecording(false);
        setVoiceError('未获得麦克风权限，请授权后重试或直接打字发送');
      }
    }
  }, [recording, transcribing, customCapture, submitAudio, cleanupTracks]);

  /** 松手或手指滑出/系统中断时结束录音并触发转文字 */
  const stopRecording = useCallback(() => {
    stopRequestedRef.current = true;
    if (recording) {
      setRecording(false);
    }
    if (nativeRecordingRef.current) {
      nativeRecordingRef.current = false;
      stoppingNativeRef.current = true;
      void stopNativeVoiceRecording()
        .then((outcome) => {
          if (!mountedRef.current) return;
          if (!outcome.ok) {
            setVoiceError(outcome.userMessage);
            return;
          }
          void submitAudio(outcome.blob, outcome.durationMs);
        })
        .finally(() => {
          stoppingNativeRef.current = false;
        });
      return;
    }
    if (recorderRef.current && recorderRef.current.state !== 'inactive') {
      recorderRef.current.stop();
    }
  }, [recording, submitAudio]);

  return {
    recording,
    transcribing,
    voiceError,
    clearVoiceError: () => setVoiceError(null),
    startRecording,
    stopRecording,
  };
}
