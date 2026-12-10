# NBot 模型选择器两栏实现切片计划

> **工作区根（换设备只改这一行）**：`.`
> **上游唯一事实源**（以下均基于工作区根定位，执行每个切片前只打开必读清单点名章节，不重抄公式）：
> - 需求说明：`.docs/NBot/01-NBot-需求说明.md` → §3.14、D-52～D-57、黄金成功样例 12、失败样例 5
> - 方案设计：`.docs/NBot/02-NBot-模型选择器两栏-方案设计.md`
> - 交互原型：`.docs/NBot/原型/2026-12-10-模型选择器两栏-效果图.html`
>
> **已确认执行模式**：`auto 全自动直出`｜**Git 存档策略**：`slice-auto`（每个切片自测通过后本地提交，禁 push、禁合并主干）

---

## 1. 环境实查与执行期禁区

### 1.1 仓库与验证命令实查（以真实目录为准）

| 角色/仓库 | 相对路径 | 当前/目标分支 | 实际验证命令（含核实状态与执行者） | 与项目基线的差异说明 |
| --- | --- | --- | --- | --- |
| 全栈 Monorepo | `.` | `feat/code-workspace-redesign` | `[已核实]` `[自动]` `npm run typecheck && npm run lint && npm test && npm run build` | 无差异；2026-12-10 消息体验批次已实测通过（317 用例） |
| 共享契约 | `packages/shared` | 同上 | `[已核实]` `[自动]` `npm run typecheck --workspace @nbot/shared` | 无差异 |
| Hub | `apps/server` | 同上 | `[已核实]` `[自动]` `npm --workspace @nbot/server run typecheck` | 无差异 |
| Web | `apps/web` | 同上 | `[已核实]` `[自动]` `npm --workspace @nbot/web run typecheck` | 无差异；已安装 `react-markdown` 等本批无关依赖 |
| 测试 | `.` | 同上 | `[已核实]` `[自动]` `npx vitest run <定向文件>` / `npm test` | 无差异；本批新增纯函数与组件测试 |
| 构建 | `.` | 同上 | `[已核实]` `[自动]` `npm run build`（本机需把 `TEMP`/`TMP` 指向 `tmp/esbuild-temp` 绕开临时文件锁） | 无差异；S5 复跑 |

### 1.2 本次执行禁区快照（不可突破）

> 完整规则见 [通用工程与表达底线.md](../../.agents/rules/通用工程与表达底线.md) 与 `.agents/rules/项目基线.md`。

- **安全与 Git 红线**：`git_commit_policy=slice-auto`，每个子切片自测通过后本地提交；全档禁 `git push`、合并主干、强推、`git reset --hard`；禁写明文密钥、Token、私钥或真实生产 IP。
- **保护禁区**：不删除/覆盖用户未提交改动；不改 `.docs/NBot/原型/` 里的可丢弃 HTML 为正式源码；不动 `.agents/rules/项目基线.md` 与 `AGENTS.md`（除用户明确要求）。
- **项目特有红线摘要**：① 本批**无数据库迁移**，不改 `code_sessions` / `code_messages` / `code_session_events`；② 偏好仍按账号隔离、仅主人可见/可改；③ 不改 Worker 能力探测、Hub 模型校验、会话创建/切换与原生会话恢复；④ 不引入新外部依赖；⑤ 保存失败不得静默覆盖另一台设备，必须回滚并提示。

---

## 2. 切片总览、6 态进度账本与断点续跑槽位

### 2.1 切片总览与进度账本（给人审批 + 给执行实时回写）

> **6 态进度枚举（全工作流唯一定义）**：
> - `待开工`：尚未开始
> - `进行中`：当前正在实现
> - `自测通过`：单个子切片完成并过验证（即时落盘，防中断返工）
> - `待人工测试`：当前功能模块（或 `auto` 模式整批）完成，等待用户人工验收
> - `已验收`：仅用户明确验收通过后更新（严禁 AI 自行标记）
> - `受阻`：遇冲突、缺失外部依赖或触发熔断，已登记至第 5 节等待拍板

