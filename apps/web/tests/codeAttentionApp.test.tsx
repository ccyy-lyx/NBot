import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { StrictMode, useEffect } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type {
  CodeApprovalDto, CodeAttentionEventDto, CodeAttentionGroupDto, CodeAttentionListDto,
  CodeMessageDto, CodeQuestionDto, CodeRecoveryDto, CodeSessionContext, CodeSessionDto,
  CodeSessionStateDto, CodeWorkspaceStatusDto, UserSummary, WsEvent,
} from '@nbot/shared';
import { AppContent } from '../src/App';
import { AuthProvider, useAuth, type AuthResponseEnvelope } from '../src/context/AuthContext';
import { getApiBaseGeneration, getApiBaseUrl } from '../src/lib/api';
import { rememberNotificationTarget } from '../src/lib/nativeBridge';

const __fakeIdbStores: Record<string, Map<unknown, unknown>> = {
  meta: new Map(), sessions: new Map(), tombstones: new Map(),
};
function __resetFakeIdb() {
  for (const store of Object.values(__fakeIdbStores)) store.clear();
}
function __installFakeIdb() {
  const db = {
    objectStoreNames: { contains: (name: string) => name in __fakeIdbStores },
    createObjectStore: (name: string) => {
      if (!(name in __fakeIdbStores)) __fakeIdbStores[name] = new Map();
      return {};
    },
    close: () => undefined,
    transaction: (storeNames: string[], mode: string) => {
      const tx: {
        oncomplete: (() => void) | null; onabort: (() => void) | null; onerror: (() => void) | null;
      } = { oncomplete: null, onabort: null, onerror: null };
      const draft: Record<string, Map<unknown, unknown>> = {};
      for (const name of storeNames) draft[name] = new Map(__fakeIdbStores[name] ?? []);
      let pending = 0;
      let settled = false;
      const maybeDone = () => {
        if (pending === 0 && !settled) {
          queueMicrotask(() => {
            if (pending === 0 && !settled) {
              settled = true;
              if (mode === 'readwrite') {
                for (const name of storeNames) __fakeIdbStores[name] = new Map(draft[name]!);
              }
              tx.oncomplete?.();
            }
          });
        }
      };
      const makeReq = (run: () => unknown) => {
        const req: {
          result: unknown; error: unknown; onsuccess: (() => void) | null; onerror: (() => void) | null;
        } = { result: undefined, error: null, onsuccess: null, onerror: null };
        pending += 1;
        queueMicrotask(() => {
          try {
            req.result = run();
            req.onsuccess?.();
          } catch (error) {
            req.error = error;
            req.onerror?.();
            settled = true;
            tx.onabort?.();
            return;
          }
          pending -= 1;
          maybeDone();
        });
        return req;
      };
      return Object.assign(tx, {
        abort: () => {
          if (!settled) {
            settled = true;
            tx.onabort?.();
          }
        },
        objectStore: (name: string) => ({
          get: (key: unknown) => makeReq(() => draft[name]?.get(key)),
          put: (value: Record<string, unknown>) => makeReq(() => {
            const key = 'key' in value ? value.key : value.id;
            draft[name]!.set(key, value);
            return key;
          }),
          delete: (key: unknown) => makeReq(() => {
            draft[name]?.delete(key);
            return undefined;
          }),
        }),
      });
    },
  };
  vi.stubGlobal('indexedDB', {
    open: () => {
      const req: {
        result: unknown; error: unknown; onsuccess: (() => void) | null; onerror: (() => void) | null;
        onupgradeneeded: (() => void) | null; onblocked: (() => void) | null;
      } = { result: null, error: null, onsuccess: null, onerror: null, onupgradeneeded: null, onblocked: null };
      queueMicrotask(() => {
        req.result = db;
        req.onsuccess?.();
      });
      return req;
    },
  });
}


const owner: UserSummary = {
  id: 'owner', username: 'owner', displayName: '主人', role: 'owner', status: 'active', avatarColor: 'slate',
};
const member: UserSummary = { ...owner, id: 'family', username: 'family', role: 'family' };
const occurredAt = '2026-12-14T01:00:00Z';
const approval: CodeAttentionEventDto = {
  id: 'approval-event', sessionId: 'approval-session', kind: 'approval', title: '待审批', sourceId: 'approval-source',
  occurredAt, readAt: null, ignoredAt: null,
};
const question: CodeAttentionEventDto = {
  ...approval, id: 'question-event', sessionId: 'question-session', kind: 'question', title: '待回答', sourceId: 'question-source',
};

// S22：新版协议身份（签名 sid + 数据代 + 权限代）、签名水位与页面凭证夹具。
const S22_SID = 's22-session-0001';
const S22_DATA_EPOCH = 's22-data-epoch-0001';
const S22_PERMISSION_GENERATION = '7';
const S22_WATERMARK_SIGNATURE = 's22-watermark-signature-00000001';
// 签名水位与 intake 必须相对当前时间仍有效：固定日期会随时间自然过期，导致按有效期过滤后误伤正常用例。
const S22_TEST_CLOCK_MS = Date.now();
const S22_WATERMARK_SNAPSHOT_AT = new Date(S22_TEST_CLOCK_MS - 30_000).toISOString();
const S22_WATERMARK_VALID_UNTIL = new Date(S22_TEST_CLOCK_MS + 6 * 60 * 60_000).toISOString();
const S22_INTAKE = 's22-intake-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx';
const S22_INTAKE_EXPIRES = new Date(S22_TEST_CLOCK_MS + 6 * 60 * 60_000).toISOString();

function base64Url(value: string): string {
  return btoa(value).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}
let tokenSeq = 0;
function makeToken(user: UserSummary, sid = S22_SID, ep = S22_DATA_EPOCH): string {
  const header = base64Url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = base64Url(JSON.stringify({
    sub: user.id, role: user.role, tv: 1, sid, ep, iat: 1, exp: 9_999_999_999, jti: `s22-${++tokenSeq}`,
  }));
  return `${header}.${payload}.${base64Url(`sig-${tokenSeq}`)}`;
}
function auth(user = owner) {
  return { user, accessToken: makeToken(user), refreshToken: `refresh-${user.id}-${tokenSeq}`, expiresIn: 3600 };
}
function storedAuth(user = owner) {
  return {
    ...auth(user),
    apiBase: '',
    loginInstanceId: `login-${user.id}`,
    credentialRevision: 1,
    sid: S22_SID,
    dataEpoch: S22_DATA_EPOCH,
  };
}
function authEnvelope(user = owner): AuthResponseEnvelope {
  return {
    kind: 'login',
    auth: auth(user),
    origin: { apiBase: getApiBaseUrl(), serviceGeneration: getApiBaseGeneration() },
  };
}

function addLegacyActiveCardClass(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(addLegacyActiveCardClass);
  if (!value || typeof value !== 'object') return value;
  const record = value as Record<string, unknown>;
  const next: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(record)) next[key] = addLegacyActiveCardClass(item);
  if (next.cardClass === undefined && typeof next.codeSessionId === 'string' &&
      typeof next.status === 'string' && (typeof next.workerReqId === 'string' || typeof next.reqId === 'string')) {
    next.cardClass = 'active';
  }
  return next;
}

function json(data: unknown, status = 200, normalizeSourceCards = true, headers: Record<string, string> = {}) {
  const payload = normalizeSourceCards ? addLegacyActiveCardClass(data) : data;
  return new Response(JSON.stringify(status === 200 ? { ok: true, data: payload } : { ok: false, error: payload }), { status, headers });
}

function error(code: string, status: number) {
  return json({ code, message: code, userMessage: '请求失败' }, status);
}

function empty(revision = '9007199254740992'): CodeAttentionListDto {
  return { revision, quiet: false, counts: { unreadCount: 0, pendingCount: 0, ignoredPendingCount: 0 },
    pending: [], recent: [], ignored: [], nextCursor: null };
}

function withPending(items: CodeAttentionEventDto[], revision?: string): CodeAttentionListDto {
  return { ...empty(revision), pending: items,
    counts: { unreadCount: items.filter((item) => !item.readAt).length, pendingCount: items.length, ignoredPendingCount: 0 } };
}

/** jsdom 没有真实 WebSocket；仅为需要已验证页面连接的冲突用例提供最小在线握手。 */
class FakeWebSocket {
  static readonly OPEN = 1;
  readyState = 0;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;

  constructor(public readonly url: string) {
    queueMicrotask(() => {
      if (this.readyState !== 0) return;
      this.readyState = 1;
      this.onopen?.(new Event('open'));
    });
  }

  send(_data: string): void {
    // 鉴权帧与心跳在本用例不产生额外响应。
  }
  close(): void { this.readyState = 3; }
}

interface SetupOptions {
  /** 仅在明确需要页面在线连接与在线发送的用例启用。 */
  autoWsOnline?: boolean;
  /** 侧栏工作区夹具：需要从真实侧栏点击会话时提供，默认空数组保持既有用例不变。 */
  codeProjects?: Array<{ id: string; name: string; absPath?: string }>;
}

/** S22 测试替身内的一次服务端访问；按点击冻结的 L（bornRev ≤ L）决定可证旧项。 */
interface TestVisit {
  visitId: string;
  entryId: string;
  entrySeq: string;
  sessionId: string;
  lower: bigint;
  candidateDigest: string;
  candidateCount: number;
  candidateChunkCount: number;
  candidates: string[];
  ambiguous: Set<string>;
  chunkNos: Set<number>;
  receivedChunks: number;
  sealed: boolean;
  batches: Map<number, { state: 'accepted' | 'committed'; permit?: string; result?: Record<string, unknown> }>;
  closed: boolean;
}

function setup(initial = withPending([approval, question]), initialPath = '/chat', initialResponse?: (url: URL) => Response | Promise<Response> | undefined,
  initialSourceResponse?: (url: URL) => Response | Promise<Response> | undefined, strict = false,
  initialCodeResponse?: (url: URL, init?: RequestInit) => Response | Promise<Response> | undefined,
  codeOnline = false, options: SetupOptions = {}) {
  const autoWsOnline = options.autoWsOnline === true;
  let snapshot = initial;
  let notify!: (event: WsEvent) => void;
  let switchUser!: (envelope: AuthResponseEnvelope) => Promise<boolean>;
  let getAttention: ((url: URL) => Response | Promise<Response> | undefined) | undefined = initialResponse;
  let getSource = initialSourceResponse;
  let getCode = initialCodeResponse;
  let getMessage: ((url: URL) => Response | Promise<Response> | undefined) | undefined;
  // S22：新版访问链路观测与测试替身服务端（能力/访问/分块/批次/状态/关闭）。
  const writes: unknown[] = [];
  const reads: string[] = [];
  const legacyReads: unknown[] = [];
  const requests: URL[] = [];
  const sourceRequests: URL[] = [];
  const codeRequests: URL[] = [];
  const messageRequests: URL[] = [];
  const visitCalls: Array<{ method: string; path: string; body: Record<string, unknown> | null }> = [];
  let visitOverride: ((url: URL, init?: RequestInit, body?: Record<string, unknown> | null) => Response | Promise<Response> | undefined) | undefined;
  const visits = new Map<string, TestVisit>();
  const forcedAmbiguous = new Set<string>();
  let dropReceiptNext = false;
  let holdVisitCreate = false;
  let visitCreateStarted = false;
  let releaseVisitCreate: (() => void) | null = null;
  // S22 第 32 轮：可暂挂原批状态查询响应，供 M2-BIZ-47 在等待期间建立同身份 unknownWrite 后再释放。
  let holdStatusNext = false;
  let visitStatusHeld = false;
  let releaseVisitStatus: (() => void) | null = null;
  // 可按用例覆盖响应携带的签名水位/权限代，验证同版新签名与旧权限代拒绝。
  let protocolOverrides: {
    watermark?: string; watermarkSignature?: string; watermarkSnapshotAt?: string;
    watermarkValidUntil?: string; permissionGeneration?: string;
  } = {};
  const bornRevisions = new Map<string, bigint>();
  let visitSequence = 0;
  const allItems = (list: CodeAttentionListDto): CodeAttentionEventDto[] =>
    [...list.pending, ...list.recent.flatMap((group) => group.items), ...list.ignored];
  const rememberBorn = (list: CodeAttentionListDto) => {
    const revision = BigInt(list.revision);
    for (const item of allItems(list)) if (!bornRevisions.has(item.id)) bornRevisions.set(item.id, revision);
  };
  rememberBorn(snapshot);
  const findItem = (id: string): CodeAttentionEventDto | undefined => allItems(snapshot).find((item) => item.id === id);
  const bornOf = (id: string): bigint => bornRevisions.get(id) ?? BigInt(snapshot.revision);
  /** 模拟服务端逐批标读：只从未读推进到已读，推进版本并同步未读数。 */
  const applyReadToSnapshot = (ids: readonly string[]) => {
    const idSet = new Set(ids);
    const changedIds: string[] = [];
    const mark = (item: CodeAttentionEventDto) => {
      if (!idSet.has(item.id) || item.readAt || changedIds.includes(item.id)) return item;
      changedIds.push(item.id);
      return { ...item, readAt: occurredAt };
    };
    const pendingList = snapshot.pending.map(mark);
    const recent = snapshot.recent.map((group) => {
      const items = group.items.map(mark);
      return { ...group, items, unreadCount: items.filter((item) => !item.readAt && !item.ignoredAt).length };
    });
    const ignored = snapshot.ignored.map(mark);
    const revision = String(BigInt(snapshot.revision) + 1n);
    const counts = { ...snapshot.counts, unreadCount: Math.max(0, snapshot.counts.unreadCount - changedIds.length) };
    if (changedIds.length) snapshot = { ...snapshot, revision, counts, pending: pendingList, recent, ignored };
    return { changedIds, revision: snapshot.revision, counts: snapshot.counts };
  };
  function withProtocol<T extends object>(data: T) {
    return {
      ...data, sid: S22_SID, dataEpoch: S22_DATA_EPOCH,
      permissionGeneration: protocolOverrides.permissionGeneration ?? S22_PERMISSION_GENERATION,
      watermark: protocolOverrides.watermark ?? snapshot.revision,
      watermarkSignature: protocolOverrides.watermarkSignature ?? S22_WATERMARK_SIGNATURE,
      watermarkSnapshotAt: protocolOverrides.watermarkSnapshotAt ?? S22_WATERMARK_SNAPSHOT_AT,
      watermarkValidUntil: protocolOverrides.watermarkValidUntil ?? S22_WATERMARK_VALID_UNTIL,
    };
  }
  const proofHeaders = (url: URL): Record<string, string> => ({
    'x-nbot-page-proof': `s22-proof-${url.searchParams.get('view') ?? 'all'}-${url.searchParams.get('cursor') ?? 'first'}-${url.searchParams.get('sessionId') ?? 'all'}-${snapshot.revision}-${'p'.repeat(16)}`,
    'x-nbot-page-proof-expires-at': protocolOverrides.watermarkValidUntil ?? S22_WATERMARK_VALID_UNTIL,
  });
  const visitDto = (visit: TestVisit): Record<string, unknown> => ({
    visitId: visit.visitId, dataEpoch: S22_DATA_EPOCH, entryId: visit.entryId, entrySeq: visit.entrySeq,
    sessionId: visit.sessionId, lowerRevision: visit.lower.toString(), upperRevision: snapshot.revision,
    queueState: visit.sealed ? 'sealed' : 'queued', sealed: visit.sealed, scanDone: visit.sealed,
    sealedAt: visit.sealed ? S22_WATERMARK_SNAPSHOT_AT : null, closedAt: visit.closed ? S22_WATERMARK_SNAPSHOT_AT : null,
    intakeExpiresAt: S22_INTAKE_EXPIRES, executionExpiresAt: S22_INTAKE_EXPIRES,
    candidateDigest: visit.candidateDigest, candidateCount: visit.candidates.length,
    candidateChunkCount: visit.candidateChunkCount, receivedChunkCount: visit.receivedChunks,
    scannedCount: visit.sealed ? visit.candidates.length : 0, remainingUnconfirmed: '0', budgetExhausted: false,
  });
  const sessions = [approval, question].map((item) => ({
    id: item.sessionId, title: `原会话 ${item.title}`, projectId: 'project', agentId: 'codex',
    status: 'idle', createdAt: occurredAt, updatedAt: occurredAt,
    relationshipToParent: item.kind === 'question' ? 'subagent' : null,
  }));
  function Bridge() {
    const { emitWsEventForTest, setSession } = useAuth();
    useEffect(() => {
      notify = emitWsEventForTest;
      switchUser = setSession;
    }, [emitWsEventForTest, setSession]);
    return null;
  }
  if (autoWsOnline) vi.stubGlobal('WebSocket', FakeWebSocket);
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(String(input), 'http://localhost');
    const method = (init?.method ?? 'GET').toUpperCase();
    if (autoWsOnline && url.pathname === '/api/v1/auth/me') return json({ user: owner });
    // S22：S20 访问链路测试替身（能力 / 访问登记 / 已显示 K 分块 / 状态 / 批次接纳 / 最终提交 / 关闭）。
    if (url.pathname.startsWith('/api/v1/code/attention/visits')) {
      requests.push(url);
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : null;
      visitCalls.push({ method, path: url.pathname, body });
      const override = await visitOverride?.(url, init, body);
      if (override) return override;
      if (url.pathname === '/api/v1/code/attention/visits/capability' && method === 'GET') {
        return json(withProtocol({
          manualRead: true, automaticRead: true, dataEpoch: S22_DATA_EPOCH,
          permissionGeneration: S22_PERMISSION_GENERATION, intake: S22_INTAKE, intakeExpiresAt: S22_INTAKE_EXPIRES,
        }));
      }
      if (url.pathname === '/api/v1/code/attention/visits' && method === 'POST') {
        const sessionId = String(body?.sessionId ?? '');
        const lower = BigInt(String(body?.lowerWatermark ?? '0'));
        const selectedIds = Array.isArray(body?.selectedIds) ? body!.selectedIds as string[] : [];
        const candidates: string[] = [];
        // 服务端按点击前签名 L 的已提交快照重建原遍历：只把 bornRev ≤ L、仍有效且同会话的未读行列为候选。
        for (const item of allItems(snapshot)) {
          if (item.sessionId !== sessionId || item.readAt) continue;
          if (item.ignoredAt && !selectedIds.includes(item.id)) continue;
          if (bornOf(item.id) > lower) continue;
          if (!candidates.includes(item.id)) candidates.push(item.id);
        }
        // 显式选中的已忽略未读项（bornRev 仍须不晚于 L）单独追加，且只追加该条。
        for (const id of selectedIds) {
          const item = findItem(id);
          if (item && !item.readAt && !candidates.includes(item.id) && bornOf(item.id) <= lower) candidates.push(item.id);
        }
        const candidateChunkCount = Number(body?.candidateChunkCount ?? 0);
        const visit: TestVisit = {
          visitId: `00000000-0000-4000-8000-${String(++visitSequence).padStart(12, '0')}`,
          entryId: String(body?.entryId ?? ''), entrySeq: String(body?.entrySeq ?? ''), sessionId, lower,
          candidateDigest: String(body?.candidateDigest ?? ''), candidateCount: Number(body?.candidateCount ?? 0),
          candidateChunkCount, candidates, ambiguous: new Set(), chunkNos: new Set(), receivedChunks: 0,
          sealed: candidateChunkCount === 0, batches: new Map(), closed: false,
        };
        visits.set(visit.visitId, visit);
        if (holdVisitCreate) {
          holdVisitCreate = false;
          visitCreateStarted = true;
          await new Promise<void>((resolve) => { releaseVisitCreate = resolve; });
          releaseVisitCreate = null;
        }
        return json(withProtocol(visitDto(visit)));
      }
      if (url.pathname === '/api/v1/code/attention/visits/k-chunks' && method === 'POST') {
        const visit = visits.get(String(body?.visitId ?? ''));
        if (!visit) return error('ATTENTION_VISIT_CONTEXT_STALE', 409);
        if (visit.sealed) return error('ATTENTION_VISIT_K_MISMATCH', 409);
        const chunkNo = Number(body?.chunkNo ?? 0);
        if (!visit.chunkNos.has(chunkNo)) {
          const chunkItems = Array.isArray(body?.items) ? body!.items as Array<{ sourceEventId?: string }> : [];
          // 服务端按访问会话核对每一条已显示身份：跨会话或查无此行的 K 直接拒绝（PAGE_PROOF_INVALID）。
          for (const item of chunkItems) {
            const id = item.sourceEventId;
            const found = typeof id === 'string' ? findItem(id) : undefined;
            if (!found || found.sessionId !== visit.sessionId) return error('ATTENTION_VISIT_PAGE_PROOF_INVALID', 422);
          }
          visit.chunkNos.add(chunkNo);
          visit.receivedChunks += 1;
          for (const item of chunkItems) {
            const id = item.sourceEventId;
            if (typeof id === 'string' && !visit.candidates.includes(id) && bornOf(id) > visit.lower) visit.ambiguous.add(id);
          }
        }
        if (visit.receivedChunks >= visit.candidateChunkCount) visit.sealed = true;
        return json(withProtocol(visitDto(visit)));
      }
      if (url.pathname === '/api/v1/code/attention/visits/status' && method === 'POST') {
        const visit = visits.get(String(body?.visitId ?? ''));
        if (!visit) return error('ATTENTION_VISIT_CONTEXT_STALE', 409);
        const payload = withProtocol({
          ...visitDto(visit),
          totalBatches: Math.ceil(visit.candidates.length / 100),
          batches: [...visit.batches.entries()].sort(([left], [right]) => left - right).map(([batchNo, batch]) => ({
            batchNo, state: batch.state, resultRevision: (batch.result as { revision?: string } | undefined)?.revision ?? null,
            resultSummary: batch.result ?? null, permitExpiresAt: null,
          })),
          queue: { channels: 2, instanceId: 's22-test', leaseTtlMs: 5000, activeSlices: 0, globalActiveLeases: 0,
            globalActiveChannels: [], channel: null, queuedAt: S22_WATERMARK_SNAPSHOT_AT, waitMs: 0, sinceProgressMs: 0,
            progressSteps: 1, progressDue: false, diagnosticDue: false, stalled: false, blockedReason: null, remainingNotice: null },
        });
        if (holdStatusNext) {
          holdStatusNext = false;
          visitStatusHeld = true;
          await new Promise<void>((resolve) => { releaseVisitStatus = resolve; });
          releaseVisitStatus = null;
        }
        return json(payload);
      }
      if (url.pathname === '/api/v1/code/attention/visits/batches/accept' && method === 'POST') {
        const visit = visits.get(String(body?.visitId ?? ''));
        if (!visit) return error('ATTENTION_VISIT_CONTEXT_STALE', 409);
        if (!visit.sealed) return error('ATTENTION_VISIT_NOT_SEALED', 409);
        const batchNo = Number(body?.batchNo ?? 0);
        const totalBatches = Math.ceil(visit.candidates.length / 100);
        const committedCount = [...visit.batches.values()].filter((batch) => batch.state === 'committed').length;
        if (batchNo < 1 || batchNo > totalBatches || batchNo !== committedCount + 1 || visit.batches.has(batchNo)) {
          return error('ATTENTION_VISIT_BATCH_CONFLICT', 409);
        }
        const permit = `s22-permit-${visit.visitId}-${batchNo}-${'q'.repeat(8)}`;
        visit.batches.set(batchNo, { state: 'accepted', permit });
        return json(withProtocol({ visitId: visit.visitId, batchNo, commitPermit: permit,
          expiresAt: S22_INTAKE_EXPIRES, visitQueueState: 'executing' }));
      }
      if (url.pathname === '/api/v1/code/attention/visits/read' && method === 'PATCH') {
        const visit = visits.get(String(body?.visitId ?? ''));
        if (!visit) return error('ATTENTION_VISIT_CONTEXT_STALE', 409);
        const batchNo = Number(body?.batchNo ?? 0);
        const batch = visit.batches.get(batchNo);
        if (!batch) return error('ATTENTION_VISIT_BATCH_CONFLICT', 409);
        if (batch.state === 'committed' && batch.result) return json(withProtocol(batch.result));
        if (batch.state !== 'accepted' || batch.permit !== body?.commitPermit) {
          return error('ATTENTION_VISIT_PERMIT_INVALID', 422);
        }
        const slice = visit.candidates.slice((batchNo - 1) * 100, batchNo * 100);
        const markable = slice.filter((id) => {
          const item = findItem(id);
          return Boolean(item && !item.readAt && !visit.ambiguous.has(id) && !forcedAmbiguous.has(id));
        });
        const applied = applyReadToSnapshot(markable);
        const perItemResult = slice.map((id) => {
          const item = findItem(id);
          const changed = applied.changedIds.includes(id);
          const ambiguous = visit.ambiguous.has(id) || forcedAmbiguous.has(id);
          const outcome = changed ? 'eligible' : ambiguous ? 'ambiguous' : item ? 'eligible' : 'outside';
          return { sourceEventId: id, kind: item?.kind ?? 'approval', sourceId: item?.sourceId ?? null, outcome, changed };
        });
        if (applied.changedIds.length) writes.push({ action: 'read', ids: applied.changedIds });
        const result = { visitId: visit.visitId, batchNo, revision: applied.revision, changedIds: applied.changedIds,
          counts: applied.counts, perItemResult, dataEpoch: S22_DATA_EPOCH };
        batch.state = 'committed';
        batch.result = result;
        if (dropReceiptNext) {
          // 服务端已提交但回执在途中丢失：客户端只能先查原批结果，不重发最终写。
          dropReceiptNext = false;
          throw new TypeError('receipt lost');
        }
        return json(withProtocol(result));
      }
      if (url.pathname === '/api/v1/code/attention/visits/close' && method === 'POST') {
        const visit = visits.get(String(body?.visitId ?? ''));
        if (visit) visit.closed = true;
        return json(withProtocol({ visitId: body?.visitId ?? null, closed: true }));
      }
      return error('NOT_FOUND', 404);
    }
    if (url.pathname.startsWith('/api/v1/code/attention')) {
      requests.push(url);
      const manualReadMatch = url.pathname.match(/^\/api\/v1\/code\/attention\/events\/([^/]+)\/read$/);
      if (manualReadMatch && method === 'PATCH') {
        // S19 新版单条手动入口：只写目标一行，幂等推进版本。
        const id = decodeURIComponent(manualReadMatch[1] ?? '');
        reads.push(id);
        const override = getAttention?.(url);
        if (override) return override;
        const item = findItem(id);
        if (!item) return error('NOT_FOUND', 404);
        if (!item.readAt) applyReadToSnapshot([id]);
        writes.push({ action: 'read', ids: [id] });
        return json(withProtocol({ revision: snapshot.revision, changedIds: [id], counts: snapshot.counts }));
      }
      if (method === 'PATCH') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        if (url.pathname === '/api/v1/code/attention/events' && body.action === 'read') {
          // S19 起旧批量 read 在真实服务端固定 422 拒绝；前端绝不可回退到该入口。
          legacyReads.push(body);
          return error('ATTENTION_READ_CLIENT_UPGRADE', 422);
        }
        const override = getAttention?.(url);
        if (override) return override;
        const ids = Array.isArray(body.ids) ? body.ids as string[] : [];
        writes.push('quiet' in body ? { quiet: body.quiet } : { action: body.action, ids });
        const revision = String(BigInt(snapshot.revision) + 1n);
        if ('quiet' in body) {
          snapshot = { ...snapshot, quiet: Boolean(body.quiet), revision };
          return json(withProtocol(snapshot));
        }
        const item = snapshot.recent.flatMap((group) => group.items).concat(snapshot.ignored).find(({ id }) => id === ids[0]);
        if (item) snapshot = {
          ...snapshot, revision,
          recent: snapshot.recent.map((group) => group.sessionId === item.sessionId ? { ...group,
            items: body.action === 'ignore' ? group.items.filter(({ id }) => id !== item.id) : [...group.items, { ...item, ignoredAt: null }],
            sourceCount: group.sourceCount + (body.action === 'ignore' ? -1 : 1), cursor: null,
          } : group).filter((group) => group.sourceCount > 0),
          ignored: body.action === 'ignore' ? [{ ...item, ignoredAt: occurredAt }] : [],
        };
        return json(withProtocol({ revision: snapshot.revision, counts: snapshot.counts, changedIds: ids }));
      }
      const override = getAttention?.(url);
      if (override) return override;
      const sessionId = url.searchParams.get('sessionId');
      const view = url.searchParams.get('view');
      return json(withProtocol({ ...snapshot, pending: snapshot.pending.filter((item) => !sessionId || item.sessionId === sessionId),
        recent: snapshot.quiet ? [] : snapshot.recent.filter((group) => !sessionId || group.sessionId === sessionId),
        nextCursor: view === 'pending' ? snapshot.nextCursor : null }), 200, true, proofHeaders(url));
    }
    if (url.pathname === '/api/v1/code/approvals' || url.pathname.endsWith('/questions') || url.pathname.endsWith('/lineage')) {
      sourceRequests.push(url);
      const override = getSource?.(url);
      if (override) return override;
    }
    if (url.pathname.includes('/api/v1/code/sessions/') && url.pathname.endsWith('/messages') && (init?.method ?? 'GET') !== 'POST') {
      messageRequests.push(url);
      const override = getMessage?.(url);
      if (override) return override;
      return json({ items: [] });
    }
    if (url.pathname.includes('/api/v1/code/sessions/') && url.pathname.endsWith('/messages') && init?.method === 'POST') {
      codeRequests.push(url);
      const override = getCode?.(url, init);
      if (override) return override;
      return json({ message: null, concurrentWarningCount: 0 });
    }
    if (url.pathname === '/api/v1/code/sessions') {
      return json({ items: [sessions[0]] });
    }
    const session = sessions.find(({ id }) => url.pathname === `/api/v1/code/sessions/${id}/lineage`);
    if (session) return json({ parent: session, children: [], grandchildren: [] });
    if (url.pathname === '/api/v1/code/status') return json({ online: codeOnline, projects: options.codeProjects ?? [], agents: {} });
    if (url.pathname === '/api/v1/code/approvals') return json({ items: [{
      id: approval.sourceId, codeSessionId: approval.sessionId, workerReqId: 'test-worker',
      actionType: 'terminal_exec', commandText: '原审批卡的命令', status: 'pending', createdAt: occurredAt,
    }] });
    if (url.pathname === `/api/v1/code/sessions/${question.sessionId}/questions`) return json({ items: [{
      id: question.sourceId, codeSessionId: question.sessionId, reqId: 'test-request', title: '原提问卡',
      questions: [], status: 'pending', createdAt: occurredAt,
    }] });
    return json({ items: [] });
  });
  const tree = <AuthProvider initialSession={storedAuth()} disableAutoWs={!autoWsOnline}><Bridge /><AppContent initialPath={initialPath} /></AuthProvider>;
  const view = render(strict ? <StrictMode>{tree}</StrictMode> : tree);
  return {
    writes, reads, legacyReads, requests, sourceRequests, codeRequests, messageRequests, visitCalls,
    protocol: withProtocol,
    unmount() { view.unmount(); },
    setProtocolOverrides(next: typeof protocolOverrides) { protocolOverrides = next; },
    holdNextVisitCreate() { holdVisitCreate = true; visitCreateStarted = false; releaseVisitCreate = null; },
    visitCreateStarted() { return visitCreateStarted; },
    releaseVisitCreate() { releaseVisitCreate?.(); },
    holdNextVisitStatus() { holdStatusNext = true; visitStatusHeld = false; releaseVisitStatus = null; },
    visitStatusHeld() { return visitStatusHeld; },
    releaseVisitStatus() { releaseVisitStatus?.(); releaseVisitStatus = null; visitStatusHeld = false; },
    setAmbiguous(ids: readonly string[]) { for (const id of ids) forcedAmbiguous.add(id); },
    loseNextVisitReceipt() { dropReceiptNext = true; },
    update(next: CodeAttentionListDto, notifyPeers = true) {
      rememberBorn(next);
      snapshot = next;
      if (notifyPeers) act(() => notify({ type: 'code.attention.changed', timestamp: occurredAt,
        payload: { revision: next.revision, affectedIds: [], refetchAll: false } }));
    },
    useResponses(handler: typeof getAttention) { getAttention = handler; },
    useVisitResponses(handler: typeof visitOverride) { visitOverride = handler; },
    useSourceResponses(handler: typeof getSource) { getSource = handler; },
    useCodeResponses(handler: typeof getCode) { getCode = handler; },
    useMessageResponses(handler: typeof getMessage) { getMessage = handler; },
    emit(event: WsEvent) { act(() => notify(event)); },
    async switchTo(next: UserSummary) {
      await act(async () => { await switchUser(authEnvelope(next)); });
    },
    async renewOwnerSession() {
      await act(async () => {
        await switchUser({
          kind: 'login',
          auth: { ...auth(), accessToken: makeToken(owner) },
          origin: { apiBase: getApiBaseUrl(), serviceGeneration: getApiBaseGeneration() },
        });
      });
    },
    reconnect() { act(() => notify({ type: 'ws.connected', timestamp: occurredAt, payload: { userId: owner.id, role: owner.role } })); },
  };
}

