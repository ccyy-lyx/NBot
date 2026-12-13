# NBot 后续优化全量实施总计划

> 工作区根：`NBot` 仓库根目录（本文相对路径均以此为准）。
> 来源：`.docs/NBot/参考材料/后续优化清单.md` 中尚未处理的条目；已在一期 O1–O10 / 3.17 / 3.18 批次完成的条目不重复立项。
> 目标：把剩余候选全部纳入可追踪批次，按 `wf-clarify → wf-design → wf-plan → wf-execute → wf-review → wf-ship` 推进；纯修护/收尾走 `wf-fix`。
> 人工验收：本轮统一后置，不作为开工阻塞；每批仍必须跑自动化测试并留下新鲜证据。
> Git：按 `slice-auto`，每片自测通过后本地提交；严禁自动 `git push`、合并主干或强推。

---

## 一、执行规则

1. **需求来源**：本文只做总账，不替代单个功能的 01/02/03。每个新功能开工前落对应 `01-<名称>-需求说明.md`、`02-<名称>-方案设计.md`、`03-<名称>-实现切片计划.md`。
2. **通道选择**：
   - 新增功能、数据结构、页面、接口 → 通道二完整六阶段；
   - 纯 Bug、文案、样式、局部收尾 → 通道一 `wf-fix`。
3. **阻塞即停**：缺业务口径、外部账号、平台凭据、真机环境时登记阻塞，不静默降级、不伪造实现。
4. **单批收口**：每批完成后必须通过 `npm run typecheck && npm run lint`，受影响包定向测试全绿，再进入下一批。
5. **人工验收后置**：不因等待手动点检停工；在交付说明中列出待人工复验清单。

---

## 二、批次总览

| 批次 | 主题 | 包含项 | 进入条件 |
| --- | --- | --- | --- |
| **B0** | 收尾与小修 | 工作流旧缓存清理、清单状态回写 | 无 |
| **B1** | Chat 地基 | 长对话压缩 + 中文检索、Chat 费用估算、网页/PDF 读取、Chat 工具箱（MCP/技能包/主人只读） | B0 完成；每项单独 01/02/03 |
| **B2** | Code 可靠性与安全 | Code 子智能体 P1、并行安全、worktree 隔离、原生进程续接、Hub 队列后台派活 | B1 或并行评估；worktree 需先定清理策略 |
| **B3** | Code 审查与协作体验 | Diff 评论、检查点回滚、事件收件箱、运行中纠偏、设备配对、多 Worker | B2 基础能力可用 |
| **B4** | 家庭触达 | 双向 IM、TTS、群任务板/Goal、Chat 一键转 Code、生日/纪念日提醒 | 平台选型与推送凭据就绪 |
| **B5** | 生态与桌面 | 外部 API/MCP 网关、插件/多语言、Office/电脑操作、图片对象缓存等长尾 | B1–B4 收口后按需评估 |

---

## 三、逐项总账

> 状态枚举：`未开始` / `进行中` / `已完成` / `阻塞` / `明确不做`。
> “阻塞”只写真正卡住开工的条件，不把人工验收算作阻塞。

### B0 收尾与小修

| ID | 事项 | 来源 | 状态 | 说明 |
| --- | --- | --- | --- | --- |
| B0-1 | 内置工作流旧缓存目录清理 | 工作流 P1-1/P1-2 | **已完成** | `WorkflowBundleMount.pruneOldVersions`：保留当前版本 + active.json 版本 + 最近 2 份，超出且超过 30 天才删除；新增 `workflowCachePrune.test.ts` 4/4、原挂载测试 3/3 通过。 |
| B0-2 | 清单状态回写 | 后续优化清单 | **已完成** | 文首补状态提示，列出已由 O1–O10 / 3.17 / 3.18 完成的条目，避免重复立项。 |
| B0-3 | 图片内容哈希对象缓存 | 竞品增量 P3 | **暂缓（评估后）** | 当前图片以 data URL 内嵌消息，浏览器已按 URL 复用解码；同图重复出现才需要 Blob 缓存，收益有限且引入生命周期/内存管理风险。等图片改为对象存储或出现真实重复图片性能问题再立项。 |
| B0-4 | 审批 10 分钟定时清扫 | 远程接管 P1 | **明确不做** | 一期口径为「断线即时失效」，不引入定时清扫；如后续改口径再评估。 |

