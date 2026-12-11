# NBot 已接入项目的清单式工作流升级 方案设计

> 本文档为阶段 2（`wf-design`）产物，依据 `.docs/NBot/01-NBot-需求说明.md` §3.16、D-63～D-69、Q-16～Q-17。
> **阅读说明**：第 1～4 章给人确认；第 5～7 章供开发与审查 AI 对齐。前后冲突时以前半截人话为准并停机确认。

---

## 第一部分：通俗方案说明（用户必读确认区）

### 1. 一句话看懂怎么实现

- 每个项目在 Hub 数据库保存“上次接入清单”：bundle 版本 + NBot 写入过的文件 SHA-256。
- 点「升级已接入工作流」先预览：目标不存在=新增；目标哈希等于上次 NBot 写入值=更新；目标已等于新版=已是新版；用户改过=跳过；没有清单元数据=跳过；上游删掉=保留不动。
- 用户确认后只写“新增/更新”两类；清单只记录成功写入的新哈希；用户改过、无清单、上游移除的文件一律不动。

### 2. 技术路线与选型决定

| 决策主题 | 候选方案对比 | 最终选定与理由 |
| --- | --- | --- |
| 清单存储 | A：Hub 数据库按项目一行；B：项目内隐藏 JSON；C：只存版本不存哈希 | **选 A**（D-63）：项目目录干净，Hub 可审计；B 会污染项目，C 无法判断用户是否改过。 |
| 升级方式 | A：先预览再确认；B：直接升级看结果 | **选 A**（D-64）：用户能预先看到将覆盖哪些文件。 |
| 老项目无清单 | A：已有文件全部跳过，只复制新增；B：强行接管当前哈希；C：全部拒绝 | **选 A**（D-65）：不误覆盖用户文件；接管另立入口。 |
| 上游移除文件 | A：保留不动并报告；B：自动删除；C：从清单移除当无清单 | **选 A**（D-66）：不替用户删文件。 |
| 文件哈希 | A：原始字节 SHA-256；B：归一 LF 后哈希；C：修改时间 | **选 A**（D-69）：换行变化按用户修改跳过，宁可少覆盖。 |

### 3. 界面原型 / 使用效果演示

- **原型文件**：[2026-12-11-工作流项目升级-原型.html](原型/2026-12-11-工作流项目升级-原型.html)（零依赖；可切换“有更新 / 无更新 / 老项目无清单 / 版本冲突”，支持深浅色）。
- **入口**：Code 工作区卡片菜单「升级已接入工作流」；复用现有“接入工作流”入口，不新增独立页面。

| 区域 | 用户看到什么 | 正常 / 空态 / 报错 |
| --- | --- | --- |
| 工作区菜单 | 「升级已接入工作流」 | 离线禁用；家人不渲染 Code 工作区 |
| 预览弹窗 | 当前版本、上次接入状态、分类汇总 chips、按分类分组的文件行、每行原因 | 有更新：可确认；无更新：确认禁用并显示“已是新版/跳过”；无清单：橙色提示“已有文件将跳过”；版本冲突：红色提示 + 重新预览 |
| 执行结果 | 新增/更新/失败数量、失败原因、已是最新/跳过数量 | 部分失败如实列出；不显示假成功 |
| 手机 390px | 底部弹层、内容可滚动、底部按钮固定 | 不横向溢出 |

**升级判定流程**：

```mermaid
flowchart LR
    A["点升级 → 预览"] --> B{"项目有上次清单？"}
    B -- "否" --> C["已有文件：跳过无清单；缺失文件：新增"]
    B -- "是" --> D{"目标文件存在？"}
    D -- "否" --> E["新增"]
    D -- "是" --> F{"目标哈希 = 新版内容？"}
    F -- "是" --> G["已是新版（不写）"]
    F -- "否" --> H{"目标哈希 = 上次 NBot 写入值？"}
    H -- "是" --> I["更新"]
    H -- "否" --> J["跳过：用户已修改"]
    C --> K["用户确认 → 只写新增/更新"]
    E --> K
    I --> K
    K --> L["报告 + 只把成功写入的新哈希写回清单"]
```

