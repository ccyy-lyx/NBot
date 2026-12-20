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
import {
  getApiBaseGeneration,
  getApiBaseUrl,
  NBotApiClient,
  subscribeApiBaseChange,
  type CredentialOwnership,
} from '../lib/api';
import { clearNotificationAttentionSnapshots } from '../lib/nativeBridge';
import {
  NBotWsClient,
  readAccessTokenContext,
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
  /** 会话签发/所属的服务地址；切换服务后旧凭据不得发往新地址。 */
  apiBase?: string;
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
      const currentBase = getApiBaseUrl();
      if (parsed.apiBase !== undefined && parsed.apiBase !== currentBase) return null;
      const normalized: StoredSession = { ...parsed, apiBase: currentBase };
      if (parsed.apiBase === undefined) {
        // 旧版本缓存无服务归属：首次载入即绑定当前地址，之后切服/重载按归属拒绝。
        try {
          window.localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(normalized));
        } catch {
          // 忽略受限存储环境
        }
      }
      return normalized;
    }
  } catch {
    // 忽略损坏缓存
  }
  return null;
}

function normalizeInitialSession(session: StoredSession | null | undefined): StoredSession | null {
  if (!session) return null;
  const currentBase = getApiBaseUrl();
  if (session.apiBase !== undefined && session.apiBase !== currentBase) return null;
  return { ...session, apiBase: currentBase };
}

function readStoredSessionRecord(): Partial<StoredSession> | null {
  try {
    const raw = window.localStorage.getItem(SESSION_STORAGE_KEY);
    if (!raw) return null;
    return JSON.parse(raw) as Partial<StoredSession>;
  } catch {
    return null;
  }
}

/** 切服时只删除仍属于旧服务的共享会话；新服务已落盘的登录（如 B 会话）必须保留。 */
function removeStoredSessionForService(previousBase: string): void {
  const stored = readStoredSessionRecord();
  if (!stored) return;
  if (stored.apiBase !== undefined && stored.apiBase !== previousBase) return;
  try {
    window.localStorage.removeItem(SESSION_STORAGE_KEY);
  } catch {
    // 忽略受限存储环境
  }
}

/** 退出或撤权时只删除与本次凭据同服务同登录的共享会话，避免迟到清理误删另一服务的新登录。 */
function removeStoredSessionForCredential(ownership: CredentialOwnership | null): void {
  if (!ownership) return;
  const stored = readStoredSessionRecord();
  if (!stored) return;
  if (stored.apiBase !== undefined && stored.apiBase !== ownership.apiBase) return;
  const sameToken = stored.accessToken !== undefined && stored.accessToken === ownership.token;
  const sameRefresh = stored.refreshToken !== undefined && stored.refreshToken === ownership.refreshToken;
  const missingTokens = stored.accessToken === undefined && stored.refreshToken === undefined;
  if (!sameToken && !sameRefresh && !missingTokens) return;
  try {
    window.localStorage.removeItem(SESSION_STORAGE_KEY);
  } catch {
    // 忽略受限存储环境
  }
}

