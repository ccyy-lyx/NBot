# NBot 模型能力目录方案设计

> 本文档为阶段 2（`wf-design`）产物，依据 `01` 需求说明：`.docs/NBot/01-NBot-需求说明.md` §3.11 与 D-20~D-31。
> **状态**：已确认（2026-12-09）；原型与方案作为阶段 3 切片与阶段 4 执行的基线。
> **阅读说明**：前半截（第 1~4 章）全部用大白话写给人确认；后半截（第 5~7 章）供开发与审查 AI 对齐用，非技术人员可跳过。**若前后两截含义冲突，以前半截人话内容为准并停机确认。**

---

## 第一部分：通俗方案说明（用户必读确认区）

### 1. 一句话看懂怎么实现

- **整体思路**：主力电脑上的本地 Worker 向每个代码助手要一份“它现在真实支持哪些模型、每个模型支持哪些档位”的目录；Hub 只做缓存、校验与账号级偏好存储；网页、桌面、手机都从 Hub 读同一份目录和偏好，渲染时只显示该模型真实声明过的选项。
- **与既有系统的关系**：嵌入现有 M9 Code 工作台与设置页，复用已有的 `code.capabilities` 探测通道、`agents_status` 缓存、会话设置接口与审批/权限体系；不改 Chat、记忆、备份与权限判定逻辑。
- **本期范围与非目标**：范围见 `01` §3.11；不做自定义模型、不做额度查询、不做自动选模型/自动降级、不做跨助手统一模型命名。

### 2. 技术路线与选型决定

| 决策主题 | 候选方案对比（打开方式 / 成本 / 局限 / 退出成本） | 最终选定与理由 |
| --- | --- | --- |
| Cursor 的 Context / Fast 取数 | **方案 A（推荐）**：加 `@cursor/sdk` 可选依赖，动态加载；没装或未登录时回退 `cursor-agent models`，只列模型并提示“无法读取上下文/快速档”。方案 B：只用 `cursor-agent models`，不引入 SDK；Cursor 永远没有 Context/Fast。方案 C：维持现状；Cursor 模型列表可能仍为空。 | **已拍板方案 A**。用户明确选定：要满足 D-20 的完整对齐，接受安装包增大与 Cursor 条款约束；SDK 是闭源授权，发布前需按 Q-06 确认是否随安装包内置。 |
| Claude 的档位来源 | **方案 A（推荐）**：构建时打包 T3 Code 的 MIT 模型清单快照，附来源/版本；需要时在设置里手动“检查更新”。方案 B：每次运行时从 GitHub 拉取，失败回退内置快照。方案 C：只打包，不提供更新入口。 | **已拍板方案 A**。用户明确选定：国内网络下优先稳定与离线可用，手动更新作为兜底；清单只描述能力，不用于模型列表兜底（D-22）。 |
| 模型偏好存储 | **方案 A（推荐）**：新表 `code_model_preferences`，按“用户 + 助手”一行，隐藏/收藏/排序各存 JSON 数组，带 revision 防并发覆盖。方案 B：给 `users` 加 `settings` JSONB，零新表但整块 JSON 并发写有覆盖风险。方案 C：存浏览器本地，换端丢失，违背 D-27。 | **采用方案 A**。理由：按助手拆行、查询清晰、支持 revision 冲突检测；迁移只做向前兼容新增，不动历史表。 |
| 目录缓存与协议 | **方案 A（推荐）**：扩展既有 `agents_status.capabilities` 与 `code.capabilities` RPC，新增字段全部可选，旧 Worker 不传也能工作。方案 B：新增独立 `code.modelCatalog` RPC 与缓存表，结构更干净但改动面大。 | **采用方案 A**。理由：复用现有能力目录链路，Hub/Worker 协议保持向后兼容，降低回归面。 |
| 会话内切换生效 | **方案 A（推荐）**：给 `AgentSession` 增加可选 `setOptions()`；能原地切就原地切，不能才关闭并按原生引用续接，续接失败才新建并提示。方案 B：一律关闭重建。 | **采用方案 A**。理由：满足 D-28“优先原地切、不行才重建并提示”，尽量不丢上下文；方案 B 已在 `01` 被否决。 |
| 自定义模型 | 方案 A：本期不做；方案 B：只允许手动加模型 ID；方案 C：手动加 ID 并自定义档位。 | **采用方案 A**（D-30）。选择器只列助手真实返回的模型，避免绕过“provider 声明才显示”。 |

### 3. 界面原型 / 使用效果演示

- **可交互三态原型**：`.docs/NBot/原型/model-capability-prototype.html`（双击浏览器打开，顶部可切换「正常 / 无数据 / 报错」，已用 `01` 黄金样例 6、7 与失败样例 2 的数据）
- **页面区域与核心交互一览**：

