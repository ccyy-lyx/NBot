# NBot 本轮功能发布与回滚清单

> 交付类型：个人/家庭自部署单仓收官交付（长期事实源，严守「引用不复制」）｜更新时间：`2026-12-13`
> 上游索引（基于工作区根）：
> - 总账：`.docs/NBot/03-NBot-后续优化全量-实施总计划.md`
> - B1-4：`01-NBot-Chat工具箱-需求说明.md` / `02-NBot-Chat工具箱-方案设计.md` / `03-NBot-Chat工具箱-实现切片计划.md` / `04-NBot-Chat工具箱-交付说明.md`
> - B2-1：`01-NBot-子智能体P1-需求说明.md` / `02-NBot-子智能体P1-方案设计.md` / `03-NBot-子智能体P1-实现切片计划.md` / `04-NBot-子智能体P1-交付说明.md`
> - B2-2：`01-NBot-并行安全-需求说明.md` / `02-NBot-并行安全-方案设计.md` / `03-NBot-并行安全-实现切片计划.md` / `04-NBot-并行安全-交付说明.md`
> - B2-3：`01-NBot-GitWorktree隔离-需求说明.md` / `02-NBot-GitWorktree隔离-方案设计.md` / `03-NBot-GitWorktree隔离-实现切片计划.md` / `04-NBot-GitWorktree隔离-交付说明.md`
> - B2-4：`01-NBot-原生进程恢复-需求说明.md` / `02-NBot-原生进程恢复-方案设计.md` / `03-NBot-原生进程恢复-实现切片计划.md` / `04-NBot-原生进程恢复-交付说明.md`
> - B2-5：`01-NBot-Hub队列自动派活-需求说明.md` / `02-NBot-Hub队列自动派活-方案设计.md` / `03-NBot-Hub队列自动派活-实现切片计划.md` / `04-NBot-Hub队列自动派活-交付说明.md`
> - B2-6：`01-NBot-子智能体P2-需求说明.md` / `02-NBot-子智能体P2-方案设计.md` / `03-NBot-子智能体P2-实现切片计划.md` / `04-NBot-子智能体P2-交付说明.md`
> - 测试服部署：`.docs/NBot/04-测试部署说明.md`
> - 部署单位：`.agents/rules/项目基线.md` §4

---

## 1. 交付就绪状态与仓库快照

> **就绪门禁：⚠️ 带条件放行至测试服验收（用户 2026-12-13 明确拍板「合 main 上测试服」）。**
> 本批 7 个功能项已完成初审与四轮模式 C 定向回修（R1–R7，累计核销初审 37 项中的 **32 项** + R5/R6 全部增量阻塞），全仓 **166 个测试文件 / 815 项用例**、`typecheck`、`lint`、`build` 全绿，15 条脱敏脚本告警与 3 条机械红线全部逐条复核为误报豁免（字段名与 RFC1918 私网拦截常量）。剩余 6 处极端并发/Windows 平台文件句柄边界已书面登记为二期追踪尾巴（见 §3.2）；7 项功能 `03` 切片保持「已完成（待人工验收）」，待测试服真机点检后再翻为 `已验收`。

| 角色 | 仓库目录 | 源分支 / 目标主干 | 代码基线 SHA | 验证证据 |
| --- | --- | --- | --- | --- |
| 全栈 Monorepo（Hub + Web + Worker + 契约） | `.`（`NBot`） | `feat/code-workspace-redesign` → `main` | `00cf5bd`（R1–R7 全量回修代码） | `typecheck=0`、`lint=0`、`npm test` 166 文件 / 815 用例全过、`build=0`、`.tmp/` 0 项 |