| 编号 | 功能模块分组 | 切片标题 | 仓库/端 | 前置依赖 | 做完你能看到/点到什么（人话效果与黄金样例） | 状态 | 验收证据（日期/命令/结果） |
| --- | --- | --- | --- | --- | --- | --- | --- |
| S1 | M1 桌面主链路 | 偏好快照 + 桌面两栏 + 会话内接入 | `packages/shared` + `apps/server` + `apps/web` | — | 会话内点模型胶囊，中间变成左模型、右档位；搜索、收藏、隐藏、已隐藏分组可用；隐藏当前模型仍保留并标「已隐藏」；点模型/档位立即生效（成功样例 12 桌面部分） | 自测通过 | 2026-12-10 · `typecheck/lint` 全绿 · `npm test` 79 文件 / 325 用例全绿 · `codeModelPanel` 3/3、`codeModelPreferences` 5/5、`codeAgentSettings` 9/9、`codeModelOptions` 1/1 · 会话内桌面两栏已接入 |
| S2 | M2 草稿页 | 草稿页居中弹层接入 | `apps/web` | S1 | 新会话页点模型胶囊打开同一块两栏面板；桌面居中、关闭后回到草稿；选中值与会话内一致（成功样例 12 草稿页部分；Q-14） | 自测通过 | 2026-12-10 · `typecheck/lint` 全绿 · `codeModelDialog` 1/1 · `codeWorkspaceRedesign` 4/4 · `codeComposerLayout` 3/3 · `codeMobileUi` 7/7 |
| S3 | M2 手机端 | 390px 两步选择器 | `apps/web` | S1、S2 | 手机先选模型、再选档位；有「返回模型 / 完成」；收藏/隐藏/已隐藏分组可用；390px 不横向溢出（成功样例 12 手机部分；Q-13、Q-15） | 自测通过 | 2026-12-10 · `typecheck/lint` 全绿 · `codeModelDialog` 2/2 · `codeAgentSettings` 10/10（含 390px 会话内两步） · `codeMobileUi` 7/7 |
| S4 | M3 异常与兼容 | 409/500、空态与旧服务端回退 | `apps/web` + `apps/server` | S1～S3 | 目录为空不显示假模型；保存 409 提示「另一台设备刚改过」并刷新；500 回滚上次状态；旧服务端无偏好快照时仍能选模型/档位（失败样例 5） | 自测通过 | 2026-12-10 · `typecheck/lint` 全绿 · `codeModelPanel` 8/8（409/500/空态/旧服务端回退） · `codeModelOptions` 409 冲突用例通过 |
| S5 | M3 收口 | 全量回归与交付 | `apps/web` + `.docs` | S1～S4 | 桌面 1280/1440/1920 + 手机 390、深浅色、Codex/Cursor/agy 真机点检；typecheck/lint/test/build 全绿；交付说明与清单回写 | 待人工测试 | 2026-12-10 · `typecheck/lint` 全绿 · `npm test` 80 文件 / 342 用例全绿（含双轴审查回修） · `npm run build` 全 workspace 通过（code-workbench 531.70KB / gzip 157.04KB，>500KB 为既有警告） · `preflight` 0/0 · 人工视觉/409 模拟待验收 |

### 2.2 断点续跑记录（由阶段 4 `wf-execute` 自动维护）

| 字段 | 当前记录 |
| --- | --- |
| 最近停机模块与切片 | S5 全量回归与交付（待人工测试） |
| 当前验收状态 | `待人工测试` |
| 当前关联审查报告状态 | `通过（2026-12-10 双轴独立审查：业务 5 重要 + 工程 1 阻塞/6 重要均已回修并补测）` |
| 本轮改动摘要与人工前置项 | S1～S4 全部自测通过；全量 typecheck/lint/test/build 绿；交付说明与 04 已落盘；人工项：真实 Codex/Cursor/agy 桌面视觉、390px 两步手感、双设备 409、旧服务端回退、900～1024px 窄桌面 |
| 已启用外部降级占位 / 遗留说明 | 旧服务端无偏好快照时按需读取，失败只读；Q-13/Q-14/Q-15 均按默认实现；无数据库迁移 |
| 下一轮续跑入口 | 用户人工验收；问题按 `wf-fix` 原地修复，不重开切片 |
| 更新日期 | 2026-12-10 |

---

## 3. 需求与设计覆盖矩阵（防漏项核对）

