# NBot 内置工作流 GitHub 手动更新 方案设计

> 本文档为阶段 2（`wf-design`）产物，依据 `01` 需求说明：`.docs/NBot/01-NBot-需求说明.md` §3.15、D-58～D-62。
> **阅读说明**：前半截（第 1~4 章）全部用大白话写给人确认；后半截（第 5~7 章）供开发与审查 AI 对齐用，非技术人员可跳过。**若前后两截含义冲突，以前半截人话内容为准并停机确认。**

---

## 第一部分：通俗方案说明（用户必读确认区）

### 1. 一句话看懂怎么实现

- **整体思路**：主力电脑上的 Worker 直连固定 GitHub 仓库，先取 `main` 的提交短号与文件清单，再逐个下载 `AGENTS.md + .agents/**`；校验 10 个核心文件、大小、超时与路径安全后，写入本机缓存并原子切换当前工作流。Hub 只保存来源、版本、提交短号、上次检查时间与失败原因，设置页按这些信息展示。
- **与既有系统的关系**：嵌入现有「设置 → 工作流管理」卡片，复用现有工作流校验、只读缓存挂载、零污染注入与本地源目录刷新；不改 Chat/Code 会话、审批、记忆与项目接入。
- **本期范围与非目标**：完整范围见 `01` §3.15；不做后台定时、任意 URL、私有仓库、分支选择、自动覆盖目标项目、自动删除旧缓存与动态技能目录。

### 2. 技术路线与选型决定

| 决策主题 | 候选方案对比（打开方式 / 成本 / 局限 / 退出成本） | 最终选定与理由 |
| --- | --- | --- |
| GitHub 内容拉取 | **A（选定）**：Node 自带 `fetch`，2 次 GitHub 接口（提交 + 文件树）+ 约 27 次原始文件下载；无新依赖；未登录接口 60 次/小时，手动检查一次远低于上限；换方式只改拉取层。<br>B：下载 tar.gz；1 次请求但要新增 tar 依赖或手写解析，包体与平台兼容要额外验证。<br>C：调用本机 git；依赖外部 git、临时目录、代理、凭据与清理，退出成本最高。<br>D：维持现状；只保留本地源目录刷新，无法满足需求。 | **选 A**。用户 2026-12-11 明确选择：不新增依赖，手动触发下请求量可忽略；按提交短号固定文件版本，保证同一次检查内容一致。 |
| 生效与回滚 | A：校验通过立即启用；回滚持久化，重启仍用内置。<br>B：先预览再启用；回滚只对当前运行生效。 | **选 A**。用户 2026-12-11 明确拍板（D-58、D-59）：固定仓库 + 仅手动 + 显示 SHA 已构成安全边界；回滚必须可预期。 |
| 状态存放 | A：Worker 本地 `active.json` 负责启动加载；Hub `workflow_bundle_state` 负责跨端展示与离线兜底。<br>B：只存 Hub；Worker 启动先连 Hub 再决定。<br>C：只存 Worker；Hub 每次查询 Worker。 | **选 A**。Worker 启动时 Hub 可能不可用，必须本地先加载；Hub 落库保证设置页离线也能看到上次状态。 |

### 3. 界面原型 / 使用效果演示

- **原型文件**：[2026-12-11-工作流GitHub同步-原型.html](原型/2026-12-11-工作流GitHub同步-原型.html)（零依赖单文件，双击打开；顶部可切换「正常 / 空态 / 报错 / 无权」，支持浅色/深色）。
- **风格基线**：沿用 NBot 现有主题变量（白底、`#efeff2` 外层、`#e8e8ec` 边框、炭黑主按钮、24px 圆角卡片、设置页左栏），不引入奶油橙等外部风格。

