import type { DbTx } from '../db/index.js';
import { invalidateAttentionVisibility } from './codeAttention.js';

/** 安装级撤权记录在项目与会话级联删除后继续存在。仅 Hub 的控制通道读取。 */
export const PROJECT_REVOCATIONS_KEY = 'pendingCodeProjectRevocations';
const PROJECT_BATCH_SIZE = 4;
const STOP_BATCH_SIZE = 16;

export interface CodeProjectRevocation {
  projectId: string;
  stops: Array<{ sessionId: string; stopEpoch: string; runId: string | null; needsAck: boolean }>;
  directoriesApplied?: boolean;
}

export async function recordProjectRevocation(
  tx: DbTx,
  nodeId: string,
  revocation: CodeProjectRevocation,
  removedSessionIds?: string[]
) {
  await tx.query(`UPDATE worker_nodes SET agents_status = jsonb_set(agents_status, '{${PROJECT_REVOCATIONS_KEY}}',
    COALESCE(agents_status->'${PROJECT_REVOCATIONS_KEY}', '{}'::jsonb) || jsonb_build_object($2::text,$3::jsonb)) WHERE id=$1`,
  [nodeId, revocation.projectId, JSON.stringify(revocation)]);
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

/** 每批只移除确已确认的目标，目录收紧且没有剩余停止时才删除待办。 */
export async function advanceProjectRevocation(
  tx: DbTx, nodeId: string, projectId: string, confirmed: string[], directoriesApplied: boolean, probeAfter?: string,
): Promise<void> {
  await tx.query(`WITH current AS (
      SELECT agents_status->'${PROJECT_REVOCATIONS_KEY}'->$2::text AS revocation
      FROM worker_nodes WHERE id=$1 AND (agents_status->'${PROJECT_REVOCATIONS_KEY}') ? $2::text FOR UPDATE
    ), remaining AS (
      SELECT revocation, COALESCE((SELECT jsonb_agg(stop ORDER BY stop->>'sessionId')
        FROM jsonb_array_elements(revocation->'stops') stop WHERE stop->>'needsAck'='true'
          AND NOT (stop->>'sessionId' = ANY($3::text[]))), '[]'::jsonb) AS stops FROM current
    )
    UPDATE worker_nodes n SET agents_status=jsonb_set(n.agents_status, '{${PROJECT_REVOCATIONS_KEY}}',
      CASE WHEN ($4::boolean OR remaining.revocation->'directoriesApplied' = 'true'::jsonb) AND remaining.stops='[]'::jsonb
        THEN (n.agents_status->'${PROJECT_REVOCATIONS_KEY}') - $2::text
        ELSE (n.agents_status->'${PROJECT_REVOCATIONS_KEY}') || jsonb_build_object($2::text,
          remaining.revocation || jsonb_build_object('stops', remaining.stops) ||
          CASE WHEN $4::boolean THEN jsonb_build_object('directoriesApplied', TRUE) ELSE '{}'::jsonb END ||
          CASE WHEN $5::text IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('probeAfter', $5::text, 'probedAt', NOW()) END)
      END)
    FROM remaining WHERE n.id=$1`, [nodeId, projectId, confirmed, directoriesApplied, probeAfter ?? null]);
}

/** 旧 Worker 的明确中止或现行停止回执仍可补记在已删除项目的安装记录上。 */
export async function confirmRevokedSessionStop(
  tx: DbTx, nodeId: string, sessionId: string, stopEpoch: string | null, runId: string | null,
): Promise<void> {
  const [row] = await tx.query<{ project_id: string }>(
    `SELECT pending.key AS project_id FROM worker_nodes n
      CROSS JOIN LATERAL jsonb_each(n.agents_status->'${PROJECT_REVOCATIONS_KEY}') pending
      CROSS JOIN LATERAL jsonb_array_elements(pending.value->'stops') stop
      WHERE n.id=$1 AND stop->>'sessionId'=$2 AND stop->>'needsAck'='true'
        AND (($3::text IS NULL AND stop->>'runId' IS NOT NULL) OR stop->>'stopEpoch'=$3)
        AND (stop->>'runId' IS NULL OR stop->>'runId'=$4) LIMIT 1`, [nodeId, sessionId, stopEpoch, runId]);
  if (row) await advanceProjectRevocation(tx, nodeId, row.project_id, [sessionId], false);
}
