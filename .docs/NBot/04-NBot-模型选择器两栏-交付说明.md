# 本轮交付提测：模型选择器两栏（状态：待人工测试）

> 依据计划：`.docs/NBot/03-NBot-模型选择器两栏-实现切片计划.md`｜执行模式：`auto`｜涵盖切片：`S1～S5`｜生成时间：`2026-12-10 20:30`
> **发布阻断**：S1～S4 仅 `自测通过`、S5 `待人工测试`，未达到 `wf-ship` 模式 A「全部已验收」条件；本文件仅作提测/验收快照，人工验收通过前不得合并主干或发布。
> **本文件为跨工具提测交接快照（非进度账本），前半截供非技术人员验收点检，后半截供开发与独立审查核对。**

---

## 第一部分：人工验收指南（非技术人员必读）

### 1. 本轮做完了什么（人话）

- **会话内模型选择器**：点输入条的 Agent/模型胶囊，中间「模型与档位」变成左右两栏：左边选模型、搜索、收藏、隐藏；右边只显示当前模型真实声明的 Reasoning / Context / Fast。点模型或档位立即生效，弹层保持打开。
- **草稿页模型选择器**：新会话页点模型胶囊，打开同一块两栏面板；桌面居中弹层，手机底部弹层；选中值与会话内一致。
- **收藏/隐藏**：选择器内可直接收藏或隐藏；收藏置顶；隐藏的模型进入左栏底部「已隐藏 (N)」分组，可逐行恢复；隐藏当前正在用的模型时不打断会话，只标「已隐藏」。
- **agy 思考族**：合并行按整组收藏/隐藏；设置页仍按真实 flat 模型逐个管理。
- **手机 390px**：底部弹层分两步——先选模型、再选档位；有「返回模型 / 完成」；完成关闭。
- **异常与兼容**：保存冲突 409 会提示「另一台设备刚改过」并刷新/重读偏好；500/网络失败回滚到上一次成功状态并显示中文 `userMessage`；目录为空只显示原因，不伪造模型；旧服务端没有偏好快照时按需读取，失败则只读但仍可选模型/档位。
- **审查回修**：默认模型会真正清空服务端模型；Agent 未应用切换时模型面板禁用并提示先应用；agy 组行按全量 flat ID 收藏/隐藏；旧服务端回退使用稳定 loader/请求 token，首开不会被父级重渲染取消；保存中禁用刷新并只接受更新 revision 的快照；手机内层弹层 portal 到 body、Esc 只关最上层、补 `aria-modal`/焦点圈定；搜索框方向键不再被列表导航抢走；模型/档位支持方向键移动与 ≥24px 触控目标；面板内提供「管理模型可见性」入口；所有模型被隐藏时不再强行选中隐藏模型。
- **数据与兼容**：无数据库迁移；无新接口；能力接口只多一个可选 `modelPreferences` 快照字段；不改变模型校验、会话创建/切换、Worker 探测与设置页排序/批量。

### 2. 怎么打开 & 照着点这几步

- **启动/打开方式**：仓库根目录运行 `npm run dev`（Hub + Web）或 `npm run dev:desktop`（桌面端 + Worker）；浏览器打开 Web 开发地址并登录主人账号。
- **准备项**：至少一个可用 Code 助手（Codex / Cursor / agy 任一）；有多个模型和档位更好；有第二台设备/浏览器可验跨端。

逐项点检：

1. **会话内桌面两栏**：进入一条 Code 会话，点输入条上的 Agent/模型胶囊；确认中间区域是「左模型 + 右档位」，Agent 列与权限列还在；点一个模型、再点一个档位，确认立即生效且弹层不关闭。
2. **只显示声明项**：切到不同模型，确认右栏只显示该模型真实有的 Reasoning / Context / Fast；没有的项不出现，不出现灰死的假控件。
3. **收藏 / 隐藏 / 恢复**：点模型行星标，确认收藏后置顶；点隐藏，确认从新会话列表消失并进入「已隐藏 (N)」；展开分组点「恢复」，确认回来。收藏与隐藏互不取消。
4. **隐藏当前模型**：在会话内隐藏当前正在用的模型；确认当前会话仍保留该模型并标「已隐藏」，不强制切换、不打断会话；新会话不再出现。
5. **agy 整组**：选 agy 的合并模型行，点收藏/隐藏；确认整族一起变；打开设置页「模型可见性」，确认仍按真实 flat 模型逐个显示。
6. **草稿页**：回到新会话页，点模型胶囊；确认桌面居中弹层、两栏布局与会话内一致；关闭后草稿仍保留新选择；不误发消息。
7. **手机 390px**：切 390px 宽（或手机）；打开选择器，确认第一步选模型、点模型进入第二步选档位；点「返回模型」可回退，点「完成」关闭；无横向溢出，深色对比正常。
8. **异常/兼容**：模拟另一台设备同时改偏好（或断网后重试）；确认 409/失败有明确提示、状态回滚、不静默覆盖；把 Worker 断开或助手模型目录置空，确认空态只显示原因，不显示假模型。