| 页面 / 视图 | 用户能在这里看到什么、点什么 | 正常态 / 空态 / 报错态怎么表现 | 尚属临时假设的标注 |
| --- | --- | --- | --- |
| 设置 → 工作流卡片 | 来源（GitHub / 本机缓存 / 随仓内置 / 本地源目录）、版本、`main@<sha>`、上次检查时间；「从 GitHub 检查更新」「回滚到内置」「查看注入内容」「本地源目录刷新」 | 正常：绿色成功提示；空态：显示内置、尚未检查、回滚禁用；报错：红色原因提示，当前版本不变；无权：整张卡片不渲染 | 状态区采用四格浅灰底；最终以 02 与现有组件复用为准 |
| 检查中 | 按钮禁用，显示「正在检查…」；其它工作流操作同时禁用 | 成功：更新来源/版本/SHA/时间；失败：保留当前版本并显示原因 | 不显示假进度条或假百分比 |
| 家人账号 | 看不到工作流卡片与任何 GitHub 入口 | 直接请求接口返回 403 与通俗中文提示 | 不泄露仓库地址、版本或错误详情 |

**核心业务流程（检查更新）**：

```mermaid
flowchart LR
    A["主人点“从 GitHub 检查更新”"] --> B{"主力电脑在线？"}
    B -- "否" --> C["提示离线，保留当前版本"]
    B -- "是" --> D["Worker 取 main 提交短号与文件清单"]
    D --> E{"接口/网络/大小/路径校验通过？"}
    E -- "否" --> F["保留当前版本，回写失败原因与检查时间"]
    E -- "是" --> G["下载 AGENTS.md + .agents/**"]
    G --> H{"10 个核心文件完整？"}
    H -- "否" --> F
    H -- "是" --> I["写临时目录 → 校验 → 写本机缓存"]
    I --> J["原子切换内存当前工作流"]
    J --> K["Hub 落库来源/版本/SHA/时间"]
    K --> L["设置页显示新版本，下一条消息生效"]
```

### 4. 局限、风险与待确认事项

- **已知局限与兜底**：
  - GitHub 未登录接口有 60 次/小时限制；本方案一次检查只用 2 次接口，原始文件走 `raw.githubusercontent.com`；遇到 403/429 显示「接口限流，请稍后再试」，保留当前版本，不做自动重试。
  - GitHub 直连在国内可能慢或失败；整次检查 15 秒总超时，失败保留当前版本；现有本地源目录刷新仍可用。
  - 上游仓库改为私有或删除时，按 404/403 处理，保留当前版本；本版不接私有仓库 token。
  - 旧缓存目录本版不自动删除；每个约 200KB，先保证不误复用，清理策略见 Q-14。
  - 上游新增未知技能只同步为资源，不进入工作流下拉；如需动态技能目录另立需求（Q-13）。
  - 供应链风险：固定仓库 + `main` + 仅手动 + 显示提交短号；不做后台自动更新，不自动覆盖项目文件。
- **待确认事项总表**：

| 编号 | 状态（`阻断开工` / `获批按默认推进`） | 待确认项 | 本文默认采用 | 改口径时只改哪里 |
| --- | --- | --- | --- | --- |
| Q-13 | `获批按默认推进` | 上游新增未内置技能是否自动进入下拉 | 只同步为资源，不新增可选项；下拉仍为 auto + 8 个 wf-* + none | 仅影响 Worker 技能目录与 Web 下拉；不改同步与缓存 |
| Q-14 | `获批按默认推进` | 旧 GitHub 缓存目录清理策略 | 本批不自动删除；阶段 3/4 再定保留数量与时机 | 仅影响 `%NBOT_HOME%/workflows/coding_flow/` 磁盘策略 |
| Q-15 | `获批按默认推进` | GitHub 未登录接口限流与仓库不可用的处理 | 不接 token；403/429/404 显示人话原因并保留当前版本，手动重试 | 仅影响 Worker 错误映射与设置页文案 |

---

## 第二部分：AI 与开发对齐附录（非技术人员可跳过）

> 本部分遵循 `.agents/rules/通用工程与表达底线.md` 与 `.agents/rules/项目基线.md`；重点遵守：Code 权限分级零误改、内置 coding_flow 零污染、长内容摘要与脱敏、关键落库路径集成测试。

### 5. 核心指标计算口径总表

本功能不涉及统计 / 报表 / 大屏指标，本章不适用。

### 6. 数据模型、契约与目录规划

#### 6.1 数据结构 / 存储设计

**A. Worker 本地状态文件** `%NBOT_HOME%/workflows/coding_flow/active.json`：