| 页面 / 视图 | 用户能在这里看到什么、点什么 | 正常态 / 空态 / 报错态怎么表现 | 尚属临时假设的标注 |
| --- | --- | --- | --- |
| 新会话页 · 模型选择器 | 当前助手的模型列表；每行右侧显示 Reasoning / Context / 标准-快速 的当前值；点模型选中并在下方展开该模型的档位控件；支持搜索、刷新、收藏置顶 | 正常：目录与档位完整；空态：显示“该助手暂未返回模型”与刷新按钮；报错：显示未登录/超时/版本不支持的具体原因，保留上次结果并标“可能已过期” | 假设：ACP 系助手需先选模型，才能看到该模型的 Context/Fast（协议限制） |
| 会话内 · 模型弹层 | 与新建会话同一套选择器；改模型/档位后点“应用”，下一条消息生效；若助手不支持原地切，提示“会话已重建，可能丢失部分上下文” | 正常：应用后标签更新；空态：保留当前选择并提示不可刷新；报错：非法档位被拒绝并说明原因 | 假设：原地切失败时才重建，且不重放已执行工具 |
| 设置 · 智能体提供方 · 模型 | 按助手分组列出全部探测到的模型；每行一个显示开关、收藏星标、上下排序；底部“已在选择器中隐藏”分组；全部显示/全部隐藏；超过 8 个出现过滤框 | 正常：开关即时生效；空态：该助手未探测到模型时显示原因与“重新探测”；报错：无权限/离线时只读展示并提示 | 假设：偏好按账号同步，家人账号看不到主人的设置 |
| 手机端底部弹层 | 模型列表、档位控件与“应用”按钮全宽展示；设置页提供“管理隐藏模型”入口 | 正常：底部弹层可滚动；空态/报错：文案与桌面一致，按钮不溢出 | 无 |

- **核心业务流程图**：

```mermaid
flowchart LR
    A["打开模型选择器或设置页"] --> B{"Hub 有 60 秒内缓存?"}
    B -- "有" --> C["直接返回缓存目录"]
    B -- "没有" --> D["向在线 Worker 请求探测"]
    D --> E{"探测成功?"}
    E -- "成功" --> F["缓存目录并就地更新界面"]
    E -- "失败" --> G{"有上次成功结果?"}
    G -- "有" --> H["返回上次结果并标可能已过期"]
    G -- "没有" --> I["显示未登录/超时/版本不支持的具体原因"]
    F --> J["按模型渲染它声明的档位"]
    H --> J
    J --> K["用户选模型与档位并应用"]
    K --> L{"服务端校验通过?"}
    L -- "不通过" --> M["拒绝并说明原因，原设置不变"]
    L -- "通过" --> N["保存会话设置并通知 Worker"]
    N --> O["下一条消息按新选择执行"]
```

### 4. 局限、风险与待确认事项

- **已知局限与兜底**：
  1. **ACP 系助手（WorkBuddy/CodeBuddy、agy、dsh）的档位是“当前模型的会话快照”**：协议只在建立会话后返回当前模型的 `configOptions`，无法在不建会话的情况下预先知道每个模型的全部档位。因此首次切换到一个新模型时，该模型的 Context/Fast 需要等 `config_option_update` 返回后才出现；Worker 会按模型缓存，后续切换不再等待。这不是 NBot 伪造，也不会显示未声明的档位。
  2. **Cursor 的完整档位依赖 `@cursor/sdk`**：未安装或未登录时只能列模型，Context/Fast 显示“SDK 未就绪，无法读取”，并给出安装/登录提示；不会猜测。SDK 为闭源授权，是否随安装包分发见 Q-06。
  3. **Claude 的档位来自打包的 T3 清单**：清单与本地 Claude 版本不匹配时标“可能已过期”，仍可使用；手动“检查更新”需要网络，失败时保留内置快照，不阻塞发送。
  4. **Codex 的 Fast 档位随账号/计划变化**：`serviceTiers` / `additionalSpeedTiers` 没返回的档位不显示；不按模型名硬编码。
  5. **探测有延迟**：ACP 系需要临时建一次会话再关闭，首次探测可能 3~10 秒；选择器先显示上次结果，10 秒超时给具体原因，不白屏。
  6. **隐藏模型与默认值**：目录可用时，新会话默认选中“可见且排序最靠前”的模型，避免把隐藏模型当默认；目录不可用时仍显示“默认模型（由助手决定）”并明确提示。
- **待确认事项总表（`Q-xx`，继承并对齐 `01` 第 5 节）**：

