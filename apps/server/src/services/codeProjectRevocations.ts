import type { DbTx } from '../db/index.js';
import { invalidateAttentionVisibility } from './codeAttention.js';

/** 安装级撤权记录在项目与会话级联删除后继续存在。仅 Hub 的控制通道读取。 */
export const PROJECT_REVOCATIONS_KEY = 'pendingCodeProjectRevocations';
const PROJECT_BATCH_SIZE = 4;
const STOP_BATCH_SIZE = 16;

/** 过期未知送达输入的身份；用于重放、审计与精确匹配停止确认。 */
export interface CodeProjectRevocationInput {
  clientMsgId: string;
  dispatchSeq: string;
  stopEpoch?: string | null;
  runId?: string | null;
}

export interface CodeProjectRevocationStop {
  sessionId: string;
  stopEpoch: string;
  runId: string | null;
  needsAck: boolean;
  /** 唯一过期输入时同时保留顶层输入身份；多输入时只放 expiredInputs。 */
  clientMsgId?: string;
  dispatchSeq?: string;
  expiredInputs?: CodeProjectRevocationInput[];
}

export interface CodeProjectRevocation {
  projectId: string;
  stops: CodeProjectRevocationStop[];
  directoriesApplied?: boolean;
}

export interface ConfirmedProjectRevocationStop {
  sessionId: string;
  /** 缺省只用于旧协议按 runId/输入身份确认的同一待办；提供时必须与当前停止版本一致。 */
  stopEpoch?: string;
}

/** 同一会话只保留一个停止目标；版本高者优先，同版本合并过期输入身份并严格去重。 */
function dedupeRevocationStops(stops: CodeProjectRevocationStop[]): CodeProjectRevocationStop[] {
  const bySession = new Map<string, CodeProjectRevocationStop>();
  for (const stop of stops) {
    const existing = bySession.get(stop.sessionId);
    if (!existing) {
      bySession.set(stop.sessionId, stop);
      continue;
    }
    if (BigInt(stop.stopEpoch) > BigInt(existing.stopEpoch)) {
      bySession.set(stop.sessionId, stop);
      continue;
    }
    if (BigInt(stop.stopEpoch) < BigInt(existing.stopEpoch)) continue;
    const inputs = new Map<string, CodeProjectRevocationInput>();
    for (const input of [...(existing.expiredInputs ?? []), ...(stop.expiredInputs ?? [])]) {
      inputs.set(`${input.clientMsgId}\u0000${input.dispatchSeq}`, input);
    }
    const inputsList = [...inputs.values()];
    const single = inputsList.length === 1 ? inputsList[0]! : undefined;
    const merged: CodeProjectRevocationStop = {
      ...existing,
      runId: existing.runId ?? stop.runId,
      needsAck: existing.needsAck || stop.needsAck,
      ...(inputsList.length ? { expiredInputs: inputsList } : {}),
    };
    if (single) {
      merged.clientMsgId = single.clientMsgId;
      merged.dispatchSeq = single.dispatchSeq;
    } else if (inputsList.length > 1) {
      delete merged.clientMsgId;
      delete merged.dispatchSeq;
    }
    bySession.set(stop.sessionId, merged);
  }
  return [...bySession.values()];
}

/** 只落停止清单；项目行删除后的可见性失效由调用方单独提交，保持既有通知证据。 */
export async function persistProjectRevocation(
  tx: DbTx,
  nodeId: string,
  revocation: CodeProjectRevocation
): Promise<void> {
  const normalized: CodeProjectRevocation = { ...revocation, stops: dedupeRevocationStops(revocation.stops) };
  await tx.query(`UPDATE worker_nodes SET agents_status = jsonb_set(agents_status, '{${PROJECT_REVOCATIONS_KEY}}',
    COALESCE(agents_status->'${PROJECT_REVOCATIONS_KEY}', '{}'::jsonb) || jsonb_build_object($2::text,$3::jsonb)) WHERE id=$1`,
  [nodeId, normalized.projectId, JSON.stringify(normalized)]);
}

export async function recordProjectRevocation(
  tx: DbTx,
  nodeId: string,
  revocation: CodeProjectRevocation,
  removedSessionIds?: string[]
) {
  await persistProjectRevocation(tx, nodeId, revocation);
  return invalidateAttentionVisibility(tx, { sessionIds: removedSessionIds });
}

