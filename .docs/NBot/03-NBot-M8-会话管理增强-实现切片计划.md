# NBot M8 会话管理增强实现切片计划

> **工作区根（换设备只改这一行）**：`.`
> **上游唯一事实源**（以下均基于工作区根定位，执行每个切片前只打开必读清单点名章节，不重抄公式）：
> - 需求说明：`.docs/NBot/01-NBot-需求说明.md`（§2.3 角色与权限、§3.3 Chat 单聊/群聊）
> - 方案设计：`.docs/NBot/02-NBot-方案设计.md`（§3 左侧会话栏、§6.1 数据结构、§6.2 接口契约）
> - 交互原型：`.docs/NBot/原型/会话右键菜单.html`
> - 本次拍板记录：2026-12-08 用户确认「归档可恢复 + 删除永久」「每人自己的置顶」「已归档放侧栏底部抽屉」
>
> **已确认执行模式**：`auto 全自动直出`｜**Git 存档策略**：`slice-auto`

---

## 1. 环境实查与执行期禁区

### 1.1 仓库与验证命令实查（以真实目录为准）

| 角色/仓库 | 相对路径 | 当前/目标分支 | 实际验证命令（含核实状态与执行者） | 与项目基线的差异说明 |
| --- | --- | --- | --- | --- |
| 单仓 Monorepo | `.` | `feat/conversation-menu`（从当前 `feat/discover-provider-models` 切出） | `[已核实]` `[自动]` `npm run typecheck` | 无 |
| 单元/集成测试 | `.` | 同上 | `[已核实]` `[自动]` `npm test` | 无；现有 `apps/web/tests/sidebarNav.test.tsx` 为未跟踪既有文件，不纳入本功能提交 |
| 生产构建 | `.` | 同上 | `[已核实]` `[自动]` `npm run build` | 无 |
| 数据库迁移 | `.` | 同上 | `[已核实]` `[自动]` `npm run db:migrate`（真实 PostgreSQL 时人工执行） | 测试使用 PGlite 内存库自动跑迁移 |
| 语法/风格 | `.` | 同上 | `[已核实]` `[自动]` `npm run lint` | 无 |

### 1.2 本次执行禁区快照（不可突破）

- **安全与 Git 红线**：按 `slice-auto` 只在当前功能分支本地提交；全档禁 `git push`、合并主干、强推与在主干分支直接编码；禁写明文密钥、Token、私钥或真实生产 IP。
- **保护禁区**：不删改 `.agents/`、`AGENTS.md`、既有历史测试与未授权公共配置；不把 `.docs/NBot/原型/会话右键菜单.html` 拷贝进 `apps/` 生产源码。
- **项目特有红线摘要**：① 家人端仍严禁看到仅主人可见助手及其会话；② 永久删除必须有服务端权限校验与级联清理，不能只靠前端确认；③ 定时任务在归档时必须暂停、恢复后继续、永久删除时一并清除。

---

## 2. 切片总览、6 态进度账本与断点续跑槽位

### 2.1 切片总览与进度账本（给人审批 + 给执行实时回写）

> **6 态进度枚举**：`待开工` / `进行中` / `自测通过` / `待人工测试` / `已验收` / `受阻`。

