/**
 * 登录、首启主人初始化与家人邀请码加入页（apps/web）
 * 职责：极简纯白卡片支持三入口切换，自动承接扫码链接中的 ?invite= 邀请码，并醒目展示被移除/停用下线提示。
 */
import { Globe, Moon, Sun } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import logoUrl from '../assets/nbot-logo.png';
import { BotAvatar } from '../components/BotAvatar';
import { useAuth } from '../context/AuthContext';
import {
  ApiClientError,
  getApiBaseGeneration,
  getApiBaseUrl,
  normalizeApiBase,
  subscribeApiBaseChange,
} from '../lib/api';
import { isTauriDesktop } from '../lib/desktopBridge';
import { isAndroidNative } from '../lib/nativeBridge';
import type { ThemeMode } from '../hooks/useTheme';

type AuthTab = 'login' | 'invite' | 'setup';

export interface AuthPageProps {
  theme: ThemeMode;
  onToggleTheme: () => void;
}

function readInviteFromUrl(): string {
  try {
    const params = new URLSearchParams(window.location.search);
    // 同时兼容二维码扫码标准参数 ?code= 与历史 ?invite=
    return (params.get('code') ?? params.get('invite') ?? '')
      .trim()
      .toUpperCase();
  } catch {
    return '';
  }
}

function isBundledLocalOrigin(): boolean {
  try {
    const proto = window.location.protocol;
    const host = window.location.hostname;
    return (
      proto === 'tauri:' ||
      proto === 'capacitor:' ||
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === 'tauri.localhost'
    );
  } catch {
    return true;
  }
}

