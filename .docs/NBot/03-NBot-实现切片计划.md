# NBot 实现切片计划

> **工作区根（换设备只改这一行）**：`.`（`NBot` 仓库根目录）
> **上游唯一事实源**（以下均基于工作区根定位，执行每个切片前只打开必读清单点名章节，不重抄正文）：
> - 需求说明：`.docs/NBot/01-NBot-需求说明.md`
> - 方案设计：`.docs/NBot/02-NBot-方案设计.md`
> - 交互原型：`.docs/NBot/原型/prototype.html`（官方 Logo：`.docs/NBot/原型/nbot-logo.png`）
> - 项目基线：`.agents/rules/项目基线.md`
>
> **已确认执行模式**：`auto 全自动直出`｜**Git 存档策略**：`slice-auto`（每个子切片验证通过并脱敏核查后自动在工作分支执行本地 `git commit`，严禁自动 `git push`）

---

## 1. 环境实查与执行期禁区

### 1.1 仓库与验证命令实查（以真实目录为准）

| 角色/仓库 | 相对路径 | 当前/目标分支 | 实际验证命令（含核实状态与执行者） | 与项目基线的差异说明 |
| --- | --- | --- | --- | --- |
| 全栈 Monorepo（NBot） | `.` | 未初始化 Git（`S0` 内执行 `git init` 建立 `main` 基线并切出 `feat/nbot-v1` 开发分支） | `[待核实]` `[自动]` `npm run typecheck && npm run lint`<br>`[待核实]` `[自动]` `npm test`<br>`[待核实]` `[自动]` `npm run build`<br>`[待核实]` `[自动]` `npm run db:migrate`（需 PostgreSQL 16） | 与 `.agents/rules/项目基线.md` 一致，无漂移。本机已就绪 `Node.js v24.12`、`npm`、`git`；尚未安装 `psql`、`docker`、`rustc`/`cargo` 与 `codebuddy`。`S0`~`S13` 自动化测试采用 PostgreSQL 兼容嵌入式测试底座（如 `pglite`）跑通全部 SQL/隔离/契约断言，待真库就绪再补跑 `db:migrate` 实测；需要 Rust 的 Tauri 桌面端置于最后一片 `S14`。 |
| 内置工作流参考源（只读） | `../AICodingWorkFlow/coding_flow` | 外部只读源 | `[已核实]` `[自动]` 只读目录核查（含 `AGENTS.md`、`.agents/rules/` 与 8 个 `wf-*` 技能） | 无差异，绝对只读。 |

### 1.2 本次执行禁区快照（不可突破）

> 完整规则见 `.agents/rules/通用工程与表达底线.md` 与 `.agents/rules/项目基线.md`。

- **安全与 Git 红线**：遵循 `slice-auto` 仅在非主干开发分支（`feat/nbot-v1`）执行本地 `git commit`；严禁 `git push`、合并主干、强推、`git reset --hard` 或在 `main`/`master` 直接写业务代码；严禁提交明文 API Key、密码、备份主密钥、安卓 keystore 或真实生产 IP。
- **保护禁区**：外部目录 `../AICodingWorkFlow/coding_flow` 绝对只读；严禁将 `.docs/NBot/原型/` 中 HTML 原型直接拷贝为正式业务实现；未在用户授权白名单内的本机目录严禁被 Worker 访问；严禁放宽验收断言、造假测试或静默砍需求。
- **项目特有红线摘要**：
  1. 云端 `apps/server` 及部署依赖必须原生兼容 `linux/arm64`；
  2. AI 对话层三层记忆绝对隐私隔离（家庭群 SQL 物理排除全部 `tier='private'` 行，`owner_only` 助手及其专属记忆绝不返回家人端或串用）；
  3. Code 敏感操作本地 Worker 硬阻塞永久等待（严禁超时自动批准），拒绝或断线本地文件零改动；
  4. 内置 `coding_flow` 默认零污染目标项目目录（项目自有基线优先且不覆盖）；
  5. 凭据加密落盘永不明文回显，每日异地备份须 `AES-256-GCM` 加密；家人端异常仅返回通俗中文人话提示。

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
| S0 | M0 极简脚手架 | Monorepo 脚手架、开发分支、灵偶主题底座与测试框架 | 全仓基础 | — | 初始化开发分支与脱敏配置，云端健康检查与带官方 Logo/深浅色切换的前端空壳可启动，类型检查与测试跑通 | 待人工测试 | 2026-12-07 终盘全仓回归 `typecheck`/`lint`/`test`(46/46)/`build` 全绿，M0 双轴自审通过（存档 `ca0c5c0`） |
| S1 | M1 账号与家庭隔离 | 账号鉴权、邀请码加入、成员秒级移除与 WebSocket 基础通道 | `apps/server` | S0 | 后端跑通主人登录、一次性邀请码加入、成员移除（归档/清空）与令牌秒级吊销（覆盖补充场景后端） | 待人工测试 | 2026-12-07 终盘全仓回归通过（存档 `4a280e7`） |
| S2 | M1 账号与家庭隔离 | 登录与邀请码加入页、极简双视角主框与越权拦截 | `apps/web` | S1 | 主人可生成邀请码并一键移除成员；伴侣扫码填称呼入极简首页（空态友好），被移除瞬间下线、直访受限页提示「无访问权限」（闭环补充场景） | 待人工测试 | 2026-12-07 终盘全仓回归通过，M1 双轴自审通过（存档 `2e6c13e`） |
| S3 | M2 助手单聊与语音 | 加密模型源/语音路由、助手可见性隔离、单聊流式与免费语音转字 | `apps/server` | S1 | 密钥加密存库永不回显明文、助手可见性硬过滤、单聊流式回复/停止、硅基流动免费转字接口（先返字不直发，故障人话兜底） | 待人工测试 | 2026-12-07 终盘全仓回归通过（存档 `9e6a4e3`） |
| S4 | M2 助手单聊与语音 | 单聊灵偶界面、按住说话先看再发、助手与模型源脱敏设置页 | `apps/web` | S2, S3 | 主人可配脱敏模型源与开放/私密助手；伴侣只见开放助手，按住说话核对文字后再发，语音故障不丢原输入且对家人仅显人话提示（覆盖黄金样例 1 语音/隔离 + 失败样例语音兜底） | 待人工测试 | 2026-12-07 终盘全仓回归通过，M2 双轴自审通过（存档 `6c3553f`） |
| S5 | M3 三层家人记忆 | 三层长期记忆存储、AI 对话层隐私硬隔离与后台静默提炼 | `apps/server` | S3 | 单聊仅读本人私密+共享+当前助手，家庭群物理排除全部私密记忆；对话后用免费/低价模型静默提炼并推送轻提示 | 待人工测试 | 2026-12-07 终盘全仓回归通过（存档 `88eca3e`） |
| S6 | M3 三层家人记忆 | 记忆轻提示一键纠偏与三层记忆分权管理白卡片页 | `apps/web` | S4, S5 | 对话下方弹出「已记住（家庭共享）：妈妈对海鲜过敏 — 修改/删除」原地生效；家庭群避开海鲜且绝不泄露伴侣礼物，主人后台可全局纠偏（彻底闭环黄金成功样例 1） | 待人工测试 | 2026-12-07 终盘全仓回归通过，M3 双轴自审通过（存档 `2f8aab2`） |
| S7 | M4 多助手可控群聊 | 建群成员隔离、模式 A/B/C 串行编排、沉默跳过与硬打断 | `apps/server` | S5 | 含普通家人禁拉私密助手；单人专属群直触、多人混合群闲聊静默仅 `@主控`/发起讨论触发；无新观点静默跳过、满 5/6 轮停手、点停止或发新消息清空队列 | 待人工测试 | 2026-12-07 终盘全仓回归通过（存档 `a9cd852`） |
| S8 | M4 多助手可控群聊 | 新建群聊弹窗、三灵偶群头像、悬浮协作进度胶囊与打断交互 | `apps/web` | S6, S7 | 主人与家人都可切模式 A/B/C（仅主人可调 2~15 轮）；参谋群随时打断重开或满 5 轮大总管收口，家庭群闲聊沉默、点「发起讨论」圆桌最多 6 次停手（彻底闭环黄金成功样例 3） | 待人工测试 | 2026-12-07 终盘全仓回归通过，M4 双轴自审通过（存档 `0c8e4b1`） |
| S9 | M5 Code 远程工作台 | 主力电脑反向长连、目录白名单、内置 `coding_flow` 零污染与 6 助手适配 | `packages/worker` + `apps/server` | S1 | 本地代理主动反向长连，接齐 Codex/Claude Code/Cursor/WorkBuddy/agy/dsh 6 助手，内置 10 项工作流零写目标仓库（支持校验刷新与安全接入），离线拦截不排队、支持同目录多会话并行 | 待人工测试 | 2026-12-07 终盘全仓回归通过（存档 `4d3fe54`） |
| S10 | M5 Code 远程工作台 | 敏感操作永久暂停审批网关、逐行 Diff 生成与可选备用通知 | `packages/worker` + `apps/server` | S9 | 写/删文件或跑命令本地硬阻塞（绝无超时自动批准），生成 Diff 上报并异步推可选备用提醒，支持批准落盘 / 拒绝零改动 / 中止 / 断线自动中断 | 待人工测试 | 2026-12-07 终盘全仓回归通过（存档 `6675b77`） |
| S11 | M5 Code 远程工作台 | Code 工作台、6 助手状态浮层、10 项带描述工作流下拉与远程审批卡片 | `apps/web` | S4, S10 | 手机/网页端可对 `demo-repo` 并行多会话、看覆盖提示与逐行 Diff 审批；对 `clean-repo` 展开 10 项带描述下拉免命令切换且零污染；离线禁用发送（彻底闭环黄金成功样例 2、4 与失败样例 Code 部分） | 待人工测试 | 2026-12-07 终盘全仓回归通过，M5 双轴自审通过（存档 `db4a2d8`） |
| S12 | M6 备份与三端发布 | PostgreSQL 每日加密异地备份/一键恢复、主人告警与 ARM64 部署编排 | `apps/server` + `apps/web` + `deploy/` | S3 | 定时/手动 `pg_dump` + `AES-256-GCM` 加密上传 R2/S3/WebDAV、换机一键恢复、失败向主人告警（对家人隐藏），附 Oracle ARM64 部署编排 | 待人工测试 | 2026-12-07 终盘全仓回归通过（存档 `3cf3cd9` + `8ac9d17`） |
| S13 | M6 备份与三端发布 | Capacitor 7 安卓壳、原生录音/通知桥接与 GitHub Actions 云端签名 APK | `apps/mobile` + `.github/workflows/` | S11, S12 | 共用界面封装为安卓工程（官方 Logo、原生按住说话录音与本地通知），GitHub Actions 云端自动编译签名 APK 下发安装更新 | 待人工测试 | 2026-12-07 终盘全仓回归通过（存档 `412393f` + `8ac9d17`；云端 APK 待人工触发验证） |
| S14 | M6 备份与三端发布 | Tauri 2 轻量桌面端（系统目录授权、托盘常驻与托管本地 Worker） | `apps/desktop` | S11 | 主力电脑独立轻量桌面窗选择授权本地目录、托盘常驻自动托管本地 Worker 连接云端与 6 大助手（本机装齐 Rust 后即可直接编译运行） | 待人工测试 | 2026-12-07 终盘全仓回归 `typecheck`/`lint`/`test`(46/46)/`build` 全绿，M6 双轴自审通过（存档 `8ac9d17`；`cargo check` / `build:desktop` 待装 Rust 后实测） |