### B1 Chat 地基

| ID | 事项 | 来源 | 状态 | 依赖/下一步 |
| --- | --- | --- | --- | --- |
| B1-1 | 长对话自动压缩 + 中文历史检索 | DS-Bot 第一批 1 | **已完成** | `0035` 迁移、`chat_conversation_summaries`、`chatSummary.ts`；单聊保留 20 条/群聊 24 条原文，摘要失败保留旧摘要；`GET /summary`、`GET /api/v1/chat/search`、检索弹层与摘要折叠条。`chatSummary.test.ts` 5/5、`chatSearchModal.test.tsx` 2/2；提交 `7e42345`。 |
| B1-2 | Chat 费用估算 | DS-Bot 第一批 3 | **已完成** | 新增 `chat_model_prices` 迁移、按调用时间取生效单价、按币种聚合、主人专属价格管理与看板；家人不返回费用。`chatPricing.test.ts` 4/4、`chatCosts.test.ts` 1/1、`chatUsage.test.ts` 4/4、`chatUsageCard.test.tsx` 4/4；四端 typecheck 与变更文件 eslint 通过。 |
| B1-3 | 网页正文 + PDF/图片读取 | DS-Bot 第二批 6 | **部分完成** | 已做消息内 http(s) 链接抓取：SSRF/内网拦截、逐跳重定向校验、1MB/10 秒/2 条限制、HTML 正文与 PDF 文本提取、不可信资料注入；`chatLinkReader.test.ts` 5/5，提交 `4376755`。未做：本地 PDF 附件上传、扫描件 OCR、浏览器 DOM 读取。 |
| B1-4 | Chat 工具箱：MCP + 技能包 + 主人只读本机 | DS-Bot 第一批 2/4 | **已完成**（待人工验收） | 技能包：`0037` 迁移、CRUD、可见性注入、设置页卡片；主人只读本机：Worker `chat.read_file` + `/read <路径>`；MCP：`mcpClient.ts` + `POST /chat/mcp/probe` / `call`（JSON/SSE、会话头）。`chatSkillPacks.test.ts` 1/1、`chatLinkReader.test.ts` 6/6、`mcpClient.test.ts` 3/3，提交 `a43b2b1`、`de70af6`、`9f813d2`。未做：本地 stdio、模型驱动工具循环（S5–S7）。切片计划见 `01/02/03-NBot-Chat工具箱-*`。S4 已完成：`0038` 迁移、`chatMcpServers` 服务/路由、设置页卡片、令牌加密与出站校验；S5 已完成：OpenAI 兼容工具循环、只读工具目录、3 轮/8 次上限、`0039` 审计表与 Chat 工具卡。`chatMcpServers.test.ts` 5/5、`mcpClient.test.ts` 4/4、`chatMcpServerCard.test.tsx` 2/2、`chatToolLoop.test.ts` 9/9、`llmClientTools.test.ts` 5/5、`chatToolCallCard.test.tsx` 4/4；S6 已完成 Anthropic 工具协议；S7 已完成家人共享/群聊过滤/工具卡收口；S8 已完成 04 交付说明、人工验收清单与全量 603/603；真实 MCP/模型/视觉待人工验收，见 `04-NBot-Chat工具箱-交付说明.md`。 |

### B2 Code 可靠性与安全