### 4. 局限、风险与待确认事项

- **已知局限**：老项目没有清单时不会接管已有文件，只能补新增；需要“接管”时另立入口。不做三路 diff、自动合并、自动提交、自动删除。
- **风险与兜底**：单文件失败继续处理其他文件并如实报告；清单只记录成功写入的新哈希；预览后 bundle 变化返回 409，不写文件；项目级单飞防止并发升级。
- **待确认事项**：

| 编号 | 状态 | 待确认项 | 本文默认 | 改口径影响 |
| --- | --- | --- | --- | --- |
| Q-16 | `获批按默认推进` | 是否为老项目提供“接管现有文件” | 本版不做；无清单已有文件全部跳过 | 影响老项目范围与 UI |
| Q-17 | `获批按默认推进` | 预览是否展示文件内容 diff | 只展示分类、路径、哈希摘要，不展示全文 diff | 影响预览体积与成本 |

---

## 第二部分：AI 与开发对齐附录（非技术人员可跳过）

### 5. 核心指标计算口径总表

本功能不涉及统计指标，本章不适用。

### 6. 数据模型、契约与目录规划

#### 6.1 数据结构

**Hub 新表 `code_workflow_injections`（迁移 `0022_code_workflow_injections.sql`）**：

```sql
CREATE TABLE IF NOT EXISTS code_workflow_injections (
  project_id UUID PRIMARY KEY REFERENCES authorized_projects(id) ON DELETE CASCADE,
  bundle_version VARCHAR(64) NOT NULL,
  manifest_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  injected_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_by UUID REFERENCES users(id) ON DELETE SET NULL
);
```

- `manifest_json`：`{ ".agents/skills/wf-plan/SKILL.md": "<sha256>", "AGENTS.md": "<sha256>" }`，只记录 NBot 成功写入过的文件。
- 项目删除时级联删除；项目重新接入时可重建。
- 不往目标项目写任何清单文件。

#### 6.2 接口 / RPC 契约

**共享 DTO（`packages/shared/src/code.ts`）**：

```ts
export type WorkflowUpgradeCategory =
  | 'add' | 'update' | 'latest' | 'modified'
  | 'unmanaged' | 'removed' | 'failed';

export interface WorkflowUpgradeFileReport {
  path: string;
  category: WorkflowUpgradeCategory;
  reason?: string;
}

export interface WorkflowUpgradeReport {
  bundleVersion: string;
  hasManifest: boolean;
  files: WorkflowUpgradeFileReport[];
  counts: Record<WorkflowUpgradeCategory, number>;
  manifest: Record<string, string>;
}

export const WorkflowUpgradeApplyReqSchema = z.object({
  confirmed: z.literal(true),
  expectedBundleVersion: z.string().trim().min(1).max(64),
});
```

**Hub HTTP**：

| 方法 / 路径 | 入参 | 出参 | 逻辑 |
| --- | --- | --- | --- |
| `POST /api/v1/code/projects/:id/workflow-upgrade/preview` | 无 | `WorkflowUpgradeReport` | 主人；Worker 在线；读项目清单；调 `workflow.upgrade_preview`；不写库、不写项目 |
| `POST /api/v1/code/projects/:id/workflow-upgrade` | `{ confirmed: true, expectedBundleVersion }` | `WorkflowUpgradeReport` | 主人；项目级单飞；先 `workflow.state` 校验版本，不一致 409；调 `workflow.upgrade`；成功 upsert 清单；失败不更新清单 |

**Worker RPC**：

| 方法 | 入参 | 出参 | 逻辑 |
| --- | --- | --- | --- |
| `workflow.upgrade_preview` | `targetDir`、`previousManifest` | `WorkflowUpgradeReport` | 只读分类；不写盘；不更新清单 |
| `workflow.upgrade` | `targetDir`、`previousManifest`、`expectedBundleVersion` | `WorkflowUpgradeReport` | 校验版本；执行新增/更新；单文件失败继续；返回新清单 |

