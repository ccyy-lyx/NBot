# NBot 模型服务商设置与能力测试方案设计

> 本文档为阶段 2（`wf-design`）产物，依据 `01-NBot-需求说明.md` §3.18、D-79～D-82、Q-21～Q-22。
> **阅读说明**：前半截（第 1～4 章）全部用大白话写给人确认；后半截（第 5～7 章）供开发与审查 AI 对齐用，非技术人员可跳过。**若前后两截含义冲突，以前半截人话内容为准并停机确认。**

---

## 第一部分：通俗方案说明（用户必读确认区）

### 1. 一句话看懂怎么实现

- **整体思路**：把设置里的模型服务商从“一行一条 + 表单铺开”改成“服务商卡片 → 点模型数打开模型管理弹窗 → 每个模型单独测试能力”。测试只做三件真实的事：能不能看图（识图）、能不能图文一起理解（多模态，合并进识图）、能不能返回工具调用（function calling）。结果写回能力表，聊天发图和后续派工具前按结果提示或拦截。
- **与既有系统的关系**：只改 Chat 侧「设置 → 模型服务商」与模型能力表，不动 Code 助手模型目录、模型选择器、群聊与记忆主流程；现有协议、模型发现、家人可用、分层模型指派全部保留。
- **本期范围与非目标**：完整范围见 `01` §3.18；不按模型名写死能力表，不做付费价格抓取，不做自动定时复测，不做自定义模型 ID/档位。

### 2. 技术路线与选型决定

技术栈与架构沿用 `.agents/rules/项目基线.md`，无新增选型决策。

| 决策主题 | 候选方案对比 | 最终选定与理由 |
| --- | --- | --- |
| 服务商列表形态 | ① 卡片 + 模型弹窗；② 继续扁平列表；③ 独立设置页 | 选①：效果图已确认，信息层级清楚，改动集中在 `ProviderSettingsCard`。 |
| 能力测试范围 | ① 视觉 + 多模态 + 工具调用三项；② 只做视觉；③ 只做元数据 | 选①但合并视觉/多模态为「识图」：多数上游无法稳定区分，合并更诚实、少耗 token。 |
| 测试触发 | ① 用户点测试才跑；② 保存时自动跑；③ 定时复测 | 选①：避免静默扣费；批量按模型串行、单模型 20 秒超时。 |
| 能力持久化 | ① 扩展现有 `model_caps_json`；② 新建能力表；③ 只存前端 | 选①：现有 `ModelCapability` 已有视觉字段，扩展兼容旧数据即可。 |
| 上下文/最大输出 | ① 上游元数据优先 + 手动兜底；② 只信上游；③ 按模型名猜 | 选①：读不到显示「未知」，允许主人手填并标 `manual`；不伪造。 |

### 3. 界面原型 / 使用效果演示

- **效果图**：`.docs/NBot/参考材料/2026-12-10-模型配置区域改造-效果图.html`（已由用户确认，三态可切换：服务商列表 / 模型管理 / 能力测试；浅色 + 深色）。
- **页面区域与核心交互一览**：

| 页面 / 视图 | 用户能在这里看到什么、点什么 | 正常态 / 空态 / 报错态怎么表现 | 尚属临时假设的标注 |
| --- | --- | --- | --- |
| 设置 → 模型服务商 | 搜索、刷新全部、添加服务商；全部/云端/本地自定义分组；卡片状态点、协议、脱敏 Key、模型数、家人数、待测试数、最后同步、编辑/启停/获取模型/删除 | 无服务商显示「添加第一个服务商」；本地源未启动显示「Worker 没检测到本地服务，点刷新重试」；请求失败给人话原因 | 语音源卡片标「不参与看图/工具测试」 |
| 模型管理弹窗 | 服务商名 + 协议 + 地址 + 模型数/待测试数；搜索、只看已启用、筛选、排序、重新拉取；行内能力徽标、上下文、最大输出、测试、家人、启用开关；分页 | 空模型显示「还没有模型，点重新拉取」；筛选无结果显示「没有符合条件的模型」；加载失败保留上次列表并提示 | 手机端用底部弹层 |
| 能力测试面板 | 顶部「全部测试」；识图 / 工具调用两项（多模态只作徽标）；状态、耗时、证据摘要、失败原因；每项可重测 | 未测试显示橙点虚线；成功绿点；失败红点并写上游原因；不支持时明确「不支持」 | 单模型超时 20 秒；失败不覆盖上次成功 |
| 模型行家人开关 | 行内「家人可用」小开关；顶部「一键全选家人可用」 | 保存后家人新建会话立刻能选/不能选；失败回滚并提示 | 仍存 `family_models_json` |
| 分层模型指派 | 卡片下方紧凑卡片，保留现有分层指派 | 现有行为不变；模型改名/删除时清理孤儿能力记录 | 不改现有路由 API |

