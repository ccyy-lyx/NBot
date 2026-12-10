# NBot 模型能力目录 · S10 真机验收矩阵

- 验收日期：2026-12-10
- 验收机器：Windows，默认 `NBOT_HOME`
- 探测方式：直接调用 Worker 默认运行时 `detect()` + `listCapabilities({ refresh: true })`，不使用假数据；同时核对 Hub/前端测试。
- 结论口径：`通过` = 本机真实返回模型目录；`环境未就绪` = 客户端存在但未登录/未安装/进程失败，必须标注原因；`部分通过` = 只验证到回退路径。

## 一、7 助手实测

| 助手 | 本机版本 | 模型数 | 目录来源 | 档位观察 | 结论 |
| --- | --- | --- | --- | --- | --- |
| Codex | `codex-cli 0.175.0` | 8 | `codex-model-list` | 首批模型返回 `reasoning`（low/medium/high/xhigh/max/ultra）+ `speed`（standard/priority）；0.175.0 无可写 Context 字段，按设计不生成假控件 | 通过 |
| Cursor | `cursor-agent 2026.12.04`；`@cursor/sdk 1.5.6`；SDK 已登录 | 59 | `cursor-sdk` | `gpt-6.2-sol` 等模型真实返回 Context `272k / 1m`、Reasoning 多档、Fast `false/true`（UI 映射标准/快速）；`grok-4.7` 为 `256k / 500k`，按 provider 原样展示 | 通过 |
| Claude | `claude-agent-acp 0.115.1`；`claude --version 2.1.337` | 9 | `claude-manifest`（清单 v1，14 个模型，MIT） | ACP 模型 + T3 清单 Reasoning/Fast；Opus 5.5 固定 1M 标签；清单版本匹配不标 stale | 通过（本机为网关模型，原生 Opus 4.6 双档 Context 无法在本环境复核） |
| WorkBuddy / CodeBuddy | `codebuddy 2.190.0`，已登录 | 17 | `acp-session` | `thought_level`（high/enabled）等原生选项；当前模型未声明 `context_window`，按“声明才显示”不伪造；`fast-model` 独立模型会带 Fast 标签 | 通过（按声明显示） |
| agy | `1.5.27` | 25 | `acp-session` | 真实 ACP 模型列表；未从 ID 反推档位 | 通过 |
| dsh | `0.2.2-rc.5` | 11 | `acp-session` | `reasoning_effort`（off/low/high/max）；修复 Windows `.cmd` 路径空格与 `DSH_HOME` 后 ACP 可握手；原生模式/提问仍按 automation-only 标记不可用 | 通过（声明档位） |
| OpenCode | `2.4.5`，已登录 OpenCode Go | 44 | `opencode-cli`（`opencode api /api/model` 回退） | HTTP `/config/providers` 返回 401，回退 `opencode api GET /api/model` 读取真实 `limit.context`（如 1M / 262K）并显示为只读 Context；模型 ID 与 `opencode models` 一致 | 通过（CLI API 回退） |

## 二、Claude 清单手动更新实测

- 命令：Worker `refreshClaudeManifest()` 拉取 T3 Code `model-manifest.json`。
- 结果：`version=1`、`updatedAt=2026-12-06T09:00:00Z`、14 个 Claude 模型、`license=MIT`。
- 写入：`NBOT_HOME/claude/modelManifest.json`；失败时保留内置快照并返回原因。

## 三、自动化证据（同一提交树）

- Worker：`90/90` 通过（含 `acpRuntime.test.ts 14/14`、`claudeManifest.test.ts 7/7`、`opencodeServerRuntime.test.ts 14/14`、`cursorSdkRuntime.test.ts 10/10`）。
- Server：`33/33` 通过（含偏好 GET/PUT、能力响应注入 hidden/favorite/order、过期 revision 409）。
- Web：`102/102` 通过（含 `codeModelPicker.test.tsx 8/8`，覆盖隐藏过滤与收藏置顶）。
- `npm run typecheck`（shared/worker/server/web）、`npm run lint`、`npm run build` 全部通过。

## 四、仍需人工/环境补齐

1. **Cursor**：已通过（SDK 59 模型；GPT-6.2 Sol 等返回 272K/1M 与 Fast）。后续可补一条真实会话发送验证。
2. **WorkBuddy / CodeBuddy**：已登录并列出 17 个模型；当前模型未声明 `context_window`，后续在声明多档上下文的模型上复验 200K/1M 与写回。
3. **dsh**：已修复并通过（11 个模型，`reasoning_effort` 可选 off/low/high/max）；原生模式/提问仍按 automation-only 不可用。
4. **Claude（原生账号）**：用户暂无原生 Claude 账号，本轮**暂不验证**；本机为网关模型，Opus 4.6 双档 Context / Fast 待有原生环境再补。
5. **OpenCode**：已登录 OpenCode Go；HTTP provider 元数据返回 401，已回退 `opencode api /api/model`，真实 Context（1M / 262K 等）已能显示；若后续修复 HTTP 鉴权可再验证 server 直连路径。
6. **UI 人工点检**：设置页「模型可见性」逐项开关、收藏置顶、排序、跨端同步，以及选择器 3 态/空态/过期提示，建议在桌面与手机端各点一次。**2026-12-10 用户整体确认通过**；该轮截图主要覆盖 Code 消息与 Chat 群聊，设置页/跨端未单独留存截图，按用户确认计入，后续如发现异常按 `wf-fix` 回修。