export async function listProjectRevocations(db: DbTx, nodeId: string): Promise<CodeProjectRevocation[]> {
  const [row] = await db.query<{ pending: Record<string, CodeProjectRevocation> | null }>(
    `SELECT agents_status->'${PROJECT_REVOCATIONS_KEY}' AS pending FROM worker_nodes WHERE id=$1`, [nodeId]);
  return Object.values(row?.pending ?? {});
}

export async function findProjectRevocationNode(db: DbTx, projectId: string): Promise<string | undefined> {
  const [row] = await db.query<{ id: string }>(`SELECT id FROM worker_nodes
    WHERE (agents_status->'${PROJECT_REVOCATIONS_KEY}') ? $1::text LIMIT 1`, [projectId]);
  return row?.id;
}

/** 每轮只将固定数量的项目和停止目标读入 Hub。从上次探测位置继续，避免较早的待停目标挡住后续批次。 */
export function readProjectRevocationBatch(db: DbTx, nodeId: string, projectId: string | null = null): Promise<CodeProjectRevocation[]> {
  return db.query<CodeProjectRevocation & Record<string, unknown>>(
    `SELECT pending.key AS "projectId", COALESCE(pending.value->'directoriesApplied' = 'true'::jsonb, FALSE) AS "directoriesApplied", COALESCE((
       SELECT jsonb_agg(target.stop ORDER BY target.after_cursor DESC, target.session_id) FROM (
         SELECT stop, stop->>'sessionId' AS session_id,
           (stop->>'sessionId') > COALESCE(pending.value->>'probeAfter', '') AS after_cursor
         FROM jsonb_array_elements(pending.value->'stops') stop
         WHERE stop->>'needsAck' = 'true' ORDER BY after_cursor DESC, session_id LIMIT $4
       ) target
     ), '[]'::jsonb) AS stops
     FROM worker_nodes n CROSS JOIN LATERAL jsonb_each(n.agents_status->'${PROJECT_REVOCATIONS_KEY}') pending
     WHERE n.id=$1 AND ($2::text IS NULL OR pending.key=$2)
     ORDER BY "directoriesApplied", pending.value->>'probedAt' NULLS FIRST, pending.key LIMIT $3`,
    [nodeId, projectId, PROJECT_BATCH_SIZE, STOP_BATCH_SIZE]);
}

/**
 * R8-ENG-5：单批撤权停止 RPC 超时或未全确认时也推进持久探测游标，让后续批次轮转覆盖剩余目标。
 * 只写 probeAfter/probedAt，绝不确认、删除或改写任何未确认停止目标与目录收紧标记。
 */
export async function recordProjectRevocationProbe(
  tx: DbTx, nodeId: string, projectId: string, probeAfter: string,
): Promise<void> {
  await tx.query(`UPDATE worker_nodes SET agents_status = jsonb_set(agents_status, '{${PROJECT_REVOCATIONS_KEY}}',
    (agents_status->'${PROJECT_REVOCATIONS_KEY}') || jsonb_build_object($2::text,
      (agents_status->'${PROJECT_REVOCATIONS_KEY}'->$2::text) || jsonb_build_object('probeAfter', $3::text, 'probedAt', NOW())))
    WHERE id=$1 AND (agents_status->'${PROJECT_REVOCATIONS_KEY}') ? $2::text`, [nodeId, projectId, probeAfter]);
}

