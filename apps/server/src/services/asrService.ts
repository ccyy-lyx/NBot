/**
 * 硅基流动免费语音转文字服务（apps/server）
 * 职责：校验录音时长 >= 1000ms，调用已配置的 asr_voice 路由（默认 FunAudioLLM/SenseVoiceSmall），
 * 15 秒超时保护；仅返回识别文字供用户核对，绝不自动创建聊天消息，故障统一返回通俗中文兜底。
 */
import { ErrorCode, redactSensitiveText } from '@nbot/shared';
import type { DbContext } from '../db/index.js';
import { AppError } from '../lib/errors.js';
import { resolveModelTarget } from './llmClient.js';

const MIN_VOICE_DURATION_MS = 1000;
const ASR_TIMEOUT_MS = 15000;
const DEFAULT_ASR_MODEL = 'FunAudioLLM/SenseVoiceSmall';

export interface TranscribeVoiceInput {
  audioBuffer: Buffer;
  filename: string;
  mimeType: string;
  durationMs: number;
  masterKey?: string;
}

function joinAudioEndpoint(baseUrl: string): string {
  const clean = baseUrl.replace(/\/+$/, '');
  if (clean.endsWith('/v1')) {
    return `${clean}/audio/transcriptions`;
  }
  return `${clean}/v1/audio/transcriptions`;
}

export interface AsrFailureInput {
  /** 上游 HTTP 状态码；没有响应时不传 */
  status?: number;
  /** 15 秒超时或本地 Abort */
  timeout?: boolean;
  /** fetch 网络错误 */
  network?: boolean;
}

/** 把语音识别失败归一为人话提示；原始错误只进日志，不直接展示给用户 */
export function asrFailureUserMessage(input: AsrFailureInput = {}): string {
  if (input.timeout) return '语音识别超时，请重试或改用文字';
  if (input.network) return '连不上语音服务，请检查网络后重试';
  const status = input.status;
  if (status === 401 || status === 403) {
    return '语音识别密钥无效或无权限，请检查服务商配置';
  }
  if (status === 429) {
    return '语音识别额度或频率受限，请稍后再试';
  }
  if (status === 400 || status === 415 || status === 422) {
    return '录音格式不支持或没听清，请重试';
  }
  if (typeof status === 'number' && status >= 500) {
    return '语音服务暂时不可用（上游异常），请稍后重试';
  }
  return '语音服务返回异常，请稍后重试或改用文字';
}

/**
 * 将上传音频转为纯文本；录音不足 1 秒返回 422 VOICE_TOO_SHORT，上游故障返回 503 ASR_UNAVAILABLE。
 */
export async function transcribeVoice(
  dbContext: DbContext,
  input: TranscribeVoiceInput
): Promise<{ text: string }> {
  if (
    !Number.isFinite(input.durationMs) ||
    input.durationMs < MIN_VOICE_DURATION_MS
  ) {
    throw new AppError({
      statusCode: 422,
      code: ErrorCode.VOICE_TOO_SHORT,
      message: `Voice duration ${input.durationMs}ms is shorter than ${MIN_VOICE_DURATION_MS}ms`,
      userMessage: '未听清，请重试',
    });
  }

  if (input.audioBuffer.length === 0) {
    throw new AppError({
      statusCode: 422,
      code: ErrorCode.VOICE_TOO_SHORT,
      message: 'Empty audio buffer received',
      userMessage: '未听清，请重试',
    });
  }

  const target = await resolveModelTarget(dbContext, {
    purpose: 'asr_voice',
    masterKey: input.masterKey,
  });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ASR_TIMEOUT_MS);

  try {
    const form = new FormData();
    const blob = new Blob([new Uint8Array(input.audioBuffer)], {
      type: input.mimeType || 'audio/webm',
    });
    form.append('file', blob, input.filename || 'voice.webm');
    form.append('model', target.modelName || DEFAULT_ASR_MODEL);

    const endpoint = joinAudioEndpoint(target.baseUrl);
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${target.apiKey}`,
      },
      body: form,
      signal: controller.signal,
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new AppError({
        statusCode: 503,
        code: ErrorCode.ASR_UNAVAILABLE,
        message: redactSensitiveText(
          `ASR upstream HTTP ${res.status}: ${errText.slice(0, 200)}`
        ),
        userMessage: asrFailureUserMessage({ status: res.status }),
      });
    }

    const data = (await res.json()) as { text?: string };
    const text = (data.text ?? '').trim();
    if (!text) {
      throw new AppError({
        statusCode: 422,
        code: ErrorCode.VOICE_TOO_SHORT,
        message: 'ASR returned empty transcript',
        userMessage: '未听清，请重试',
      });
    }

    return { text };
  } catch (err) {
    if (err instanceof AppError) {
      throw err;
    }
    const timeout =
      controller.signal.aborted ||
      (err instanceof Error && err.name === 'AbortError');
    throw new AppError({
      statusCode: 503,
      code: ErrorCode.ASR_UNAVAILABLE,
      message: redactSensitiveText(
        `ASR request error: ${err instanceof Error ? err.message : String(err)}`
      ),
      userMessage: asrFailureUserMessage({
        timeout,
        network: err instanceof TypeError,
      }),
    });
  } finally {
    clearTimeout(timer);
  }
}