### 2.2 断点续跑记录（由阶段 4 `wf-execute` 自动维护）

| 字段 | 当前记录 |
| --- | --- |
| 最近停机模块与切片 | 全部模块 `M0`~`M6`（切片 `S0`~`S14`）`auto` 全自动开发与模块级双轴自审全部完成，整体进入待人工验收 |
| 当前验收状态 | `待人工测试`（S0~S14，共 15 片） |
| 当前关联审查报告状态 | 全部 7 个模块（M0/M1/M2/M3/M4/M5/M6）内部独立双轴自审均 `通过`（2026-12-07）；提测交付快照见 `.docs/NBot/审查/最新提测.md` |
| 本轮改动摘要与人工前置项 | 已完成全栈 Monorepo（189 文件，15 笔 `slice-auto` 本地存档于 `feat/nbot-v1`，最新 `8ac9d17`）、7 份 PostgreSQL DDL 迁移、全部 6 个黄金验收场景自动化闭环；人工验收前可按 `.env.example` 准备 `.env`（不配真库亦可用嵌入式 PG 体验本地功能） |
| 已启用外部降级占位 / 遗留说明 | 本机尚未安装 `rustc`/`cargo`、`psql`、`docker` 与 `codebuddy`：自动化测试基于嵌入式 PostgreSQL 兼容引擎与 Mock ACP/S3/WebDAV/ASR 完成全链路断言；真机 Rust/Tauri 编译、Oracle ARM64 Docker 实测、GitHub Actions 云端签名 APK 与 6 个真实外部助手授权已如实登记至第 5 节与 `最新提测.md` |
| 下一轮续跑入口 | 等待用户人工验收（通过后进入阶段 5 跨模型终审 `/wf-review` 或阶段 6 收官交付 `/wf-ship`） |
| 更新日期 | 2026-12-07 |

---

## 3. 需求与设计覆盖矩阵（防漏项核对）

| 来源类型 | 条目（功能规则 / 黄金样例 / 数据结构 / 接口或命令 / 页面） | 归属切片 | 备注（含获批默认说明） |
| --- | --- | --- | --- |
| 黄金成功样例 1 | Chat 语音派活、三端同步、记忆轻提示与三层隐私绝对隔离 | S3, S4, S5, S6 | S6 完成后整条样例端到端闭环 |
| 黄金成功样例 2 | Code 手机远程派活、6 助手齐备、同目录多会话并行与远程审批写文件 | S9, S10, S11 | 自动化用 Mock ACP 验协议，真机 6 助手按 `Q-01` 实测 |
| 黄金成功样例 3 | Chat 多助手群聊模式 B/C、沉默跳过、防烧钱轮数上限与硬打断 | S7, S8 | S8 完成后整条样例端到端闭环 |
| 黄金成功样例 4 | Code 内置 `coding_flow` 10 项带描述下拉、免命令随时切换与零污染 | S9, S11 | 覆盖 `clean-repo` 零污染与项目自有基线优先 |
| 黄金失败样例 | 电脑离线拦截、审批拒绝/久等零改动与语音故障人话兜底 | S3, S4, S9, S10, S11 | 分别在语音与 Code 切片全量断言 |
| 补充场景 | 新成员冷启动空态、被移除成员秒级失效下线与越权访问拦截 | S1, S2 | S2 完成后整条场景端到端闭环 |
| 业务规则 `3.1` | 账号登录、邀请码加入、成员停用/移除（归档/清空）、三端实时同步、安卓云端更新 | S1, S2, S13 | — |
| 业务规则 `3.2` | 多套脱敏模型源与分层指派、多助手可见性隔离、免费语音转文字先看再发及 `<1s`/故障兜底 | S3, S4 | — |
| 业务规则 `3.3` | 单聊与 3 种群聊模式（A/B/C）、单人 vs 多人触发边界、轮数 2~15 硬刹车、沉默跳过、串行排队与打断、防空消息/双击 | S3, S4, S7, S8 | — |
| 业务规则 `3.4` | 发信身份识别与成员档案、三层记忆自动静默提炼、轻提示修改/删除、对话层隐私隔离与 D-03 分权管理 | S1, S5, S6 | — |
| 业务规则 `3.5` | 主人专属入口、单机授权目录绑定、6 大外部助手、跨端接管、内置 `coding_flow` 10 项描述下拉/零污染/刷新/按需接入 | S9, S11, S14 | — |
| 业务规则 `3.6` | 电脑离线拦截不排队、同目录多助手并行提醒、敏感操作永久等待审批、备用通知与等待中断线兜底 | S9, S10, S11 | 备用通知地址按 `Q-02` 后台动态配 |
| 业务规则 `3.7` | 每日 `AES-256-GCM` 异地加密备份、手动备份/恢复、失败向主人告警（对家人隐藏） | S12 | 备份目标地址按 `Q-02` 后台动态配 |
| 业务规则 `3.8` | 6 类外部依赖不可用时的降级与家人端纯中文人话兜底 | S3, S4, S5, S9, S10, S12, S13 | 全链路显式覆盖 |
| 数据表（4 张） | `users`、`family_invites`、`user_sessions`、`member_profiles` | S1 | 按需随 M1 落地 |
| 数据表（6 张） | `provider_configs`、`model_routes`、`bots`、`conversations`、`conversation_members`、`chat_messages` | S3 | 按需随 M2 落地 |
| 数据表（1 张） | `memories` | S5 | 按需随 M3 落地 |
| 数据表（1 张） | `group_collab_runs` | S7 | 按需随 M4 落地 |
| 数据表（5 张） | `worker_nodes`、`authorized_projects`、`code_sessions`、`code_messages`、`workflow_bundle_state` | S9 | 按需随 M5 落地 |
| 数据表（2 张） | `code_approvals`、`notification_channels` | S10 | 按需随 M5 审批落地 |
| 数据表（2 张） | `backup_configs`、`backup_runs` | S12 | 按需随 M6 备份落地 |
| 界面与视觉资产 | 极简灵偶风（纯白画布、淡灰侧栏、炭黑主控件、彩色机甲灵偶、三灵偶群头像、悬浮胶囊、深浅切换、390px 手机适配、官方 Logo） | S0, S2, S4, S6, S8, S11, S12, S13, S14 | 严格遵循 `prototype.html` 视觉基线，不直拷原型源码 |

---

## 4. 切片明细（供执行 AI 按干净会话独立实现，非技术人员可跳过）

### S0 M0 极简脚手架：Monorepo 脚手架、开发分支、灵偶主题底座与测试框架

1. **交付结果（人话）**：完成仓库 Git 工作分支初始化与全仓基础工程脚手架，后端健康接口与带官方 Logo/深浅色切换的前端空白外壳可启动，类型检查、代码规范检查与自动化测试框架全部绿灯。
2. **范围与依赖**：目录 `.`（`packages/shared`、`apps/server`、`apps/web`、`packages/worker` 空壳）｜新建业务表：无｜前置依赖：无
3. **必读上下文清单**：
   - 方案设计：`.docs/NBot/02-NBot-方案设计.md` → `2、6.2（公共约定）、6.3`
   - 项目基线：`.agents/rules/项目基线.md` → `1、2、3、4、5`
   - 视觉与资产：`.docs/NBot/原型/nbot-logo.png`、`.docs/NBot/原型/prototype.html`（仅参考 CSS 变量配色与布局语义，严禁直拷原型）
4. **关键模块与输入输出契约**：
   - **核心模块/文件清单**：

     | 角色 | 相对路径与模块/组件名 | 核心职责与协作对象 |
     | --- | --- | --- |
     | 工作区根配置 | `package.json`、`tsconfig.base.json`、`.gitignore`、`.env.example` | 配置 `npm workspaces`、统一 `typecheck`/`lint`/`test`/`build` 脚本与脱敏环境变量模板 |
     | 共享公共包 | `packages/shared/src/index.ts` | 导出统一响应结构、错误码枚举、角色枚举与公共 Zod 校验工具 |
     | 后端入口与加密/库底座 | `apps/server/src/app.ts`、`apps/server/src/lib/crypto.ts`、`apps/server/src/db/index.ts` | Fastify 实例、统一异常处理（区分 `message` 与家人端 `userMessage`）、`AES-256-GCM` 加解密工具、Drizzle PostgreSQL 16 + 测试用嵌入式 PG 兼容适配器、`GET /api/v1/health` |
     | 前端主题与 Logo 底座 | `apps/web/src/styles/theme.css`、`apps/web/src/assets/nbot-logo.png`、`apps/web/src/App.tsx` | 极简灵偶风 CSS 变量（浅色纯白+淡灰+炭黑 / 深色碳灰）、手动深浅色持久化切换、彩色机甲灵偶 SVG 公共组件 |
     | Worker 空壳 | `packages/worker/src/index.ts` | 导出基础配置入口与空启动函数，供 S9 接入 |

   - **输入 / 输出与持久化关键字段表**：

     | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
     | --- | --- | --- | --- | --- |
     | `ApiSuccess<T>` | `ok` | `true` | 固定为 `true` | `6.2` |
     | `ApiSuccess<T>` | `data` | `T` | 业务载荷，空列表返回 `[]` 不返回 `null` | `6.2` |
     | `ApiError` | `ok` | `false` | 固定为 `false` | `6.2` |
     | `ApiError` | `error.code` | `string` | 机器错误码（如 `FORBIDDEN`、`AUTH_REVOKED`） | `6.2` |
     | `ApiError` | `error.message` | `string` | 主人端与日志排错详情（自动擦除敏感凭据） | `6.2` |
     | `ApiError` | `error.userMessage` | `string` | 面向家人的通俗中文提示，绝不含英文堆栈 | `6.2` |
     | `CryptoCipher` | `payload` | `string` | `iv_b64:tag_b64:ciphertext_b64`（AES-256-GCM，由 `APP_MASTER_KEY` 派生） | `6.1` |

5. **改动边界与禁区**：
   - 预计新增：约 16 个脚手架与配置文件；初始化 Git 仓库并切出 `feat/nbot-v1` 分支（`main` 仅作初始基线提交，业务开发全在 `feat/nbot-v1`）。
   - 本片禁区：不预建任何业务数据表；不提交真实 `.env` 或密钥；不修改 `../AICodingWorkFlow/coding_flow`。
6. **验收断言与测试接缝**：
   - 观察接缝：`GET /api/v1/health` 响应、`crypto.ts` 加解密单测、前端 Vitest 渲染断言。
   - **前提**空白工作区，**操作**执行 `npm run typecheck && npm run lint && npm test && npm run build`，**预期结果**健康接口返回 `{ ok: true, data: { status: "ok" } }`，密文篡改 1 字节解密必抛错，前端深浅色主题切换更新 `data-theme` 属性，全部命令退出码 `0`。
