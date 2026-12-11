# 后续优化十项（O1–O10）实现切片计划

> 来源：`.docs/NBot/参考材料/后续优化清单.md` 中 2026-12-11 待处理项；2026-12-11 用户拍板：O1–O10 全自动依次开发，AI 自行审查，完成后在清单底部登记「已处理」。
>
> 执行模式：`auto`（全自动，不停机等人工验收）；Git 策略：`slice-auto`（每片验证通过后本地提交，不 push）。
>
> 说明：清单中已进《待人工测试清单》的 A/B/C/D/F/G 项不在本批次；需要外部账号、多设备或实机验证的验收点由用户后续使用中回归。

## 1. 切片总览与账本

| 编号 | 事项 | 主要落点 | 验收（自动化/可观察） | 状态 |
| --- | --- | --- | --- | --- |
| O1 | Chat 长 Markdown 遮挡弹层层级修复 | `apps/web` ChatThread / CodeThread / 弹层 | 头部弹层在消息区之上；长代码块/表格不遮挡；手机/深色不回归 | 自测通过 |
| O2 | Code 侧栏已归档置底、去掉重复添加入口 | `apps/web` Sidebar / CodeWorkspaceList / App | Code 已归档固定在账号栏上方；只保留方形添加入口；空态入口保留 | 自测通过 |
| O3 | 切换 Agent 先浏览模型、点应用才生效 | `apps/web` AgentModelControl / CodeModelPanel | 未应用前可浏览/试选各 Agent 模型；应用时一次性提交；取消不生效 | 自测通过 |
| O4 | Code 输入框布局收拢 | `apps/web` ComposerBar / CodeThread / CodeDraftSession | 顶行工作区+工作流、底行附件/权限/模型/语音/发送；窄屏不换行不丢发送键 | 自测通过 |
| O5 | 左侧 Agent 列表改图标栏 | `apps/web` AgentModelControl + 资源 | 桌面 48–56px 图标栏、就绪点、tooltip、键盘可达；手机横向图标条 | 自测通过 |
| O6 | 审批卡长内容可读性 | `apps/web` OutsideApprovalCard / ApprovalDiffCard / ApprovalTargetPreview | 长命令/Diff 内部滚动、按钮 sticky、路径折行、超长折叠 | 自测通过 |
| O7 | 模型偏好 revision 上限 | `apps/server` 迁移与 schema | `revision` 升 BIGINT；旧客户端兼容；类型检查/定向测试通过 | 自测通过 |
| O8 | Code 会话时间轴导航 | `apps/web` CodeThread + 新组件 | ≥2 轮显示刻度、悬停预览、点击跳转、滚动高亮；手机隐藏 | 自测通过 |
| O9 | 工具可观测性 S4–S12 | shared / server / worker / web | 工作流三模式、联网三态、能力透视、MCP 白名单+审计 | 自测通过 |
| O10 | 运行中排队完整版 | shared / server / web | Hub 持久队列、幂等、重连对账、取消/排序 | 自测通过 |

## 2. 断点记录

- 2026-12-11：O1–O10 全部实现并通过定向验证；全量 web 278/278，worker/server 关键定向 19/19；全量 node 套件在并行下出现 PGlite WebAssembly 内存不足（环境限制），单独复跑通过。
- 2026-12-11：O9 S10 的真实 MCP 服务配置枚举与 O10 的 Hub 独立后台派活仍依赖真实 Codex/Worker 数据；本轮完成策略/审计/持久化与前端恢复链路，真机使用中按需回修。

## 3. 变更与拍板记录

- 本轮按用户 2026-12-11 指令采用全自动模式；O3 的预览态收藏/隐藏、空目录应用默认模型、跨 Agent 应用不二次确认按清单倾向实现。
- O2 计数为 0 时沿用 Code 现状显示 0；Chat 保持 0 隐藏。
- O9 以现有 `03-NBot-T3Code对齐-实现切片计划.md` S4–S12 契约为准；O10 以清单补注的持久队列/幂等口径为准。