### 3. 测完后怎么回复我

- **如果验收通过**：直接回复「模型选择器两栏验收通过」。
- **如果测出问题**：回「第几条 + 实际现象 + 截图 + 助手/模型」，我在当前分支原地修复后再复测。
- **如果想先做独立审查**：运行 `/wf-review 审查 @.docs/NBot/03-NBot-模型选择器两栏-实现切片计划.md 当前待测模块`。

---

## 第二部分：改动清单与新鲜验证证据（供开发与审查 AI 核对，非技术人员可跳过）

### 4. 仓库与改动清单

- **仓库 `.`**（分支 `feat/code-workspace-redesign`，代码 HEAD `d26f0ba`，文档 HEAD `593e473`；S1～S4 已按 `slice-auto` 本地提交，未推送）：
  - `[修改]` `packages/shared/src/code.ts`：`CodeAgentCapabilitiesDto` 增加可选 `modelPreferences` 快照（含 revision）。
  - `[修改]` `apps/server/src/routes/code.ts`：能力接口 fresh / cached / fallback 三分支统一附带偏好快照；不改偏好 PUT 逻辑。
  - `[新增]` `apps/web/src/components/CodeModelPanel.tsx`：桌面两栏、手机两步、搜索、收藏/隐藏、已隐藏分组、409/500 回滚、旧服务端回退。
  - `[新增]` `apps/web/src/components/CodeModelDialog.tsx`：草稿页触发器 `CodeModelTrigger` 与居中/底部弹层 `CodeModelDialog`。
  - `[新增]` `apps/web/src/lib/codeModelPreferences.ts`：偏好快照映射、整组 toggle、收藏置顶排序、搜索命中、可见列表。
  - `[修改]` `apps/web/src/components/AgentModelControl.tsx`：桌面弹层加宽到约 940px，中间列内联两栏面板；手机改为触发器 + 内层两步弹层；点模型/档位立即写回会话。
  - `[修改]` `apps/web/src/components/CodeDraftSession.tsx` / `CodeWorkbench.tsx`：草稿页接入同一面板、偏好保存与按需读取。
  - `[修改]` `apps/web/src/components/CodeThread.tsx` / `src/App.tsx`：透传模型快速生效、偏好保存/读取回调。
  - `[修改]` `apps/web/src/components/CodeModelPicker.tsx`：导出面板复用的显示/档位 helper；旧选择器保留兼容。
  - `[新增/修改]` 测试：`apps/web/tests/codeModelPreferences.test.ts`（5）、`apps/web/tests/codeModelPanel.test.tsx`（15，含首开重渲染/agy/键盘/409 重读/500 人话/迟到快照）、`apps/web/tests/codeModelDialog.test.tsx`（2）、`apps/web/tests/codeAgentSettings.test.tsx`（12，含默认模型/Agent 切换/390px 两步/内层 Esc）、`apps/server/tests/codeModelOptions.test.ts`（1，含 fresh 快照与 409）。
  - `[文档]` `.docs/NBot/03-NBot-模型选择器两栏-实现切片计划.md`、`.docs/NBot/04-NBot-模型选择器两栏-交付说明.md`、`.docs/NBot/参考材料/后续优化清单.md`、`.docs/NBot/审查/最新提测.md`。
- **需人工执行的外部脚本 / 数据库 DDL**：无（本批无迁移）。
- **已启用外部降级占位 / 遗留说明**：旧服务端无偏好快照时按需读取一次，仍失败则只读；Q-13 窄桌面断点、Q-14 草稿页居中弹层、Q-15 手机外层保持现有弹层均按默认实现。

