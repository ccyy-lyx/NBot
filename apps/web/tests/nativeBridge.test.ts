import fs from 'node:fs';
import path from 'node:path';
import { createElement } from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthProvider } from '../src/context/AuthContext';
import { getApiBaseUrl, setApiBaseUrl } from '../src/lib/api';
import {
  getNativePlatform,
  isAndroidNative,
  registerNotificationClickHandler,
  showApprovalNotification,
  startNativeVoiceRecording,
  stopNativeVoiceRecording,
} from '../src/lib/nativeBridge';
import { AuthPage } from '../src/pages/AuthPage';

const repoRoot = path.resolve(__dirname, '../../..');

describe('S13 Capacitor 7 安卓桥接层（原生录音/本地通知）与云端签名 APK 流水线校验', () => {
  afterEach(() => {
    delete window.Capacitor;
    setApiBaseUrl('');
    vi.restoreAllMocks();
  });

  // 场景 1：浏览器环境自动识别为 web 并平稳降级
  it('普通浏览器环境 isAndroidNative 为 false 且不抛出未捕获异常', async () => {
    expect(isAndroidNative()).toBe(false);
    expect(getNativePlatform()).toBe('web');

    const startRes = await startNativeVoiceRecording();
    expect(startRes.ok).toBe(false);
    if (!startRes.ok) {
      expect(startRes.userMessage).toContain('打字发送');
    }

    const notifyOk = await showApprovalNotification({
      approvalId: 'apv-web-1',
      sessionId: 'sess-web-1',
      title: '测试提醒',
      body: '测试内容',
    });
    expect(typeof notifyOk).toBe('boolean');

    const off = registerNotificationClickHandler(() => undefined);
    expect(() => off()).not.toThrow();
  });

  // 场景 2：模拟 Capacitor 安卓原生端——麦克风被拒返回友好中文提示，授权后正常录音与通知点击直达会话
  it('Capacitor 安卓环境支持原生录音权限拒绝友好中文兜底、正常录音转 Blob 与点击审批通知直达会话', async () => {
    let denyMic = true;
    const scheduled: Array<{
      id: number;
      title: string;
      body: string;
      extra?: Record<string, unknown>;
    }> = [];
    const listenerBox: {
      fn:
        | ((ev: { notification?: { extra?: Record<string, unknown> } }) => void)
        | null;
    } = { fn: null };
    const removeSpy = vi.fn();

    window.Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'android',
      Plugins: {
        VoiceRecorder: {
          requestAudioRecordingPermission: async () => ({ value: !denyMic }),
          startRecording: async () => ({ value: true }),
          stopRecording: async () => ({
            value: {
              recordDataBase64: btoa('fake-aac-audio-bytes'),
              msDuration: 2300,
              mimeType: 'audio/mp4',
            },
          }),
        },
        LocalNotifications: {
          requestPermissions: async () => ({ display: 'granted' }),
          schedule: async ({ notifications }) => {
            scheduled.push(...notifications);
          },
          addListener: (_eventName, cb) => {
            listenerBox.fn = cb;
            return Promise.resolve({ remove: removeSpy });
          },
        },
      },
    };

    expect(isAndroidNative()).toBe(true);
    expect(getNativePlatform()).toBe('android');

    // 1. 麦克风权限被拒 -> 返回友好中文提示，绝不闪退
    const denied = await startNativeVoiceRecording();
    expect(denied.ok).toBe(false);
    if (!denied.ok) {
      expect(denied.userMessage).toContain('未获得麦克风权限');
    }

    // 2. 麦克风权限放行 -> 成功录制并解码为标准 Blob + 时长
    denyMic = false;
    const started = await startNativeVoiceRecording();
    expect(started.ok).toBe(true);
    const stopped = await stopNativeVoiceRecording();
    expect(stopped.ok).toBe(true);
    if (stopped.ok) {
      expect(stopped.durationMs).toBe(2300);
      expect(stopped.blob.size).toBeGreaterThan(0);
      expect(stopped.blob.type).toBe('audio/mp4');
    }

    // 3. 发送 Code 审批本地通知并验证点击回调精准路由至目标 sessionId
    const openedSessions: string[] = [];
    const unsubscribe = registerNotificationClickHandler((sid) => {
      openedSessions.push(sid);
    });
    const pushed = await showApprovalNotification({
      approvalId: 'apv-android-1',
      sessionId: 'sess-android-99',
      title: 'NBot · Code 敏感操作待审批',
      body: 'demo-repo 请求写入 README.md',
    });
    expect(pushed).toBe(true);
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0].extra?.sessionId).toBe('sess-android-99');

    listenerBox.fn?.({
      notification: { extra: { route: '/code', sessionId: 'sess-android-99' } },
    });
    expect(openedSessions).toEqual(['sess-android-99']);

    // 等待 Promise 回调挂载后验证清理移除监听器
    await Promise.resolve();
    unsubscribe();
    expect(removeSpy).toHaveBeenCalledTimes(1);
  });

  // 场景 3：静态校验 Capacitor 配置、官方 Logo 资产与 GitHub Actions 签名流水线合规且零明文凭据
  it('Capacitor 配置指向共用 webDist、官方 Logo 资产存在且 GitHub Actions 流水线合规脱敏', () => {
    const capCfgPath = path.join(repoRoot, 'apps/mobile/capacitor.config.ts');
    const capCfg = fs.readFileSync(capCfgPath, 'utf8');
    expect(capCfg).toContain("appId: 'com.nbot.app'");
    expect(capCfg).toContain("appName: 'NBot'");
    expect(capCfg).toContain("webDir: '../web/dist'");

    const iconPath = path.join(repoRoot, 'apps/mobile/resources/icon.png');
    expect(fs.existsSync(iconPath)).toBe(true);
    expect(fs.statSync(iconPath).size).toBeGreaterThan(1000);

    const wfPath = path.join(repoRoot, '.github/workflows/android-apk.yml');
    const wfYaml = fs.readFileSync(wfPath, 'utf8');
    expect(wfYaml).toContain('ubuntu-latest');
    expect(wfYaml).toContain('node-version: 24');
    expect(wfYaml).toContain('java-version: "21"');
    expect(wfYaml).toContain('npx cap sync android');
    expect(wfYaml).toContain('assembleRelease');
    expect(wfYaml).toContain('zipalign');
    expect(wfYaml).toContain('apksigner');
    expect(wfYaml).toContain('--ks-pass env:KEYSTORE_PASS');
    expect(wfYaml).toContain('apksigner" verify');
    expect(wfYaml).toContain('secrets.ANDROID_KEYSTORE_B64');
    expect(wfYaml).toContain('secrets.KEYSTORE_PASS');
    expect(wfYaml).toContain('secrets.KEY_ALIAS');
    expect(wfYaml).toContain('secrets.KEY_PASS');
    expect(wfYaml).toContain('sha256sum');
    // on.push 下不得混用 tags 与互斥的 paths 过滤
    expect(wfYaml).not.toMatch(/tags:\s*\n\s*-\s*"v\*"\s*\n\s*paths:/);
    // 强制在任务结束后清理临时 keystore，且仓库中不存在任何 .jks/.keystore 文件
    expect(wfYaml).toContain('rm -f "$RUNNER_TEMP/nbot-release.jks"');
    expect(
      fs.existsSync(path.join(repoRoot, 'apps/mobile/nbot-release.jks'))
    ).toBe(false);
  });

  // 场景 4：安卓客户端登录页默认展示「云端中枢地址」输入框并自动携带 deviceType='android'
  it('安卓原生端登录页支持动态配置云端中枢地址并向远端地址提交 deviceType=android 登录请求', async () => {
    const user = userEvent.setup();
    window.Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'android',
    };

    const captured = { url: '', deviceType: '' };
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes('/api/v1/auth/status')) {
        return new Response(
          JSON.stringify({ ok: true, data: { hasOwner: true } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/api/v1/auth/login')) {
        captured.url = url;
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          deviceType?: string;
        };
        captured.deviceType = body.deviceType ?? '';
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              accessToken: 'tok-android',
              refreshToken: 'ref-android',
              user: {
                id: '11111111-1111-1111-1111-111111111111',
                username: 'owner',
                displayName: '主人',
                role: 'owner',
                avatarColor: 'slate',
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ ok: true, data: {} }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    render(
      createElement(AuthProvider, {
        disableAutoWs: true,
        children: createElement(AuthPage, {
          theme: 'light',
          onToggleTheme: () => undefined,
        }),
      })
    );

    const serverInput = await screen.findByLabelText('云端中枢地址');
    await user.type(serverInput, 'https://nbot.example.com');
    await user.click(screen.getByRole('button', { name: '应用地址' }));
    expect(getApiBaseUrl()).toBe('https://nbot.example.com');

    await user.type(screen.getByPlaceholderText('例如：owner'), 'owner');
    await user.type(screen.getByPlaceholderText('输入口令'), 'Password#2026');
    await user.click(screen.getByRole('button', { name: '登录 NBot' }));

    expect(captured.url).toBe('https://nbot.example.com/api/v1/auth/login');
    expect(captured.deviceType).toBe('android');
  });
});