- **`03` 切片验收统计**：B1-4、B2-1、B2-2、B2-3、B2-4、B2-5、B2-6 均处于 `已完成（待人工验收）`（严禁未经真机验收翻为 `已验收`）。
- **`最新审查.md` 结论**：已完成 2026-12-12 双轴初审与 2026-12-13 模式 C 第 1～4 轮双轴复审（覆盖 `92f93ad..00cf5bd`），累计关闭 32/37 项；剩余 6 项由用户拍板延期至测试服联调后二期跟进。
- **源码与 `.docs` 双脱敏终检**：源码 15 条告警全部逐条核实为误报（`apiKey`/`jwtSecret` 类型/字段名与 RFC1918 私网拦截常量）；`.docs/NBot` 脱敏扫描 0 告警。
- **降级桩/遗留标记**：脚本检出 0 条 `TODO/FIXME/Stub` 命中。

---

## 2. 按依赖排序的发布与回滚执行单

> 严格按顺序执行；回滚单位严格对齐 `.agents/rules/项目基线.md` §4。数据库与应用版本分离，迁移只向前兼容。

### 2.1 步骤一：发布前备份与数据库迁移（0034–0046）

发布前先在测试服务器执行 PostgreSQL 全量备份：
`ssh nbot-test "docker exec nbot-postgres pg_dump -U nbot nbot | gzip > /opt/nbot/backup-pre-deploy-$(date +%F).sql.gz"`

云端 Hub 启动入口（`apps/server/src/index.ts`）开启了 `autoMigrate: true`，容器启动时自动按序执行以下全部向前兼容迁移脚本（也可手工运行 `npm run db:migrate`）：

| 顺序 | 精确脚本路径 | 涉及对象/表 | 幂等性与版本兼容说明 | 回滚策略 |
| --- | --- | --- | --- | --- |
| 1 | `apps/server/drizzle/0034_chat_model_prices.sql` | `chat_model_prices` | `CREATE TABLE/INDEX IF NOT EXISTS`；旧代码不读新表 | 保留表，不 `DROP` |
| 2 | `apps/server/drizzle/0035_chat_summaries_search.sql` | `chat_conversation_summaries`、`chat_messages` 索引 | 只新增表/索引；原文不删；异常收窄为可控权限/扩展码 | 保留，不 `DROP` |
| 3 | `apps/server/drizzle/0036_family_date_reminders.sql` | `family_date_reminders` | 只新增表/索引 | 保留 |
| 4 | `apps/server/drizzle/0037_chat_skill_packs.sql` | `chat_skill_packs` | 只新增表/索引 | 保留 |
| 5 | `apps/server/drizzle/0038_chat_mcp_servers.sql` | `chat_mcp_servers` | 只新增表/索引；令牌加密 | 保留 |
| 6 | `apps/server/drizzle/0039_chat_tool_calls.sql` | `chat_tool_calls` | 只新增表/索引 | 保留 |
| 7 | `apps/server/drizzle/0040_code_subagents.sql` | `code_sessions` 父子列、`code_subagent_runs`、状态约束 | 只新增列/表；重建 `code_sessions_status_check` 加入 `waiting_subagent` | 保留；不回滚约束到缺失状态 |
| 8 | `apps/server/drizzle/0041_code_worktrees.sql` | `code_sessions` worktree 列、索引 | 只新增列/索引；历史会话 `worktree_status='none'` | 保留 |
| 9 | `apps/server/drizzle/0042_code_recovery.sql` | `code_sessions` recovery 列 | 只新增列/索引；历史会话 `recovery_status='none'` | 保留 |
| 10 | `apps/server/drizzle/0043_code_subagent_review.sql` | `code_subagent_runs` role/verdict/review_of_session_id | 只新增列；历史子任务默认 `worker` | 保留 |
| 11 | `apps/server/drizzle/0044_code_queue_lease_recovery_batch.sql` | `code_send_queue` 租约、`code_turn_runs` 消息绑定、恢复批次 | 只新增可空列/默认值与索引；旧队列项升级安全取消不重派 | 保留，不 `DROP` |
| 12 | `apps/server/drizzle/0045_code_subagent_worktree_safety.sql` | 父唤醒送达列、worktree `base_path`/清理保护、子会话防误删约束 | 只新增可空列与保护约束；不删历史数据 | 保留，不 `DROP` |
| 13 | `apps/server/drizzle/0046_chat_summaries_search_retry.sql` | `chat_messages` 搜索索引重试补建 | 幂等补建；保障已跑过 0035 的旧库在扩展就绪后补齐索引 | 保留，不 `DROP` |

