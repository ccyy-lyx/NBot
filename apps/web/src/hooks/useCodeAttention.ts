/** 主人收件箱与同账号设备对账。所有页面、标读和写入都绑定当前账号及服务器版本。 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  attentionKCanonicalText, ErrorCode, type AttentionVisitKItem, type CodeAttentionEventDto,
  type CodeAttentionGroupDto, type CodeAttentionListDto,
} from '@nbot/shared';
import {
  ApiClientError, adoptPermissionGeneration, getApiBaseUrl, isCanonicalPermissionGeneration, sha256Hex,
  type AttentionPageResult, type AttentionVisitBatchAccept, type AttentionVisitCapability, type AttentionVisitDto,
  type AttentionVisitReadResult, type AttentionVisitStatus, type CodeAttentionSummary, type NBotApiClient,
} from '../lib/api';
import type { NotificationAttentionSnapshot } from '../lib/nativeBridge';
import {
  isAttentionWatermarkFresh,
  readCodeAttentionChange,
  type AttentionContextMetadata, type AttentionWatermarkEvidence, type AttentionWatermarkQuery,
  type WsListener, type WsStateListener,
} from '../lib/wsClient';

const sections = ['pending', 'recent', 'ignored'] as const;
export type AttentionSection = typeof sections[number];
type SectionPages = Record<AttentionSection, CodeAttentionListDto>;
type RequestIdentity = NonNullable<ReturnType<NBotApiClient['captureRequestIdentity']>>;
export type AttentionRenderedEntry = Readonly<{
  selected: CodeAttentionEventDto;
  revision: string;
  visibleRows: readonly CodeAttentionEventDto[];
}>;

/** S22：访问同步状态；对应原批、原范围或当前能力的明确中文状态。 */
export type AttentionVisitSyncState = 'idle' | 'pending' | 'accepted' | 'partial' | 'stale' | 'unknown' | 'closed';
/** S22 第 32 轮：closed 终态细分——有变更完成、零变更无需标记、未完成即关闭；供通知提示跟随真实结果。 */
export type AttentionVisitClosedReason = 'changed' | 'no-change' | 'incomplete';
export interface AttentionVisitSync {
  visitId: number;
  sessionId: string;
  state: AttentionVisitSyncState;
  message: string | null;
  /** S22 第 32 轮：服务端逐项结果确认的实际改读条数（仅 changed=true 计入）。 */
  changedCount?: number;
  /** S22 第 32 轮：closed 终态原因，区分确有更新、零变更与未完成关闭。 */
  closedReason?: AttentionVisitClosedReason;
}
/** S22：能力发现状态；区分未探测、实际探测在途、就绪、自动暂停、旧 Hub、升级拒绝、会话升级、网络失败、探测失败与无权。 */
export type AttentionCapabilityState =
  | 'unknown' | 'probing' | 'ready' | 'paused' | 'old-hub' | 'upgrade-required' | 'session-upgrade'
  | 'network-error' | 'failed' | 'denied';
export interface AttentionCapabilityView {
  state: AttentionCapabilityState;
  manualRead: boolean;
  automaticRead: boolean;
  message: string | null;
}

/** S22：点击时按实际显示页固定的一块已显示 K（一块只引用一张原页凭证）。 */
export type AttentionVisitKChunk = Readonly<{
  chunkNo: number;
  pageProof: string;
  items: readonly AttentionVisitKItem[];
  rowCount: number;
  ordinalStart: number;
  digest: string;
}>;

/** S22：浏览器事件处理器在任何 await 前同步冻结的点击证据；后续新水位/续期只供下一次点击。 */
export type AttentionVisitEvidence = Readonly<{
  entryId: string;
  entrySeq: string;
  dataEpoch: string;
  permissionGeneration: string;
  intake: string | null;
  intakeExpiresAt: string | null;
  /** S22 第 32 轮：点击前缓存 intake 不可用的原因（可用时为 null）：expired=曾取得但已过期；unavailable=尚未取得（未探测或探测失败）。 */
  intakeUnavailable: 'expired' | 'unavailable' | null;
  watermark: AttentionWatermarkEvidence;
  selectedIds: readonly string[];
  chunks: readonly AttentionVisitKChunk[];
  candidateDigest: string;
  candidateCount: number;
  candidateChunkCount: number;
  /** 点击前冻结的能力开关：自动/手动是否可用；缺有效 intake 时均为 false。 */
  manualRead: boolean;
  automaticRead: boolean;
}>;

/** S22：点击接收时同步冻结的输入（签名水位四字段、点击前有效 intake 与归属键）；通知等异步入口只消费原冻结输入。 */
export type AttentionClickInput = Readonly<{
  ownershipKey: string;
  dataEpoch: string;
  permissionGeneration: string;
  watermark: AttentionWatermarkEvidence;
  intake: string | null;
  intakeExpiresAt: string | null;
  /** S22 第 32 轮：点击前缓存 intake 不可用的原因（可用时为 null）；只读本地内存证据，不触发网络请求。 */
  intakeUnavailable: 'expired' | 'unavailable' | null;
  manualRead: boolean;
  automaticRead: boolean;
}>;

/** S22：通知直达时绑定的原卡显示门槛；普通入口为 null。 */
export type AttentionVisitSourceGate = 'workbench';

/** S22 第 31 轮：点击入口可绑定目标原卡与点击前冻结输入；clickInput 存在（含 null）时禁止回读实时水位。 */
export type AttentionBeginVisitOptions = Readonly<{
  selected?: CodeAttentionEventDto;
  sourceGate?: AttentionVisitSourceGate | null;
  clickInput?: AttentionClickInput | null;
}>;

export type AttentionVisit = Readonly<{
  id: number;
  ownerId: string;
  sessionId: string;
  identity: RequestIdentity;
  revision: string | null;
  knownIds: readonly string[];
  selected?: CodeAttentionEventDto;
  controller: AbortController;
  /** S22：新版协议点击冻结证据；缺证（无可信水位/上下文未就绪）时为 null，不发起访问、保持逐来源继续提醒。 */
  evidence?: AttentionVisitEvidence | null;
  /** S22：通知直达时绑定的原卡显示门槛；普通入口为 null。 */
  sourceGate?: AttentionVisitSourceGate | null;
}>;

/** 一次页面响应连同其页面凭证；用于点击时把实际显示行绑定回原页。 */
type PageProofRecord = {
  items: CodeAttentionEventDto[];
  pageProof: string | null;
  pageProofExpiresAt: string | null;
  revision: string;
};
type ScopePageProofs = {
  pending: PageProofRecord[];
  recent: PageProofRecord[];
  ignored: PageProofRecord[];
  groups: Record<string, PageProofRecord[]>;
};
type CachedCapability = AttentionVisitCapability & { binding: string };
type UnknownWriteAction = 'read' | 'ignore' | 'unignore' | 'quiet';
/** 未知写回执保存原事项、动作、原请求归属与预期终态，仅显式核对入口可据此解除阻挡。 */
export type AttentionUnknownWrite = Readonly<{
  id: string;
  /** 全局单调不变的操作标识；跨权限代只按原 operationId 延续同一未确认意图。 */
  operationId: string;
  action: UnknownWriteAction;
  origin: RequestIdentity;
  expectedState: Readonly<{ readAt?: true; ignoredAt?: boolean; quiet?: boolean }>;
  dataEpoch: string | null;
  permissionGeneration: string | null;
  message: string;
}>;

/** 稳定归属键的完整 8 字段；缺任一字段或任一变化都不得继承未确认写。 */
export type AttentionOwnershipParts = Readonly<{
  apiBase: string | null | undefined;
  serviceGeneration: number | null | undefined;
  loginInstanceId: string | null | undefined;
  authGeneration: number | null | undefined;
  userId: string | null | undefined;
  role: string | null | undefined;
  sid: string | null | undefined;
  dataEpoch: string | null | undefined;
}>;

type AttentionOwnership = Readonly<{
  apiBase: string;
  serviceGeneration: number;
  loginInstanceId: string;
  authGeneration: number;
  userId: string;
  role: 'owner' | 'family';
  sid: string;
  dataEpoch: string;
}>;

function normalizeAttentionOwnership(parts: AttentionOwnershipParts): AttentionOwnership | null {
  const { apiBase, serviceGeneration, loginInstanceId, authGeneration, userId, role, sid, dataEpoch } = parts;
  if (typeof apiBase !== 'string') return null;
  if (typeof serviceGeneration !== 'number' || !Number.isInteger(serviceGeneration) || serviceGeneration < 0) return null;
  if (typeof loginInstanceId !== 'string' || !loginInstanceId.trim()) return null;
  if (typeof authGeneration !== 'number' || !Number.isInteger(authGeneration) || authGeneration < 0) return null;
  if (typeof userId !== 'string' || !userId.trim()) return null;
  if (role !== 'owner' && role !== 'family') return null;
  if (typeof sid !== 'string' || !sid.trim()) return null;
  if (typeof dataEpoch !== 'string' || !dataEpoch.trim()) return null;
  return { apiBase, serviceGeneration, loginInstanceId, authGeneration, userId, role, sid, dataEpoch };
}

export function buildAttentionOwnershipKey(parts: AttentionOwnershipParts): string | null {
  const identity = normalizeAttentionOwnership(parts);
  if (!identity) return null;
  return JSON.stringify([
    identity.apiBase, identity.serviceGeneration, identity.loginInstanceId, identity.authGeneration,
    identity.userId, identity.role, identity.sid, identity.dataEpoch,
  ]);
}

export function parseAttentionOwnershipKey(key: string | null | undefined): AttentionOwnership | null {
  if (typeof key !== 'string' || !key) return null;
  try {
    const parsed: unknown = JSON.parse(key);
    if (!Array.isArray(parsed) || parsed.length !== 8) return null;
    const [apiBase, serviceGeneration, loginInstanceId, authGeneration, userId, role, sid, dataEpoch] = parsed;
    const identity = normalizeAttentionOwnership({
      apiBase: typeof apiBase === 'string' ? apiBase : undefined,
      serviceGeneration: typeof serviceGeneration === 'number' ? serviceGeneration : undefined,
      loginInstanceId: typeof loginInstanceId === 'string' ? loginInstanceId : undefined,
      authGeneration: typeof authGeneration === 'number' ? authGeneration : undefined,
      userId: typeof userId === 'string' ? userId : undefined,
      role: typeof role === 'string' ? role : undefined,
      sid: typeof sid === 'string' ? sid : undefined,
      dataEpoch: typeof dataEpoch === 'string' ? dataEpoch : undefined,
    });
    if (!identity) return null;
    const canonical = buildAttentionOwnershipKey(identity);
    return canonical === key ? identity : null;
  } catch {
    return null;
  }
}

type VerificationOutcome = 'effective' | 'not_effective' | 'unknown';
type VerificationRecord = {
  operationId: string;
  promise: Promise<VerificationOutcome>;
  completion: Promise<void> | null;
};
type PendingOperationRecord = Readonly<{
  intent: AttentionUnknownWrite;
  scopeKey: string;
  ownershipKey: string | null;
  permissionGeneration: string | null;
  phase: 'inflight' | 'unconfirmed';
}>;
let attentionOperationSequence = 0;
const nextOperationId = () => `attention-op-${++attentionOperationSequence}`;
const busyLabelForUnknown = (unknown: AttentionUnknownWrite) => unknown.action === 'quiet' ? 'quiet' : unknown.id;

type Snapshot = {
  summary: CodeAttentionSummary | null;
  pages: SectionPages | null;
  groups: Record<string, CodeAttentionGroupDto>;
  loading: boolean;
  busy: string | null;
  error: string | null;
  denied: boolean;
  preparation: 'pending' | 'ready' | 'failed';
  visitWarning: { visitId: number; sessionId: string; message: string } | null;
  /** S22：当前访问的同步状态（accepted/pending/partial/stale/unknown/closed）。 */
  visitSync: AttentionVisitSync | null;
  /** S22：能力发现状态（手动可用/自动暂停/旧 Hub/升级/网络/无权）。 */
  capability: AttentionCapabilityView;
  /** 写回执丢失后只读核对仍未确认：后台刷新绝不解除，仅用户显式核对确认生效后清除。 */
  unknownWrite: AttentionUnknownWrite | null;
};