```json
{
  "sourceKind": "github",
  "bundleVersion": "cf-9679704bc3ba",
  "sourcePath": "C:\\Users\\me\\.nbot\\workflows\\coding_flow\\cf-9679704bc3ba",
  "upstreamRef": "main@a5dd882",
  "checkedAt": "2026-12-11T10:30:00.000Z",
  "lastError": null
}
```

- `sourceKind`：`github` / `cache` / `builtin` / `local`。
- `bundleVersion`：全量哈希版本（P1-1 已实现）。
- `sourcePath`：当前实际加载目录；`github`/`cache` 指向缓存目录，`builtin` 指向随仓副本，`local` 指向本地源目录。
- `upstreamRef`：`main@<7 位提交短号>`；非 GitHub 来源为 `null`。
- `checkedAt`：最近一次检查 / 切换时间（ISO）。
- `lastError`：最近一次失败的人话原因；成功时清空。
- **写入**：临时文件 + `rename` 覆盖；读取失败 / JSON 损坏 / 版本目录不安全时回退随仓内置，并把原因写入 `lastError`。
- **启动顺序**：读 `active.json` → `sourceKind=builtin` 直接加载内置；`github`/`cache` 加载 `<version>` 缓存目录；`local` 加载 `sourcePath`；任一失败回退内置。启动过程不联网。

**B. Hub 表 `workflow_bundle_state`（迁移 `0021_workflow_bundle_github.sql`）**：

```sql
ALTER TABLE workflow_bundle_state
  ADD COLUMN IF NOT EXISTS source_kind VARCHAR(16) NOT NULL DEFAULT 'builtin',
  ADD COLUMN IF NOT EXISTS upstream_ref VARCHAR(128),
  ADD COLUMN IF NOT EXISTS last_checked_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS last_error TEXT;
```

- 迁移编号用 `0021`，避开 T3Code 计划预留的 `0019/0020`；按现有 `_nbot_migrations` 文件名顺序执行。
- 现有行默认 `source_kind='builtin'`；Worker 首次连接后由 `workflow.state` 同步纠正。
- 不新增表；`source_path`、`bundle_version`、`skills_json`、`refreshed_at` 保留。

#### 6.2 接口 / 命令 / 模块契约

**公共约定**：前缀 `/api/v1`；全部 `guards.requireOwner`；统一 `createSuccess` / `AppError`；时间一律 ISO 字符串；错误必须带人话 `userMessage`，不把 GitHub 英文报错直接抛给前端。

**共享 DTO（`packages/shared/src/code.ts`）**：

```ts
export type WorkflowSourceKind = 'github' | 'cache' | 'builtin' | 'local';

export interface WorkflowBundleDto {
  sourcePath: string;
  sourceKind: WorkflowSourceKind;
  bundleVersion: string;
  upstreamRef: string | null;
  lastCheckedAt: string | null;
  lastError: string | null;
  skills: WorkflowSkillMeta[];
  refreshedAt: string;
}
```

**Hub HTTP 接口**：

| 方法 / 路径 | 入参 | 出参 | 核心逻辑与异常 |
| --- | --- | --- | --- |
| `GET /api/v1/code/workflows` | 无 | `WorkflowBundleDto` | 确保单例行存在；Worker 在线时先调 `workflow.state`（2 秒超时）并 upsert DB，再返回；Worker 离线/失败回退 DB 上次状态 |
| `POST /api/v1/code/workflows/check-github` | 无 | `WorkflowBundleDto` | Worker 离线返回 409；调用 `workflow.check_github`（20 秒超时）；成功 upsert 来源/版本/SHA/时间/清空错误；失败先写 `last_checked_at` + `last_error` 再返回 400/502 + 人话原因 |
| `POST /api/v1/code/workflows/use-builtin` | 无 | `WorkflowBundleDto` | Worker 离线返回 409；调用 `workflow.use_builtin`；upsert `source_kind='builtin'`、`upstream_ref=NULL`、清空错误 |
| `POST /api/v1/code/workflows/refresh` | `{ sourcePath?: string }` | `WorkflowBundleDto` | 保留现有本地源目录刷新；成功后 upsert `source_kind='local'`、`upstream_ref=NULL`、`last_checked_at=NOW()`、清空错误 |

**Worker RPC**：