export function AuthPage({ theme, onToggleTheme }: AuthPageProps) {
  const {
    api,
    setSession,
    switchServiceBase,
    authStorageError,
    revokedReason,
    clearRevokedReason,
  } = useAuth();
  const initialInvite = readInviteFromUrl();
  const nativeAndroid = isAndroidNative();
  const nativeDesktop = isTauriDesktop();
  const isNativeClient = nativeAndroid || nativeDesktop;
  // 仅当原生端从本地离线静态包加载时才强制要求配置远端中枢地址；预置 NBOT_MOBILE_SERVER_URL 远端同源包可开箱即用
  const requiresServerConfig = isNativeClient && isBundledLocalOrigin();

  const [hasOwner, setHasOwner] = useState<boolean | null>(null);
  const [tab, setTab] = useState<AuthTab>(initialInvite ? 'invite' : 'login');

  // 云端中枢地址配置（安卓离线静态包与 Tauri 桌面端默认展开，网页端与预置远端包可按需折叠切换）
  const [serverUrlInput, setServerUrlInput] = useState(() => getApiBaseUrl());
  const [showServerConfig, setShowServerConfig] = useState(
    () => requiresServerConfig || Boolean(getApiBaseUrl())
  );
  const [serverNotice, setServerNotice] = useState<string | null>(null);

  // 登录与初始化表单
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [ownerDisplayName, setOwnerDisplayName] = useState('主人');

  // 家人邀请码注册：自己设置登录账号和密码，退出后走账号登录
  const [inviteCode, setInviteCode] = useState(initialInvite);
  const [familyDisplayName, setFamilyDisplayName] = useState('');
  const [familyUsername, setFamilyUsername] = useState('');
  const [familyPassword, setFamilyPassword] = useState('');

  const [submitting, setSubmitting] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  const probeSeqRef = useRef(0);
  const probeAuthStatus = useCallback(() => {
    const seq = ++probeSeqRef.current;
    const base = getApiBaseUrl();
    const serviceGeneration = getApiBaseGeneration();
    const stillCurrent = () =>
      seq === probeSeqRef.current &&
      getApiBaseUrl() === base &&
      getApiBaseGeneration() === serviceGeneration;
    api
      .getAuthStatus()
      .then((res) => {
        if (!stillCurrent()) return;
        setHasOwner(res.hasOwner);
        if (!res.hasOwner && !initialInvite) {
          setTab('setup');
        }
      })
      .catch(() => {
        // 离线或无服务端时保持默认登录页，不阻断渲染
        if (stillCurrent()) setHasOwner(true);
      });
  }, [api, initialInvite]);

  useEffect(() => {
    probeAuthStatus();
  }, [probeAuthStatus]);

  // 同页/跨标签地址变化走统一通知：旧探测结果按归属丢弃，输入与探测同步切到新服务。
  useEffect(() => {
    const unsubscribe = subscribeApiBaseChange((change) => {
      setServerUrlInput(change.next);
      setErrorText(null);
      setHasOwner(null);
      setServerNotice(
        change.next ? `已切换云端中枢：${change.next}` : '已恢复同源默认地址'
      );
      probeAuthStatus();
    });
    return unsubscribe;
  }, [probeAuthStatus]);

  const applyServerUrl = async (rawUrl: string): Promise<boolean> => {
    const trimmed = normalizeApiBase(rawUrl);
    if (trimmed && !/^https?:\/\//i.test(trimmed)) {
      setErrorText('云端中枢地址必须以 http:// 或 https:// 开头');
      return false;
    }
    const previous = getApiBaseUrl();
    const committed = await switchServiceBase(trimmed);
    if (committed === null) {
      setErrorText('切换服务失败：持久会话存储不可用或已超时');
      return false;
    }
    setServerUrlInput(trimmed);
    setErrorText(null);
    if (previous === trimmed) {
      setServerNotice(
        trimmed ? `已切换云端中枢：${trimmed}` : '已恢复同源默认地址'
      );
      probeAuthStatus();
    }
    return true;
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setErrorText(null);
    clearRevokedReason();

    // 安卓 APK 与 Tauri 桌面端从本地静态包加载，登录前必须有有效云端中枢地址
    const trimmedServer = normalizeApiBase(serverUrlInput);
    if (trimmedServer !== getApiBaseUrl()) {
      if (!(await applyServerUrl(trimmedServer))) {
        return;
      }
    }
    if (requiresServerConfig && !getApiBaseUrl()) {
      setShowServerConfig(true);
      setErrorText('请先填写云端中枢地址（如 https://nbot.example.com）再登录');
      return;
    }

    const ownerDeviceType = nativeAndroid
      ? ('android' as const)
      : nativeDesktop
        ? ('desktop' as const)
        : ('web' as const);
    const ownerDeviceLabel = nativeAndroid
      ? 'Android 客户端'
      : nativeDesktop
        ? 'Tauri 桌面端'
        : 'Web 浏览器';
    const inviteDeviceType = nativeAndroid
      ? ('android' as const)
      : ('web' as const);
    const inviteDeviceLabel = nativeAndroid ? 'Android 客户端' : 'Web 浏览器';

    setSubmitting(true);
    const requestBase = getApiBaseUrl();
    const requestServiceGeneration = getApiBaseGeneration();
    const requestStillCurrent = () =>
      getApiBaseUrl() === requestBase &&
      getApiBaseGeneration() === requestServiceGeneration;

    try {
      if (tab === 'setup') {
        const envelope = await api.setupOwner({
          username: username.trim(),
          displayName: ownerDisplayName.trim() || '主人',
          password,
          deviceType: ownerDeviceType,
          deviceLabel: ownerDeviceLabel,
        });
        if (!requestStillCurrent()) return;
        const installed = await setSession(envelope);
        if (!installed && requestStillCurrent()) {
          setErrorText('登录响应已失效或持久会话存储不可用，请重试');
        }
      } else if (tab === 'login') {
        const envelope = await api.login({
          username: username.trim(),
          password,
          deviceType: ownerDeviceType,
          deviceLabel: ownerDeviceLabel,
        });
        if (!requestStillCurrent()) return;
        const installed = await setSession(envelope);
        if (!installed && requestStillCurrent()) {
          setErrorText('登录响应已失效或持久会话存储不可用，请重试');
        }
      } else {
        const envelope = await api.joinInvite({
          inviteCode: inviteCode.trim().toUpperCase(),
          username: familyUsername.trim(),
          password: familyPassword,
          displayName: familyDisplayName.trim(),
          deviceType: inviteDeviceType,
          deviceLabel: inviteDeviceLabel,
        });
        if (!requestStillCurrent()) return;
        const installed = await setSession(envelope);
        if (!installed && requestStillCurrent()) {
          setErrorText('登录响应已失效或持久会话存储不可用，请重试');
        }
      }
    } catch (err) {
      if (!requestStillCurrent()) return;
      if (err instanceof ApiClientError) {
        setErrorText(err.userMessage);
      } else {
        setErrorText('连接服务失败，请稍后重试');
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="min-h-screen flex items-center justify-center p-5"
      style={{ backgroundColor: 'var(--canvas-bg)', color: 'var(--text)' }}
    >
      <div
        className="w-full max-w-md rounded-3xl border p-6 flex flex-col gap-5"
        style={{
          backgroundColor: 'var(--card-bg)',
          borderColor: 'var(--border)',
          boxShadow: 'var(--shadow-pill)',
        }}
      >
        {/* 顶栏：官方 Logo 与手动深浅色切换 */}
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-3">
            <img
              src={logoUrl}
              alt="NBot Logo"
              className="w-9 h-9 rounded-xl shadow-xs"
            />
            <div>
              <h1 className="text-base font-bold leading-tight">NBot</h1>
              <p className="text-xs" style={{ color: 'var(--muted)' }}>
                个人与家庭双模式 AI 中枢
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onToggleTheme}
            aria-label="切换深浅色主题"
            className="w-9 h-9 rounded-full border flex items-center justify-center cursor-pointer"
            style={{
              backgroundColor: 'var(--subtle-bg)',
              borderColor: 'var(--border)',
              color: 'var(--text)',
            }}
          >
            {theme === 'light' ? <Moon size={16} /> : <Sun size={16} />}
          </button>
        </div>

        {/* 灵偶家族视觉标识 */}
        <div
          className="flex items-center justify-between px-3 py-2.5 rounded-2xl"
          style={{ backgroundColor: 'var(--subtle-bg)' }}
        >
          <BotAvatar color="teal" size={30} label="家庭生活助理" />
          <BotAvatar color="blue" size={30} label="大总管" />
          <BotAvatar color="purple" size={30} label="个人技术助手" />
          <BotAvatar color="amber" size={30} label="预算顾问" />
          <BotAvatar color="mint" size={30} label="代码工作流" />
          <BotAvatar color="slate" size={30} label="本地审批守护" />
        </div>

        {/* 成员被停用或移除时的秒级失效提示横幅 */}
        {revokedReason && (
          <div
            role="alert"
            className="rounded-2xl px-4 py-3 text-xs font-medium border"
            style={{
              backgroundColor: 'var(--red-soft)',
              color: 'var(--red)',
              borderColor: 'var(--red-border)',
            }}
          >
            {revokedReason}
          </div>
        )}
        {authStorageError && (
          <div
            role="alert"
            className="rounded-2xl px-4 py-3 text-xs font-medium border"
            style={{
              backgroundColor: 'var(--red-soft)',
              color: 'var(--red)',
              borderColor: 'var(--red-border)',
            }}
          >
            {authStorageError}
          </div>
        )}

        {/* 模式切换胶囊 */}
        <div
          className="grid gap-1 p-1 rounded-2xl"
          style={{
            backgroundColor: 'var(--subtle-bg)',
            gridTemplateColumns:
              hasOwner === false ? 'repeat(3, 1fr)' : 'repeat(2, 1fr)',
          }}
        >
          {hasOwner === false && (
            <button
              type="button"
              onClick={() => {
                setTab('setup');
                setErrorText(null);
              }}
              className="py-2 rounded-xl text-xs font-semibold cursor-pointer"
              style={{
                backgroundColor:
                  tab === 'setup' ? 'var(--card-bg)' : 'transparent',
                color: tab === 'setup' ? 'var(--text)' : 'var(--text-2)',
              }}
            >
              首启建主人
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              setTab('login');
              setErrorText(null);
            }}
            className="py-2 rounded-xl text-xs font-semibold cursor-pointer"
            style={{
              backgroundColor:
                tab === 'login' ? 'var(--card-bg)' : 'transparent',
              color: tab === 'login' ? 'var(--text)' : 'var(--text-2)',
            }}
          >
            账号登录
          </button>
          <button
            type="button"
            onClick={() => {
              setTab('invite');
              setErrorText(null);
            }}
            className="py-2 rounded-xl text-xs font-semibold cursor-pointer"
            style={{
              backgroundColor:
                tab === 'invite' ? 'var(--card-bg)' : 'transparent',
              color: tab === 'invite' ? 'var(--text)' : 'var(--text-2)',
            }}
          >
            家人邀请码加入
          </button>
        </div>

        <form onSubmit={handleSubmit} className="flex flex-col gap-3.5">
          {tab === 'invite' ? (
            <>
              <label className="flex flex-col gap-1.5 text-xs font-medium">
                <span>家庭邀请码</span>
                <input
                  type="text"
                  required
                  placeholder="输入主人分享的 8 位邀请码"
                  value={inviteCode}
                  onChange={(e) => setInviteCode(e.target.value)}
                  className="px-3.5 py-2.5 rounded-xl border text-sm outline-none"
                  style={{
                    backgroundColor: 'var(--canvas-bg)',
                    borderColor: 'var(--border)',
                    color: 'var(--text)',
                  }}
                />
              </label>
              <p className="text-[11px]" style={{ color: 'var(--muted)' }}>
                邀请码只用来注册。请设置自己的登录账号和密码，退出后在「账号登录」里再次进入，不用再找主人要新邀请码。
              </p>
              <label className="flex flex-col gap-1.5 text-xs font-medium">
                <span>登录账号</span>
                <input
                  type="text"
                  required
                  minLength={2}
                  maxLength={64}
                  autoComplete="username"
                  placeholder="字母、数字或 _ . -，至少 2 位"
                  value={familyUsername}
                  onChange={(e) => setFamilyUsername(e.target.value)}
                  className="px-3.5 py-2.5 rounded-xl border text-sm outline-none"
                  style={{
                    backgroundColor: 'var(--canvas-bg)',
                    borderColor: 'var(--border)',
                    color: 'var(--text)',
                  }}
                />
              </label>
              <label className="flex flex-col gap-1.5 text-xs font-medium">
                <span>登录密码</span>
                <input
                  type="password"
                  required
                  minLength={6}
                  autoComplete="new-password"
                  placeholder="设置至少 6 位密码"
                  value={familyPassword}
                  onChange={(e) => setFamilyPassword(e.target.value)}
                  className="px-3.5 py-2.5 rounded-xl border text-sm outline-none"
                  style={{
                    backgroundColor: 'var(--canvas-bg)',
                    borderColor: 'var(--border)',
                    color: 'var(--text)',
                  }}
                />
              </label>
              <label className="flex flex-col gap-1.5 text-xs font-medium">
                <span>你在家里的称呼</span>
                <input
                  type="text"
                  required
                  maxLength={24}
                  placeholder="例如：伴侣、妈妈、爸爸"
                  value={familyDisplayName}
                  onChange={(e) => setFamilyDisplayName(e.target.value)}
                  className="px-3.5 py-2.5 rounded-xl border text-sm outline-none"
                  style={{
                    backgroundColor: 'var(--canvas-bg)',
                    borderColor: 'var(--border)',
                    color: 'var(--text)',
                  }}
                />
              </label>
            </>
          ) : (
            <>
              <label className="flex flex-col gap-1.5 text-xs font-medium">
                <span>管理员账号</span>
                <input
                  type="text"
                  required
                  placeholder="例如：owner"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  className="px-3.5 py-2.5 rounded-xl border text-sm outline-none"
                  style={{
                    backgroundColor: 'var(--canvas-bg)',
                    borderColor: 'var(--border)',
                    color: 'var(--text)',
                  }}
                />
              </label>
              {tab === 'setup' && (
                <label className="flex flex-col gap-1.5 text-xs font-medium">
                  <span>显示称呼</span>
                  <input
                    type="text"
                    required
                    maxLength={24}
                    placeholder="例如：主人"
                    value={ownerDisplayName}
                    onChange={(e) => setOwnerDisplayName(e.target.value)}
                    className="px-3.5 py-2.5 rounded-xl border text-sm outline-none"
                    style={{
                      backgroundColor: 'var(--canvas-bg)',
                      borderColor: 'var(--border)',
                      color: 'var(--text)',
                    }}
                  />
                </label>
              )}
              <label className="flex flex-col gap-1.5 text-xs font-medium">
                <span>登录密码</span>
                <input
                  type="password"
                  required
                  minLength={tab === 'setup' ? 6 : 1}
                  placeholder={tab === 'setup' ? '设置至少 6 位密码' : '输入密码'}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  className="px-3.5 py-2.5 rounded-xl border text-sm outline-none"
                  style={{
                    backgroundColor: 'var(--canvas-bg)',
                    borderColor: 'var(--border)',
                    color: 'var(--text)',
                  }}
                />
              </label>
              {tab === 'login' && (
                <p className="text-[11px]" style={{ color: 'var(--muted)' }}>
                  主人和已经注册过的家庭成员，都用加入时设置的账号和密码在这里登录。
                </p>
              )}
            </>
          )}

          {errorText && (
            <div
              role="alert"
              className="rounded-xl px-3.5 py-2 text-xs"
              style={{
                backgroundColor: 'var(--red-soft)',
                color: 'var(--red)',
              }}
            >
              {errorText}
            </div>
          )}

          <button
            type="submit"
            disabled={submitting}
            className="mt-1 py-2.5 rounded-full text-sm font-semibold cursor-pointer disabled:opacity-60"
            style={{
              backgroundColor: 'var(--ink-btn)',
              color: 'var(--ink-btn-text)',
            }}
          >
            {submitting
              ? '处理中...'
              : tab === 'setup'
                ? '初始化主人账号并进入'
                : tab === 'invite'
                  ? '注册并加入家庭空间'
                  : '登录 NBot'}
          </button>
        </form>

        {/* 云端中枢地址设置区（安卓 APK / Tauri 桌面端默认展开，网页端可折叠切换） */}
        <div
          className="pt-3 border-t flex flex-col gap-2 text-xs"
          style={{ borderColor: 'var(--border-soft)' }}
        >
          {!showServerConfig ? (
            <button
              type="button"
              onClick={() => setShowServerConfig(true)}
              className="inline-flex items-center justify-center gap-1.5 text-[11px] cursor-pointer"
              style={{ color: 'var(--muted)' }}
            >
              <Globe size={12} />
              <span>配置云端中枢地址（桌面端 / 安卓客户端）</span>
            </button>
          ) : (
            <div className="flex flex-col gap-1.5">
              <label className="flex flex-col gap-1 font-medium">
                <span className="inline-flex items-center gap-1">
                  <Globe size={12} />
                  <span>
                    云端中枢地址{requiresServerConfig ? '（必填）' : '（可选，留空同源）'}
                  </span>
                </span>
                <div className="flex gap-1.5">
                  <input
                    type="url"
                    aria-label="云端中枢地址"
                    placeholder="https://nbot.example.com"
                    value={serverUrlInput}
                    onChange={(e) => setServerUrlInput(e.target.value)}
                    className="flex-1 min-w-0 px-3 py-1.5 rounded-xl border text-xs outline-none"
                    style={{
                      backgroundColor: 'var(--canvas-bg)',
                      borderColor: 'var(--border)',
                      color: 'var(--text)',
                    }}
                  />
                  <button
                    type="button"
                    onClick={() => { void applyServerUrl(serverUrlInput); }}
                    className="px-3 py-1.5 rounded-xl border font-semibold cursor-pointer shrink-0"
                    style={{
                      backgroundColor: 'var(--subtle-bg)',
                      borderColor: 'var(--border)',
                    }}
                  >
                    应用地址
                  </button>
                </div>
              </label>
              {serverNotice && (
                <span className="text-[11px]" style={{ color: 'var(--green)' }}>
                  {serverNotice}
                </span>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
