/**
 * 数据库迁移命令行入口（npm run db:migrate）
 * 职责：连接环境变量指定的 PostgreSQL 16（或本地 PGlite）并按顺序执行增量 DDL 迁移。
 */
import { createDbContext, getSearchIndexStatus } from './index.js';

async function main() {
  const ctx = await createDbContext();
  try {
    const applied = await ctx.runMigrations();
    const searchIndex = await getSearchIndexStatus(ctx);
    const msg =
      applied.length > 0
        ? `迁移完成（驱动：${ctx.driver}），本次执行：${applied.join(', ')}\n`
        : `数据库已是最新状态（驱动：${ctx.driver}），无需新增迁移。\n`;
    process.stdout.write(msg);
    process.stdout.write(
      `搜索索引：${
        searchIndex.ready
          ? '就绪'
          : `降级${searchIndex.reason ? `（${searchIndex.reason}）` : ''}`
      }\n`
    );
  } finally {
    await ctx.close();
  }
}

main().catch((err) => {
  console.error('数据库迁移失败：', err);
  process.exit(1);
});