### 2.2 步骤二：环境配置、权限与字典数据

| 类别 | 具体条目与依据位置 | 配置目标 | 回滚方式 |
| --- | --- | --- | --- |
| 测试服务器 `.env` | `/opt/nbot/.env`（600 权限，永不入库） | 复用既有配置，无新增必填环境变量 | 保持既有 `.env` |
| Worker 本地目录 | `%NBOT_HOME%`（缺省 `~/.nbot`）可写；worktree 根在 `%NBOT_HOME%/worktrees` | 主力电脑 Worker 运行账户 | 恢复旧目录权限；worktree 目录保留 |
| 本机 Git | Worker 运行账户可执行 `git`（B2-3/B2-6 可写子任务） | 主力电脑 | 回退旧安装包；关闭隔离入口 |
| 权限 | 无新增角色；仅主人可访问 Code/B2 与 `/read` 功能 | 云端与桌面端 | 回退上一版 Hub/Web |

### 2.3 步骤三：测试服务器云端 Hub + Web 整包构建与发布

- **执行入口（Windows 本地 `main` 分支根目录）**：
  `powershell -ExecutionPolicy Bypass -File scripts\deploy-vps.ps1`
- **发布范围与构建单位**：
  - `deploy/Dockerfile.server` 在单镜像内完成 `@nbot/shared`、`@nbot/server`、`@nbot/web` 构建；
  - 容器启动时先整体刷新 `/srv/web`（宿主 Caddy 托管的 `apps/web/dist` 整包，严禁单页回切），再启动 `node apps/server/dist/index.js` 自动迁移并对外提供服务；
  - 公网访问入口：`https://nbot.liuyanxin.top`，本地健康探针：`http://localhost:3001/api/v1/health`。

### 2.4 步骤四：Tauri 桌面端 + 本地 Worker（需人工本机更新/重启）

| 顺序 | 构件 / 服务 | 构建 / 发布动作 | 发布后健康检查点 |
| --- | --- | --- | --- |
| 1 | Worker 边车 `packages/worker` | 本机随最新 `main` 代码重跑或重打桌面端（`npm run dev:desktop` / `npm run build:desktop`） | Worker 在线、能力探测、Code 派活、队列 ack、进程注册表、worktree RPC、recovery RPC |
| 2 | Tauri 桌面端 `apps/desktop` | 安装/重启新版本；不清空本机授权目录 | 目录授权、托盘、Worker 反向重连测试服 `wss://nbot.liuyanxin.top/ws/worker` |

### 2.5 步骤五：安卓 APK（按需触发）

- 触发 GitHub Actions `.github/workflows/android-apk.yml` 构建新版本号签名 APK；覆盖安装验证登录、Chat、Code 只读浏览及 390px 子任务/恢复横幅。

### 2.6 上线冒烟验收与应急反向回滚顺序

- **上线后真机点检（详见 `.docs/NBot/待人工测试清单.md` H–N 节）**：
  - [ ] **B1-4 Chat 工具箱**：技能包注入、只读本机文件 `/read`、真实 MCP 工具调用、家人 403 权限拦截。
  - [ ] **B2-2 并行安全**：双 agy 会话排队、停止排队/活动、45 秒 stale。
  - [ ] **B2-5 Hub 队列**：运行中入队、终态自动派发、重启/掉线恢复。
  - [ ] **B2-1 子智能体 P1**：delegate、等待、回灌、停父级联、重启对账。
  - [ ] **B2-3 worktree**：两个隔离会话、合并成功/冲突、脏主项目拒绝、保留与二次确认清理。
  - [ ] **B2-4 原生恢复**：崩溃/重启停旧进程、账号阻断、放弃并带摘要开新会话、90 秒超时、工具不重放。
  - [ ] **B2-6 子智能体 P2**：子会话追问、queued 延后父唤醒、reviewer 只读 GO/NO-GO、可写子 worktree。