| 编号 | 功能模块分组 | 切片标题 | 仓库/端 | 前置依赖 | 做完你能看到/点到什么（人话效果与黄金样例） | 状态 | 验收证据（日期/命令/结果） |
| --- | --- | --- | --- | --- | --- | --- | --- |
| S1 | M1 会话操作菜单 | 右键菜单 + 复制 ID + 重命名 | `apps/web` | — | 侧栏任意会话右键（手机长按）弹出菜单；复制 ID 有 toast；改名后列表和聊天标题同步更新；浏览器原生菜单不再出现 | 待人工测试 | 2026-12-08 · `npx vitest run apps/web/tests/conversationMenuUi.test.tsx` 6/6、`sidebarNav.test.tsx` 5/5、`npm run typecheck --workspace @nbot/web` 退出码 0 |
| S2 | M2 置顶 | 每人独立置顶 + 置顶区 | `packages/shared` + `apps/server` + `apps/web` | S1 的菜单入口 | 列表顶部出现「置顶」区；点「置顶」后会话移上去，再点取消；刷新/换设备仍保留；家人看不到你的置顶 | 待人工测试 | 2026-12-08 · `conversationMenu.test.ts` 1/1、`conversationMenuUi.test.tsx` 7/7、`sidebarNav.test.tsx` 5/5、全仓 `typecheck`/`lint` 退出码 0 |
| S3 | M3 归档与删除 | 已归档抽屉 + 永久删除 | `packages/shared` + `apps/server` + `apps/web` | S1 菜单入口；S2 的排序与恢复逻辑 | 列表底部出现「已归档 n」；归档后会话消失、5 秒内可撤销；抽屉里可恢复或永久删除；删除后聊天记录和定时任务一起清除 | 待人工测试 | 2026-12-08 · 全量测试 31 文件 / 91 用例通过（临时低内存 Vitest 配置）；`conversationMenu.test.ts` 1/1、`conversationMenuUi.test.tsx` 11/11、`conversationMenuApp.test.tsx` 4/4、`sidebarNav.test.tsx` 5/5、`multiSessionUi.test.tsx` 6/6；`typecheck`/`lint`/`build` 全仓通过；独立 API 验证 pin→archive→restore→purge→cascade 通过 |

### 2.2 断点续跑记录（由阶段 4 `wf-execute` 自动维护）

| 字段 | 当前记录 |
| --- | --- |
| 最近停机模块与切片 | S1-S3 全部自测通过，等待人工验收 |
| 当前验收状态 | `待人工测试` |
| 当前关联审查报告状态 | `复核通过（PASS，无 BLOCKER/IMPORTANT）` |
| 本轮改动摘要与人工前置项 | 右键菜单/复制/重命名；每人独立置顶；已归档抽屉/恢复/永久删除；聊天页删除文案改为归档；定时任务级联清理 |
| 已启用外部降级占位 / 遗留说明 | 本机虚拟内存偏低时，PGlite 测试需临时低内存 Vitest 配置（不提交）；生产代码无降级 |
| 下一轮续跑入口 | `—（等待人工验收）` |
| 更新日期 | 2026-12-08 |

---

## 3. 需求与设计覆盖矩阵（防漏项核对）

| 来源类型 | 条目（功能规则 / 黄金样例 / 数据结构 / 接口或命令 / 页面） | 归属切片 | 备注（含获批降级说明） |
| --- | --- | --- | --- |
| 用户拍板 | 复制会话 ID | S1 | 复用现有 `ConversationDto.id` |
| 用户拍板 | 重命名 | S1 | 复用现有 `PATCH /api/v1/conversations/:id` |
| 用户拍板 | 置顶 / 取消置顶（每人独立） | S2 | 新增 `conversation_pins` 表与 `PATCH /api/v1/conversations/:id/pin` |
| 用户拍板 | 归档可恢复 | S3 | 复用现有 `DELETE` 软归档与 `POST /restore` |
| 用户拍板 | 永久删除 | S3 | 新增 `POST /api/v1/conversations/:id/purge`，服务端权限 + 级联 |
| 用户拍板 | 已归档入口在侧栏底部抽屉 | S3 | 新增 `GET /api/v1/conversations/archived` |
| 权限规则 | 单聊成员可改名/归档/删除；群聊仅主人 | S1/S3 | 沿用现有服务端校验口径 |
| 权限规则 | 置顶只影响本人，不影响家人 | S2 | 按 `user_id` 隔离并只向本人广播 |
| 交互规则 | 右键 / 长按 / 行尾 ⋯ / 键盘打开菜单 | S1 | 只在会话行拦截原生右键 |
| 交互规则 | 菜单边界、Esc/外部点击/滚动关闭、键盘导航 | S1 | 新组件 `ConversationContextMenu` |
| 交互规则 | 归档 5 秒撤销、恢复后保留置顶 | S3 | toast action + `pinned_at` 行保留 |
| 数据联动 | 归档暂停定时任务、恢复继续、永久删除级联清除 | S3 | `runDue` 已过滤 `archived_at IS NULL`；`bot_schedules` 级联 |
| 既有资产 | 现有聊天页 `⋯` 菜单 | S1/S3 | 共享动作；S3 将其「删除会话」文案改为「归档」 |