| 来源类型 | 条目（功能规则 / 黄金样例 / 数据结构 / 接口或命令 / 页面） | 归属切片 | 备注（含获批降级说明） |
| --- | --- | --- | --- |
| 01 §3.14-1 | Code 草稿页与会话内共用同一选择器；桌面两栏、手机两步；保留 Agent/权限列 | S1、S2、S3 | 无 |
| 01 §3.14-2 | 桌面左栏模型列表、右栏 Reasoning / Context / Fast；只显示声明项 | S1 | 无 |
| 01 §3.14-3 | 点模型/档位立即生效；最多 2 次点击；弹层保持打开 | S1、S3 | 手机第一步点模型即生效并进入第二步 |
| 01 §3.14-4 | 选择器内收藏/隐藏；独立；保存失败回滚并提示 | S1、S4 | 失败/冲突细项在 S4 加固 |
| 01 §3.14-5 | 隐藏当前模型保留并标「已隐藏」；左栏底部已隐藏分组可恢复 | S1、S4 | 搜索命中隐藏项自动展开 |
| 01 §3.14-6 | agy 合并行收藏/隐藏按整组；设置页仍按 flat 模型 | S1 | 纯函数 + 组件覆盖 |
| 01 §3.14-7 | 手机 390px 两步；返回/完成；不横向溢出 | S3 | Q-13、Q-15 默认 |
| 01 §3.14-8 | 加载/空/探测失败/过期/保存失败文案；离线禁用写操作 | S4 | 空态/错误态 |
| 01 §3.14-9 | 排序与批量仍只在设置页；选择器不新增拖拽排序 | S1、S5 | 设置页跳转在 S1 |
| 01 §3.14-10 | 键盘/读屏基本操作；星标/隐藏 aria-label；触屏 ≥24px | S1、S3 | 组件测试覆盖键盘主路径 |
| 01 §3.14-11 | 不做新表/接口、自定义模型、实时推送、Agent/权限重做 | S1～S5 | 全程禁区 |
| D-52 | 保留现有 AgentModelControl 三栏，中间模型区左右两栏，草稿/会话共用 | S1、S2 | 用户 2026-12-10 选定 |
| D-53 | 点模型/档位立即生效，弹层保持打开 | S1、S3 | 用户 2026-12-10 选定 |
| D-54 | 选择器内收藏/隐藏；隐藏当前模型保留；已隐藏分组 | S1、S4 | 用户 2026-12-10 选定 |
| D-55 | 手机底部弹层两步 | S3 | 用户 2026-12-10 选定 |
| D-56 | agy 整组收藏/隐藏 | S1 | 用户 2026-12-10 选定 |
| D-57 | 复用现有偏好能力；保存失败回滚；排序/批量留设置；不做实时推送 | S1、S4 | 用户 2026-12-10 接受推荐 |
| 黄金成功样例 12 | 模型选择器两栏、收藏/隐藏与跨端偏好 | S1、S2、S3、S4 | 桌面/草稿/手机拆到 S1～S3；409/跨端在 S4 |
| 黄金失败样例 5 | 偏好保存失败与隐藏当前模型边界 | S4 | 409/500/回滚/不中断会话 |
| 数据结构 | `CodeAgentCapabilitiesDto.modelPreferences?: CodeModelPreferencesDto` | S1 | 可选字段，不落库 |
| 数据结构 | `CodeModelPreferencesDto`（hidden/favorite/order/revision/updatedAt） | S1、S4 | 既有类型 |
| 数据结构 | `CodeModelPreferencesUpdateReq`（expectedRevision） | S1、S4 | 既有类型 |
| 接口 | `GET /api/v1/code/agents/:agentId/capabilities` 附带偏好快照 | S1 | fresh/cached/fallback 三分支 |
| 接口 | `PUT /api/v1/code/agents/:agentId/model-preferences` | S1、S4 | 保存成功在 S1；409/500 在 S4 |
| 接口 | `GET /api/v1/code/model-preferences` 回退读取 | S4 | 旧服务端兼容 |
| 页面 | `AgentModelControl` 桌面内联两栏 | S1 | 不改 Agent/权限列 |
| 页面 | `CodeDraftSession` 草稿页居中弹层 | S2 | 不改附件/技能/语音/发送 |
| 页面 | 手机两步底部弹层 | S3 | 外层 AgentModelControl 保持现有弹层 |
| Q-13 | 900～1024px 窄桌面断点 | S1、S3 | 默认保持两栏；<1000px 若拥挤回退两步 |
| Q-14 | 草稿页居中弹层 vs 锚定气泡 | S2 | 默认居中弹层 |
| Q-15 | 手机外层是否改 tabs | S3 | 默认保持现有外层弹层，内层两步 |

---

## 4. 切片明细（供执行 AI 按干净会话独立实现，非技术人员可跳过）

### S1 偏好快照 + 桌面两栏 + 会话内接入（M1）

1. **交付结果（人话）**：在会话内点开 Agent/模型设置，中间模型区变成左边模型列表、右边档位；可以搜索、收藏、隐藏、恢复；隐藏当前模型时会话不被打断；点模型/档位下一条消息生效。
2. **范围与依赖**：仓库/目录 `packages/shared` + `apps/server` + `apps/web`｜新建数据结构/表：无（只加可选 DTO 字段）｜前置依赖：无。
3. **必读上下文清单**：
   - 需求说明：`.docs/NBot/01-NBot-需求说明.md` → §3.14 第 1～6、9～11 条；D-52～D-57；黄金成功样例 12
   - 方案设计：`.docs/NBot/02-NBot-模型选择器两栏-方案设计.md` → 第 2、3、6.1、6.2、6.3、7 节
   - 交互原型：`.docs/NBot/原型/2026-12-10-模型选择器两栏-效果图.html`（会话内桌面视图）
   - 代码参考：`apps/web/src/components/AgentModelControl.tsx`、`apps/web/src/components/CodeModelPicker.tsx`、`apps/web/src/components/CodeDraftSession.tsx`、`apps/server/src/routes/code.ts`、`packages/shared/src/code.ts`