### 5. 新鲜验证证据（本轮实跑输出）

- `[自动]` `.` → `npm run typecheck`
  - 退出码：`0`｜结果摘要：shared / worker / server / web 四个 workspace 全部通过。
- `[自动]` `.` → `npm run lint`
  - 退出码：`0`｜结果摘要：ESLint 无阻塞错误。
- `[自动]` `.` → `npm test`
  - 退出码：`0`｜结果摘要：`Test Files 80 passed (80)`、`Tests 342 passed (342)`（含两轮审查回修新增用例）。
- `[自动]` `.` → `npm run build`（本机需把 `TEMP`/`TMP` 指向 `tmp/esbuild-temp`）
  - 退出码：`0`｜结果摘要：shared / worker / server / web 全部构建成功；Web 产物 `apps/web/dist/` 生成。
  - 体积提示：`code-workbench` 531.70 kB（gzip 157.04 kB），Vite >500KB 警告为既有 chunk 体积提示，不阻塞构建。
- `[自动]` `.` → `python -B .agents/skills/wf-review/scripts/preflight.py`
  - 结果摘要：机械红线命中 `0 / 0`；工作区无未提交代码/未跟踪文件（提交前快照）。
- **定向测试证据**：`codeModelPreferences` 5/5；`codeModelPanel` 15/15（含首开父级重渲染、409、500 人话、空态、旧服务端回退、agy 全量组、键盘、迟到快照、可见性入口）；`codeModelDialog` 2/2（桌面 + 390px 两步）；`codeAgentSettings` 12/12（含默认模型清空、Agent 切换保护、390px 会话内两步与内层 Esc）；`codeModelOptions` 1/1（含 fresh 快照与 409 冲突）。
- **内部自审状态**：S1～S4 已按切片自测；独立业务契约审查已回修 5 项 `[重要]`（默认模型清空、Agent 切换保护、agy 全量组 ID、旧服务端/409 重读、人话错误文案）；独立工程规范审查已回修 1 项 `[阻塞]`（首开回退被父级重渲染取消）与 6 项 `[重要]`（Agent 交叉偏好、保存/刷新 revision 竞态、手机 portal/Esc、搜索框方向键、aria-modal/焦点、关键回退测试），并补键盘/24px/可见性入口/全隐藏回退。最终结论见 `.docs/NBot/审查/最新审查.md`。

### 6. 无法仅凭自动化验证的项（须人工实机确认）

- 真实 Codex / Cursor / agy 的 1280 / 1440 / 1920 桌面视觉排版与两栏宽度；900～1024px 窄桌面是否拥挤（Q-13）。
- 真实 390px 手机/DevTools 的两步手感、深色对比、无横向溢出。
- 两台设备同时改偏好的真实 409 流程（自动化用 ApiClientError 模拟）。
- 旧服务端没有 `modelPreferences` 时的真实按需读取/只读降级（自动化用 mock 覆盖）。
- agy 整组收藏/隐藏后设置页仍按 flat 模型显示的实机确认。
- **遗留风险（非本批 diff）**：服务端偏好 PUT 仍是「先读 revision、再比较、再写入」的非原子乐观锁；极端并发双写可能双方都 200 并后写覆盖。本批不改服务端偏好 PUT，后续建议用事务内 `SELECT ... FOR UPDATE` 或 `UPDATE ... WHERE revision = expectedRevision` 修复，并补并发测试。

### 7. 回滚

- **无数据库迁移**：回滚只需回退 Web/Hub 代码或部署上一版 Web 构建。
- **共享契约可选字段**：旧前端/旧 Hub 不传/不读 `modelPreferences` 仍兼容；不影响会话、消息、审批与权限。
- **代码回滚点**：S1 `ab19f9e`、S2 `a6e8e5a`、S3 `2c5e566`、S4 `04d4953`；审查回修 `bfe28c9`、`7236fa8`、`d26f0ba`；S5 文档收口 `c91fe9a`、`6bcf10a`、`593e473`。
- **禁止**：自动 `git push`、合并主干、强推、`git reset --hard`；如需回滚由主人手动决定。