| ID | 事项 | 来源 | 状态 | 依赖/下一步 |
| --- | --- | --- | --- | --- |
| B2-1 | Code 子智能体 P1：父子会话 + 等待中 + 结果回灌 + 血缘 | Code 子智能体 P1 | **已完成**（待人工验收） | S1 数据模型（`0040`、父子字段、`code_subagent_runs`、`waiting_subagent`）、S2 `SubagentOrchestrator`（只读 3 并行/可写 1 串行、等待、回灌、自动唤醒、级联停止、掉线结算）、S3 nbot-code MCP `delegate_task` 与 Worker 透传、S4 Web 等待中/子任务面板/血缘、S5 重启对账与交付说明均已完成。`subagentOrchestrator.test.ts` 7/7、`codeSubagentMcp.test.ts` 2/2、`codeSubagentPanel.test.tsx` 3/3；全量 145 文件 / 650 用例；typecheck/lint/build 通过。真实 Codex/Claude MCP、双助手子任务、生产迁移、390px 与 `wf-review` 待人工验收，见 `04-NBot-子智能体P1-交付说明.md`。 |
| B2-2 | 并行安全：agy 单登录互踢、写者可见性、安全停止 | 远程接管 P0 | **已完成**（待人工验收） | Worker `agentConcurrency.ts`：agy 单活动轮次，第二个会话收到 `AGENT_BUSY` 安全拒绝（提交 `bcc6099`）。S2 已完成：锁带 `turnId` 防旧轮次误清、15 秒活动心跳、Hub `agent.activity` 聚合与 `code.agent_activity` 广播、Code 会话行 agy 徽标与跨会话提示条；`agentConcurrency.test.ts` 5/5、`codeAgentActivity.test.ts` 2/2、`codeAgentActivity.test.tsx` 1/1。S3 已完成：FIFO 队列（5 条/10 分钟/TTL/去重/同会话替换）、自动推进、排队/满/过期/取消状态、Code 排队徽标与会话提示条；`agentTurnQueue.test.ts` 8/8、`codeAgentActivity.test.tsx` 2/2。S4 已完成：安全停止只影响目标会话、锁归属竞态回归、Hub 45 秒活动心跳 stale 与未知态 UI；`clientAgentQueue.test.ts` 3/3、`agentConcurrency.test.ts` 5/5、`codeAgentActivity.test.ts` 2/2、`codeAgentActivity.test.tsx` 3/3。S5 已完成：04 交付说明、人工验收清单与全量 621/621；真实双 agy/掉线/视觉与 `wf-review` 待人工验收，见 `04-NBot-并行安全-交付说明.md`。 |
| B2-3 | 会话级 Git worktree 隔离 | 远程接管 P0/P1 | **已完成**（待人工验收） | S1 数据模型/创建/cwd/PathGuard；S2 状态与安全清理；S3 合并回基线分支、冲突 abort、合并后自动清理；S4 新建会话勾选、`CodeWorktreePanel`、状态/冲突/合并/清理 UI；S5 04 交付说明与 L 节验收清单。`worktreeManager.test.ts` 4/4、`codeWorktreeSchema.test.ts` 3/3、`codeWorktreePanel.test.tsx` 4/4；全量 148 文件 / 661 用例；typecheck/lint/build 通过。真实 Git 仓库、冲突、Windows 路径、生产迁移与 `wf-review` 待人工验收，见 `04-NBot-GitWorktree隔离-交付说明.md`。 |
| B2-4 | 原生进程所有权恢复与继续会话完整版 | 远程接管 P0/P1 | **已完成**（待人工验收） | S1 进程注册表/启动对账；S2 `0042` 迁移、recovery DTO/路由/事件、Codex 账号哈希与上线恢复对账；S3 Worker 90 秒恢复超时、迟到会话回收、只 resume 不重放、失败摘要与工具未知提示、批量恢复；S4 Web 恢复横幅、确认继续/重试/放弃、WS 状态与消息刷新；S5 04 交付说明、M 节验收清单、发送/队列恢复门禁。`processRegistry.test.ts` 4/4、`nativeRecovery.test.ts` 3/3、`codeRecovery.test.ts` 5/5、`codeRecoveryBanner.test.tsx` 4/4；全量 152 文件 / 679 用例；typecheck/lint/build 通过。真实崩溃/账号/超时/生产迁移与 `wf-review` 待人工验收，见 `04-NBot-原生进程恢复-交付说明.md`。 |
| B2-5 | Hub 侧队列自动派活 | O10 尾巴 | **已完成**（待人工验收） | 新增 `codeSendDispatcher.ts` + `codeTurnContext.ts`：会话行锁 + 原子领取队首、入队/终态/Worker 上线自动推进、90 秒租约与 3 次重试上限、超限取消与系统提示、Worker `code.queue_ack` 提前、前端消费 `code.queue.updated`。`codeSendDispatcher.test.ts` 9/9、`codeSendQueueAck.test.ts` 1/1、`codeSendQueueAutoDispatch.test.ts` 1/1、`codeSendQueue.test.tsx` 7/7；全量 634/634。真实多端/重启/掉线/视觉与 `wf-review` 待人工验收，见 `04-NBot-Hub队列自动派活-交付说明.md`。 |
| B2-6 | 子智能体 P2/P3：子会话交互、reviewer、可写 worktree | Code 子智能体 P2/P3 | **已完成**（待人工验收） | S1 `0043` 迁移/role/verdict/reviewOf、reviewer 强制只读与同根校验；S2 可写子任务自动 worktree/失败回退；S3 子会话直达/追问/queued 延后父结算；S4 GO/NO-GO 解析落库、父会话汇总与卡片徽标；S5 04 交付说明、N 节验收清单。`subagentOrchestrator.test.ts` 11/11、`codeSubagentPanel.test.tsx` 4/4、`codeChildSessionBanner.test.tsx` 2/2；全量 153 文件 / 686 用例；typecheck/lint/build 通过。真实追问/reviewer/子 worktree/生产迁移与 `wf-review` 待人工验收，见 `04-NBot-子智能体P2-交付说明.md`。完整团队编排留给 B5-8。 |