4. **关键模块与输入输出契约**：
   - **核心模块/文件清单**：

     | 角色 | 相对路径与模块/类/组件名 | 核心职责与协作对象 |
     | --- | --- | --- |
     | 共享契约 | `packages/shared/src/code.ts` → `CodeAgentCapabilitiesDto` | 增加可选 `modelPreferences?: CodeModelPreferencesDto`；不改变现有字段 |
     | Hub | `apps/server/src/routes/code.ts` → `applyModelPreferences()` | 在 fresh / cached / fallback 三条返回统一附带偏好快照 |
     | 纯函数 | `apps/web/src/lib/codeModelPreferences.ts` | 分组 ID、toggle、合并、下一快照、收藏置顶排序；不直接发请求 |
     | 面板 | `apps/web/src/components/CodeModelPicker.tsx` → `CodeModelPanel` / `CodeModelList` / `CodeModelOptions` | 桌面两栏渲染、搜索、收藏、隐藏、已隐藏分组、档位点选 |
     | 会话入口 | `apps/web/src/components/AgentModelControl.tsx` | 桌面弹层加宽到约 900～940px；中间列内联 `CodeModelPanel`；透传 preferences/refresh |
     | 测试 | `apps/web/tests/codeModelPreferences.test.ts`、`apps/web/tests/codeModelPicker.test.tsx`、`apps/server/tests/codeCore.test.ts`（或就近路由测试） | 纯函数、组件、能力接口偏好快照 |

   - **输入 / 输出与关键状态表**：

     | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
     | --- | --- | --- | --- | --- |
     | `CodeAgentCapabilitiesDto` | `modelPreferences` | `CodeModelPreferencesDto?` | 可选；旧服务端不返回时走回退；含 revision | 6.1 |
     | `CodeModelPanel` | `agentId` | `CodeAgentId` | 必填；决定模型目录与偏好归属 | 6.2 |
     | `CodeModelPanel` | `models` | `CodeAgentModelDto[]` | 必填；只渲染真实目录；空数组显示空态 | 6.2 |
     | `CodeModelPanel` | `preferences` | `CodeModelPreferencesDto \| null` | 可空；空时只读或回退读取 | 6.2 |
     | `CodeModelPanel` | `selectedModelId` | `string` | 可为空（默认模型）；隐藏当前模型仍保留 | 6.2 |
     | `CodeModelPanel` | `selections` | `CodeModelOptionSelection[]` | 只含该模型声明项；非法值不落 | 6.2 |
     | `CodeModelPanel` | `onSelect` | `(modelId, selections) => void` | 点模型/档位立即触发；不关闭弹层 | 6.2 |
     | `CodeModelPanel` | `onRefresh` | `() => void` | 刷新目录/偏好；409 后调用 | 6.2 |
     | `CodeModelList` | `onToggleFavorite` | `(modelIds: string[]) => void` | agy 传整组 ID；星标不触发模型切换 | 6.2 |
     | `CodeModelList` | `onToggleHidden` | `(modelIds: string[]) => void` | 隐藏当前模型不调用 `onSelect` | 6.2 |
     | `CodeModelOptions` | `onSelectOption` | `(id, value) => void` | 只允许模型声明值；布尔/字符串 | 6.2 |
     | 保存请求 | `expectedRevision` | `number` | 来自 preferences.revision；不匹配 409 | 6.2 |

   - **关键状态**：`loading`（加载中）、`empty`（目录为空）、`error`（探测/保存失败）、`stale`（目录过期）、`saving`（保存中，禁用星标/隐藏）、`hiddenOpen`（已隐藏分组展开）。
5. **改动边界与禁区**：
   - 预计新增/修改：`packages/shared/src/code.ts`、`apps/server/src/routes/code.ts`、`apps/web/src/lib/codeModelPreferences.ts`、`apps/web/src/components/CodeModelPicker.tsx`、`apps/web/src/components/AgentModelControl.tsx`、3 个测试文件；约 8～10 个文件。
   - **拆分提示**：若实际改动超过 20 个文件，优先拆为 S1a（契约 + 纯函数 + 保存 hook）与 S1b（面板 + 会话内接线）；两者仍属 M1，验收口径不变。
   - 本片禁区：不做草稿页居中弹层（S2）、不做手机两步（S3）、不做 409/旧服务端回退完整处理（S4）；不改数据库、Worker、Hub 模型校验、设置页排序/批量；不直接复制原型 HTML。
6. **验收断言与测试接缝**：
   - 观察接缝：能力接口响应、纯函数输出、组件交互、会话内实际点选。
   - **前提** Codex 就绪且目录含 Sol / Luna；**操作** 打开会话内 `AgentModelControl`，点模型胶囊区域；**预期** 中间模型区为左右两栏，左栏搜索/收藏/隐藏，右栏只显示声明档位；点模型/档位立即生效，弹层不关闭。
   - **前提** Sol 正在使用；**操作** 点 Luna 的隐藏；**预期** Luna 从新会话列表消失，Sol 不受影响；隐藏 Sol 时当前会话仍保留 Sol 并标「已隐藏」；「已隐藏 (N)」可恢复。
   - **前提** agy 合并行；**操作** 点整组隐藏；**预期** 整族隐藏、列表只显示一个组行；设置页仍按 flat 模型逐个显示。
   - **前提** 能力接口 fresh/cached/fallback；**操作** 请求 capabilities；**预期** 三条分支均含 `modelPreferences.revision`（无记录为 0）。
   - **前提** 保存接口成功；**操作** 收藏/隐藏；**预期** `PUT` 带 `expectedRevision`，返回 revision+1，本地快照更新。
7. **验证命令与证据边界**：
   - `[自动]` `[已核实]` `.` → `npm run typecheck && npm run lint` → 退出码 0。
   - `[自动]` `[已核实]` `.` → `npx vitest run apps/web/tests/codeModelPreferences.test.ts apps/web/tests/codeModelPicker.test.tsx apps/server/tests/codeCore.test.ts` → 0 失败。
   - `[自动]` `[待核实]` `.` → `npm --workspace @nbot/server run typecheck` → 退出码 0。
   - `[人工]` `[待核实]` 桌面 1280/1440 会话内 → 与原型一致；记录截图与未验项。
   - 收尾：贴新鲜输出、按规范补中文注释、即时回写 2.1 账本、本地提交。

### S2 草稿页居中弹层接入（M2）