| 编号 | 状态（`阻断开工` / `获批按默认推进`） | 待确认项 | 本文默认采用 | 改口径时只改哪里 |
| --- | --- | --- | --- | --- |
| Q-01 | `获批按默认推进` | 7 个助手在提测前的本机安装与账号授权就绪情况 | 缺环境的助手标“环境未就绪”，不阻塞交付，交付说明逐条列明 | §6.2 C10、§7 真机矩阵 |
| Q-02 | `获批按默认推进` | 异地备份与备用通知通道接入地址 | 设置页动态配置，不硬编码 | 不影响本功能 |
| Q-03 | `获批按默认推进` | CodeBuddy 统一入口用 `codebuddy --acp` 还是 `codebuddy-acp-server` | 以 `codebuddy --acp` 为准；真机不一致时以真实 `configOptions` 实现，旧入口兼容 | §6.2 C10、WorkBuddy 适配器 |
| Q-04 | `获批按默认推进` | 隐藏当前会话正在使用的模型时如何处理 | 保留该会话继续可用并标注“已隐藏”；新会话跳过隐藏项 | §6.2 C3、原型设置页 |
| Q-05 | `获批按默认推进` | 旧版 codex（低于 0.175.0）是否兼容新协议 | 只保证 0.175.0+；检测到旧版提示升级，不双发新旧字段 | §6.2 C10 Codex 映射 |
| Q-06 | `获批按默认推进` | `@cursor/sdk` 是否随桌面安装包内置 | 默认不内置进公开安装包，运行时按需安装；缺失标“SDK 未就绪”，开发/自部署机器可自行安装 | 发布清单、Worker 依赖解析 |
| Q-07 | `获批按默认推进` | Claude 清单“检查更新”的来源与网络失败策略 | 默认从 T3 Code 的 MIT 仓库拉取一次并缓存；失败保留内置快照并提示 | §6.2 C10 Claude 映射、设置页 |
| Q-08 | `获批按默认推进` | ACP 系“先选模型再看到该模型档位”的懒加载是否接受 | 默认接受；选模型后 1 秒内刷新，缓存后不再等待；原型中用假设标签标出 | §3 原型、§6.2 C9 |

---

## 第二部分：AI 与开发对齐附录（非技术人员可跳过）

> 本部分遵循 `.agents/rules/通用工程与表达底线.md` 与 `.agents/rules/项目基线.md`。本功能不新增服务端运行时依赖；Cursor SDK 只在 Worker 侧按需解析，且必须保持 `linux-arm64` 兼容。

### 5. 核心指标计算口径总表

不适用：本功能没有统计、报表或大屏指标，不引入新的计算口径。

### 6. 数据模型、契约与目录规划

#### 6.1 数据结构 / 存储设计

**迁移按切片拆分（编号以实际排期为序）**：
- S2：`apps/server/drizzle/0016_code_session_model_options.sql`，只加 `code_sessions.model_options`。
- S8：`apps/server/drizzle/0017_code_model_preferences.sql`，新增偏好表。

以下为合并后的目标结构，执行时按切片拆分（只做向前兼容新增，不删旧列、不改历史行）：

```sql
-- 模型可见性/收藏/排序：按“用户 + 助手”一行，JSON 数组存模型 ID。
CREATE TABLE IF NOT EXISTS code_model_preferences (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id          UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  agent_id         VARCHAR(24) NOT NULL,
  hidden_models    JSONB NOT NULL DEFAULT '[]'::jsonb,
  favorite_models  JSONB NOT NULL DEFAULT '[]'::jsonb,
  model_order      JSONB NOT NULL DEFAULT '[]'::jsonb,
  revision         INTEGER NOT NULL DEFAULT 1,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_code_model_preferences_user_agent UNIQUE (user_id, agent_id)
);

CREATE INDEX IF NOT EXISTS idx_code_model_preferences_user
  ON code_model_preferences(user_id, updated_at DESC);

-- 会话级模型选项：只存显式选择，缺省表示“由助手决定”。
ALTER TABLE code_sessions
  ADD COLUMN IF NOT EXISTS model_options JSONB NOT NULL DEFAULT '{}'::jsonb;

-- 历史会话不回填具体值；空对象按助手默认值处理。
```

- `code_sessions.model_options` 形如 `{ "reasoningEffort": "ultra", "contextWindow": "1m", "speed": "fast" }`；值必须是该模型描述符声明过的原始值。
- `code_model_preferences` 的 `hidden_models` / `favorite_models` / `model_order` 保留“当前目录里已不存在”的孤儿 ID：读取时过滤展示，模型回归后可恢复偏好；不做静默删除。
- `worker_nodes.agents_status` 结构不变；`capabilities.models[].options` 与 `capabilities.catalog` 为可选新字段，旧 Worker 不传时按“无描述符”处理。
- 不新增事件表；模型/档位变更沿用会话设置更新与现有系统消息/提示，不重放工具。

