# Chat 费用估算实现切片计划（03）

> 对应：`01-NBot-Chat费用估算-需求说明.md`、`02-NBot-Chat费用估算-方案设计.md`
> 工作区根：`NBot` 仓库根目录。
> 执行模式：`auto`（项目基线默认）；人工验收后置。

## 切片总览

| 编号 | 标题 | 仓库 | 做完你能看到/点到什么 | 依赖 |
| --- | --- | --- | --- | --- |
| S1 | 价格表、共享契约与计价纯函数 | `apps/server` + `packages/shared` | 数据库能存多版本单价；纯函数单测覆盖折算与取价 | 无 |
| S2 | 价格 CRUD 与用量费用聚合 API | `apps/server` | 主人可新增/删除价格；用量接口返回分币种费用；家人不返回费用 | S1 |
| S3 | 设置页费用展示与单价管理 | `apps/web` | 用量卡片显示估算费用/未知，主人可维护单价 | S2 |
| S4 | 回归与收口 | 全仓 | typecheck / lint / 定向测试全绿；文档回写 | S1–S3 |

## S1 价格表、共享契约与计价纯函数

- 迁移 `apps/server/drizzle/0034_chat_model_prices.sql`；
- `apps/server/src/db/schema/chat.ts` 增加 `chatModelPrices`；
- `packages/shared/src/usage.ts` 增加 `ChatUsageCostDto` / `ChatModelPriceDto`，扩展 summary；
- `apps/server/src/services/chatPricing.ts`：
  - `roundCost(value)`：6 位小数；
  - `computeUsageCost({ inputTokens, outputTokens }, price)`；
  - `pickEffectivePrice(prices, startedAt)`；
  - `aggregateCosts(rows)`。
- 验证：`npx vitest run apps/server/tests/chatPricing.test.ts`。

## S2 价格 CRUD 与用量费用聚合 API

- `apps/server/src/routes/usage.ts`：
  - `GET/PUT/DELETE /api/v1/usage/chat/prices`，仅主人；
  - 列表与汇总接口用 `LEFT JOIN LATERAL` 取每次调用生效价格；
  - 主人附加 `costs`；家人不附加；
- 验证：`npx vitest run apps/server/tests/chatPricing.test.ts apps/server/tests/chatUsage.test.ts`。

## S3 设置页费用展示与单价管理

- `apps/web/src/lib/api.ts`：新增价格 CRUD 方法；
- `apps/web/src/components/ChatUsageCard.tsx`：
  - 主人：费用 chip、模型表「估算」列、单价设置折叠区；
  - 家人：全部隐藏；
  - 未知态不补 0。
- 验证：`npx vitest run apps/web/tests/chatUsageCard.test.tsx`（若不存在则新增组件测试）。

## S4 回归与收口

- `npm run typecheck`、`npm run lint`；
- 定向测试：`apps/server/tests/chatPricing.test.ts`、`chatUsage.test.ts`、`apps/web/tests/chatUsageCard.test.tsx`；
- 回写 03 账本与总计划；人工验收后置。

## 状态账本

| 切片 | 状态 | 证据 |
| --- | --- | --- |
| S1 | 已完成 | 迁移 `0034_chat_model_prices.sql`、schema、共享契约、`chatPricing.ts`；`chatPricing.test.ts` 4/4 |
| S2 | 已完成 | 价格 CRUD 与用量费用聚合；`chatCosts.test.ts` 1/1、`chatUsage.test.ts` 4/4 |
| S3 | 已完成 | `ChatUsageCard` 费用展示与单价管理；`chatUsageCard.test.tsx` 4/4 |
| S4 | 已完成 | `@nbot/shared` / `@nbot/server` / `@nbot/web` / `@nbot/worker` typecheck 通过；变更文件 eslint 通过；定向测试 13/13（chatPricing 4、chatCosts 1、chatUsage 4、chatUsageCard 4） |