1. **交付结果（人话）**：新会话页点模型胶囊，打开同一块两栏面板；桌面居中显示，关闭后回到草稿；选中的模型/档位与会话内一致。
2. **范围与依赖**：仓库/目录 `apps/web`｜新建数据结构/表：无｜前置依赖：S1。
3. **必读上下文清单**：
   - 需求说明：`.docs/NBot/01-NBot-需求说明.md` → §3.14 第 1～4、9～11 条；黄金成功样例 12 草稿页部分
   - 方案设计：`.docs/NBot/02-NBot-模型选择器两栏-方案设计.md` → 第 2、3、6.2、6.3 节；Q-14
   - 交互原型：`.docs/NBot/原型/2026-12-10-模型选择器两栏-效果图.html`（草稿页桌面视图）
   - 代码参考：`apps/web/src/components/CodeDraftSession.tsx`、`apps/web/src/components/CodeModelPicker.tsx`
4. **关键模块与输入输出契约**：
   - **核心模块/文件清单**：

     | 角色 | 相对路径与模块/类/组件名 | 核心职责与协作对象 |
     | --- | --- | --- |
     | 草稿页 | `apps/web/src/components/CodeDraftSession.tsx` | 传入 `preferences`；用 `CodeModelPicker` 的 `modal` host 打开两栏面板 |
     | 选择器壳 | `apps/web/src/components/CodeModelPicker.tsx` | 触发器 + 居中弹层/遮罩；关闭后恢复触发器；复用 S1 面板 |
     | 测试 | `apps/web/tests/codeModelPicker.test.tsx` / `codeDraftSession` 相关测试 | 草稿页打开/关闭/选中同步 |

   - **输入 / 输出与关键状态表**：

     | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
     | --- | --- | --- | --- | --- |
     | `CodeModelPicker` | `variant` | `'embedded' \| 'modal'` | 草稿页传 `modal`；会话内不传或 `embedded` | 6.2 |
     | `CodeModelPicker` | `open` | `boolean` | 触发器打开；Esc/遮罩/关闭按钮关闭 | 6.2 |
     | `CodeDraftSession` | `modelId` | `string` | 关闭后保留；与会话内同一选择 | 6.2 |
     | `CodeDraftSession` | `modelOptions` | `CodeModelOptionSelection[]` | 关闭后保留；发送时透传 | 6.2 |
     | 保存偏好 | `onPreferencesSaved` | `() => void` | 成功后刷新草稿页能力目录 | 6.2 |

   - **关键状态**：`open`、`saving`、`error`、`hiddenOpen`；草稿页加载中/空/失败沿用 S1。
5. **改动边界与禁区**：
   - 预计新增/修改：`CodeDraftSession.tsx`、`CodeModelPicker.tsx`、相关测试；约 3～5 个文件。
   - 本片禁区：不改草稿页附件/技能/语音/发送/键盘逻辑；不做手机两步（S3）；不做错误态加固（S4）；不新增 API。
6. **验收断言与测试接缝**：
   - **前提** 新会话页已选 Codex；**操作** 点模型胶囊；**预期** 居中弹层出现，两栏布局与会话内一致；点模型/档位立即生效；关闭后草稿仍显示新选择。
   - **前提** 弹层打开；**操作** 点遮罩/Esc/关闭；**预期** 关闭，不误发消息、不丢草稿。
   - **前提** 草稿页与另一会话同时打开；**操作** 在草稿页收藏/隐藏；**预期** 保存成功后刷新，另一处下次打开看到最新偏好。
7. **验证命令与证据边界**：
   - `[自动]` `[已核实]` `.` → `npm run typecheck && npm run lint` → 退出码 0。
   - `[自动]` `[已核实]` `.` → `npx vitest run apps/web/tests/codeModelPicker.test.tsx` → 0 失败。
   - `[人工]` `[待核实]` 桌面 1280/1440 新会话页 → 与原型一致；记录截图。
   - 收尾：回写账本、本地提交。

### S3 手机 390px 两步选择器（M2）

1. **交付结果（人话）**：手机底部弹层先选模型、再选档位；点模型立即生效并进入第二步；有「返回模型 / 完成」；收藏/隐藏/已隐藏分组可用，390px 不横向溢出。
2. **范围与依赖**：仓库/目录 `apps/web`｜新建数据结构/表：无｜前置依赖：S1、S2。
3. **必读上下文清单**：
   - 需求说明：`.docs/NBot/01-NBot-需求说明.md` → §3.14 第 1、3、5、7、10、11 条；黄金成功样例 12 手机部分
   - 方案设计：`.docs/NBot/02-NBot-模型选择器两栏-方案设计.md` → 第 3、4、6.2、6.3 节；Q-13、Q-15
   - 交互原型：`.docs/NBot/原型/2026-12-10-模型选择器两栏-效果图.html`（手机 390px 视图）
   - 代码参考：`apps/web/src/components/AgentModelControl.tsx`、`CodeDraftSession.tsx`、`CodeModelPicker.tsx`、`useIsCompactViewport`