#### 6.2 接口 / 命令 / 模块契约

**公共约定**：沿用 `/api/v1/code` 前缀与 `guards.requireOwner`；成功返回 `createSuccess(data)`；业务错误用 `AppError` 并带 `userMessage`。所有新字段可选，保证旧 Worker/旧缓存可读。

##### C1 共享契约（`packages/shared/src/code.ts`）

```ts
export type CodeModelOptionKind = 'select' | 'boolean';
export type CodeModelOptionRole =
  | 'reasoning'
  | 'context'
  | 'speed'
  | 'variant'
  | 'other';

export interface CodeModelOptionValueDto {
  value: string;
  label: string;
  description?: string;
}

export interface CodeModelOptionDescriptorDto {
  id: string;                 // reasoningEffort / contextWindow / speed / variant / raw:<providerId>
  label: string;
  kind: CodeModelOptionKind;
  role: CodeModelOptionRole;
  values?: CodeModelOptionValueDto[];
  currentValue?: string | boolean | null;
  defaultValue?: string | boolean | null;
  source: 'provider' | 'manifest' | 'default';
  note?: string;
}

export interface CodeAgentModelDto {
  id: string;
  name: string;
  tag?: string;
  /** 该模型真实声明的档位；没有声明时为空数组 */
  options?: CodeModelOptionDescriptorDto[];
  /** 由 Hub 按账号偏好注入；仅用于设置页/选择器展示 */
  hidden?: boolean;
  favorite?: boolean;
  order?: number;
}

export type CodeModelOptionSelection = {
  id: string;
  value: string | boolean;
};

export interface CodeAgentCatalogMetaDto {
  source:
    | 'codex-model-list'
    | 'cursor-sdk'
    | 'cursor-cli'
    | 'acp-session'
    | 'opencode-server'
    | 'opencode-cli'
    | 'claude-manifest'
    | 'default';
  fetchedAt: string;
  stale: boolean;
  note?: string;
  /** Claude 清单版本；其他来源为空 */
  manifestVersion?: string;
}

export interface CodeAgentCapabilitiesDto {
  // 既有字段保持不变
  models: CodeAgentModelDto[];
  // 新增：
  catalog?: CodeAgentCatalogMetaDto;
}
```

- `CodeAgentStatusDto.reasoningEfforts` 保留，作为“助手级兜底并集”；新代码只把它用于旧 Worker 兼容，不再作为 UI 的唯一来源。
- `hidden` / `favorite` / `order` 由 Hub 在返回给当前用户时按 `code_model_preferences` 计算，**不写回 `agents_status`**；Worker 与全局缓存永远保存完整、与用户无关的目录。
- UI 与运行时按 `role`（reasoning/context/speed）识别档位，不依赖 `id` 的具体拼写；`id` 只用于会话持久化与校验。provider 原始 id 保留在描述符的 `note` 或以 `raw:<id>` 形式存在，避免信息丢失。
- `CodeAgentSessionDto` 增加可选 `modelOptions?: CodeModelOptionSelection[]`；`CodeSessionDto` 同步。
- 建会话/设置请求增加 `modelOptions?: CodeModelOptionSelection[]`。

##### C2 能力目录接口（扩展现有）

`GET /api/v1/code/agents/:agentId/capabilities?refresh=true&cwd=<可选工作区绝对路径>`

- 入参：`agentId` 必须在 7 个 ID 内；`refresh=true` 时才向在线 Worker 发 `code.capabilities` RPC；`cwd` 可选，打开选择器时传当前工作区路径，未传时 Worker 用临时目录探测并在 `catalog.note` 标注。
- 出参：`CodeAgentCapabilitiesDto`，其中 `models[].options` 与 `catalog` 为新增可选字段；`catalog.stale` 表示“返回的是上次成功结果”。
- 处理逻辑：
  1. `refresh=true` 且 Worker 在线：单飞调用 `code.capabilities`，超时 10 秒；**没有缓存时即使未显式传 `refresh` 也触发一次探测**；有缓存但超过 60 秒时由前端在后台补一次 `refresh=true`，先展示旧结果。
  2. 成功：更新 `worker_nodes.agents_status` 缓存并返回 `catalog.stale=false`。
  3. 失败：取内存缓存或 `agents_status` 上次结果，标 `stale=true` 并附原因；没有缓存时返回 `buildDefaultCapabilities` 的 `reason`，绝不补假模型。
  4. 60 秒内的重复请求直接返回缓存，除非显式 `refresh=true`。
  5. 返回前按当前用户的 `code_model_preferences` 计算 `hidden` / `favorite` / `order`；全局 `agents_status` 缓存保持完整目录，不写入任何用户偏好；`catalog.stale` 由 Hub 按本次探测结果与 `fetchedAt` 重算，不直接信任缓存里的旧标记。