beforeEach(() => {
  __resetFakeIdb();
  __installFakeIdb();
});
afterEach(() => {
  window.history.replaceState({}, '', '/');
  window.localStorage.clear();
  delete window.Capacitor;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
async function openInbox() {
  // 新版协议在首个带权限代的响应后会换代并重置页面状态（含收件箱开关）；先让该次提交的
  // 被动副作用落定再点击铃铛，若点击恰好早于重置则重试一次（真实浏览器在两次渲染间已冲刷）。
  const bell = await screen.findByRole('button', { name: /打开「需要你」/ });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  fireEvent.click(bell);
  try {
    return await screen.findByRole('dialog', { name: '需要你' }, { timeout: 900 });
  } catch (error) {
    const retryBell = screen.queryByRole('button', { name: /打开「需要你」/ });
    if (!retryBell) throw error;
    fireEvent.click(retryBell);
    return screen.findByRole('dialog', { name: '需要你' });
  }
}

it('marks only the selected approval read without leaving the list or resolving it', async () => {
  const app = setup();
  const dialog = await openInbox();
  const approvalRow = (await within(dialog).findByRole('button', { name: /待审批/ })).closest('li')!;
  fireEvent.click(within(approvalRow).getByRole('button', { name: '标为已读' }));
  await waitFor(() => expect(app.writes).toEqual([{ action: 'read', ids: [approval.id] }]));
  await within(approvalRow).findByText(/已读 · 仍待处理/);
  expect(within(approvalRow).queryByRole('button', { name: '标为已读' })).toBeNull();
  expect(within(dialog).getByText('2 条待处理')).toBeInTheDocument();
  expect(within(dialog).getByText('1 条未读')).toBeInTheDocument();
  const questionRow = within(dialog).getByRole('button', { name: /待回答/ }).closest('li')!;
  expect(within(questionRow).getByRole('button', { name: '标为已读' })).toBeInTheDocument();
});

it('refreshes a peer inbox after an attention change marks one approval read', async () => {
  const app = setup();
  const dialog = await openInbox();
  await within(dialog).findByRole('button', { name: /待审批/ });
  app.update(withPending([{ ...approval, readAt: occurredAt }, question], '9007199254740993'));
  expect(await within(dialog).findByText(/已读 · 仍待处理/)).toBeInTheDocument();
  expect(within(dialog).getByText('2 条待处理')).toBeInTheDocument();
  expect(within(dialog).getByText('1 条未读')).toBeInTheDocument();
});

// M2-A：打开铃铛只读取。进入原会话标读，换端处理只移除对应事项。
it('keeps read pending events until the corresponding source is resolved', async () => {
  const app = setup();
  const dialog = await openInbox();
  await within(dialog).findByRole('button', { name: /待审批/ });
  expect(app.writes).toEqual([]);
  expect(within(dialog).queryByText(/原审批卡的命令/)).toBeNull();
  fireEvent.click(within(dialog).getByRole('button', { name: /待审批/ }));
  expect(await screen.findByText(/原审批卡的命令/)).toBeInTheDocument();
  await waitFor(() => expect(app.writes).toEqual([{ action: 'read', ids: [approval.id] }]));
  const again = await openInbox();
  expect(await within(again).findByText(/已读 · 仍待处理/)).toBeInTheDocument();
  app.update(withPending([question], '9007199254740994'));
  await waitFor(() => expect(within(again).queryByRole('button', { name: /待审批/ })).toBeNull());
  expect(within(again).getByRole('button', { name: /待回答/ })).toBeInTheDocument();
  fireEvent.click(within(again).getByRole('button', { name: /待回答/ }));
  expect(await screen.findByRole('region', { name: '助手提问' })).toHaveTextContent('原提问卡');
  const finalInbox = await openInbox();
  app.update(empty('9007199254740996'));
  expect(await within(finalInbox).findByText('没有待处理事项')).toBeInTheDocument();
});

// M2-C：角色快照仍为主人但服务端拒绝时，清空已显示内容并关闭入口。
it('clears previous list data and bell counts on a direct-route 403', async () => {
  const app = setup(withPending([approval]), '/code/attention');
  const dialog = await screen.findByRole('dialog', { name: '需要你' });
  await within(dialog).findByRole('button', { name: /待审批/ });
  app.useResponses(() => error('FORBIDDEN', 403));
  fireEvent.click(within(dialog).getByRole('button', { name: '刷新' }));
  expect(await within(dialog).findByRole('alert')).toHaveTextContent('无权查看收件箱');
  expect(within(dialog).queryByText('1 条待处理')).toBeNull();
  expect(within(dialog).queryByRole('button', { name: /待审批/ })).toBeNull();
  expect(screen.queryByRole('button', { name: /打开「需要你」/ })).toBeNull();
});

// 旧请求晚到且版本相邻但超出安全整数时，已结清事项不能复活。
it('discards late responses older than a BigInt revision received on WebSocket', async () => {
  const initial = withPending([approval]);
  const app = setup(initial);
  const dialog = await openInbox();
  await within(dialog).findByRole('button', { name: /待审批/ });
  const release: Array<(response: Response) => void> = [];
  app.useResponses(() => new Promise<Response>((resolve) => release.push(resolve)));
  fireEvent.click(within(dialog).getByRole('button', { name: '刷新' }));
  await waitFor(() => expect(release).toHaveLength(4));
  app.useResponses(undefined);
  app.update(empty('9007199254740993'));
  expect(await within(dialog).findByText('没有待处理事项')).toBeInTheDocument();
  await act(async () => { for (const resolve of release) resolve(json(initial)); });
  expect(within(dialog).queryByRole('button', { name: /待审批/ })).toBeNull();
  expect(within(dialog).getByText('0 条待处理')).toBeInTheDocument();
});

// 失效的分区游标自动回到当前首屏，暂时取数失败时可手动重试。
it('reloads the first page for a stale cursor and retries a failed list read', async () => {
  const app = setup({ ...withPending([approval]), nextCursor: 'old+page=' });
  const dialog = await openInbox();
  const more = await within(dialog).findByRole('button', { name: '加载更多待处理事项' });
  app.update(withPending([question], '9007199254740993'), false);
  app.useResponses((url) => url.searchParams.get('cursor') === 'old+page=' ? error('ATTENTION_CURSOR_STALE', 409) : undefined);
  fireEvent.click(more);
  expect(await within(dialog).findByRole('button', { name: /待回答/ })).toBeInTheDocument();
  expect(within(dialog).queryByRole('button', { name: /待审批/ })).toBeNull();
  expect(app.requests.some((url) => url.searchParams.get('view') === 'pending' && url.searchParams.get('cursor') === 'old+page=')).toBe(true);
  app.useResponses(() => error('INTERNAL_ERROR', 500));
  fireEvent.click(within(dialog).getByRole('button', { name: '刷新' }));
  expect(await within(dialog).findByRole('alert')).toHaveTextContent('暂时无法读取收件箱');
  app.useResponses(undefined);
  app.update(empty('9007199254740994'), false);
  fireEvent.click(within(dialog).getByRole('button', { name: '重试' }));
  expect(await within(dialog).findByText('没有待处理事项')).toBeInTheDocument();
  expect(within(dialog).queryByRole('alert')).toBeNull();
});

// 初次加载失败时保留入口，实际重试后再显示空清单。
it('recovers from a failed first load without inventing zero counts', async () => {
  const app = setup(empty(), '/chat', () => error('INTERNAL_ERROR', 500));
  const dialog = await openInbox();
  expect(await within(dialog).findByRole('alert')).toHaveTextContent('暂时无法读取收件箱');
  expect(within(dialog).queryByText('0 条待处理')).toBeNull();
  expect(within(dialog).queryByText('没有待处理事项')).toBeNull();
  app.useResponses(undefined);
  fireEvent.click(within(dialog).getByRole('button', { name: '重试' }));
  expect(await within(dialog).findByText('没有待处理事项')).toBeInTheDocument();
});

// 另一端先结清的事项会从快照移除，其余待办保持可处理。
it('refreshes the list when a concurrent decision already resolved the ignored item', async () => {
  const app = setup();
  const dialog = await openInbox();
  const item = (await within(dialog).findByRole('button', { name: /待审批/ })).closest('li')!;
  app.update(withPending([question], '9007199254740993'), false);
  app.useResponses((url) => url.pathname.endsWith('/events') ? error('ALREADY_RESOLVED', 409) : undefined);
  fireEvent.click(within(item).getByRole('button', { name: '忽略' }));
  await waitFor(() => expect(within(dialog).queryByRole('button', { name: /待审批/ })).toBeNull());
  expect(within(dialog).getByRole('button', { name: /待回答/ })).toBeInTheDocument();
  expect(within(dialog).queryByRole('alert')).toBeNull();
});

// M2-B：服务端分组分页、手机前台重拉、撤销忽略和免打扰走真实前端入口。
it('pages grouped failures and syncs ignore, quiet mode, and reconnect', async () => {
  const failure = { ...approval, id: 'fail-first', kind: 'failed', sourceId: null, title: '运行失败' } as const;
  const nextFailure = { ...failure, id: 'fail-next', occurredAt: '2026-12-14T01:06:00Z' };
  const anotherFailure = { ...failure, id: 'fail-other', sessionId: question.sessionId };
  const group: CodeAttentionGroupDto = { id: failure.id, sessionId: failure.sessionId, kind: 'failed',
    firstAt: failure.occurredAt, lastAt: nextFailure.occurredAt, sourceCount: 2, unreadCount: 2, items: [failure], cursor: 'next/group' };
  const anotherGroup = { ...group, id: anotherFailure.id, sessionId: anotherFailure.sessionId,
    sourceCount: 1, unreadCount: 1, items: [anotherFailure], cursor: null };
  const initial = { ...withPending([approval]), recent: [group, anotherGroup] };
  const app = setup(initial);
  const dialog = await openInbox();
  const groupRequests: URL[] = [];
  app.useResponses((url) => {
    if (!url.pathname.endsWith(`/groups/${group.id}`)) return undefined;
    groupRequests.push(url);
    return json(url.searchParams.get('cursor') ? { ...group, items: [nextFailure], cursor: null } : group);
  });
  const expand = await within(dialog).findByRole('button', { name: /运行失败 · 2 条/ });
  fireEvent.click(expand);
  const more = await within(dialog).findByRole('button', { name: '加载更多组内动态' });
  await waitFor(() => expect(more).toBeEnabled());
  fireEvent.click(more);
  await waitFor(() => expect(within(dialog).getAllByRole('button', { name: /^运行失败 原会话 待审批/ })).toHaveLength(2));
  expect(within(dialog).getByRole('button', { name: /^运行失败 Code 会话/ })).toBeInTheDocument();
  expect(groupRequests.map((url) => [url.searchParams.get('revision'), url.searchParams.get('cursor')]))
    .toEqual([[initial.revision, null], [initial.revision, 'next/group']]);

  const ignored = { ...nextFailure, ignoredAt: occurredAt };
  app.update({ ...initial, revision: '9007199254740993', ignored: [ignored], recent: [
    { ...group, sourceCount: 1, unreadCount: 1, cursor: null }, anotherGroup,
  ] }, false);
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  fireEvent(document, new Event('visibilitychange'));
  await waitFor(() => expect(within(dialog).queryByRole('button', { name: /运行失败 · 2 条/ })).toBeNull());
  visibility.mockRestore();
  fireEvent.click(within(dialog).getByRole('button', { name: '已忽略' }));
  fireEvent.click(await within(dialog).findByRole('button', { name: '撤销忽略' }));
  expect(await within(dialog).findByText('没有已忽略事项')).toBeInTheDocument();
  expect(app.writes).toContainEqual({ action: 'unignore', ids: [nextFailure.id] });
  fireEvent.click(within(dialog).getByRole('button', { name: '收件箱' }));
  fireEvent.click(await within(dialog).findByRole('checkbox', { name: '免打扰' }));
  expect(await within(dialog).findByText('免打扰已开启，最近动态已收起')).toBeInTheDocument();
  expect(within(dialog).getByRole('button', { name: /待审批/ })).toBeInTheDocument();
  expect(within(dialog).getByText('1 条待处理')).toBeInTheDocument();
  app.update({ ...initial, revision: '9007199254740996', recent: [anotherGroup] }, false);
  app.reconnect();
  await waitFor(() => expect(within(dialog).getByRole('checkbox', { name: '免打扰' })).not.toBeChecked());
  const remaining = within(dialog).getByRole('button', { name: /运行失败 Code 会话/ });
  expect(within(dialog).queryByRole('button', { name: /运行失败 原会话 待审批/ })).toBeNull();
  fireEvent.click(within(remaining.closest('li')!).getByRole('button', { name: '忽略' }));
  expect(await within(dialog).findByText('没有最近动态')).toBeInTheDocument();
  expect(app.writes).toContainEqual({ action: 'ignore', ids: [anotherFailure.id] });
});

// M2-C：同一视图从主人切到家人时立即清理，家人直开由角色门禁拒绝。
it('clears the old owner snapshot when a family member opens the direct path', async () => {
  const app = setup(withPending([approval]), '/code/attention');
  await screen.findByRole('button', { name: /待审批/ });
  const before = app.requests.length;
  await app.switchTo(member);
  await screen.findByText('无访问权限');
  expect(screen.queryByRole('button', { name: /打开「需要你」|待审批/ })).toBeNull();
  expect(screen.queryByRole('dialog', { name: '需要你' })).toBeNull();
  expect(app.requests).toHaveLength(before);
});

// S22 迁移：点击同步冻结签名水位 L；随后到达的更高版本不覆盖本次点击，只标读点击前已证旧项。
it('marks the originally observed event after a newer attention revision arrives', async () => {
  const initial = withPending([approval]);
  const app = setup(initial);
  const dialog = await openInbox();
  const button = await within(dialog).findByRole('button', { name: /^待审批/ });
  fireEvent.click(button);
  const newItem = { ...approval, id: 'new-approval-event', sourceId: 'new-approval-source' };
  app.update(withPending([approval, newItem], '9007199254740993'));
  await waitFor(() => expect(app.writes).toContainEqual({ action: 'read', ids: [approval.id] }));
  expect(app.writes).not.toContainEqual(expect.objectContaining({ ids: expect.arrayContaining([newItem.id]) }));
  // 访问登记原样携带点击时冻结的水位与已显示 K；后来新增的事项不在 L 快照范围内。
  const created = app.visitCalls.find((call) => call.method === 'POST' && call.path.endsWith('/visits'));
  expect(created?.body?.lowerWatermark).toBe('9007199254740992');
  expect(created?.body?.candidateCount).toBe(1);
  expect(app.legacyReads).toEqual([]);
});

// S22 迁移：点击后到达的新首屏即使包含新事项，也不能扩大本次已冻结 K 与 L 的候选范围。
it('does not mark a new event included in a newer delayed first page', async () => {
  const initial = withPending([approval]);
  const app = setup(initial);
  const dialog = await openInbox();
  fireEvent.click(await within(dialog).findByRole('button', { name: /^待审批/ }));
  const newItem = { ...approval, id: 'after-visit-event', sourceId: 'after-visit-source' };
  const newer = withPending([approval, newItem], '9007199254740993');
  app.update(newer);
  await waitFor(() => expect(app.writes.length).toBeGreaterThan(0));
  expect(app.writes).toEqual([{ action: 'read', ids: [approval.id] }]);
  const created = app.visitCalls.find((call) => call.method === 'POST' && call.path.endsWith('/visits'));
  expect(created?.body?.candidateCount).toBe(1);
});

// 同次访问在点击时已见到的同会话事项均保留，点击后才出现的事项不能混入。
it('keeps all rendered same-session rows when a newer first page arrives', async () => {
  const second = { ...approval, id: 'second-visible', sourceId: 'second-source' };
  const initial = withPending([approval, second]);
  const app = setup(initial);
  const dialog = await openInbox();
  fireEvent.click((await within(dialog).findAllByRole('button', { name: /^待审批/ }))[0]);
  const later = { ...approval, id: 'after-entry', sourceId: 'after-entry-source' };
  const newer = withPending([approval, second, later], '9007199254740993');
  app.update(newer);
  await waitFor(() => expect(app.writes.length).toBeGreaterThan(0));
  const ids = app.writes.flatMap((write) => (write as { ids: string[] }).ids);
  expect(new Set(ids)).toEqual(new Set([approval.id, second.id]));
  expect(ids).not.toContain(later.id);
});

// 晚到旧首屏仍可证明该版本全部旧行，即使实时水位已经先行提高。
it('collects all old-revision rows when the websocket arrives before the old page', async () => {
  const second = { ...approval, id: 'old-page-second', sourceId: 'old-page-source' };
  const initial = withPending([approval, second]);
  const app = setup(initial);
  const dialog = await openInbox();
  fireEvent.click((await within(dialog).findAllByRole('button', { name: /^待审批/ }))[0]);
  const later = { ...approval, id: 'old-page-later', sourceId: 'old-page-later-source' };
  app.update(withPending([approval, second, later], '9007199254740993'));
  await waitFor(() => expect(app.writes.length).toBeGreaterThan(0));
  expect(app.writes).toEqual([{ action: 'read', ids: [approval.id, second.id] }]);
});

// 原会话查询等待期间发生的新事项不能改变点击时冻结的访问范围。
it('freezes the visit before the lineage request finishes', async () => {
  let release!: (response: Response) => void;
  const app = setup(withPending([approval]), '/chat', undefined, (url) => {
    if (!url.pathname.endsWith('/lineage')) return undefined;
    return new Promise<Response>((resolve) => { release = resolve; });
  });
  const dialog = await openInbox();
  fireEvent.click(await within(dialog).findByRole('button', { name: /^待审批/ }));
  await waitFor(() => expect(release).toBeTypeOf('function'));
  const later = { ...approval, id: 'during-lineage', sourceId: 'during-lineage-source' };
  app.update(withPending([approval, later], '9007199254740993'));
  app.useResponses((url) => url.searchParams.get('sessionId') === approval.sessionId && !url.searchParams.get('view')
    ? json(withPending([approval, later], '9007199254740993')) : undefined);
  const session = { id: approval.sessionId, title: '原会话', projectId: 'project', agentId: 'codex',
    status: 'idle', createdAt: occurredAt, updatedAt: occurredAt };
  await act(async () => release(json({ parent: session, children: [], grandchildren: [] })));
  await waitFor(() => expect(app.writes.length).toBeGreaterThan(0));
  expect(app.writes).toEqual([{ action: 'read', ids: [approval.id] }]);
});

// 冷启动默认会话必须先取得服务端版本，不能让工作台先于首个快照变为可交互。
it('prepares a server snapshot before the cold-start default session becomes interactive', async () => {
  let release!: (response: Response) => void;
  let holdFirstCounts = true;
  const initial = withPending([approval]);
  const app = setup(initial, '/code', (url) => {
    if (!url.pathname.endsWith('/counts') || !holdFirstCounts) return undefined;
    holdFirstCounts = false;
    return new Promise<Response>((resolve) => { release = resolve; });
  });
  await waitFor(() => expect(release).toBeTypeOf('function'));
  expect(screen.queryByText(/原审批卡的命令/)).toBeNull();
  expect(app.writes).toEqual([]);
  // 首个快照连同协议上下文与签名水位一起送达，之后自动访问才能以可信 L 登记。
  await act(async () => release(json(app.protocol(initial))));
  expect(await screen.findByText(/原审批卡的命令/)).toBeInTheDocument();
  await waitFor(() => expect(app.writes).toContainEqual({ action: 'read', ids: [approval.id] }));
});

// 获取初始快照真正失败时不猜测未见 ID，也不登记访问；工作台照常打开，事项保持未读继续提醒。
it('shows an incomplete visit in the workbench when no trustworthy snapshot is available', async () => {
  const app = setup(withPending([approval]), '/code', (url) => url.pathname.endsWith('/counts')
    ? error('INTERNAL_ERROR', 500) : undefined);
  expect(await screen.findByText(/原审批卡的命令/)).toBeInTheDocument();
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });
  expect(app.writes).toEqual([]);
  expect(app.visitCalls.filter((call) => call.method === 'POST' && call.path.endsWith('/visits'))).toEqual([]);
  expect(app.legacyReads).toEqual([]);
});