---

## 4. 切片明细（供执行 AI 按干净会话独立实现，非技术人员可跳过）

### S1 会话操作菜单：右键菜单 + 复制 ID + 重命名

1. **交付结果（人话）**：在侧栏任一聊天会话上右键、点行尾 `⋯` 或手机长按，弹出 NBot 自己的菜单；可复制会话 ID、打开重命名弹窗并保存；浏览器原生右键菜单不再出现。
2. **范围与依赖**：仓库/目录 `apps/web`｜新建数据结构/表：无｜前置依赖：无。
3. **必读上下文清单**：
   - 需求说明：`.docs/NBot/01-NBot-需求说明.md` §2.3、§3.3
   - 方案设计：`.docs/NBot/02-NBot-方案设计.md` §3 左侧会话栏
   - 交互原型：`.docs/NBot/原型/会话右键菜单.html`
   - 代码参考：`apps/web/src/components/Sidebar.tsx`、`apps/web/src/components/ChatThread.tsx`
4. **关键模块与输入输出契约**：
   - **核心模块/文件清单**：

     | 角色 | 相对路径与模块/类/组件名 | 核心职责与协作对象 |
     | --- | --- | --- |
     | 菜单组件（新） | `apps/web/src/components/ConversationContextMenu.tsx` | portal 定位、键盘/外部关闭、按可用动作渲染菜单项 |
     | 侧栏 | `apps/web/src/components/Sidebar.tsx` | 会话行改为「行容器 + 主按钮 + 行尾 ⋯」；右键/长按；置顶区预留；已归档入口预留 |
     | 重命名弹窗（新） | `apps/web/src/components/RenameConversationDialog.tsx` | 输入、回车保存、Esc 取消、saving/error 态 |
     | Toast（新） | `apps/web/src/components/ToastHost.tsx` | 底部轻提示；支持撤销动作 |
     | 应用状态 | `apps/web/src/App.tsx` | 复制、重命名、toast、菜单回调接线 |
     | 样式 | `apps/web/src/styles/theme.css` | 行尾 ⋯ 悬停/触屏常显规则 |

   - **关键状态与绑定契约**：

     | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
     | --- | --- | --- | --- | --- |
     | `SidebarItem` | `pinnedAt` | `string \| null \| undefined` | S1 仅预留，不参与渲染 | §6.1 |
     | `ConversationContextMenu` | `x` / `y` | `number` | 视口内 clamp，四周至少 8px | §3 |
     | `ConversationContextMenu` | `item` | `SidebarItem \| null` | 仅 `group === 'chat'` 的行可打开 | §3 |
     | `ConversationContextMenu` | `canRename` / `canArchive` / `canDelete` | `boolean` | 单聊成员可；群聊仅主人；S1 仅 rename 传入 | §2.3 |
     | `RenameConversationDialog` | `title` | `string` | trim 后 1~80 字；空值禁用保存 | §6.2 |
     | `ToastState` | `title` / `detail` / `actionLabel` | `string` | detail 可空；action 最多一个 | §3 |

5. **改动边界与禁区**：
   - 预计新增/修改：`ConversationContextMenu.tsx`（新）、`RenameConversationDialog.tsx`（新）、`ToastHost.tsx`（新）、`Sidebar.tsx`、`App.tsx`、`theme.css`、`apps/web/tests/conversationMenuUi.test.tsx`（新）。约 7 个文件。
   - 本片禁区：不改服务端、不改数据库、不改 ChatThread 的消息流与发送逻辑；不把原型 HTML 当正式组件。
6. **验收断言与测试接缝**：
   - 观察接缝：React 组件交互、`onCopyId`/`onRequestRename` 回调、DOM 菜单角色。
   - **前提**侧栏渲染一条单聊和一条群聊，**操作**在单聊行上触发 `contextmenu`，**预期**出现 `role="menu"`，菜单项含「复制会话 ID」「重命名」，且浏览器默认事件被 `preventDefault`。
   - **前提**菜单已打开，**操作**点击「复制会话 ID」，**预期**回调收到该会话 ID，toast 出现「已复制会话 ID」。
   - **前提**菜单已打开，**操作**点击「重命名」并输入新名称、回车，**预期**重命名弹窗关闭、`onRenameConversation` 收到 `(id, title)`、列表标题更新。
   - **前提**家人角色查看群聊，**操作**右键，**预期**不显示「重命名」（群聊仅主人可改）。
   - **前提**手机触摸指针，**操作**长按 520ms，**预期**菜单打开且随后 click 不触发会话选中。