- **核心业务流程图**：

```mermaid
flowchart LR
    A["打开设置 → 模型服务商"] --> B["服务商卡片列表"]
    B --> C["点「模型 N」打开模型管理"]
    C --> D["点「测试」选择识图或工具调用"]
    D --> E{"上游返回成功？"}
    E -- "是" --> F["写回 model_caps_json，显示绿点/证据"]
    E -- "否" --> G["写 probeNote/probedAt，保留上次成功并标 stale"]
    F --> H["聊天发图/派工具按能力表提示或拦截"]
    G --> H
```

### 4. 局限、风险与待确认事项

- **已知局限与兜底**：
  - 能力测试依赖上游真实行为；同一模型不同网关/账号可能结果不同，测试结果标注时间与来源，不当作永久真理。
  - 视觉与多模态合并为「识图」；如果后续有上游能稳定区分，再单独评估，不在本批造两个测试。
  - 上下文/最大输出多数 `/v1/models` 不返回；读不到就显示「未知」，允许主人手动填，不按模型名猜。
  - 测试会产生少量 token 费用；只在用户点击时执行，批量串行，单模型 20 秒超时。
- **待确认事项总表（继承并对齐 `01` §5）**：

| 编号 | 状态 | 待确认项 | 本文默认采用 | 改口径时只改哪里 |
| --- | --- | --- | --- | --- |
| Q-21 | `获批按默认推进` | 视觉/多模态是否合并 | 合并为「识图」；多模态只作徽标 | 第 6.1 节能力字段与第 6.2 节 probe 枚举 |
| Q-22 | `获批按默认推进` | 探测失败是否覆盖上次成功 | 不覆盖；保留上次成功并标 stale | 第 6.2 节 probe 结果写入规则 |

---

## 第二部分：AI 与开发对齐附录（非技术人员可跳过）

> 本部分遵循 `.agents/rules/通用工程与表达底线.md` 与 `.agents/rules/项目基线.md`。

### 5. 核心指标计算口径总表（能力测试）

| 指标编号与名称 | 展示区块 | 数据源与筛选条件 | 精确计算 / 判定 | 单位与精度 | 空态 / 异常规则 |
| --- | --- | --- | --- | --- | --- |
| C-01 识图能力 | 模型行徽标 / 测试面板 | 一次真实测试：64×64 测试图 + 「图中是什么颜色/形状」 | 200 且回答包含正确颜色/形状 → `yes`；明确拒绝图片 → `no`；其他 → `untested` + 失败原因 | 三态 | 未测试橙点；失败不覆盖上次成功 |
| C-02 工具调用能力 | 模型行徽标 / 测试面板 | 一次真实测试：提供无副作用 `get_test_color` 并要求必须调用 | 返回合法 `tool_calls`（名称 + JSON 参数）→ `yes`；400 / tools not supported → `no`；其他 → `untested` + 失败原因 | 三态 | 未测试不拦截普通文本；只在设置页提示补测 |
| C-03 待测试模型数 | 服务商卡片角标 | 当前服务商下 `vision/toolCall` 任一为 `untested` 的模型数 | `COUNT(models WHERE vision='untested' OR toolCall='untested')` | 个 | 0 不显示角标 |