// S22 迁移：旧组游标由服务端扫描承担；逐项难判结果仍只标已证旧项，并在工作台提示未覆盖范围。
it('shows the incomplete result in the workbench when a group cursor becomes stale', async () => {
  const second = { ...approval, id: 'visible-failure', sourceId: 'visible-source', title: '运行失败' } as const;
  const app = setup(withPending([approval, second]));
  const dialog = await openInbox();
  app.setAmbiguous([second.id]);
  fireEvent.click(await within(dialog).findByRole('button', { name: /^待审批/ }));
  await waitFor(() => expect(app.writes.some((write) =>
    (write as { ids: string[] }).ids.includes(approval.id))).toBe(true));
  expect((app.writes[0] as { ids: string[] }).ids).toEqual([approval.id]);
  expect((app.writes[0] as { ids: string[] }).ids).not.toContain(second.id);
  expect(await screen.findByText(/部分事项.*未.*确认|部分事项.*未能/)).toBeInTheDocument();
});

// 冷启动直接进入没有选中行，仍须按真实版本 0 标读本会话全部默认可见待办。
it('marks all same-session unread rows on a cold direct entry at revision zero under StrictMode', async () => {
  const second = { ...approval, id: 'second-direct', sourceId: 'second-direct-source' };
  const ignored = { ...approval, id: 'ignored-direct', ignoredAt: occurredAt };
  const app = setup({ ...withPending([approval, second, question], '0'), ignored: [ignored] }, '/code', undefined, undefined, true);
  await waitFor(() => expect(app.writes.length).toBeGreaterThan(0));
  expect(app.writes).toEqual([{ action: 'read', ids: [approval.id, second.id] }]);
});

// S22 第 31 轮 M2-BIZ-44：冷启动点击到达时尚未绑定任何点击前水位证据，绑定就绪后不得改用更高水位补采样；
// 仅只读打开原卡、零访问零写。
it('keeps a cold-start notification click read-only when no pre-click watermark was bound (M2-BIZ-44)', async () => {
  let release!: (response: Response) => void;
  let holdFirstCounts = true;
  const initial = withPending([approval], '0');
  const app = setup(initial, '/chat', (url) => {
    if (!url.pathname.endsWith('/counts') || !holdFirstCounts) return undefined;
    holdFirstCounts = false;
    return new Promise<Response>((resolve) => { release = resolve; });
  });
  await waitFor(() => expect(release).toBeTypeOf('function'));
  const approvalSourceId = approval.sourceId;
  if (!approvalSourceId) throw new Error('approval sourceId missing');
  const targetRef = rememberNotificationTarget({
    kind: 'approval', sessionId: approval.sessionId, itemId: approvalSourceId, revision: initial.revision,
    binding: {
      apiBase: '', serviceGeneration: 0, userId: owner.id, role: 'owner', loginInstanceId: `login-${owner.id}`,
      sid: S22_SID, dataEpoch: S22_DATA_EPOCH, permissionGeneration: S22_PERMISSION_GENERATION,
    },
  });
  expect(targetRef).toBeTruthy();
  act(() => {
    window.dispatchEvent(new CustomEvent('nbot:notification-click', { detail: { targetRef, kind: 'approval' } }));
  });
  expect(app.writes).toEqual([]);
  // 冷起待消费点击没有点击前已绑定证据：绑定就绪后按原冻结 null 只读打开，绝不补采样新水位。
  await act(async () => release(json(app.protocol(initial))));
  expect(await screen.findByText(/原审批卡的命令/)).toBeInTheDocument();
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 40)); });
  expect(app.writes).toEqual([]);
  expect(app.visitCalls.filter((call) => call.method === 'POST' && call.path.endsWith('/visits'))).toEqual([]);
});

// S22 第 31 轮 M2-BIZ-44：冷启动绑定水位后点击，点击后推送新来源与更高水位，访问仍使用点击前四字段 L。
it('freezes the cold-start notification click watermark before exact reads (M2-BIZ-44)', async () => {
  const initial = withPending([approval], '9007199254740992');
  const app = setup(initial, '/chat');
  await waitFor(() => expect(app.visitCalls.some((call) => call.path.endsWith('/visits/capability'))).toBe(true));
  const later = { ...approval, id: 'notify-cold-after-click', sourceId: 'notify-cold-after-click-source', title: '冷启点击后新审批' };
  const newerSignature = 's22-watermark-signature-00000008';
  const newerSnapshotAt = new Date(Date.now() + 2_000).toISOString();
  const newerValidUntil = new Date(Date.now() + 8 * 60 * 60_000).toISOString();
  const higher = withPending([approval, later], '9007199254740993');
  app.useResponses((url) => {
    if (url.pathname.endsWith('/counts') || url.pathname === '/api/v1/code/attention') {
      return json({ ...app.protocol(higher), watermark: higher.revision, watermarkSignature: newerSignature,
        watermarkSnapshotAt: newerSnapshotAt, watermarkValidUntil: newerValidUntil }, 200, true, {
        'x-nbot-page-proof': `s22-proof-cold-higher-${'c'.repeat(16)}`,
        'x-nbot-page-proof-expires-at': newerValidUntil,
      });
    }
    return undefined;
  });
  const heldLineage: Array<(response: Response) => void> = [];
  app.useSourceResponses((url) => url.pathname.endsWith('/lineage')
    ? new Promise<Response>((resolve) => { heldLineage.push(resolve); }) : undefined);
  const targetRef = rememberNotificationTarget({
    kind: 'approval', sessionId: approval.sessionId, itemId: approval.sourceId!, revision: initial.revision,
    binding: notificationBindingForOwner(),
  });
  expect(targetRef).toBeTruthy();
  act(() => {
    window.dispatchEvent(new CustomEvent('nbot:notification-click', { detail: { targetRef, kind: 'approval' } }));
  });
  await waitFor(() => expect(heldLineage.length).toBeGreaterThan(0));
  const beforeUpdate = app.requests.length;
  app.update(higher, true);
  await waitFor(() => expect(app.requests.slice(beforeUpdate).some((url) => url.pathname.endsWith('/counts'))).toBe(true));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
  const session = { id: approval.sessionId, title: '原会话', projectId: 'project', agentId: 'codex',
    status: 'idle', createdAt: occurredAt, updatedAt: occurredAt };
  await act(async () => {
    for (const release of heldLineage) release(json({ parent: session, children: [], grandchildren: [] }));
  });
  await waitFor(() => expect(app.writes.length).toBeGreaterThan(0));
  const created = app.visitCalls.find((call) => call.method === 'POST' && call.path.endsWith('/visits'));
  expect(created?.body?.lowerWatermark).toBe(initial.revision);
  expect(created?.body?.watermarkSignature).toBe(S22_WATERMARK_SIGNATURE);
  expect(created?.body?.watermarkSnapshotAt).toBe(S22_WATERMARK_SNAPSHOT_AT);
  expect(created?.body?.watermarkValidUntil).toBe(S22_WATERMARK_VALID_UNTIL);
  expect(app.writes).toEqual([{ action: 'read', ids: [approval.id] }]);
  expect(app.writes).not.toContainEqual({ action: 'read', ids: [later.id] });
});

// 即使实时帧尚未抵达，点击后生成的新首屏也不能扩张冻结的访问范围。
it('does not include a newer first page when the websocket arrives late', async () => {
  const app = setup(withPending([approval]));
  const dialog = await openInbox();
  fireEvent.click(await within(dialog).findByRole('button', { name: /^待审批/ }));
  const later = { ...approval, id: 'late-ws-new', sourceId: 'late-ws-source' };
  const newer = withPending([approval, later], '9007199254740993');
  app.update(newer, false);
  await waitFor(() => expect(app.writes.length).toBeGreaterThan(0));
  expect(app.writes).toEqual([{ action: 'read', ids: [approval.id] }]);
  // 点击后才出现的新事项不属于冻结的 K/L，保持未读继续提醒（铃铛 1 条未读）。
  await waitFor(() => expect(screen.getByRole('button', { name: /打开「需要你」，1 条未读/ })).toBeInTheDocument());
});

// S22 迁移：已显示的首屏 100 行按原页凭证组成 K 原样提交；分区游标由服务端扫描承担，不丢已证行。
it('keeps the first hundred rows and warns when the pending partition cursor expires', async () => {
  const pending = [approval, ...Array.from({ length: 99 }, (_, index) => ({ ...approval,
    id: `partition-${index}`, sourceId: `partition-source-${index}` }))];
  const app = setup(withPending(pending));
  const dialog = await openInbox();
  fireEvent.click((await within(dialog).findAllByRole('button', { name: /^待审批/ }))[0]);
  await waitFor(() => expect(app.writes.length).toBeGreaterThan(0));
  expect(app.writes).toEqual([{ action: 'read', ids: pending.map((item) => item.id) }]);
  const chunk = app.visitCalls.find((call) => call.path.endsWith('/visits/k-chunks'));
  expect(chunk?.body?.rowCount).toBe(100);
  expect(chunk?.body?.ordinalStart).toBe(0);
});

// 超过 100 条时由服务端封存清单分成两批，每批单独接纳后才提交，不包含其他会话或未来事项。
it('collects a same-revision continuation before writing batches of at most one hundred', async () => {
  const pending = [approval, ...Array.from({ length: 100 }, (_, index) => ({ ...approval,
    id: `batch-${index}`, sourceId: `batch-source-${index}` }))];
  const initial = withPending(pending);
  const app = setup(initial);
  const dialog = await openInbox();
  fireEvent.click((await within(dialog).findAllByRole('button', { name: /^待审批/ }))[0]);
  await waitFor(() => expect(app.writes).toHaveLength(2));
  const batches = app.writes as Array<{ action: string; ids: string[] }>;
  expect(batches.map((batch) => batch.ids.length)).toEqual([100, 1]);
  expect(new Set(batches.flatMap((batch) => batch.ids))).toEqual(new Set(pending.map((item) => item.id)));
  expect(app.visitCalls.filter((call) => call.method === 'POST' && call.path.endsWith('/visits'))).toHaveLength(1);
  expect(app.visitCalls.filter((call) => call.path.endsWith('/batches/accept'))).toHaveLength(2);
  expect(app.visitCalls.filter((call) => call.path.endsWith('/visits/read'))).toHaveLength(2);
});

// 批次逐项结果为难判时，未证实已读的行必须提示且不计入已证已读。
it('does not call a partial changedIds response a fully confirmed read', async () => {
  const second = { ...approval, id: 'partial-second', sourceId: 'partial-source' };
  const app = setup(withPending([approval, second]));
  const dialog = await openInbox();
  app.setAmbiguous([second.id]);
  fireEvent.click((await within(dialog).findAllByRole('button', { name: /^待审批/ }))[0]);
  await waitFor(() => expect(app.writes).toHaveLength(1));
  expect((app.writes[0] as { ids: string[] }).ids).toEqual([approval.id]);
  expect(await screen.findByText(/部分事项.*未能/)).toBeInTheDocument();
});

// 第一批已经确认、第二批回执连续丢失且原批仍未提交时，不能重复前一批或悄悄发送后续批次。
it('keeps the confirmed first batch and warns after the second batch fails twice', async () => {
  const pending = [approval, ...Array.from({ length: 100 }, (_, index) => ({ ...approval,
    id: `failed-batch-${index}`, sourceId: `failed-batch-source-${index}` }))];
  const initial = withPending(pending);
  const app = setup(initial);
  const dialog = await openInbox();
  let commitAttempts = 0;
  app.useVisitResponses((url, init, body) => {
    if (url.pathname.endsWith('/visits/read') && init?.method === 'PATCH' && Number(body?.batchNo) === 2 && commitAttempts < 2) {
      commitAttempts += 1;
      return Promise.reject(new TypeError('network down'));
    }
    return undefined;
  });
  fireEvent.click((await within(dialog).findAllByRole('button', { name: /^待审批/ }))[0]);
  await waitFor(() => expect(commitAttempts).toBe(2));
  await waitFor(() => expect(app.writes).toHaveLength(1));
  expect((app.writes[0] as { ids: string[] }).ids).toHaveLength(100);
  expect(await screen.findByText(/有事项的已读状态尚未确认/)).toBeInTheDocument();
  app.useVisitResponses(undefined);
  const refreshed = await openInbox();
  await waitFor(() => expect(within(refreshed).getAllByText(/已读 · 仍待处理/)).toHaveLength(100));
});

// 写入已落库但回执丢失时，只查原批结果并确认生效，不重发最终写、不扩大候选集。
it('reconciles a lost receipt against the server with the same event ID', async () => {
  const app = setup(withPending([approval]));
  const dialog = await openInbox();
  app.loseNextVisitReceipt();
  fireEvent.click(await within(dialog).findByRole('button', { name: /^待审批/ }));
  await waitFor(() => expect(app.writes).toEqual([{ action: 'read', ids: [approval.id] }]));
  const reads = app.visitCalls.filter((call) => call.path.endsWith('/visits/read'));
  expect(reads).toHaveLength(1);
  expect(app.visitCalls.filter((call) => call.path.endsWith('/visits/status')).length).toBeGreaterThanOrEqual(2);
  expect(screen.queryByText(/部分事项.*未能|有事项的已读状态尚未确认/)).toBeNull();
});

// 失权（访问登记被拒）不能写旧候选，工作台也不能保留原审批卡。
it('clears source cards and writes nothing when session entry is forbidden', async () => {
  const app = setup(withPending([approval]));
  const dialog = await openInbox();
  app.useVisitResponses((url, init) => url.pathname.endsWith('/visits') && init?.method === 'POST'
    ? error('FORBIDDEN', 403) : undefined);
  fireEvent.click(await within(dialog).findByRole('button', { name: /^待审批/ }));
  await waitFor(() => expect(screen.queryByRole('button', { name: /打开「需要你」/ })).toBeNull());
  expect(screen.queryByText(/原审批卡的命令/)).toBeNull();
  expect(app.writes).toEqual([]);
  expect(app.legacyReads).toEqual([]);
});

// 组内续页 409 后，只重试此前收集到的行，不能把刷新期间新增事项一起标读。
it('keeps the observed event when a group cursor expires during session entry', async () => {
  const failure = { ...approval, id: 'older-failure', kind: 'failed', sourceId: null, title: '运行失败' } as const;
  const group: CodeAttentionGroupDto = { id: failure.id, sessionId: failure.sessionId, kind: 'failed',
    firstAt: occurredAt, lastAt: occurredAt, sourceCount: 2, unreadCount: 2, items: [failure], cursor: 'old-group' };
  const app = setup({ ...withPending([approval]), recent: [group] });
  const dialog = await openInbox();
  const button = await within(dialog).findByRole('button', { name: /^待审批/ });
  app.useResponses((url) => url.pathname.endsWith(`/groups/${group.id}`)
    ? error('ATTENTION_CURSOR_STALE', 409) : undefined);
  fireEvent.click(button);
  await waitFor(() => expect(app.writes.some((write) =>
    (write as { ids?: string[] }).ids?.includes(approval.id))).toBe(true));
});