- **可观测性检查**：`docker logs nbot-server --tail 100` 无未捕获异常堆栈；`/api/v1/health` 返回 `status: "ok"` 且搜索索引状态清晰；备份任务正常。
- **应急反向回滚顺序**：
  1. 安卓端重新安装上一稳定版 APK；
  2. 桌面端回退上一版安装包（含旧 Worker），不清空本机授权目录；
  3. Git 切回合并前主干提交 `efa2eb0` 重新执行 `powershell -ExecutionPolicy Bypass -File scripts\deploy-vps.ps1`（同步回退 Hub 与整份 Web `dist` 包，严禁只回切单页目录）；
  4. 数据库保留 `0034`–`0046` 向前兼容新表/列，严禁直接 `DROP`（极端故障时使用发布前 `/opt/nbot/backup-pre-deploy-*.sql.gz` 恢复）。

> **跨版本注意**：本次新增了队列租约与恢复/子任务契约，云端 Hub 升级后请同步更新并重启本机桌面端/Worker，避免旧版 Worker 与新版 Hub 混跑导致隔离目录/恢复/队列回执能力降级。

---

## 3. 遗留尾巴、降级占位与文档同步台账

### 3.1 已启用外部降级占位

| 外部依赖 | 降级实现位置 | 当前降级表现 | 对端就绪后替换步骤 |
| --- | --- | --- | --- |
| 无新增外部服务 | — | — | — |

### 3.2 书面延期尾巴与人工门禁（2026-12-13 用户拍板带条件上测试服）

| 来源 | 编号 / 标题 | 当前默认与现状 | 影响范围与跟进人 |
| --- | --- | --- | --- |
| 待人工验收 | `.docs/NBot/待人工测试清单.md` H–N 节 | 7 个功能项需在测试服 + 本机桌面端真机点检 | 主人 |
| 桌面端 / Worker | 本机 Worker 版本同步 | 测试服升级后需同步重启/更新本机 Worker 与桌面端 | 主人 |
| 二期并发尾巴（1） | `S-B11` 重连越序派发 | 首批唤醒仍 `sending` 无回执且次批已 `queued` 时，重连可能先派次批 | 二期 R8 排期修复 |
| 二期并发尾巴（2） | `S-B12` 追问回执绑定窗口 | `code.queue_ack` 标 `sent` 与写 `active_run_id` 分两步，极窄窗口可能提前汇总 | 二期 R8 排期修复 |
| 二期并发尾巴（3） | `S-B16` 恢复超时释放占用 | 恢复超时返回时即释放 `recoveringCwds`，后台异步启动未完前可能放行清理 | 二期 R8 排期修复 |
| 二期并发尾巴（4） | `E-B09` 已下发快照未回取消 | Worker 已收帧但快照未回前取消会删输入消息 | 二期 R8 排期修复 |
| 二期体验尾巴（5） | 子任务补派成功残留旧错误 | 回队重试成功 `done` 后卡片仍保留首次传输错误文案 | 二期 R8 排期修复 |
| 平台边界豁免（6） | `E-B02` Windows fd 路径绑定 | 已做打开前后双侧规范路径 + 授权目录 + 拒符号链接 + `dev/ino` + 200KB 限额；纯 Node.js 在 Windows 无法反查 fd 祖先目录（`/read` 仅主人可用） | 书面豁免 Windows 平台边界，Linux 按需补 `/proc/self/fd` |
| 原型与交接 | `.docs/NBot/原型/`、`.docs/NBot/交接/最新交接卡.md` | 过程文件，不进入生产源码，不强行入库 | 主人按需归档 |

### 3.3 变更回写与文档同步核对

- **`03` 第 5 节已拍板变更回写核查**：本批各 `03` 第 5 节均为 `仅记录(不改契约)`，无需回写 `01`/`02`。
- **经验回流记录（2026-12-12 已批准并写入 `.agents/rules/项目基线.md` §5 第 16–19 条）**：R-01（未完成态双门禁）、R-02（worktree 复用与失败回退）、R-03（并行测试隔离 `NBOT_HOME` 与串行保存）、R-04（审查时效性红线）。