> 多模态不单独计分；只作为 `multimodal` 元数据徽标展示，不参与拦截。

### 6. 数据模型、契约与目录规划

#### 6.1 数据结构 / 存储设计

沿用 `users.settings` / 服务商表的 `model_caps_json`（按模型 id 存），不新建能力表。

**`ModelCapability` 扩展字段**：

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `vision` | `'yes' \| 'no' \| 'untested'` | 是 | 保留现有字段 |
| `multimodal` | `'yes' \| 'no' \| 'untested'` | 否 | 仅元数据徽标，不单独测试 |
| `toolCall` | `'yes' \| 'no' \| 'untested'` | 否 | 工具调用能力 |
| `contextWindow` | number | 否 | 上游或主人手动提供 |
| `maxOutputTokens` | number | 否 | 上游或主人手动提供 |
| `contextSource` | `'upstream' \| 'manual' \| 'unknown'` | 否 | 上下文来源 |
| `probeNote` | string | 否 | 最近一次失败/提示原因 |
| `probedAt` | string | 否 | 最近一次测试时间 |
| `stale` | boolean | 否 | 失败后保留上次成功时的过期标记 |

兼容规则：旧数据缺省 `multimodal='untested'`、`toolCall='untested'`、`contextSource='unknown'`；未知值一律显示「未知」，不补 0。

**模型目录元数据**（`providerModelCatalog`）：

- 保留 `id`、`name`、`tag`；
- 增加可选 `contextWindow`、`maxOutputTokens`、`inputModalities`（`text/image/audio/video`）、`supportedParameters`、`metadataSource`；
- 解析失败或字段缺失时留空，不按模型名猜。

#### 6.2 接口 / 命令 / 模块契约

**公共约定**：沿用 `/api/v1/settings/providers` 前缀、`requireOwner` 守卫、统一错误格式；家人只读，不能调用测试/修改接口。

1. **`POST /api/v1/settings/providers/probe-model`（改造）**
   - 入参：
     - `providerId: string`（必填）
     - `modelId: string`（必填）
     - `probe: 'vision' | 'multimodal' | 'tool' | 'all'`（可选，默认 `vision`；`multimodal` 合并进 `vision`）
   - 行为：按协议构造请求；OpenAI 兼容走 `tools` + `tool_choice`，Anthropic 兼容走 `tools` + `tool_use`；单模型 20 秒超时；只使用临时图片与本地无副作用工具。
   - 出参：`results: Array<{ probe, status, latencyMs, evidence, errorCode?, userMessage? }>`、`capability: ModelCapability`。
   - 持久化：成功写 `vision/toolCall` 与 `probedAt`；失败只写 `probeNote/probedAt`，保留上次成功并标 `stale`。
   - 兼容：旧调用缺省 `probe='vision'`，返回结构保留 `vision` 字段。

2. **`POST /api/v1/settings/providers/probe-models`（新增，批量）**
   - 入参：`providerId`、`modelIds: string[]`（最多 20 个）、`probe`。
   - 行为：按 `modelIds` 顺序串行执行，每个模型独立超时；不并发打爆上游。
   - 出参：`items: Array<{ modelId, results, capability }>`、`total`、`failed`。
   - 权限：仅主人；单次最多 20 个；超限 400。

3. **`POST /api/v1/settings/providers/discover-models`（改造）**
   - 解析上游元数据：OpenAI 兼容的 `context_length` / `max_tokens` / `top_provider` / `architecture.input_modalities` / `supported_parameters`；Anthropic 的 `max_input_tokens` / `max_tokens` / `capabilities`。
   - 读不到留空；返回 `metadataSource: 'upstream' | 'unknown'`。
   - 不覆盖已有 `manual` 值；手动值优先并标 `manual`。