// S22 迁移：客户端进入会话不再跟随组内游标；折叠组预览不入点击 K，旧项由服务端按固定 L 的访问扫描处理。
it('stops a repeated group cursor instead of retrying it indefinitely', async () => {
  const failure = { ...approval, id: 'cursor-failure', kind: 'failed', sourceId: null, title: '运行失败' } as const;
  const group: CodeAttentionGroupDto = { id: failure.id, sessionId: failure.sessionId, kind: 'failed',
    firstAt: occurredAt, lastAt: occurredAt, sourceCount: 2, unreadCount: 2, items: [failure], cursor: 'repeated' };
  const app = setup({ ...withPending([approval]), recent: [group] });
  const dialog = await openInbox();
  let groupCalls = 0;
  app.useResponses((url) => {
    if (!url.pathname.endsWith(`/groups/${group.id}`)) return undefined;
    groupCalls += 1;
    return json(group);
  });
  fireEvent.click(await within(dialog).findByRole('button', { name: /^待审批/ }));
  await waitFor(() => expect(app.writes.some((write) =>
    (write as { ids?: string[] }).ids?.includes(approval.id))).toBe(true));
  expect(groupCalls).toBe(0);
  const chunks = app.visitCalls.filter((call) => call.path.endsWith('/visits/k-chunks'));
  expect(chunks).toHaveLength(1);
  expect(chunks[0]!.body?.items).toEqual([
    { kind: 'approval', sourceId: approval.sourceId, sourceEventId: approval.id, ordinal: 0 },
  ]);
});

// S22 迁移：分区续页由服务端固定 L 的访问扫描承担；客户端进入会话不会越界翻页或重试重复游标。
it('stops a repeated pending-page cursor and marks only observed events', async () => {
  const pending = [approval, ...Array.from({ length: 99 }, (_, index) => ({ ...approval,
    id: `pending-${index}`, sourceId: `source-${index}` }))];
  const app = setup(withPending(pending));
  const dialog = await openInbox();
  let cursorCalls = 0;
  app.useResponses((url) => {
    if (url.searchParams.get('view') !== 'pending' || !url.searchParams.has('cursor')) return undefined;
    cursorCalls += 1;
    return json({ ...withPending(pending), nextCursor: 'repeated-page' });
  });
  fireEvent.click((await within(dialog).findAllByRole('button', { name: /^待审批/ }))[0]);
  await waitFor(() => expect(app.writes.some((write) =>
    (write as { ids?: string[] }).ids?.includes(approval.id))).toBe(true));
  expect(cursorCalls).toBe(0);
  const created = app.visitCalls.find((call) => call.method === 'POST' && call.path.endsWith('/visits'));
  expect(created?.body?.candidateCount).toBe(100);
});

// S22 迁移：旧访问的扫描与分页预算已移到服务端；客户端一次进入只登记一个访问、零客户端续页。
it('limits session pagination even when invalid cursors keep changing', async () => {
  const failure = { ...approval, id: 'budget-failure', kind: 'failed', sourceId: null, title: '运行失败' } as const;
  const group: CodeAttentionGroupDto = { id: failure.id, sessionId: failure.sessionId, kind: 'failed',
    firstAt: occurredAt, lastAt: occurredAt, sourceCount: 2, unreadCount: 2, items: [failure], cursor: 'start' };
  const app = setup({ ...withPending([approval]), recent: [group] });
  const dialog = await openInbox();
  let calls = 0;
  app.useResponses((url) => {
    if (!url.pathname.endsWith(`/groups/${group.id}`)) return undefined;
    calls += 1;
    return json({ ...group, cursor: `next-${calls}` });
  });
  fireEvent.click(await within(dialog).findByRole('button', { name: /^待审批/ }));
  await waitFor(() => expect(app.writes.some((write) =>
    (write as { ids?: string[] }).ids?.includes(approval.id))).toBe(true), { timeout: 10_000 });
  expect(calls).toBe(0);
  expect(app.visitCalls.filter((call) => call.method === 'POST' && call.path.endsWith('/visits'))).toHaveLength(1);
});

// 默认明细页没有旧来源时，从铃铛直达仍须精确请求并展示原审批与提问卡。
it.each(['approval', 'question'] as const)('loads an old %s by its source ID outside the default page', async (kind) => {
  const target = kind === 'approval' ? approval : question;
  const source = kind === 'approval'
    ? { id: target.sourceId, codeSessionId: target.sessionId, workerReqId: 'test-worker',
      actionType: 'terminal_exec', commandText: '旧审批原卡', status: 'pending', createdAt: occurredAt }
    : { id: target.sourceId, codeSessionId: target.sessionId, reqId: 'test-request', title: '旧提问原卡',
      questions: [], status: 'pending', createdAt: occurredAt };
  const app = setup(withPending([target]), '/chat', undefined, (url) => {
    if (url.pathname === '/api/v1/code/approvals' || url.pathname.endsWith('/questions')) {
      return json({ items: url.searchParams.get('sourceId') === target.sourceId ? [source] : [] });
    }
    return undefined;
  });
  const dialog = await openInbox();
  fireEvent.click(await within(dialog).findByRole('button', { name: kind === 'approval' ? /待审批/ : /待回答/ }));
  expect(await screen.findByText(kind === 'approval' ? /旧审批原卡/ : /旧提问原卡/)).toBeInTheDocument();
  expect(app.sourceRequests.some((url) => url.searchParams.get('sourceId') === target.sourceId &&
    (kind === 'question' || url.searchParams.get('sessionId') === target.sessionId))).toBe(true);
});

// 实时结清在原事项旧列表返回之前发生时，迟到的 pending 不能恢复可操作审批。
it('does not revive an approval when a stale session response follows its resolved frame', async () => {
  const oldApproval = { id: approval.sourceId, codeSessionId: approval.sessionId, workerReqId: 'test-worker',
    actionType: 'terminal_exec', commandText: '竞态审批原卡', status: 'pending', createdAt: occurredAt };
  const releases: Array<(response: Response) => void> = [];
  const app = setup(withPending([approval]), '/chat', undefined, (url) => {
    if (url.pathname !== '/api/v1/code/approvals') return undefined;
    if (url.searchParams.get('sessionId') === approval.sessionId) {
      return new Promise<Response>((resolve) => { releases.push(resolve); });
    }
    return json({ items: [oldApproval] });
  });
  const dialog = await openInbox();
  fireEvent.click(await within(dialog).findByRole('button', { name: /待审批/ }));
  await waitFor(() => {
    expect(releases.length).toBeGreaterThanOrEqual(2);
    expect(app.sourceRequests.some((url) => url.searchParams.get('sourceId') === approval.sourceId)).toBe(true);
  });
  app.emit({ type: 'code.approval.resolved', timestamp: occurredAt,
    payload: { approvalId: approval.sourceId, codeSessionId: approval.sessionId, status: 'approved' } });
  await act(async () => { for (const release of releases) release(json({ items: [oldApproval] })); });
  await waitFor(() => expect(screen.queryByText('永久等待人工审批')).toBeNull());
});

// 切换会话时，旧访问的首屏回包不能为被离开的会话发出标读。
it('cancels the previous visit before a delayed session read returns', async () => {
  const app = setup();
  const dialog = await openInbox();
  const held: Array<(response: Response) => void> = [];
  app.useMessageResponses((url) => url.pathname === `/api/v1/code/sessions/${approval.sessionId}/messages`
    ? new Promise<Response>((resolve) => { held.push(resolve); }) : undefined);
  fireEvent.click(await within(dialog).findByRole('button', { name: /^待审批/ }));
  await waitFor(() => expect(held.length).toBeGreaterThan(0));
  const nextDialog = await openInbox();
  fireEvent.click(await within(nextDialog).findByRole('button', { name: /^待回答/ }));
  await waitFor(() => expect(app.writes.some((write) => (write as { ids?: string[] }).ids?.includes(question.id))).toBe(true));
  await act(async () => { for (const release of held) release(json({ items: [] })); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });
  expect(app.writes.some((write) => (write as { ids?: string[] }).ids?.includes(approval.id))).toBe(false);
});

// 同账号令牌变化也会同步取消旧访问；旧首屏释放后不能借新令牌发写入。
it('does not continue an old visit after the same owner session changes', async () => {
  const app = setup(withPending([approval]));
  const dialog = await openInbox();
  const held: Array<(response: Response) => void> = [];
  app.useMessageResponses((url) => url.pathname === `/api/v1/code/sessions/${approval.sessionId}/messages`
    ? new Promise<Response>((resolve) => { held.push(resolve); }) : undefined);
  fireEvent.click(await within(dialog).findByRole('button', { name: /^待审批/ }));
  await waitFor(() => expect(held.length).toBeGreaterThan(0));
  await app.renewOwnerSession();
  await act(async () => { for (const release of held) release(json({ items: [] })); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });
  expect(app.writes).toEqual([]);
  expect(app.visitCalls.filter((call) => call.method === 'POST' && call.path.endsWith('/visits'))).toEqual([]);
});

// 快速连续点击不同待办时，只有最后一次访问可跳转和标读。
it('keeps the newest visit when repeated inbox clicks return out of order', async () => {
  const releases = new Map<string, (response: Response) => void>();
  const app = setup(withPending([approval, question]), '/chat', undefined, (url) => {
    if (!url.pathname.endsWith('/lineage')) return undefined;
    return new Promise<Response>((resolve) => { releases.set(url.pathname, resolve); });
  });
  const dialog = await openInbox();
  fireEvent.click(await within(dialog).findByRole('button', { name: /^待审批/ }));
  fireEvent.click(within(dialog).getByRole('button', { name: /^待回答/ }));
  const approvalPath = `/api/v1/code/sessions/${approval.sessionId}/lineage`;
  const questionPath = `/api/v1/code/sessions/${question.sessionId}/lineage`;
  await waitFor(() => expect(releases.size).toBe(2));
  const session = { id: question.sessionId, title: '最新访问', projectId: 'project', agentId: 'codex',
    status: 'idle', createdAt: occurredAt, updatedAt: occurredAt, relationshipToParent: 'subagent' };
  await act(async () => releases.get(questionPath)!(json({ parent: session, children: [], grandchildren: [] })));
  expect(await screen.findByText('原提问卡')).toBeInTheDocument();
  await act(async () => releases.get(approvalPath)!(json({ parent: { ...session, id: approval.sessionId }, children: [], grandchildren: [] })));
  await waitFor(() => expect(app.writes.some((write) => (write as { ids?: string[] }).ids?.includes(question.id))).toBe(true));
  expect(app.writes.some((write) => (write as { ids?: string[] }).ids?.includes(approval.id))).toBe(false);
  expect(screen.queryByText(/原审批卡的命令/)).toBeNull();
});

// 最终提交回执丢失时只按同一许可重试一次，第二次仍使用同一访问、批次与许可。
it('retries a conflicted read at most once with the same event IDs', async () => {
  const app = setup(withPending([approval]));
  const dialog = await openInbox();
  let attempts = 0;
  app.useVisitResponses((url, init) => {
    if (url.pathname.endsWith('/visits/read') && init?.method === 'PATCH' && attempts === 0) {
      attempts += 1;
      return Promise.reject(new TypeError('lost receipt'));
    }
    return undefined;
  });
  fireEvent.click(await within(dialog).findByRole('button', { name: /^待审批/ }));
  await waitFor(() => expect(app.writes).toEqual([{ action: 'read', ids: [approval.id] }]));
  const reads = app.visitCalls.filter((call) => call.path.endsWith('/visits/read'));
  expect(reads).toHaveLength(2);
  expect(reads[0]!.body?.visitId).toBe(reads[1]!.body?.visitId);
  expect(reads[0]!.body?.batchNo).toBe(reads[1]!.body?.batchNo);
  expect(reads[0]!.body?.commitPermit).toBe(reads[1]!.body?.commitPermit);
});

// 原提问回答帧先到时，默认页和精确补查的旧 pending 都不能使表单重新出现。
it('does not revive a question after an answered frame overtakes both source reads', async () => {
  const source = { id: question.sourceId, codeSessionId: question.sessionId, reqId: 'test-request', title: '竞态提问原卡',
    questions: [], status: 'pending', createdAt: occurredAt };
  const releases: Array<(response: Response) => void> = [];
  const app = setup(withPending([question]), '/chat', undefined, (url) => {
    if (url.pathname === `/api/v1/code/sessions/${question.sessionId}/questions`) {
      return new Promise<Response>((resolve) => { releases.push(resolve); });
    }
    return undefined;
  });
  const dialog = await openInbox();
  fireEvent.click(await within(dialog).findByRole('button', { name: /^待回答/ }));
  await waitFor(() => expect(releases).toHaveLength(2));
  app.emit({ type: 'code.question.answered', timestamp: occurredAt, payload: { ...source, status: 'answered' } });
  await act(async () => { for (const release of releases) release(json({ items: [source] })); });
  expect(screen.queryByRole('region', { name: '助手提问' })).toBeNull();
});

// 精确结果为空或不属于目标会话时，不能拿默认页或错误会话的卡伪装成原事项。
it.each(['empty', 'wrong-session'] as const)('rejects an %s precise source result', async (result) => {
  const invalid = { id: approval.sourceId, codeSessionId: 'other-session', workerReqId: 'test-worker',
    actionType: 'terminal_exec', commandText: '不应展示的卡', status: 'pending', createdAt: occurredAt };
  const app = setup(withPending([approval]), '/chat', undefined, (url) => {
    if (url.pathname === '/api/v1/code/approvals') {
      return json({ items: url.searchParams.get('sourceId') && result === 'wrong-session' ? [invalid] : [] });
    }
    return undefined;
  });
  const dialog = await openInbox();
  fireEvent.click(await within(dialog).findByRole('button', { name: /^待审批/ }));
  expect(await screen.findByText('原事项已处理或无法访问')).toBeInTheDocument();
  expect(screen.queryByText(/不应展示的卡/)).toBeNull();
  expect(app.sourceRequests.some((url) => url.searchParams.get('sourceId') === approval.sourceId)).toBe(true);
});

// 切换账号后释放旧账号的原事项响应，家人页面和内存都不能重新显示原卡。
it('discards an old owner source response after switching to a family account', async () => {
  const source = { id: approval.sourceId, codeSessionId: approval.sessionId, workerReqId: 'test-worker',
    actionType: 'terminal_exec', commandText: '仅主人测试原卡', status: 'pending', createdAt: occurredAt };
  const releases: Array<(response: Response) => void> = [];
  const app = setup(withPending([approval]), '/chat', undefined, (url) => {
    if (url.pathname === '/api/v1/code/approvals' && url.searchParams.has('sessionId')) {
      return new Promise<Response>((resolve) => { releases.push(resolve); });
    }
    return undefined;
  });
  const dialog = await openInbox();
  fireEvent.click(await within(dialog).findByRole('button', { name: /^待审批/ }));
  await waitFor(() => expect(app.sourceRequests.some((url) => url.searchParams.get('sourceId') === approval.sourceId)).toBe(true));
  await app.switchTo(member);
  await screen.findByText('无访问权限');
  await act(async () => { for (const release of releases) release(json({ items: [source] })); });
  expect(screen.queryByText(/仅主人测试原卡/)).toBeNull();
  expect(screen.queryByRole('button', { name: /打开「需要你」/ })).toBeNull();
});

// 重连先撤下旧待处理卡，再按原来源重查；服务端空结果不应恢复卡片。
it('rechecks the target after reconnect before showing it as pending again', async () => {
  const app = setup(withPending([approval]));
  const dialog = await openInbox();
  fireEvent.click(await within(dialog).findByRole('button', { name: /^待审批/ }));
  expect(await screen.findByText(/原审批卡的命令/)).toBeInTheDocument();
  const before = app.sourceRequests.length;
  app.useSourceResponses((url) => url.pathname === '/api/v1/code/approvals' ? json({ items: [] }) : undefined);
  app.reconnect();
  await waitFor(() => expect(app.sourceRequests.length).toBeGreaterThan(before));
  await waitFor(() => expect(screen.queryByText(/原审批卡的命令/)).toBeNull());
  expect(screen.queryByText('永久等待人工审批')).toBeNull();
});

// 已结清提问的旧请求帧或落后查询不能重新打开回答表单。
it('keeps a question settled across an old request frame and a later stale fetch', async () => {
  const source = { id: question.sourceId, codeSessionId: question.sessionId, reqId: 'test-request', title: '旧提问帧',
    questions: [], status: 'pending', createdAt: occurredAt };
  const app = setup(withPending([question]), '/chat', undefined, (url) =>
    url.pathname === `/api/v1/code/sessions/${question.sessionId}/questions` ? json({ items: [source] }) : undefined);
  const dialog = await openInbox();
  fireEvent.click(await within(dialog).findByRole('button', { name: /^待回答/ }));
  expect(await screen.findByText('旧提问帧')).toBeInTheDocument();
  app.emit({ type: 'code.question.answered', timestamp: occurredAt, payload: { ...source, status: 'answered' } });
  const before = app.sourceRequests.length;
  app.emit({ type: 'code.question.requested', timestamp: occurredAt, payload: source });
  await waitFor(() => expect(app.sourceRequests.length).toBeGreaterThan(before));
  expect(screen.queryByRole('region', { name: '助手提问' })).toBeNull();
});