### B3 Code 审查与协作体验

| ID | 事项 | 来源 | 状态 | 依赖/下一步 |
| --- | --- | --- | --- | --- |
| B3-1 | 变更总览 + 行内 Diff 评论 + 版本绑定 | 远程接管 P1 + 竞品增量 | 未开始 | 按会话聚合 diff、评论表、行内容哈希、刷新/换版不串行。 |
| B3-2 | 检查点与回滚 + 配额清理 | 远程接管 P1 | 未开始 | 只快照触碰文件、5 秒保护、refs 清理、大仓库降级。 |
| B3-3 | 「需要你」事件收件箱 | 远程接管 P1 | **部分完成** | 应用内收件箱聚合待审批/待回答/最近中断失败，免打扰与直达会话；`codeAttentionInbox.test.tsx` 2/2，提交 `5569359`。未做独立事件表、去重/聚合/跨端已读与推送。 |
| B3-4 | 运行中纠偏（steer） | 远程接管 P1 + 原生适配器 | 未开始 | Codex/agy 同轮追加、按 Agent 能力矩阵、重复提交幂等。 |
| B3-5 | 设备配对与单设备吊销 | 远程接管 P2 | 未开始 | `user_devices`、一次性配对码、推送 token、单设备吊销。 |
| B3-6 | 多 Worker / 跨机转交 | Code 工作区 + 竞品 P3 | 未开始 | 多机在线、目标校验、分支/工作树一致性、失败保留源端。 |
| B3-7 | Git/PR/CI 闭环：提交、推送、开 PR、等待当前提交、CI 失败回流 | 远程接管 P1 + 竞品增量 P2 | 未开始 | push/PR 必须人工确认；凭据留 Worker；旧提交失败只进历史。 |
| B3-8 | 上下文透视补全：仓库规则文件清单、冲突检测、本次不注入 | 远程接管 P1 | **部分完成** | Worker `code.context_scan` + Hub `GET /sessions/:id/context` + 「本次加载」仓库规则区；`contextFiles.test.ts` 2/2，提交 `409242a`。未做冲突检测、最后读取时间、本次不注入。 |
| B3-9 | Code 用量与订阅额度 | Code 用量与订阅额度 | 未开始 | 只读、低频、凭据不出 Worker；低风险源 agy/OpenCode 先行，Cursor 暂缓。 |
| B3-10 | 手机后台推送与可操作审批（通知 outbox、签名短链、去重/跨端已读） | 远程接管 P0 | 阻塞 | 需 FCM / Web Push 凭据；审批/提问/完成/失败分类，重复点击 409，推送失败不阻塞应用内审批。 |