7. **验证命令与证据边界**：
   - `[自动]` `[已核实]` `npm --workspace @nbot/web run typecheck` → 通过标准：退出码 0。
   - `[自动]` `[已核实]` `npx vitest run apps/web/tests/conversationMenuUi.test.tsx` → 通过标准：全部用例通过。
   - 收尾：贴新鲜输出、按规范补齐业务代码中文注释、即时回写 2.1 账本。

### S2 置顶：每人独立置顶 + 置顶区

1. **交付结果（人话）**：右键菜单出现「置顶」；点后会话移到列表顶部「置顶」区并显示图钉；再点「取消置顶」回到原分组；刷新、换设备、换家人账号都各自独立。
2. **范围与依赖**：仓库/目录 `packages/shared` + `apps/server` + `apps/web`｜新建数据结构/表：`conversation_pins`｜前置依赖：S1。
3. **必读上下文清单**：
   - 需求说明：`.docs/NBot/01-NBot-需求说明.md` §2.3
   - 方案设计：`.docs/NBot/02-NBot-方案设计.md` §6.1、§6.2
   - 交互原型：`.docs/NBot/原型/会话右键菜单.html`（置顶状态）
   - 代码参考：`apps/server/src/routes/conversations.ts`、`apps/server/src/db/schema/chat.ts`、`apps/web/src/lib/api.ts`
4. **关键模块与输入输出契约**：
   - **核心模块/文件清单**：

     | 角色 | 相对路径与模块/类/组件名 | 核心职责与协作对象 |
     | --- | --- | --- |
     | 迁移（新） | `apps/server/drizzle/0012_conversation_pins.sql` | 建表与索引 |
     | Schema | `apps/server/src/db/schema/chat.ts` | Drizzle `conversationPins` 映射 |
     | 共享契约 | `packages/shared/src/chat.ts` | `ConversationDto.pinnedAt`、`ConversationPinReqSchema` |
     | 路由 | `apps/server/src/routes/conversations.ts` | 列表左连置顶、`PATCH /:id/pin`、个人 WS 广播 |
     | API 客户端 | `apps/web/src/lib/api.ts` | `pinConversation` |
     | 侧栏 | `apps/web/src/components/Sidebar.tsx` | 置顶分组、图钉、取消置顶菜单项 |
     | 菜单 | `apps/web/src/components/ConversationContextMenu.tsx` | 置顶/取消置顶动作 |
     | 应用状态 | `apps/web/src/App.tsx` | 乐观更新、失败回滚、WS `conversation.pin_changed` |
     | 测试 | `apps/server/tests/conversationMenu.test.ts`、`apps/web/tests/conversationMenuUi.test.tsx` | 服务端隔离 + 前端置顶区 |

   - **输入 / 输出与持久化关键字段表**：

     | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
     | --- | --- | --- | --- | --- |
     | `conversation_pins.conversation_id` | `conversationId` | `uuid` | 必填，FK conversations，级联删除 | §6.1 |
     | `conversation_pins.user_id` | `userId` | `uuid` | 必填，FK users，级联删除 | §6.1 |
     | `conversation_pins.pinned_at` | `pinnedAt` | `timestamptz` | 默认 NOW()，同用户同会话唯一 | §6.1 |
     | `ConversationDto` | `pinnedAt` | `string \| null \| undefined` | 列表查询时返回；其他返回路径未查询时省略，前端保留旧值 | §6.2 |
     | `ConversationPinReq` | `pinned` | `boolean` | 必填；true 插入/刷新时间，false 删除 | §6.2 |
     | `ConversationPinResp` | `conversationId` / `pinnedAt` | `string` / `string \| null` | 与请求会话一致；false 时 null | §6.2 |