// 从聊天切回同一工作台会话时，旧视图中的请求被丢弃后仍需发起当前视图的读取。
it('reloads source cards when navigating to the same session during an in-flight read', async () => {
  const source = { id: approval.sourceId, codeSessionId: approval.sessionId, workerReqId: 'test-worker',
    actionType: 'terminal_exec', commandText: '切换后的审批卡', status: 'pending', createdAt: occurredAt };
  let release!: (response: Response) => void;
  let sessionReads = 0;
  setup(withPending([approval]), '/chat', undefined, (url) => {
    if (url.pathname !== '/api/v1/code/approvals') return undefined;
    if (!url.searchParams.has('sessionId')) return json({ items: [] });
    sessionReads += 1;
    if (sessionReads === 1) return new Promise<Response>((resolve) => { release = resolve; });
    return json({ items: [source] });
  });
  await waitFor(() => expect(release).toBeTypeOf('function'));
  act(() => {
    window.history.pushState({}, '', '/code');
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  await act(async () => release(json({ items: [source] })));
  expect(await screen.findByText(/切换后的审批卡/)).toBeInTheDocument();
  expect(sessionReads).toBeGreaterThanOrEqual(2);
});

const s18Ids = {
  owner: '10000000-0000-4000-8000-000000000001',
  project: '10000000-0000-4000-8000-000000000002',
  worker: '10000000-0000-4000-8000-000000000003',
  session: '10000000-0000-4000-8000-000000000004',
  run: '10000000-0000-4000-8000-000000000005',
  approval: '10000000-0000-4000-8000-000000000006',
  approvalWorkerReq: '10000000-0000-4000-8000-000000000007',
  approvalEvent: '10000000-0000-4000-8000-000000000008',
  question: '10000000-0000-4000-8000-000000000009',
  questionReq: '10000000-0000-4000-8000-00000000000a',
  questionEvent: '10000000-0000-4000-8000-00000000000b',
  initialMessage: '10000000-0000-4000-8000-00000000000c',
  archivedApproval: '10000000-0000-4000-8000-00000000000d',
  decidedApproval: '10000000-0000-4000-8000-00000000000e',
} as const;
const s18Owner: UserSummary = { ...owner, id: s18Ids.owner };
const s18ApprovalEvent: CodeAttentionEventDto = {
  id: s18Ids.approvalEvent, sessionId: s18Ids.session, kind: 'approval', title: '待审批',
  sourceId: s18Ids.approval, occurredAt, readAt: null, ignoredAt: null,
};
const s18QuestionEvent: CodeAttentionEventDto = {
  id: s18Ids.questionEvent, sessionId: s18Ids.session, kind: 'question', title: '待回答',
  sourceId: s18Ids.question, occurredAt, readAt: null, ignoredAt: null,
};

function makeS18Approval(overrides: Partial<CodeApprovalDto> = {}): CodeApprovalDto {
  return {
    id: s18Ids.approval,
    cardClass: 'active',
    codeSessionId: s18Ids.session,
    sessionTitle: 'S18 真实时序',
    projectName: 'S18 隔离项目',
    agentId: 'codex',
    workerReqId: s18Ids.approvalWorkerReq,
    actionType: 'terminal_exec',
    targetPath: 'src/s18-target.ts',
    diffText: '--- a/src/s18-target.ts\n+++ b/src/s18-target.ts\n+export const ready = true;\n',
    commandText: 'node scripts/s18-check.mjs',
    status: 'pending',
    decidedAt: null,
    scope: 'inside',
    permissionMode: 'approval',
    createdAt: occurredAt,
    ...overrides,
  };
}

function makeS18Question(overrides: Partial<CodeQuestionDto> = {}): CodeQuestionDto {
  return {
    id: s18Ids.question,
    cardClass: 'active',
    codeSessionId: s18Ids.session,
    reqId: s18Ids.questionReq,
    title: '当前活动提问 Q',
    questions: [{ id: 'confirm', title: '是否继续执行？', required: true, multiple: false, allowCustom: true,
      options: [{ id: 'yes', label: '继续' }, { id: 'no', label: '停止' }] }],
    responseMode: 'blocking',
    status: 'pending',
    answers: null,
    closedReason: null,
    createdAt: occurredAt,
    ...overrides,
  };
}

function makeS18Session(): CodeSessionDto {
  return {
    id: s18Ids.session, projectId: s18Ids.project, projectName: 'S18 隔离项目',
    agentId: 'codex', title: 'S18 真实时序', activeWorkflowSkill: 'auto', status: 'running',
    externalSessionRef: null, permissionMode: 'approval', requestedPermissionMode: 'approval',
    effectivePermissionMode: 'approval', workflowMode: 'nbot', webSearchMode: 'inherit',
    recoveryStatus: 'none', createdAt: occurredAt, updatedAt: occurredAt,
  };
}

function makeS18State(): CodeSessionStateDto {
  return {
    session: { id: s18Ids.session, status: 'running', activeRunId: s18Ids.run, archivedAt: null, workerNodeId: s18Ids.worker },
    activeRun: { runId: s18Ids.run, status: 'running', lastSeq: 0, currentTool: null,
      startedAt: occurredAt, endedAt: null },
    lastEventSeq: 0,
    pendingApprovals: 1,
    pendingQuestions: 0,
    worker: { online: true, state: 'online', graceMs: 60_000, graceRemainingMs: 60_000 },
  };
}

function makeS18Context(): CodeSessionContext {
  return {
    sessionId: s18Ids.session,
    scopeKey: 'a'.repeat(64),
    source: 'fresh',
    workerState: 'online',
    workdirKind: 'project',
    snapshot: { lastScannedAt: occurredAt, coverage: 'complete', files: [], checked: [], skipped: [], relations: [], addons: [] },
    addons: [],
    prefs: { revision: '1', sessionExcludedIds: [] },
    failure: null,
    latestDelivery: null,
  };
}

function makeS18Recovery(): CodeRecoveryDto {
  return { sessionId: s18Ids.session, status: 'none', error: null, accountHash: null, checkedAt: occurredAt };
}

interface S18SourceRequest {
  kind: 'approval' | 'question';
  scope: 'ordinary' | 'exact';
  sessionScoped: boolean;
  status: string | null;
  phase: 'before-conflict' | 'after-conflict';
  url: string;
}

interface S18WorkbenchOptions {
  approvals?: CodeApprovalDto[];
  questions?: CodeQuestionDto[];
  attention?: CodeAttentionListDto;
}

/** S18 页面进入所需的完整共享 DTO 与真实请求路径；不把缺分类响应自动补成 active。 */
function setupS18Workbench(options: S18WorkbenchOptions = {}) {
  const session = makeS18Session();
  let approvals = [...(options.approvals ?? [makeS18Approval()])];
  let questions = [...(options.questions ?? [])];
  // 会话计数只包含服务端分类为 active 的真实待办，历史 pending 不增加活动数。
  let sessionState: CodeSessionStateDto = {
    ...makeS18State(),
    pendingApprovals: approvals.filter((item) => item.status === 'pending' && item.cardClass === 'active').length,
    pendingQuestions: questions.filter((item) => item.status === 'pending' && item.cardClass === 'active').length,
  };
  let attentionSnapshot = options.attention ?? withPending([{ ...s18ApprovalEvent, readAt: occurredAt }]);
  let conflictDelivered = false;
  let decisionRequests = 0;
  let decisionGate: Promise<void> | null = null;
  let approvalReadGate: Promise<void> | null = null;
  let rejectDirect: { code: string; message: string; userMessage: string } | null = null;
  let dispatchWs: ((event: WsEvent) => void) | null = null;
  const sourceRequests: S18SourceRequest[] = [];
  const messagesPosts: Array<{ phase: 'before-conflict' | 'after-conflict'; body: Record<string, unknown> }> = [];
  const sendQueueWrites: Array<{ method: string; phase: 'before-conflict' | 'after-conflict'; body: unknown }> = [];
  const attentionWrites: Array<{ phase: 'before-conflict' | 'after-conflict'; body: Record<string, unknown> }> = [];
  const fallbackRequests: string[] = [];
  let stateReads = 0;
  let contextReads = 0;
  let recoveryReads = 0;

  const ok = (data: unknown, status = 200) => new Response(JSON.stringify({ ok: true, data }), {
    status, headers: { 'content-type': 'application/json' },
  });
  const fail = (body: { code: string; message: string; userMessage: string }, status: number) =>
    new Response(JSON.stringify({ ok: false, error: body }), {
      status, headers: { 'content-type': 'application/json' },
    });
  const phase = (): 'before-conflict' | 'after-conflict' => conflictDelivered ? 'after-conflict' : 'before-conflict';

  function Bridge() {
    const { emitWsEventForTest } = useAuth();
    useEffect(() => { dispatchWs = emitWsEventForTest; }, [emitWsEventForTest]);
    return null;
  }

  vi.stubGlobal('WebSocket', FakeWebSocket);
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(String(input), 'http://localhost');
    const method = (init?.method ?? 'GET').toUpperCase();
    const parseBody = () => JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;

    if (url.pathname === '/api/v1/auth/me') return ok({ user: s18Owner });
    if (url.pathname === '/api/v1/code/attention/counts') {
      return ok({ revision: attentionSnapshot.revision, quiet: attentionSnapshot.quiet, counts: attentionSnapshot.counts });
    }
    if (url.pathname === '/api/v1/code/attention/events' && method === 'PATCH') {
      const body = parseBody();
      attentionWrites.push({ phase: phase(), body });
      const ids = Array.isArray(body.ids) ? body.ids.filter((id): id is string => typeof id === 'string') : [];
      if (body.action === 'read') {
        const revision = String(BigInt(attentionSnapshot.revision) + 1n);
        const nextPending = attentionSnapshot.pending.map((item) => ids.includes(item.id) && !item.readAt
          ? { ...item, readAt: occurredAt } : item);
        attentionSnapshot = { ...attentionSnapshot, revision, pending: nextPending,
          counts: { ...attentionSnapshot.counts,
            unreadCount: attentionSnapshot.pending.filter((item) => !item.readAt && !ids.includes(item.id)).length +
              attentionSnapshot.recent.flatMap((group) => group.items).filter((item) => !item.readAt && !ids.includes(item.id)).length } };
      }
      return ok({ revision: attentionSnapshot.revision, changedIds: ids, counts: attentionSnapshot.counts });
    }
    if (/^\/api\/v1\/code\/attention\/events\/[^/]+\/read$/.test(url.pathname) && method === 'PATCH') {
      const id = decodeURIComponent(url.pathname.split('/').at(-2) ?? '');
      const body = { action: 'read', ids: [id] };
      attentionWrites.push({ phase: phase(), body });
      const revision = String(BigInt(attentionSnapshot.revision) + 1n);
      attentionSnapshot = { ...attentionSnapshot, revision,
        pending: attentionSnapshot.pending.map((item) => item.id === id && !item.readAt ? { ...item, readAt: occurredAt } : item) };
      return ok({ revision, changedIds: [id], counts: attentionSnapshot.counts });
    }
    if (url.pathname === '/api/v1/code/attention' && method === 'GET') {
      const sessionId = url.searchParams.get('sessionId');
      return ok({ ...attentionSnapshot,
        pending: attentionSnapshot.pending.filter((item) => !sessionId || item.sessionId === sessionId),
        recent: attentionSnapshot.recent.filter((group) => !sessionId || group.sessionId === sessionId),
        ignored: attentionSnapshot.ignored.filter((item) => !sessionId || item.sessionId === sessionId) });
    }
    if (url.pathname === '/api/v1/code/approvals' && method === 'GET') {
      const sessionId = url.searchParams.get('sessionId');
      const sourceId = url.searchParams.get('sourceId');
      const status = url.searchParams.get('status');
      sourceRequests.push({ kind: 'approval', scope: sourceId ? 'exact' : 'ordinary',
        sessionScoped: Boolean(sessionId), status, phase: phase(), url: url.pathname + url.search });
      if (sessionId && approvalReadGate) await approvalReadGate;
      return ok({ items: approvals.filter((item) => (!sessionId || item.codeSessionId === sessionId) &&
        (!sourceId || item.id === sourceId) && (!status || item.status === status)) });
    }
    if (url.pathname.startsWith('/api/v1/code/approvals/') && url.pathname.endsWith('/decision') && method === 'POST') {
      decisionRequests += 1;
      if (decisionGate) await decisionGate;
      const approvalId = decodeURIComponent(url.pathname.split('/').at(-2) ?? '');
      return ok({ approvalId, status: 'approved', decidedAt: occurredAt });
    }
    if (url.pathname === `/api/v1/code/sessions/${s18Ids.session}/questions` && method === 'GET') {
      const sourceId = url.searchParams.get('sourceId');
      const status = url.searchParams.get('status');
      sourceRequests.push({ kind: 'question', scope: sourceId ? 'exact' : 'ordinary', sessionScoped: true,
        status, phase: phase(), url: url.pathname + url.search });
      return ok({ items: questions.filter((item) => (!sourceId || item.id === sourceId) &&
        (!status || item.status === status)) });
    }
    if (url.pathname === `/api/v1/code/sessions/${s18Ids.session}/messages` && method === 'POST') {
      const body = parseBody();
      messagesPosts.push({ phase: phase(), body });
      if (rejectDirect) {
        const rejection = rejectDirect;
        rejectDirect = null;
        conflictDelivered = true;
        return fail(rejection, 409);
      }
      return ok({ message: null, concurrentWarningCount: 0 }, 201);
    }
    if (url.pathname === `/api/v1/code/sessions/${s18Ids.session}/send-queue`) {
      const body = method === 'GET' ? null : parseBody();
      if (method !== 'GET') sendQueueWrites.push({ method, phase: phase(), body });
      return ok({ items: [] }, method === 'GET' ? 200 : 201);
    }
    if (url.pathname === `/api/v1/code/sessions/${s18Ids.session}/state`) {
      stateReads += 1;
      return ok(sessionState);
    }
    if (url.pathname === `/api/v1/code/sessions/${s18Ids.session}/context`) {
      contextReads += 1;
      return ok(makeS18Context());
    }
    if (url.pathname === `/api/v1/code/sessions/${s18Ids.session}/recovery`) {
      recoveryReads += 1;
      return ok(makeS18Recovery());
    }
    if (url.pathname === `/api/v1/code/sessions/${s18Ids.session}/events`) {
      return ok({ items: [], lastSeq: 0, hasMore: false });
    }
    if (url.pathname === `/api/v1/code/sessions/${s18Ids.session}/messages` && method === 'GET') {
      const initialMessage: CodeMessageDto = {
        id: s18Ids.initialMessage, codeSessionId: s18Ids.session, senderType: 'owner', workflowSkill: 'auto',
        workflowMode: 'nbot', content: '运行中的前置任务', events: [], attachments: [], clientMsgId: null, createdAt: occurredAt,
      };
      return ok({ items: [initialMessage] });
    }
    if (url.pathname === `/api/v1/code/sessions/${s18Ids.session}/subagents`) return ok({ items: [] });
    if (url.pathname === `/api/v1/code/sessions/${s18Ids.session}/lineage`) {
      return ok({ parent: session, children: [], grandchildren: [] });
    }
    if (url.pathname === `/api/v1/code/sessions/${s18Ids.session}/worktree`) {
      return ok({ sessionId: s18Ids.session, status: 'none', path: null, branch: null, baseRef: null, baseBranch: null,
        dirtyFiles: [], unpushedCommits: 0, merged: false, referencedBy: [], conflictFiles: [], mergeCommit: null,
        error: null, checkedAt: occurredAt });
    }
    if (url.pathname === `/api/v1/code/status`) {
      const agentIds = ['codex', 'claude', 'cursor', 'workbuddy', 'agy', 'dsh', 'opencode'] as const;
      const agents = Object.fromEntries(agentIds.map((id) => [id, { id, name: id, ready: id === 'codex',
        transport: id === 'codex' ? 'acp' : 'cli' }])) as CodeWorkspaceStatusDto['agents'];
      return ok({ online: true, nodeId: s18Ids.worker, nodeKey: 's18-worker', hostname: 's18-isolated', platform: 'win32',
        lastSeenAt: occurredAt, agents, pendingApprovalsCount: sessionState.pendingApprovals,
        projects: [{ id: s18Ids.project, workerNodeId: s18Ids.worker, name: 'S18 隔离项目', absPath: 'C:/s18-isolated/project',
          activeSessionCount: 1, createdAt: occurredAt }] });
    }
    if (url.pathname === '/api/v1/code/sessions') {
      return ok({ items: url.searchParams.get('archived') === '1' ? [] : [session] });
    }
    if (url.pathname === `/api/v1/code/sessions/${s18Ids.session}`) return ok(session);
    if (url.pathname === '/api/v1/code/workflows') {
      return ok({ sourcePath: 'builtin', sourceKind: 'builtin', bundleVersion: 's18-test', skills: [], refreshedAt: occurredAt });
    }
    if (url.pathname === '/api/v1/code/permission-rules') return ok({ items: [] });
    if (url.pathname === '/api/v1/code/agent-activity') return ok({ items: [] });
    if (url.pathname === '/api/v1/backups/runs') return ok({ items: [], lastFailedRun: null });
    fallbackRequests.push(url.pathname + url.search);
    return ok({ items: [] });
  });

  render(
    <AuthProvider initialSession={storedAuth(s18Owner)} disableAutoWs={false}>
      <Bridge /><AppContent initialPath="/chat" />
    </AuthProvider>,
  );

  return {
    sourceRequests,
    messagesPosts,
    sendQueueWrites,
    attentionWrites,
    fallbackRequests,
    get stateReads() { return stateReads; },
    get contextReads() { return contextReads; },
    get recoveryReads() { return recoveryReads; },
    get decisionRequests() { return decisionRequests; },
    holdNextDecision() {
      let release!: () => void;
      decisionGate = new Promise<void>((resolve) => { release = resolve; });
      return () => { decisionGate = null; release(); };
    },
    holdNextApprovalRead() {
      let release!: () => void;
      approvalReadGate = new Promise<void>((resolve) => { release = resolve; });
      return () => { approvalReadGate = null; release(); };
    },
    emit(event: WsEvent) { act(() => dispatchWs?.(event)); },
    server: {
      state: () => sessionState,
      setSources(nextApprovals: CodeApprovalDto[], nextQuestions: CodeQuestionDto[],
        nextState: CodeSessionStateDto = sessionState, nextAttention = attentionSnapshot) {
        approvals = [...nextApprovals];
        questions = [...nextQuestions];
        sessionState = nextState;
        attentionSnapshot = nextAttention;
      },
      transitionToQuestionOnly() {
        approvals = [makeS18Approval({ status: 'withdrawn', cardClass: 'history', decidedAt: occurredAt,
          closedReason: '原审批已撤回' })];
        questions = [makeS18Question()];
        sessionState = { ...sessionState, pendingApprovals: 0, pendingQuestions: 1,
          session: { ...sessionState.session, status: 'running', activeRunId: s18Ids.run } };
        attentionSnapshot = withPending([s18QuestionEvent]);
        rejectDirect = { code: 'PENDING_QUESTION', message: 'Pending question blocks direct send',
          userMessage: '请先回答当前助手提问。' };
      },
      resolveApproval(status: 'approved' | 'rejected' | 'withdrawn' = 'approved') {
        approvals = [makeS18Approval({ status, cardClass: 'history', decidedAt: occurredAt }) ];
        sessionState = { ...sessionState, pendingApprovals: 0 };
      },
    },
  };
}

async function enterS18Session() {
  const dialog = await openInbox();
  fireEvent.click(await within(dialog).findByRole('button', { name: /^待审批/ }));
}

async function waitForS18SessionReady(app: ReturnType<typeof setupS18Workbench>) {
  await waitFor(() => expect(screen.queryByText('正在连接云端…')).toBeNull());
  expect(await screen.findByText('当前轮次运行中，发送时：')).toBeInTheDocument();
  await waitFor(() => expect(app.stateReads).toBeGreaterThan(0));
  await waitFor(() => expect(app.contextReads).toBeGreaterThan(0));
}

async function waitForS18SendReady(app: ReturnType<typeof setupS18Workbench>) {
  await waitForS18SessionReady(app);
  const loadButtons = screen.getAllByRole('button', { name: /本次加载/ });
  fireEvent.click(loadButtons[0]!);
  expect(await screen.findByText('上次扫描成功')).toBeInTheDocument();
  fireEvent.click(loadButtons[0]!);
}

// S18：真实 DTO 混合分类时只给 active 卡操作入口，历史 pending 保留真实状态且不自动标读。
it('renders active and history cards together without making archived pending actionable', async () => {
  const history = makeS18Approval({ id: s18Ids.archivedApproval, workerReqId: '10000000-0000-4000-8000-000000000020',
    status: 'pending', cardClass: 'history', inactiveReason: 'archived' });
  const active = makeS18Approval();
  const app = setupS18Workbench({ approvals: [history, active], questions: [],
    attention: withPending([{ ...s18ApprovalEvent, readAt: occurredAt }]) });
  await enterS18Session();
  const historyCard = await screen.findByRole('article', { name: '历史审批（只读）' });
  expect(within(historyCard).getByText('仍待审批（历史，只读）')).toBeInTheDocument();
  expect(within(historyCard).getByText('旧事项已归档')).toBeInTheDocument();
  expect(within(historyCard).queryByRole('button')).toBeNull();
  expect(await screen.findByRole('button', { name: '批准执行' }, { timeout: 5000 })).toBeInTheDocument();
  await waitFor(() => expect(app.attentionWrites).toEqual([]));
});

// S18：已决历史显示真实结果，旧通知直达也不会自动标读或产生操作入口。
it('keeps a decided history result read-only with its server status', async () => {
  const history = makeS18Approval({ id: s18Ids.decidedApproval, workerReqId: '10000000-0000-4000-8000-000000000021',
    status: 'approved', cardClass: 'history', decidedAt: occurredAt });
  const app = setupS18Workbench({ approvals: [history], questions: [], attention: withPending([s18ApprovalEvent]) });
  await enterS18Session();
  const card = await screen.findByRole('article', { name: '历史审批（只读）' });
  expect(within(card).getByText('已批准')).toBeInTheDocument();
  expect(within(card).getByText('历史事项仅供查看')).toBeInTheDocument();
  expect(within(card).queryByRole('button')).toBeNull();
  expect(screen.queryByText('永久等待人工审批')).toBeNull();
  expect(app.attentionWrites).toEqual([]);
});

// S18：服务端 DTO 缺少 cardClass 时先完整重取，仍缺失则报错并保持只读，不泄漏原卡内容。
it('rejects a source response without cardClass and retries the real read', async () => {
  const source = makeS18Approval();
  delete source.cardClass;
  source.commandText = '不应展示的缺分类原卡';
  const app = setupS18Workbench({ approvals: [source], questions: [], attention: withPending([s18ApprovalEvent]) });
  await enterS18Session();
  expect(await screen.findByText('原事项状态暂不可用')).toBeInTheDocument();
  const ordinaryReads = app.sourceRequests.filter((item) => item.kind === 'approval' &&
    item.sessionScoped && item.scope === 'ordinary');
  expect(ordinaryReads.length).toBeGreaterThanOrEqual(2);
  expect(screen.queryByText('不应展示的缺分类原卡')).toBeNull();
  expect(screen.queryByRole('button', { name: '批准执行' })).toBeNull();
  expect(app.attentionWrites).toEqual([]);
});

// S18：收到已决实时帧后，精确历史 A 必须继续显示服务端真实结果，不能被本地 settled 记忆隐藏。
it('keeps the exact decided approval visible as read-only history after approval.resolved', async () => {
  const app = setupS18Workbench({ approvals: [makeS18Approval()], questions: [],
    attention: withPending([{ ...s18ApprovalEvent, readAt: occurredAt }]) });
  await enterS18Session();
  await waitForS18SessionReady(app);
  expect(await screen.findByRole('button', { name: '批准执行' })).toBeInTheDocument();
  app.server.resolveApproval('approved');
  app.emit({ type: 'code.approval.resolved', timestamp: occurredAt,
    payload: { approvalId: s18Ids.approval, codeSessionId: s18Ids.session, status: 'approved' } });
  const card = await screen.findByRole('article', { name: '历史审批（只读）' });
  expect(within(card).getByText('已批准')).toBeInTheDocument();
  expect(within(card).queryByRole('button')).toBeNull();
  expect(screen.queryByText('原事项已处理或无法访问')).toBeNull();
  expect(screen.queryByRole('button', { name: '批准执行' })).toBeNull();
});

// S18：真实实时帧先触发重取、HTTP 成功稍后到达时，也只能由更新后的权威读取恢复历史卡。
it('reloads authoritative history when a successful decision invalidates an in-flight refresh', async () => {
  const app = setupS18Workbench({ approvals: [makeS18Approval()], questions: [],
    attention: withPending([{ ...s18ApprovalEvent, readAt: occurredAt }]) });
  await enterS18Session();
  await screen.findByRole('button', { name: '批准执行' }, { timeout: 5000 });
  await waitFor(() => expect(screen.getByRole('button', { name: '批准执行' })).toBeEnabled(), { timeout: 5000 });
  const releaseApprovalRead = app.holdNextApprovalRead();
  const releaseDecision = app.holdNextDecision();
  const approvalReadsBefore = app.sourceRequests.filter((item) => item.kind === 'approval' &&
    item.sessionScoped && item.scope === 'ordinary').length;
  fireEvent.click(screen.getByRole('button', { name: '批准执行' }));
  await waitFor(() => expect(app.decisionRequests).toBe(1));
  app.server.resolveApproval('approved');
  app.emit({ type: 'code.approval.resolved', timestamp: occurredAt,
    payload: { approvalId: s18Ids.approval, codeSessionId: s18Ids.session, status: 'approved' } });
  await waitFor(() => expect(app.sourceRequests.filter((item) => item.kind === 'approval' &&
    item.sessionScoped && item.scope === 'ordinary').length).toBeGreaterThan(approvalReadsBefore));
  releaseDecision();
  await act(async () => { await Promise.resolve(); });
  releaseApprovalRead();
  const history = await screen.findByRole('article', { name: '历史审批（只读）' });
  expect(within(history).getByText('已批准')).toBeInTheDocument();
  expect(within(history).queryByRole('button')).toBeNull();
});

// S18：页面仍保留旧审批 A 时服务端已切到提问 Q；真实直发 409 后只重取服务端资格并保留草稿。
it('refreshes source cards after a server PENDING_QUESTION conflict', async () => {
  const app = setupS18Workbench({ approvals: [makeS18Approval()], questions: [],
    attention: withPending([{ ...s18ApprovalEvent, readAt: occurredAt }]) });
  await enterS18Session();
  await waitForS18SendReady(app);
  expect(await screen.findByRole('button', { name: '批准执行' })).toBeInTheDocument();
  const sourceReadsBeforeChange = app.sourceRequests.length;
  app.server.transitionToQuestionOnly();
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 80)); });
  // 未发 WS 变化帧时继续保留旧页面，保证随后确实从旧活动 A 发起了一次页面点击。
  expect(app.sourceRequests).toHaveLength(sourceReadsBeforeChange);
  fireEvent.click(screen.getByRole('button', { name: '打断并发送' }));
  const input = screen.getByPlaceholderText(/直接输入开发任务/);
  fireEvent.change(input, { target: { value: '发送前已写好但尚未被页面看见提问' } });
  fireEvent.click(screen.getByRole('button', { name: '发送消息' }));
  await waitFor(() => expect(app.messagesPosts).toHaveLength(1));
  const afterConflict = app.sourceRequests.filter((item) => item.phase === 'after-conflict');
  await waitFor(() => expect(afterConflict.filter((item) => item.kind === 'approval' && item.scope === 'ordinary' &&
    item.sessionScoped).length).toBeGreaterThan(0));
  await waitFor(() => expect(afterConflict.filter((item) => item.kind === 'question' && item.scope === 'ordinary').length)
    .toBeGreaterThan(0));
  await waitFor(() => expect(afterConflict.filter((item) => item.kind === 'approval' && item.scope === 'exact').length)
    .toBeGreaterThan(0));
  expect(app.messagesPosts[0]?.phase).toBe('before-conflict');
  expect(app.messagesPosts[0]?.body.content).toBe('发送前已写好但尚未被页面看见提问');
  expect(app.messagesPosts).toHaveLength(1);
  expect(app.sendQueueWrites).toEqual([]);
  expect(await screen.findByText('任务暂未发送')).toBeInTheDocument();
  expect(screen.getByText('请先回答当前助手提问，新的任务暂未发送。')).toBeInTheDocument();
  expect(screen.getByText('请先回答当前助手提问。')).toBeInTheDocument();
  expect(input).toHaveValue('发送前已写好但尚未被页面看见提问');
  const historyCard = await screen.findByRole('article', { name: '历史审批（只读）' });
  expect(within(historyCard).getByText('已撤回')).toBeInTheDocument();
  expect(within(historyCard).queryByRole('button')).toBeNull();
  expect(screen.queryByRole('button', { name: '批准执行' })).toBeNull();
  const activeQuestion = screen.getByText('当前活动提问 Q').closest(`[data-code-question-id="${s18Ids.question}"]`);
  expect(activeQuestion).not.toBeNull();
  expect(app.server.state()).toMatchObject({ pendingApprovals: 0, pendingQuestions: 1,
    session: { status: 'running', activeRunId: s18Ids.run } });
});