### B4 家庭触达

| ID | 事项 | 来源 | 状态 | 依赖/下一步 |
| --- | --- | --- | --- | --- |
| B4-1 | 双向 IM（飞书/企微/Telegram 先通一个） | DS-Bot 第二批 5 | 阻塞 | 需先选定首个平台并准备应用凭据。 |
| B4-2 | TTS 回复朗读 | DS-Bot 第二批 8 | **已完成** | 助手消息「朗读/停止」，系统 `speechSynthesis`，长文本按句切分串行、停止取消后续；`messageMetaTts.test.tsx` 2/2，提交 `282ffbf`。云端音色与费用提示未做。 |
| B4-3 | 群共享任务板 / Goal / Bot 间委派 | DS-Bot 第二批 7 | 未开始 | 持久任务、负责人、状态、可见性；与子智能体事件契约复用。 |
| B4-4 | Chat 一键转 Code | 聊天与编程联动 | **已完成** | 主人 Chat 菜单「转交 Code」→ 选工作区 → 编辑带来源内容 → 创建 Code 会话并发送；`chatToCodeModal.test.tsx` 2/2，提交 `c262ae4`。 |
| B4-5 | 生日/纪念日/日程主动提醒 | 家庭管家 | **已完成** | `family_date_reminders` 去重表 + 每日 09:00 群内系统消息；`familyDateReminder.test.ts` 2/2，提交 `38fa1b5`。手机推送仍依赖 B3-10；日程走既有定时发送。 |

### B5 生态与桌面

| ID | 事项 | 来源 | 状态 | 依赖/下一步 |
| --- | --- | --- | --- | --- |
| B5-1 | 外部 API / MCP 网关 | DS-Bot 第三批 9 | 阻塞 | 需先定安全暴露方式与令牌授权模型。 |
| B5-2 | 插件、多语言、角色形象 | DS-Bot 第三批 10 | 未开始 | 先做低风险外观/文案抽取；可执行插件需授权指纹与隔离验证。 |
| B5-3 | Office 与电脑操作 | DS-Bot 第三批 11 | 阻塞 | 需真机/桌面环境与白名单应用范围。 |
| B5-4 | 一个工作区聚合多仓库、统一分叉树 | 历史候选 | 未开始 | 待产品确认后再立项。 |
| B5-5 | Code 任务完成手机系统通知 | 历史候选 | 阻塞 | 依赖 B3-10 推送 outbox 与 B3-5 设备 token。 |
| B5-6 | WorkBuddy/CodeBuddy 后台任务、守护进程 | 原生适配器 | 后置 | 出现真实后台任务场景再评估 `codebuddy --serve`。 |
| B5-7 | 更完整原生操作界面 | 原生适配器 | 后置 | 快照回退、团队控制按需评估。 |
| B5-8 | Code 多助手自动串联流水线 / Agent 团队编排 | Code 工作区 + 远程接管 P2 | 未开始 | 依赖 B2-1/B2-3；与 B2-6 合并评估。 |
| B5-9 | Code 原生常用操作接通：Codex review、agy 命令/技能、CodeBuddy 团队记录 | 原生适配器下一批 | 未开始 | 按各助手原生通道独立排期，验收覆盖界面触发、原生执行与结果回读。 |
| B5-10 | Provider 实例管理 + 设置页「Agent 管理」+ 账号手动切换 | Code 工作区 + 竞品 | 阻塞 | 需真实账号/CLI 与真机验证；凭据只留 Worker，不上 Hub。 |

---

## 四、本轮执行记录