- 错误：未知 agent 返回 400 + 人话；Worker 离线返回上次结果 + “主力电脑离线，显示上次已知目录”。

##### C3 模型偏好接口（新增）

`GET /api/v1/code/model-preferences`

- 出参：`{ items: Array<{ agentId, hiddenModels, favoriteModels, modelOrder, revision, updatedAt }> }`；没有记录的助手返回空数组与 `revision=0`，由前端按默认值处理。
- 权限：仅主人；家人访问返回 403（Code 模式本来就不对家人开放）。

`PUT /api/v1/code/agents/:agentId/model-preferences`

- 入参：

| 字段 | 必填 | 校验 |
| --- | --- | --- |
| `hiddenModels` | 是 | 字符串数组；去重；每项 ≤128 字符；最多 500 项 |
| `favoriteModels` | 是 | 同上；与隐藏列表可重叠（隐藏优先） |
| `modelOrder` | 是 | 同上；只影响展示顺序 |
| `expectedRevision` | 否 | 整数；不传时按最后写入生效 |

- 处理逻辑：
  1. 校验 agentId 与数组长度/类型。
  2. 读取当前行；若 `expectedRevision` 存在且不等于当前 `revision`，返回 409 统一错误；前端收到后重新读取最新偏好，再提示“另一台设备刚改过，已刷新”。
  3. `INSERT ... ON CONFLICT (user_id, agent_id) DO UPDATE`，`revision = revision + 1`，返回最新行。
- 出参：与 GET 单行相同。
- 不影响会话合法性：隐藏只影响展示与默认选择，不阻止显式选择隐藏模型（Q-04 默认保留当前会话）。

##### C4 建会话（扩展现有）

`POST /api/v1/code/sessions`

- 新增 `modelOptions?: CodeModelOptionSelection[]`。
- 校验顺序：模型存在 → 选项 id 属于该模型描述符 → 值在 `values` 内（`boolean` 只接受布尔）→ 否则 400。
- 若目录为空（探测失败/旧 Worker）：只校验模型 ID（沿用现有逻辑），选项原样透传，不伪造校验结论。
- 校验通过后写入 `code_sessions.model_options`，并随 `code.session_settings` 下发。

##### C5 会话设置（扩展现有）

`PATCH /api/v1/code/sessions/:id`

- 新增 `modelOptions?: CodeModelOptionSelection[]`。
- 校验规则同 C4；部分更新时与现有 `model_id` / `reasoning_effort` 合并后再校验。
- 写入 DB 后向在线 Worker 发 `code.session_settings`（新增 `modelOptions`）；Worker 离线时只落库，下一条消息以 DB 为准。
- 返回更新后的 `CodeSessionDto`，含 `modelOptions`。

##### C6 Worker 协议扩展

| 方向 | 消息 / RPC | 变更 |
| --- | --- | --- |
| Hub → Worker | `code.session_settings` | payload 增加 `modelOptions?: CodeModelOptionSelection[]`；Worker 保存为待生效设置 |
| Hub → Worker | `code.capabilities` | 入参增加可选 `cwd`；返回的 `CodeAgentCapabilitiesDto` 增加 `models[].options` 与 `catalog` |
| Hub → Worker | `code.claude_manifest_refresh` | 新增；Worker 拉取 T3 MIT 清单并写入本地缓存，返回 `{version,updatedAt}` 或失败原因 |
| Worker → Hub | `agents_status` | `capabilities` 内新增字段；旧 Worker 省略时 Hub 按无描述符处理 |
| Hub → Worker | `code.run_turn` | 不变；Worker 在下一轮开始时应用待生效设置 |

- Worker 收到设置后：若无在途轮次，立即尝试 `applyOptions`；若有在途轮次，只更新内存待生效值，`done/error` 后应用，绝不中断当前轮。
- `applyOptions` 顺序：`session.setOptions()` → 失败则关闭并按 `externalRef` 续接 → 续接失败才新建，并推一条 `status` 事件“助手会话已重建，可能丢失部分上下文”。

##### C7 各助手映射矩阵

