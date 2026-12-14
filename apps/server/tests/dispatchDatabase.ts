import { randomUUID } from 'node:crypto';
import pg from 'pg';

/** 可选的本机一次性 PostgreSQL 集群，每个探针独立建库，随测试集群一同回收。 */
export async function dispatchDatabaseUrl(): Promise<string> {
  const address = process.env.NBOT_DISPATCH_TEST_POSTGRES_URL;
  if (!address) return 'pglite://memory';
  const url = new URL(address);
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw new Error('仅允许本机隔离测试集群');
  const client = new pg.Client({ connectionString: address });
  await client.connect();
  try {
    const name = `dispatch_${randomUUID().replaceAll('-', '')}`;
    await client.query(`CREATE DATABASE ${name}`);
    url.pathname = `/${name}`;
    return url.toString();
  } finally {
    await client.end();
  }
}