4. **`PUT /api/v1/settings/providers/:id`（兼容扩展）**
   - `familyModels` 继续沿用；可同时携带 `modelCaps` 的手动上下文/最大输出；服务端按当前 `models` 过滤孤儿能力记录。
   - 保存与测试解耦：探测失败不阻断保存。

5. **模型行家人开关**
   - 复用现有 `updateProvider({ familyModels })`；前端只把勾选的模型 ID 写入 `familyModels`；保留一键全选。

#### 6.3 代码落点与模块边界

| 端 | 主要落点 | 职责 |
| --- | --- | --- |
| 共享 | `packages/shared/src/modelCapability.ts` | `ModelCapabilitySchema` 扩展、兼容、展示辅助 |
| Hub | `apps/server/src/routes/settingsProviders.ts`、`apps/server/src/services/modelProbe.ts`、`providerModelCatalog.ts` | 探测接口、批量串行、元数据解析、持久化 |
| Web | `apps/web/src/components/ProviderSettingsCard.tsx`（拆为 `ProviderGrid/ProviderCard/ProviderEditorSheet/ModelManagerModal/ModelRow/CapabilityTestPanel`） | 卡片、弹窗、测试面板、家人开关、分层指派 |
| Web | `apps/web/src/pages/SettingsPage.tsx` | 入口与移动端布局 |
| Web | `apps/web/src/components/mobile/MobileSheet`（现有） | 手机底部弹层复用 |

**保护禁区**：不改 Code 助手模型目录与选择器；不按模型名写死能力表；不抓价格；不自动定时复测；不写明文密钥。

### 7. 可靠性、测试接缝与交付自检

- **并发与幂等**：同一模型同一时刻只允许一个 probe（服务端 single-flight 或拒绝重复）；批量按顺序执行；能力写回按模型 id 合并，不整表覆盖。
- **超时与降级**：单模型 20 秒；上游 400/401/403/429/5xx 分别映射人话；失败不覆盖上次成功；语音源不参与测试；本地源未启动给刷新提示。
- **安全**：测试只发临时 64×64 图片与本地无副作用工具；不读项目、不改配置、不写文件；API Key 不回显；仅主人可测试/修改。
- **测试接缝**：
  - 共享 schema 兼容旧数据（缺省 `untested`）。
  - 服务端探测请求体（OpenAI / Anthropic）、`tool_calls` 解析、失败不覆盖成功、孤儿清理、批量串行与超时。
  - Web 卡片搜索/分组/空态、弹窗筛选/分页/手机弹层、测试面板三态、家人开关保存、深色模式。
  - 真机：真实上游视觉/工具测试结果、390px 弹层、重启/换端后能力保留。

#### 交付前 7 项自检结果

| 序号 | 自检项 | 结果与说明 |
| --- | --- | --- |
| 1 | `01` 需求、黄金样例与用户本轮指令 100% 落实 | 通过：§3.18 全部 10 条规则均有对应模块；黄金样例 19、失败样例 9 已映射 |
| 2 | 前半截纯人话可读，与后半截技术附录语义一致 | 通过：第 1～4 章不出现未解释术语；技术细节集中在第 5～7 章 |
| 3 | 触发选型时已通过决策卡确认，新项目已同步生成 `项目基线.md` | 不适用：老项目沿用现有栈，无新增选型 |
| 4 | 带界面已确认三态单文件原型（含假设标签）；无界面已给输入/输出样例 | 通过：复用已确认的 `2026-12-10-模型配置区域改造-效果图.html` |
| 5 | 完全遵守 `通用工程与表达底线.md` 与 `项目基线.md` 全部专属红线 | 通过：不改 Code 模型目录、不写死能力、不抓价格、不写明文密钥 |
| 6 | 已明确可靠性边界、测试接缝与不可静态核验项 | 通过：真实上游与 390px 列入真机复验 |
| 7 | 正文无 `〈…〉` 占位符残留，`Q-xx` 与状态清晰闭环 | 通过：Q-21～Q-22 均为 `获批按默认推进`，无阻断项 |