| 助手 | 目录来源 | Reasoning | Context | Fast / Speed | 备注 |
| --- | --- | --- | --- | --- | --- |
| Codex | app-server `model/list` + `config/read` | `supportedReasoningEfforts` / `defaultReasoningEffort` | 仅当存在可写入字段时映射 `contextWindow`；0.175.0 暂不生成不可执行控件 | `serviceTiers` / `additionalSpeedTiers` / `defaultServiceTier` 映射 `speed` | `thread/start`/`thread/resume` 用 `config.model_reasoning_effort` 与 `serviceTier`；`turn/start` 用 `effort` 与 `serviceTier`；标准档显式发 `serviceTier:null` 清除（0.175.0 schema 已核对 null=清除） |
| Cursor | `@cursor/sdk` `models.list` → `cursor-agent models` 回退 | `parameters` 中 reasoning/effort 类 | `parameters` 中 context/context_window 类 | `parameters` 中 fast/speed 类；`variants.isMaxMode` 映射 Max Mode | SDK 缺失/未登录走 CLI 回退，只列 ID |
| Claude | ACP `session/new` 模型 + 打包 T3 manifest | manifest `effort` | manifest `contextWindow` | manifest `fastMode` | 清单版本不匹配标 stale，不阻塞 |
| WorkBuddy / CodeBuddy | ACP `session/new` `configOptions` | `thought_level` / reasoning 类 | `context_window`（模型声明多档时） | 无标准 Fast；`fast-model` 是独立模型，加 Fast 标签 | 统一入口以 `codebuddy --acp` 为准（Q-03） |
| agy | ACP `session/new` `configOptions` + `agy models` 回退 | `thought_level` / effort 类 | 若声明 | 若声明 | 不从模型 ID 反推档位；`agy models` 只补模型列表 |
| dsh | ACP `session/new` `configOptions` | 若声明 | 若声明 | 若声明 | 取不到就隐藏，不猜 |
| OpenCode | `/config/providers` → `opencode models` 回退 | provider 元数据中的 reasoning/effort | provider 元数据中的 `limit.context` / `context` | provider 声明才显示 | CLI 回退只有 `provider/model` ID，无档位 |

**共同规则**：

- 选项 id 归一化：`reasoningEffort`、`contextWindow`、`speed`；provider 的原始 id 放在 `note` 或 `raw:<id>` 描述符里，避免丢失。
- 值归一化：`xhigh` → 展示 `Extra High`；`ultra` → `Ultra`；`none` → `None`；`272000` / `272k` → `272K`；`1000000` / `1m` → `1M`；未知值原样展示。
- `speed` 统一三档：`standard` / `fast` / `priority`；布尔 `fastMode=true` 映射为 `fast`，`false` 映射为 `standard`；没有声明的档位不显示。
- 任何解析失败只返回“没有描述符 + 原因”，不生成虚假档位。

##### C8 校验与错误码

| 场景 | HTTP | 错误码 | 人话提示 |
| --- | --- | --- | --- |
| 模型不在目录内 | 400 | `VALIDATION_ERROR` | 所选模型不在该助手当前可用模型列表中 |
| 选项 id 不被该模型声明 | 400 | `VALIDATION_ERROR` | 该模型不支持这个选项 |
| 选项值不在声明范围 | 400 | `VALIDATION_ERROR` | 该模型不支持这个档位，请从可选值中选择 |
| 偏好 revision 冲突 | 409 | `CONFLICT` | 另一台设备刚改过；前端重新读取最新偏好后重试 |
| 目录暂不可用 | 200 + `stale/reason` | — | 显示具体原因，不阻塞切助手与发送 |

##### C9 会话内选项生效流程

```mermaid
sequenceDiagram
    participant W as Web
    participant H as Hub
    participant K as Worker
    participant R as 助手运行时
    W->>H: PATCH 会话（modelOptions）
    H->>H: 校验 + 写 code_sessions
    H->>K: code.session_settings（modelOptions）
    alt 无在途轮次
        K->>R: setOptions()
        alt 支持原地切
            R-->>K: ok
        else 不支持
            K->>K: 关闭并按 externalRef 续接
            alt 续接失败
                K->>R: 新建会话
                K-->>H: status（会话已重建）
            end
        end
    else 有在途轮次
        K->>K: 存为待生效，done/error 后应用
    end
    W->>H: 下一条消息
    H->>K: code.run_turn
    K->>R: 按新模型/档位执行
```

##### C10 探测与缓存策略