/** 每批只移除已被对应停止版本确认的目标，目录收紧且没有剩余停止时才删除待办。 */
export async function advanceProjectRevocation(
  tx: DbTx, nodeId: string, projectId: string, confirmed: Array<string | ConfirmedProjectRevocationStop>,
  directoriesApplied: boolean, probeAfter?: string,
): Promise<void> {
  const confirmedStops: ConfirmedProjectRevocationStop[] = confirmed.map((entry) =>
    typeof entry === 'string' ? { sessionId: entry } : entry);
  await tx.query(`WITH current AS (
      SELECT agents_status->'${PROJECT_REVOCATIONS_KEY}'->$2::text AS revocation
      FROM worker_nodes WHERE id=$1 AND (agents_status->'${PROJECT_REVOCATIONS_KEY}') ? $2::text FOR UPDATE
    ), remaining AS (
      SELECT revocation, COALESCE((SELECT jsonb_agg(stop ORDER BY stop->>'sessionId')
        FROM jsonb_array_elements(revocation->'stops') stop WHERE stop->>'needsAck'='true'
          AND NOT EXISTS (
            SELECT 1 FROM jsonb_array_elements($3::jsonb) done
            WHERE done->>'sessionId' = stop->>'sessionId'
              AND (done->>'stopEpoch' IS NULL OR done->>'stopEpoch' = stop->>'stopEpoch')
          )), '[]'::jsonb) AS stops FROM current
    )
    UPDATE worker_nodes n SET agents_status=jsonb_set(n.agents_status, '{${PROJECT_REVOCATIONS_KEY}}',
      CASE WHEN ($4::boolean OR remaining.revocation->'directoriesApplied' = 'true'::jsonb) AND remaining.stops='[]'::jsonb
        THEN (n.agents_status->'${PROJECT_REVOCATIONS_KEY}') - $2::text
        ELSE (n.agents_status->'${PROJECT_REVOCATIONS_KEY}') || jsonb_build_object($2::text,
          remaining.revocation || jsonb_build_object('stops', remaining.stops) ||
          CASE WHEN $4::boolean THEN jsonb_build_object('directoriesApplied', TRUE) ELSE '{}'::jsonb END ||
          CASE WHEN $5::text IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('probeAfter', $5::text, 'probedAt', NOW()) END)
      END)
    FROM remaining WHERE n.id=$1`, [nodeId, projectId, JSON.stringify(confirmedStops), directoriesApplied, probeAfter ?? null]);
}

/**
 * 旧 Worker 的明确中止或现行停止回执仍可补记在已删除项目的安装记录上。
 * 有 stopEpoch 时只精确匹配该版本并核对 runId；无 stopEpoch 的旧终态可匹配原 runId，
 * 或在停止未记录 runId 时按过期输入身份（clientMsgId/dispatchSeq + 可核对 runId）匹配。
 */
export async function confirmRevokedSessionStop(
  tx: DbTx, nodeId: string, sessionId: string, stopEpoch: string | null, runId: string | null,
  input?: { clientMsgId?: string | null; dispatchSeq?: string | null },
): Promise<void> {
  const clientMsgId = input?.clientMsgId ?? null;
  const dispatchSeq = input?.dispatchSeq ?? null;
  const [row] = await tx.query<{ project_id: string; stop_epoch: string | null }>(
    `SELECT pending.key AS project_id, stop->>'stopEpoch' AS stop_epoch FROM worker_nodes n
      CROSS JOIN LATERAL jsonb_each(n.agents_status->'${PROJECT_REVOCATIONS_KEY}') pending
      CROSS JOIN LATERAL jsonb_array_elements(pending.value->'stops') stop
      WHERE n.id=$1 AND stop->>'sessionId'=$2 AND stop->>'needsAck'='true'
        AND (
          ($3::text IS NOT NULL AND stop->>'stopEpoch'=$3
            AND (stop->>'runId' IS NULL OR stop->>'runId'=$4))
          OR ($3::text IS NULL AND (
            (stop->>'runId' IS NOT NULL AND stop->>'runId'=$4)
            OR (stop->>'runId' IS NULL AND $5::text IS NOT NULL AND (
              (stop->>'clientMsgId'=$5
                AND ($6::text IS NULL OR stop->>'dispatchSeq' IS NULL OR stop->>'dispatchSeq'=$6))
              OR EXISTS (
                SELECT 1 FROM jsonb_array_elements(
                  CASE WHEN jsonb_typeof(stop->'expiredInputs') = 'array' THEN stop->'expiredInputs' ELSE '[]'::jsonb END
                ) expired_input
                WHERE expired_input->>'clientMsgId'=$5
                  AND ($6::text IS NULL OR expired_input->>'dispatchSeq' IS NULL OR expired_input->>'dispatchSeq'=$6)
                  AND (expired_input->>'runId' IS NULL OR $4::text IS NULL OR expired_input->>'runId'=$4)
              )
            ))
          ))
        ) LIMIT 1`, [nodeId, sessionId, stopEpoch, runId, clientMsgId, dispatchSeq]);
  if (row) await advanceProjectRevocation(tx, nodeId, row.project_id, [{
    sessionId, ...(row.stop_epoch ? { stopEpoch: row.stop_epoch } : {}),
  }], false);
}