| 日期 | 批次 | 事项 | 证据 | 状态 |
| --- | --- | --- | --- | --- |
| 2026-12-11 | B0-1 | 工作流旧缓存清理 | `npx vitest run packages/worker/tests/workflowCachePrune.test.ts packages/worker/tests/workflowBundleMount.test.ts` → 7/7 | 已完成 |
| 2026-12-11 | B0-2 | 清单状态回写 | `后续优化清单.md` 文首状态提示 | 已完成 |
| 2026-12-11 | B1-2 | Chat 费用估算 | 迁移 `0034`、价格 API、用量费用聚合、设置页看板；`chatPricing` 4/4、`chatCosts` 1/1、`chatUsage` 4/4、`chatUsageCard` 4/4；四端 typecheck + 变更文件 eslint 通过 | 已完成 |
| 2026-12-11 | B0-2 | 全量复查与总账补录 | 源清单逐节核对；补入 B2-6 / B3-7～B3-10 / B5-8～B5-10；修正版本上限、Chat 费用估算等过期状态；仅人工验收项不计入未处理 | 已完成 |
| 2026-12-11 | B1-1 | 长对话压缩 + 中文检索 | `chatSummary.test.ts` 5/5、`chatSearchModal.test.tsx` 2/2；server/web typecheck + eslint 通过 | 已完成 |
| 2026-12-11 | B1-3 | 网页/PDF 链接读取 | `chatLinkReader.test.ts` 5/5；SSRF/重定向/大小/超时限制；server typecheck + eslint 通过 | 部分完成 |
| 2026-12-11 | B4-2 | 系统 TTS | `messageMetaTts.test.tsx` 2/2；web typecheck + eslint 通过 | 已完成 |
| 2026-12-11 | B4-4 | Chat 转 Code | `chatToCodeModal.test.tsx` 2/2；web typecheck + eslint 通过 | 已完成 |
| 2026-12-11 | B4-5 | 生日/纪念日提醒 | `familyDateReminder.test.ts` 2/2；server typecheck + eslint 通过 | 已完成 |
| 2026-12-12 | B3-8 | 仓库规则清单 | `contextFiles.test.ts` 2/2；worker/server/web typecheck + eslint 通过 | 部分完成 |
| 2026-12-12 | B3-3 | 应用内事件收件箱 | `codeAttentionInbox.test.tsx` 2/2；web typecheck + eslint 通过 | 部分完成 |
| 2026-12-12 | B1-4 | Chat 技能包 | `chatSkillPacks.test.ts` 1/1；shared/server/web typecheck + eslint 通过 | 部分完成 |
| 2026-12-12 | B1-4 | 主人只读本机文件 | `chatLinkReader.test.ts` 6/6；worker/server typecheck + eslint 通过 | 部分完成 |
| 2026-12-12 | B1-4 | MCP HTTP 客户端 | `mcpClient.test.ts` 3/3；shared/server typecheck + eslint 通过 | 部分完成 |
| 2026-12-12 | B2-2 | agy 单活动轮次 | `agentConcurrency.test.ts` 3/3；worker typecheck + eslint 通过 | 部分完成 |
| 2026-12-12 | B2-2 S2 | 锁归属 + 心跳 + Code 可见性 | `AgentTurnLock`/turnId；`agent.activity` + `code.agent_activity` + 快照接口 + Code 徽标；`agentConcurrency.test.ts` 5/5、`codeAgentActivity.test.ts` 2/2、`codeAgentActivity.test.tsx` 1/1；全量 608/608；typecheck/eslint 通过 | 已完成 |
| 2026-12-12 | B2-2 S3 | agy FIFO 等待队列 + 自动推进 | `agentTurnQueue.ts`；队列 5 条/10 分钟/TTL/去重/同会话替换；`AGENT_QUEUED` / `AGENT_STARTED` / `AGENT_QUEUE_FULL` / `AGENT_QUEUE_EXPIRED` / `AGENT_QUEUE_CANCELLED`；Code 排队徽标与会话提示条；`agentTurnQueue.test.ts` 8/8、`codeAgentActivity.test.tsx` 2/2；全量 617/617；typecheck/eslint 通过 | 已完成 |
| 2026-12-12 | B2-2 S4 | 安全停止 + 竞态回归 + 状态恢复 | `abortSessionRun` 只停目标会话；锁由 finally 释放并推进队列；Hub 45 秒 stale 与未知态 UI；`clientAgentQueue.test.ts` 3/3、`agentConcurrency.test.ts` 5/5、`codeAgentActivity.test.ts` 2/2、`codeAgentActivity.test.tsx` 3/3；全量 621/621；typecheck/eslint 通过 | 已完成 |
| 2026-12-12 | B2-2 S5 | 交付说明与人工验收清单 | 新增 `04-NBot-并行安全-交付说明.md`、`待人工测试清单.md` I 节；全量 621/621；typecheck/lint/build 通过 | 待人工验收 |
| 2026-12-12 | B2-5 S1–S3 | Hub 队列自动派活 | `codeSendDispatcher.ts`、`codeTurnContext.ts`；会话行锁 + 原子领取、入队/终态/上线自动推进、90 秒租约/3 次上限/取消提示、Worker ack 提前、前端 `code.queue.updated`；`codeSendDispatcher.test.ts` 9/9、`codeSendQueueAck.test.ts` 1/1、`codeSendQueueAutoDispatch.test.ts` 1/1、`codeSendQueue.test.tsx` 7/7；全量 634/634；typecheck/lint/build 通过 | 已完成 |
| 2026-12-12 | B2-5 S4 | 交付说明与人工验收清单 | 新增 `04-NBot-Hub队列自动派活-交付说明.md`、`待人工测试清单.md` J 节；全量 634/634；typecheck/lint/build 通过 | 待人工验收 |
| 2026-12-12 | B2-1 S1 | 子智能体数据模型 | `0040_code_subagents.sql`、`code_sessions` 父子字段、`code_subagent_runs`、`waiting_subagent`、主列表过滤；`codeSubagentSchema.test.ts` 1/1；typecheck/eslint 通过 | 已完成 |
| 2026-12-12 | B2-1 S2 | 子智能体编排核心 | `SubagentOrchestrator`、subagents/lineage 接口、父/子终态编排、级联停止、掉线结算；`subagentOrchestrator.test.ts` 6/6；server 57 文件 / 161 用例；typecheck/eslint 通过 | 已完成 |
| 2026-12-12 | B2-1 S3 | MCP `delegate_task` 与 Worker 注入 | `codeMcp.ts`、`subagentToken.ts`、`mcpServers` 下发、Worker 相对 URL 补全；`codeSubagentMcp.test.ts` 2/2、`mcpServers.test.ts` 2/2；typecheck/eslint 通过 | 已完成 |
| 2026-12-12 | B2-1 S4 | Web 等待中与子任务面板 | 等待中徽标/提示条、`CodeSubagentPanel`、停止/进入子会话、`code.subagent.*` 事件刷新；`codeSubagentPanel.test.tsx` 3/3、`codeAgentActivity.test.tsx` 4/4；web 59 文件 / 319 用例；typecheck/eslint 通过 | 已完成 |
| 2026-12-12 | B2-1 S5 | 重启对账与交付 | `reconcile`（queued 补派、running 无快照中断、终态唤醒）、04 交付说明、待测清单 K 节；全量 145 文件 / 650 用例；typecheck/lint/build 通过 | 待人工验收 |
| 2026-12-12 | B1-4 / B2-2 | 补 01/02/03 切片计划 | 新增 `01/02/03-NBot-Chat工具箱-*` 与 `01/02/03-NBot-并行安全-*`；只写文档，不改业务代码 | 已完成 |
| 2026-12-12 | B1-4 S4 | MCP 服务器持久化 + 设置页 | `0038` 迁移、`chatMcpServers.ts`、`chatMcpServers` 路由、`ChatMcpServerCard`；`chatMcpServers.test.ts` 5/5、`mcpClient.test.ts` 4/4、`chatMcpServerCard.test.tsx` 2/2；全量 585/585；typecheck/eslint 通过 | 已完成 |
| 2026-12-12 | B1-4 S5 | OpenAI 工具循环 + 审计 + 工具卡 | `0039` 迁移、`chatToolLoop.ts`、LLM 工具协议、`ChatToolCallCard`；`chatToolLoop.test.ts` 6/6、`llmClientTools.test.ts` 3/3、`chatToolCallCard.test.tsx` 3/3；全量 597/597；typecheck/eslint 通过 | 已完成 |
| 2026-12-12 | B1-4 S6 | Anthropic 工具协议 parity | `tools` / `tool_choice` / `tool_use` / `tool_result` 映射；`llmClientTools.test.ts` 5/5；全量 599/599；typecheck/eslint 通过 | 已完成 |
| 2026-12-12 | B1-4 S7 | 家人/群聊可见性收口 | 家人共享只读工具、群聊仅共享工具、群聊工具循环与工具卡；`chatToolLoop.test.ts` 9/9、`chatToolCallCard.test.tsx` 4/4；全量 603/603；typecheck/eslint 通过 | 已完成 |
| 2026-12-12 | B1-4 S8 | 交付说明与人工验收清单 | 新增 `04-NBot-Chat工具箱-交付说明.md`、`待人工测试清单.md` H 节；全量 603/603；typecheck/lint/build 通过 | 待人工验收 |