export interface AuthContextValue {
  user: UserSummary | null;
  accessToken: string | null;
  authGeneration: number;
  /** 当前服务地址与切换代际；连接、请求与缓存归属均据此约束。 */
  apiBase: string;
  serviceGeneration: number;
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
    initialSession !== undefined ? normalizeInitialSession(initialSession) : loadStoredSession()
  );
  const [revokedReason, setRevokedReason] = useState<string | null>(null);
  const [forbiddenNotice, setForbiddenNotice] = useState<string | null>(null);
  const [serviceGeneration, setServiceGeneration] = useState<number>(() => getApiBaseGeneration());
  const serviceGenerationRef = useRef(serviceGeneration);
  serviceGenerationRef.current = serviceGeneration;
  const apiBaseRef = useRef(getApiBaseUrl());

  const tokenRef = useRef<string | null>(session?.accessToken ?? null);
  const refreshRef = useRef<string | null>(session?.refreshToken ?? null);
  // 在 React 下一次渲染前同步失效旧访问，避免同令牌重新登录复用旧代际。
  const sessionGenerationRef = useRef(0);
  const sessionSubjectRef = useRef(session?.user ? { id: session.user.id, role: session.user.role } : null);
  const sessionIdentityRef = useRef<{ base: string; userId: string; role: string; sid: string | null } | null>(
    session?.user
      ? {
          base: session.apiBase ?? getApiBaseUrl(),
          userId: session.user.id,
          role: session.user.role,
          sid: readAccessTokenContext(session.accessToken).sid,
        }
      : null
  );
  // 凭据归属快照与当前令牌同生共灭；请求、续期、登出、上传与 WS 发送前都据此核对当前服务。
  const credentialOwnershipRef = useRef<CredentialOwnership | null>(
    session?.accessToken
      ? {
          apiBase: session.apiBase ?? getApiBaseUrl(),
          serviceGeneration: getApiBaseGeneration(),
          sessionGeneration: 0,
          token: session.accessToken,
          refreshToken: session.refreshToken,
        }
      : null
  );
  // 已确认身份（HTTP getMe 成功）绑定到具体服务、登录代与 sid；新服务或新登录必须重新确认。
  const identityConfirmedKeyRef = useRef<string | null>(null);
  const [sessionEpoch, setSessionEpoch] = useState(0);

  const wsRef = useRef<NBotWsClient | null>(null);
  const listenersRef = useRef<Set<WsListener>>(new Set());
  const stateListenersRef = useRef<Set<WsStateListener>>(new Set());
  const [wsConnectionState, setWsConnectionState] =
    useState<WsConnectionState>('offline');
  const wsConnectionStateRef = useRef<WsConnectionState>('offline');
  wsConnectionStateRef.current = wsConnectionState;
  // 首次 getMe 完成（成功或暂态失败）后再建立 WS；失败时允许握手但业务帧仍由身份确认门拦截。
  const [sessionReadyForWs, setSessionReadyForWs] = useState<boolean>(
    () => disableAutoWs || !session?.accessToken
  );

  const currentIdentityKey = useCallback((): string | null => {
    const identity = sessionIdentityRef.current;
    if (!identity) return null;
    return JSON.stringify([
      identity.base,
      serviceGenerationRef.current,
      identity.userId,
      identity.role,
      identity.sid ?? '',
    ]);
  }, []);

  const clearLocalSession = useCallback((reason: string | null = null) => {
    const ownership = credentialOwnershipRef.current;
    // 同步清空令牌引用，避免未决请求在下一帧渲染前继续读到旧令牌
    sessionGenerationRef.current += 1;
    sessionSubjectRef.current = null;
    sessionIdentityRef.current = null;
    credentialOwnershipRef.current = null;
    identityConfirmedKeyRef.current = null;
    clearNotificationAttentionSnapshots();
    tokenRef.current = null;
    refreshRef.current = null;
    wsRef.current?.dispose();
    wsRef.current = null;
    setSessionState(null);
    setSessionReadyForWs(false);
    setForbiddenNotice(null);
    setRevokedReason(reason);
    setSessionEpoch((value) => value + 1);
    removeStoredSessionForCredential(ownership);
  }, []);

  const setSession = useCallback((auth: AuthResp) => {
    const base = getApiBaseUrl();
    const serviceGeneration = getApiBaseGeneration();
    const sid = readAccessTokenContext(auth.accessToken).sid;
    const previous = sessionIdentityRef.current;
    const continuation = Boolean(
      previous &&
      previous.base === base &&
      previous.userId === auth.user.id &&
      previous.role === auth.user.role &&
      previous.sid === sid,
    );
    const next: StoredSession = {
      accessToken: auth.accessToken,
      refreshToken: auth.refreshToken,
      user: auth.user,
      apiBase: base,
    };
    // 同步刷新引用，保证 api.ts 在 401 静默续期后立刻重放原请求时携带全新 Bearer 令牌
    sessionGenerationRef.current += 1;
    const nextGeneration = sessionGenerationRef.current;
    if (
      !previous ||
      previous.base !== base ||
      previous.userId !== auth.user.id ||
      previous.role !== auth.user.role ||
      previous.sid !== sid
    ) {
      clearNotificationAttentionSnapshots();
    }
    if (!continuation) {
      // 新服务/新登录：立即停用旧连接与旧会话回调，待目标服务以自身凭据确认会话后再建连收事件。
      wsRef.current?.dispose();
      wsRef.current = null;
      identityConfirmedKeyRef.current = null;
    } else {
      const nextKey = JSON.stringify([base, serviceGeneration, auth.user.id, auth.user.role, sid ?? '']);
      if (identityConfirmedKeyRef.current !== nextKey) identityConfirmedKeyRef.current = null;
    }
    sessionSubjectRef.current = { id: auth.user.id, role: auth.user.role };
    sessionIdentityRef.current = { base, userId: auth.user.id, role: auth.user.role, sid };
    credentialOwnershipRef.current = {
      apiBase: base,
      serviceGeneration,
      sessionGeneration: nextGeneration,
      token: auth.accessToken,
      refreshToken: auth.refreshToken,
    };
    tokenRef.current = next.accessToken;
    refreshRef.current = next.refreshToken;
    setSessionState(next);
    setSessionReadyForWs(continuation ? true : disableAutoWs);
    setRevokedReason(null);
    setForbiddenNotice(null);
    setSessionEpoch((value) => value + 1);
    try {
      window.localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // 忽略
    }
  }, [disableAutoWs]);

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
        getCredentialOwnership: () => credentialOwnershipRef.current,
        onCredentialOwnershipInvalid: () => clearLocalSession(null),
        onTokensRefreshed: setSession,
        onAuthRevoked: handleRevoked,
        onForbidden: handleForbidden,
      }),
    [setSession, handleRevoked, handleForbidden, clearLocalSession]
  );

  const logout = useCallback(
    (reason: string | null = null) => {
      const ownership = credentialOwnershipRef.current;
      const currentRefresh = refreshRef.current;
      clearLocalSession(reason);
      if (currentRefresh && ownership && !reason) {
        // 主动退出只允许把旧刷新凭据发往其绑定的原服务；若地址已切换则由 request fail closed。
        void api.logoutSession(currentRefresh, ownership).catch(() => undefined);
      }
    },
    [clearLocalSession, api]
  );

  // 同页与同源跨标签切服：同步停用旧 WS/回调/心跳/重连与旧归属请求，清空旧会话凭据与缓存。
  useEffect(() => {
    const unsubscribe = subscribeApiBaseChange((change) => {
      if (change.next === apiBaseRef.current) return;
      const previousBase = apiBaseRef.current;
      apiBaseRef.current = change.next;
      serviceGenerationRef.current = change.generation;
      wsRef.current?.dispose();
      wsRef.current = null;
      api.resetForServiceChange();
      sessionGenerationRef.current += 1;
      sessionSubjectRef.current = null;
      sessionIdentityRef.current = null;
      credentialOwnershipRef.current = null;
      identityConfirmedKeyRef.current = null;
      clearNotificationAttentionSnapshots();
      tokenRef.current = null;
      refreshRef.current = null;
      setSessionState(null);
      setSessionReadyForWs(false);
      setForbiddenNotice(null);
      setRevokedReason(null);
      setServiceGeneration(change.generation);
      setSessionEpoch((value) => value + 1);
      removeStoredSessionForService(previousBase);
    });
    return unsubscribe;
  }, [api]);

  // 冷启动/新登录校验本地缓存会话完成后再打开业务帧接收门；getMe 暂态失败按退避重试确认。
  useEffect(() => {
    if (disableAutoWs || !session?.accessToken) {
      return;
    }
    const base = getApiBaseUrl();
    const serviceGenerationAtStart = getApiBaseGeneration();
    const generation = sessionGenerationRef.current;
    const identity = sessionIdentityRef.current;
    if (!identity || identity.base !== base) return;
    const confirmKey = JSON.stringify([
      base,
      serviceGenerationAtStart,
      identity.userId,
      identity.role,
      identity.sid ?? '',
    ]);
    if (identityConfirmedKeyRef.current === confirmKey) {
      setSessionReadyForWs(true);
      return;
    }
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let retryCount = 0;
    const stillCurrent = () =>
      active &&
      generation === sessionGenerationRef.current &&
      getApiBaseUrl() === base &&
      getApiBaseGeneration() === serviceGenerationAtStart &&
      tokenRef.current === session.accessToken;
    const confirm = () => {
      if (!stillCurrent()) return;
      api
        .getMe()
        .then((res) => {
          if (!stillCurrent()) return;
          if (sessionSubjectRef.current && (sessionSubjectRef.current.id !== res.user.id || sessionSubjectRef.current.role !== res.user.role)) {
            sessionGenerationRef.current += 1;
            if (credentialOwnershipRef.current) {
              credentialOwnershipRef.current = {
                ...credentialOwnershipRef.current,
                sessionGeneration: sessionGenerationRef.current,
              };
            }
            clearNotificationAttentionSnapshots();
            const current = sessionIdentityRef.current;
            if (current) {
              sessionIdentityRef.current = { ...current, userId: res.user.id, role: res.user.role };
            }
          }
          sessionSubjectRef.current = { id: res.user.id, role: res.user.role };
          setSessionState((prev) =>
            prev && prev.apiBase === base ? { ...prev, user: res.user } : prev
          );
          const key = currentIdentityKey();
          if (key) {
            identityConfirmedKeyRef.current = key;
            setSessionReadyForWs(true);
            wsRef.current?.notifyIdentityConfirmed();
          }
        })
        .catch(() => {
          if (!stillCurrent() || !tokenRef.current) return;
          // getMe 暂态失败允许 WS 握手可用，但业务帧接收门保持关闭；沿用重连指数退避重试身份确认。
          setSessionReadyForWs(true);
          const delay = Math.min(1000 * 2 ** retryCount, 15000);
          retryCount += 1;
          timer = setTimeout(confirm, delay);
        });
    };
    confirm();
    return () => {
      active = false;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [api, session?.accessToken, sessionEpoch, disableAutoWs, currentIdentityKey]);

  useEffect(() => {
    if (!session?.accessToken) {
      wsRef.current?.dispose();
      wsRef.current = null;
      return;
    }

    const clientToken = session.accessToken;
    const clientBase = getApiBaseUrl();
    const clientServiceGeneration = getApiBaseGeneration();
    const clientSessionGeneration = sessionGenerationRef.current;
    let clientDisposed = false;
    const clientRef: { current: NBotWsClient | null } = { current: null };
    const isCurrentClient = () => {
      const ownership = credentialOwnershipRef.current;
      return (
        !clientDisposed &&
        clientRef.current !== null &&
        wsRef.current === clientRef.current &&
        getApiBaseUrl() === clientBase &&
        getApiBaseGeneration() === clientServiceGeneration &&
        tokenRef.current === clientToken &&
        sessionGenerationRef.current === clientSessionGeneration &&
        ownership !== null &&
        ownership.token === clientToken &&
        ownership.apiBase === clientBase &&
        ownership.serviceGeneration === clientServiceGeneration &&
        ownership.sessionGeneration === clientSessionGeneration
      );
    };
    const client = new NBotWsClient({
      token: session.accessToken,
      apiBase: clientBase,
      isCurrent: isCurrentClient,
      isIdentityConfirmed: () => {
        const key = currentIdentityKey();
        return Boolean(key && identityConfirmedKeyRef.current === key);
      },
      onRevoked: (reason) => {
        if (isCurrentClient()) handleRevoked(reason);
      },
      onEvent: (event) => {
        if (!isCurrentClient()) return;
        for (const fn of listenersRef.current) {
          fn(event);
        }
      },
      onStateChange: (state) => {
        if (wsRef.current !== clientRef.current && state !== 'offline') return;
        setWsConnectionState(state);
        for (const fn of stateListenersRef.current) {
          fn(state);
        }
      },
    });
    clientRef.current = client;
    wsRef.current = client;
    if (!disableAutoWs && sessionReadyForWs) {
      client.connect();
    }

    return () => {
      clientDisposed = true;
      client.dispose();
      if (wsRef.current === client) {
        wsRef.current = null;
      }
    };
  }, [session?.accessToken, sessionEpoch, handleRevoked, disableAutoWs, sessionReadyForWs, currentIdentityKey]);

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
      } else if (tokenRef.current) {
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
      apiBase: apiBaseRef.current,
      serviceGeneration,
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
      serviceGeneration,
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