- **探测时机**：Worker 启动/重连只做 `detect()`（可执行文件、版本、登录/可用性），**不在连接时对 7 个助手逐个创建临时会话**；完整目录由第一个 `code.capabilities` 请求（打开选择器、设置页或显式刷新）触发。从未探测过的助手返回 `models=[]` + `reason=“尚未探测，打开选择器后获取”`，不阻塞启动。
- **单飞**：同一 `agentId` 同时只允许一个探测；并发请求复用同一个 Promise。
- **TTL**：Hub 内存缓存 60 秒；Worker 侧按 `agentId + agent version` 缓存，版本变化立即失效。
- **超时**：`code.capabilities` RPC 10 秒；ACP 临时会话 `session/new` 8 秒，超时关闭子进程。
- **失败**：保留上次成功结果并标 `stale`；没有上次结果时返回 `buildDefaultCapabilities` 的 `reason`，`models=[]`。
- **临时会话**：ACP 系探测必须 `session/new` 后读取 `configOptions`，再 `session/close` 或杀掉子进程；`cwd` 取自请求或临时目录，探测不得写入目标项目文件。不得只发 `initialize`（现状问题）。
- **Codex**：优先 `model/list`，读取 `supportedReasoningEfforts`、`defaultReasoningEffort`、`serviceTiers` / `defaultServiceTier` / `additionalSpeedTiers`；失败时用 `config/read` 的当前模型作为单模型目录并标注来源；两者都失败才返回原因。请求侧：`thread/start` / `thread/resume` 传 `config.model_reasoning_effort` 与 `serviceTier`，`turn/start` 传 `effort` 与 `serviceTier`，不再发顶层 `reasoningEffort`。
- **Cursor**：先动态 `import('@cursor/sdk')`；失败再 `cursor-agent models`；CLI 输出含 `Authentication required` 时返回“未登录”，不返回空列表冒充成功。
- **Claude**：ACP 返回模型 ID；manifest 按 ID/alias 匹配 `effort` / `contextWindow` / `fastMode`；匹配不到只显示模型，不补档位。手动更新走 `POST /api/v1/code/agents/claude/manifest/refresh`（仅主人）→ Hub 调 Worker RPC `code.claude_manifest_refresh` → Worker 拉取 T3 MIT 清单并写本地缓存；失败保留内置快照并返回原因，不阻塞发送。
- **WorkBuddy / CodeBuddy**：先试 `codebuddy --acp`，失败再试现有 `codebuddy-acp-server`；两者都不返回模型时只报原因，不伪造。`fast-model` 作为独立模型保留，不合成快速档开关。
- **agy**：ACP `session/new` 优先；取不到模型时用 `agy models` 的 `id<TAB>名称` 输出补列表，但不从模型 ID 反推 Reasoning 档位。
- **OpenCode**：优先 `/config/providers`；失败回退 `opencode models`，只列 ID。

#### 6.3 代码落点与模块边界

| 目录 / 模块 | 预计改动 | 边界 |
| --- | --- | --- |
| `packages/shared/src/code.ts` | 新增模型选项 DTO、catalog 元数据、请求字段 | 只放契约，不放探测逻辑 |
| `packages/worker/src/runtime/types.ts` | `SessionOptions` 增加 `modelOptions`；`AgentSession` 增加可选 `setOptions` | 不向 Hub 泄漏 provider 私有类型 |
| `packages/worker/src/runtime/codexAppServerRuntime.ts` | 解析 `model/list` 真实字段；修正 thread/turn 参数；`setOptions` | 只改 Codex 运行时 |
| `packages/worker/src/runtime/cursorSdkRuntime.ts` / `cursorSdkWorker.ts` | 保留 `parameters` / `variants`；动态 SDK；CLI 回退 | SDK 解析在 Worker 子进程内 |
| `packages/worker/src/runtime/acpRuntime.ts` | `session/new` 探测、`set_config_option`、`config_option_update` 全量替换、TTL 缓存 | 所有 ACP 助手共用 |
| `packages/worker/src/runtime/opencodeServerRuntime.ts` | 解析 provider context/速度元数据；CLI 回退 | 只改 OpenCode |
| `packages/worker/src/runtime/sessionManager.ts` | `applyOptions` 与续接/重建策略 | 不改变单活动轮次规则 |
| `packages/worker/src/client.ts` | 启动只做 `detect()`；合并能力目录；处理 `code.session_settings.modelOptions` | 保持旧协议兼容；不在连接时逐个建临时会话 |
| `apps/server/src/db/schema/code.ts` + `drizzle/0016_*.sql` | 偏好表、`model_options` 列 | 只做向前兼容新增 |
| `apps/server/src/routes/code.ts` | 偏好接口、能力刷新、会话校验与下发 | 复用既有 guard/错误格式 |
| `apps/server/src/ws/workerHub.ts` | 缓存 capabilities 新字段；偏好不落 Worker | 不改 Worker 在线状态判定 |
| `apps/web/src/components/CodeModelPicker.tsx` | 新选择器（搜索/收藏/档位/刷新/三态）；优先读 `status.agents[agentId].capabilities`，打开时调 capabilities 接口合并偏好 | 复用现有底部弹层与主题变量 |
| `apps/web/src/components/CodeDraftSession.tsx` / `AgentModelControl.tsx` | 接入新选择器与 `modelOptions`；全局缓存先展示，刷新后就地更新 | 不改审批/权限交互 |
| `apps/web/src/components/ProviderModelsCard.tsx` + `SettingsPage.tsx` | 设置页模型开关/收藏/排序/隐藏分组 | 仅主人可见 |
| `apps/web/src/lib/api.ts` | 新增偏好与能力 API | 不改既有方法签名 |