---

## 五、待人工验收（不阻塞后续批次，不计入未处理）

> 按 2026-12-11 用户口径：仅需人工/真机操作验证的条目不再计入「未处理」；实现与自动化证据以各批 03/04 文档为准。

- 工作流缓存清理的真实 `%NBOT_HOME%` 目录与 Windows 文件占用场景。
- P1-2 真实 GitHub 成功链路、P2 清单式升级。
- 3.17 的 26 个切片、3.18 S34 的 390px / 深色 / 真机点检。
- 原生 Claude 账号与真实扫描件 OCR 环境。
- B1-4 Chat 工具箱：真实远程 MCP 探测/调用、真实 OpenAI/Anthropic 工具调用、家人/群聊权限、390px 与深色模式、生产库 `0037`–`0039` 迁移、`wf-review` 双轴审查。
- B2-2 并行安全：真实双 agy 会话排队/自动开始/停止排队项/停止活动项、Worker 掉线与重连、45 秒状态未知、390px 与深色模式、`wf-review` 双轴审查。
- B2-5 Hub 队列自动派活：真实多端并发、关闭前端推进、Hub 重启恢复、Worker 暂停/回执丢失、重试耗尽取消提示、390px 与深色模式、`wf-review` 双轴审查。

---

## 六、下一步