4. **关键模块与输入输出契约**：
   - **核心模块/文件清单**：

     | 角色 | 相对路径与模块/类/组件名 | 核心职责与协作对象 |
     | --- | --- | --- |
     | 面板 | `apps/web/src/components/CodeModelPicker.tsx` → `CodeModelPanel` | 增加 `step: 1 \| 2`；第一步模型、第二步档位；返回/完成 |
     | 会话入口 | `apps/web/src/components/AgentModelControl.tsx` | 手机外层保持现有底部弹层；内层打开两步模型弹层 |
     | 草稿入口 | `apps/web/src/components/CodeDraftSession.tsx` | 手机底部弹层两步；桌面仍为 S2 居中弹层 |
     | 测试 | `apps/web/tests/codeModelPicker.test.tsx`、`codeLayout` 相关测试 | 390px 两步、返回/完成、无横向溢出 |

   - **输入 / 输出与关键状态表**：

     | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
     | --- | --- | --- | --- | --- |
     | `CodeModelPanel` | `step` | `1 \| 2` | 手机初始 1；点模型生效后进入 2；返回回 1 | 6.2 |
     | `CodeModelPanel` | `onBack` | `() => void` | 第二步返回第一步；不改变已选模型 | 6.2 |
     | `CodeModelPanel` | `onFinish` | `() => void` | 关闭弹层；不重复提交 | 6.2 |
     | 响应式 | `isCompact` | `boolean` | `<900px` 走底部弹层；桌面走 S1/S2 | 6.3 |
     | 断点 | Q-13 | `number` | 默认 900px；若 1024px 拥挤在 <1000px 回退两步 | 4 |
     | 外层 | Q-15 | `'sheet' \| 'tabs'` | 默认 `sheet`，保持现有外层 | 4 |

   - **关键状态**：`step`、`hiddenOpen`、`saving`、`error`；第二步无档位时显示「该模型没有声明额外档位」。
5. **改动边界与禁区**：
   - 预计新增/修改：`CodeModelPicker.tsx`、`AgentModelControl.tsx`、`CodeDraftSession.tsx`、CSS/测试；约 4～6 个文件。
   - 本片禁区：不改桌面两栏布局（S1/S2）；不新增 tabs（Q-15 默认不改）；不做 409/旧服务端回退（S4）；不改语音/发送/键盘。
6. **验收断言与测试接缝**：
   - **前提** 390px 宽；**操作** 打开模型选择器；**预期** 第一步模型列表可搜索/收藏/隐藏；点模型后进入第二步档位；返回回第一步；完成关闭。
   - **前提** 模型没有额外档位；**操作** 点模型进入第二步；**预期** 显示「没有声明额外档位」，仍可完成；不显示假控件。
   - **前提** 当前模型被隐藏；**操作** 打开第一步；**预期** 当前模型保留并标「已隐藏」，已隐藏分组可恢复；不横向溢出。
   - **前提** 390px + 深色；**操作** 走完两步；**预期** 对比度正常、按钮可点、无横向滚动。
7. **验证命令与证据边界**：
   - `[自动]` `[已核实]` `.` → `npm run typecheck && npm run lint` → 退出码 0。
   - `[自动]` `[已核实]` `.` → `npx vitest run apps/web/tests/codeModelPicker.test.tsx apps/web/tests/codeLayout.test.tsx` → 0 失败。
   - `[人工]` `[待核实]` 390px 真机/DevTools + 深色 → 两步可用、无溢出；记录截图。
   - 收尾：回写账本、本地提交。

### S4 409/500、空态与旧服务端回退（M3）

1. **交付结果（人话）**：目录为空时只显示原因，不出现假模型；保存时另一台设备刚改过，会提示并刷新，不静默覆盖；保存失败会回滚；旧服务端没有偏好快照时仍能选模型/档位。
2. **范围与依赖**：仓库/目录 `apps/web` + `apps/server`（主要测试）｜新建数据结构/表：无｜前置依赖：S1～S3。
3. **必读上下文清单**：
   - 需求说明：`.docs/NBot/01-NBot-需求说明.md` → §3.14 第 4、5、8 条；黄金失败样例 5；Q-04
   - 方案设计：`.docs/NBot/02-NBot-模型选择器两栏-方案设计.md` → 第 4、6.2、7 节
   - 交互原型：`.docs/NBot/原型/2026-12-10-模型选择器两栏-效果图.html`（409/空态）
   - 代码参考：`apps/web/src/components/CodeModelPicker.tsx`、`apps/web/src/lib/api.ts`、`apps/server/src/routes/code.ts`、`CodeModelSettingsCard.tsx`（409 处理参考）
4. **关键模块与输入输出契约**：
   - **核心模块/文件清单**：

     | 角色 | 相对路径与模块/类/组件名 | 核心职责与协作对象 |
     | --- | --- | --- |
     | 保存 hook | `apps/web/src/components/CodeModelPicker.tsx` 内部 / `apps/web/src/hooks/useCodeModelPreferenceActions.ts` | 乐观更新、expectedRevision、409/500 回滚 |
     | 回退 | `CodeModelPanel` | preferences 为空时调用 `api.listCodeModelPreferences()`；失败则只读 |
     | 错误 UI | `CodeModelPanel` | 409 横幅、500 回滚提示、空态、加载、stale |
     | 测试 | `apps/web/tests/codeModelPicker.test.tsx`、`apps/server/tests/codeCore.test.ts` | 409/500/回退/空态 |

   - **输入 / 输出与关键状态表**：

     | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
     | --- | --- | --- | --- | --- |
     | 保存错误 | `ApiClientError.status` | `number` | 409 冲突 / 500 服务失败 / 网络错误分文案 | 6.2 |
     | 乐观快照 | `previousPreferences` | `CodeModelPreferencesDto` | 失败回滚；不丢失当前选择 | 6.2 |
     | 回退读取 | `listCodeModelPreferences()` | `Promise<CodeModelPreferencesListDto>` | 仅当 capabilities 无 modelPreferences 时调用 | 6.2 |
     | 空态 | `models.length` | `number` | 0 时显示原因，不显示假模型 | 6.2 |
     | stale | `catalog.stale` | `boolean` | 显示「可能已过期」，不阻塞选择 | 6.2 |
     | 禁用 | `offline / saving` | `boolean` | 保存中禁用星标/隐藏；离线禁用写操作 | 6.2 |

   - **关键状态**：`saving`、`saveError`（409/500/网络）、`readOnlyFallback`、`empty`、`stale`。