| 方法 | 入参 | 出参 | 核心逻辑与异常 |
| --- | --- | --- | --- |
| `workflow.state` | 无 | `{ state, skills }` | 返回当前内存状态；不触发网络 |
| `workflow.check_github` | 无 | `{ state, skills }` | 单飞锁；调 `githubWorkflowSource` 拉取 → 校验 → `WorkflowBundleMount.prepare` 写缓存 → `validateAndLoadWorkflowBundle` 得完整 bundle → 切换 `this.bundle` → 写 `active.json`；失败只写 `active.json.lastError/checkedAt`，不改 bundle |
| `workflow.use_builtin` | 无 | `{ state, skills }` | 加载随仓内置 → 切换 → 写 `active.json`（`sourceKind=builtin`）；缓存保留 |
| `workflow.refresh` | `{ sourcePath?: string }` | 现有字段 + `{ state }` | 保留现有本地刷新；成功后写 `active.json`（`sourceKind=local`） |

**GitHub 拉取模块（`githubWorkflowSource.ts`）**：

1. `GET https://api.github.com/repos/ccyy-lyx/coding_flow/commits/main` → `sha`（提交短号来源）与 `commit.tree.sha`。
2. `GET https://api.github.com/repos/ccyy-lyx/coding_flow/git/trees/<treeSha>?recursive=1` → 文件清单；`truncated=true` 直接失败。
3. 只保留 `path === 'AGENTS.md' || path.startsWith('.agents/')` 且 `type === 'blob'`；拒绝 `mode=120000`（符号链接）与 `160000`（子模块）；拒绝绝对路径、`..`、反斜杠、NUL、空段。
4. 逐文件 `GET https://raw.githubusercontent.com/ccyy-lyx/coding_flow/<commitSha>/<path>`（路径段 `encodeURIComponent`），并发 4。
5. 总超时 15 秒、总大小 5MB、单文件 1MB；任一超限失败。
6. 写入 `%NBOT_HOME%/workflows/coding_flow/.download-<uuid>/`，调用 `WorkflowBundleMount.prepare(tempDir)` 生成 `cf-<hash>` 缓存；再 `validateAndLoadWorkflowBundle(prepared.dir)` 得到注入所需 bundle；最后删除临时目录。
7. 失败原因映射：`403/429` → 「GitHub 接口限流或拒绝访问，请稍后重试」；`404` → 「仓库或 main 分支不存在」；超时 → 「网络超时（15 秒）」；缺核心文件 → 列出缺失项；路径/符号链接 → 「上游包含不安全路径，已拒绝」；大小超限 → 「上游包体超过 5MB 上限」。

#### 6.3 代码落点与模块边界

| 类型 | 路径 | 说明 |
| --- | --- | --- |
| 新增 | `packages/worker/src/runtime/githubWorkflowSource.ts` | GitHub 拉取、路径/大小/超时校验、错误映射；可注入 `fetchImpl` 便于测试 |
| 新增 | `packages/worker/src/runtime/workflowState.ts` | `active.json` 读写、安全版本路径校验、启动加载与回退 |
| 修改 | `packages/worker/src/client.ts` | 启动加载状态；新增 3 个 RPC；扩展 `workflow.refresh`；单飞锁与状态写回 |
| 修改 | `packages/shared/src/code.ts` | `WorkflowSourceKind`、`WorkflowBundleDto` 新字段 |
| 修改 | `apps/server/src/db/schema/code.ts` | `workflowBundleState` 新列 |
| 新增 | `apps/server/drizzle/0021_workflow_bundle_github.sql` | 4 个可空/默认列，向前兼容 |
| 修改 | `apps/server/src/routes/codeWorkflows.ts` | 3 个新路由 + GET 同步 + DTO 映射 + 失败落库 |
| 修改 | `apps/web/src/lib/api.ts` | `checkCodeWorkflowsGithub` / `useBuiltinCodeWorkflows` |
| 修改 | `apps/web/src/components/NotifyChannelCard.tsx` | 来源/版本/SHA/时间/错误展示；两个新按钮；忙碌态与禁用 |
| 复用 | `packages/worker/src/runtime/workflowBundle.ts` | `WorkflowBundleMount.prepare` 写缓存、整树哈希、只读与路径安全检查 |
| 复用 | `packages/worker/src/workflowEngine.ts` | `validateAndLoadWorkflowBundle` 10 文件校验与全量哈希（P1-1） |