7. **验证命令与证据边界**：
   - `[自动]` `[待核实]` `.` → `npm install && npm run typecheck && npm run lint && npm test && npm run build` → 通过标准：退出码 `0`，零类型与 lint 报错；并在执行后顺手核实基线命令状态。
   - 收尾：贴新鲜命令输出、补齐中文注释、回写 2.1 账本为 `自测通过`，按 `slice-auto` 在 `feat/nbot-v1` 本地提交。

---

### S1 M1 账号与家庭隔离：账号鉴权、邀请码加入、成员秒级移除与 WebSocket 基础通道

1. **交付结果（人话）**：后端支持主人初始化/登录、生成一次性家庭邀请码、家人低门槛凭码加入、主人移除成员（二选一保留归档或永久清空）并毫秒级踢断其所有设备，同时建立三端实时同步的 WebSocket 鉴权通道。
2. **范围与依赖**：目录 `apps/server`、`packages/shared`｜新建表：`users`、`family_invites`、`user_sessions`、`member_profiles`｜前置依赖：`S0`
3. **必读上下文清单**：
   - 需求说明：`.docs/NBot/01-NBot-需求说明.md` → `2.3、3.1、6 补充场景`
   - 方案设计：`.docs/NBot/02-NBot-方案设计.md` → `6.1（第 1 域 + member_profiles）、6.2（auth/family 接口、/ws/client）、7`
4. **关键模块与输入输出契约**：
   - **核心模块/文件清单**：

     | 角色 | 相对路径与模块/类/组件名 | 核心职责与协作对象 |
     | --- | --- | --- |
     | 数据库 Schema 与迁移 | `apps/server/src/db/schema/auth.ts`、`apps/server/drizzle/0001_auth.sql` | 定义并迁移 `users`、`family_invites`、`user_sessions`、`member_profiles` |
     | 鉴权中间件与令牌服务 | `apps/server/src/plugins/auth.ts`、`apps/server/src/services/authService.ts` | JWT 签发/校验（必核 `status==='active'` 与 `token_version`）、`requireAuth` 与 `requireOwner` 守卫、密码哈希校验 |
     | 账号与家庭路由 | `apps/server/src/routes/auth.ts`、`apps/server/src/routes/family.ts` | `POST /auth/setup-owner`（首启建主人）、`POST /auth/login`、`POST /auth/join-invite`、`GET /auth/me`、`GET/POST /family/invites`、`GET/DELETE /family/members/:userId` |
     | 实时同步枢纽 | `apps/server/src/ws/clientHub.ts` | `WSS /ws/client` 握手鉴权、按 `userId`/`role` 维护在线连接、支持 `revokeUserSockets(userId)` 推送 `session.revoked` 并立即断连 |

   - **输入 / 输出与持久化关键字段表**：

     | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
     | --- | --- | --- | --- | --- |
     | `JoinInviteReq` | `inviteCode` | `string` | 必填，非空，须未过期、未作废且 `used_count < max_uses` | `6.2` |
     | `JoinInviteReq` | `displayName` | `string` | 必填，去除首尾空格后长度 `1..24` | `6.2` |
     | `JoinInviteReq` | `deviceType` | `'web' \| 'android'` | 必填枚举，记录登录端类型 | `6.2` |
     | `AuthResp` | `accessToken` | `string` | JWT 载荷含 `sub`、`role`、`tv`（对应 `token_version`） | `6.2` |
     | `AuthResp` | `refreshToken` | `string` | 随机长令牌，库内仅存哈希 `refresh_hash` | `6.1` |
     | `AuthResp` | `user` | `{ id, displayName, role, avatarColor }` | 绝不返回 `password_hash` | `6.2` |
     | `RemoveMemberReq` | `dataPolicy` | `'archive' \| 'purge'` | 必填二选一；禁止移除 `owner` 本身（返回 `400`） | `6.2` |
     | `WsRevokedEvent` | `type` | `'session.revoked'` | 成员停用/移除时立即推向其全部活跃连接并关闭 socket | `6.2` |

5. **改动边界与禁区**：
   - 预计新增/修改：约 12 个文件（`apps/server` 与 `packages/shared`）。
   - 本片禁区：不提前创建 Chat/Memory/Code 表；家人角色访问任意 `[主人]` 接口一律返回 `403 FORBIDDEN`（`userMessage: "无访问权限"`）。
6. **验收断言与测试接缝**：
   - 观察接缝：HTTP 集成测试 + WebSocket 客户端测试 + 数据库状态查询。
   - **前提**已初始化主人账号，**操作**① 主人生成 1 次性邀请码，伴侣凭码加入并连上 `/ws/client`；② 同一邀请码二次使用；③ 伴侣请求 `GET /api/v1/family/members`（主人接口）；④ 主人调用 `DELETE /family/members/:id`（分别测试 `archive` 与 `purge`），**预期结果**① 加入成功并创建空 `member_profiles`；② 二次使用返回 `400 INVITE_INVALID`；③ 返回 `403` 与「无访问权限」；④ 伴侣 WS 立即收到 `session.revoked` 被断开，原 Token 再次调用 `/auth/me` 返回 `401 AUTH_REVOKED`。
7. **验证命令与证据边界**：
   - `[自动]` `[待核实]` `.` → `npm run typecheck && npm test -- apps/server/tests/auth.test.ts` → 通过标准：退出码 `0`，全部断言通过。
   - 收尾：贴新鲜输出、回写 2.1 账本并 `slice-auto` 本地提交。

---

### S2 M1 账号与家庭隔离：登录与邀请码加入页、极简双视角主框与越权拦截

1. **交付结果（人话）**：用户在网页端可完成主人登录、生成家庭邀请码与二维码、伴侣扫码/输码填称呼极简加入（空态友好引导），主界面落地参考图极简灵偶风框架并严格区分主人与家人入口；主人移除成员后家人端瞬间退回失效提示，直访受限网址提示「无访问权限」。
2. **范围与依赖**：目录 `apps/web`｜新建表：无｜前置依赖：`S1`
3. **必读上下文清单**：
   - 需求说明：`.docs/NBot/01-NBot-需求说明.md` → `2.3、3.1、6 补充场景`
   - 方案设计：`.docs/NBot/02-NBot-方案设计.md` → `3（页面区域表）、6.2（auth/family）`
   - 交互原型：`.docs/NBot/原型/prototype.html`（复刻布局层级、颜色变量与 390px 手机列表↔详情体验，严禁直拷源码）
4. **关键模块与输入输出契约**：
   - **核心模块/文件清单**：

     | 角色 | 相对路径与模块/组件名 | 核心职责与协作对象 |
     | --- | --- | --- |
     | API 与 WS 客户端 | `apps/web/src/lib/api.ts`、`apps/web/src/lib/wsClient.ts` | 统一带 Token 请求、捕获 `401 AUTH_REVOKED` 与 `session.revoked` 立刻清态踢回登录、捕获 `403` 跳转无权态 |
     | 认证与加入页 | `apps/web/src/pages/AuthPage.tsx` | 支持「主人登录」「首启初始化主人」「家人邀请码加入（填称呼）」切换 |
     | 双视角主框架 | `apps/web/src/components/AppShell.tsx`、`apps/web/src/components/Sidebar.tsx` | 极简淡灰左侧栏 + 纯白画布 + 官方 Logo + 浅深色切换 + 手机窄屏列表/详情切换；家人端彻底隐藏 Code 与技术设置入口 |
     | 成员管理与无权/空态 | `apps/web/src/components/FamilyMemberCard.tsx`、`apps/web/src/pages/ForbiddenPage.tsx` | 邀请码与内联 SVG 二维码弹窗、移除成员二选一弹窗（保留归档/永久清空）、新成员零数据友好空态 |

   - **输入 / 输出与持久化关键字段表**：

     | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
     | --- | --- | --- | --- | --- |
     | `AuthStore` | `user` | `UserSummary \| null` | 决定全站角色权限与菜单显隐 | `6.2` |
     | `AuthStore` | `revokedReason` | `string \| null` | 收到 `session.revoked` 时展示「账号已被停用或移除，已下线」 | `3、6.2` |
     | `RouteGuard` | `ownerOnlyPaths` | `['/code', '/settings/system']` | 家人手动输入地址直访直接渲染 `ForbiddenPage`（无访问权限） | `3、6.2` |

5. **改动边界与禁区**：
   - 预计新增/修改：约 12 个文件（仅 `apps/web`）。
   - 本片禁区：严禁在前端硬编码任何演示密钥或伪造假历史记录；空态必须显式展示引导文案。
6. **验收断言与测试接缝**：
   - 观察接缝：Vitest + Testing Library 组件与路由测试。
   - **前提**模拟伴侣新加入且无历史数据，**操作**① 渲染主页与左侧栏；② 伴侣路由跳转 `/code`；③ 推送 `session.revoked` 事件，**预期结果**① 显示欢迎空态引导且 DOM 中完全不存在 Code 入口与模型配置项；② 渲染「无访问权限」拦截页；③ 立即清除登录态并退回登录提示。
7. **验证命令与证据边界**：
   - `[自动]` `[待核实]` `.` → `npm run typecheck && npm test -- apps/web/tests/authShell.test.tsx && npm run build` → 通过标准：退出码 `0`。
   - 收尾：贴新鲜输出、回写 2.1 账本并 `slice-auto` 本地提交。

---

### S3 M2 助手单聊与语音：加密模型源/语音路由、助手可见性隔离、单聊流式与免费语音转字

1. **交付结果（人话）**：后端完成多套大模型服务商与密钥的加密存储（永不明文回显）、按用途分层指派模型、多助手「仅主人可见/对家人开放」硬过滤、单聊实时流式回复与中途停止，以及硅基流动免费语音转文字接口（仅返文字供确认，异常返回家人通俗人话兜底）。
2. **范围与依赖**：目录 `apps/server`、`packages/shared`｜新建表：`provider_configs`、`model_routes`、`bots`、`conversations`、`conversation_members`、`chat_messages`｜前置依赖：`S1`
3. **必读上下文清单**：
   - 需求说明：`.docs/NBot/01-NBot-需求说明.md` → `3.2、3.3（第 1、6 条）、3.8、6 黄金成功样例 1 & 失败样例`
   - 方案设计：`.docs/NBot/02-NBot-方案设计.md` → `6.1（第 2、3 域基础表）、6.2（bots/conversations/voice/providers 接口）`
