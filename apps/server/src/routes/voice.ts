/**
 * 免费语音转文字路由（apps/server）
 * 职责：接收 multipart/form-data 音频与时长字段，转写文字后原样返回供前端填入输入框确认，绝不自动发出聊天消息。
 */
import type { FastifyInstance } from 'fastify';
import { createSuccess, ErrorCode, type VoiceTranscribeResp } from '@nbot/shared';
import type { DbContext } from '../db/index.js';
import { AppError } from '../lib/errors.js';
import type { AuthGuards } from '../plugins/auth.js';
import { transcribeVoice } from '../services/asrService.js';

export function registerVoiceRoutes(
  app: FastifyInstance,
  dbContext: DbContext,
  guards: AuthGuards,
  masterKey?: string
): void {
  app.post(
    '/api/v1/voice/transcribe',
    { preHandler: [guards.requireAuth] },
    async (request) => {
      let audioBuffer: Buffer | null = null;
      let filename = 'voice.webm';
      let mimeType = 'audio/webm';
      let durationMs = 0;

      if (!request.isMultipart()) {
        throw new AppError({
          statusCode: 400,
          code: ErrorCode.VALIDATION_ERROR,
          message: 'Voice upload requires multipart/form-data',
          userMessage: '录音格式不正确，请重试',
        });
      }

      for await (const part of request.parts()) {
        if (part.type === 'file' && part.fieldname === 'audio') {
          audioBuffer = await part.toBuffer();
          filename = part.filename || filename;
          mimeType = part.mimetype || mimeType;
        } else if (part.type === 'file') {
          // 排空未识别文件分片，防止 multipart 解析流阻塞挂起
          part.file.resume();
        } else if (part.type === 'field' && part.fieldname === 'durationMs') {
          durationMs = Number(part.value);
        }
      }

      if (!audioBuffer) {
        throw new AppError({
          statusCode: 400,
          code: ErrorCode.VALIDATION_ERROR,
          message: 'Missing audio file field',
          userMessage: '未检测到录音内容，请重试',
        });
      }

      const result: VoiceTranscribeResp = await transcribeVoice(dbContext, {
        audioBuffer,
        filename,
        mimeType,
        durationMs,
        masterKey,
      });

      return createSuccess(result);
    }
  );
}
