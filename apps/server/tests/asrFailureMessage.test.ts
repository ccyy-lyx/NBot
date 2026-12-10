import { describe, expect, it } from 'vitest';
import { asrFailureUserMessage } from '../src/services/asrService.js';

describe('语音识别失败人话提示', () => {
  it('区分超时、网络与上游状态码', () => {
    expect(asrFailureUserMessage({ timeout: true })).toBe(
      '语音识别超时，请重试或改用文字'
    );
    expect(asrFailureUserMessage({ network: true })).toBe(
      '连不上语音服务，请检查网络后重试'
    );
    expect(asrFailureUserMessage({ status: 401 })).toBe(
      '语音识别密钥无效或无权限，请检查服务商配置'
    );
    expect(asrFailureUserMessage({ status: 403 })).toBe(
      '语音识别密钥无效或无权限，请检查服务商配置'
    );
    expect(asrFailureUserMessage({ status: 429 })).toBe(
      '语音识别额度或频率受限，请稍后再试'
    );
    expect(asrFailureUserMessage({ status: 400 })).toBe(
      '录音格式不支持或没听清，请重试'
    );
    expect(asrFailureUserMessage({ status: 422 })).toBe(
      '录音格式不支持或没听清，请重试'
    );
    expect(asrFailureUserMessage({ status: 500 })).toBe(
      '语音服务暂时不可用（上游异常），请稍后重试'
    );
    expect(asrFailureUserMessage({ status: 503 })).toBe(
      '语音服务暂时不可用（上游异常），请稍后重试'
    );
    expect(asrFailureUserMessage({})).toBe(
      '语音服务返回异常，请稍后重试或改用文字'
    );
  });

  it('超时优先于状态码，未知状态码走通用兜底', () => {
    expect(asrFailureUserMessage({ status: 429, timeout: true })).toBe(
      '语音识别超时，请重试或改用文字'
    );
    expect(asrFailureUserMessage({ status: 418 })).toBe(
      '语音服务返回异常，请稍后重试或改用文字'
    );
  });
});