4. **关键模块与输入输出契约**：
   - **核心模块/文件清单**：

     | 角色 | 相对路径与模块/类/组件名 | 核心职责与协作对象 |
     | --- | --- | --- |
     | 数据库 Schema 与迁移 | `apps/server/src/db/schema/chat.ts`、`apps/server/drizzle/0002_chat_base.sql` | 定义并迁移 `provider_configs`、`model_routes`、`bots`、`conversations`、`conversation_members`、`chat_messages` |
     | 模型与语音适配层 | `apps/server/src/services/llmClient.ts`、`apps/server/src/services/asrService.ts` | OpenAI/Anthropic 兼容流式调用（30s 首包超时 + `AbortController` 停止）、硅基流动免费 ASR `/v1/audio/transcriptions`（15s 超时、`<1s` 拦截与人话兜底） |
     | 配置与助手路由 | `apps/server/src/routes/settingsProviders.ts`、`apps/server/src/routes/bots.ts` | `[主人]` 模型源增改删（`api_key_enc` 加密 + 仅返 `api_key_mask`）与分层路由；助手增改删与可见性过滤（改 `owner_only` 时广播 `bot.visibility_changed`） |
     | 单聊与语音路由 | `apps/server/src/routes/conversations.ts`、`apps/server/src/routes/voice.ts` | 创建/列出单聊、发消息（空消息禁发 + `clientMsgId` 幂等防双击 + 三端 `chat.delta`/`chat.done` 实时广播 + `POST /stop` 中断）、`POST /voice/transcribe` |

   - **输入 / 输出与持久化关键字段表**：

     | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
     | --- | --- | --- | --- | --- |
     | `ProviderUpsertReq` | `name` | `string` | 必填，`1..64` 字 | `6.1` |
     | `ProviderUpsertReq` | `kind` | `'openai_compat' \| 'siliconflow_asr' \| 'anthropic_compat'` | 必填枚举 | `6.1` |
     | `ProviderUpsertReq` | `baseUrl` | `string` | 必填合法 HTTP/HTTPS URL | `6.1` |
     | `ProviderUpsertReq` | `apiKey` | `string \| undefined` | 新建必填；编辑留空保持原密文不变；响应永不返回此字段，仅返 `apiKeyMask` | `6.2` |
     | `BotUpsertReq` | `name` | `string` | 必填，`1..64` 字 | `6.1` |
     | `BotUpsertReq` | `systemPrompt` | `string` | 必填非空 | `6.1` |
     | `BotUpsertReq` | `visibility` | `'owner_only' \| 'family_shared'` | 必填；家人查列表自动过滤 `owner_only` | `6.2` |
     | `SendMessageReq` | `content` | `string` | `trim()` 后长度 `>=1`，空/纯空格返回 `400 EMPTY_CONTENT` | `6.2` |
     | `SendMessageReq` | `clientMsgId` | `string` | 必填前端幂等键，同会话重复提交返回原消息 | `6.2` |
     | `VoiceTranscribeReq` | `audio` | `Buffer / Multipart` | 必填音频流，`<=10MB` | `6.2` |
     | `VoiceTranscribeReq` | `durationMs` | `number` | `<1000` 返回 `422 VOICE_TOO_SHORT`（`userMessage: "未听清，请重试"`） | `6.2` |
     | `VoiceTranscribeResp` | `text` | `string` | 仅返回转写文字，服务端绝不自动创建聊天消息 | `6.2` |

5. **改动边界与禁区**：
   - 预计新增/修改：约 14 个文件（`apps/server` 与 `packages/shared`）。
   - 本片禁区：日志与任何接口响应绝不出现明文 `apiKey`；上游 LLM/ASR 异常对家人端仅返通俗中文 `userMessage`。
6. **验收断言与测试接缝**：
   - 观察接缝：HTTP + WS 集成测试（Mock LLM/ASR HTTP 服务）。
   - **前提**主人配好模型源并建好开放助手与私密助手，**操作**① 读取 `/settings/providers`；② 伴侣查 `/bots` 并尝试给私密助手发消息；③ 主人将开放助手改为 `owner_only`；④ 连续用同一 `clientMsgId` 发两次消息；⑤ 调 `/voice/transcribe` 分别测正常转字、`500ms` 短录音与上游 429 限流，**预期结果**① 仅返回 `apiKeyMask` 无明文；② 伴侣只见开放助手，发私密助手返回 `403`；③ 伴侣 WS 收到 `bot.visibility_changed` 且后续发消息被拒；④ 数据库仅落 1 条用户消息；⑤ 正常仅返文字不发消息，短录音返「未听清，请重试」，429 返「语音转文字暂时不可用，请直接打字发送」。
7. **验证命令与证据边界**：
   - `[自动]` `[待核实]` `.` → `npm run typecheck && npm test -- apps/server/tests/chatDmAndVoice.test.ts` → 通过标准：退出码 `0`。
   - 收尾：贴新鲜输出、回写 2.1 账本并 `slice-auto` 本地提交。

---

### S4 M2 助手单聊与语音：单聊灵偶界面、按住说话先看再发、助手与模型源脱敏设置页

1. **交付结果（人话）**：主人可在分组白卡片设置页配置脱敏模型源、免费语音与自定义助手（可见性开关），单聊界面呈现炭黑用户气泡、柔灰 AI 气泡与彩色机甲灵偶头像，支持流式逐字显示与点击停止，按住说话转文字先填入输入框供核对修改后再发，语音/模型出错不丢原输入且对家人仅显通俗中文提示。
2. **范围与依赖**：目录 `apps/web`｜新建表：无｜前置依赖：`S2`、`S3`
3. **必读上下文清单**：
   - 需求说明：`.docs/NBot/01-NBot-需求说明.md` → `3.2、3.3（第 1、6 条）、3.8、6 黄金成功样例 1 & 失败样例`
   - 方案设计：`.docs/NBot/02-NBot-方案设计.md` → `3（页面区域表）、6.2`
   - 交互原型：`.docs/NBot/原型/prototype.html`
4. **关键模块与输入输出契约**：
   - **核心模块/文件清单**：

     | 角色 | 相对路径与模块/组件名 | 核心职责与协作对象 |
     | --- | --- | --- |
     | 灵偶头像与单聊区 | `apps/web/src/components/BotAvatar.tsx`、`apps/web/src/components/ChatThread.tsx` | 6 色有机机甲灵偶 SVG、顶部居中悬浮胶囊、消息流（含蓝线「新」分割、流式打字与「停止生成」按钮） |
     | 悬浮输入与语音录音 | `apps/web/src/components/ComposerBar.tsx`、`apps/web/src/hooks/useVoiceRecorder.ts` | 悬浮大圆角胶囊输入条、按住说话录音（Web MediaRecorder 适配 + 预留 Capacitor 原生桥接）、识别文字填入输入框不直发、防空/双击去重 |
     | 主人设置白卡片页 | `apps/web/src/pages/SettingsPage.tsx`、`apps/web/src/components/ProviderSettingsCard.tsx`、`apps/web/src/components/BotManageCard.tsx` | 复刻参考图分组白卡片：多套模型源与脱敏 Key 表单、分层模型指派（对话/记忆提炼/免费语音）、助手增改删与可见性切换 |

   - **输入 / 输出与持久化关键字段表**：

     | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
     | --- | --- | --- | --- | --- |
     | `ComposerState` | `draft` | `string` | 语音识别成功时追加/填入此字段，**绝不自动触发 `onSend`**；ASR 报错时保持原 `draft` 不被清空 | `3、6.2` |
     | `ComposerState` | `submitting` | `boolean` | 发送中锁定按钮 + 固定 `clientMsgId` 防双击 | `3.3、6.2` |
     | `ErrorDisplay` | `displayText` | `string` | 家人角色固定渲染 `error.userMessage`，主人角色可展开 `error.message` 与重试按钮 | `3.8、6.2` |

5. **改动边界与禁区**：
   - 预计新增/修改：约 12 个文件（仅 `apps/web`）。
   - 本片禁区：家人视角不挂载模型源与助手管理组件；不得出现未经脱敏的 API Key 输入回显。
6. **验收断言与测试接缝**：
   - 观察接缝：Vitest + Testing Library 前端交互测试。
   - **前提**已有输入草稿 `周末聚餐`，**操作**① 伴侣点语音模拟返回 `推荐不吃海鲜的菜`；② 模拟语音接口 503 故障；③ 点击发送并验证流式增量与点击「停止生成」，**预期结果**① 文字填入输入框但未发出消息，再点发送才调用消息接口；② 输入框原有文字不丢失，界面显示「语音转文字暂时不可用，请直接打字发送」且不含任何英文错误码；③ 停止按钮触发 `/stop` 接口。
7. **验证命令与证据边界**：
   - `[自动]` `[待核实]` `.` → `npm run typecheck && npm test -- apps/web/tests/chatDmVoice.test.tsx && npm run build` → 通过标准：退出码 `0`。
   - 收尾：贴新鲜输出、回写 2.1 账本并 `slice-auto` 本地提交。

---

### S5 M3 三层家人记忆：三层长期记忆存储、AI 对话层隐私硬隔离与后台静默提炼

1. **交付结果（人话）**：后端实现个人私密、家庭共享、助手专属三层长期记忆及 D-03 分权管理接口；服务端唯一上下文构造器确保单聊绝不读他人私密、家庭群物理排除全部私密记忆；每轮有效对话后用免费/低价模型静默提炼记忆并推送轻提示，提炼失败自动跳过不打断聊天。
2. **范围与依赖**：目录 `apps/server`、`packages/shared`｜新建表：`memories`｜前置依赖：`S3`
3. **必读上下文清单**：
   - 需求说明：`.docs/NBot/01-NBot-需求说明.md` → `3.4、4（D-03、D-09）、6 黄金成功样例 1`
   - 方案设计：`.docs/NBot/02-NBot-方案设计.md` → `6.1（memories 表）、6.2（memories 接口与 buildMemoryContext 规约）、7`
4. **关键模块与输入输出契约**：
   - **核心模块/文件清单**：

     | 角色 | 相对路径与模块/类/组件名 | 核心职责与协作对象 |
     | --- | --- | --- |
     | 数据库 Schema 与迁移 | `apps/server/src/db/schema/memories.ts`、`apps/server/drizzle/0003_memories.sql` | 定义并迁移 `memories` 表（`tier` 约束与部分索引） |
     | 隐私隔离上下文构造器 | `apps/server/src/services/memoryContext.ts` | 唯一入口 `buildMemoryContext(conv, senderUserId, targetBot)`，严格按单聊/群聊与助手可见性执行 SQL 物理隔离 |
     | 静默提炼后台队列 | `apps/server/src/services/memoryExtractor.ts` | 异步读取 `model_routes('memory_extract')` 提炼长期事实并落库，推送 `memory.extracted` 事件；异常仅写日志绝不抛给聊天主链路 |
     | 记忆与档案路由 | `apps/server/src/routes/memories.ts`、`apps/server/src/routes/profiles.ts` | `GET/POST/PATCH/DELETE /memories`（主人全量三层纠偏；家人仅限本人 `private` + `shared`）、家庭成员公开基础档案 CRUD |

   - **输入 / 输出与持久化关键字段表**：

     | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
     | --- | --- | --- | --- | --- |
     | `MemoryCreateReq` | `tier` | `'private' \| 'shared' \| 'bot'` | 必填；家人尝试写 `bot` 层返回 `403` | `6.1、6.2` |
     | `MemoryCreateReq` | `ownerUserId` | `string \| null` | `tier='private'` 必填（家人强制等于本人 ID，填他人返 `403`） | `6.1、6.2` |
     | `MemoryCreateReq` | `botId` | `string \| null` | `tier='bot'` 必填（仅主人） | `6.1、6.2` |
     | `MemoryCreateReq` | `content` | `string` | 必填非空，`1..500` 字 | `6.1` |
     | `MemoryContextResult` | `privateItems` | `string[]` | **群聊场景强制为空数组 `[]`**，SQL 不查 `tier='private'` | `6.2` |
     | `MemoryContextResult` | `sharedItems` | `string[]` | 家庭共享记忆 + `member_profiles` 公开档案 | `6.2` |
     | `MemoryContextResult` | `botItems` | `string[]` | 仅限目标助手 `targetBot.id`，`family_shared` 助手严禁读 `owner_only` 助手记忆 | `6.2` |
     | `WsMemoryEvent` | `type` | `'memory.extracted'` | 携带 `{ messageId, memory }` 供前端在对应消息下展示轻提示 | `6.2` |