**分类算法（Worker，预览与执行共用）**：

1. 从当前 bundle 的 `sourcePath` 取 `AGENTS.md + .agents/**` 全量受管文件，计算 `sourceHash`。
2. 目标不存在 → `add`；dryRun 不写；apply 写文件。
3. 目标存在：
   - `previousHash = previousManifest[rel]`；
   - `targetHash = sha256(target bytes)`；
   - `previousHash && targetHash === sourceHash` → `latest`；清单写 `sourceHash`；
   - `previousHash && targetHash === previousHash` → `update`；apply 写 `sourceHash`；
   - `previousHash` 其他情况 → `modified`；清单保留 `previousHash`；
   - 无 `previousHash` → `unmanaged`；清单不记录。
4. 上次清单有、当前 bundle 没有 → `removed`；保留文件与清单条目。
5. 写入失败 → `failed`；清单保留旧值；新增文件失败不写清单。
6. `hasManifest = Object.keys(previousManifest).length > 0`；`counts` 统计七类。

**安全与失败边界**：

- 目标目录必须通过 `pathGuard.assertAuthorized`；每个目标路径 canonical 后必须在 `targetDir` 内；拒绝符号链接/目录占用。
- 只覆盖“上次 NBot 写入且未改动”的文件；不删除；不自动提交。
- 写入前读旧字节；更新失败时尝试恢复旧内容，仍失败则报 `failed` 并保留旧清单，不谎报成功。
- 版本不一致返回 409（人话：工作流已更新，请重新预览），不写任何文件。
- Hub 按项目维护 `Set<projectId>` 单飞，防止同一项目并发升级。

#### 6.3 代码落点

| 类型 | 路径 | 说明 |
| --- | --- | --- |
| 修改 | `packages/worker/src/workflowEngine.ts` | 新增 `previewWorkflowUpgrade` / `applyWorkflowUpgrade`，复用 `listAllowedWorkflowFiles` 与路径守卫 |
| 修改 | `packages/worker/src/client.ts` | 新增 `workflow.upgrade_preview` / `workflow.upgrade` RPC |
| 修改 | `packages/shared/src/code.ts` | 新 DTO 与 apply 请求 schema |
| 新增 | `apps/server/drizzle/0022_code_workflow_injections.sql` | 新表 |
| 修改 | `apps/server/src/db/schema/code.ts` | `codeWorkflowInjections` |
| 修改 | `apps/server/src/routes/codeWorkflows.ts` | 预览/执行路由、清单读写、项目单飞 |
| 修改 | `apps/web/src/lib/api.ts` | `previewCodeWorkflowUpgrade` / `applyCodeWorkflowUpgrade` |
| 新增 | `apps/web/src/components/WorkflowUpgradeModal.tsx` | 预览、分类、确认、结果、版本冲突 |
| 修改 | `apps/web/src/components/CodeWorkspaceList.tsx` / `App.tsx` | 菜单入口与弹窗接线 |

### 7. 可靠性、测试接缝与交付自检

- **测试接缝**：
  - Worker：`workflowUpgrade.test.ts` 覆盖新增/更新/已是新版/已修改/无清单/上游移除/失败/dryRun/版本不一致/幂等/路径穿越。
  - Hub：`codeWorkflowUpgrade.test.ts` 覆盖 403、离线、预览不写库、apply 落库、版本冲突 409、并发 409、旧接口兼容。
  - Web：`workflowUpgradeModal.test.tsx` 覆盖有更新/无更新/无清单/版本冲突/确认成功/部分失败/390px。
- **真机项**：真实项目目录升级、用户手改文件不被覆盖、重启后清单仍在、生产库迁移 `0022`。
- **7 项自检**：01 §3.16/D-63～D-69/Q-16～Q-17/黄金样例 23～26 已覆盖；原型已确认；旧 `inject-workflow` 兼容；无项目元数据文件；无自动提交/删除；无占位符。
