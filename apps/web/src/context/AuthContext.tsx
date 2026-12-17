/**
 * 全局认证态、WS 同步与角色路由守卫上下文（apps/web）
 * 职责：持久化登录会话、冷启动核验会话有效性、管理 /ws/client 生命周期、响应 401/session.revoked 瞬间清态，以及接通 403 无权态跳转。
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type { AuthResp, UserSummary, WsEvent } from '@nbot/shared';
import { NBotApiClient } from '../lib/api';
import { clearNotificationAttentionSnapshots } from '../lib/nativeBridge';
import {
  NBotWsClient,
  type WsConnectionState,
  type WsListener,
  type WsStateListener,
} from '../lib/wsClient';

/** 仅主人可访问的受限路径前缀（家人直访必拦截至无访问权限页） */
export const OWNER_ONLY_PATHS = ['/code', '/settings/system'] as const;

const SESSION_STORAGE_KEY = 'nbot.auth.session';

export interface StoredSession {
  accessToken: string;
  refreshToken: string;
  user: UserSummary;
}

/** 校验当前角色是否禁止访问指定路径 */
export function isPathForbiddenForUser(
  pathname: string,
  user: UserSummary | null
): boolean {
  if (!user || user.role === 'owner') {
    return false;
  }
  const normalized = pathname.toLowerCase();
  return OWNER_ONLY_PATHS.some(
    (prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`)
  );
}

function loadStoredSession(): StoredSession | null {
  try {
    const raw = window.localStorage.getItem(SESSION_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as StoredSession;
    if (parsed?.accessToken && parsed?.user?.id && parsed?.user?.role) {
      return parsed;
    }
  } catch {
    // 忽略损坏缓存
  }
  return null;
}

export interface AuthContextValue {
  user: UserSummary | null;
  accessToken: string | null;
  authGeneration: number;
  revokedReason: string | null;
  forbiddenNotice: string | null;
  api: NBotApiClient;
  setSession: (auth: AuthResp) => void;
  logout: (reason?: string | null) => void;
  clearRevokedReason: () => void;
  clearForbiddenNotice: () => void;
  subscribeWs: (listener: WsListener) => () => void;
  /** WS 连接状态：connecting / online / syncing / offline */
  wsConnectionState: WsConnectionState;
  subscribeWsState: (listener: WsStateListener) => () => void;
  /** 对账期间置为 syncing，结束后恢复 online */
  setWsSyncing: (syncing: boolean) => void;
  /** 仅供测试注入实时事件，验证 session.revoked 等响应 */
  emitWsEventForTest: (event: WsEvent) => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export interface AuthProviderProps {
  children: ReactNode;
  initialSession?: StoredSession | null;
  disableAutoWs?: boolean;
}

export function AuthProvider({
  children,
  initialSession,
  disableAutoWs = false,
}: AuthProviderProps) {
  const [session, setSessionState] = useState<StoredSession | null>(() =>
    initialSession !== undefined ? initialSession : loadStoredSession()
  );
  const [revokedReason, setRevokedReason] = useState<string | null>(null);
  const [forbiddenNotice, setForbiddenNotice] = useState<string | null>(null);

  const tokenRef = useRef<string | null>(session?.accessToken ?? null);
  const refreshRef = useRef<string | null>(session?.refreshToken ?? null);
  // 在 React 下一次渲染前同步失效旧访问，避免同令牌重新登录复用旧代际。
  const sessionGenerationRef = useRef(0);
  const sessionSubjectRef = useRef(session?.user ? { id: session.user.id, role: session.user.role } : null);
  tokenRef.current = session?.accessToken ?? null;
  refreshRef.current = session?.refreshToken ?? null;

  const wsRef = useRef<NBotWsClient | null>(null);
  const listenersRef = useRef<Set<WsListener>>(new Set());
  const stateListenersRef = useRef<Set<WsStateListener>>(new Set());
  const [wsConnectionState, setWsConnectionState] =
    useState<WsConnectionState>('offline');
  const wsConnectionStateRef = useRef<WsConnectionState>('offline');
  wsConnectionStateRef.current = wsConnectionState;

  const [sessionReadyForWs, setSessionReadyForWs] = useState<boolean>(
    () => disableAutoWs || !session?.accessToken
  );

  const clearLocalSession = useCallback((reason: string | null = null) => {
    // 同步清空令牌引用，避免未决请求在下一帧渲染前继续读到旧令牌
    sessionGenerationRef.current += 1;
    sessionSubjectRef.current = null;
    clearNotificationAttentionSnapshots();
    tokenRef.current = null;
    refreshRef.current = null;
    wsRef.current?.dispose();
    wsRef.current = null;
    setSessionState(null);
    setSessionReadyForWs(false);
    setForbiddenNotice(null);
    setRevokedReason(reason);
    try {
      window.localStorage.removeItem(SESSION_STORAGE_KEY);
    } catch {
      // 忽略
    }
  }, []);

  const setSession = useCallback((auth: AuthResp) => {
    const next: StoredSession = {
      accessToken: auth.accessToken,
      refreshToken: auth.refreshToken,
      user: auth.user,
    };
    // 同步刷新引用，保证 api.ts 在 401 静默续期后立刻重放原请求时携带全新 Bearer 令牌
    sessionGenerationRef.current += 1;
    if (sessionSubjectRef.current && (sessionSubjectRef.current.id !== auth.user.id || sessionSubjectRef.current.role !== auth.user.role)) {
      clearNotificationAttentionSnapshots();
    }
    sessionSubjectRef.current = { id: auth.user.id, role: auth.user.role };
    tokenRef.current = next.accessToken;
    refreshRef.current = next.refreshToken;
    setSessionState(next);
    setSessionReadyForWs(true);
    setRevokedReason(null);
    setForbiddenNotice(null);
    try {
      window.localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // 忽略
    }
  }, []);

  const clearRevokedReason = useCallback(() => {
    setRevokedReason(null);
  }, []);

  const clearForbiddenNotice = useCallback(() => {
    setForbiddenNotice(null);
  }, []);

  const handleRevoked = useCallback(
    (reason: string) => {
      clearLocalSession(reason || '账号已被停用或移除，已下线');
    },
    [clearLocalSession]
  );

  const handleForbidden = useCallback((userMessage: string) => {
    setForbiddenNotice(userMessage || '无访问权限');
  }, []);

  const api = useMemo(
    () =>
      new NBotApiClient({
        getAccessToken: () => tokenRef.current,
        getRefreshToken: () => refreshRef.current,
        getSessionGeneration: () => sessionGenerationRef.current,
        onTokensRefreshed: setSession,
        onAuthRevoked: handleRevoked,
        onForbidden: handleForbidden,
      }),
    [setSession, handleRevoked, handleForbidden]
  );

  const logout = useCallback(
    (reason: string | null = null) => {
      const currentRefresh = refreshRef.current;
      clearLocalSession(reason);
      if (currentRefresh && !reason) {
        // 主动退出时异步通知服务端吊销当前设备刷新会话（不阻塞 UI 退出）
        void api.logoutSession(currentRefresh).catch(() => undefined);
      }
    },
    [clearLocalSession, api]
  );

  // 冷启动校验本地缓存会话完成后再建立 WS，避免过期令牌触发 WS 竞态误判
  useEffect(() => {
    if (disableAutoWs || !session?.accessToken) {
      return;
    }
    let active = true;
    const generation = sessionGenerationRef.current;
    api
      .getMe()
      .then((res) => {
        if (!active || generation !== sessionGenerationRef.current) return;
        if (sessionSubjectRef.current && (sessionSubjectRef.current.id !== res.user.id || sessionSubjectRef.current.role !== res.user.role)) {
          sessionGenerationRef.current += 1;
          clearNotificationAttentionSnapshots();
        }
        sessionSubjectRef.current = { id: res.user.id, role: res.user.role };
        setSessionState((prev) =>
          prev ? { ...prev, user: res.user } : prev
        );
        setSessionReadyForWs(true);
      })
      .catch(() => {
        // 401 已由 onAuthRevoked 统一清态，暂态网络错误仍放行 WS 进入退避重连
        if (active && tokenRef.current) {
          setSessionReadyForWs(true);
        }
      });
    return () => {
      active = false;
    };
  }, [api, session?.accessToken, disableAutoWs]);

  useEffect(() => {
    if (!session?.accessToken) {
      wsRef.current?.dispose();
      wsRef.current = null;
      return;
    }

    const client = new NBotWsClient({
      token: session.accessToken,
      onRevoked: handleRevoked,
      onEvent: (event) => {
        for (const fn of listenersRef.current) {
          fn(event);
        }
      },
      onStateChange: (state) => {
        setWsConnectionState(state);
        for (const fn of stateListenersRef.current) {
          fn(state);
        }
      },
    });
    wsRef.current = client;
    if (!disableAutoWs && sessionReadyForWs) {
      client.connect();
    }

    return () => {
      client.dispose();
      if (wsRef.current === client) {
        wsRef.current = null;
      }
    };
  }, [session?.accessToken, handleRevoked, disableAutoWs, sessionReadyForWs]);

  const subscribeWs = useCallback((listener: WsListener) => {
    listenersRef.current.add(listener);
    return () => {
      listenersRef.current.delete(listener);
    };
  }, []);

  const subscribeWsState = useCallback((listener: WsStateListener) => {
    stateListenersRef.current.add(listener);
    listener(wsConnectionStateRef.current);
    return () => {
      stateListenersRef.current.delete(listener);
    };
  }, []);

  const setWsSyncing = useCallback((syncing: boolean) => {
    wsRef.current?.setSyncing(syncing);
  }, []);

  const emitWsEventForTest = useCallback(
    (event: WsEvent) => {
      if (wsRef.current) {
        wsRef.current.dispatch(event);
      } else if (event.type === 'session.revoked') {
        const reason =
          (event.payload as { reason?: string } | undefined)?.reason ??
          '账号已被停用或移除，已下线';
        handleRevoked(reason);
      } else {
        for (const fn of listenersRef.current) {
          fn(event);
        }
      }
    },
    [handleRevoked]
  );

  const value = useMemo<AuthContextValue>(
    () => ({
      user: session?.user ?? null,
      accessToken: session?.accessToken ?? null,
      authGeneration: sessionGenerationRef.current,
      revokedReason,
      forbiddenNotice,
      api,
      setSession,
      logout,
      clearRevokedReason,
      clearForbiddenNotice,
      subscribeWs,
      wsConnectionState,
      subscribeWsState,
      setWsSyncing,
      emitWsEventForTest,
    }),
    [
      session,
      revokedReason,
      forbiddenNotice,
      api,
      setSession,
      logout,
      clearRevokedReason,
      clearForbiddenNotice,
      subscribeWs,
      wsConnectionState,
      subscribeWsState,
      setWsSyncing,
      emitWsEventForTest,
    ]
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth 必须在 AuthProvider 内部使用');
  }
  return ctx;
}