5. **改动边界与禁区**：
   - 预计新增/修改：`CodeModelPicker.tsx`、可选 `useCodeModelPreferenceActions.ts`、测试、server 路由测试；约 4～6 个文件。
   - 本片禁区：不改服务端偏好 PUT 语义（409 已存在）；不新增接口/表；不做自动合并偏好；不做实时推送；不改会话发送/重试。
6. **验收断言与测试接缝**：
   - **前提** 模拟 `PUT` 返回 409；**操作** 点收藏/隐藏；**预期** 本地回滚，顶部/Toast 提示「另一台设备刚改过模型设置，已刷新」；不静默覆盖；刷新后可重试。
   - **前提** 模拟 `PUT` 返回 500/网络断开；**操作** 点收藏/隐藏；**预期** 回滚到上次状态，提示重试；当前会话不中断，发送不受阻。
   - **前提** 能力接口无 `modelPreferences`（旧服务端）；**操作** 打开选择器并收藏/隐藏；**预期** 回退读取偏好成功；仍失败则只读并提示去设置页。
   - **前提** 目录为空；**操作** 打开选择器；**预期** 显示具体原因与刷新按钮，不显示假模型/假档位。
7. **验证命令与证据边界**：
   - `[自动]` `[已核实]` `.` → `npm run typecheck && npm run lint` → 退出码 0。
   - `[自动]` `[已核实]` `.` → `npx vitest run apps/web/tests/codeModelPicker.test.tsx apps/server/tests/codeCore.test.ts` → 0 失败。
   - `[人工]` `[待核实]` 两台设备/两个浏览器模拟 409；断网模拟 500 → 提示、回滚、会话不中断；记录截图。
   - 收尾：回写账本、本地提交。

### S5 全量回归与交付（M3）

1. **交付结果（人话）**：桌面 1280/1440/1920 + 手机 390、深浅色、Codex/Cursor/agy 真机点检通过；全套测试与构建绿；交付说明写清怎么验收、怎么回滚；优化清单回写。
2. **范围与依赖**：仓库/目录 `apps/web` + `.docs`｜新建数据结构/表：无｜前置依赖：S1～S4。
3. **必读上下文清单**：
   - 需求说明：`.docs/NBot/01-NBot-需求说明.md` → §3.14、黄金成功样例 12、失败样例 5
   - 方案设计：`.docs/NBot/02-NBot-模型选择器两栏-方案设计.md` → 第 7 节、交付自检
   - 交互原型：`.docs/NBot/原型/2026-12-10-模型选择器两栏-效果图.html`
   - 代码参考：`apps/web/src/components/AgentModelControl.tsx`、`CodeModelPicker.tsx`、`CodeDraftSession.tsx`、`CodeModelSettingsCard.tsx`
4. **关键模块与输入输出契约**：
   - **核心模块/文件清单**：

     | 角色 | 相对路径与模块/类/组件名 | 核心职责与协作对象 |
     | --- | --- | --- |
     | 回归 | `.` | typecheck / lint / test / build；定向 Code 模型选择器测试 |
     | 交付说明 | `.docs/NBot/04-NBot-模型选择器两栏-交付说明.md`（新增） | 人工验收步骤、限制、回滚、证据 |
     | 清单 | `.docs/NBot/参考材料/后续优化清单.md` | P1-3 标「已处理」并附证据 |
     | 账本 | 本文件 2.1 / 2.2 | 回写 S1～S5 状态与证据 |

   - **输入 / 输出与关键状态表**：

     | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
     | --- | --- | --- | --- | --- |
     | 回归 | `npm test` | `command` | 全量通过，记录文件/用例数 | 7 |
     | 回归 | `npm run build` | `command` | 全 workspace 构建通过；记录 chunk 警告 | 7 |
     | 人工 | `viewport` | `1280/1440/1920/390` | 浅色/深色；无横向溢出 | 7 |
     | 人工 | `agents` | `Codex/Cursor/agy` | 各完成一次模型/档位/收藏/隐藏 | 7 |
     | 文档 | `04` 交付说明 | `markdown` | 含验收步骤、限制、回滚 | 7 |

   - **关键状态**：全量绿、人工待验、已验收（仅用户确认后）。
5. **改动边界与禁区**：
   - 预计新增/修改：`04` 交付说明、`03` 账本、`后续优化清单`、必要测试/样式修正；约 4～6 个文件。
   - 本片禁区：不新增功能；不放宽断言；不为过测改需求；不把原型 HTML 拷进源码；不 push。