const initialCapability: AttentionCapabilityView = {
  state: 'unknown', manualRead: false, automaticRead: false, message: null,
};
const emptySnapshot: Snapshot = {
  summary: null, pages: null, groups: {}, loading: false, busy: null, error: null, denied: false,
  preparation: 'pending', visitWarning: null, visitSync: null, capability: initialCapability, unknownWrite: null,
};
const listError = '暂时无法读取收件箱，请重试。';
const staleCursorCode = 'ATTENTION_CURSOR_STALE';
const unconfirmedWriteMessage = '操作结果未确认，请先刷新核对。';
const confirmedWriteMessage = '操作结果已确认，页面已同步';
const missingPermissionMaterialsMessage = '当前权限信息尚未就绪，请先刷新后再操作。';
// S22：新版协议明确中文状态文案；断网/无权绝不画成需升级。
const upgradeMessage = '请更新 NBot，或打开同一服务地址的新版网页标读';
const sessionUpgradeMessage = '登录状态需要升级，请刷新页面或重新登录后继续';
const autoPausedMessage = '自动标读暂时暂停，可在收件箱手动标读';
const visitPartialMessage = '部分事项未能标为已读或确认状态，请打开收件箱查看，或重新进入会话重试。';
const visitStaleMessage = '本次打开依据已失效，请重新进入会话后重试。';
const visitUnknownMessage = '有事项的已读状态尚未确认，请打开收件箱查看，或重新进入会话重试。';
const visitNetworkMessage = '网络不太顺畅，请稍后再试';
const visitClosedMessage = '本次打开已结束，未完成的批次已取消。';
// S22 第 31 轮：intake 提前到期安全余量与未确认写阻挡期访问提示。
const INTAKE_SAFETY_MARGIN_MS = 5_000;
const visitIntakeExpiredMessage = '访问凭证已过期，本次打开不会自动标为已读，请重新进入会话后重试。';
// S22 第 32 轮：首轮能力探测失败（如 5xx）或尚未取得凭证时的明确只读提示，不伪造能力通过。
const visitCapabilityUnavailableMessage = '暂时无法确认自动标读能力，本次打开不会自动标为已读，请稍后重新进入会话重试。';
const visitBlockedByUnknownWriteMessage = '上一笔修改结果尚未确认，本次打开不会自动标为已读；请先在收件箱刷新核对。';
const attentionReadClientUpgradeCode = 'ATTENTION_READ_CLIENT_UPGRADE';
const attentionSessionUpgradeCode = 'ATTENTION_SESSION_UPGRADE';
const visitErrorCodes = {
  INTAKE_INVALID: 'ATTENTION_VISIT_INTAKE_INVALID',
  WATERMARK_INVALID: 'ATTENTION_VISIT_WATERMARK_INVALID',
  CONTEXT_STALE: 'ATTENTION_VISIT_CONTEXT_STALE',
  VISIT_SUPERSEDED: 'ATTENTION_VISIT_SUPERSEDED',
  VISIT_CLOSED: 'ATTENTION_VISIT_CLOSED',
  PAGE_PROOF_INVALID: 'ATTENTION_VISIT_PAGE_PROOF_INVALID',
  K_MISMATCH: 'ATTENTION_VISIT_K_MISMATCH',
  VISIT_NOT_SEALED: 'ATTENTION_VISIT_NOT_SEALED',
  BATCH_CONFLICT: 'ATTENTION_VISIT_BATCH_CONFLICT',
  PERMIT_INVALID: 'ATTENTION_VISIT_PERMIT_INVALID',
  SELECTION_INVALID: 'ATTENTION_VISIT_SELECTION_INVALID',
} as const;
const stale = (error: unknown) => error instanceof ApiClientError && error.status === 409 && error.code === staleCursorCode;
const epochStale = (error: unknown) => error instanceof ApiClientError && error.status === 409 && error.code === 'ATTENTION_DATA_EPOCH_STALE';
const permissionStale = (error: unknown) => error instanceof ApiClientError && error.status === 409 && error.code === 'ATTENTION_PERMISSION_GENERATION_STALE';
const unknownWriteResult = (error: unknown) => error instanceof ApiClientError &&
  (error.outcomeUnknown || (error.status === 0 && error.code !== 'SERVICE_CHANGED'));
const settled = (error: unknown) => error instanceof ApiClientError && error.status === 409 && error.code === ErrorCode.ALREADY_RESOLVED;
const missing = (error: unknown) => error instanceof ApiClientError && error.status === 404;

/** S22：随机导航流标识；优先 Web Crypto，缺失时退回不用于安全的本地随机形态。 */
function createVisitEntryId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') crypto.getRandomValues(bytes);
  else for (let index = 0; index < bytes.length; index += 1) bytes[index] = Math.floor(Math.random() * 256);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** S22：在已接收页面凭证记录中定位实际显示行所在原页；找不到或无凭证的行不入 K。 */
function findPageProofRecord(proofs: ScopePageProofs, row: CodeAttentionEventDto): { record: PageProofRecord; index: number } | null {
  for (const view of sections) {
    for (const record of proofs[view]) {
      const index = record.items.findIndex((item) => item.id === row.id);
      if (index >= 0) return { record, index };
    }
  }
  for (const records of Object.values(proofs.groups)) {
    for (const record of records) {
      const index = record.items.findIndex((item) => item.id === row.id);
      if (index >= 0) return { record, index };
    }
  }
  return null;
}

/**
 * S22：按实际显示次序把未读非忽略行组织为 K 分块；每块只引用一张已显示页的原始凭证，
 * 行只携带 kind/sourceId/sourceEventId/ordinal 最小身份，不传 bornRev、资格或排序键。
 * 传入 sessionId 时只收本次访问会话的行：原来源属于其他会话的一律不入本次范围（服务端按会话核对并拒绝跨会话 K）。
 */
export function buildAttentionVisitK(
  visibleRows: readonly CodeAttentionEventDto[],
  proofs: ScopePageProofs,
  sessionId?: string,
): { chunks: AttentionVisitKChunk[]; candidateDigest: string; candidateCount: number; candidateChunkCount: number } {
  const seen = new Set<string>();
  const runs: Array<{ record: PageProofRecord; rows: Array<{ row: CodeAttentionEventDto; index: number }> }> = [];
  for (const row of visibleRows) {
    if (row.readAt || row.ignoredAt || seen.has(row.id)) continue;
    if (sessionId !== undefined && row.sessionId !== sessionId) continue;
    const found = findPageProofRecord(proofs, row);
    if (!found || !found.record.pageProof) continue;
    seen.add(row.id);
    const last = runs[runs.length - 1];
    if (last && last.record === found.record) last.rows.push({ row, index: found.index });
    else runs.push({ record: found.record, rows: [{ row, index: found.index }] });
  }
  const chunks: AttentionVisitKChunk[] = [];
  let ordinal = 0;
  for (const run of runs) {
    // 同一页内按原页显示次序排列，保证服务端按原页凭证顺序核对为子序列。
    const sorted = [...run.rows].sort((left, right) => left.index - right.index);
    const items: AttentionVisitKItem[] = sorted.map(({ row }) => ({
      kind: row.kind,
      sourceId: row.sourceId ?? null,
      sourceEventId: row.id,
      ordinal: ordinal++,
    }));
    if (!items.length) continue;
    chunks.push({
      chunkNo: chunks.length + 1,
      pageProof: run.record.pageProof as string,
      items,
      rowCount: items.length,
      ordinalStart: items[0]!.ordinal,
      digest: sha256Hex(attentionKCanonicalText(items)),
    });
  }
  const allItems = chunks.flatMap((chunk) => chunk.items);
  return {
    chunks,
    candidateDigest: sha256Hex(attentionKCanonicalText(allItems)),
    candidateCount: allItems.length,
    candidateChunkCount: chunks.length,
  };
}

/** 从收件箱响应或实时帧读取可选的协议上下文，用于拒绝旧代响应进入新代。 */
function extractAttentionContext(value: unknown): AttentionContextMetadata {
  if (!value || typeof value !== 'object') return {};
  const record = value as Record<string, unknown>;
  const meta: AttentionContextMetadata = {};
  if (typeof record.sid === 'string' && record.sid) meta.sid = record.sid;
  if (typeof record.dataEpoch === 'string' && record.dataEpoch) meta.dataEpoch = record.dataEpoch;
  if (typeof record.permissionGeneration === 'string' && record.permissionGeneration) {
    meta.permissionGeneration = record.permissionGeneration;
  }
  return meta;
}

type AttentionContextComparison = 'none' | 'changed' | 'stale';

/** 比较响应/帧携带的上下文与当前缓存键；错代旧帧直接丢弃，权限代只接受单调递增。 */
function compareAttentionContext(
  meta: AttentionContextMetadata,
  current: AttentionContextMetadata | undefined,
  source: 'response' | 'frame',
): AttentionContextComparison {
  if (!current) return 'none';
  if (meta.sid) {
    if (current.sid && meta.sid !== current.sid) return 'stale';
    if (!current.sid) return 'changed';
  }
  if (meta.dataEpoch) {
    if (!current.dataEpoch) return 'changed';
    if (meta.dataEpoch !== current.dataEpoch) return source === 'frame' ? 'stale' : 'changed';
  }
  if (meta.permissionGeneration) {
    if (!current.permissionGeneration) return 'changed';
    if (meta.permissionGeneration !== current.permissionGeneration) {
      let currentGeneration: bigint | null = null;
      let nextGeneration: bigint | null = null;
      try {
        currentGeneration = BigInt(current.permissionGeneration);
        nextGeneration = BigInt(meta.permissionGeneration);
      } catch {
        currentGeneration = null;
        nextGeneration = null;
      }
      if (currentGeneration === null || nextGeneration === null || nextGeneration <= currentGeneration) return 'stale';
      return 'changed';
    }
  }
  return 'none';
}

function createScope(
  contextKey: string,
  dataEpoch: string | null = null,
  ownershipKey: string | null = null,
  permissionGeneration: string | null = null,
  ownerId: string | null = null,
  authGeneration = 0,
  api: NBotApiClient,
) {
  return {
    contextKey, ownershipKey, permissionGeneration, ownerId, authGeneration, api,
    snapshot: emptySnapshot, controller: new AbortController(), revision: 0n, request: 0, open: false,
    dataEpoch, readWarning: null as string | null, visitSequence: 0, visit: null as AttentionVisit | null,
    activatedVisit: null as number | null, activeWrite: null as AttentionUnknownWrite | null,
    verification: null as VerificationRecord | null, contextChangePending: false,
    // S22：页面凭证记录、能力缓存、同绑定单飞能力探测、访问序号与当前服务端访问号（仅本上下文有效）。
    pageProofs: { pending: [], recent: [], ignored: [], groups: {} } as ScopePageProofs,
    capability: null as CachedCapability | null,
    capabilityFlight: null as { binding: string; promise: Promise<void> } | null,
    visitSync: null as AttentionVisitSync | null,
    visitEntrySeq: 0n,
    visitServer: null as { clientVisitId: number; visitId: string; entrySeq: string; identity: RequestIdentity } | null,
  };
}

interface Options {
  api: NBotApiClient;
  ownerId: string | null;
  authGeneration: number;
  open: boolean;
  /** 服务地址/账号/登录代/权限代/数据代共同形成的换代键；变化时同步清请求、列表和访问。 */
  contextKey?: string;
  /** 独立稳定归属键（apiBase/serviceGeneration/loginInstanceId/authGeneration/user.id/role/sid/dataEpoch）；缺任一项禁止继承。 */
  ownershipKey?: string | null;
  attentionContext?: AttentionContextMetadata;
  /** 显式协议模式：new 时缺任一写材料都阻断且绝不回退旧端点；未传才按已证新版身份推断。 */
  protocolMode?: 'new' | 'legacy';
  onObserveAttentionContext?: (meta: AttentionContextMetadata, source: 'response' | 'frame') => void;
  /** S22：按当前登录完整绑定同步读取点击前最近一次收到的签名水位证据；缺证返回 null。 */
  getClickWatermark?: (query: AttentionWatermarkQuery) => AttentionWatermarkEvidence | null;
  subscribeWs: (listener: WsListener) => () => void;
  subscribeWsState: (listener: WsStateListener) => () => void;
  onDenied: () => void;
  onSessionUnavailable: (sessionId: string) => void;
}