5. **改动边界与禁区**：
   - 预计新增/修改：约 10 个文件（`apps/server` 与 `packages/shared`）。
   - 本片禁区：严禁在聊天构造 prompt 的任何路径绕过 `buildMemoryContext`；静默提炼失败绝不得阻塞或弄报错当前正常回复。
6. **验收断言与测试接缝**：
   - 观察接缝：单测与集成测试（捕获实际发往 Mock LLM 的 `messages` 系统提示词）。
   - **前提**伴侣名下有私密记忆「打算下周偷偷给主人买一块手表作为惊喜」，家庭共享记忆有「妈妈对海鲜过敏」，**操作**① 在家庭群发消息触发「家庭生活助理」；② 伴侣单聊查 `/memories` 与尝试删主人私密记忆；③ 主人查/改伴侣私密记忆；④ 模拟 `memory_extract` 模型超时，**预期结果**① 发给 LLM 的上下文包含「妈妈对海鲜过敏」且 **绝对不含「手表」或伴侣任何私密记忆**；② 伴侣仅见本人私密与家庭共享，越权操作返回 `403`；③ 主人可正常查看、修改并实时生效；④ 提炼超时不中断聊天、仅记错误日志。
7. **验证命令与证据边界**：
   - `[自动]` `[待核实]` `.` → `npm run typecheck && npm test -- apps/server/tests/memoryIsolation.test.ts` → 通过标准：退出码 `0`。
   - 收尾：贴新鲜输出、回写 2.1 账本并 `slice-auto` 本地提交。

---

### S6 M3 三层家人记忆：记忆轻提示一键纠偏与三层记忆分权管理白卡片页

1. **交付结果（人话）**：每当 AI 自动记住一条信息，对应消息下方即时展示轻提示「已记住（家庭共享）：妈妈对海鲜过敏 — 修改 / 删除」并可原地修改内容、调整层级或删除；三层记忆与成员档案管理白卡片页按角色隔离展示，彻底闭环黄金成功样例 1。
2. **范围与依赖**：目录 `apps/web`｜新建表：无｜前置依赖：`S4`、`S5`
3. **必读上下文清单**：
   - 需求说明：`.docs/NBot/01-NBot-需求说明.md` → `3.4、6 黄金成功样例 1`
   - 方案设计：`.docs/NBot/02-NBot-方案设计.md` → `3（页面区域表）、6.2（memories）`
   - 交互原型：`.docs/NBot/原型/prototype.html`
4. **关键模块与输入输出契约**：
   - **核心模块/文件清单**：

     | 角色 | 相对路径与模块/组件名 | 核心职责与协作对象 |
     | --- | --- | --- |
     | 消息记忆轻提示条 | `apps/web/src/components/MemoryInlineToast.tsx` | 监听 `memory.extracted` 绑定到消息下方，提供「修改（内容/层级）」弹窗与一键「删除」 |
     | 三层记忆管理页 | `apps/web/src/components/MemoryManagerCard.tsx`、`apps/web/src/components/MemberProfileCard.tsx` | 分组白卡片呈现三层记忆与成员基础档案（忌口/称呼/生日）；主人支持按「成员/层级/助手」筛选纠偏；家人隐藏「助手专属」与他人私密记忆 |

   - **输入 / 输出与持久化关键字段表**：

     | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
     | --- | --- | --- | --- | --- |
     | `MemoryFilter` | `tier` | `'all' \| 'private' \| 'shared' \| 'bot'` | 家人角色自动隐藏 `'bot'` 筛选项 | `6.2` |
     | `MemoryFilter` | `ownerUserId` | `string \| 'all'` | 仅主人可见成员筛选器 | `6.2` |
     | `MemoryToastAction` | `onEdit / onDelete` | `async callback` | 成功后实时同步更新列表与消息下方轻提示状态 | `3.4` |

5. **改动边界与禁区**：
   - 预计新增/修改：约 8 个文件（仅 `apps/web`）。
   - 本片禁区：家人界面不渲染任何「助手专属记忆」标签页或他人私密记忆条目。
6. **验收断言与测试接缝**：
   - 观察接缝：Vitest + Testing Library 组件测试。
   - **前提**收到 `memory.extracted` 事件，**操作**① 在消息下方点击「修改」并保存，再点「删除」；② 分别以主人与伴侣身份渲染记忆管理页，**预期结果**① 轻提示文案实时更新、删除后消失并调用对应 API；② 主人可见含伴侣私密在内的全部三层并可筛选，伴侣仅见本人私密 + 家庭共享 + 基础档案，无数据为空态引导。
7. **验证命令与证据边界**：
   - `[自动]` `[待核实]` `.` → `npm run typecheck && npm test -- apps/web/tests/memoryUi.test.tsx && npm run build` → 通过标准：退出码 `0`。
   - 收尾：贴新鲜输出、回写 2.1 账本并 `slice-auto` 本地提交。

---

### S7 M4 多助手可控群聊：建群成员隔离、模式 A/B/C 串行编排、沉默跳过与硬打断

1. **交付结果（人话）**：后端实现含真人+多助手的群聊创建与隔离（含普通家人时禁拉私密助手）、模式 A/B/C 切换与权限控制（所有人可切模式，仅主人可调 2~15 轮上限），以及内置单人/多人差异化触发、沉默跳过、串行排队、最大轮数收口与人类随时发新消息/点停止清空队列的防烧钱硬刹车编排器。
2. **范围与依赖**：目录 `apps/server`、`packages/shared`｜新建表：`group_collab_runs`｜前置依赖：`S5`
3. **必读上下文清单**：
   - 需求说明：`.docs/NBot/01-NBot-需求说明.md` → `3.3、4（D-10、D-11）、6 黄金成功样例 3`
   - 方案设计：`.docs/NBot/02-NBot-方案设计.md` → `6.1（group_collab_runs）、6.2（conversations/mode 与 GroupOrchestrator 规约）`
4. **关键模块与输入输出契约**：
   - **核心模块/文件清单**：

     | 角色 | 相对路径与模块/类/组件名 | 核心职责与协作对象 |
     | --- | --- | --- |
     | 数据库 Schema 与迁移 | `apps/server/src/db/schema/groupCollab.ts`、`apps/server/drizzle/0004_group_collab.sql` | 定义并迁移 `group_collab_runs`（单群单活跃运行部分唯一索引） |
     | 群聊编排状态机 | `apps/server/src/services/groupOrchestrator.ts` | 判定单人专属群 vs 多人混合群触发条件、串行调用助手队列、拦截 `[[SILENT_SKIP]]`、执行模式 B（默认 5 轮主控收口）/模式 C（默认 6 次停手）、维护 `AbortController` 供人工秒级打断 |
     | 群聊路由扩展 | `apps/server/src/routes/conversations.ts` | 扩展建群（私密助手校验）、`PATCH /conversations/:id/mode`、发消息接入 `GroupOrchestrator`、`POST /conversations/:id/stop` |

   - **输入 / 输出与持久化关键字段表**：

     | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
     | --- | --- | --- | --- | --- |
     | `GroupModePatchReq` | `groupMode` | `'A' \| 'B' \| 'C'` | 必填；群内主人与家人均可切换 | `6.2` |
     | `GroupModePatchReq` | `coordinatorBotId` | `string \| undefined` | `groupMode==='B'` 时必填且须在群内 | `6.2` |
     | `GroupModePatchReq` | `maxRounds` | `number \| undefined` | 仅主人可传，整数 `2..15`；家人传入返回 `403`；默认 B=`5`、C=`6` | `6.2` |
     | `GroupSendReq` | `mentionBotIds` | `string[]` | 被 `@` 的助手 ID 列表 | `6.1` |
     | `GroupSendReq` | `triggerCollab` | `boolean` | 多人混合群点「发起讨论/协作」时置 `true` | `6.2` |
     | `WsGroupCollabEvent` | `type` | `'group.collab.state'` | 携带 `{ runId, status, currentRound, maxRounds, activeBotId }` | `6.2` |

5. **改动边界与禁区**：
   - 预计新增/修改：约 9 个文件（`apps/server` 与 `packages/shared`）。
   - 本片禁区：严禁并发同时生成两个助手发言；`[[SILENT_SKIP]]` 绝不得落入 `chat_messages` 或推送到群画面；任何群聊仍必须通过 `buildMemoryContext` 排除私密记忆。
6. **验收断言与测试接缝**：
   - 观察接缝：Mock LLM 集成测试（统计调用次数、顺序、输出落库与 `AbortSignal` 状态）。
   - **前提**建好 1 个单人专属参谋群（模式 B，上限 5 轮）与 1 个双人家庭群（模式 C，上限 6 次），**操作**① 尝试往含家人的群拉入 `owner_only` 助手；② 专属参谋群不加 `@` 直接发消息，Mock 中途某助手返回 `[[SILENT_SKIP]]`，验证满 5 轮停手；③ 另开一轮推进至第 2 轮时调用 `/stop` 或发新消息；④ 双人家庭群发闲聊「晚上谁去买菜」，再带 `triggerCollab: true` 发「换不换投影仪」，**预期结果**① 返回 `403` 拒绝建群；② 串行发言且跳过水话，第 5 轮由主控汇总后强制停手；③ 旧流立刻 `aborted` 且队列清空（发新消息按新指令重开）；④ 闲聊时 LLM 调用次数为 `0`，发起讨论后串行最多 6 次停手。
7. **验证命令与证据边界**：
   - `[自动]` `[待核实]` `.` → `npm run typecheck && npm test -- apps/server/tests/groupOrchestrator.test.ts` → 通过标准：退出码 `0`。
   - 收尾：贴新鲜输出、回写 2.1 账本并 `slice-auto` 本地提交。

---

### S8 M4 多助手可控群聊：新建群聊弹窗、三灵偶群头像、悬浮协作进度胶囊与打断交互

1. **交付结果（人话）**：完成新建群聊极简弹窗、三灵偶叠放群头像、消息内带彩色小头像的 `@助手` 提及，以及顶部悬浮模式/轮次进度胶囊（点击下拉切模式 A/B/C、点「发起讨论」或一键「停止并清空队列」），彻底闭环黄金成功样例 3。
2. **范围与依赖**：目录 `apps/web`｜新建表：无｜前置依赖：`S6`、`S7`
3. **必读上下文清单**：
   - 需求说明：`.docs/NBot/01-NBot-需求说明.md` → `3.3、6 黄金成功样例 3`
   - 方案设计：`.docs/NBot/02-NBot-方案设计.md` → `3（页面区域表）、6.2`
   - 交互原型：`.docs/NBot/原型/prototype.html`