6. **验收断言与测试接缝**：
   - **前提** 全量代码；**操作** `npm run typecheck && npm run lint && npm test && npm run build`；**预期** 全部退出码 0；记录测试总数与构建产物。
   - **前提** 真实 Codex/Cursor/agy；**操作** 桌面 1280/1440/1920 + 390 走模型/档位/收藏/隐藏/已隐藏恢复；**预期** 与原型一致，无溢出、无假控件。
   - **前提** 模拟 409/500/空目录/旧服务端；**操作** 按失败样例 5 回归；**预期** 提示、回滚、不中断会话、不静默覆盖。
   - **前提** 旧会话/历史模型；**操作** 打开旧会话；**预期** 模型/档位仍可用，不强制迁移、不写历史。
7. **验证命令与证据边界**：
   - `[自动]` `[已核实]` `.` → `npm run typecheck && npm run lint` → 退出码 0。
   - `[自动]` `[已核实]` `.` → `npm test` → 全部通过，记录文件/用例数。
   - `[自动]` `[已核实]` `.` → `npm run build`（TEMP/TMP 指向 `tmp/esbuild-temp`）→ 全 workspace 成功。
   - `[自动]` `[已核实]` `.` → `python -B .agents/skills/wf-review/scripts/preflight.py` → 机械命中 0/0。
   - `[人工]` `[待核实]` 桌面/手机/深浅色/三助手/409 → 与原型一致；记录未验项。
   - 收尾：更新 `04` 与清单；贴新鲜输出；回写账本；本地提交。

---

## 5. 执行中变更与受阻登记

> **4 态严格枚举（防状态含糊）**：
> - `已拍板(覆盖契约)`：经用户明确确认，执行与审查期**优先覆盖第 4 节旧条款**
> - `待拍板(受阻)`：当前受阻项，须等待用户裁决后才能继续相关切片
> - `仅记录(不改契约)`：纯实现备忘或过程日志，**不得改变任何需求或契约边界**
> - `已废止`：已被后续新决议替代的旧记录

| 日期 | 受影响切片 | 变更或受阻描述 | 覆盖条款与是否需回写 `01`/`02` | 处理状态（4 态选一） |
| --- | --- | --- | --- | --- |
| 2026-12-10 | S1～S5 | 初始计划；执行模式 `auto`，Git 策略 `slice-auto` | 无 | `已拍板(覆盖契约)` |
| 2026-12-10 | S1、S3 | Q-13 窄桌面断点默认 900px；如 1024px 实测拥挤，在 <1000px 回退两步 | 只影响断点，不需回写 01/02 | `仅记录(不改契约)` |
| 2026-12-10 | S2 | Q-14 草稿页默认居中弹层 | 只影响宿主样式，不需回写 01/02 | `仅记录(不改契约)` |
| 2026-12-10 | S3 | Q-15 手机外层保持现有底部弹层，不改为 tabs | 只影响移动端外壳，不需回写 01/02 | `仅记录(不改契约)` |
| 2026-12-10 | S1～S4 | 业务契约审查回修：默认模型清空、Agent 切换前禁用模型面板、agy 全量组 ID、旧服务端/409 重读偏好、500 人话文案、方向键与 24px 触控、模型可见性入口、全隐藏回退 | 覆盖 D-53/D-54/D-56/D-57；不改 01/02 契约，只修实现 | `已拍板(覆盖契约)` |
| 2026-12-10 | S1～S4 | 工程规范审查回修：首开回退稳定 loader/请求 token、Agent 切换重置偏好、保存/刷新 revision 竞态、手机 portal/Esc/aria-modal/焦点、搜索框方向键、关键回退测试 | 覆盖 01 §3.14-4/8/10 与 02 §6.2/§7；不改 01/02 契约，只修实现与测试 | `已拍板(覆盖契约)` |

---

## 6. 落盘前 6 项一致性门禁

| 序号 | 门禁项 | 结果与说明 |
| --- | --- | --- |
| 1 | `[需人判断]` `01` 每条核心规则与全部黄金验收样例均已映射到具体切片 | 通过：§3.14 第 1～11 条、成功样例 12、失败样例 5 均在覆盖矩阵 |
| 2 | `[机器可判]` `02` 每个数据对象、接口/命令、界面/交互均已落入第 3 节覆盖矩阵 | 通过：DTO、GET/PUT、桌面/草稿/手机/已隐藏/错误态均已列 |
| 3 | `[机器可判]` 切片依赖无环，状态图例与模板 6 态一致，第 5 节状态与 4 态枚举一致，无模板占位符残留 | 通过：S1→S2→S3→S4→S5 依赖单向；6 态/4 态已对齐 |
| 4 | `[需人判断]` 切片契约字段名、类型与约束和 `02` 完全一致（一字段一行，无漂移） | 通过：`modelPreferences`、`expectedRevision`、`CodeModelPanel` 字段与 02 一致 |
| 5 | `[需人判断]` 无未批准的静默降级，所有验证命令如实标注核实状态与执行者 | 通过：无降级；命令均标注 `[已核实]/[待核实]` 与 `[自动]/[人工]` |
| 6 | `[机器可判]` 文首已写工作区根，各切片必读清单使用统一相对路径 + 精准节号，未重抄 `02` 公式正文，且文首已记录执行模式 `auto` | 通过：工作区根 `.`；路径均为 `.docs/NBot/...`；执行模式 `auto` 已记录 |