export function useCodeAttention({ api, ownerId, authGeneration, open, contextKey, ownershipKey, attentionContext,
  protocolMode, onObserveAttentionContext, getClickWatermark, subscribeWs, subscribeWsState, onDenied }: Options) {
  const scopeKey = contextKey ?? `${ownerId ?? ''}:${authGeneration}`;
  const parsedOwnership = parseAttentionOwnershipKey(ownershipKey);
  const validOwnershipKey = parsedOwnership && ownerId && parsedOwnership.userId === ownerId &&
    parsedOwnership.role === 'owner' && parsedOwnership.authGeneration === authGeneration
    ? ownershipKey ?? null : null;
  const scope = useMemo(
    () => createScope(scopeKey, attentionContext?.dataEpoch ?? null, validOwnershipKey,
      attentionContext?.permissionGeneration ?? null, ownerId, authGeneration, api),
    [api, scopeKey, attentionContext?.dataEpoch, attentionContext?.permissionGeneration,
      validOwnershipKey, ownerId, authGeneration]
  );
  const scopeRef = useRef(scope);
  const contextRef = useRef(attentionContext);
  contextRef.current = attentionContext;
  const pendingOperationRef = useRef<PendingOperationRecord | null>(null);
  if (scopeRef.current !== scope) {
    const previousScope = scopeRef.current;
    const pending = pendingOperationRef.current;
    const oldPermission = previousScope.permissionGeneration;
    const nextPermission = scope.permissionGeneration;
    const canMigrate = Boolean(
      pending && validOwnershipKey && parsedOwnership &&
      previousScope.ownershipKey === validOwnershipKey && previousScope.api === api &&
      previousScope.ownerId === ownerId && previousScope.authGeneration === authGeneration &&
      previousScope.contextKey !== scope.contextKey &&
      pending.scopeKey === previousScope.contextKey && pending.ownershipKey === validOwnershipKey &&
      pending.permissionGeneration === oldPermission &&
      isCanonicalPermissionGeneration(oldPermission) && isCanonicalPermissionGeneration(nextPermission) &&
      adoptPermissionGeneration(oldPermission, nextPermission) === nextPermission
    );
    if (canMigrate && pending) {
      // 仅 permissionGeneration 规范单调递增时，把唯一待确认/在途意图转为新作用域的未确认阻挡；列表/水位/权限不继承。
      const migrated: AttentionUnknownWrite = { ...pending.intent, message: unconfirmedWriteMessage };
      scope.snapshot = {
        ...emptySnapshot, unknownWrite: migrated, busy: busyLabelForUnknown(migrated), error: unconfirmedWriteMessage,
      };
      scope.activeWrite = null;
      pendingOperationRef.current = {
        ...pending, intent: migrated, scopeKey, ownershipKey: validOwnershipKey,
        permissionGeneration: nextPermission, phase: 'unconfirmed',
      };
    } else {
      // 换号、退出、失权、切服、同号新登录、角色/sid/dataEpoch 变化或权限代非规范/非递增：彻底清退旧状态。
      pendingOperationRef.current = null;
    }
    const previousVisit = previousScope.visit;
    const previousServerVisit = previousScope.visitServer;
    previousScope.activeWrite = null;
    previousScope.verification = null;
    previousScope.contextChangePending = false;
    previousScope.visit = null;
    previousScope.visitServer = null;
    previousScope.readWarning = null;
    previousScope.pageProofs = { pending: [], recent: [], ignored: [], groups: {} };
    previousScope.capability = null;
    previousScope.capabilityFlight = null;
    previousScope.snapshot = {
      ...previousScope.snapshot, summary: null, pages: null, groups: {}, busy: null,
      unknownWrite: null, error: null, loading: false, visitWarning: null, visitSync: null,
    };
    if (!previousScope.controller.signal.aborted) previousScope.controller.abort();
    if (previousVisit && !previousVisit.controller.signal.aborted) previousVisit.controller.abort();
    // 换代/切走时尽力关闭原访问（仅原登录仍有效时发出）；旧代访问由服务端按代际清理。
    if (previousServerVisit && api.isRequestIdentityCurrent(previousServerVisit.identity)) {
      void api.closeAttentionVisit({ visitId: previousServerVisit.visitId, entrySeq: previousServerVisit.entrySeq },
        undefined, previousServerVisit.identity).catch(() => undefined);
    }
    scopeRef.current = scope;
  } else {
    scopeRef.current = scope;
  }
  // 显式新版模式优先；未传时仅当 sid/dataEpoch/permissionGeneration 三项全无才保留旧兼容夹具分支。
  const newProtocol = protocolMode === 'new' || (protocolMode !== 'legacy' && Boolean(
    attentionContext?.sid || attentionContext?.dataEpoch || attentionContext?.permissionGeneration ||
    scope.dataEpoch || contextRef.current?.sid || contextRef.current?.dataEpoch || contextRef.current?.permissionGeneration
  ));
  const [rendered, setRendered] = useState({ scope, snapshot: emptySnapshot });
  const snapshot = rendered.scope === scope ? rendered.snapshot : scope.snapshot;

  /** S22 第 31 轮：未确认写阻挡统一判定——访问登记、自动标读与最终提交共用，阻挡期零新增 /visits* 与业务写。 */
  const isUnknownWriteBlocked = useCallback(() => Boolean(scope.snapshot.unknownWrite) ||
    (pendingOperationRef.current?.scopeKey === scope.contextKey && pendingOperationRef.current.phase === 'unconfirmed'), [scope]);
  /** S22 第 31 轮：intake 到期时间在安全余量内仍有效（提前淘汰过期缓存）。 */
  const intakeDeadlineFresh = useCallback((expiresAt: string | null | undefined, nowMs = Date.now()): boolean => {
    if (!expiresAt) return false;
    const deadline = Date.parse(expiresAt);
    return Number.isFinite(deadline) && deadline - INTAKE_SAFETY_MARGIN_MS > nowMs;
  }, []);
  /** S22 第 31 轮：能力缓存须同绑定且 intake 在安全余量内仍有效，过期即视为缺失并重新探测。 */
  const intakeStillValid = useCallback((
    capability: CachedCapability | null,
    binding: string | null,
    nowMs = Date.now(),
  ): capability is CachedCapability => {
    if (!capability || !binding || capability.binding !== binding) return false;
    return intakeDeadlineFresh(capability.intakeExpiresAt, nowMs);
  }, [intakeDeadlineFresh]);

  /** 响应携带新上下文时交给上层换代；旧代响应或同批不一致响应直接丢弃。 */
  const responseChangedContext = useCallback((responses: unknown[]): boolean => {
    const meta: AttentionContextMetadata = {};
    for (const response of responses) {
      const next = extractAttentionContext(response);
      for (const key of ['sid', 'dataEpoch', 'permissionGeneration'] as const) {
        const value = next[key];
        if (!value) continue;
        if (meta[key] && meta[key] !== value) return true;
        meta[key] = value;
      }
    }
    if (!Object.keys(meta).length) return false;
    const comparison = compareAttentionContext(meta, contextRef.current, 'response');
    if (comparison === 'stale') return true;
    if (comparison === 'changed') {
      if (onObserveAttentionContext) {
        scope.contextChangePending = true;
        onObserveAttentionContext(meta, 'response');
      }
      return Boolean(onObserveAttentionContext);
    }
    // 当前呈现快照已证的原数据代：忽略/撤销从这里冻结并随请求及续期补送保持原值。
    if (meta.dataEpoch) scope.dataEpoch = meta.dataEpoch;
    return false;
  }, [onObserveAttentionContext, scope]);

  const publish = useCallback((patch: Partial<Snapshot>) => {
    scope.snapshot = { ...scope.snapshot, ...patch };
    setRendered({ scope, snapshot: scope.snapshot });
  }, [scope]);

  const handleFailure = useCallback((error: unknown, text: string | null) => {
    if (error instanceof ApiClientError && error.status === 403) {
      // 清空快照并取消所有本账号在途请求，避免迟到响应恢复主人数据。
      if (pendingOperationRef.current?.scopeKey === scope.contextKey) pendingOperationRef.current = null;
      scope.activeWrite = null;
      scope.verification = null;
      scope.controller.abort();
      scope.visit?.controller.abort();
      onDenied();
      publish({ ...emptySnapshot, denied: true, preparation: 'failed' });
    } else if (text) {
      publish({ error: text });
    }
  }, [publish, scope, onDenied]);

  /** S22：当前上下文的能力缓存绑定键；服务/登录/权限代/数据代任一变化即失配。 */
  const capabilityBinding = useCallback((): string | null => {
    const pg = contextRef.current?.permissionGeneration ?? scope.permissionGeneration;
    if (!validOwnershipKey || !isCanonicalPermissionGeneration(pg)) return null;
    return `${validOwnershipKey}|${pg}`;
  }, [validOwnershipKey, scope]);

  /** S22：校验能力响应并缓存；返回 null 表示响应缺新契约字段（按旧 Hub 处理，不回退旧 read）。 */
  const acceptCapability = useCallback((raw: AttentionVisitCapability, binding: string): CachedCapability | null => {
    if (!raw || typeof raw !== 'object') return null;
    const { manualRead, automaticRead, intake, intakeExpiresAt, dataEpoch, permissionGeneration } = raw;
    if (typeof manualRead !== 'boolean' || typeof automaticRead !== 'boolean') return null;
    if (typeof intake !== 'string' || intake.length < 32 || intake.length > 4096) return null;
    if (typeof intakeExpiresAt !== 'string' || !intakeExpiresAt) return null;
    if (typeof dataEpoch !== 'string' || !dataEpoch || typeof permissionGeneration !== 'string' ||
        !isCanonicalPermissionGeneration(permissionGeneration)) return null;
    const ownership = parseAttentionOwnershipKey(validOwnershipKey);
    const currentPg = contextRef.current?.permissionGeneration ?? scope.permissionGeneration;
    // 响应代与当前已证上下文不一致时丢弃，由换代后的新作用域重新取得能力。
    if (ownership && dataEpoch !== ownership.dataEpoch) return null;
    if (permissionGeneration !== currentPg) return null;
    const capability: CachedCapability = {
      manualRead, automaticRead, intake, intakeExpiresAt, dataEpoch, permissionGeneration, binding,
      ...(raw.watermark ? { watermark: raw.watermark } : {}),
      ...(raw.watermarkSignature ? { watermarkSignature: raw.watermarkSignature } : {}),
      ...(raw.watermarkSnapshotAt ? { watermarkSnapshotAt: raw.watermarkSnapshotAt } : {}),
      ...(raw.watermarkValidUntil ? { watermarkValidUntil: raw.watermarkValidUntil } : {}),
    };
    scope.capability = capability;
    publish({
      capability: {
        state: automaticRead ? 'ready' : 'paused',
        manualRead,
        automaticRead,
        message: automaticRead ? null : autoPausedMessage,
      },
    });
    return capability;
  }, [publish, scope, validOwnershipKey]);

  /** S22：把能力探测失败映射为明确状态；断网/无权绝不画成需升级。 */
  const markCapabilityFailure = useCallback((error: unknown, text?: string | null) => {
    if (error instanceof ApiClientError) {
      if (error.status === 403) return; // 由调用方 handleFailure 清空并置无权
      if (error.status === 422 && error.code === attentionSessionUpgradeCode) {
        publish({ capability: { state: 'session-upgrade', manualRead: false, automaticRead: false, message: sessionUpgradeMessage } });
        return;
      }
      if (error.status === 422 && error.code === attentionReadClientUpgradeCode) {
        publish({ capability: { state: 'upgrade-required', manualRead: false, automaticRead: false, message: upgradeMessage } });
        return;
      }
      if (error.status === 404 || error.status === 405) {
        publish({ capability: { state: 'old-hub', manualRead: false, automaticRead: false, message: upgradeMessage } });
        return;
      }
      if (error.status === 0 && error.code === 'SERVICE_CHANGED') return; // 切服由上层换代，旧作用域不再发布状态
      if (error.status === 0) {
        publish({ capability: { state: 'network-error', manualRead: false, automaticRead: false, message: visitNetworkMessage } });
        return;
      }
    }
    if (text) publish({ error: text });
    // S22 第 32 轮：5xx 等未归类失败必须结束本次准备并进入明确失败态，绝不把探测留在未决等待或伪造能力通过。
    publish({ capability: { state: 'failed', manualRead: false, automaticRead: false, message: visitCapabilityUnavailableMessage } });
  }, [publish]);

  /**
   * S22 第 31 轮：同绑定单飞能力探测——后台刷新、点击前准备与到期淘汰共用一条在途请求。
   * S22 第 32 轮：真正发出请求前进入 probing，失败（含 5xx）结束在途并给出只读失败态；
   * 成功后写入缓存，失败按既有状态映射，绝不画成需升级或回退旧写。
   */
  const ensureCapability = useCallback((identity: RequestIdentity): Promise<void> => {
    if (!newProtocol || !validOwnershipKey) return Promise.resolve();
    const binding = capabilityBinding();
    if (!binding) return Promise.resolve();
    if (intakeStillValid(scope.capability, binding)) return Promise.resolve();
    const existing = scope.capabilityFlight;
    if (existing && existing.binding === binding) return existing.promise;
    const signal = scope.controller.signal;
    if (signal.aborted) return Promise.resolve();
    let flight: { binding: string; promise: Promise<void> } | null = null;
    const promise = (async () => {
      try {
        const raw = await api.getAttentionVisitCapability(signal, identity);
        if (signal.aborted || scopeRef.current !== scope || !api.isRequestIdentityCurrent(identity)) return;
        if (capabilityBinding() !== binding) return;
        const accepted = acceptCapability(raw, binding);
        if (!accepted) {
          publish({ capability: { state: 'old-hub', manualRead: false, automaticRead: false, message: upgradeMessage } });
        }
      } catch (error) {
        if (signal.aborted || scopeRef.current !== scope || !api.isRequestIdentityCurrent(identity)) return;
        if (error instanceof ApiClientError && error.status === 403) handleFailure(error, null);
        else markCapabilityFailure(error);
      } finally {
        if (flight !== null && scope.capabilityFlight === flight) scope.capabilityFlight = null;
      }
    })();
    flight = { binding, promise };
    scope.capabilityFlight = flight;
    // 实际探测在途：默认会话门槛只在此时等待；未探测（unknown）与已失败（failed）由各自状态处理。
    publish({ capability: { state: 'probing', manualRead: false, automaticRead: false, message: null } });
    return promise;
  }, [api, acceptCapability, capabilityBinding, handleFailure, intakeStillValid, markCapabilityFailure, newProtocol, publish,
    scope, validOwnershipKey]);

  /** S22：已有同上下文签名水位证据时探测访问能力（intake/手动与自动开关）；缺证、旧夹具或未确认写阻挡期不探测。 */
  const maybeFetchCapability = useCallback((identity: RequestIdentity) => {
    if (!newProtocol || !getClickWatermark || !validOwnershipKey) return;
    if (isUnknownWriteBlocked()) return;
    const ownership = parseAttentionOwnershipKey(validOwnershipKey);
    const pg = contextRef.current?.permissionGeneration ?? scope.permissionGeneration;
    if (!ownership || !isCanonicalPermissionGeneration(pg)) return;
    const watermark = getClickWatermark({ ...ownership, permissionGeneration: pg });
    if (!watermark) return;
    const binding = capabilityBinding();
    if (!binding || intakeStillValid(scope.capability, binding)) return null;
    return ensureCapability(identity);
  }, [capabilityBinding, ensureCapability, getClickWatermark, intakeStillValid, isUnknownWriteBlocked, newProtocol, scope,
    validOwnershipKey]);

  /** 后台/只读视图刷新：只更新列表与计数，绝不解除 unknownWrite、提示或 busy 阻挡。 */
  const refreshView = useCallback(async () => {
    const signal = scope.controller.signal;
    if (!ownerId || signal.aborted || scopeRef.current !== scope) return;
    const identity = api.captureRequestIdentity();
    if (!identity || identity.generation !== authGeneration) return;
    const request = ++scope.request;
    const includePages = scope.open;
    /** 后台/只读视图刷新保留既有未确认、访问告警与已确认提示，避免成功快照抹掉提示。 */
    const retainedViewError = () => scope.snapshot.unknownWrite?.message ?? scope.readWarning ??
      (scope.snapshot.error === confirmedWriteMessage ? confirmedWriteMessage : null);
    publish({ loading: includePages, error: retainedViewError() });

    try {
      // 计数和分区可能跨事务读到不同版本。重新对账一次，保证首屏来自同一版。
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const [countsPage, pages] = await Promise.all([
          api.getCodeAttentionCountsPage(signal, identity),
          includePages ? Promise.all(sections.map((view) => api.listCodeAttentionPage({ view }, signal, identity))) : null,
        ]);
        const summary = countsPage.data;
        if (signal.aborted || request !== scope.request || scopeRef.current !== scope || !api.isRequestIdentityCurrent(identity)) return;
        if (responseChangedContext([summary, ...(pages ?? []).map((page) => page.data)])) {
          if (scopeRef.current === scope) publish({ loading: false });
          return;
        }
        const revision = BigInt(summary.revision);
        const newest = (pages ?? []).reduce((latest, page) => {
          const pageRevision = BigInt(page.data.revision);
          return pageRevision > latest ? pageRevision : latest;
        }, revision);
        if (newest > scope.revision) scope.revision = newest;
        if (revision < scope.revision || pages?.some((page) => BigInt(page.data.revision) !== revision)) continue;
        scope.revision = revision;
        // S22 第 31 轮：在首屏/列表发布前先启动同绑定能力探测，使自动访问门槛先看到在途标记并等待落定；
        // 探测本身不阻塞发布，后续刷新与点击仍按各自规则处理过期凭证。
        maybeFetchCapability(identity);
        if (pages) {
          const [pending, recent, ignored] = pages;
          // S22：保存各分区首屏的页面凭证记录，供点击时把实际显示行绑定回原页。
          const record = (page: AttentionPageResult<CodeAttentionListDto>, view: AttentionSection): PageProofRecord => ({
            items: view === 'recent' ? page.data.recent.flatMap((group) => group.items) : page.data[view],
            pageProof: page.pageProof,
            pageProofExpiresAt: page.pageProofExpiresAt,
            revision: page.data.revision,
          });
          scope.pageProofs = {
            pending: [record(pending, 'pending')],
            recent: [record(recent, 'recent')],
            ignored: [record(ignored, 'ignored')],
            groups: {},
          };
          publish({ summary, pages: { pending: pending.data, recent: recent.data, ignored: ignored.data }, groups: {},
            loading: false, preparation: 'ready', error: retainedViewError() });
        } else {
          publish({ summary, loading: false, preparation: 'ready', error: retainedViewError() });
        }
        return;
      }
      publish({ error: retainedViewError() ?? listError, loading: false,
        preparation: scope.snapshot.summary ? 'ready' : 'failed' });
    } catch (error) {
      if (signal.aborted || !api.isRequestIdentityCurrent(identity)) return;
      if (error instanceof ApiClientError && error.status === 403) {
        handleFailure(error, null);
      } else if (request === scope.request && scopeRef.current === scope) {
        publish({ error: retainedViewError() ?? listError, loading: false,
          preparation: scope.snapshot.summary ? 'ready' : 'failed' });
      }
    }
  }, [api, ownerId, authGeneration, scope, publish, handleFailure, responseChangedContext, maybeFetchCapability]);

  useEffect(() => {
    if (!ownerId) return;
    const controller = new AbortController();
    scope.controller = controller;
    scope.revision = 0n;
    const retainedUnknown = scope.snapshot.unknownWrite;
    publish(retainedUnknown
      ? { ...emptySnapshot, unknownWrite: retainedUnknown, busy: busyLabelForUnknown(retainedUnknown),
          error: unconfirmedWriteMessage }
      : emptySnapshot);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      if (scope.controller.signal.aborted || timer !== undefined) return;
      timer = setTimeout(() => {
        timer = undefined;
        void refreshView();
      }, 40);
    };
    const stopEvents = subscribeWs((event) => {
      if (event.type === 'ws.connected') schedule();
      const change = readCodeAttentionChange(event);
      if (!change || scope.controller.signal.aborted || scopeRef.current !== scope) return;
      const meta: AttentionContextMetadata = {};
      if (change.dataEpoch) meta.dataEpoch = change.dataEpoch;
      if (change.permissionGeneration) meta.permissionGeneration = change.permissionGeneration;
      if (Object.keys(meta).length) {
        const comparison = compareAttentionContext(meta, contextRef.current, 'frame');
        if (comparison === 'stale') return;
        if (comparison === 'changed') {
          scope.contextChangePending = true;
          onObserveAttentionContext?.(meta, 'frame');
          return;
        }
      }
      // 版本号超过 JS 安全整数范围。失效帧先抬高水位，再合并短时间内的重拉。
      const revision = BigInt(change.revision);
      if (revision < scope.revision) return;
      scope.revision = revision;
      if (change.refetchAll && (!scope.snapshot.summary || BigInt(scope.snapshot.summary.revision) < revision)) {
        publish({ summary: null, pages: null, groups: {} });
      }
      schedule();
    });
    let reconnecting = false;
    const stopStates = subscribeWsState((state) => {
      if (state === 'offline' || state === 'connecting') reconnecting = true;
      else if (reconnecting) {
        reconnecting = false;
        schedule();
      }
    });
    const onVisibility = () => {
      if (document.visibilityState === 'visible') schedule();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      controller.abort();
      // StrictMode 会立即重建同一 effect；只在真正卸载后终止访问并关闭已登记的服务端访问。
      queueMicrotask(() => {
        if (scope.controller !== controller) return;
        const serverVisit = scope.visitServer;
        scope.visitServer = null;
        scope.visit?.controller.abort();
        if (serverVisit && scope.api.isRequestIdentityCurrent(serverVisit.identity)) {
          void scope.api.closeAttentionVisit({ visitId: serverVisit.visitId, entrySeq: serverVisit.entrySeq },
            undefined, serverVisit.identity).catch(() => undefined);
        }
      });
      clearTimeout(timer);
      stopEvents();
      stopStates();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [ownerId, scope, publish, refreshView, subscribeWs, subscribeWsState, onObserveAttentionContext]);

  useEffect(() => {
    scope.open = open;
    void refreshView();
  }, [scope, open, refreshView]);

  // 翻页只能追加到发请求的快照；游标失效时统一回到当前各分区首屏。
  const loadPage = async (view: AttentionSection) => {
    const { pages, busy, loading } = scope.snapshot;
    const page = pages?.[view];
    const signal = scope.controller.signal;
    const identity = api.captureRequestIdentity();
    if (!pages || !page?.nextCursor || busy || loading || signal.aborted || scopeRef.current !== scope ||
        !identity || identity.generation !== authGeneration) return;
    publish({ busy: view, error: null });
    try {
      const nextPage = await api.listCodeAttentionPage({ view, cursor: page.nextCursor }, signal, identity);
      const next = nextPage.data;
      if (signal.aborted || !api.isRequestIdentityCurrent(identity) || scopeRef.current !== scope) return;
      if (responseChangedContext([next])) return;
      if (scope.snapshot.pages !== pages) return;
      const revision = BigInt(next.revision);
      if (revision > scope.revision) scope.revision = revision;
      if (next.revision !== page.revision || revision < scope.revision) {
        await refreshView();
        return;
      }
      scope.pageProofs[view] = [...scope.pageProofs[view], {
        items: view === 'recent' ? next.recent.flatMap((group) => group.items) : next[view],
        pageProof: nextPage.pageProof,
        pageProofExpiresAt: nextPage.pageProofExpiresAt,
        revision: next.revision,
      }];
      publish({ pages: { ...pages, [view]: { ...next, [view]: [...page[view], ...next[view]] } } });
    } catch (error) {
      if (signal.aborted || !api.isRequestIdentityCurrent(identity) || scopeRef.current !== scope) return;
      if (stale(error)) await refreshView();
      else handleFailure(error, listError);
    } finally {
      if (!signal.aborted && api.isRequestIdentityCurrent(identity) && scopeRef.current === scope) publish({ busy: null });
    }
  };

  const loadGroup = async (id: string, more: boolean) => {
    const { pages, groups, busy, loading } = scope.snapshot;
    const group = groups[id] ?? pages?.recent.recent.find((item) => item.id === id);
    const revision = pages?.recent.revision;
    const signal = scope.controller.signal;
    const identity = api.captureRequestIdentity();
    if (!group || !revision || busy || loading || signal.aborted || scopeRef.current !== scope ||
        !identity || identity.generation !== authGeneration || (more && !group.cursor)) return;
    publish({ busy: id, error: null });
    try {
      const nextPage = await api.getCodeAttentionGroupPage(id,
        { revision, cursor: more ? group.cursor ?? undefined : undefined }, signal, identity);
      const next = nextPage.data;
      if (signal.aborted || !api.isRequestIdentityCurrent(identity) || scopeRef.current !== scope || scope.snapshot.pages !== pages) return;
      if (responseChangedContext([next])) return;
      if (BigInt(revision) < scope.revision) {
        await refreshView();
        return;
      }
      const record: PageProofRecord = {
        items: next.items, pageProof: nextPage.pageProof, pageProofExpiresAt: nextPage.pageProofExpiresAt, revision,
      };
      scope.pageProofs.groups[id] = more ? [...(scope.pageProofs.groups[id] ?? []), record] : [record];
      publish({ groups: { ...groups, [id]: { ...next, items: more ? [...group.items, ...next.items] : next.items } } });
    } catch (error) {
      if (signal.aborted || !api.isRequestIdentityCurrent(identity) || scopeRef.current !== scope) return;
      if (stale(error) || missing(error)) await refreshView();
      else handleFailure(error, listError);
    } finally {
      if (!signal.aborted && api.isRequestIdentityCurrent(identity) && scopeRef.current === scope) publish({ busy: null });
    }
  };

  /** 写结果未知时只读核对原事项当前权威状态：覆盖 pending/ignored/recent 及分组明细，不产生任何业务写。 */
  const verifyUnknownEventWrite = useCallback(async (
    unknown: AttentionUnknownWrite,
    verificationIdentity: RequestIdentity,
    signal: AbortSignal,
    stillCurrent: () => boolean,
  ): Promise<VerificationOutcome> => {
    const id = unknown.id;
    const action = unknown.action;
    if (action === 'quiet') return 'unknown';
    const isForbidden = (error: unknown) => error instanceof ApiClientError && error.status === 403;
    let observed: CodeAttentionEventDto | undefined;
    let sessionId: string | undefined;
    const pages = scope.snapshot.pages;
    if (pages) {
      const rows = [
        ...pages.pending.pending, ...pages.ignored.ignored,
        ...pages.recent.recent.flatMap((group) => group.items),
      ];
      sessionId = rows.find((item) => item.id === id)?.sessionId;
    }
    if (!sessionId) {
      for (const group of Object.values(scope.snapshot.groups)) {
        const hit = group.items.find((item) => item.id === id);
        if (hit) { sessionId = hit.sessionId; break; }
      }
    }
    const check = (item: CodeAttentionEventDto) => { if (item.id === id) observed = item; };
    let groupBudget = 100;
    const inspectGroup = async (group: CodeAttentionGroupDto, revision: string): Promise<'ok' | 'stop'> => {
      for (const item of group.items ?? []) check(item);
      if (observed) return 'ok';
      let cursor = group.cursor ?? undefined;
      let detailPage = !cursor && group.sourceCount > (group.items?.length ?? 0);
      const seen = new Set<string>();
      for (let guard = 0; guard < 20 && (cursor || detailPage); guard += 1) {
        if (groupBudget <= 0) return 'stop';
        groupBudget -= 1;
        let next: CodeAttentionGroupDto;
        try {
          next = await api.getCodeAttentionGroup(group.id, {
            revision, limit: 100,
            ...(cursor ? { cursor } : {}),
          }, signal, verificationIdentity);
        } catch (error) {
          if (isForbidden(error)) throw error;
          return 'stop';
        }
        if (!stillCurrent() || !api.isRequestIdentityCurrent(verificationIdentity)) return 'stop';
        if (responseChangedContext([next])) return 'stop';
        if (!stillCurrent() || !api.isRequestIdentityCurrent(verificationIdentity)) return 'stop';
        for (const item of next.items ?? []) check(item);
        if (observed) return 'ok';
        detailPage = false;
        const nextCursor = next.cursor ?? undefined;
        if (!nextCursor || seen.has(nextCursor)) break;
        seen.add(nextCursor);
        cursor = nextCursor;
      }
      return 'ok';
    };
    try {
      for (const view of ['pending', 'ignored', 'recent'] as const) {
        let cursor: string | undefined;
        const seen = new Set<string>();
        for (let pageIndex = 0; pageIndex < 100; pageIndex += 1) {
          let page: CodeAttentionListDto;
          try {
            page = await api.listCodeAttention({
              view, limit: 100,
              ...(sessionId ? { sessionId } : {}),
              ...(cursor ? { cursor } : {}),
            }, signal, verificationIdentity);
          } catch (error) {
            if (isForbidden(error)) throw error;
            return 'unknown';
          }
          if (!stillCurrent() || !api.isRequestIdentityCurrent(verificationIdentity)) return 'unknown';
          if (responseChangedContext([page])) return 'unknown';
          if (!stillCurrent() || !api.isRequestIdentityCurrent(verificationIdentity)) return 'unknown';
          for (const item of page.pending ?? []) check(item);
          for (const item of page.ignored ?? []) check(item);
          for (const group of page.recent ?? []) for (const item of group.items ?? []) check(item);
          if (observed) break;
          if (view === 'recent') {
            for (const group of page.recent ?? []) {
              const result = await inspectGroup(group, page.revision);
              if (observed) break;
              if (result === 'stop') return 'unknown';
            }
            if (observed) break;
          }
          const nextCursor = page.nextCursor ?? undefined;
          if (!nextCursor || seen.has(nextCursor)) break;
          seen.add(nextCursor);
          cursor = nextCursor;
        }
        if (observed) break;
      }
    } catch (error) {
      if (isForbidden(error)) throw error;
      return 'unknown';
    }
    if (!observed) return 'unknown';
    if (action === 'read') return observed.readAt ? 'effective' : 'not_effective';
    if (action === 'ignore') return observed.ignoredAt ? 'effective' : 'not_effective';
    return observed.ignoredAt ? 'not_effective' : 'effective';
  }, [api, responseChangedContext, scope]);

  const update = async (change: { quiet: boolean } | { id: string; action: 'read' | 'ignore' | 'unignore' }) => {
    const signal = scope.controller.signal;
    const identity = api.captureRequestIdentity();
    if (!ownerId || signal.aborted || scopeRef.current !== scope || scope.snapshot.busy || scope.snapshot.unknownWrite ||
        !identity || identity.generation !== authGeneration) return;
    // 新版模式：点击时冻结已呈现的数据代与权限代；缺任一必需材料时只读刷新并阻断，绝不回退旧写入口。
    const dataEpoch = scope.dataEpoch ?? contextRef.current?.dataEpoch ?? null;
    const permissionGeneration = contextRef.current?.permissionGeneration ?? null;
    const canonicalPermission = isCanonicalPermissionGeneration(permissionGeneration) ? permissionGeneration : null;
    if (newProtocol && !('quiet' in change) && (!canonicalPermission || !dataEpoch)) {
      publish({ error: missingPermissionMaterialsMessage });
      await refreshView();
      if (scopeRef.current === scope && !signal.aborted) publish({ error: missingPermissionMaterialsMessage });
      return;
    }
    const action: UnknownWriteAction = 'quiet' in change ? 'quiet' : change.action;
    const expectedState = 'quiet' in change
      ? { quiet: change.quiet }
      : change.action === 'read' ? { readAt: true as const } : { ignoredAt: change.action === 'ignore' };
    // 请求发送前同步登记不可变意图与全局单调 operationId；换代时据此延续阻挡，不能等回执。
    const operationId = nextOperationId();
    const intent: AttentionUnknownWrite = {
      id: 'quiet' in change ? 'quiet' : change.id,
      operationId,
      action,
      origin: identity,
      expectedState,
      dataEpoch,
      permissionGeneration: canonicalPermission,
      message: unconfirmedWriteMessage,
    };
    scope.activeWrite = intent;
    pendingOperationRef.current = {
      intent, scopeKey: scope.contextKey, ownershipKey: validOwnershipKey,
      permissionGeneration: scope.permissionGeneration, phase: 'inflight',
    };
    const busyLabel = busyLabelForUnknown(intent);
    const releaseActive = (opId: string) => {
      if (scope.activeWrite?.operationId === opId) scope.activeWrite = null;
      if (scopeRef.current === scope && pendingOperationRef.current?.intent.operationId === opId) {
        pendingOperationRef.current = null;
      }
    };
    const markUnconfirmed = (unknown: AttentionUnknownWrite): AttentionUnknownWrite => {
      if (scope.activeWrite?.operationId === unknown.operationId) scope.activeWrite = null;
      const retained: AttentionUnknownWrite = { ...unknown, message: unconfirmedWriteMessage };
      if (pendingOperationRef.current?.intent.operationId === unknown.operationId) {
        pendingOperationRef.current = { ...pendingOperationRef.current, intent: retained, phase: 'unconfirmed' };
      }
      return retained;
    };
    publish({ busy: busyLabel, error: null });
    let keepBusy = false;
    let contextTransition = false;
    try {
      const summary = 'quiet' in change
        ? await api.patchCodeAttentionPreferences(change.quiet, signal, identity)
        : newProtocol
          ? change.action === 'read'
            ? await api.markCodeAttentionEventRead(change.id, signal, identity, permissionGeneration)
            : await api.patchCodeAttentionEvents(change.action, [change.id], signal, identity, dataEpoch, permissionGeneration)
          // 新版单条手动标读入口对所有客户端统一生效；绝不回退旧批量 read（服务端固定 422 拒绝）。
          : change.action === 'read'
            ? await api.markCodeAttentionEventRead(change.id, signal, identity, permissionGeneration)
            : await api.patchCodeAttentionEvents(change.action, [change.id], signal, identity, dataEpoch);
      if (signal.aborted || !api.isRequestIdentityCurrent(identity) || scopeRef.current !== scope) return;
      if (responseChangedContext([summary])) {
        contextTransition = true;
        return;
      }
      const revision = BigInt(summary.revision);
      if (revision > scope.revision) scope.revision = revision;
      await refreshView();
      if (scope.contextChangePending) contextTransition = true;
    } catch (error) {
      if (signal.aborted || !api.isRequestIdentityCurrent(identity) || scopeRef.current !== scope) return;
      if (error instanceof ApiClientError && error.status === 422 &&
          (error.code === attentionReadClientUpgradeCode || error.code === attentionSessionUpgradeCode)) {
        // 升级拒绝：固定中文提示并停止原写意图，绝不重试或回退旧 read；断网/无权不走此分支。
        releaseActive(intent.operationId);
        const sessionUpgrade = error.code === attentionSessionUpgradeCode;
        publish({
          busy: null,
          error: sessionUpgrade ? sessionUpgradeMessage : upgradeMessage,
          capability: sessionUpgrade
            ? { state: 'session-upgrade', manualRead: false, automaticRead: false, message: sessionUpgradeMessage }
            : { state: 'upgrade-required', manualRead: false, automaticRead: false, message: upgradeMessage },
        });
        return;
      }
      if (stale(error) || epochStale(error) || permissionStale(error) || settled(error) || missing(error)) {
        // 409 旧数据代/旧权限代结束原意图：绝不自动续期或重放，只安全重取当前授权状态。
        releaseActive(intent.operationId);
        publish({ busy: null });
        await refreshView();
        if (scope.contextChangePending) contextTransition = true;
        return;
      }
      if (unknownWriteResult(error)) {
        // 写回执丢失：保留原事项/动作/归属与 busy，先只读核对；确认生效才更新，否则明确未确认且不重试。
        const unknown = intent;
        const verificationIdentity = api.captureRequestIdentity();
        const permissionAtStart = contextRef.current?.permissionGeneration ?? null;
        if (permissionAtStart !== canonicalPermission) {
          // 自动核对开始前上下文已推进：保留已登记意图，交给换代迁移转为保守阻挡。
          scope.contextChangePending = true;
          contextTransition = true;
          return;
        }
        if (!verificationIdentity || verificationIdentity.generation !== authGeneration ||
            !api.isRequestIdentityCurrent(unknown.origin) || !api.isRequestIdentityCurrent(identity)) {
          keepBusy = true;
          const retained = markUnconfirmed(unknown);
          publish({ unknownWrite: retained, busy: busyLabel, error: unconfirmedWriteMessage });
          return;
        }
        const autoStillCurrent = () => !signal.aborted && scopeRef.current === scope &&
          api.isRequestIdentityCurrent(verificationIdentity) && api.isRequestIdentityCurrent(unknown.origin) &&
          scope.activeWrite?.operationId === unknown.operationId &&
          contextRef.current?.permissionGeneration === permissionAtStart;
        let outcome: VerificationOutcome = 'unknown';
        try {
          if (unknown.action === 'quiet') {
            try {
              const authority = await api.getCodeAttentionCounts(signal, verificationIdentity);
              if (!autoStillCurrent()) {
                if (scopeRef.current === scope && contextRef.current?.permissionGeneration !== permissionAtStart) {
                  scope.contextChangePending = true;
                  contextTransition = true;
                }
                return;
              }
              if (responseChangedContext([authority])) {
                contextTransition = true;
                return;
              }
              if (!autoStillCurrent()) {
                if (scopeRef.current === scope && contextRef.current?.permissionGeneration !== permissionAtStart) {
                  scope.contextChangePending = true;
                  contextTransition = true;
                }
                return;
              }
              outcome = authority.quiet === expectedState.quiet ? 'effective' : 'not_effective';
            } catch (quietError) {
              if (quietError instanceof ApiClientError && quietError.status === 403) throw quietError;
              outcome = 'unknown';
            }
          } else {
            outcome = await verifyUnknownEventWrite(unknown, verificationIdentity, signal, autoStillCurrent);
          }
        } catch (verifyError) {
          if (verifyError instanceof ApiClientError && verifyError.status === 403) {
            releaseActive(unknown.operationId);
            handleFailure(verifyError, null);
            return;
          }
          outcome = 'unknown';
        }
        if (scope.contextChangePending) {
          contextTransition = true;
          return;
        }
        if (!autoStillCurrent()) {
          if (scopeRef.current === scope && contextRef.current?.permissionGeneration !== permissionAtStart) {
            scope.contextChangePending = true;
            contextTransition = true;
          }
          return;
        }
        if (outcome === 'effective') {
          releaseActive(unknown.operationId);
          publish({ unknownWrite: null, busy: null, error: confirmedWriteMessage });
          await refreshView();
          if (scope.contextChangePending) contextTransition = true;
          return;
        }
        keepBusy = true;
        const retained = markUnconfirmed(unknown);
        publish({ unknownWrite: retained, busy: busyLabel, error: unconfirmedWriteMessage });
        return;
      }
      handleFailure(error, '未能保存收件箱设置，请重试。');
    } finally {
      if (!keepBusy && !contextTransition && !signal.aborted && api.isRequestIdentityCurrent(identity) &&
          scopeRef.current === scope && !scope.contextChangePending &&
          pendingOperationRef.current?.intent.operationId === intent.operationId) {
        releaseActive(intent.operationId);
        publish({ busy: null });
      }
    }
  };

  /** 用户显式点击刷新/核对：仅该入口核对原未知写并在确认生效后解除阻挡；后台刷新不经过此函数。 */
  const refresh = useCallback(async () => {
    const unknown = scope.snapshot.unknownWrite;
    if (!unknown) {
      await refreshView();
      return;
    }
    const signal = scope.controller.signal;
    const identity = api.captureRequestIdentity();
    const permissionAtStart = contextRef.current?.permissionGeneration ?? null;
    if (!ownerId || signal.aborted || scopeRef.current !== scope || !identity ||
        identity.generation !== authGeneration || !api.isRequestIdentityCurrent(unknown.origin) ||
        !validOwnershipKey) {
      await refreshView();
      return;
    }
    const stillOwned = () => !signal.aborted && scopeRef.current === scope &&
      api.isRequestIdentityCurrent(identity) && api.isRequestIdentityCurrent(unknown.origin) &&
      scope.snapshot.unknownWrite?.operationId === unknown.operationId &&
      contextRef.current?.permissionGeneration === permissionAtStart;
    if (!stillOwned()) {
      await refreshView();
      return;
    }
    let record = scope.verification;
    if (!record || record.operationId !== unknown.operationId) {
      const operationId = unknown.operationId;
      const promise = Promise.resolve().then(async (): Promise<VerificationOutcome> => {
        if (!stillOwned()) return 'unknown';
        if (unknown.action === 'quiet') {
          try {
            const authority = await api.getCodeAttentionCounts(signal, identity);
            if (!stillOwned()) return 'unknown';
            if (responseChangedContext([authority])) return 'unknown';
            if (!stillOwned()) return 'unknown';
            return authority.quiet === unknown.expectedState.quiet ? 'effective' : 'not_effective';
          } catch (error) {
            if (error instanceof ApiClientError && error.status === 403) throw error;
            return 'unknown';
          }
        }
        return verifyUnknownEventWrite(unknown, identity, signal, stillOwned);
      });
      record = { operationId, promise, completion: null };
      scope.verification = record;
    }
    const activeRecord = record;
    let outcome: VerificationOutcome;
    try {
      outcome = await activeRecord.promise;
    } catch (error) {
      const completion = activeRecord.completion ?? (activeRecord.completion = Promise.resolve().then(() => {
        if (error instanceof ApiClientError && error.status === 403) {
          handleFailure(error, null);
        } else if (stillOwned()) {
          const retained: AttentionUnknownWrite = { ...unknown, message: unconfirmedWriteMessage };
          publish({ unknownWrite: retained, busy: busyLabelForUnknown(unknown), error: unconfirmedWriteMessage });
        }
      }));
      await completion;
      return;
    } finally {
      if (scope.verification?.promise === activeRecord.promise) scope.verification = null;
    }
    if (!activeRecord.completion) {
      activeRecord.completion = (async () => {
        if (!stillOwned()) return;
        if (outcome === 'effective') {
          if (scope.activeWrite?.operationId === unknown.operationId) scope.activeWrite = null;
          if (pendingOperationRef.current?.intent.operationId === unknown.operationId) pendingOperationRef.current = null;
          publish({ unknownWrite: null, busy: null, error: confirmedWriteMessage });
          await refreshView();
          // 已确认并清除后不得在延迟 refreshView 返回时二次发布旧 unknownWrite/busy。
          return;
        }
        // 未生效或核对失败：保留原事项/归属与清晰的未确认提示，不静默解除、不自动再写。
        const retained: AttentionUnknownWrite = { ...unknown, message: unconfirmedWriteMessage };
        if (scope.activeWrite?.operationId === unknown.operationId) scope.activeWrite = null;
        if (pendingOperationRef.current?.intent.operationId === unknown.operationId) {
          pendingOperationRef.current = { ...pendingOperationRef.current, intent: retained, phase: 'unconfirmed' };
        }
        publish({ unknownWrite: retained, busy: busyLabelForUnknown(unknown), error: unconfirmedWriteMessage });
        await refreshView();
        // 未确认分支不得在 refreshView 后二次覆盖发布旧 retained；refreshView 自身保留该阻挡。
      })();
    }
    await activeRecord.completion;
  }, [api, ownerId, authGeneration, scope, publish, refreshView, verifyUnknownEventWrite, responseChangedContext,
    handleFailure, validOwnershipKey]);

  /** S22：按当前登录完整绑定同步读取点击前已收到的签名水位；上下文或水位缺失/已过期返回 null。 */
  const readClickWatermark = useCallback((): AttentionWatermarkEvidence | null => {
    if (!getClickWatermark || !validOwnershipKey) return null;
    const ownership = parseAttentionOwnershipKey(validOwnershipKey);
    const pg = contextRef.current?.permissionGeneration ?? scope.permissionGeneration;
    if (!ownership || !isCanonicalPermissionGeneration(pg)) return null;
    const watermark = getClickWatermark({ ...ownership, permissionGeneration: pg });
    if (!watermark || !isAttentionWatermarkFresh(watermark)) return null;
    return watermark;
  }, [getClickWatermark, scope, validOwnershipKey]);

  /**
   * S22 第 31 轮：点击接收的同步入口冻结点击前有效输入（签名水位四字段、点击前有效 intake、归属键）。
   * 通知等异步入口必须在任何 await 之前调用并保存结果；后续只消费原冻结输入，绝不回读点击后更高的 Auth 水位。
   * S22 第 32 轮：只读本地内存证据、零网络 I/O；点击时没有同绑定有效 intake 则本次只读，
   * 能力刷新留到确认原卡有效且可读后由 freezeVisitEvidence 按需触发（供下一次点击，不回填当前访问）。
   * 这样失效或无映射通知在核验前不会发出任何 /visits*（含能力探测）请求。
   */
  const captureClickInput = useCallback((): AttentionClickInput | null => {
    if (!newProtocol) return null;
    const ownership = parseAttentionOwnershipKey(validOwnershipKey);
    const pg = contextRef.current?.permissionGeneration ?? scope.permissionGeneration;
    const dataEpoch = ownership?.dataEpoch ?? contextRef.current?.dataEpoch ?? null;
    if (!ownership || !isCanonicalPermissionGeneration(pg) || !dataEpoch) return null;
    const watermark = readClickWatermark();
    if (!watermark) return null;
    const binding = capabilityBinding();
    const cached = binding && scope.capability?.binding === binding ? scope.capability : null;
    const capability = intakeStillValid(cached, binding) ? cached : null;
    return Object.freeze({
      ownershipKey: validOwnershipKey as string, dataEpoch, permissionGeneration: pg, watermark,
      intake: capability?.intake ?? null, intakeExpiresAt: capability?.intakeExpiresAt ?? null,
      intakeUnavailable: capability ? null : cached ? 'expired' : 'unavailable',
      manualRead: capability?.manualRead ?? false, automaticRead: capability?.automaticRead ?? false,
    });
  }, [capabilityBinding, intakeStillValid, newProtocol, readClickWatermark, scope, validOwnershipKey]);

  /**
   * S22：浏览器事件处理器在任何 await 前同步冻结本次点击证据——
   * 签名水位、随机 entryId 与同步递增正 BIGINT entrySeq（重试复用原值）、已冻结 intake、
   * 实际显示 K 的 pageProof 与最小身份、候选清单摘要/总数/应有块数。
   * 传入 clickInput 时只消费原冻结输入（含 null 表示点击时无有效证据），绝不改用点击后的实时水位/能力。
   * 缺证（无可信水位或上下文未就绪）返回 null：照常打开、不登记访问、逐来源继续提醒。
   */
  const freezeVisitEvidence = useCallback((
    sessionId: string,
    entry?: AttentionRenderedEntry,
    clickInput?: AttentionClickInput | null,
  ): AttentionVisitEvidence | null => {
    if (!newProtocol) return null;
    const ownership = parseAttentionOwnershipKey(validOwnershipKey);
    const pg = contextRef.current?.permissionGeneration ?? scope.permissionGeneration;
    const dataEpoch = ownership?.dataEpoch ?? contextRef.current?.dataEpoch ?? null;
    if (!ownership || !isCanonicalPermissionGeneration(pg) || !dataEpoch) return null;
    const frozen = clickInput !== undefined ? clickInput : captureClickInput();
    if (!frozen) return null;
    // 原冻结输入必须仍属同一归属、同一权限代/数据代，且点击前水位仍有效；绝不在 await 后重新采样。
    if (frozen.ownershipKey !== validOwnershipKey || frozen.permissionGeneration !== pg ||
        frozen.dataEpoch !== dataEpoch || !isAttentionWatermarkFresh(frozen.watermark)) return null;
    const intakeUsable = Boolean(frozen.intake) && intakeDeadlineFresh(frozen.intakeExpiresAt);
    if (!intakeUsable && !isUnknownWriteBlocked()) {
      // 已确认要进入访问（含原卡有效且可读）后才按需刷新下一次点击的能力；点击瞬间本身零网络 I/O。
      const identity = api.captureRequestIdentity();
      if (identity && identity.generation === authGeneration) void ensureCapability(identity);
    }
    // 同步递增正 BIGINT 十进制序号；同一访问重试复用原值，新点击取下一号。
    scope.visitEntrySeq += 1n;
    const entrySeq = scope.visitEntrySeq.toString();
    const entryId = createVisitEntryId();
    const k = entry ? buildAttentionVisitK(entry.visibleRows, scope.pageProofs, sessionId) : {
      chunks: [] as AttentionVisitKChunk[], candidateDigest: sha256Hex(attentionKCanonicalText([])),
      candidateCount: 0, candidateChunkCount: 0,
    };
    const selected = entry?.selected.sessionId === sessionId ? entry.selected : undefined;
    // 显式选中的有效未读项单独追加（含已忽略直达）；已读/已结清项不能作为选中项。
    const selectedIds = selected && !selected.readAt ? [selected.id] : [];
    return Object.freeze({
      entryId, entrySeq, dataEpoch, permissionGeneration: pg,
      intake: intakeUsable ? frozen.intake : null,
      intakeExpiresAt: intakeUsable ? frozen.intakeExpiresAt : null,
      intakeUnavailable: intakeUsable ? null : frozen.intake ? 'expired' : frozen.intakeUnavailable,
      watermark: frozen.watermark, selectedIds: Object.freeze(selectedIds), chunks: Object.freeze(k.chunks),
      candidateDigest: k.candidateDigest, candidateCount: k.candidateCount, candidateChunkCount: k.candidateChunkCount,
      manualRead: intakeUsable ? frozen.manualRead : false,
      automaticRead: intakeUsable ? frozen.automaticRead : false,
    });
  }, [api, authGeneration, captureClickInput, ensureCapability, intakeDeadlineFresh,
    isUnknownWriteBlocked, newProtocol, scope, validOwnershipKey]);

  /** 受身份约束的一次性服务端访问关闭；旧代/换号后不再发出，由服务端按代际清理。 */
  const closeVisitOnServer = useCallback((visitId: string, entrySeq: string, identity: RequestIdentity) => {
    if (!api.isRequestIdentityCurrent(identity)) return;
    void api.closeAttentionVisit({ visitId, entrySeq }, undefined, identity).catch(() => undefined);
  }, [api]);

  /** 点击入口时固定真实服务端版本、当前渲染中已见的行与 S22 访问证据（任何 await 之前）。 */
  const beginVisit = useCallback((sessionId: string, entry?: AttentionRenderedEntry,
    notificationSnapshot?: NotificationAttentionSnapshot | null,
    options?: AttentionBeginVisitOptions): AttentionVisit | null => {
    const identity = api.captureRequestIdentity();
    if (!ownerId || !identity || identity.generation !== authGeneration || scopeRef.current !== scope) return null;
    const summary = scope.snapshot.summary;
    const saved = notificationSnapshot && notificationSnapshot.ownerId === ownerId &&
      notificationSnapshot.sessionId === sessionId && notificationSnapshot.apiBase === getApiBaseUrl() &&
      /^(0|[1-9]\d*)$/.test(notificationSnapshot.revision) ? notificationSnapshot.revision : null;
    const revision = notificationSnapshot !== undefined ? saved :
      (summary && BigInt(summary.revision) === scope.revision &&
        (!entry || entry.revision === summary.revision) ? summary.revision : null);
    const known = new Set<string>();
    for (const item of entry?.visibleRows ?? []) {
      if (item.sessionId === sessionId && !item.readAt && !item.ignoredAt) known.add(item.id);
    }
    const entrySelected = entry?.selected.sessionId === sessionId ? entry.selected : undefined;
    const selected = entrySelected ?? (options?.selected?.sessionId === sessionId ? options.selected : undefined);
    if (entrySelected && !entrySelected.readAt && !(summary?.quiet && !entrySelected.ignoredAt &&
        entrySelected.kind !== 'approval' && entrySelected.kind !== 'question')) known.add(entrySelected.id);
    // S22 第 31 轮：未确认写阻挡期间禁止启动自动标读（零新增 /visits*、零访问/批次/K 行），仅只读打开。
    const blocked = isUnknownWriteBlocked();
    const hasFrozenClick = Boolean(options && 'clickInput' in options);
    const evidence = blocked ? null : freezeVisitEvidence(sessionId, entry,
      hasFrozenClick ? (options?.clickInput ?? null) : undefined);
    // 同一导航流新点击替换旧访问：中止旧请求并尽力关闭旧服务端访问。
    const previousServerVisit = scope.visitServer;
    scope.visit?.controller.abort();
    if (previousServerVisit) closeVisitOnServer(previousServerVisit.visitId, previousServerVisit.entrySeq,
      previousServerVisit.identity);
    scope.visitServer = null;
    const visit: AttentionVisit = Object.freeze({ id: ++scope.visitSequence, ownerId, sessionId, identity,
      revision, knownIds: Object.freeze([...known]), selected, controller: new AbortController(),
      evidence: evidence ? Object.freeze(evidence) : null, sourceGate: options?.sourceGate ?? null });
    scope.visit = visit;
    // 阻挡提示只挂在本次只读访问的 visitWarning 上；不得写入 readWarning，否则显式确认后会被
    // refreshView 的 retainedViewError 再次覆盖成阻挡文案，掩盖「操作结果已确认，页面已同步」。
    scope.readWarning = null;
    publish({
      visitWarning: blocked ? { visitId: visit.id, sessionId, message: visitBlockedByUnknownWriteMessage } : null,
      visitSync: null, error: blocked ? (scope.snapshot.unknownWrite?.message ?? null) : null,
    });
    return visit;
  }, [api, ownerId, authGeneration, scope, publish, freezeVisitEvidence, isUnknownWriteBlocked, closeVisitOnServer]);

  /** 离开时同步终止旧访问并尽力通知服务端关闭；已进入服务端的最终请求仍以实际回执为准。 */
  const cancelVisit = useCallback(() => {
    const serverVisit = scope.visitServer;
    scope.visit?.controller.abort();
    scope.visit = null;
    scope.visitServer = null;
    scope.readWarning = null;
    publish({ visitWarning: null, visitSync: null });
    if (serverVisit) closeVisitOnServer(serverVisit.visitId, serverVisit.entrySeq, serverVisit.identity);
  }, [scope, publish, closeVisitOnServer]);

  /**
   * S22：工作台成功呈现本次获权内容后执行完整因果链——
   * 能力/intake → 登记访问（只登记）→ 逐块提交已显示 K → 轮询封存 → 逐批接纳并在同一事件循环同步复核后提交 →
   * 迟到/丢失回执只查原批结果 → 全部完成后关闭原访问。任何一步切走即停，绝不补发最终写。
   */
  const markSessionRead = useCallback(async (visit: AttentionVisit) => {
    const evidence = visit.evidence ?? null;
    if (!newProtocol) {
      // 旧兼容上下文（sid/dataEpoch/permissionGeneration 全无的历史夹具）：绝不回退旧 read 写入；
      // 仅保留原 S6 告警口径——点击时没有同版可信快照时提示部分事项未能确认，其余只读打开。
      if (scope.activatedVisit === visit.id) return;
      scope.activatedVisit = visit.id;
      const current = scopeRef.current === scope && scope.visit === visit &&
        api.isRequestIdentityCurrent(visit.identity) && !visit.controller.signal.aborted && visit.ownerId === ownerId;
      if (current && visit.revision === null) {
        scope.readWarning = visitPartialMessage;
        publish({ error: visitPartialMessage,
          visitWarning: { visitId: visit.id, sessionId: visit.sessionId, message: visitPartialMessage } });
      }
      return;
    }
    // 缺证的新版访问：不登记访问、不写读态，逐来源保持提醒（绝不回退旧 read）。
    if (!evidence) return;
    if (scope.activatedVisit === visit.id) return;
    const signal = visit.controller.signal;
    const identity = visit.identity;
    const pg = evidence.permissionGeneration;
    const stopped = () => signal.aborted || scopeRef.current !== scope || scope.visit !== visit ||
      !api.isRequestIdentityCurrent(identity);
    if (stopped() || visit.ownerId !== ownerId) return;
    scope.activatedVisit = visit.id;
    const isForbidden = (error: unknown) => error instanceof ApiClientError && error.status === 403;
    const setSync = (state: AttentionVisitSyncState, message: string | null = null,
      extra?: Pick<AttentionVisitSync, 'changedCount' | 'closedReason'>) => {
      if (scopeRef.current !== scope) return;
      scope.visitSync = { visitId: visit.id, sessionId: visit.sessionId, state, message, ...extra };
      publish({
        visitSync: scope.visitSync,
        visitWarning: message ? { visitId: visit.id, sessionId: visit.sessionId, message } : null,
      });
    };
    /** S22 第 32 轮：未确认写阻挡期内停止本次自动标读并给出只读提示；由 finally 关闭已登记访问，绝不补发新访问请求或最终写。 */
    const stopForUnknownWrite = () => setSync('unknown', visitBlockedByUnknownWriteMessage);
    // S22 第 31 轮：未确认写阻挡期间禁止从任何入口（含侧栏）启动自动标读，零新增 /visits* 与业务写。
    if (isUnknownWriteBlocked()) { stopForUnknownWrite(); return; }
    const sleep = (ms: number) => new Promise<void>((resolve) => {
      const onAbort = () => { clearTimeout(timer); resolve(); };
      const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
      signal.addEventListener('abort', onAbort, { once: true });
    });
    /** 把访问链路错误映射为明确中文状态；403 清空并标记无权，断网/无权绝不画成需升级。 */
    const handleVisitError = (error: unknown): void => {
      if (isForbidden(error)) {
        handleFailure(error, null);
        return;
      }
      if (error instanceof ApiClientError) {
        if (error.status === 422 && error.code === attentionSessionUpgradeCode) {
          publish({ capability: { state: 'session-upgrade', manualRead: false, automaticRead: false, message: sessionUpgradeMessage } });
          setSync('stale', sessionUpgradeMessage);
          return;
        }
        if (error.status === 422 && error.code === attentionReadClientUpgradeCode) {
          publish({ capability: { state: 'upgrade-required', manualRead: false, automaticRead: false, message: upgradeMessage } });
          setSync('stale', upgradeMessage);
          return;
        }
        if (error.status === 404 || error.status === 405) {
          publish({ capability: { state: 'old-hub', manualRead: false, automaticRead: false, message: upgradeMessage } });
          setSync('stale', upgradeMessage);
          return;
        }
        if (error.status === 409) {
          if (error.code === visitErrorCodes.VISIT_CLOSED) {
            setSync('closed', visitClosedMessage, { closedReason: 'incomplete' });
            return;
          }
          setSync('stale', visitStaleMessage);
          return;
        }
        if (error.status === 422) {
          if (error.code === visitErrorCodes.INTAKE_INVALID) {
            // 服务端判定 intake 过期/失效：淘汰缓存并异步刷新供下一次点击，不补发本次访问。
            scope.capability = null;
            const refreshIdentity = api.captureRequestIdentity();
            if (refreshIdentity && refreshIdentity.generation === authGeneration && !isUnknownWriteBlocked()) {
              void ensureCapability(refreshIdentity);
            }
          }
          setSync('stale', visitStaleMessage);
          return;
        }
        if (error.status === 401) return; // 身份已变化：静默停止，绝不借新身份继续。
        if (error.status === 0 && error.code === 'SERVICE_CHANGED') return;
      }
      setSync('unknown', visitUnknownMessage);
    };
    /** 只查原访问/原批状态，不补页、不产生写。 */
    const probeBatchState = async (visitId: string, batchNo: number, entrySeq: string,
      probeSignal: AbortSignal | undefined): Promise<{ state: string; resultSummary?: AttentionVisitReadResult } | null> => {
      try {
        const current = await api.getAttentionVisitStatus({ visitId, batchNo, entrySeq }, probeSignal, identity);
        const batch = current.batches.find((item) => item.batchNo === batchNo);
        return batch ? { state: batch.state, resultSummary: batch.resultSummary } : null;
      } catch {
        return null;
      }
    };

    // 1) 只消费点击前冻结的有效 intake：缺失或已过期时保持只读并引导重进；
    //    异步刷新仅供下一次点击，绝不用点击后取得的 intake 补填当前访问或替换已冻结凭证。
    const intake = evidence.intake;
    if (!intake || !intakeDeadlineFresh(evidence.intakeExpiresAt)) {
      const refreshIdentity = api.captureRequestIdentity();
      if (refreshIdentity && refreshIdentity.generation === authGeneration && !isUnknownWriteBlocked()) {
        void ensureCapability(refreshIdentity);
      }
      // S22 第 32 轮：曾取得但已过期提示过期；从未取得（未探测/探测失败）提示能力暂不可确认，不伪造通过。
      setSync('stale', evidence.intakeUnavailable === 'expired' ? visitIntakeExpiredMessage : visitCapabilityUnavailableMessage);
      return;
    }
    if (!evidence.automaticRead) {
      // 自动暂停：只停自动标读，绝不回退旧 read；主人仍可在收件箱逐条手动标读。
      publish({ capability: { state: 'paused', manualRead: evidence.manualRead, automaticRead: false, message: autoPausedMessage } });
      return;
    }

    const entrySeq = evidence.entrySeq;
    const visitBody = {
      dataEpoch: evidence.dataEpoch,
      entryId: evidence.entryId,
      entrySeq,
      sessionId: visit.sessionId,
      intake,
      selectedIds: [...evidence.selectedIds],
      lowerWatermark: evidence.watermark.watermark,
      watermarkSignature: evidence.watermark.watermarkSignature,
      watermarkSnapshotAt: evidence.watermark.watermarkSnapshotAt,
      watermarkValidUntil: evidence.watermark.watermarkValidUntil,
      candidateDigest: evidence.candidateDigest,
      candidateCount: evidence.candidateCount,
      candidateChunkCount: evidence.candidateChunkCount,
    };
    setSync('pending', null);
    // 2) 只登记访问：重试复用同一 entryId/entrySeq（服务端按原访问重放，不另取 U）。
    // 登记请求不挂 visit 中止信号：卸载/切走时保留回执到达后立即关闭原访问，避免服务端访问滞留 900s。
    let created: AttentionVisitDto | null = null;
    for (let attempt = 0; attempt < 2 && !created; attempt += 1) {
      // S22 第 32 轮：登记重试前再次复核未确认写阻挡，阻挡期零新增 POST /visits。
      if (isUnknownWriteBlocked()) { stopForUnknownWrite(); return; }
      try {
        created = await api.createAttentionVisit(visitBody, undefined, identity, pg);
      } catch (error) {
        if (stopped()) return;
        if (error instanceof ApiClientError && error.status === 0 && error.code !== 'SERVICE_CHANGED' && attempt === 0) {
          await sleep(120);
          if (stopped()) return;
          continue;
        }
        handleVisitError(error);
        return;
      }
    }
    if (!created) return;
    const visitId = created.visitId;
    if (stopped()) {
      // 登记已送达但访问已被取消/卸载：拿到回执后立即关闭原访问，绝不补发读态。
      closeVisitOnServer(visitId, entrySeq, identity);
      return;
    }
    scope.visitServer = { clientVisitId: visit.id, visitId, entrySeq, identity };
    let serverVisitClosed = false;
    /** 一次性关闭当前访问的服务端资源；服务端已关闭/过期时只清理本地登记，不重复发关闭。 */
    const closeRegisteredVisit = (alreadyClosedOnServer = false) => {
      if (scope.visitServer?.clientVisitId === visit.id) {
        const serverVisit = scope.visitServer;
        scope.visitServer = null;
        if (!alreadyClosedOnServer) closeVisitOnServer(serverVisit.visitId, serverVisit.entrySeq, serverVisit.identity);
      }
      serverVisitClosed = true;
    };
    try {
      // 3) 逐块提交已显示 K（每块携带原页凭证、摘要、行数与最小身份；同块幂等）。
      for (const chunk of evidence.chunks) {
        if (stopped()) return;
        let submitted = false;
        for (let attempt = 0; attempt < 2 && !submitted; attempt += 1) {
          if (stopped()) return;
          // S22 第 32 轮：后续分块与失败重试前复核未确认写阻挡，阻挡期零新增分块请求。
          if (isUnknownWriteBlocked()) { stopForUnknownWrite(); return; }
          try {
            await api.submitAttentionVisitKChunk({
              visitId, chunkNo: chunk.chunkNo, pageProof: chunk.pageProof, digest: chunk.digest,
              rowCount: chunk.rowCount, ordinalStart: chunk.ordinalStart, items: chunk.items,
            }, signal, identity, pg);
            submitted = true;
          } catch (error) {
            if (stopped()) return;
            if (error instanceof ApiClientError && error.status === 0 && error.code !== 'SERVICE_CHANGED' && attempt === 0) {
              await sleep(120);
              if (stopped()) return;
              continue;
            }
            handleVisitError(error);
            return;
          }
        }
        if (!submitted) return;
      }

    // 4) 只查原访问状态直到封存（迟到/断线只查原结果，不补页、不写读态）。
    let status: AttentionVisitStatus | null = null;
    let pollMs = 60;
    let statusFailures = 0;
    for (let polls = 0; polls < 20000 && !stopped(); polls += 1) {
      // S22 第 32 轮：等待结束、下次查询原批状态前复核未确认写阻挡；阻挡后停止访问并关闭原批，不再补发任何请求。
      if (isUnknownWriteBlocked()) { stopForUnknownWrite(); return; }
      try {
        status = await api.getAttentionVisitStatus({ visitId, entrySeq }, signal, identity);
        statusFailures = 0;
      } catch (error) {
        if (stopped()) return;
        if (error instanceof ApiClientError && error.status === 0 && error.code !== 'SERVICE_CHANGED' && statusFailures < 2) {
          statusFailures += 1;
          await sleep(Math.min(pollMs * 2, 1000));
          continue;
        }
        handleVisitError(error);
        return;
      }
      if (stopped()) return;
      if (status.sealed) break;
      if (status.queueState === 'closed' || status.queueState === 'expired' || status.closedAt) {
        closeRegisteredVisit(true);
        setSync('closed', visitClosedMessage, { closedReason: 'incomplete' });
        return;
      }
      if (status.scanDone && status.candidateChunkCount === evidence.candidateChunkCount &&
          status.candidateCount === evidence.candidateCount &&
          status.receivedChunkCount >= status.candidateChunkCount) {
        // 扫描完成且分块已齐仍未封存：原清单与服务端不一致，按原范围失效处理。
        setSync('stale', visitStaleMessage);
        return;
      }
      const notice = status.queue?.remainingNotice ?? null;
      if (status.queue?.stalled && notice) setSync('partial', notice);
      else setSync('pending', null);
      await sleep(pollMs);
      pollMs = Math.min(Math.round(pollMs * 1.5), 400);
    }
    if (stopped() || !status || !status.sealed) return;

    const totalBatches = status.totalBatches;
    if (!totalBatches) {
      // 原访问范围没有可核对来源（均已读/结清/不在范围）：无写完成并关闭；明确记为零变更，不声称已标读。
      setSync('closed', null, { changedCount: 0, closedReason: 'no-change' });
      closeRegisteredVisit();
      return;
    }

    const outcomes = { ambiguous: 0, eligibleUnchanged: 0, changed: 0 };
    const applyResult = (result: AttentionVisitReadResult) => {
      try {
        const revision = BigInt(result.revision);
        if (revision > scope.revision) scope.revision = revision;
      } catch { /* 服务端版本始终为十进制字符串；异常时由刷新对账 */ }
      for (const item of result.perItemResult ?? []) {
        if (item.changed) outcomes.changed += 1;
        else if (item.outcome === 'ambiguous') outcomes.ambiguous += 1;
        else if (item.outcome === 'eligible') outcomes.eligibleUnchanged += 1;
      }
    };
    for (let batchNo = 1; batchNo <= totalBatches; batchNo += 1) {
      if (stopped()) return;
      // S22 第 31 轮：未确认写阻挡在接纳与最终提交前共用，发现阻挡即停止并关闭原访问，绝不发最终写。
      if (isUnknownWriteBlocked()) { stopForUnknownWrite(); return; }
      setSync('pending', null);
      let accepted: AttentionVisitBatchAccept | null = null;
      try {
        accepted = await api.acceptAttentionVisitBatch({
          visitId, batchNo, pageConfirmed: true, entryId: evidence.entryId, entrySeq,
        }, signal, identity, pg);
      } catch (error) {
        if (stopped()) return;
        if (error instanceof ApiClientError && error.status === 0 && error.code !== 'SERVICE_CHANGED') {
          // 接纳回执丢失：只查原批状态，不盲重试（提交许可只随原回执下发）。
          const probed = await probeBatchState(visitId, batchNo, entrySeq, signal);
          if (stopped()) return;
          // S22 第 32 轮：状态查询等待期间形成阻挡后，不再应用新结果或继续后续批次，零新增访问请求。
          if (isUnknownWriteBlocked()) { stopForUnknownWrite(); return; }
          if (probed?.state === 'committed' && probed.resultSummary) {
            applyResult(probed.resultSummary);
            await refreshView();
            continue;
          }
          setSync('unknown', visitUnknownMessage);
          return;
        }
        handleVisitError(error);
        return;
      }
      if (stopped()) return;
      // 同一事件循环同步复核：当前 entryId/entrySeq 与原访问未变、页面仍可读、身份同代；检查与最终提交之间不 await。
      if (scopeRef.current !== scope || scope.visit !== visit || signal.aborted ||
          !api.isRequestIdentityCurrent(identity) || (contextRef.current?.permissionGeneration ?? null) !== pg ||
          scope.activatedVisit !== visit.id) return;
      // S22 第 32 轮：最终提交前同一事件循环复核未确认写阻挡，阻挡期绝不发 PATCH /visits/read。
      if (isUnknownWriteBlocked()) { stopForUnknownWrite(); return; }
      setSync('accepted', null);
      let result: AttentionVisitReadResult | null = null;
      try {
        result = await api.commitAttentionVisitRead({ visitId, batchNo, commitPermit: accepted.commitPermit, entrySeq },
          signal, identity, pg);
      } catch (error) {
        if (stopped()) {
          // 切走后迟到：只查原批结果，绝不补发最终写。
          void probeBatchState(visitId, batchNo, entrySeq, undefined).catch(() => undefined);
          return;
        }
        if (unknownWriteResult(error)) {
          // 回执丢失：先只查原批；仍为 accepted 且页面仍在时按同一许可补送最多一次。
          const probed = await probeBatchState(visitId, batchNo, entrySeq, signal);
          if (stopped()) return;
          // S22 第 32 轮：原批状态查询等待期间形成未确认写阻挡时，即使返回 accepted 也绝不重发最终写。
          if (isUnknownWriteBlocked()) { stopForUnknownWrite(); return; }
          if (probed?.state === 'committed' && probed.resultSummary) {
            result = probed.resultSummary;
          } else if (probed?.state === 'accepted') {
            try {
              result = await api.commitAttentionVisitRead({ visitId, batchNo, commitPermit: accepted.commitPermit, entrySeq },
                signal, identity, pg);
            } catch (retryError) {
              if (stopped()) return;
              if (unknownWriteResult(retryError)) {
                const after = await probeBatchState(visitId, batchNo, entrySeq, signal);
                if (stopped()) return;
                if (isUnknownWriteBlocked()) { stopForUnknownWrite(); return; }
                if (after?.state === 'committed' && after.resultSummary) result = after.resultSummary;
              } else {
                handleVisitError(retryError);
                return;
              }
            }
          }
          if (!result) { setSync('unknown', visitUnknownMessage); return; }
        } else {
          handleVisitError(error);
          return;
        }
      }
      if (stopped()) return;
      if (result) {
        applyResult(result);
        await refreshView();
        if (stopped()) return;
      }
    }
    if (stopped()) return;
    if (outcomes.ambiguous > 0 || outcomes.eligibleUnchanged > 0) {
      // 逐条难判或未写成的事项继续提醒；已证旧项照常标读，绝不把整批保留或漏掉已证旧项。
      setSync('partial', visitPartialMessage, { changedCount: outcomes.changed });
    } else if (outcomes.changed > 0) {
      // S22 第 32 轮：确有服务端确认的改读，通知提示才可声称已自动核对并标记已读。
      setSync('closed', null, { changedCount: outcomes.changed, closedReason: 'changed' });
    } else {
      // 零变更（如原卡仍活动但已读、范围内无可标项）：真实表达无变更/已读，不声称本次标读。
      setSync('closed', null, { changedCount: 0, closedReason: 'no-change' });
    }
    closeRegisteredVisit();
    } finally {
      // S22 第 31 轮：分块/状态/批次失败、停止或任何提前返回时，统一关闭仍登记的服务端访问（不补发读态）。
      if (!serverVisitClosed) closeRegisteredVisit();
    }
  }, [api, ownerId, scope, handleFailure, publish, refreshView, newProtocol, ensureCapability, intakeDeadlineFresh,
    isUnknownWriteBlocked, closeVisitOnServer, authGeneration]);

  return { ...snapshot, refresh, refreshView, loadPage, loadGroup, update, beginVisit, cancelVisit, markSessionRead,
    captureClickInput };
}
