# NBot 模型能力目录 · S10 真机验收矩阵

- 验收日期：2026-12-10
- 验收机器：Windows，默认 `NBOT_HOME`
- 探测方式：直接调用 Worker 默认运行时 `detect()` + `listCapabilities({ refresh: true })`，不使用假数据；同时核对 Hub/前端测试。
- 结论口径：`通过` = 本机真实返回模型目录；`环境未就绪` = 客户端存在但未登录/未安装/进程失败，必须标注原因；`部分通过` = 只验证到回退路径。

## 一、7 助手实测

| 助手 | 本机版本 | 模型数 | 目录来源 | 档位观察 | 结论 |
| --- | --- | --- | --- | --- | --- |
| Codex | `codex-cli 0.175.0` | 8 | `codex-model-list` | 首批模型返回 `reasoning` + `speed`；0.175.0 无可写 Context 字段，按设计不生成假控件 | 通过 |
| Cursor | `cursor-agent 2026.12.04`；`@cursor/sdk` 未安装/未登录 | 0 | — | SDK 子进程退出 `code=1`，返回 `CURSOR_SDK_UNAVAILABLE` | 环境未就绪 |
| Claude | `claude-agent-acp 0.115.1`；`claude --version 2.1.337` | 9 | `claude-manifest`（清单 v1，14 个模型，MIT） | ACP 模型 + T3 清单 Reasoning/Fast；Opus 5.5 固定 1M 标签；清单版本匹配不标 stale | 通过（本机为网关模型，原生 Opus 4.6 双档 Context 无法在本环境复核） |
| WorkBuddy / CodeBuddy | `codebuddy 2.190.0` | 0 | `acp-session` | ACP 返回 `Authentication required`，未伪造模型 | 环境未就绪（未登录） |
| agy | `1.5.27` | 25 | `acp-session` | 真实 ACP 模型列表；未从 ID 反推档位 | 通过 |
| dsh | `0.2.2-rc.5` | 0 | — | ACP 子进程退出码 1，返回 `ACP 能力探测失败：ACP 子进程已退出（退出码 1）`；SDK 通道默认关闭 | 环境未就绪 |
| OpenCode | `2.4.5` | 44 | `opencode-cli` | `/config/providers` 未返回模型，已回退 `opencode models`；只列 `provider/model` ID，无伪造档位 | 部分通过（CLI 回退；Context 未验证） |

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

1. **Cursor**：安装并登录 `@cursor/sdk`（或 `cursor-agent login`）后复验 Context（272K / 1M）与 Fast（标准 / 快速），确认 SDK 路径能真实透传。
2. **WorkBuddy / CodeBuddy**：登录后复验模型目录、`context_window` 200K/1M、`fast-model` 作为独立模型带 Fast 标签。
3. **dsh**：完成 `dsh --profile acp` 登录/配置后复验模型与档位写回。
4. **Claude（原生账号）**：用户暂无原生 Claude 账号，本轮**暂不验证**；本机为网关模型，Opus 4.6 双档 Context / Fast 待有原生环境再补。
5. **OpenCode**：provider 元数据鉴权配置完成后复验 `limit.context` 展示；当前只确认 CLI 回退只列 ID。
6. **UI 人工点检**：设置页「模型可见性」逐项开关、收藏置顶、排序、跨端同步，以及选择器 3 态/空态/过期提示，建议在桌面与手机端各点一次。
