# Chat 费用估算方案设计（02）

> 对应 01：`.docs/NBot/01-NBot-Chat费用估算-需求说明.md`。
> 工作区根：`NBot` 仓库根目录。

## 1. 数据模型

新增表 `chat_model_prices`（迁移 `0034_chat_model_prices.sql`）：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | UUID PK | 主键 |
| `model` | VARCHAR(128) | 模型名，与 `chat_usage_ledger.model` 对应 |
| `currency` | VARCHAR(3) | `CNY` / `USD`，默认 `CNY` |
| `input_per_million` | NUMERIC(18,6) | 每 1M 输入 Token 单价 |
| `output_per_million` | NUMERIC(18,6) | 每 1M 输出 Token 单价 |
| `cached_input_per_million` | NUMERIC(18,6) NULL | 预留，v1 不计费 |
| `cache_write_per_million` | NUMERIC(18,6) NULL | 预留，v1 不计费 |
| `effective_from` | TIMESTAMPTZ | 生效时间 |
| `created_by` | UUID NULL | 创建人 |
| `created_at` | TIMESTAMPTZ | 创建时间 |

约束与索引：`UNIQUE(model, effective_from)`；`INDEX(model, effective_from DESC)`。

## 2. 共享契约（packages/shared/src/usage.ts）

```ts
export interface ChatUsageCostDto {
  currency: string;
  amount: number;
  pricedCalls: number;
}

// ChatUsageSummaryDto 增加（byModel 行同样带这两个字段）
costs?: ChatUsageCostDto[];
unpricedCalls?: number;

export interface ChatModelPriceDto {
  id: string;
  model: string;
  currency: string;
  inputPerMillion: number;
  outputPerMillion: number;
  cachedInputPerMillion: number | null;
  cacheWritePerMillion: number | null;
  effectiveFrom: string;
  createdAt: string;
}
```

费用字段只在主人请求时返回；家人响应不带 `costs`。

## 3. 计算

纯函数 `computeUsageCosts(rows)`：

- 每行取 `started_at` 之前最近一条价格；
- 仅 `usage_known=true` 且价格存在时计费；
- `amount = input_tokens / 1e6 * input_per_million + output_tokens / 1e6 * output_per_million`；
- 按 `currency` 分组求和；
- 无价格或未知用量的行计入 `unpricedCalls`。

聚合查询用 `LEFT JOIN LATERAL` 取每条调用当时的价格，避免逐行 N+1。

## 4. 接口

- `GET /api/v1/usage/chat/prices`（主人）→ `{ items: ChatModelPriceDto[] }`
- `PUT /api/v1/usage/chat/prices`（主人）→ 新增一条价格，body：`model, currency, inputPerMillion, outputPerMillion, cachedInputPerMillion?, cacheWritePerMillion?, effectiveFrom?`
- `DELETE /api/v1/usage/chat/prices/:id`（主人）
- 现有 `GET /api/v1/usage/chat`、`/summary` 增加 `costs`（仅主人）。

## 5. Web

- `ChatUsageCard`：主人可见费用汇总 chips（按币种）、按模型费用列、「设置单价」折叠区。
- 价格表单：模型、币种、输入/输出单价、生效时间；保存后刷新。
- 家人：不渲染费用区与价格入口。
- 空态/失败/未知均有中文文案，不显示假 0。

## 6. 风险与边界

- NUMERIC 从 pg 返回字符串，统一 `Number()`。
- 多币种不合并；UI 分币种展示。
- 价格按调用开始时间匹配，历史不重算。
- 不改 Token 账本写入路径，不影响聊天热路径。