4. **关键模块与输入输出契约**：
   - **核心模块/文件清单**：

     | 角色 | 相对路径与模块/组件名 | 核心职责与协作对象 |
     | --- | --- | --- |
     | 群头像与新建弹窗 | `apps/web/src/components/GroupAvatar.tsx`、`apps/web/src/components/CreateGroupModal.tsx` | 3 灵偶叠放群头像；新建群聊模态框（复选成员与助手，含普通家人时自动禁用/隐藏私密助手） |
     | 悬浮模式与进度胶囊 | `apps/web/src/components/GroupCollabPopover.tsx` | 顶部居中悬浮胶囊展示「模式 A/B/C」与「协作中（第 X/N 轮）」；点击展开切换模式、设主控、主人微调轮数 2~15、触发「发起讨论」或「停止清空队列」 |
     | `@` 提及与停手提示 | `apps/web/src/components/MentionPicker.tsx` | 输入 `@` 弹出群内助手快速选择；用户气泡内高亮渲染被提及助手；达上限停手显示「已达本轮协作上限，如需继续请回复确认」 |

   - **输入 / 输出与持久化关键字段表**：

     | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
     | --- | --- | --- | --- | --- |
     | `GroupPopoverProps` | `collabState` | `{ status, currentRound, maxRounds } \| null` | `running` 时顶部醒目展示轮次与「停止」按钮 | `3、6.2` |
     | `GroupPopoverProps` | `canEditMaxRounds` | `boolean` | 仅 `user.role === 'owner'` 时显示 2~15 轮调整控件 | `3.3、6.2` |

5. **改动边界与禁区**：
   - 预计新增/修改：约 9 个文件（仅 `apps/web`）。
   - 本片禁区：家人新建家庭群时不得展示或允许勾选 `owner_only` 助手；多人混合群切 B/C 时清晰提示闲聊静默与「发起讨论」入口。
6. **验收断言与测试接缝**：
   - 观察接缝：Vitest + Testing Library 前端交互测试。
   - **前提**进入专属参谋群（协作中第 2/5 轮）与双人家庭群（模式 C），**操作**① 伴侣切模式 C 并验证轮数输入框不可见；② 主人点击顶部胶囊的「停止」按钮；③ 伴侣点击「发起讨论」发送议题，**预期结果**① 伴侣可切模式但无法调整上限；② 调用 `POST /stop` 并更新状态为已停止；③ 发消息请求携带 `triggerCollab: true`。
7. **验证命令与证据边界**：
   - `[自动]` `[待核实]` `.` → `npm run typecheck && npm test -- apps/web/tests/groupCollabUi.test.tsx && npm run build` → 通过标准：退出码 `0`。
   - 收尾：贴新鲜输出、回写 2.1 账本并 `slice-auto` 本地提交。

---

### S9 M5 Code 远程工作台：主力电脑反向长连、目录白名单、内置 `coding_flow` 零污染与 6 助手适配

1. **交付结果（人话）**：主力电脑本地代理（`packages/worker`）可主动反向长连云端 Hub（免内网穿透），严格守住已授权本地目录白名单，一次性接齐 Codex、Claude Code、Cursor、WorkBuddy、agy、dsh 六大外部代码助手，内置 `coding_flow` 完整 10 项工作流（零污染目标仓库、项目自有规则优先、支持源目录校验刷新与二次确认接入），并落实电脑离线拦截与同目录多会话并行。
2. **范围与依赖**：目录 `packages/worker`、`apps/server`、`packages/shared`｜新建表：`worker_nodes`、`authorized_projects`、`code_sessions`、`code_messages`、`workflow_bundle_state`｜前置依赖：`S1`
3. **必读上下文清单**：
   - 需求说明：`.docs/NBot/01-NBot-需求说明.md` → `3.5、3.6（第 1、2 条）、4（D-02、D-05、D-07、D-12、D-13）、6 黄金成功样例 2 & 4 & 失败样例`
   - 方案设计：`.docs/NBot/02-NBot-方案设计.md` → `6.1（第 5 域前 5 张表）、6.2（Code 接口、/ws/worker、6 助手 ProviderAdapter、coding_flow 包装）`
   - 内置参考源：`../AICodingWorkFlow/coding_flow`（只读同步至 `packages/shared/builtin-coding-flow/`）
4. **关键模块与输入输出契约**：
   - **核心模块/文件清单**：

     | 角色 | 相对路径与模块/类/组件名 | 核心职责与协作对象 |
     | --- | --- | --- |
     | 数据库 Schema 与迁移 | `apps/server/src/db/schema/code.ts`、`apps/server/drizzle/0005_code_core.sql` | 定义并迁移 `worker_nodes`、`authorized_projects`、`code_sessions`、`code_messages`、`workflow_bundle_state` |
     | 反向长连网关与 Code 路由 | `apps/server/src/ws/workerHub.ts`、`apps/server/src/routes/code.ts`、`apps/server/src/routes/codeWorkflows.ts` | `/ws/worker` 认证与 15s 心跳/45s 离线超时；`[主人]` Code 状态/目录/会话/发消息（离线返 `409 WORKER_OFFLINE` 不排队、统计同目录并发会话数）、工作流 10 项查询/刷新/安全接入 |
     | 本地 Worker 核心与白名单 | `packages/worker/src/client.ts`、`packages/worker/src/pathGuard.ts` | 主动反向重连 Hub、路径规范化防 `../` 逃逸校验授权目录、无 Tauri 独立运行支持 |
     | 6 大外部代码助手适配器 | `packages/worker/src/adapters/index.ts`、`acpBase.ts`、`codex.ts`、`claude.ts`、`cursor.ts`、`workbuddy.ts`、`agy.ts`、`dsh.ts` | 统一 `CodingAgentAdapter`（`detect()` + `runTurn()`）：6 助手全部 ACP JSON-RPC 2.0 over stdio 优先 + CLI 流式降级 |
     | 内置 `coding_flow` 引擎 | `packages/worker/src/workflowEngine.ts`、`packages/shared/src/codingFlowCatalog.ts` | 打包同步只读副本与 10 项通俗描述、内存指令包装（跨 6 助手统一生效、零写目标目录、尊重目标已有规则）、源目录校验刷新与不覆盖安全接入 |

   - **输入 / 输出与持久化关键字段表**：

     | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
     | --- | --- | --- | --- | --- |
     | `CodeSessionCreateReq` | `projectId` | `string (UUID)` | 必填，须存在于 `authorized_projects` | `6.2` |
     | `CodeSessionCreateReq` | `agentId` | `'codex' \| 'claude' \| 'cursor' \| 'workbuddy' \| 'agy' \| 'dsh'` | 必填 6 选 1，对应助手须在本机 `ready === true` | `6.2` |
     | `CodeSessionCreateReq` | `workflowSkill` | `string` | 默认 `'auto'`；可选 8 技能或 `'none'` | `6.2` |
     | `CodeSendReq` | `content` | `string` | 必填非空；电脑离线直接返 `409 WORKER_OFFLINE` 绝不入队 | `6.2` |
     | `CodeSendReq` | `workflowSkill` | `string \| undefined` | 允许会话中途切换，立即更新并记录在 `code_messages.workflow_skill` | `6.2` |
     | `CodeSendResp` | `concurrentWarningCount` | `number` | 同 `projectId` 活跃会话数，`>=2` 时前端展示并发覆盖提醒 | `6.2` |
     | `WorkflowSkillMeta` | `id / shortName / description` | `string` | 固定 10 项（`auto` + 8 技能 + `none`），刷新时同步更新简短描述 | `6.2` |
     | `InjectWorkflowReq` | `confirmed` | `true` | 必填显式确认；仅复制不存在文件，已有同名文件跳过并在 `skippedExistingFiles` 返回 | `6.2` |

5. **改动边界与禁区**：
   - 预计新增/修改：约 18 个文件（`packages/worker`、`apps/server`、`packages/shared`）。
   - 本片禁区：严禁修改 `../AICodingWorkFlow/coding_flow`；默认派活严禁往目标项目目录写入任何 `.agents/` 或 `AGENTS.md`；任何非 `owner` 请求 `/code/*` 必须返 `403`。
6. **验收断言与测试接缝**：
   - 观察接缝：headless Worker + Mock ACP Agent 集成测试 + 6 适配器契约单测。
   - **前提**绑定临时目录 `demo-repo` 与空目录 `clean-repo`，**操作**① Worker 离线时调 `POST /code/sessions/:id/messages`；② Worker 上线后在 `demo-repo` 并发启动 2 个只读会话；③ 在 `clean-repo` 依次以默认 `auto` → `wf-review` → `none` 发消息；④ 检查 6 个适配器 `detect()` 与 Mock ACP 协议往返；⑤ 测试缺核心文件源目录刷新与已有 `AGENTS.md` 目录接入，**预期结果**① 返 `409 WORKER_OFFLINE` 且数据库无排队；② 两会话互不阻塞且 `concurrentWarningCount === 2`；③ 每次 Prompt 携带对应技能规范且 `clean-repo` 磁盘零新增工作流文件；④ 6 个适配器均通过契约测试，未安装项仅标不可用不影响其他；⑤ 缺文件刷新保留原副本，接入不覆盖已有 `AGENTS.md`。
7. **验证命令与证据边界**：
   - `[自动]` `[待核实]` `.` → `npm run typecheck && npm test -- packages/worker/tests apps/server/tests/codeCore.test.ts` → 通过标准：退出码 `0`。
   - 收尾：贴新鲜输出、回写 2.1 账本并 `slice-auto` 本地提交。

---

### S10 M5 Code 远程工作台：敏感操作永久暂停审批网关、逐行 Diff 生成与可选备用通知

1. **交付结果（人话）**：任何外部代码助手请求写/删文件或执行终端命令时，本地 Worker 强制暂停阻塞（永久等待绝无超时自动批准），生成精确逐行 Diff 上报 Hub 并异步触发可选备用外部提醒通道（飞书/企微/ntfy，失败不阻塞），支持主人远程批准落盘、拒绝零改动、中止任务及等待中电脑断线自动中断保护。
2. **范围与依赖**：目录 `packages/worker`、`apps/server`、`packages/shared`｜新建表：`code_approvals`、`notification_channels`｜前置依赖：`S9`
3. **必读上下文清单**：
   - 需求说明：`.docs/NBot/01-NBot-需求说明.md` → `3.6（第 3 条）、3.8、4（D-06、D-08）、6 黄金成功样例 2 & 失败样例`
   - 方案设计：`.docs/NBot/02-NBot-方案设计.md` → `6.1（code_approvals、notification_channels）、6.2（approvals/notifications 接口与断线兜底）、7`