// M2-BIZ-14：普通近期动态没有原卡和 sourceId，点击后按冻结访问确认读态，不再等待审批/提问原卡。
type OrdinaryAttentionKind = 'failed' | 'disconnected' | 'aborted' | 'root_completed';

function ordinaryAttentionEvent(
  kind: OrdinaryAttentionKind,
  overrides: Partial<CodeAttentionEventDto> = {},
): CodeAttentionEventDto {
  const titles: Record<OrdinaryAttentionKind, string> = {
    failed: '运行失败', disconnected: '连接中断', aborted: '已中止', root_completed: '任务完成',
  };
  return {
    id: `dynamic-${kind}`, sessionId: approval.sessionId, kind, title: titles[kind],
    sourceId: null, occurredAt, readAt: null, ignoredAt: null, ...overrides,
  };
}

function recentAttentionGroup(item: CodeAttentionEventDto): CodeAttentionGroupDto {
  return {
    id: item.id, sessionId: item.sessionId, kind: item.kind as CodeAttentionGroupDto['kind'],
    firstAt: item.occurredAt, lastAt: item.occurredAt, sourceCount: 1,
    unreadCount: item.readAt || item.ignoredAt ? 0 : 1, items: [item], cursor: null,
  };
}

function recentAttentionSnapshot(events: CodeAttentionEventDto[], revision = '9007199254740992'): CodeAttentionListDto {
  return {
    revision, quiet: false,
    counts: {
      unreadCount: events.filter((item) => !item.readAt && !item.ignoredAt).length,
      pendingCount: 0, ignoredPendingCount: 0,
    },
    pending: [], recent: events.map(recentAttentionGroup), ignored: [], nextCursor: null,
  };
}

it.each(['failed', 'disconnected', 'aborted', 'root_completed'] as const)(
  'marks a recent %s dynamic read after its session opens without waiting for a source card',
  async (kind) => {
    const event = ordinaryAttentionEvent(kind, { id: `recent-${kind}`, title: `最近动态-${kind}` });
    const other = ordinaryAttentionEvent(kind, {
      id: `other-${kind}`, sessionId: question.sessionId, title: `其他会话-${kind}`,
    });
    const app = setup(recentAttentionSnapshot([event, other]));
    const dialog = await openInbox();
    const held: Array<(response: Response) => void> = [];
    app.useSourceResponses((url) => {
      if (url.pathname === '/api/v1/code/approvals') return new Promise<Response>((resolve) => { held.push(resolve); });
      if (url.pathname.endsWith('/questions')) return new Promise<Response>((resolve) => { held.push(resolve); });
      return undefined;
    });
    fireEvent.click(await within(dialog).findByRole('button', { name: new RegExp(`^最近动态-${kind}`) }));
    await waitFor(() => expect(app.writes).toEqual([{ action: 'read', ids: [event.id] }]));
    expect(held.length).toBeGreaterThan(0);
    await act(async () => { for (const release of held) release(json({ items: [] })); });
    expect(app.writes).toEqual([{ action: 'read', ids: [event.id] }]);
  },
);

it('keeps a recent dynamic visit frozen when newer same-session and other-session events arrive', async () => {
  const clicked = ordinaryAttentionEvent('failed', { id: 'frozen-clicked', title: '点击的失败动态' });
  const other = ordinaryAttentionEvent('failed', {
    id: 'frozen-other', sessionId: question.sessionId, title: '其他会话失败动态',
  });
  const initial = recentAttentionSnapshot([clicked, other]);
  const app = setup(initial);
  const dialog = await openInbox();
  const held: Array<(response: Response) => void> = [];
  app.useMessageResponses((url) => url.pathname === `/api/v1/code/sessions/${approval.sessionId}/messages`
    ? new Promise<Response>((resolve) => { held.push(resolve); }) : undefined);
  fireEvent.click(await within(dialog).findByRole('button', { name: /^点击的失败动态/ }));
  await waitFor(() => expect(held.length).toBeGreaterThan(0));
  const later = ordinaryAttentionEvent('failed', { id: 'frozen-later', title: '点击后新失败' });
  const newer = recentAttentionSnapshot([clicked, later, other], '9007199254740993');
  app.update(newer, false);
  await act(async () => { for (const release of held) release(json({ items: [] })); });
  await waitFor(() => expect(app.writes.length).toBeGreaterThan(0));
  // 点击冻结的 L（R0）只覆盖点击前旧项：同会话点击后新动态与其他会话动态都不入本次范围。
  expect(app.writes).toEqual([{ action: 'read', ids: [clicked.id] }]);
  const chunks = app.visitCalls.filter((call) => call.path.endsWith('/visits/k-chunks'));
  expect(chunks).toHaveLength(1);
  // 已显示 K 只收本次访问会话的行：其他会话的可见动态不带入本次访问。
  expect((chunks[0]!.body?.items as Array<{ sourceEventId: string }>).map((item) => item.sourceEventId))
    .toEqual([clicked.id]);
});

it('marks only the explicitly opened ignored dynamic read and keeps its ignored state', async () => {
  const ignored = ordinaryAttentionEvent('disconnected', {
    id: 'ignored-dynamic', title: '已忽略断线动态', ignoredAt: occurredAt,
  });
  const sibling = ordinaryAttentionEvent('failed', {
    id: 'ignored-sibling', title: '同会话另一已忽略', ignoredAt: occurredAt,
  });
  const initial: CodeAttentionListDto = {
    revision: '9007199254740992', quiet: false,
    counts: { unreadCount: 0, pendingCount: 0, ignoredPendingCount: 0 },
    pending: [], recent: [], ignored: [ignored, sibling], nextCursor: null,
  };
  const app = setup(initial);
  const dialog = await openInbox();
  fireEvent.click(await within(dialog).findByRole('button', { name: '已忽略' }));
  fireEvent.click(await within(dialog).findByRole('button', { name: /^已忽略断线动态/ }));
  await waitFor(() => expect(app.writes).toEqual([{ action: 'read', ids: [ignored.id] }]));
  const created = app.visitCalls.find((call) => call.method === 'POST' && call.path.endsWith('/visits'));
  expect(created?.body?.selectedIds).toEqual([ignored.id]);
  expect(created?.body?.candidateCount).toBe(0);
  const again = await openInbox();
  fireEvent.click(await within(again).findByRole('button', { name: '已忽略' }));
  const ignoredRow = (await within(again).findByRole('button', { name: /^已忽略断线动态/ })).closest('li')!;
  expect(within(ignoredRow).getByRole('button', { name: /^已忽略断线动态/ })).toHaveTextContent('已读');
  expect(within(ignoredRow).getByRole('button', { name: '撤销忽略' })).toBeInTheDocument();
  expect(within(ignoredRow).queryByRole('button', { name: '标为已读' })).toBeNull();
  const siblingRow = (await within(again).findByRole('button', { name: /^同会话另一已忽略/ })).closest('li')!;
  expect(within(siblingRow).getByRole('button', { name: /^同会话另一已忽略/ })).toHaveTextContent('未读');
  fireEvent.click(within(again).getByRole('button', { name: '收件箱' }));
  expect(within(again).getByText('没有待处理事项')).toBeInTheDocument();
  expect(within(again).getByText('没有最近动态')).toBeInTheDocument();
  expect(within(again).getByText('0 条待处理')).toBeInTheDocument();
  expect(app.writes).toEqual([{ action: 'read', ids: [ignored.id] }]);
});

it('keeps an ignored pending approval as pending while confirming only that opened item', async () => {
  const ignored = { ...approval, id: 'ignored-approval-event', ignoredAt: occurredAt };
  const initial: CodeAttentionListDto = {
    revision: '9007199254740992', quiet: false,
    counts: { unreadCount: 0, pendingCount: 1, ignoredPendingCount: 1 },
    pending: [], recent: [], ignored: [ignored], nextCursor: null,
  };
  const app = setup(initial);
  const dialog = await openInbox();
  fireEvent.click(await within(dialog).findByRole('button', { name: '已忽略' }));
  fireEvent.click(await within(dialog).findByRole('button', { name: /^待审批/ }));
  expect(await screen.findByText(/原审批卡的命令/)).toBeInTheDocument();
  await waitFor(() => expect(app.writes).toEqual([{ action: 'read', ids: [ignored.id] }]));
  const created = app.visitCalls.find((call) => call.method === 'POST' && call.path.endsWith('/visits'));
  expect(created?.body?.selectedIds).toEqual([ignored.id]);
  expect(created?.body?.candidateCount).toBe(0);
  const again = await openInbox();
  fireEvent.click(await within(again).findByRole('button', { name: '已忽略' }));
  const row = (await within(again).findByRole('button', { name: /^待审批/ })).closest('li')!;
  expect(within(row).getByRole('button', { name: /^待审批/ })).toHaveTextContent('已读 · 仍待处理');
  expect(within(row).getByRole('button', { name: '撤销忽略' })).toBeInTheDocument();
  expect(within(again).getByText('0 条未读')).toBeInTheDocument();
  expect(within(again).getByText('1 条待处理（1 条已忽略）')).toBeInTheDocument();
  fireEvent.click(within(again).getByRole('button', { name: '收件箱' }));
  expect(within(again).getByText('没有待处理事项')).toBeInTheDocument();
  expect(app.writes).toEqual([{ action: 'read', ids: [ignored.id] }]);
});

it('writes nothing when the target session for a recent dynamic cannot be opened', async () => {
  const event = ordinaryAttentionEvent('failed', { id: 'cannot-open', title: '打不开的失败动态' });
  const app = setup(recentAttentionSnapshot([event]));
  app.useSourceResponses((url) => url.pathname.endsWith('/lineage')
    ? error('INTERNAL_ERROR', 500) : undefined);
  const dialog = await openInbox();
  fireEvent.click(await within(dialog).findByRole('button', { name: /^打不开的失败动态/ }));
  expect(await screen.findByText('无法打开原会话')).toBeInTheDocument();
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });
  expect(app.writes).toEqual([]);
});

it('writes nothing and warns when the target session list read fails for a recent dynamic', async () => {
  const event = ordinaryAttentionEvent('failed', { id: 'read-failed', title: '读取失败的动态' });
  const app = setup(recentAttentionSnapshot([event]));
  // S22 迁移：进入会话前的能力读取断网按“网络失败”提示，绝不画成需要升级，也不登记访问或写读态。
  app.useVisitResponses((url) => url.pathname.endsWith('/visits/capability')
    ? Promise.reject(new TypeError('network down')) : undefined);
  const dialog = await openInbox();
  fireEvent.click(await within(dialog).findByRole('button', { name: /^读取失败的动态/ }));
  expect((await screen.findAllByText(/网络不太顺畅/)).length).toBeGreaterThan(0);
  expect(screen.queryByText(/请更新 NBot/)).toBeNull();
  expect(app.writes).toEqual([]);
  expect(app.visitCalls.filter((call) => call.method === 'POST' && call.path.endsWith('/visits'))).toEqual([]);
});

it('writes nothing when reading the session list is forbidden for a recent dynamic', async () => {
  const event = ordinaryAttentionEvent('disconnected', { id: 'forbidden-dynamic', title: '无权读取的动态' });
  const app = setup(recentAttentionSnapshot([event]));
  // S22 迁移：进入会话的目标读取被拒（403）属于无权（不是升级/旧 Hub）；显示无权限反馈且零访问登记与写。
  app.useMessageResponses((url) => url.pathname === `/api/v1/code/sessions/${approval.sessionId}/messages`
    ? error('FORBIDDEN', 403) : undefined);
  const dialog = await openInbox();
  fireEvent.click(await within(dialog).findByRole('button', { name: /^无权读取的动态/ }));
  expect(await screen.findByText('无访问权限')).toBeInTheDocument();
  expect(screen.queryByText(/请更新 NBot/)).toBeNull();
  expect(app.writes).toEqual([]);
  expect(app.visitCalls.filter((call) => call.method === 'POST' && call.path.endsWith('/visits'))).toEqual([]);
  expect(app.legacyReads).toEqual([]);
});

it('writes nothing when the target session becomes unavailable during a recent dynamic visit', async () => {
  const event = ordinaryAttentionEvent('root_completed', { id: 'gone-dynamic', title: '会话已撤权动态' });
  const app = setup(recentAttentionSnapshot([event]));
  const dialog = await openInbox();
  // S22 迁移：登记访问时上下文/会话已失效（409）→ 明确提示本次打开依据已失效，零批次与最终写。
  app.useVisitResponses((url, init) => url.pathname.endsWith('/visits') && init?.method === 'POST'
    ? error('ATTENTION_VISIT_CONTEXT_STALE', 409) : undefined);
  fireEvent.click(await within(dialog).findByRole('button', { name: /^会话已撤权动态/ }));
  expect(await screen.findByText(/本次打开依据已失效/)).toBeInTheDocument();
  expect(app.writes).toEqual([]);
  expect(app.visitCalls.filter((call) => call.path.endsWith('/batches/accept'))).toEqual([]);
});

it.each(['approval', 'question'] as const)(
  'still waits for the exact %s source classification before marking it read',
  async (kind) => {
    const target = kind === 'approval' ? approval : question;
    const held: Array<{ path: string; release: (response: Response) => void }> = [];
    const sourcePath = kind === 'approval' ? '/api/v1/code/approvals'
      : `/api/v1/code/sessions/${question.sessionId}/questions`;
    const app = setup(withPending([target]), '/chat', undefined, (url) => {
      if (url.pathname !== sourcePath) return undefined;
      return new Promise<Response>((resolve) => { held.push({ path: url.pathname, release: resolve }); });
    });
    const dialog = await openInbox();
    const beforeClick = held.length;
    fireEvent.click(await within(dialog).findByRole('button', {
      name: kind === 'approval' ? /^待审批/ : /^待回答/,
    }));
    await waitFor(() => expect(held.length).toBeGreaterThan(beforeClick));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });
    expect(app.writes).toEqual([]);
    const card = kind === 'approval'
      ? { id: target.sourceId, codeSessionId: target.sessionId, workerReqId: 'test-worker',
          actionType: 'terminal_exec', commandText: '原审批卡的命令', status: 'pending',
          createdAt: occurredAt, cardClass: 'active' }
      : { id: target.sourceId, codeSessionId: target.sessionId, reqId: 'test-request', title: '原提问卡',
          questions: [], status: 'pending', createdAt: occurredAt, cardClass: 'active' };
    await act(async () => {
      for (const item of held) item.release(json({ items: item.path === sourcePath ? [card] : [] }));
    });
    await waitFor(() => expect(app.writes).toEqual([{ action: 'read', ids: [target.id] }]));
  },
);

it('does not mark an unread history approval even after its read-only source card loads', async () => {
  const historyCard = { id: approval.sourceId, codeSessionId: approval.sessionId, workerReqId: 'test-worker',
    actionType: 'terminal_exec', commandText: '历史审批原卡', status: 'approved', decidedAt: occurredAt,
    createdAt: occurredAt, cardClass: 'history' };
  const app = setup(withPending([approval]));
  app.useSourceResponses((url) => url.pathname === '/api/v1/code/approvals'
    ? json({ items: [historyCard] }) : undefined);
  const dialog = await openInbox();
  fireEvent.click(await within(dialog).findByRole('button', { name: /^待审批/ }));
  expect(await screen.findByRole('article', { name: '历史审批（只读）' })).toBeInTheDocument();
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });
  expect(app.writes).toEqual([]);
});

// M2-BIZ-15：目标会话消息历史未成功读取前不得标读；成功后才按冻结访问确认，且不收集点击后新增来源。
async function waitForInitialCodeMessages(app: ReturnType<typeof setup>) {
  await waitFor(() => expect(app.messageRequests.length).toBeGreaterThan(0));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 15)); });
}

it('waits for target session messages before marking a frozen recent dynamic read', async () => {
  const clicked = ordinaryAttentionEvent('failed', { id: 'msg-pending-clicked', title: '等待消息的失败动态' });
  const other = ordinaryAttentionEvent('failed', { id: 'msg-pending-other', sessionId: question.sessionId, title: '其他会话失败动态' });
  const app = setup(recentAttentionSnapshot([clicked, other]));
  const held: Array<(response: Response) => void> = [];
  app.useMessageResponses((url) => url.pathname.endsWith('/messages')
    ? new Promise<Response>((resolve) => { held.push(resolve); }) : undefined);
  const dialog = await openInbox();
  fireEvent.click(await within(dialog).findByRole('button', { name: /^等待消息的失败动态/ }));
  await waitFor(() => expect(held.length).toBeGreaterThan(0));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
  expect(app.writes).toEqual([]);
  const later = ordinaryAttentionEvent('failed', { id: 'msg-pending-later', title: '点击后新增失败' });
  app.update(recentAttentionSnapshot([clicked, later, other], '9007199254740993'), false);
  await act(async () => { for (const release of held) release(json({ items: [] })); });
  await waitFor(() => expect(app.writes).toEqual([{ action: 'read', ids: [clicked.id] }]));
});

it.each([500, 403, 404] as const)('writes nothing when target session messages return %s', async (status) => {
  const event = ordinaryAttentionEvent('failed', { id: `msg-fail-${status}`, title: `消息失败${status}动态` });
  const app = setup(recentAttentionSnapshot([event]));
  const dialog = await openInbox();
  await waitForInitialCodeMessages(app);
  const code = status === 500 ? 'INTERNAL_ERROR' : status === 403 ? 'FORBIDDEN' : 'NOT_FOUND';
  app.useMessageResponses((url) => url.pathname === `/api/v1/code/sessions/${approval.sessionId}/messages`
    ? error(code, status) : undefined);
  fireEvent.click(await within(dialog).findByRole('button', { name: new RegExp(`^${event.title}`) }));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 40)); });
  expect(app.writes).toEqual([]);
  const expected = status === 403 ? /无访问权限/ : status === 404
    ? /目标会话不存在或已无法访问/ : /暂时无法读取目标会话消息/;
  expect(await screen.findByText(expected)).toBeInTheDocument();
  const again = await openInbox();
  const row = (await within(again).findByRole('button', { name: new RegExp(`^${event.title}`) })).closest('li')!;
  expect(within(row).getByText(/未读/)).toBeInTheDocument();
  expect(within(row).getByRole('button', { name: '标为已读' })).toBeInTheDocument();
  expect(app.writes).toEqual([]);
});

it('keeps the draft and unread reminder when target session messages fail', async () => {
  const first = ordinaryAttentionEvent('failed', { id: 'msg-draft-open', title: '先打开的失败动态' });
  const app = setup(recentAttentionSnapshot([first]), '/chat', undefined, undefined, false, undefined, true, { codeProjects: [{ id: 'project', name: '原项目' }] });
  const dialog = await openInbox();
  await waitForInitialCodeMessages(app);
  fireEvent.click(await within(dialog).findByRole('button', { name: /^先打开的失败动态/ }));
  await waitFor(() => expect(app.writes).toEqual([{ action: 'read', ids: [first.id] }]));
  const input = await screen.findByPlaceholderText(/直接输入开发任务/);
  fireEvent.change(input, { target: { value: '未发送的草稿' } });
  const failed = ordinaryAttentionEvent('failed', { id: 'msg-fail-draft', title: '保留草稿的失败动态' });
  app.update(recentAttentionSnapshot([{ ...first, readAt: occurredAt }, failed], '9007199254740993'), false);
  app.useMessageResponses((url) => url.pathname === `/api/v1/code/sessions/${approval.sessionId}/messages`
    ? error('INTERNAL_ERROR', 500) : undefined);
  const inbox = await openInbox();
  fireEvent.click(await within(inbox).findByRole('button', { name: /^保留草稿的失败动态/ }));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 40)); });
  expect(app.writes).toEqual([{ action: 'read', ids: [first.id] }]);
  expect(await screen.findByText(/暂时无法读取目标会话消息/)).toBeInTheDocument();
  expect(screen.getByPlaceholderText(/直接输入开发任务/)).toHaveValue('未发送的草稿');
  const again = await openInbox();
  const row = (await within(again).findByRole('button', { name: /^保留草稿的失败动态/ })).closest('li')!;
  expect(within(row).getByText(/未读/)).toBeInTheDocument();
  expect(app.writes).toEqual([{ action: 'read', ids: [first.id] }]);
});

it('marks read when the target session message history succeeds with no messages', async () => {
  const event = ordinaryAttentionEvent('root_completed', { id: 'msg-empty-success', title: '空会话完成动态' });
  const app = setup(recentAttentionSnapshot([event]));
  const dialog = await openInbox();
  await waitForInitialCodeMessages(app);
  const beforeClick = app.messageRequests.length;
  app.useMessageResponses((url) => url.pathname === `/api/v1/code/sessions/${approval.sessionId}/messages`
    ? json({ items: [] }) : undefined);
  fireEvent.click(await within(dialog).findByRole('button', { name: /^空会话完成动态/ }));
  await waitFor(() => expect(app.writes).toEqual([{ action: 'read', ids: [event.id] }]));
  expect(app.messageRequests.length).toBeGreaterThan(beforeClick);
  expect(screen.queryByText(/无法读取目标会话消息|暂时无法读取目标会话消息/)).toBeNull();
});