---

### 7. 可靠性、测试接缝与交付自检

- **可靠性与安全设计**：
  - **探测单飞 + TTL + 超时**：同一助手并发探测合并；60 秒缓存；10 秒超时；失败保留上次好值并标 `stale`，绝不伪造模型或档位。
  - **偏好并发**：`revision` 乐观锁；不传 `expectedRevision` 时最后写入生效；冲突返回 409 统一错误，前端重新读取最新值后就地刷新，不丢另一端的改动。
  - **会话设置原子性**：先校验再写 DB；Worker 离线只落库，下一轮以 DB 为准；绝不因为通知失败而回滚已保存的设置。
  - **不中断在途轮次**：有在途任务时只存待生效设置，轮次结束再应用；不自动重放已执行工具。
  - **权限边界不变**：模型/档位不是权限开关；写文件、命令与工作区外操作仍由 Worker 审批策略硬拦截。
  - **凭据不出 Worker**：Cursor SDK 登录态、Claude/Codex 凭据只在主力电脑本地；Hub 只收模型 ID、档位与原因，不收 token。
  - **清单合规**：T3 清单为 MIT，打包时附来源、版本与 attribution；Cursor SDK 为闭源授权，是否分发按 Q-06 确认。

- **核心测试接缝（Seam，从哪里观察并证明做对了）**：
  - **单元测试**：`parseCodexModelCatalog`（真实 `supportedReasoningEfforts` 形状、默认档、serviceTier）、`parseCursorModelCatalog`（parameters/variants/isMaxMode）、`parseAcpConfigOptions`（thought_level/context_window/fast）、`parseClaudeManifest`（版本不匹配）、`parseOpencodeProviders`（limit.context）、`validateModelOptions`（非法 id/值/类型）、`applyModelPreferences`（隐藏/收藏/排序/孤儿 ID）。
  - **集成测试**：建会话带 `modelOptions` 透传；`PATCH` 切换后 DB 与 Worker 消息一致；非法值 400 且原设置不变；`GET capabilities?refresh=true` 成功/失败/stale；偏好 GET/PUT/revision 409；旧 Worker 不传 options 时不报错。
  - **UI 测试**：选择器正常/空/报错三态；模型切换后档位控件变化；设置页开关/全部显示/过滤/收藏/排序；手机底部弹层 390px 不横向溢出。
  - **真机矩阵**：7 个助手逐一验证“目录可取 / 档位可取 / 选后生效 / 失败有原因”；至少 Codex、Cursor、Claude、CodeBuddy 完整闭环；缺环境标“环境未就绪”。

#### 交付前 7 项自检结果

| 序号 | 自检项 | 结果与说明 |
| --- | --- | --- |
| 1 | `01` 需求、黄金样例与用户本轮指令 100% 落实（推翻项已回写 `01`） | 通过：§3.11 与 D-20~D-31 全部有对应设计；未推翻 `01` 口径。 |
| 2 | 前半截纯人话可读，与后半截技术附录语义完全一致 | 通过：前半截定义“只显示真实声明的档位、取不到说原因、偏好按账号同步”，后半截逐条落实。 |
| 3 | 触发选型时已通过决策卡确认，新项目已同步生成 `项目基线.md` | 通过：Cursor SDK 与 Claude 清单已拍板；老项目沿用现有基线，无需新建。 |
| 4 | 带界面已确认三态单文件原型（含假设标签）；无界面已给输入/输出样例 | 通过：`原型/model-capability-prototype.html` 含三态与假设标签；本功能无无界面分支。 |
| 5 | 完全遵守 `通用工程与表达底线.md` 与 `项目基线.md` 全部专属红线 | 通过：不引入 ARM64 不兼容依赖；凭据不出 Worker；不改权限红线；原型不进入生产源码。 |
| 6 | 已明确可靠性边界、测试接缝与不可静态核验项 | 通过：单飞/TTL/超时/stale/revision/不中断在途轮次；真机矩阵与 UI 点检列明。 |
| 7 | 正文无 `〈…〉` 占位符残留，`Q-xx` 与状态清晰闭环 | 通过：Q-01~Q-08 均标 `获批按默认推进`，无阻断项。 |