4. **关键模块与输入输出契约**：
   - **核心模块/文件清单**：

     | 角色 | 相对路径与模块/类/组件名 | 核心职责与协作对象 |
     | --- | --- | --- |
     | 数据库 Schema 与迁移 | `apps/server/src/db/schema/approvals.ts`、`apps/server/drizzle/0006_code_approvals.sql` | 定义并迁移 `code_approvals`（无过期自动放行字段）与 `notification_channels`（配置加密） |
     | 本地审批阻塞与 Diff 引擎 | `packages/worker/src/approvalGate.ts`、`packages/worker/src/diffBuilder.ts` | 挂起待审批 `Promise`（无 `setTimeout` 自动批准）、生成标准 Unified Diff、断线时强制拒绝全部挂起操作并释放资源 |
     | 审批决议与备用提醒服务 | `apps/server/src/routes/codeApprovals.ts`、`apps/server/src/services/backupNotifier.ts` | `POST /code/approvals/:id/decision`（乐观锁 `WHERE status='pending'`）、`GET/PUT /settings/notifications`、异步发送 ntfy/飞书/企微 Webhook（5s 超时失败仅记 `last_error` 绝不阻塞审批） |

   - **输入 / 输出与持久化关键字段表**：

     | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
     | --- | --- | --- | --- | --- |
     | `WorkerApprovalReq` | `workerReqId` | `string` | 本地 Worker 唯一挂起键 | `6.1` |
     | `WorkerApprovalReq` | `actionType` | `'file_write' \| 'file_delete' \| 'terminal_exec'` | 必填敏感操作类型 | `6.1` |
     | `WorkerApprovalReq` | `targetPath / diffText / commandText` | `string \| null` | 文件操作必带 `targetPath` 与 Unified `diffText`；命令操作必带完整 `commandText` | `6.1` |
     | `ApprovalDecisionReq` | `decision` | `'approve' \| 'reject' \| 'abort'` | 必填；对非 `pending` 记录重复提交返回 `409 ALREADY_RESOLVED` | `6.2` |
     | `ApprovalStatus` | `status` | `'pending' \| 'approved' \| 'rejected' \| 'aborted' \| 'interrupted_offline'` | 永久保持 `pending` 直至人工操作或电脑断线 | `6.1、6.2` |
     | `NotifyChannelReq` | `channelType / endpoint` | `string` | 仅主人可配，`endpoint_enc` 加密落库，不回显明文 | `6.1、6.2` |

5. **改动边界与禁区**：
   - 预计新增/修改：约 11 个文件（`packages/worker` 与 `apps/server`）。
   - 本片禁区：**严禁任何超时自动批准定时器**；未收到 `approve` 前目标磁盘文件字节必须严格零变化；备用通知失败绝不得令审批请求报错或中断。
6. **验收断言与测试接缝**：
   - 观察接缝：headless Worker + 真实临时文件 `demo-repo/README.md` + Mock 备用通知 HTTP 服务集成测试。
   - **前提**临时文件 `README.md` 存在，**操作**① 触发写文件追加 `NBot 验收测试通过`，暂不审批并验证磁盘内容与 `code_approvals.status`；② 分别测试 `approve`（后验证磁盘内容）、`reject`（验证磁盘零改动并反馈助手）、`abort`（验证会话终止）以及等待中主动断开 Worker socket；③ 模拟备用通知 Webhook 返回 500，**预期结果**① 挂起期间磁盘零改动、无任何自动放行；② `approve` 后磁盘准确写入新行且二次提交返 `409`，`reject`/`abort`/断线均零改动并准确更新状态为 `rejected`/`aborted`/`interrupted_offline`；③ Webhook 500 仅写 `last_error`，主审批全流程不受阻塞。
7. **验证命令与证据边界**：
   - `[自动]` `[待核实]` `.` → `npm run typecheck && npm test -- packages/worker/tests/approvalGate.test.ts apps/server/tests/codeApprovals.test.ts` → 通过标准：退出码 `0`。
   - 收尾：贴新鲜输出、回写 2.1 账本并 `slice-auto` 本地提交。

---

### S11 M5 Code 远程工作台：Code 工作台、6 助手状态浮层、10 项带描述工作流下拉与远程审批卡片

1. **交付结果（人话）**：主人可在网页/手机/桌面共用界面看到置顶的「待处理 · Code 审批」与同目录多会话列表、主机在线/离线状态（离线禁用发送但可看历史）、6 大外部助手状态胶囊、展开带通俗简短描述的 10 项内置工作流下拉、零污染与按需接入确认弹窗，以及逐行彩色 Diff 审批卡片与备用提醒通道配置，彻底闭环黄金成功样例 2、4 与失败样例 Code 部分。
2. **范围与依赖**：目录 `apps/web`｜新建表：无｜前置依赖：`S4`、`S10`
3. **必读上下文清单**：
   - 需求说明：`.docs/NBot/01-NBot-需求说明.md` → `3.5、3.6、6 黄金成功样例 2 & 4 & 失败样例`
   - 方案设计：`.docs/NBot/02-NBot-方案设计.md` → `3（页面区域表）、6.2`
   - 交互原型：`.docs/NBot/原型/prototype.html`
4. **关键模块与输入输出契约**：
   - **核心模块/文件清单**：

     | 角色 | 相对路径与模块/组件名 | 核心职责与协作对象 |
     | --- | --- | --- |
     | Code 会话与 6 助手浮层 | `apps/web/src/components/CodeThread.tsx`、`apps/web/src/components/WorkerStatusPopover.tsx` | 展示主力电脑在线/离线态、6 大外部助手就绪/不可用状态切换、同目录 `>=2` 活跃会话并发覆盖横幅、离线禁用发送但允许浏览历史 |
     | 10 项带描述工作流下拉 | `apps/web/src/components/WorkflowSkillDropdown.tsx`、`apps/web/src/components/InjectWorkflowModal.tsx` | 收起仅显短名（默认「自动按工作流分流」），展开列齐 10 项与通俗简短描述，随时切换即生效并在已发消息旁展示技能标签；零污染提示与二次确认接入弹窗 |
     | 远程审批与 Diff 卡片 | `apps/web/src/components/ApprovalDiffCard.tsx`、`apps/web/src/components/NotifyChannelCard.tsx` | 逐行增删高亮 Diff / 完整命令预览、永久等待标签、「批准写入 / 拒绝 / 中止任务」按钮（审批中防双击）、设置页备用通知与内置工作流刷新卡片 |

   - **输入 / 输出与持久化关键字段表**：

     | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
     | --- | --- | --- | --- | --- |
     | `CodeComposerProps` | `workerOnline` | `boolean` | `false` 时禁用发送与语音按钮并展示「主力电脑离线，请先开机连接」 | `3、6.2` |
     | `WorkflowDropdown` | `options` | `WorkflowSkillMeta[10]` | 收起态只显 `shortName`，展开态必显 `shortName + description` | `3.5、6.2` |
     | `ApprovalCardProps` | `approval` | `CodeApprovalDto` | `status==='pending'` 且主机在线时启用三按钮；决议后实时切换状态标签 | `3、6.2` |

5. **改动边界与禁区**：
   - 预计新增/修改：约 12 个文件（仅 `apps/web`）。
   - 本片禁区：严禁向家人角色暴露任何 Code 侧栏分组、组件或设置卡片；离线时严禁产生假发送气泡。
6. **验收断言与测试接缝**：
   - 观察接缝：Vitest + Testing Library 前端交互测试。
   - **前提**主人打开 `demo-repo`（3 活跃会话 + 1 待审批）与 `clean-repo`，**操作**① 展开工作流下拉验证 10 项描述并中途切 `wf-review` 发消息；② 在 `demo-repo` 点「批准写入」与「拒绝」；③ 推送主机离线事件尝试发送，**预期结果**① 展开包含全部 10 项简短描述，发出消息带 `wf-review` 标签；② 并发提示条可见，点击批准/拒绝调用正确决策接口并更新卡片状态；③ 离线时发送按钮禁用且历史改动仍可完整查阅。
7. **验证命令与证据边界**：
   - `[自动]` `[待核实]` `.` → `npm run typecheck && npm test -- apps/web/tests/codeWorkspace.test.tsx && npm run build` → 通过标准：退出码 `0`。
   - 收尾：贴新鲜输出、回写 2.1 账本并 `slice-auto` 本地提交。

---

### S12 M6 备份与三端发布：PostgreSQL 每日加密异地备份/一键恢复、主人告警与 ARM64 部署编排

1. **交付结果（人话）**：后端支持每日定时及手动一键对 PostgreSQL 执行全量导出并经 `AES-256-GCM` 加密上传至异地存储（R2/S3/WebDAV），支持换云主机后解密校验恢复；备份失败仅在主人端展示告警（对家人隐藏），同时交付面向 Oracle Cloud `linux/arm64` 的容器部署编排与脱敏配置模板。
2. **范围与依赖**：目录 `apps/server`、`apps/web`、`deploy/`｜新建表：`backup_configs`、`backup_runs`｜前置依赖：`S3`
3. **必读上下文清单**：
   - 需求说明：`.docs/NBot/01-NBot-需求说明.md` → `3.7、3.8、4（D-09）、5（Q-02）`
   - 方案设计：`.docs/NBot/02-NBot-方案设计.md` → `4、6.1（backup_configs/backup_runs）、6.2（backups 接口）、6.3`
4. **关键模块与输入输出契约**：
   - **核心模块/文件清单**：

     | 角色 | 相对路径与模块/类/组件名 | 核心职责与协作对象 |
     | --- | --- | --- |
     | 数据库 Schema 与迁移 | `apps/server/src/db/schema/backup.ts`、`apps/server/drizzle/0007_backups.sql` | 定义并迁移 `backup_configs`、`backup_runs` |
     | 加密备份与恢复引擎 | `apps/server/src/services/backupService.ts`、`apps/server/src/routes/backups.ts` | 定时调度（默认每日 03:00）、流式 `AES-256-GCM` 加密 + SHA-256 校验上传（S3/R2 与 WebDAV 适配）、手动立即备份与解密校验恢复、失败推送 `backup.failed`（仅主人） |
     | 主人备份管理卡片 | `apps/web/src/components/BackupSettingsCard.tsx` | 配置异地备份目标（密钥脱敏）、显示最近备份时间与大小、「立即备份」「从备份恢复」二次确认、主人首页失败告警条 |
     | Oracle ARM64 部署包 | `deploy/Dockerfile.server`、`deploy/docker-compose.arm64.yml`、`deploy/Caddyfile` | 多架构 `linux/arm64` Node 24 镜像、PostgreSQL 16 官方 ARM64 镜像、Caddy 自动 HTTPS/WSS 反向代理 |

   - **输入 / 输出与持久化关键字段表**：

     | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
     | --- | --- | --- | --- | --- |
     | `BackupConfigReq` | `targetType` | `'s3_r2' \| 'webdav'` | 必填，仅主人可配 | `6.1` |
     | `BackupConfigReq` | `cronExpr / retentionDays` | `string / number` | 默认 `'0 3 * * *'`，`retentionDays` 限 `1..365` | `6.1` |
     | `BackupRunResp` | `status / sizeBytes / sha256Hex / errorDetail` | `string / number` | 失败记录写入 `backup_runs(failed)` 并推主人端告警，绝不推家人端 | `6.1、6.2` |
     | `BackupRestoreReq` | `objectKey / confirmed` | `string / true` | 须先解密并校验 GCM tag + SHA-256，校验失败零覆盖原库 | `6.2` |

5. **改动边界与禁区**：
   - 预计新增/修改：约 12 个文件（`apps/server`、`apps/web`、`deploy/`）。
   - 本片禁区：严禁明文上传任何备份文件；部署文件严禁写死域名以外的真实密钥或 `x86_64` 专属依赖。
6. **验收断言与测试接缝**：
   - 观察接缝：Mock 对象存储集成测试 + 加解密损坏拦截单测 + 前端角色可见性测试。
   - **前提**配置 Mock S3/WebDAV 目标，**操作**① 触发手动备份检查上传载荷；② 篡改密文 1 字节尝试恢复；③ 模拟上传超时失败并检查主人/家人 WS 推送，**预期结果**① 上传字节完全加密且无法检索到任何明文聊天/记忆/密钥，SHA-256 吻合；② 篡改密文解密报错且拒绝恢复；③ 失败时本地数据完整，仅主人端收到 `backup.failed` 告警，家人端零暴露。