it('discards pending target messages when another session visit starts', async () => {
  const first = ordinaryAttentionEvent('failed', { id: 'msg-switch-first', title: '先打开的失败动态' });
  const second = ordinaryAttentionEvent('disconnected', { id: 'msg-switch-second', sessionId: question.sessionId, title: '切换后的断线动态' });
  const app = setup(recentAttentionSnapshot([first, second]));
  const dialog = await openInbox();
  await waitForInitialCodeMessages(app);
  const held = new Map<string, (response: Response) => void>();
  app.useMessageResponses((url) => {
    const sessionId = url.pathname.split('/')[5] ?? '';
    if (url.pathname.endsWith('/messages')) return new Promise<Response>((resolve) => { held.set(sessionId, resolve); });
    return undefined;
  });
  fireEvent.click(await within(dialog).findByRole('button', { name: /^先打开的失败动态/ }));
  await waitFor(() => expect(held.has(approval.sessionId)).toBe(true));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });
  const again = await openInbox();
  fireEvent.click(await within(again).findByRole('button', { name: /^切换后的断线动态/ }));
  await waitFor(() => expect(held.has(question.sessionId)).toBe(true));
  await act(async () => { held.get(approval.sessionId)?.(json({ items: [] })); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });
  expect(app.writes).toEqual([]);
  await act(async () => { held.get(question.sessionId)?.(json({ items: [] })); });
  await waitFor(() => expect(app.writes).toEqual([{ action: 'read', ids: [second.id] }]));
});

it('discards pending target messages after navigating away from code', async () => {
  const event = ordinaryAttentionEvent('failed', { id: 'msg-navigate-away', title: '离开导航的失败动态' });
  const app = setup(recentAttentionSnapshot([event]));
  const dialog = await openInbox();
  await waitForInitialCodeMessages(app);
  const held: Array<(response: Response) => void> = [];
  app.useMessageResponses((url) => url.pathname === `/api/v1/code/sessions/${approval.sessionId}/messages`
    ? new Promise<Response>((resolve) => { held.push(resolve); }) : undefined);
  fireEvent.click(await within(dialog).findByRole('button', { name: /^离开导航的失败动态/ }));
  await waitFor(() => expect(held.length).toBeGreaterThan(0));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });
  await act(async () => {
    window.history.pushState({}, '', '/chat');
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  await act(async () => { for (const release of held) release(json({ items: [] })); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });
  expect(app.writes).toEqual([]);
});

it('discards pending target messages after the owner session is renewed', async () => {
  const event = ordinaryAttentionEvent('failed', { id: 'msg-renewed', title: '续期中的失败动态' });
  const app = setup(recentAttentionSnapshot([event]));
  const dialog = await openInbox();
  await waitForInitialCodeMessages(app);
  const held: Array<(response: Response) => void> = [];
  app.useMessageResponses((url) => url.pathname === `/api/v1/code/sessions/${approval.sessionId}/messages`
    ? new Promise<Response>((resolve) => { held.push(resolve); }) : undefined);
  fireEvent.click(await within(dialog).findByRole('button', { name: /^续期中的失败动态/ }));
  await waitFor(() => expect(held.length).toBeGreaterThan(0));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });
  expect(app.writes).toEqual([]);
  await app.renewOwnerSession();
  await act(async () => { for (const release of held) release(json({ items: [] })); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });
  expect(app.writes).toEqual([]);
});

it('still waits for the exact approval source and session messages before marking read', async () => {
  const app = setup(withPending([approval]));
  const dialog = await openInbox();
  await waitForInitialCodeMessages(app);
  const held: Array<(response: Response) => void> = [];
  app.useMessageResponses((url) => url.pathname === `/api/v1/code/sessions/${approval.sessionId}/messages`
    ? new Promise<Response>((resolve) => { held.push(resolve); }) : undefined);
  fireEvent.click(await within(dialog).findByRole('button', { name: /^待审批/ }));
  expect(await screen.findByText(/原审批卡的命令/)).toBeInTheDocument();
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });
  expect(app.writes).toEqual([]);
  await act(async () => { for (const release of held) release(json({ items: [] })); });
  await waitFor(() => expect(app.writes).toEqual([{ action: 'read', ids: [approval.id] }]));
});

// S22：旧批量 read 在服务端固定 422；手动标读被升级拒绝时给出明确中文提示、零重试且绝不回退旧入口。
it('shows upgrade guidance and never falls back to legacy read when manual read is rejected as upgraded', async () => {
  const app = setup(withPending([approval]));
  const dialog = await openInbox();
  app.useResponses((url) => url.pathname.endsWith(`/events/${approval.id}/read`)
    ? error('ATTENTION_READ_CLIENT_UPGRADE', 422) : undefined);
  const row = (await within(dialog).findByRole('button', { name: /^待审批/ })).closest('li')!;
  fireEvent.click(within(row).getByRole('button', { name: '标为已读' }));
  expect((await within(dialog).findAllByText(/请更新 NBot，或打开同一服务地址的新版网页标读/)).length).toBeGreaterThan(0);
  expect(app.reads).toEqual([approval.id]);
  expect(app.writes).toEqual([]);
  expect(app.legacyReads).toEqual([]);
  // 服务端替身按 S19 契约固定拒绝旧批量 read（旧端负例），前端全程未触碰该入口。
  const legacy = await fetch('/api/v1/code/attention/events', { method: 'PATCH',
    body: JSON.stringify({ action: 'read', ids: [approval.id] }) });
  expect(legacy.status).toBe(422);
  expect((await legacy.json()).error.code).toBe('ATTENTION_READ_CLIENT_UPGRADE');
  expect(app.legacyReads).toEqual([{ action: 'read', ids: [approval.id] }]);
});

// S22：自动标读暂停时只停自动访问、绝不回退旧 read；收件箱逐条手动标读仍走 S19 单条入口。
it('pauses automatic read under server capability without legacy fallback while manual read stays available', async () => {
  const app = setup(withPending([approval]));
  app.useVisitResponses((url) => url.pathname.endsWith('/visits/capability')
    ? json(app.protocol({ manualRead: true, automaticRead: false, dataEpoch: S22_DATA_EPOCH,
        permissionGeneration: S22_PERMISSION_GENERATION, intake: S22_INTAKE, intakeExpiresAt: S22_INTAKE_EXPIRES }))
    : undefined);
  const dialog = await openInbox();
  expect(await within(dialog).findByText('自动标读暂时暂停，可在收件箱手动标读')).toBeInTheDocument();
  fireEvent.click(await within(dialog).findByRole('button', { name: /^待审批/ }));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });
  expect(app.visitCalls.filter((call) => call.method === 'POST' && call.path.endsWith('/visits'))).toEqual([]);
  expect(app.writes).toEqual([]);
  expect(app.legacyReads).toEqual([]);
  const again = await openInbox();
  const row = (await within(again).findByRole('button', { name: /^待审批/ })).closest('li')!;
  fireEvent.click(within(row).getByRole('button', { name: '标为已读' }));
  await waitFor(() => expect(app.writes).toEqual([{ action: 'read', ids: [approval.id] }]));
  expect(app.reads).toEqual([approval.id]);
  expect(app.legacyReads).toEqual([]);
});

// S22：连到无新契约的旧 Hub 时明确提示升级，自动访问不登记、不回退旧 read。
it('shows upgrade guidance for an old hub capability response without legacy read fallback', async () => {
  const app = setup(withPending([approval]));
  app.useVisitResponses((url) => url.pathname.endsWith('/visits/capability') ? error('NOT_FOUND', 404) : undefined);
  const dialog = await openInbox();
  expect((await within(dialog).findAllByText(/请更新 NBot，或打开同一服务地址的新版网页标读/)).length).toBeGreaterThan(0);
  fireEvent.click(await within(dialog).findByRole('button', { name: /^待审批/ }));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });
  expect(app.visitCalls.filter((call) => call.method === 'POST' && call.path.endsWith('/visits'))).toEqual([]);
  expect(app.writes).toEqual([]);
  expect(app.legacyReads).toEqual([]);
});

function notificationBindingForOwner() {
  return {
    apiBase: '', serviceGeneration: 0, userId: owner.id, role: 'owner' as const,
    loginInstanceId: `login-${owner.id}`, sid: S22_SID, dataEpoch: S22_DATA_EPOCH,
    permissionGeneration: S22_PERMISSION_GENERATION,
  };
}

// S22 第 31 轮 M2-BIZ-44：通知点击必须在任何 await 之前冻结点击前水位；点击后新来源不得进入本次访问。
it('freezes the notification click watermark before lineage and exact reads (M2-BIZ-44)', async () => {
  const initial = withPending([approval], '9007199254740992');
  const app = setup(initial, '/chat');
  await openInbox();
  await waitFor(() => expect(app.visitCalls.some((call) => call.path.endsWith('/visits/capability'))).toBe(true));
  const later = { ...approval, id: 'notify-after-click', sourceId: 'notify-after-click-source', title: '点击后新审批' };
  const newerRevision = '9007199254740993';
  const higher = withPending([approval, later], newerRevision);
  app.useResponses((url) => {
    if (url.pathname.endsWith('/counts') || url.pathname === '/api/v1/code/attention') {
      return json(app.protocol(higher), 200, true, {
        'x-nbot-page-proof': `s22-proof-higher-${'p'.repeat(16)}`,
        'x-nbot-page-proof-expires-at': S22_WATERMARK_VALID_UNTIL,
      });
    }
    return undefined;
  });
  const heldLineage: Array<(response: Response) => void> = [];
  app.useSourceResponses((url) => url.pathname.endsWith('/lineage')
    ? new Promise<Response>((resolve) => { heldLineage.push(resolve); }) : undefined);
  const targetRef = rememberNotificationTarget({
    kind: 'approval', sessionId: approval.sessionId, itemId: approval.sourceId!, revision: initial.revision,
    binding: notificationBindingForOwner(),
  });
  expect(targetRef).toBeTruthy();
  act(() => {
    window.dispatchEvent(new CustomEvent('nbot:notification-click', { detail: { targetRef, kind: 'approval' } }));
  });
  await waitFor(() => expect(heldLineage.length).toBeGreaterThan(0));
  // 点击后、原卡确认前提交新来源并推送更高水位。
  const beforeUpdate = app.requests.length;
  app.update(higher, true);
  await waitFor(() => expect(app.requests.slice(beforeUpdate).some((url) => url.pathname.endsWith('/counts'))).toBe(true));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
  const session = { id: approval.sessionId, title: '原会话', projectId: 'project', agentId: 'codex',
    status: 'idle', createdAt: occurredAt, updatedAt: occurredAt };
  await act(async () => {
    for (const release of heldLineage) release(json({ parent: session, children: [], grandchildren: [] }));
  });
  await waitFor(() => expect(app.writes.length).toBeGreaterThan(0));
  const created = app.visitCalls.find((call) => call.method === 'POST' && call.path.endsWith('/visits'));
  expect(created?.body?.lowerWatermark).toBe(initial.revision);
  expect(created?.body?.watermarkSignature).toBe(S22_WATERMARK_SIGNATURE);
  expect(app.writes).toEqual([{ action: 'read', ids: [approval.id] }]);
  expect(app.writes).not.toContainEqual({ action: 'read', ids: [later.id] });
});

// S22 第 31 轮 M2-BIZ-45 / M2-ENG-47：过期 intake 不得复用；点击只锁点击前有效凭证；同绑定并发单飞。
it('refreshes expired intake for the next click, keeps frozen visit credentials, and single-flights probes (M2-BIZ-45 / M2-ENG-47)', async () => {
  const baseNow = Date.now();
  const oldIntake = 's22-intake-old-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx';
  const newIntake = 's22-intake-new-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx';
  const thirdIntake = 's22-intake-third-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx';
  const oldUntil = new Date(baseNow + 20_000).toISOString();
  const newUntil = new Date(baseNow + 33_000).toISOString();
  let capabilityCalls = 0;
  let releaseSecond: (() => void) | null = null;
  const app = setup(withPending([approval]));
  app.useVisitResponses((url) => {
    if (!url.pathname.endsWith('/visits/capability')) return undefined;
    capabilityCalls += 1;
    if (capabilityCalls === 1) {
      return json(app.protocol({ manualRead: true, automaticRead: true, dataEpoch: S22_DATA_EPOCH,
        permissionGeneration: S22_PERMISSION_GENERATION, intake: oldIntake, intakeExpiresAt: oldUntil }));
    }
    if (capabilityCalls === 2) {
      return new Promise<Response>((resolve) => {
        releaseSecond = () => resolve(json(app.protocol({ manualRead: true, automaticRead: true, dataEpoch: S22_DATA_EPOCH,
          permissionGeneration: S22_PERMISSION_GENERATION, intake: newIntake, intakeExpiresAt: newUntil })));
      });
    }
    return json(app.protocol({ manualRead: true, automaticRead: true, dataEpoch: S22_DATA_EPOCH,
      permissionGeneration: S22_PERMISSION_GENERATION, intake: thirdIntake,
      intakeExpiresAt: new Date(baseNow + 6 * 60 * 60_000).toISOString() }));
  });
  const dialog = await openInbox();
  await waitFor(() => expect(capabilityCalls).toBe(1));
  // 让缓存中的旧 intake 越过安全余量到期：点击只锁点击前有效凭证，本次只读并提示重进，
  // 同时异步刷新下一次点击用的新 intake。
  let nowMs = baseNow + 26_000;
  const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => nowMs);
  fireEvent.click(await within(dialog).findByRole('button', { name: /^待审批/ }));
  await waitFor(() => expect(capabilityCalls).toBe(2));
  expect(await screen.findByText(/访问凭证.*重新进入会话/)).toBeInTheDocument();
  expect(app.visitCalls.filter((call) => call.method === 'POST' && call.path.endsWith('/visits'))).toEqual([]);
  // 同绑定并发：能力探测在途时再触发后台刷新，不得产生重复在途探测。
  await act(async () => {
    app.emit({ type: 'code.attention.changed', timestamp: occurredAt,
      payload: { revision: '9007199254740992', affectedIds: [], refetchAll: false } });
    await new Promise((resolve) => setTimeout(resolve, 120));
  });
  expect(capabilityCalls).toBe(2);
  await act(async () => { releaseSecond?.(); await new Promise((resolve) => setTimeout(resolve, 25)); });
  // 独立第二次点击：使用刷新后的 intake 并冻结；随后即使缓存再刷新也不得替换本次访问凭证。
  const again = await openInbox();
  app.holdNextVisitCreate();
  fireEvent.click(await within(again).findByRole('button', { name: /^待审批/ }));
  await waitFor(() => expect(app.visitCreateStarted()).toBe(true));
  nowMs = baseNow + 30_000;
  await act(async () => {
    document.dispatchEvent(new Event('visibilitychange'));
    await new Promise((resolve) => setTimeout(resolve, 120));
  });
  await waitFor(() => expect(capabilityCalls).toBe(3));
  await act(async () => { app.releaseVisitCreate(); await new Promise((resolve) => setTimeout(resolve, 60)); });
  nowSpy.mockRestore();
  const creates = app.visitCalls.filter((call) => call.method === 'POST' && call.path.endsWith('/visits'));
  expect(creates).toHaveLength(1);
  expect(creates[0]!.body?.intake).toBe(newIntake);
  expect(creates[0]!.body?.intake).not.toBe(oldIntake);
  expect(creates[0]!.body?.intake).not.toBe(thirdIntake);
  await waitFor(() => expect(app.visitCalls.some((call) => call.path.endsWith('/visits/close'))).toBe(true));
  expect(app.writes).toEqual([{ action: 'read', ids: [approval.id] }]);
});

// S22 第 31 轮 M2-ENG-48：同水位更晚签发/有效期的签名必须替换旧证据。
it('replaces a same-watermark signature when snapshot and validity are newer (M2-ENG-48)', async () => {
  const app = setup(withPending([approval]));
  const dialog = await openInbox();
  await waitFor(() => expect(app.visitCalls.some((call) => call.path.endsWith('/visits/capability'))).toBe(true));
  const newerSignature = 's22-watermark-signature-00000002';
  const newerSnapshotAt = new Date(Date.now() + 1_000).toISOString();
  const newerValidUntil = new Date(Date.now() + 7 * 60 * 60_000).toISOString();
  const base = withPending([approval]);
  app.useResponses((url) => {
    if (url.pathname.endsWith('/counts') || url.pathname === '/api/v1/code/attention') {
      return json({ ...app.protocol(base), watermark: base.revision, watermarkSignature: newerSignature,
        watermarkSnapshotAt: newerSnapshotAt, watermarkValidUntil: newerValidUntil }, 200, true, {
        'x-nbot-page-proof': `s22-proof-newer-sig-${'q'.repeat(16)}`,
        'x-nbot-page-proof-expires-at': newerValidUntil,
      });
    }
    return undefined;
  });
  const before = app.requests.length;
  app.emit({ type: 'code.attention.changed', timestamp: occurredAt,
    payload: { revision: base.revision, affectedIds: [], refetchAll: false } });
  await waitFor(() => expect(app.requests.slice(before).some((url) => url.pathname.endsWith('/counts'))).toBe(true));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });
  fireEvent.click(await within(dialog).findByRole('button', { name: /^待审批/ }));
  await waitFor(() => expect(app.visitCalls.some((call) => call.method === 'POST' && call.path.endsWith('/visits'))).toBe(true));
  const created = app.visitCalls.find((call) => call.method === 'POST' && call.path.endsWith('/visits'));
  expect(created?.body?.watermarkSignature).toBe(newerSignature);
  expect(created?.body?.watermarkSnapshotAt).toBe(newerSnapshotAt);
  expect(created?.body?.watermarkValidUntil).toBe(newerValidUntil);
});

// S22 第 31 轮 M2-ENG-48：显式较低权限代的高水位响应不得回退取 currentPg 污染缓存。
it('rejects a late lower-permission-generation higher-watermark response (M2-ENG-48)', async () => {
  const initial = withPending([approval], '9007199254740992');
  const app = setup(initial, '/chat');
  const dialog = await openInbox();
  await waitFor(() => expect(app.visitCalls.some((call) => call.path.endsWith('/visits/capability'))).toBe(true));
  const poisonedSignature = 's22-watermark-signature-00000003';
  const higher = withPending([approval], '9007199254740993');
  app.useResponses((url) => {
    if (url.pathname.endsWith('/counts') || url.pathname === '/api/v1/code/attention') {
      return json({ ...app.protocol(higher), permissionGeneration: '6', watermark: '9007199254740993',
        watermarkSignature: poisonedSignature }, 200, true, {
        'x-nbot-page-proof': `s22-proof-poison-${'r'.repeat(16)}`,
        'x-nbot-page-proof-expires-at': S22_WATERMARK_VALID_UNTIL,
      });
    }
    return undefined;
  });
  const before = app.requests.length;
  app.emit({ type: 'code.attention.changed', timestamp: occurredAt,
    payload: { revision: '9007199254740993', affectedIds: [], refetchAll: false } });
  await waitFor(() => expect(app.requests.slice(before).some((url) => url.pathname.endsWith('/counts'))).toBe(true));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });
  fireEvent.click(await within(dialog).findByRole('button', { name: /^待审批/ }));
  await waitFor(() => expect(app.visitCalls.some((call) => call.method === 'POST' && call.path.endsWith('/visits'))).toBe(true));
  const created = app.visitCalls.find((call) => call.method === 'POST' && call.path.endsWith('/visits'));
  expect(created?.body?.lowerWatermark).toBe('9007199254740992');
  expect(created?.body?.watermarkSignature).toBe(S22_WATERMARK_SIGNATURE);
  expect(created?.body?.watermarkSignature).not.toBe(poisonedSignature);
});

// S22 第 31 轮 M2-ENG-48：读取点击水位时过滤已过期证据，不得用过期签名登记访问。
it('filters expired watermark evidence at click time (M2-ENG-48)', async () => {
  const baseNow = Date.now();
  const shortSnapshotAt = new Date(baseNow - 1_000).toISOString();
  const shortValidUntil = new Date(baseNow + 8_000).toISOString();
  const initial = withPending([approval]);
  const app = setup(initial, '/chat', (url) => {
    if (url.pathname.endsWith('/counts') || url.pathname === '/api/v1/code/attention') {
      return json({ ...initial, sid: S22_SID, dataEpoch: S22_DATA_EPOCH,
        permissionGeneration: S22_PERMISSION_GENERATION, watermark: initial.revision,
        watermarkSignature: S22_WATERMARK_SIGNATURE, watermarkSnapshotAt: shortSnapshotAt,
        watermarkValidUntil: shortValidUntil }, 200, true, {
        'x-nbot-page-proof': `s22-proof-short-${'s'.repeat(16)}`,
        'x-nbot-page-proof-expires-at': shortValidUntil,
      });
    }
    return undefined;
  });
  app.useVisitResponses((url) => url.pathname.endsWith('/visits/capability')
    ? json(app.protocol({ manualRead: true, automaticRead: true, dataEpoch: S22_DATA_EPOCH,
        permissionGeneration: S22_PERMISSION_GENERATION, intake: S22_INTAKE, intakeExpiresAt: shortValidUntil,
        watermark: initial.revision, watermarkSignature: S22_WATERMARK_SIGNATURE,
        watermarkSnapshotAt: shortSnapshotAt, watermarkValidUntil: shortValidUntil }))
    : undefined);
  const dialog = await openInbox();
  await waitFor(() => expect(app.visitCalls.some((call) => call.path.endsWith('/visits/capability'))).toBe(true));
  const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => baseNow + 12_000);
  fireEvent.click(await within(dialog).findByRole('button', { name: /^待审批/ }));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 120)); });
  nowSpy.mockRestore();
  expect(app.visitCalls.filter((call) => call.method === 'POST' && call.path.endsWith('/visits'))).toEqual([]);
  expect(app.writes).toEqual([]);
});

// S22 第 31 轮 M2-BIZ-46：通知首次精确查询有效但工作台第二次查询为空时，零最终写并安全退回。
it('does not commit a notification visit when the workbench second source read is empty (M2-BIZ-46)', async () => {
  const app = setup(withPending([approval]));
  await openInbox();
  await waitFor(() => expect(app.visitCalls.some((call) => call.path.endsWith('/visits/capability'))).toBe(true));
  const targetRef = rememberNotificationTarget({
    kind: 'approval', sessionId: approval.sessionId, itemId: approval.sourceId!, revision: '9007199254740992',
    binding: notificationBindingForOwner(),
  });
  expect(targetRef).toBeTruthy();
  const heldSecond: Array<(response: Response) => void> = [];
  let exactCount = 0;
  app.useSourceResponses((url) => {
    if (url.pathname !== '/api/v1/code/approvals') return undefined;
    if (url.searchParams.get('sourceId')) {
      exactCount += 1;
      if (exactCount === 1) return undefined;
      return new Promise<Response>((resolve) => { heldSecond.push(resolve); });
    }
    if (window.location.pathname === '/code') {
      return new Promise<Response>((resolve) => { heldSecond.push(resolve); });
    }
    return undefined;
  });
  act(() => {
    window.dispatchEvent(new CustomEvent('nbot:notification-click', { detail: { targetRef, kind: 'approval' } }));
  });
  await waitFor(() => expect(window.location.pathname).toBe('/code'));
  await waitFor(() => expect(heldSecond.length).toBeGreaterThan(0));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 60)); });
  expect(app.writes).toEqual([]);
  expect(app.visitCalls.filter((call) => call.method === 'POST' && call.path.endsWith('/visits'))).toEqual([]);
  await act(async () => {
    for (const release of heldSecond) release(json({ items: [] }));
  });
  await waitFor(() => expect(window.location.pathname).toBe('/code/attention'));
  expect(await screen.findByText('通知已失效')).toBeInTheDocument();
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
  expect(app.writes).toEqual([]);
  expect(app.visitCalls.filter((call) => call.method === 'POST' && call.path.endsWith('/visits'))).toEqual([]);
});

