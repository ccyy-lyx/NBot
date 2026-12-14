import type { DbTx } from '../db/index.js';

/** 安装级撤权记录在项目与会话级联删除后继续存在。仅 Hub 的控制通道读取。 */
export const PROJECT_REVOCATIONS_KEY = 'pendingCodeProjectRevocations';

export interface CodeProjectRevocation {
  projectId: string;
  directories: string[];
  stops: Array<{ sessionId: string; stopEpoch: string; runId: string | null; needsAck: boolean }>;
}

export async function recordProjectRevocation(tx: DbTx, nodeId: string, revocation: CodeProjectRevocation): Promise<void> {
  await tx.query(`UPDATE worker_nodes SET agents_status = jsonb_set(agents_status, '{${PROJECT_REVOCATIONS_KEY}}',
    COALESCE(agents_status->'${PROJECT_REVOCATIONS_KEY}', '{}'::jsonb) || jsonb_build_object($2::text,$3::jsonb)) WHERE id=$1`,
  [nodeId, revocation.projectId, JSON.stringify(revocation)]);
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

export async function confirmProjectRevocation(db: DbTx, nodeId: string, projectId: string): Promise<void> {
  await db.query(`UPDATE worker_nodes SET agents_status = jsonb_set(agents_status, '{${PROJECT_REVOCATIONS_KEY}}',
    (agents_status->'${PROJECT_REVOCATIONS_KEY}') - $2::text) WHERE id=$1 AND agents_status ? '${PROJECT_REVOCATIONS_KEY}'`,
  [nodeId, projectId]);
}

/** 旧 Worker 的明确中止或现行停止回执仍可补记在已删除项目的安装记录上。 */
export async function confirmRevokedSessionStop(
  tx: DbTx, nodeId: string, sessionId: string, stopEpoch: string | null, runId: string | null,
): Promise<void> {
  const [row] = await tx.query<{ pending: Record<string, CodeProjectRevocation> | null }>(
    `SELECT agents_status->'${PROJECT_REVOCATIONS_KEY}' AS pending FROM worker_nodes WHERE id=$1 FOR UPDATE`, [nodeId]);
  for (const revocation of Object.values(row?.pending ?? {})) {
    const stop = revocation.stops.find((item) => item.sessionId === sessionId);
    if (!stop?.needsAck || (stopEpoch !== null && stop.stopEpoch !== stopEpoch) ||
        (stopEpoch === null && !stop.runId) || (stop.runId && stop.runId !== runId)) continue;
    stop.needsAck = false;
    await recordProjectRevocation(tx, nodeId, revocation);
    return;
  }
}