5. **改动边界与禁区**：
   - 预计新增/修改：迁移、schema、shared、routes、api.ts、Sidebar、ContextMenu、App、两个测试文件。约 9 个文件。
   - 本片禁区：不改变归档语义；不把置顶做成全家共享；不向非本人广播置顶事件；不改消息发送/流式逻辑。
6. **验收断言与测试接缝**：
   - 观察接缝：`GET /api/v1/conversations` 的 `pinnedAt` 与排序、`PATCH /:id/pin`、WS 事件、React 置顶区。
   - **前提**主人与家人各自登录，**操作**主人置顶单聊，**预期**主人列表 `pinnedAt` 非空且排第一，家人列表同一会话 `pinnedAt` 为空且顺序不变。
   - **前提**同一用户两台设备，**操作**A 设备置顶，**预期**B 设备收到 `conversation.pin_changed` 并移到置顶区。
   - **前提**已置顶会话，**操作**刷新页面，**预期**置顶状态与排序保留。
   - **前提**非成员，**操作**调用 pin 接口，**预期** 403 且不落库。
   - **前提**归档后再恢复，**操作**恢复，**预期** `pinned_at` 行仍在，恢复后仍置顶。
7. **验证命令与证据边界**：
   - `[自动]` `[已核实]` `npx vitest run apps/server/tests/conversationMenu.test.ts apps/web/tests/conversationMenuUi.test.tsx` → 通过标准：全部用例通过。
   - `[自动]` `[已核实]` `npm run typecheck && npm run lint` → 通过标准：退出码 0。
   - 收尾：贴新鲜输出、按规范补齐业务代码中文注释、即时回写 2.1 账本。

### S3 归档与删除：已归档抽屉 + 永久删除

1. **交付结果（人话）**：侧栏底部出现「已归档 n」；归档后会话从主列表消失、5 秒内可撤销；抽屉里可恢复或永久删除；永久删除前必须勾选确认，删除后聊天记录、图片和定时任务一起清除。
2. **范围与依赖**：仓库/目录 `packages/shared` + `apps/server` + `apps/web`｜新建数据结构/表：无（复用 `archived_at` 与 `conversation_pins` 级联）｜前置依赖：S1、S2。
3. **必读上下文清单**：
   - 需求说明：`.docs/NBot/01-NBot-需求说明.md` §2.3、§3.3
   - 方案设计：`.docs/NBot/02-NBot-方案设计.md` §3、§6.2
   - 交互原型：`.docs/NBot/原型/会话右键菜单.html`（归档、已归档抽屉、删除确认）
   - 代码参考：`apps/server/src/routes/conversations.ts`（现有 archive/restore）、`apps/server/src/services/botScheduleService.ts`（归档过滤）、`apps/web/src/components/ChatThread.tsx`（现有归档确认）
4. **关键模块与输入输出契约**：
   - **核心模块/文件清单**：

     | 角色 | 相对路径与模块/类/组件名 | 核心职责与协作对象 |
     | --- | --- | --- |
     | 共享契约 | `packages/shared/src/chat.ts` | `ConversationDto.archivedAt`、`ConversationPurgeReqSchema` |
     | 路由 | `apps/server/src/routes/conversations.ts` | `GET /conversations/archived`、`POST /:id/purge`、`conversation.deleted` 广播 |
     | API 客户端 | `apps/web/src/lib/api.ts` | `listArchivedConversations`、`purgeConversation` |
     | 已归档抽屉（新） | `apps/web/src/components/ArchivedConversationsSheet.tsx` | 列表、恢复、永久删除入口 |
     | 删除确认（新） | `apps/web/src/components/DeleteConversationDialog.tsx` | 勾选确认、saving/error、危险按钮 |
     | 侧栏 | `apps/web/src/components/Sidebar.tsx` | 底部「已归档 n」入口；归档/删除菜单项 |
     | 菜单 | `apps/web/src/components/ConversationContextMenu.tsx` | 归档、删除动作 |
     | 应用状态 | `apps/web/src/App.tsx` | 归档撤销、恢复、删除、已归档列表、导航清理 |
     | 聊天页菜单 | `apps/web/src/components/ChatThread.tsx` | 「删除会话」文案改为「归档」，复用共享 handler |
     | 测试 | `apps/server/tests/conversationMenu.test.ts`、`apps/web/tests/conversationMenuUi.test.tsx` | 归档权限、级联、抽屉交互 |

   - **输入 / 输出与持久化关键字段表**：

     | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
     | --- | --- | --- | --- | --- |
     | `ConversationDto` | `archivedAt` | `string \| null \| undefined` | 已归档列表返回；主列表为 null/省略 | §6.2 |
     | `ConversationPurgeReq` | `confirm` | `true` | 必填字面量 true；服务端二次校验 | §6.2 |
     | `ConversationPurgeResp` | `deletedId` | `string` | 与路径 id 一致 | §6.2 |
     | 归档列表 | `items` | `ConversationDto[]` | 仅返回单聊成员或群聊主人；家人看不到群归档 | §6.2 |
     | 归档撤销 | `archivedAt` / `pinnedAt` | `string \| null` | 撤销恢复原置顶状态 | §3 |
     | 永久删除 | 级联对象 | `chat_messages` / `conversation_members` / `group_collab_runs` / `conversation_pins` / `bot_schedules` | 全部 `ON DELETE CASCADE` | §6.1 |