**保护禁区**：不改 `workflowEngine` 的注入/零污染行为；不写目标项目 `.agents/` 或 `AGENTS.md`；不把 GitHub 内容或凭据上传 Hub；不改现有本地源目录刷新语义。

### 7. 可靠性、测试接缝与交付自检

- **原子性与并发**：下载到临时目录 → 校验 → `prepare` 写缓存 → 再切换 `this.bundle`；任一步失败保留旧 bundle。`workflow.check_github` 单飞锁，重复点击返回「正在检查，请稍候」，前端同时禁用按钮。
- **超时与降级**：整次检查 15 秒总超时（并发 4）；不做自动重试；失败保留当前版本并记录 `lastError`/`lastCheckedAt`；本地源目录刷新仍可用。
- **安全**：固定仓库/分支；不接任意 URL、私有 token、后台定时；只允许 `AGENTS.md` 与 `.agents/**`；拒绝符号链接、子模块、路径穿越、绝对路径、反斜杠与 NUL；5MB / 单文件 1MB 上限；缓存版本目录必须匹配安全版本正则并位于 `workflows/coding_flow` 下。
- **权限与隐私**：所有 HTTP 接口仅主人；家人 403 且页面不渲染卡片；Hub 日志与前端不出现 GitHub 英文堆栈；不上传任何项目文件或凭据。
- **兼容**：新 DTO 字段可空，旧 Worker/旧 Hub 缺字段时 Web 默认 `sourceKind='builtin'`、`upstreamRef/lastCheckedAt/lastError=null`；旧客户端忽略新字段；旧 `workflow.refresh` 字段保留。
- **测试接缝**：
  - Worker 单元：`githubWorkflowSource.test.ts`（成功、403/429、404、超时、缺核心文件、树截断、符号链接/子模块、路径穿越、5MB/1MB、CRLF/BOM 版本、未知 `.agents` 文件同步）。
  - Worker 状态：`workflowState.test.ts`（默认内置、GitHub 缓存启动、local 启动、损坏缓存回退、回滚持久化、active.json 损坏回退）。
  - Hub 集成：`codeWorkflowsGithub.test.ts`（主人 200/家人 403、成功 upsert、失败保留版本并写 last_error、回滚、GET 从 Worker 同步、老数据默认值）。
  - Web：`codeWorkflowGithub.test.tsx`（四种来源展示、按钮忙碌/禁用、成功/失败提示、本地兜底仍可用、390px 不溢出）。
  - 不依赖真实 GitHub 的 CI；真机验证项：真实仓库 `main@<sha>` 拉取、断网/404/限流、重启 Worker 仍用缓存、回滚后重启仍内置。

#### 交付前 7 项自检结果

| 序号 | 自检项 | 结果与说明 |
| --- | --- | --- |
| 1 | `01` 需求、黄金样例与用户本轮指令 100% 落实（推翻项已回写 `01`） | 通过：01 §3.15、D-58～D-62、Q-13/Q-14/Q-15、黄金样例 19～22 已覆盖 |
| 2 | 前半截纯人话可读，与后半截技术附录语义完全一致 | 通过：来源/版本/SHA/回滚/失败保留口径一致 |
| 3 | 触发选型时已通过决策卡确认，新项目已同步生成 `项目基线.md` | 通过：GitHub 拉取选 A，用户 2026-12-11 确认；老项目沿用基线，无需新建 |
| 4 | 带界面已确认三态单文件原型（含假设标签）；无界面已给输入/输出样例 | 通过：原型含正常/空态/报错/无权四态与假设标签，用户确认交互与平台风格 |
| 5 | 完全遵守 `通用工程与表达底线.md` 与 `项目基线.md` 全部专属红线 | 通过：零污染、权限分级、脱敏、长内容上限、关键落库集成测试均覆盖 |
| 6 | 已明确可靠性边界、测试接缝与不可静态核验项 | 通过：15 秒/5MB/单飞/原子切换/失败保留；真机项已列 |
| 7 | 正文无 `〈…〉` 占位符残留，`Q-xx` 与状态清晰闭环 | 通过：无占位符；Q-13～Q-15 均为 `获批按默认推进` |