1. **B1-4 收尾**：功能与文档已完成；按 `04-NBot-Chat工具箱-交付说明.md` 第 3/10 节做真实 MCP、真实模型、家人/群聊与视觉人工点检，并运行 `wf-review`；通过后再标「已验收」。
2. **B1-3 收尾**：本地 PDF 附件上传、扫描件 OCR、浏览器 DOM 读取。
3. **B2 可靠性**：B2-1 子智能体 P1 → B2-2（功能与文档已完成；按 `04-NBot-并行安全-交付说明.md` 做真实双 agy/掉线/视觉点检并运行 `wf-review`）→ B2-3 worktree → B2-4 原生续接 → B2-5（功能与文档已完成；按 `04-NBot-Hub队列自动派活-交付说明.md` 做真实多端/重启/掉线/视觉点检与 `wf-review`）；B2-6 子智能体 P2/P3 随后。
4. **B3 审查协作**：B3-1 Diff 评论 → B3-2 检查点 → B3-3 收件箱 → B3-4 纠偏 → B3-7 Git/PR/CI → B3-8 上下文透视 → B3-9 订阅额度 → B3-6 多 Worker；B3-10 推送待凭据。
5. **B4 家庭触达**：B4-3 群任务板；其余已完成。
6. **B5 长尾**：B5-2 低风险外观/多语言 → B5-8 多助手串联 → B5-9 原生常用操作；B5-4 待产品确认。
7. 阻塞项 B4-1、B5-1、B5-3、B5-10 等外部条件就绪再开；B0-3/B0-4/B5-6/B5-7 保持暂缓/不做/后置。