5. **改动边界与禁区**：
   - 预计新增/修改：shared、routes、api.ts、ArchivedConversationsSheet（新）、DeleteConversationDialog（新）、Sidebar、ContextMenu、App、ChatThread、两个测试文件。约 10 个文件。
   - 本片禁区：不物理删除 `users`/`bots`/`provider_configs`；不改 `bot_schedules` 表结构；不向家人暴露群归档；不删除他人单聊。
6. **验收断言与测试接缝**：
   - 观察接缝：`GET /conversations/archived`、`POST /:id/purge`、数据库级联、React 抽屉/toast。
   - **前提**单聊成员归档，**操作**打开已归档，**预期**该会话出现；恢复后主列表重新出现且置顶状态保留。
   - **前提**群聊家人，**操作**调用归档/删除接口，**预期** 403；群归档不出现在其已归档列表。
   - **前提**主人永久删除一个带定时任务的群聊，**操作**确认删除，**预期**会话、消息、成员、`group_collab_runs`、`conversation_pins`、`bot_schedules` 均无残留，广播 `conversation.deleted`。
   - **前提**删除当前打开会话，**操作**确认，**预期** URL 回到首页、聊天区显示空态。
   - **前提**归档后 5 秒内，**操作**点 toast「撤销」，**预期**会话恢复且不重复出现。
   - **前提**归档会话的定时任务，**操作**到点，**预期**不发送；恢复后到点正常发送。
7. **验证命令与证据边界**：
   - `[自动]` `[已核实]` `npx vitest run apps/server/tests/conversationMenu.test.ts apps/web/tests/conversationMenuUi.test.tsx` → 通过标准：全部用例通过。
   - `[自动]` `[已核实]` `npm run typecheck && npm run lint && npm test && npm run build` → 通过标准：四命令退出码均为 0。
   - 收尾：贴新鲜输出、按规范补齐业务代码中文注释、即时回写 2.1 账本。

---

## 5. 执行中变更与受阻登记

> **4 态严格枚举**：`已拍板(覆盖契约)` / `待拍板(受阻)` / `仅记录(不改契约)` / `已废止`。

| 日期 | 受影响切片 | 变更或受阻描述 | 覆盖条款与是否需回写 `01`/`02` | 处理状态（4 态选一） |
| --- | --- | --- | --- | --- |
| 2026-12-08 | S1-S3 | 本机可用虚拟内存偏低，PGlite 测试默认 Node 堆预留会触发 WASM OOM；本次使用临时低内存 Vitest 配置（worker `--max-old-space-size=256`）跑全量 91 用例并通过，临时配置不提交 | 不影响 `01`/`02` 契约 | `仅记录(不改契约)` |
| 2026-12-08 | S1-S3 | 独立只读审查首轮 CHANGES REQUIRED：3 项 IMPORTANT 均为测试证据缺口（服务端级联/App 状态机/Sidebar 权限），已补 App 级 4 用例、级联计数断言与权限断言，并回修 7 项 MINOR；复跑全量 31 文件 / 91 用例通过；复核结论 PASS（无 BLOCKER/IMPORTANT） | 不影响 `01`/`02` 契约 | `仅记录(不改契约)` |