7. **验证命令与证据边界**：
   - `[自动]` `[待核实]` `.` → `npm run typecheck && npm test -- apps/server/tests/backupService.test.ts apps/web/tests/backupCard.test.tsx && npm run build` → 通过标准：退出码 `0`。
   - 收尾：贴新鲜输出、回写 2.1 账本并 `slice-auto` 本地提交。

---

### S13 M6 备份与三端发布：Capacitor 7 安卓壳、原生录音/通知桥接与 GitHub Actions 云端签名 APK

1. **交付结果（人话）**：同一套前端代码封装为 Capacitor 7 安卓工程（集成官方 Logo、原生麦克风录音权限与本地通知提醒），配置完备的 GitHub Actions 云端自动编译签名工作流，推送代码或手动触发即可在云端产出可发给主人和家人安装升级的签名 APK（本机零 Android SDK 空间占用）。
2. **范围与依赖**：目录 `apps/mobile`、`.github/workflows/`｜新建表：无｜前置依赖：`S11`、`S12`
3. **必读上下文清单**：
   - 需求说明：`.docs/NBot/01-NBot-需求说明.md` → `2.1（第 2 条）、3.1（第 4 条）、3.2（第 3 条）、3.8`
   - 方案设计：`.docs/NBot/02-NBot-方案设计.md` → `1、6.2（GitHub Actions 流水线）、6.3`
   - 官方资产：`.docs/NBot/原型/nbot-logo.png`
4. **关键模块与输入输出契约**：
   - **核心模块/文件清单**：

     | 角色 | 相对路径与模块/组件名 | 核心职责与协作对象 |
     | --- | --- | --- |
     | Capacitor 工程配置 | `apps/mobile/package.json`、`apps/mobile/capacitor.config.ts`、`apps/mobile/resources/icon.png` | 指向 `apps/web/dist`、配置应用 ID/名称/官方 Logo 图标资源与服务器地址动态切换 |
     | 原生能力桥接层 | `apps/web/src/lib/nativeBridge.ts` | 自动检测 Capacitor 运行环境：安卓端调用原生麦克风录音与本地系统通知（Code 待审批提醒点击直达会话），浏览器端无缝降级 Web API |
     | 云端签名 APK 流水线 | `.github/workflows/android-apk.yml` | `ubuntu-latest` + Node 24 + JDK 21 + Android SDK：构建 `apps/web` → `cap sync android` → 从 GitHub Secrets 解码 keystore 执行 `assembleRelease` 签名 → 上传 APK 构建产物与校验和 |

   - **输入 / 输出与持久化关键字段表**：

     | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
     | --- | --- | --- | --- | --- |
     | `NativeBridge` | `isAndroidNative` | `boolean` | 通过 `Capacitor.isNativePlatform()` 判定 | `6.3` |
     | `NativeBridge` | `recordVoice() / showLocalNotification()` | `Promise` | 安卓未授麦克风权限时返回友好中文提示，不闪退 | `3.8` |
     | `GithubSecrets` | `ANDROID_KEYSTORE_B64 / KEYSTORE_PASS / KEY_ALIAS / KEY_PASS` | `CI Secret` | 仅从 Secrets 注入，流水线日志脱敏，严禁落库入仓 | `6.3` |

5. **改动边界与禁区**：
   - 预计新增/修改：约 10 个文件（`apps/mobile`、`.github/workflows/` 与 `apps/web/src/lib/nativeBridge.ts`）。
   - 本片禁区：严禁在仓库中提交任何 `.jks`/`.keystore` 或真实签名密码；不要求开发机本机安装 Android Studio/SDK。
6. **验收断言与测试接缝**：
   - 观察接缝：配置校验单测 + `nativeBridge` 浏览器/Capacitor 双分支单测 + YAML 静态校验 + GitHub Actions 云端真机构建（人工触发）。
   - **前提**模拟 Capacitor 原生与浏览器双环境，**操作**① 跑 `nativeBridge` 录音权限拒绝与审批通知跳转单测；② 校验 `capacitor.config.ts` 与 `.github/workflows/android-apk.yml` 语法及脱敏扫描，**预期结果**① 权限拒绝返友好中文提示不抛未捕获异常，浏览器降级 Web API；② 流水线无明文凭据且构建步骤完整（真机云端出包交付人工触发一次验证）。
7. **验证命令与证据边界**：
   - `[自动]` `[待核实]` `.` → `npm run typecheck && npm test -- apps/web/tests/nativeBridge.test.ts && npm run build` → 通过标准：退出码 `0`。
   - `[人工]` `[待核实]` GitHub Actions → 手动触发 `.github/workflows/android-apk.yml` → 通过标准：成功产出签名 APK 并可在安卓真机安装登录。
   - 收尾：贴新鲜输出、回写 2.1 账本并 `slice-auto` 本地提交。

---

### S14 M6 备份与三端发布：Tauri 2 轻量桌面端（系统目录授权、托盘常驻与托管本地 Worker）

1. **交付结果（人话）**：主力开发电脑拥有独立的 Tauri 2 轻量桌面应用（复用同一套界面与官方 Logo），提供原生系统文件夹选择器一键授权本地项目目录、系统托盘常驻、自动拉起并保活内嵌的 Node 本地 Worker 连接云端与 6 大外部代码助手。
2. **范围与依赖**：目录 `apps/desktop`｜新建表：无｜前置依赖：`S11`
3. **必读上下文清单**：
   - 需求说明：`.docs/NBot/01-NBot-需求说明.md` → `3.1（第 3 条）、3.5（第 1、3 条）`
   - 方案设计：`.docs/NBot/02-NBot-方案设计.md` → `2、6.3`
   - 项目基线：`.agents/rules/项目基线.md` → `2（Tauri 2 与 Rust 前提）、4`
4. **关键模块与输入输出契约**：
   - **核心模块/文件清单**：

     | 角色 | 相对路径与模块/组件名 | 核心职责与协作对象 |
     | --- | --- | --- |
     | Tauri 2 配置与图标 | `apps/desktop/src-tauri/tauri.conf.json`、`Cargo.toml`、`icons/` | 指向 `apps/web/dist`、配置窗口标题/官方 Logo 图标、注册 `tauri-plugin-dialog` 与系统托盘 |
     | Rust 轻量桥接与边车托管 | `apps/desktop/src-tauri/src/main.rs`、`worker_supervisor.rs` | 启动/重启托管 `packages/worker` Node 进程、暴露 Tauri 命令 `pick_project_directory()` 与 `get_worker_runtime_status()`、关闭窗口最小化到托盘 |
     | 前端桌面桥接 | `apps/web/src/lib/desktopBridge.ts` | 检测 Tauri 环境时调用原生系统目录选择弹窗并自动注册到 `authorized_projects`，网页端平滑隐藏本机弹窗按钮 |

   - **输入 / 输出与持久化关键字段表**：

     | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
     | --- | --- | --- | --- | --- |
     | `TauriCmd: pick_project_directory` | `selectedPath` | `string \| null` | 用户取消返回 `null`；选中后传给后端落入 `authorized_projects` | `6.1、6.3` |
     | `WorkerSupervisor` | `state` | `'starting' \| 'running' \| 'stopped' \| 'error'` | Worker 异常退出自动退避重启并同步桌面端状态栏 | `6.3` |

5. **改动边界与禁区**：
   - 预计新增/修改：约 12 个文件（`apps/desktop` 与 `apps/web/src/lib/desktopBridge.ts`）。
   - 本片禁区：Rust 层严禁重写聊天/记忆/ACP 业务逻辑（全部收口在 TypeScript 层）；若执行阶段本机仍未安装 `rustc`/`cargo`，本片须如实写完代码与前端桥接单测，并在第 5 节登记「待本机安装 Rust 工具链后补跑 `cargo check` / `build:desktop`」，**绝不伪造编译通过日志**。
6. **验收断言与测试接缝**：
   - 观察接缝：`desktopBridge` 前端单测 + Rust 编译检查（需本机 Rust） + 桌面窗口人工点检。
   - **前提**主力电脑运行 Tauri 桌面端，**操作**① 点击「授权本地项目目录」选择 `demo-repo`；② 关闭主窗口观察托盘与 Worker 在线状态，**预期结果**① 弹出系统原生文件夹选择器，确认后自动加入授权清单并同步手机端可见；② 窗口最小化至托盘，本地 Worker 持续保持在线不掉线。
7. **验证命令与证据边界**：
   - `[自动]` `[待核实]` `.` → `npm run typecheck && npm test -- apps/web/tests/desktopBridge.test.ts` → 通过标准：退出码 `0`。
   - `[自动·需授权]` `[待核实]` `apps/desktop` → `cargo check --manifest-path src-tauri/Cargo.toml && npm run build:desktop` → 通过标准：退出码 `0`（依赖本机安装 Rust 与 MSVC 构建工具；未装时诚实登记待验证）。
   - 收尾：贴新鲜输出、回写 2.1 账本并 `slice-auto` 本地提交。

---

## 5. 执行中变更与受阻登记

> **4 态严格枚举（防状态含糊）**：
> - `已拍板(覆盖契约)`：经用户明确确认，执行与审查期**优先覆盖第 4 节旧条款**
> - `待拍板(受阻)`：当前受阻项，须等待用户裁决后才能继续相关切片
> - `仅记录(不改契约)`：纯实现备忘或过程日志，**不得改变任何需求或契约边界**
> - `已废止`：已被后续新决议替代的旧记录

| 日期 | 受影响切片 | 变更或受阻描述 | 覆盖条款与是否需回写 `01`/`02` | 处理状态（4 态选一） |
| --- | --- | --- | --- | --- |
| 2026-12-07 | S0~S14 | 实查本机尚未安装 `psql`/`docker`/`rustc`/`codebuddy`：测试层默认启用嵌入式 PostgreSQL 兼容底座跑通全部 SQL/隔离/契约断言，且将 Tauri 桌面壳放至末片 S14 以避免阻塞前 14 片全自动交付；待本机环境齐备再补跑真库与 Rust 编译实测。 | 不覆盖业务与技术契约，无需回写 `01`/`02` | `仅记录(不改契约)` |
| 2026-12-07 | S9, S12, S13, S14 | 阶段 4 全自动收口待真机/外部环境补测清单：① 本机安装 Rust + MSVC 后执行 `cargo check --manifest-path apps/desktop/src-tauri/Cargo.toml` 与 `npm run build:desktop`；② Oracle ARM64 云主机配置 `.env` 后执行 `docker compose --env-file .env -f deploy/docker-compose.arm64.yml up -d --build` 并实测 PostgreSQL 16 `pg_dump`/`pg_restore` 与真实 R2/S3/WebDAV 备份恢复；③ GitHub 仓库配置 4 项签名 Secrets 后手动触发 `.github/workflows/android-apk.yml` 验证签名 APK 真机安装与原生录音/通知；④ 主力电脑补齐 `codebuddy` 安装授权并对 6 个真实外部代码助手各跑 1 次实测。 | 不覆盖业务与技术契约，无需回写 `01`/`02` | `仅记录(不改契约)` |
