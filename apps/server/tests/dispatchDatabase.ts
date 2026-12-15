import { randomUUID } from 'node:crypto';
import { afterEach } from 'vitest';
import pg from 'pg';
import { parse as parseConnectionString } from 'pg-connection-string';

/** 只允许字面回环地址与显式端口。驱动收到重新构造的连接串，不接收原 URL 的覆盖参数。 */
export function isolatedDispatchDatabase(address: string): URL {
  const url = new URL(address);
  const parsed = parseConnectionString(address);
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !['127.0.0.1', '[::1]'].includes(url.hostname) ||
      !url.port || !url.pathname.slice(1) || url.search || url.hash || parsed.host !== url.hostname.replace(/^\[|\]$/g, '') ||
      Number(parsed.port) !== Number(url.port)) {
    throw new Error('仅允许无查询覆盖项、显式端口的本机隔离测试集群');
  }
  return url;
}

const databases: Array<{ admin: string; name: string }> = [];
async function dropDatabase({ admin, name }: { admin: string; name: string }) {
  const client = new pg.Client({ connectionString: admin, connectionTimeoutMillis: 5000, statement_timeout: 15_000 });
  try {
    await client.connect();
    await client.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  } finally {
    await client.end();
  }
}

// 每个用例结束就清理它创建的库，避免多个 DROP 的检查点累计到整份测试文件末尾。
afterEach(async () => {
  const leftovers = databases.splice(0);
  for (const database of leftovers) await dropDatabase(database);
});

/** 可选的本机一次性 PostgreSQL 集群，每个探针独立建库，测试文件结束后清理。 */
export async function dispatchDatabaseUrl(registerCleanup?: (cleanup: () => Promise<void>) => void): Promise<string> {
  const address = process.env.NBOT_DISPATCH_TEST_POSTGRES_URL;
  if (!address) return 'pglite://memory';
  const url = isolatedDispatchDatabase(address);
  const admin = url.toString();
  const client = new pg.Client({ connectionString: url.toString() });
  await client.connect();
  try {
    const name = `dispatch_${randomUUID().replaceAll('-', '')}`;
    await client.query(`CREATE DATABASE ${name}`);
    if (registerCleanup) registerCleanup(() => dropDatabase({ admin, name }));
    else databases.push({ admin, name });
    url.pathname = `/${name}`;
    return url.toString();
  } finally {
    await client.end();
  }
}