// S22 第 31 轮 M2-BIZ-47：未确认写阻挡期间侧栏点击不得启动自动标读；显式确认原写后独立点击恢复。
it('blocks sidebar auto-read during unknownWrite and recovers after explicit confirmation (M2-BIZ-47)', async () => {
  const target = { ...approval, id: 'blocked-target', sourceId: 'blocked-target-source', title: '被阻挡的目标' };
  const app = setup(withPending([approval]), '/code', undefined, undefined, false, undefined, true,
    { codeProjects: [{ id: 'project', name: '原项目' }] });
  // 冷启默认会话的合法访问先标读已证旧 approval；随后新增的 target 留作后续侧栏点击的已证旧未读项。
  await waitFor(() => expect(app.writes).toContainEqual({ action: 'read', ids: [approval.id] }));
  await waitFor(() => expect(app.visitCalls.some((call) => call.path.endsWith('/visits/close'))).toBe(true));
  const readApproval = { ...approval, readAt: occurredAt };
  app.update(withPending([readApproval, target], '9007199254740993'));
  await waitFor(() => expect(app.requests.some((url) => url.pathname.endsWith('/counts'))).toBe(true));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 40)); });
  const dialog = await openInbox();
  expect(await within(dialog).findByRole('button', { name: /被阻挡的目标/ })).toBeInTheDocument();
  app.useResponses((url) => url.pathname === '/api/v1/code/attention/events'
    ? Promise.reject(new TypeError('network down')) : undefined);
  const approvalRow = (await within(dialog).findByRole('button', { name: /^待审批/ })).closest('li')!;
  fireEvent.click(within(approvalRow).getByRole('button', { name: '忽略' }));
  expect(await within(dialog).findByText('操作结果未确认，请先刷新核对。')).toBeInTheDocument();
  fireEvent.click(within(dialog).getByRole('button', { name: '关闭收件箱' }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: '需要你' })).toBeNull());
  const visitBaseline = app.visitCalls.length;
  const writeBaseline = app.writes.length;
  const sidebarSession = document.querySelector<HTMLButtonElement>('button[data-nav-action="select-session"]');
  expect(sidebarSession).not.toBeNull();
  fireEvent.click(sidebarSession!);
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 120)); });
  expect(app.visitCalls.slice(visitBaseline).filter((call) => call.path.includes('/visits'))).toEqual([]);
  expect(app.writes.slice(writeBaseline)).toEqual([]);
  // 显式确认原写生效（模拟服务端已落忽略态）后解除阻挡。
  const confirmed = { ...empty('9007199254740994'), pending: [target],
    ignored: [{ ...readApproval, ignoredAt: occurredAt }],
    counts: { unreadCount: 1, pendingCount: 1, ignoredPendingCount: 1 } };
  app.update(confirmed);
  // 等后台刷新落定、刷新按钮可用后再显式核对，避免点击落在 loading 禁用态上。
  const beforeConfirmRefresh = app.requests.length;
  await waitFor(() => expect(app.requests.slice(beforeConfirmRefresh).some((url) => url.pathname.endsWith('/counts'))).toBe(true));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 60)); });
  const again = await openInbox();
  const refreshButton = within(again).getByRole('button', { name: '刷新' });
  await waitFor(() => expect(refreshButton).not.toBeDisabled());
  fireEvent.click(refreshButton);
  expect(await within(again).findByText('操作结果已确认，页面已同步')).toBeInTheDocument();
  fireEvent.click(within(again).getByRole('button', { name: '关闭收件箱' }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: '需要你' })).toBeNull());
  const recoveryBaseline = app.visitCalls.length;
  const recoveryWrites = app.writes.length;
  fireEvent.click(document.querySelector<HTMLButtonElement>('button[data-nav-action="select-session"]')!);
  await waitFor(() => expect(app.visitCalls.slice(recoveryBaseline).some((call) =>
    call.method === 'POST' && call.path.endsWith('/visits'))).toBe(true));
  await waitFor(() => expect(app.writes.slice(recoveryWrites)).toEqual([{ action: 'read', ids: [target.id] }]));
  await waitFor(() => expect(app.visitCalls.slice(recoveryBaseline).some((call) => call.path.endsWith('/visits/close'))).toBe(true));
});

// S22 第 31 轮 M2-ENG-49：分块失败提前返回时关闭已登记服务端访问，不补发读态。
it('closes a registered visit when K chunk submission fails early (M2-ENG-49)', async () => {
  const app = setup(withPending([approval]));
  const dialog = await openInbox();
  await waitFor(() => expect(app.visitCalls.some((call) => call.path.endsWith('/visits/capability'))).toBe(true));
  app.useVisitResponses((url) => url.pathname.endsWith('/visits/k-chunks')
    ? error('INTERNAL_ERROR', 500) : undefined);
  fireEvent.click(await within(dialog).findByRole('button', { name: /^待审批/ }));
  await waitFor(() => expect(app.visitCalls.some((call) => call.path.endsWith('/visits/k-chunks'))).toBe(true));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 120)); });
  const created = app.visitCalls.find((call) => call.method === 'POST' && call.path.endsWith('/visits'));
  const close = app.visitCalls.find((call) => call.method === 'POST' && call.path.endsWith('/visits/close'));
  expect(close).toBeTruthy();
  expect(close?.body?.entrySeq).toBe(created?.body?.entrySeq);
  expect(app.visitCalls.some((call) => call.path.endsWith('/visits/read'))).toBe(false);
  expect(app.writes).toEqual([]);
});

// S22 第 31 轮 M2-ENG-49：真正卸载时关闭已登记服务端访问，不滞留到服务端到期。
it('closes the registered server visit on real unmount (M2-ENG-49)', async () => {
  const app = setup(withPending([approval]));
  const dialog = await openInbox();
  await waitFor(() => expect(app.visitCalls.some((call) => call.path.endsWith('/visits/capability'))).toBe(true));
  const heldStatus: Array<(response: Response) => void> = [];
  app.useVisitResponses((url) => url.pathname.endsWith('/visits/status')
    ? new Promise<Response>((resolve) => { heldStatus.push(resolve); }) : undefined);
  fireEvent.click(await within(dialog).findByRole('button', { name: /^待审批/ }));
  await waitFor(() => expect(heldStatus.length).toBeGreaterThan(0));
  await act(async () => { app.unmount(); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 60)); });
  const close = app.visitCalls.find((call) => call.method === 'POST' && call.path.endsWith('/visits/close'));
  expect(close).toBeTruthy();
  expect(app.visitCalls.some((call) => call.path.endsWith('/visits/read'))).toBe(false);
  expect(app.writes).toEqual([]);
  await act(async () => { for (const release of heldStatus) release(error('INTERNAL_ERROR', 500)); });
});

// S22 第 31 轮 M2-ENG-49：登记回执延迟期间卸载，回执到达后立即关闭原访问，绝不滞留。
it('closes the server visit once a delayed registration receipt arrives after unmount (M2-ENG-49)', async () => {
  const app = setup(withPending([approval]));
  const dialog = await openInbox();
  await waitFor(() => expect(app.visitCalls.some((call) => call.path.endsWith('/visits/capability'))).toBe(true));
  app.holdNextVisitCreate();
  fireEvent.click(await within(dialog).findByRole('button', { name: /^待审批/ }));
  await waitFor(() => expect(app.visitCreateStarted()).toBe(true));
  await act(async () => { app.unmount(); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 40)); });
  expect(app.visitCalls.some((call) => call.path.endsWith('/visits/close'))).toBe(false);
  await act(async () => { app.releaseVisitCreate(); await new Promise((resolve) => setTimeout(resolve, 80)); });
  const created = app.visitCalls.find((call) => call.method === 'POST' && call.path.endsWith('/visits'));
  const close = app.visitCalls.find((call) => call.method === 'POST' && call.path.endsWith('/visits/close'));
  expect(close).toBeTruthy();
  expect(close?.body?.entrySeq).toBe(created?.body?.entrySeq);
  expect(app.visitCalls.some((call) => call.path.endsWith('/visits/read'))).toBe(false);
  expect(app.writes).toEqual([]);
});

// S22 第 32 轮 M2-BIZ-46：有效通知原卡仍活动但已读、候选为空时，提示必须真实表达无变更，不声称本次已标记已读。
it('does not claim a read write for a notification visit with zero unread changes (M2-BIZ-46)', async () => {
  const readApproval = { ...approval, readAt: occurredAt };
  const app = setup(withPending([readApproval]));
  await openInbox();
  await waitFor(() => expect(app.visitCalls.some((call) => call.path.endsWith('/visits/capability'))).toBe(true));
  const targetRef = rememberNotificationTarget({
    kind: 'approval', sessionId: approval.sessionId, itemId: approval.sourceId!, revision: '9007199254740992',
    binding: notificationBindingForOwner(),
  });
  expect(targetRef).toBeTruthy();
  act(() => {
    window.dispatchEvent(new CustomEvent('nbot:notification-click', { detail: { targetRef, kind: 'approval' } }));
  });
  await waitFor(() => expect(window.location.pathname).toBe('/code'));
  expect(await screen.findByText(/原审批卡的命令/)).toBeInTheDocument();
  expect(await screen.findByText('当前无未读变更，无需重复标记。')).toBeInTheDocument();
  expect(screen.queryByText('已自动核对并标记已读。')).toBeNull();
  await waitFor(() => expect(app.visitCalls.some((call) => call.method === 'POST' && call.path.endsWith('/visits/close'))).toBe(true));
  expect(app.visitCalls.filter((call) => call.path.endsWith('/visits/read'))).toEqual([]);
  expect(app.writes).toEqual([]);
});

// S22 第 32 轮 M2-BIZ-46：原访问未完成即被服务端关闭（其他 closed 终态）时，不得提示已标记已读。
it('does not claim a read write when a notification visit closes without completing (M2-BIZ-46)', async () => {
  const app = setup(withPending([approval]));
  await openInbox();
  await waitFor(() => expect(app.visitCalls.some((call) => call.path.endsWith('/visits/capability'))).toBe(true));
  app.useVisitResponses((url) => url.pathname.endsWith('/visits/status')
    ? json(app.protocol({ visitId: 'closed-visit', sealed: false, queueState: 'closed', closedAt: occurredAt,
        batches: [], totalBatches: 0 }))
    : undefined);
  const targetRef = rememberNotificationTarget({
    kind: 'approval', sessionId: approval.sessionId, itemId: approval.sourceId!, revision: '9007199254740992',
    binding: notificationBindingForOwner(),
  });
  act(() => {
    window.dispatchEvent(new CustomEvent('nbot:notification-click', { detail: { targetRef, kind: 'approval' } }));
  });
  await waitFor(() => expect(window.location.pathname).toBe('/code'));
  expect(await screen.findByText('自动标读未能完成，请打开收件箱查看或重新进入会话。')).toBeInTheDocument();
  expect(screen.queryByText('已自动核对并标记已读。')).toBeNull();
  expect(app.writes).toEqual([]);
});

// S22 第 32 轮 M2-BIZ-46：确有服务端确认的改读时，通知提示仍应声称已自动核对并标记已读。
it('reports a completed notification visit as marked read after a confirmed change (M2-BIZ-46)', async () => {
  const app = setup(withPending([approval]));
  await openInbox();
  await waitFor(() => expect(app.visitCalls.some((call) => call.path.endsWith('/visits/capability'))).toBe(true));
  const targetRef = rememberNotificationTarget({
    kind: 'approval', sessionId: approval.sessionId, itemId: approval.sourceId!, revision: '9007199254740992',
    binding: notificationBindingForOwner(),
  });
  act(() => {
    window.dispatchEvent(new CustomEvent('nbot:notification-click', { detail: { targetRef, kind: 'approval' } }));
  });
  await waitFor(() => expect(window.location.pathname).toBe('/code'));
  expect(await screen.findByText('已自动核对并标记已读。')).toBeInTheDocument();
  await waitFor(() => expect(app.writes).toEqual([{ action: 'read', ids: [approval.id] }]));
});

// S22 第 32 轮 M2-BIZ-47：原批状态查询等待期间形成同身份 unknownWrite 后，状态返回 accepted 也不得重发最终写。
it('never resends the final read after unknownWrite forms while the batch status probe is pending (M2-BIZ-47)', async () => {
  const app = setup(withPending([approval]), '/code');
  let readAttempts = 0;
  app.useVisitResponses((url, init) => {
    if (url.pathname.endsWith('/visits/read') && init?.method === 'PATCH' && readAttempts === 0) {
      readAttempts += 1;
      app.holdNextVisitStatus();
      return Promise.reject(new TypeError('lost receipt'));
    }
    return undefined;
  });
  await waitFor(() => expect(app.visitStatusHeld()).toBe(true));
  const dialog = await openInbox();
  app.useResponses((url) => url.pathname === '/api/v1/code/attention/events'
    ? Promise.reject(new TypeError('network down')) : undefined);
  const approvalRow = (await within(dialog).findByRole('button', { name: /^待审批/ })).closest('li')!;
  const ignoreButton = within(approvalRow).getByRole('button', { name: '忽略' });
  await waitFor(() => expect(ignoreButton).not.toBeDisabled());
  fireEvent.click(ignoreButton);
  expect(await within(dialog).findByText('操作结果未确认，请先刷新核对。')).toBeInTheDocument();
  expect(app.visitCalls.filter((call) => call.path.endsWith('/visits/read'))).toHaveLength(1);
  await act(async () => { app.releaseVisitStatus(); await new Promise((resolve) => setTimeout(resolve, 140)); });
  expect(app.visitCalls.filter((call) => call.path.endsWith('/visits/read'))).toHaveLength(1);
  expect(app.writes).toEqual([]);
  expect(app.visitCalls.some((call) => call.method === 'POST' && call.path.endsWith('/visits/close'))).toBe(true);
  expect(within(dialog).getByText('操作结果未确认，请先刷新核对。')).toBeInTheDocument();
});

// S22 第 32 轮 M2-BIZ-47：首次登记在途期间形成同身份 unknownWrite 后，网络错误也不得触发登记重试。
it('does not retry visit registration after unknownWrite forms during the first registration (M2-BIZ-47)', async () => {
  const app = setup(withPending([approval]), '/code');
  let createCalls = 0;
  let rejectFirstCreate: ((error: Error) => void) | null = null;
  app.useVisitResponses((url, init) => {
    if (url.pathname === '/api/v1/code/attention/visits' && init?.method === 'POST' && createCalls === 0) {
      createCalls += 1;
      return new Promise<Response>((_, reject) => { rejectFirstCreate = reject; });
    }
    return undefined;
  });
  await waitFor(() => expect(createCalls).toBe(1));
  const dialog = await openInbox();
  app.useResponses((url) => url.pathname === '/api/v1/code/attention/events'
    ? Promise.reject(new TypeError('network down')) : undefined);
  const approvalRow = (await within(dialog).findByRole('button', { name: /^待审批/ })).closest('li')!;
  const ignoreButton = within(approvalRow).getByRole('button', { name: '忽略' });
  await waitFor(() => expect(ignoreButton).not.toBeDisabled());
  fireEvent.click(ignoreButton);
  expect(await within(dialog).findByText('操作结果未确认，请先刷新核对。')).toBeInTheDocument();
  await act(async () => {
    rejectFirstCreate?.(new TypeError('network down'));
    await new Promise((resolve) => setTimeout(resolve, 280));
  });
  expect(app.visitCalls.filter((call) => call.method === 'POST' && call.path === '/api/v1/code/attention/visits')).toHaveLength(1);
  expect(app.writes).toEqual([]);
});

// S22 第 32 轮 M2-BIZ-47：已显示 K 分块等待期间形成同身份 unknownWrite 后，失败也不得重试分块或继续最终写。
it('does not retry K chunk submission after unknownWrite forms during the chunk wait (M2-BIZ-47)', async () => {
  const app = setup(withPending([approval]));
  const dialog = await openInbox();
  await waitFor(() => expect(app.visitCalls.some((call) => call.path.endsWith('/visits/capability'))).toBe(true));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
  let chunkCalls = 0;
  let rejectFirstChunk: ((error: Error) => void) | null = null;
  app.useVisitResponses((url, init) => {
    if (url.pathname.endsWith('/visits/k-chunks') && init?.method === 'POST' && chunkCalls === 0) {
      chunkCalls += 1;
      return new Promise<Response>((_, reject) => { rejectFirstChunk = reject; });
    }
    return undefined;
  });
  fireEvent.click(await within(dialog).findByRole('button', { name: /^待审批/ }));
  await waitFor(() => expect(chunkCalls).toBe(1));
  const again = await openInbox();
  app.useResponses((url) => url.pathname === '/api/v1/code/attention/events'
    ? Promise.reject(new TypeError('network down')) : undefined);
  const approvalRow = (await within(again).findByRole('button', { name: /^待审批/ })).closest('li')!;
  const ignoreButton = within(approvalRow).getByRole('button', { name: '忽略' });
  await waitFor(() => expect(ignoreButton).not.toBeDisabled());
  fireEvent.click(ignoreButton);
  expect(await within(again).findByText('操作结果未确认，请先刷新核对。')).toBeInTheDocument();
  await act(async () => {
    rejectFirstChunk?.(new TypeError('network down'));
    await new Promise((resolve) => setTimeout(resolve, 280));
  });
  expect(app.visitCalls.filter((call) => call.path.endsWith('/visits/k-chunks'))).toHaveLength(1);
  expect(app.visitCalls.filter((call) => call.path.endsWith('/visits/read'))).toEqual([]);
  expect(app.writes).toEqual([]);
  expect(app.visitCalls.some((call) => call.method === 'POST' && call.path.endsWith('/visits/close'))).toBe(true);
});

// S22 第 32 轮 M2-BIZ-48：签名水位仍有效但 intake 已过期时，点击无映射通知必须先完成校验、全程零 /visits*。
it('does not request visit capability before verifying an invalid notification target (M2-BIZ-48)', async () => {
  const baseNow = Date.now();
  const shortIntakeUntil = new Date(baseNow + 20_000).toISOString();
  let capabilityCalls = 0;
  const app = setup(withPending([approval]), '/chat');
  app.useVisitResponses((url) => {
    if (!url.pathname.endsWith('/visits/capability')) return undefined;
    capabilityCalls += 1;
    return json(app.protocol({ manualRead: true, automaticRead: true, dataEpoch: S22_DATA_EPOCH,
      permissionGeneration: S22_PERMISSION_GENERATION, intake: S22_INTAKE, intakeExpiresAt: shortIntakeUntil }));
  });
  await openInbox();
  await waitFor(() => expect(capabilityCalls).toBe(1));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
  // 签名水位有效期 6 小时仍有效；缓存 intake 越过 5 秒安全余量到期且无在途探测。
  const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => baseNow + 26_000);
  const requestsBefore = app.requests.length;
  const visitsBefore = app.visitCalls.length;
  act(() => {
    window.dispatchEvent(new CustomEvent('nbot:notification-click', {
      detail: { targetRef: 'nt_missing_ref_12345678', kind: 'approval' },
    }));
  });
  expect(await screen.findByText('通知已失效')).toBeInTheDocument();
  await waitFor(() => expect(window.location.pathname).toBe('/code/attention'));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 60)); });
  nowSpy.mockRestore();
  expect(app.visitCalls.slice(visitsBefore).filter((call) => call.path.includes('/visits'))).toEqual([]);
  expect(app.requests.slice(requestsBefore).some((url) => url.pathname.includes('/visits'))).toBe(false);
  expect(app.writes).toEqual([]);
  expect(app.legacyReads).toEqual([]);
});

// S22 第 32 轮 M2-ENG-50：默认 /code 首轮能力查询 500/503 后解除等待态、给出只读提示且零写；恢复 200 后独立重进可完成合法访问。
it.each([500, 503] as const)('ends the default /code wait with a read-only notice when the first capability probe returns %s (M2-ENG-50)', async (status) => {
  let capabilityStatus: number = status;
  let capabilityCalls = 0;
  const app = setup(withPending([approval]), '/code');
  app.useVisitResponses((url) => {
    if (!url.pathname.endsWith('/visits/capability')) return undefined;
    capabilityCalls += 1;
    if (capabilityStatus !== 200) return error('INTERNAL_ERROR', capabilityStatus);
    return json(app.protocol({ manualRead: true, automaticRead: true, dataEpoch: S22_DATA_EPOCH,
      permissionGeneration: S22_PERMISSION_GENERATION, intake: S22_INTAKE, intakeExpiresAt: S22_INTAKE_EXPIRES }));
  });
  const notice = /暂时无法确认自动标读能力，本次打开不会自动标为已读/;
  expect((await screen.findAllByText(notice)).length).toBeGreaterThan(0);
  expect(await screen.findByText(/原审批卡的命令/)).toBeInTheDocument();
  expect(screen.queryByText('正在准备会话…')).toBeNull();
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 180)); });
  const settledCalls = capabilityCalls;
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 120)); });
  // 探测已结束且没有在途重试；本次访问零登记、零最终读态写。
  expect(capabilityCalls).toBe(settledCalls);
  expect(app.visitCalls.filter((call) => call.method === 'POST' && call.path.endsWith('/visits'))).toEqual([]);
  expect(app.visitCalls.filter((call) => call.path.endsWith('/visits/read'))).toEqual([]);
  expect(app.writes).toEqual([]);
  // 能力恢复 200 后独立重新进入：先按既有规则刷新下一次点击凭证，再次独立重进完成合法访问。
  capabilityStatus = 200;
  fireEvent.click(await screen.findByRole('button', { name: '重新进入会话' }));
  await waitFor(() => expect(capabilityCalls).toBeGreaterThan(settledCalls));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 80)); });
  expect(app.visitCalls.filter((call) => call.method === 'POST' && call.path.endsWith('/visits'))).toEqual([]);
  expect(app.writes).toEqual([]);
  fireEvent.click(await screen.findByRole('button', { name: '重新进入会话' }));
  await waitFor(() => expect(app.writes).toEqual([{ action: 'read', ids: [approval.id] }]));
  await waitFor(() => expect(app.visitCalls.some((call) => call.method === 'POST' && call.path.endsWith('/visits/close'))).toBe(true));
});
