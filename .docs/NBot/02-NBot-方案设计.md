# NBot 方案设计

> 本文档为阶段 2（`wf-design`）产物，依据唯一需求事实源：`.docs/NBot/01-NBot-需求说明.md`
> **工作区根**：`NBot` 仓库根目录（正文相对路径均以此目录为基准）。
> **阅读说明**：前半截（第 1~4 章）全部用大白话写给人确认；后半截（第 5~7 章）供开发与审查 AI 对齐用，非技术人员可跳过。**若前后两截含义冲突，以前半截人话内容为准并停机确认。**
> **2026-12-09 M9 增补**：外部助手新增 **OpenCode**（第 7 个，走 `opencode acp`）；Code 权限改为分级模型（完全访问 / 需审批 / 只读；工作区外本次/总是/不允许；规则按工作区隔离）。本文中「6 大」「永久逐次审批」为历史口径，以 `01` §3.6/§3.9 与 `02-NBot-M9-Code工作区改版-方案设计.md` 为准。
> **2026-12-09 M9 增补**：外部代码助手新增 **OpenCode**（第 7 个，本机 `opencode acp`）；权限模型升级为分级权限（完全访问 / 需审批 / 只读，工作区外本次 / 总是 / 不允许），详见 `.docs/NBot/02-NBot-M9-Code工作区改版-方案设计.md`。本文中「6 大 / 6 助手」计数为历史版本口径，以 M9 文档与 `01` 为准。

---

## 第一部分：通俗方案说明（用户必读确认区）

### 1. 一句话看懂怎么实现

- **整体思路**：
  1. **云端 24 小时中枢**：在你的 Oracle 免费 `ARM64`（低功耗云服务器处理器架构）云主机上运行 NBot 云端服务，并用独立的 `PostgreSQL`（大型关系型数据库）统一存下账号、聊天记录、助手人设、三层长期记忆与开发会话；每天自动把全库数据加密备份到异地存储，换云主机也能一键还原。
  2. **一套界面通吃三端**：用同一套网页界面代码同时服务**网页端**、**Tauri 轻量桌面端**（安装包小、占内存低）和**安卓手机端**（由 `GitHub Actions`（云端自动构建服务）自动打包签名安装包，不占本机空间），所有消息、记忆改动和代码审批状态通过长连接在三端实时互通。
  3. **主力电脑反向连云端**：主力开发电脑打开桌面端后，内嵌的本地代理会自动向外连接云端中枢（家里或公司网络无需公网地址或额外穿透），在严格限定「已授权本地目录」的前提下，通过统一的 `ACP`（多个代码助手通用的标准对讲协议）驱动本机 6 大外部代码助手（Codex、Claude Code、Cursor、WorkBuddy、agy、dsh）。
  4. **三道安全护栏全程兜底**：AI 对话层由云端强隔离（家庭群绝不读取任何人的个人私密记忆）；群聊协作靠最大轮数、沉默跳过与人类一键打断防失控烧钱；Code 写文件/跑命令在主力电脑端强制暂停、永久等待主人远程审批，且内置 `coding_flow` 默认零污染目标项目。
- **与既有系统的关系**：从 0 到 1 新建独立单仓项目；外部同级目录 `../AICodingWorkFlow/coding_flow` 严格作为**只读参考源**供一键单向刷新内置副本，绝不反向修改。
- **本期范围与非目标**：完整业务范围、角色权限与本期明确不做项严格遵循 `.docs/NBot/01-NBot-需求说明.md` 第 2 节，本文不重抄。

---

### 2. 技术路线与选型决定

本项目属于从 0 到 1 新建且涉及三端与 6 大外部助手协同，已于阶段 2 选型门禁完成对比拍板，并已自动建档写入 `.agents/rules/项目基线.md`。

| 决策主题 | 候选方案对比（打开方式 / 成本 / 局限 / 退出成本） | 最终选定与理由 |
| --- | --- | --- |
| **整体技术栈与三端架构** | **方案 A**：全栈 TypeScript + Node 后端 + SQLite 单文件库 + Electron 桌面 + Capacitor 安卓（成本最低、单文件备份最简，但桌面安装包约 100MB、内存偏高）；<br>**方案 B**：全栈 TypeScript + Node 后端 + **PostgreSQL 16** 数据库 + **Tauri 2** 轻量桌面端（内嵌 Node 本地代理）+ **Capacitor 7** 云端打包安卓 APK（桌面端轻巧、数据库扩展性强，但开工前本机需补装 Rust 构建工具与 PostgreSQL、维护双运行时桥接）；<br>**方案 C**：Go 后端 + React 网页 + Flutter 纯原生安卓 + 电脑后台代理（手机纯原生手感最好，但要维护 3 套语言与 2 套界面，首版工期拉长且退出成本高） | **已拍板：方案 B**（用户明确选定）。看重 Tauri 轻量桌面体验与 PostgreSQL 成熟可靠的数据承载能力，并接受补装本机 Rust 工具链与维护独立数据库进程的成本。 |
| **协作存档与默认开发模式** | ① `checkpoint + step`；② `manual + step`；③ `slice-auto + auto` | **已拍板：`slice-auto + auto`**（写入 `.agents/rules/项目基线.md`）：阶段 3 切片确认后，阶段 4 采用全自动开发与内部自审自修，每个子切片自测脱敏通过自动打本地存档，严禁自动远端推送。 |
| **视觉风格与品牌标识** | ① 初始风格板 3 套方案；② 用户提供 19 张参考图（极简纯白画布 + 淡灰侧栏 + 炭黑主控件 + 彩色机甲灵偶头像 + 悬浮胶囊）+ 官方 Logo | **已拍板：参考图极简灵偶风 + 手动切换深浅色 + 官方 Logo**（归档于 `.docs/NBot/原型/nbot-logo.png`），经交互原型确认通过。 |

---

### 3. 界面原型 / 使用效果演示

- **视觉参考与资产归档**：
  - 初期风格对照板：`.docs/NBot/原型/style-options.html`
  - 官方软件 Logo：`.docs/NBot/原型/nbot-logo.png`（后续开发直接复用）
- **已确认的可交互三态原型**：`.docs/NBot/原型/prototype.html`（零外部依赖单文件，双击浏览器离线可开；顶部演示控制条支持一键切换「正常态 / 无数据空态 / 报错与无权态」「主人 / 家人视角」「桌面 / 390px 手机画框」，已填充 `01` 第 6 节全部黄金验收样例数据并获用户确认）
- **已确认视觉要点**：浅色默认采用极简纯白主画布（`#FFFFFF`）+ 淡冷灰会话栏（`#F7F7F8`）+ 炭黑主按钮与用户气泡（`#18181B`）+ 彩色有机「机甲灵偶」助手头像与群聊三灵偶叠放头像 + 顶部居中悬浮胶囊与底部悬浮药丸输入条；左上角支持一键切换精致深色主题（`#0C0C0E` / `#131316`）。

#### 页面区域与核心交互一览

| 页面 / 视图 | 用户能在这里看到什么、点什么 | 正常态 / 空态 / 报错或无权态怎么表现 | 尚属临时假设的标注 |
| --- | --- | --- | --- |
| **左侧会话栏（桌面） / 手机首页列表** | 顶栏显示 NBot 官方 Logo 与通知、新建群聊、深浅色圆钮；会话按「待处理 · Code 审批」「进行中 · 协作与多会话」「家庭群与助手」分组；底部为个人头像与「记忆与中枢设置」入口。手机端点击条目进入对话，点左上返回键回到列表。 | **正常态**：主人见全部会话，待审批项置顶橙色提示；家人仅见开放助手与家庭群，彻底隐藏 Code 与仅主人助手。<br>**空态**：新家人扫码加入后显示欢迎与一键发起首条对话引导，不造假历史。<br>**报错/无权态**：被移除成员设备立刻退回失效提示；主机离线在顶栏清晰标注。 | 假设：手机端采用「列表页 ↔ 对话页」全屏切换，桌面端采用左右分栏。 |
| **Chat 管家对话区（单聊 & 3 模式群聊）** | 顶部居中悬浮会话胶囊 + 模式/进度胶囊（点击可下拉切模式 A/B/C、查看接力轮次或一键停止清空队列）；消息流含 `@助手` 彩色提及、AI 回复与下方记忆写入轻提示（直接点修改/删除）；底部悬浮输入条带 `+`、语音按住说话按钮（转文字先填入输入框供核对）与发送按钮。 | **正常态**：单人专属群切 B/C 直接触发；多人家庭群闲聊保持静默，仅 `@主控` 或点「发起讨论」启动；到达上限自动停手。<br>**空态**：展示友好破冰提示，空消息禁发。<br>**报错态**：语音或模型故障保留输入框原有文字；家人仅见通俗人话提示（如「语音转文字暂时不可用，请直接打字发送」），主人见具体排错原因。 | 假设：新建群默认模式 A；模式 B/C 默认 5/6 轮（仅主人可调 2~15 轮）；录音 `<1` 秒轻提示「未听清，请重试」。 |
| **Code 工作台对话与审批区（仅主人）** | 顶部悬浮胶囊显示项目目录、当前外部代码助手及 6 大助手实时就绪状态；同目录活跃会话 `≥2` 时顶部醒目提示并发覆盖风险；审批卡片展示逐行代码 `Diff`（修改前后对比）与「批准写入 / 拒绝 / 中止任务」；输入框左侧内置「工作流技能」下拉（收起显短名，展开列齐 10 项及每项简短描述，默认「自动按工作流分流」）；支持「将工作流接入当前项目」二次确认弹窗。 | **正常态**：6 助手齐备可切，同目录多会话互不阻塞；未点批准前本地文件零改动；切换下拉项后下一条消息即刻生效且不往目标仓库写文件。<br>**空态**：未授权本地目录时引导主人回桌面端选择首个项目目录。<br>**报错/无权态**：主力电脑离线禁用发送按钮并提示离线（仍可看历史）；个别外部助手未登录标红不影响其余助手；家人直访网址直接拦截提示「无访问权限」。 | 假设：已配备用外部提醒通道时，待审批卡片同步推送一份摘要提醒但不阻塞应用内审批。 |
| **三层记忆与中枢设置页（分组白卡片）** | 极简白色分组卡片：三层长期记忆管理（个人私密 / 家庭共享 / 助手专属，增改删实时生效）；主人额外可见主力电脑与 6 助手诊断、分层模型源与免费语音配置（密钥始终脱敏）、家庭成员邀请码与移除弹窗（二选一：保留归档 / 永久清空）、内置 `coding_flow` 一键刷新、PostgreSQL 每日加密备份与恢复。 | **正常态**：主人可全局查看纠偏三层记忆；家人仅见本人私密 + 家庭共享记忆与深浅色切换。<br>**空态**：无记忆时展示自然说明与手动新增入口。<br>**报错态**：异地备份失败在主人页顶部展示告警与立即重试按钮（对家人完全隐藏）。 | 无（业务口径均已在 `01` 拍板）。 |

#### 核心业务流程图

**1. 三端互通、Chat 多模式防烧钱协作与三层记忆隔离流程**

```mermaid
flowchart LR
    U["主人或家人（网页 / 桌面 / 安卓）"] --> V{"语音还是打字？"}
    V -- "按住说话" --> ASR["调免费语音转文字接口"]
    ASR -- "失败或不足1秒" --> F1["保留原输入并人话轻提示"]
    ASR -- "成功" --> EDIT["先填入输入框，人工确认后点击发送"]
    V -- "打字" --> SEND["点击发送（幂等防双击）"]
    EDIT --> SEND
    SEND --> AUTH{"校验登录与角色权限"}
    AUTH -- "已被移除或越权" --> DENY["立刻下线或提示无访问权限"]
    AUTH -- "通过" --> ROUTE{"单聊还是群聊？"}
    ROUTE -- "单聊" --> MEM1["加载：本人私密 + 家庭共享 + 当前助手记忆"]
    ROUTE -- "多人/单人群聊" --> GATE{"检查模式 A/B/C 与触发条件"}
    GATE -- "多人闲聊未触发" --> SILENT["全部助手保持静默"]
    GATE -- "命中触发" --> MEM2["严格隔离：仅加载家庭共享 + 公开档案 + 助手记忆（绝不读任何私密记忆）"]
    MEM1 --> LLM["串行调用助手模型（支持随时点停止清空队列）"]
    MEM2 --> LLM
    LLM --> BRAKE{"沉默跳过 / 达轮数上限？"}
    BRAKE -- "达到上限或完成" --> STOP["汇总收口并强制停手"]
    LLM --> SYNC["三端实时同步回复 + 后台静默提炼记忆并弹轻提示"]
```

**2. Code 远程派活、内置工作流零污染与敏感操作永久审批流程**

```mermaid
sequenceDiagram
    participant M as "主人（手机 / 网页 / 桌面）"
    participant H as "云端中枢 Hub（Oracle ARM64）"
    participant W as "主力电脑 Tauri 桌面端 + 本地 Worker"
    participant A as "6 大外部代码助手（ACP / CLI）"
    participant N as "可选备用通知通道"

    W->>H: "主动反向长连 + 心跳上报（在线状态、授权目录、6 助手就绪）"
    M->>H: "选目录 + 外部助手 + 工作流下拉项（默认自动分流）并发送指令"
    alt "主力电脑离线"
        H-->>M: "拦截发送，提示主力电脑离线（不排队，可查历史）"
    else "主力电脑在线"
        H->>W: "下发任务 + 内置 coding_flow 统一指令（零写目标目录）"
        W->>A: "经对应适配器驱动助手（优先尊重项目自有基线）"
        A-->>W: "请求写/删文件或执行命令"
        W->>W: "强制暂停阻塞（绝不超时自动放行）"
        W->>H: "上报逐行改动 Diff / 完整命令"
        H-->>M: "三端实时弹出审批卡片"
        H--)N: "如已配置，异步推送防漏摘要提醒（失败不阻塞）"
        alt "主人点击批准"
            M->>H: "发送批准指令"
            H->>W: "放行本次操作"
            W->>A: "本地落盘执行并返回结果"
            W->>H: "同步最新进度与已批准状态到三端"
        else "主人点击拒绝或中止，或电脑意外断线"
            M->>H: "发送拒绝 / 中止（或心跳超时断线）"
            H->>W: "撤销本次操作并反馈给助手（本地文件零改动）"
        end
    end
```

---

### 4. 局限、风险与待确认事项

- **已知局限与兜底（先讲清代价，不藏问题）**：
  1. **开工前本机环境准备（方案 B 特有）**：当前开发电脑已就绪 Node.js 24，但在阶段 4 编跑 Tauri 桌面端与本地数据库联调前，需要你先在本机装好 **Rust 工具链 + Windows MSVC 构建工具** 以及 **PostgreSQL 16**（本机安装或容器均可）；在 Tauri 壳编译前，后端、网页端与本地 Worker 核心能力可先纯靠 Node.js 跑通并完成自动化测试。
  2. **外部代码助手依赖本机登录状态**：6 个助手中某个未安装、未登录或额度用尽时（如当前本机暂未检测到 `codebuddy`），界面会将其标为「不可用」并给出原因，绝不影响其余就绪助手正常使用。
  3. **同目录多会话并发覆盖风险**：首版按 `D-07` 不做自动独立工作副本合并；同目录活跃会话 `≥2` 时界面顶部持续提醒风险，写入顺序由主人通过永久暂停的人工审批亲自把关。
  4. **国内安卓后台被杀与外部服务不可用**：安卓手机锁屏清后台可能延迟应用内通知，因此首版保留可选备用外部通知通道（如飞书/企微/ntfy）防漏接；任何外部大模型、免费语音或异地备份失败，均严格按 `01` 第 3.8 节人话兜底且不丢已有输入与本地数据。
  5. **PostgreSQL 异地加密备份与换机恢复**：免费云主机存在意外停机风险，因此每日定时执行数据库逻辑导出 + `AES-256-GCM` 强加密后上传异地存储；请务必妥善保存你设置的**备份加密主密钥**（丢失密钥将无法解密历史备份）。
- **待确认事项总表（`Q-xx`，继承并对齐 `01` 第 5 节）**：

| 编号 | 状态（`阻断开工` / `获批按默认推进`） | 待确认项 | 本文默认采用 | 改口径时只改哪里 |
| --- | --- | --- | --- | --- |
| Q-01 | `获批按默认推进` | 主力电脑上 6 大外部代码助手（尤其 `codebuddy`）在提测验收前的本机安装与账号授权状态 | 首版代码一次性写齐全部 6 个适配器，接口契约与探测测试自动验证；真机实测阶段按「已登录助手先验、补齐授权后全量闭环」推进 | 仅影响阶段 4/5 真机验收时机，不改设计 |
| Q-02 | `获批按默认推进` | 异地备份存储目标（R2 / S3 / WebDAV）与可选备用通知通道（飞书 / 企微 / ntfy）具体地址 | 全部采用系统设置页动态配置并加密存库，严禁硬编码；备用通道未配不阻塞审批主流程 | 仅在部署后通过设置页填写 |

---

## 第二部分：AI 与开发对齐附录（非技术人员可跳过）

> 本部分严格遵循 `.agents/rules/通用工程与表达底线.md` 与 `.agents/rules/项目基线.md`（方案 B：TypeScript 5 + Node.js 24 + Fastify + Drizzle ORM + PostgreSQL 16 + React 19 + Vite 6 + Tailwind CSS v4 + Tauri 2 + Node Worker Sidecar + Capacitor 7 + GitHub Actions Android APK），所有专属红线 100% 落地。

### 5. 核心指标计算口径总表（条件章节）

> 本期 NBot 为双模式即时协作与开发工作台，不涉及报表/大屏类经营统计公式，本节留空占位以保持文档节号稳定。

---

### 6. 数据模型、契约与目录规划

#### 6.1 数据结构 / 存储设计（PostgreSQL 16 + Drizzle ORM）

- **存储方式**：PostgreSQL 16（支持 `linux/arm64` 容器或原生安装；优先使用标准内置 `pgcrypto` / 全文检索，按需开启 `pgvector`）。所有敏感凭据（大模型 API Key、语音密钥、备用通知 Webhook、异地备份凭据）在应用层经 `AES-256-GCM`（主密钥来自环境变量 `APP_MASTER_KEY`）加密后落库，数据库绝不存明文密钥。
- **核心实体与可执行建表 DDL**（唯一事实源，文末不重复）：

```sql
-- 启用 UUID 生成扩展（PostgreSQL 16 内置 gen_random_uuid()）
-- 1. 用户、成员权限与邀请码域
CREATE TABLE users (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  username        VARCHAR(64) NOT NULL UNIQUE,
  display_name    VARCHAR(64) NOT NULL,
  password_hash   TEXT,                              -- 主人使用 Argon2id/Scrypt 哈希；家人邀请码加入后可设口令或设备令牌
  role            VARCHAR(16) NOT NULL CHECK (role IN ('owner', 'family')),
  status          VARCHAR(16) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled', 'removed')),
  token_version   INTEGER NOT NULL DEFAULT 1,        -- 停用/移除成员时 +1，毫秒级令所有已登录端令牌失效
  avatar_color    VARCHAR(24) NOT NULL DEFAULT 'purple',
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE family_invites (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code            VARCHAR(32) NOT NULL UNIQUE,
  created_by      UUID NOT NULL REFERENCES users(id),
  max_uses        INTEGER NOT NULL DEFAULT 1,
  used_count      INTEGER NOT NULL DEFAULT 0,
  expires_at      TIMESTAMPTZ NOT NULL,
  revoked_at      TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE user_sessions (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_type     VARCHAR(16) NOT NULL CHECK (device_type IN ('web', 'desktop', 'android')),
  device_label    VARCHAR(80) NOT NULL DEFAULT '',
  refresh_hash    TEXT NOT NULL,
  revoked_at      TIMESTAMPTZ,
  last_seen_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX idx_user_sessions_user ON user_sessions(user_id) WHERE revoked_at IS NULL;

-- 2. 模型源、语音路由、备用提醒与异地备份配置域（全部仅主人可见）
CREATE TABLE provider_configs (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name            VARCHAR(64) NOT NULL,
  kind            VARCHAR(24) NOT NULL CHECK (kind IN ('openai_compat', 'siliconflow_asr', 'anthropic_compat')),
  base_url        TEXT NOT NULL,
  api_key_enc     TEXT NOT NULL,                     -- AES-256-GCM 密文（iv:tag:ciphertext）
  api_key_mask    VARCHAR(32) NOT NULL,              -- 如 sk-****9f2a，前端仅回显此脱敏字段
  models_json     JSONB NOT NULL DEFAULT '[]'::jsonb,
  enabled         BOOLEAN NOT NULL DEFAULT TRUE,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE model_routes (
  purpose         VARCHAR(32) PRIMARY KEY CHECK (purpose IN ('chat_default', 'memory_extract', 'asr_voice')),
  provider_id     UUID NOT NULL REFERENCES provider_configs(id),
  model_name      VARCHAR(128) NOT NULL,
  extra_params    JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE notification_channels (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  channel_type    VARCHAR(24) NOT NULL CHECK (channel_type IN ('ntfy', 'feishu_webhook', 'wecom_webhook', 'generic_webhook')),
  name            VARCHAR(64) NOT NULL,
  endpoint_enc    TEXT NOT NULL,                     -- 含 Webhook/Token 的配置整体加密
  secret_enc      TEXT,
  enabled         BOOLEAN NOT NULL DEFAULT TRUE,
  last_error      TEXT,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE backup_configs (
  id              INTEGER PRIMARY KEY CHECK (id = 1), -- 单例配置行
  target_type     VARCHAR(24) NOT NULL CHECK (target_type IN ('s3_r2', 'webdav')),
  config_enc      TEXT NOT NULL,                     -- endpoint/bucket/ak/sk 加密 JSON
  cron_expr       VARCHAR(32) NOT NULL DEFAULT '0 3 * * *',
  retention_days  INTEGER NOT NULL DEFAULT 14 CHECK (retention_days BETWEEN 1 AND 365),
  enabled         BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE backup_runs (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  trigger_type    VARCHAR(16) NOT NULL CHECK (trigger_type IN ('scheduled', 'manual', 'restore')),
  status          VARCHAR(16) NOT NULL CHECK (status IN ('running', 'success', 'failed')),
  object_key      TEXT,
  size_bytes      BIGINT,
  sha256_hex      VARCHAR(64),
  error_detail    TEXT,
  started_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at     TIMESTAMPTZ
);

-- 3. 多助手、会话与 3 模式群聊协作域
CREATE TABLE bots (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name            VARCHAR(64) NOT NULL,
  role_desc       VARCHAR(160) NOT NULL DEFAULT '',
  avatar_color    VARCHAR(24) NOT NULL DEFAULT 'teal',
  system_prompt   TEXT NOT NULL,
  visibility      VARCHAR(16) NOT NULL CHECK (visibility IN ('owner_only', 'family_shared')),
  provider_id     UUID REFERENCES provider_configs(id),
  model_name      VARCHAR(128),                      -- NULL 表示跟随 chat_default
  capabilities    JSONB NOT NULL DEFAULT '{}'::jsonb,
  archived_at     TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE conversations (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  kind                VARCHAR(16) NOT NULL CHECK (kind IN ('dm', 'group')),
  title               VARCHAR(80) NOT NULL,
  created_by          UUID NOT NULL REFERENCES users(id),
  group_mode          VARCHAR(8) NOT NULL DEFAULT 'A' CHECK (group_mode IN ('A', 'B', 'C')),
  coordinator_bot_id  UUID REFERENCES bots(id),      -- 模式 B 必选主控助手
  max_rounds          INTEGER NOT NULL DEFAULT 5 CHECK (max_rounds BETWEEN 2 AND 15),
  archived_at         TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE conversation_members (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id  UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  member_type      VARCHAR(8) NOT NULL CHECK (member_type IN ('user', 'bot')),
  user_id          UUID REFERENCES users(id) ON DELETE CASCADE,
  bot_id           UUID REFERENCES bots(id) ON DELETE CASCADE,
  joined_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK ((member_type = 'user' AND user_id IS NOT NULL AND bot_id IS NULL)
      OR (member_type = 'bot'  AND bot_id IS NOT NULL  AND user_id IS NULL))
);
CREATE UNIQUE INDEX uq_conv_user ON conversation_members(conversation_id, user_id) WHERE user_id IS NOT NULL;
CREATE UNIQUE INDEX uq_conv_bot  ON conversation_members(conversation_id, bot_id)  WHERE bot_id IS NOT NULL;

CREATE TABLE chat_messages (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id  UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  sender_type      VARCHAR(8) NOT NULL CHECK (sender_type IN ('user', 'bot', 'system')),
  sender_user_id   UUID REFERENCES users(id) ON DELETE SET NULL,
  sender_bot_id    UUID REFERENCES bots(id) ON DELETE SET NULL,
  content          TEXT NOT NULL,
  mentions_json    JSONB NOT NULL DEFAULT '[]'::jsonb, -- 被 @ 的 bot_id 列表
  client_msg_id    VARCHAR(64),                        -- 前端幂等防双击重复提交
  meta_json        JSONB NOT NULL DEFAULT '{}'::jsonb, -- 记录群协作轮次/触发方式等
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX idx_chat_messages_conv_time ON chat_messages(conversation_id, created_at DESC);
CREATE UNIQUE INDEX uq_chat_msg_client ON chat_messages(conversation_id, client_msg_id) WHERE client_msg_id IS NOT NULL;

CREATE TABLE group_collab_runs (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id  UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  trigger_msg_id   UUID NOT NULL REFERENCES chat_messages(id) ON DELETE CASCADE,
  mode             VARCHAR(8) NOT NULL CHECK (mode IN ('B', 'C')),
  current_round    INTEGER NOT NULL DEFAULT 0,
  max_rounds       INTEGER NOT NULL,
  queue_bot_ids    JSONB NOT NULL DEFAULT '[]'::jsonb,
  status           VARCHAR(24) NOT NULL CHECK (status IN ('running', 'completed', 'stopped', 'max_rounds_reached', 'failed')),
  started_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at      TIMESTAMPTZ
);
CREATE UNIQUE INDEX uq_active_collab_per_conv ON group_collab_runs(conversation_id) WHERE status = 'running';

-- 4. 三层长期家人记忆与成员档案域
CREATE TABLE member_profiles (
  user_id          UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  nickname         VARCHAR(64) NOT NULL DEFAULT '',
  dietary_notes    TEXT NOT NULL DEFAULT '',           -- 饮食忌口（如：妈妈对海鲜过敏）
  preferences      TEXT NOT NULL DEFAULT '',
  important_dates  JSONB NOT NULL DEFAULT '[]'::jsonb, -- 生日/纪念日（仅存储，本期不做定时推送）
  habits           TEXT NOT NULL DEFAULT '',
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE memories (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tier              VARCHAR(16) NOT NULL CHECK (tier IN ('private', 'shared', 'bot')),
  owner_user_id     UUID REFERENCES users(id) ON DELETE CASCADE,  -- tier='private' 必填
  bot_id            UUID REFERENCES bots(id) ON DELETE CASCADE,   -- tier='bot' 必填
  content           TEXT NOT NULL,
  source_message_id UUID REFERENCES chat_messages(id) ON DELETE SET NULL,
  created_by        UUID REFERENCES users(id) ON DELETE SET NULL,
  deleted_at        TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK ((tier = 'private' AND owner_user_id IS NOT NULL AND bot_id IS NULL)
      OR (tier = 'shared'  AND owner_user_id IS NULL     AND bot_id IS NULL)
      OR (tier = 'bot'     AND bot_id IS NOT NULL        AND owner_user_id IS NULL))
);
CREATE INDEX idx_memories_tier_user ON memories(tier, owner_user_id) WHERE deleted_at IS NULL;
CREATE INDEX idx_memories_tier_bot  ON memories(tier, bot_id) WHERE deleted_at IS NULL;

-- 5. Code 模式、主力电脑、6 助手、内置工作流与永久审批域（全部仅主人可见）
CREATE TABLE worker_nodes (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  node_key         VARCHAR(64) NOT NULL UNIQUE,        -- 首版单机固定主键标识
  hostname         VARCHAR(128) NOT NULL,
  platform         VARCHAR(32) NOT NULL,
  online           BOOLEAN NOT NULL DEFAULT FALSE,
  agents_status    JSONB NOT NULL DEFAULT '{}'::jsonb, -- 6 助手 {codex:{ready,reason}, claude:{...}, cursor:{...}, workbuddy:{...}, agy:{...}, dsh:{...}}
  last_seen_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE authorized_projects (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  worker_node_id   UUID NOT NULL REFERENCES worker_nodes(id) ON DELETE CASCADE,
  name             VARCHAR(80) NOT NULL,
  abs_path         TEXT NOT NULL UNIQUE,               -- 仅此表中的目录允许本地 Worker 访问
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE code_sessions (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id            UUID NOT NULL REFERENCES authorized_projects(id) ON DELETE CASCADE,
  agent_id              VARCHAR(24) NOT NULL CHECK (agent_id IN ('codex', 'claude', 'cursor', 'workbuddy', 'agy', 'dsh')),
  title                 VARCHAR(120) NOT NULL,
  active_workflow_skill VARCHAR(32) NOT NULL DEFAULT 'auto', -- auto | wf-init | wf-fix | wf-clarify..wf-ship | none
  status                VARCHAR(24) NOT NULL DEFAULT 'idle' CHECK (status IN ('idle', 'running', 'waiting_approval', 'interrupted_offline', 'aborted', 'failed')),
  external_session_ref  VARCHAR(128),
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX idx_code_sessions_project_status ON code_sessions(project_id, status);

CREATE TABLE code_messages (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code_session_id  UUID NOT NULL REFERENCES code_sessions(id) ON DELETE CASCADE,
  sender_type      VARCHAR(16) NOT NULL CHECK (sender_type IN ('owner', 'agent', 'system')),
  workflow_skill   VARCHAR(32),                        -- 记录发此条指令时选用的工作流标签
  content          TEXT NOT NULL,
  events_json      JSONB NOT NULL DEFAULT '[]'::jsonb, -- 思考步骤、命令输出、涉及文件列表
  client_msg_id    VARCHAR(64),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX idx_code_messages_session ON code_messages(code_session_id, created_at ASC);

CREATE TABLE code_approvals (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code_session_id  UUID NOT NULL REFERENCES code_sessions(id) ON DELETE CASCADE,
  worker_req_id    VARCHAR(64) NOT NULL UNIQUE,        -- 本地 Worker 阻塞 Promise 对应 ID
  action_type      VARCHAR(24) NOT NULL CHECK (action_type IN ('file_write', 'file_delete', 'terminal_exec')),
  target_path      TEXT,
  diff_text        TEXT,                               -- Unified diff，供手机端逐行对比
  command_text     TEXT,                               -- 完整待执行终端命令
  status           VARCHAR(24) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'aborted', 'interrupted_offline')),
  -- 刻意不设 expires_at 自动批准字段，严格落实 D-06 永久等待铁律
  decided_at       TIMESTAMPTZ,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX idx_code_approvals_pending ON code_approvals(code_session_id) WHERE status = 'pending';

CREATE TABLE workflow_bundle_state (
  id               INTEGER PRIMARY KEY CHECK (id = 1),
  source_path      TEXT NOT NULL DEFAULT '../AICodingWorkFlow/coding_flow',
  bundle_version   VARCHAR(64) NOT NULL,
  skills_json      JSONB NOT NULL,                     -- 10 项技能元数据（id、短名、通俗简短描述、正文内容）
  refreshed_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
```

#### 6.2 接口 / WebSocket / Worker 与外部助手契约

- **公共约定（全量接口共用，不重复拼接）**：
  - HTTP 基础前缀：`/api/v1`，JSON UTF-8；
  - 统一返回格式：成功 `{ "ok": true, "data": ... }`；失败 `{ "ok": false, "error": { "code": "...", "message": "主人与日志排错明细", "userMessage": "面向家人的通俗中文提示" } }`；
  - 鉴权头：`Authorization: Bearer <jwt>`，中间件校验签名 + 数据库 `users.status === 'active'` + `payload.tv === users.token_version`（停用/移除立刻返回 `401 AUTH_REVOKED`）；
  - 权限级别：`[主人]` 仅允许 `role === 'owner'`，普通家人访问一律返回 `403 FORBIDDEN`（`userMessage: "无访问权限"`）；`[已登录]` 允许 `owner` 与 `family` 并叠加数据归属隔离校验；
  - 写操作防双击：`POST` 消息类接口支持请求体 `clientMsgId` 唯一幂等键，重复提交返回原记录不重复创建。

##### 核心 HTTP 接口契约

| 接口与权限 | 入参核心字段（必填与校验） | 出参核心字段（含空态/错误） | 核心处理逻辑与异常边界 |
| --- | --- | --- | --- |
| `POST /auth/login` `[公开]`<br>`POST /auth/join-invite` `[公开]` | 登录：`username`、`password`；<br>邀请加入：`inviteCode`（必填）、`displayName`（1~24 字）、`deviceType`（`web`/`android`） | `{ accessToken, refreshToken, user: { id, displayName, role, avatarColor } }`；邀请码过期/用尽返回 `400 INVITE_INVALID` | ① 校验邀请码未作废、未过期且 `used_count < max_uses`（行级锁防并发复用）；② 创建 `family` 角色账号与 `member_profiles` 空档案；③ 签发含 `tv=token_version` 的令牌并落 `user_sessions`。 |
| `POST /family/invites` `[主人]`<br>`DELETE /family/members/:userId` `[主人]` | 生成邀请码：`expiresHours`（1~168，默认 24）；<br>移除成员：`dataPolicy`（必填：`archive` 或 `purge`） | 邀请码返回 `{ code, qrPayload, expiresAt }`；移除返回 `{ userId, status: 'removed', dataPolicy }` | ① 禁止移除 `owner` 本身；② 事务内将目标用户置 `removed`、`token_version + 1` 并吊销 `user_sessions`；③ 若 `purge` 则级联清空该用户单聊消息与 `private` 记忆，若 `archive` 则保留归档；④ 立刻向该用户所有在线 WebSocket 发 `session.revoked` 并主动断开连接。 |
| `GET/POST/PATCH/DELETE /bots` `[已登录读 / 主人写]` | 写：`name`、`systemPrompt`、`visibility`（`owner_only`/`family_shared`）、`avatarColor`、`providerId`、`modelName` | 列表返回 `{ items: Bot[] }`（空态返回 `[]`）；家人请求自动过滤掉全部 `owner_only` 助手 | ① 写入时校验 `visibility` 枚举；② 若将助手从 `family_shared` 改为 `owner_only`，立即广播 `bot.visibility_changed` 事件，家人端即时隐藏且发往该助手的新消息返回 `403`。 |
| `POST /conversations` `[已登录]`<br>`PATCH /conversations/:id/mode` `[已登录]` | 建群：`kind`、`title`、`memberUserIds`、`botIds`；<br>切模式：`groupMode`（`A`/`B`/`C`）、`coordinatorBotId`（模式 B 必填）、`maxRounds`（仅主人可传，2~15） | 返回完整会话对象（含 `groupMode`、`maxRounds`、成员摘要）；家人尝试拉入 `owner_only` 助手返回 `403`；家人尝试改 `maxRounds` 返回 `403` | ① 建群硬检查：只要群内含任意 `family` 成员，严禁包含任何 `owner_only` 助手；新建群默认 `group_mode='A'`；② 切换模式时若切至 B 则校验 `coordinatorBotId` 在群内；切至 B/C 时若未传 `maxRounds`，默认 B=5、C=6。 |
| `POST /conversations/:id/messages` `[已登录]`<br>`POST /conversations/:id/stop` `[已登录]` | 发消息：`content`（去空格非空）、`mentionBotIds`、`triggerCollab`（布尔，多人家庭群点「发起讨论」时为 `true`）、`clientMsgId` | 返回 `{ userMessage, collabRun? }`；空内容返回 `400 EMPTY_CONTENT`；无权会话返回 `403` | ① 校验当前用户在群内且会话内目标助手可见；② 按 `clientMsgId` 幂等落库用户消息并三端广播；③ 若该群正有 `running` 协作，**立刻触发 `AbortController` 中止当前生成并清空旧排队队列**；④ 按 3 模式规则决定沉默或启动串行队列（详见下方编排规约）；⑤ `stop` 接口直接中止生成、清空队列并广播停手状态。 |
| `POST /voice/transcribe` `[已登录]` | `multipart/form-data`：`audio`（音频文件，≤ 10MB）、`durationMs`（毫秒） | `{ text: "识别后的文字" }`；`durationMs < 1000` 或空白人声返回 `422 VOICE_TOO_SHORT`（`userMessage: "未听清，请重试"`） | ① 校验时长 ≥ 1000ms；② 读取 `model_routes('asr_voice')` 解密密钥调用硅基流动 `/v1/audio/transcriptions`（默认 `FunAudioLLM/SenseVoiceSmall`，15s 超时）；③ 仅返回文字由前端填入输入框确认，**绝不自动发消息**；④ 上游超时/429/5xx 返回 `503 ASR_UNAVAILABLE`（`userMessage: "语音转文字暂时不可用，请直接打字发送"`）。 |
| `GET/POST/PATCH/DELETE /memories` `[已登录]` | 查询：`tier`、`ownerUserId`、`botId`、`q`；<br>写：`tier`、`content`（非空）、`ownerUserId`、`botId` | `{ items: Memory[] }`（空态返回 `[]`）；家人越权查询或改删他人 `private` 或任意 `bot` 层返回 `403` | ① 严格按 `D-03` 鉴权：`owner` 可查改删全部三层；`family` 查询强制拼接 `WHERE (tier='shared') OR (tier='private' AND owner_user_id=$me)`；② 修改/删除实时生效并广播 `memory.updated` 到该用户多端。 |
| `GET /code/status` `[主人]`<br>`POST /code/sessions` `[主人]`<br>`POST /code/sessions/:id/messages` `[主人]` | 建会话：`projectId`、`agentId`（6 选 1）、`workflowSkill`（默认 `auto`）；<br>发消息：`content`、`workflowSkill`（可中途切换）、`clientMsgId` | `status` 返回主机在线态、6 助手状态与各目录活跃会话数；发消息返回 `{ message, concurrentWarningCount }`；电脑离线返回 `409 WORKER_OFFLINE` | ① 强校验主力电脑 `online === true`（离线立刻拒绝，绝不排队）；② 校验 `projectId` 属于 `authorized_projects` 且所选 `agentId` 在本机 `ready === true`；③ 不锁死同目录并发：统计同 `project_id` 活跃会话数，≥ 2 时返回提醒计数；④ 若中途更改 `workflowSkill`，更新 `code_sessions.active_workflow_skill` 并在本条 `code_messages.workflow_skill` 落标签，通过 `/ws/worker` 派发给本地 Worker。 |
| `POST /code/approvals/:id/decision` `[主人]` | `decision`（必填：`approve` / `reject` / `abort`） | `{ approvalId, status, decidedAt }`；非 `pending` 状态返回 `409 ALREADY_RESOLVED`；电脑离线返回 `409 WORKER_OFFLINE` | ① 数据库条件更新 `WHERE id=$1 AND status='pending'` 保证幂等与防并发双点；② 将决议通过 `/ws/worker` 实时下发至本地 Worker 解除对应阻塞 Promise；③ 若为 `abort`，同步中止该 `code_session`；④ 向主人三端广播 `code.approval.resolved`。 |
| `GET /code/workflows` `[主人]`<br>`POST /code/workflows/refresh` `[主人]`<br>`POST /code/projects/:id/inject-workflow` `[主人]` | 刷新：`sourcePath`（可选）；<br>接入项目：`confirmed: true`（必填二次确认标记） | `workflows` 返回 10 项列表（含 `id`/`shortName`/`description`）；接入返回 `{ copiedFiles, skippedExistingFiles }` | ① 刷新时由本地 Worker 读取源目录并校验必备文件（`AGENTS.md`、通用底线及 8 个 `wf-*/SKILL.md`），校验全过才原子更新 `workflow_bundle_state`，任一缺失则保留原副本并报错；② 按需接入项目时仅复制不存在的文件，目录内已有同名规则文件一律跳过并回报清单。 |
| `GET/PUT /settings/providers` & `/routes` & `/notifications` `[主人]`<br>`POST /backups/run` & `/backups/restore` `[主人]` | 配置入参含明文新密钥（留空表示不修改原密钥）；恢复需传 `objectKey` 与 `confirmed: true` | 读接口仅返回脱敏 `apiKeyMask`，绝不回显明文；备份返回 `{ runId, status, sizeBytes, finishedAt }` | ① 凭据一律 `AES-256-GCM` 加密落库；② 备份执行 `pg_dump --format=custom` → `AES-256-GCM` 流式加密（主密钥 `BACKUP_ENCRYPTION_KEY`）→ 上传 R2/S3/WebDAV 并校验 SHA-256；失败写 `backup_runs(failed)` 并推送主人告警（对家人隐藏）；③ 恢复先校验解密完整性再在维护锁下 `pg_restore`。 |

##### 实时长连与本地 Worker 协议契约

1. **三端同步通道（`WSS /ws/client`）**：
   - 鉴权：握手校验 `accessToken` 与 `token_version`，连接按 `userId` 和 `role` 维护订阅房间；
   - 核心下行事件：`chat.delta`、`chat.done`、`memory.extracted`（携记忆 ID 与内容触发轻提示）、`group.collab.state`、`bot.visibility_changed`、`session.revoked`；以下事件**仅推送给 `role === 'owner'`**：`worker.status`、`code.stream`、`code.approval.requested`、`code.approval.resolved`、`backup.failed`。
2. **主力电脑反向出站通道（`WSS /ws/worker`）**：
   - 认证：由 Tauri 桌面端托管的 Node.js 本地 Worker 使用主机专属配对密钥（`X-Worker-Token`）主动向外连接 Hub（零公网端口暴露、零内网穿透）；
   - 心跳与断线兜底：Worker 每 15s 发 `worker.heartbeat`（携带 6 助手实时探测状态）；Hub 若 45s 未收到心跳或 socket 断开，立刻将 `worker_nodes.online = false`，并将所有处于 `running` / `waiting_approval` 的 `code_sessions` 与 `pending` 的 `code_approvals` 标记为 `interrupted_offline`，推送三端提醒「因开发电脑离线已中断，请检查本地改动后决定是否重试」；本地 Worker 断线时自动拒绝所有未放行的本地阻塞 Promise 并终止子进程，确保断线期间零误改。

##### 6 大外部代码助手统一 `ProviderAdapter` 契约

本地 Worker (`packages/worker`) 统一定义 `CodingAgentAdapter` 接口：
- `detect(): Promise<{ ready: boolean; version?: string; reason?: string }>`
- `runTurn(ctx: { sessionId, cwd, prompt, workflowPayload, signal }): AsyncIterable<WorkerEvent>`（统一产出 `thought` / `text` / `tool_call` / `approval_request` / `diff` / `done` / `error`）
- `resolveApproval(workerReqId: string, decision: 'approve' | 'reject' | 'abort'): void`

| 外部代码助手 | 首版适配方式（ACP 优先 + CLI 降级） | 敏感操作拦截点（确保审批前本地零改动） |
| --- | --- | --- |
| **Codex** | 优先调用 `codex-acp`（`@agentclientprotocol/sdk` JSON-RPC 2.0 over stdio）；备选 `codex exec --json` + 只读预演 | 拦截 ACP `session/request_permission`、`fs/write_text_file`、`terminal/create` 请求，挂起 Promise 等 Hub 下发 `approve/reject/abort` |
| **Claude Code** | 优先调用 `@agentclientprotocol/claude-agent-acp`；备选 `claude --output-format stream-json` 权限回调桥 | 同上：对 Edit/Write/Delete/Bash 工具调用在 Worker 权限回调处硬暂停并生成 Unified Diff |
| **Cursor** | 调用 `cursor-agent acp`（兼容 `agent acp`，参考 T3 Code 接入机制） | 拦截 ACP 写文件与终端工具权限请求，挂起等待主人远程审批 |
| **WorkBuddy** | 调用 `@tencent-ai/codebuddy-code` 原生 `codebuddy --acp` | 拦截 ACP 权限与文件写入回调，生成 Diff 后挂起等待 |
| **agy** | 调用本机 `agy` / `antigravity-acp` 原生 ACP 接口 | 拦截 ACP 文件写入/命令执行权限回调，挂起等待 |
| **dsh** | 调用 `dsh --profile acp`（`@deepseek-ai/dsh-acp`）原生 ACP 接口 | 拦截 ACP 工具审批回调，生成 Diff 后挂起等待 |

##### 内置 `coding_flow` 零污染注入与三层记忆硬隔离规约

1. **内置 `coding_flow` 统一指令包装（跨 6 助手一致生效）**：
   - 当 `workflowSkill !== 'none'` 时，Worker 在内存中组装一段与工具无关的标准系统指令前导（不依赖 `/` 或 `$` 斜杠语法）：
     - 若目标项目目录 `cwd` 内已存在 `AGENTS.md` 或 `.agents/rules/项目基线.md`，显式告知助手「**优先遵守目标项目已有基线与规则文件，严禁覆盖**」；
     - 按 `workflowSkill`（`auto` 注入总入口门禁与双通道分流规则；`wf-init`/`wf-fix`/`wf-clarify`~`wf-ship` 注入对应内置 `SKILL.md` + 通用工程底线与模板摘要），同时约束「严禁擅自在目标仓库创建 `.agents/` 或 `AGENTS.md`」。
2. **三层记忆对话层硬隔离（服务端唯一构建入口 `buildMemoryContext`）**：
   - **单聊**（真人 `U` + 助手 `B`）：SQL 严格限定 `(tier='private' AND owner_user_id=U) OR (tier='shared') OR (tier='bot' AND bot_id=B)`；
   - **家庭群聊**（含任意多真人或共享群，被触发助手 `B`）：SQL **物理排除 `tier='private'`**，严格只查 `(tier='shared') OR (tier='bot' AND bot_id=B)` + 成员公开基础档案 `member_profiles`；
   - **助手可见性二次校验**：若 `B.visibility === 'family_shared'`，只允许加载 `B` 自身 `bot_id` 的专属记忆，严禁混入任何 `owner_only` 助手记忆；
   - **后台静默提炼**：每轮有效对话结束后异步入内存任务队列调用 `memory_extract` 模型，识别新长期事实并按会话场景自动归类写入 `private`（单聊个人事）或 `shared`（群聊或明确全家事），落库后推送 `memory.extracted`；提炼失败仅记错误日志供主人排查，绝不打断聊天。
3. **Chat 群聊 3 模式编排状态机（`GroupOrchestrator`）**：
   - **触发判定**：模式 A 仅回复被明确 `@` 的助手（串行各 1 次即停，助手间绝不互 `@`）；模式 B/C 先判断群内真人数量——仅 1 位真人（单人专属群）发消息直接启动；≥ 2 位真人（多人混合群）仅当 `@主控助手` 或 `triggerCollab === true` 时启动，否则全部助手沉默；
   - **串行排队 + 沉默跳过 + 硬刹车**：同一会话使用单活跃 `group_collab_runs` 锁串行逐个调用助手；系统提示约定无新增实质信息时仅输出标记 `[[SILENT_SKIP]]`（服务端拦截丢弃、不推送、不污染群消息）；每完成 1 轮检查 `current_round >= max_rounds`，模式 B 触达上限时由主控助手执行最后 1 次汇总收口后强制终止，模式 C 触达上限立即停手并输出系统提示「已达本轮协作上限，如需继续请回复确认」；任何人类点停止或发新消息立即 `abort()` 当前流并清空队列。

#### 6.3 代码落点与模块边界

严格对齐 `.agents/rules/项目基线.md` 第 4 节目录地图（只定顶层包与职责边界，细节文件树留给阶段 3/4）：

| 目录 / 包 | 职责边界 | 复用与保护约束 |
| --- | --- | --- |
| `packages/shared/` | 全仓共享 Zod 契约、权限与角色类型、3 模式群聊/记忆枚举、内置 `coding_flow` 副本与 10 项元数据解析 | 前后端与本地 Worker 唯一契约源，严禁出现仅服务端或仅浏览器的运行时依赖 |
| `apps/server/` | Fastify HTTP + WebSocket Hub、Drizzle PostgreSQL 16 迁移与仓储、三层记忆硬隔离引擎、群聊防烧钱编排器、硅基流动 ASR 代理、定时加密备份与可选备用通知派发 | 必须原生兼容 `linux/arm64`；数据库 DDL 与应用代码分离；严禁向家人端泄漏错误堆栈或密钥 |
| `packages/worker/` | 本地目录白名单守卫、反向长连客户端、6 大外部代码助手 ACP/CLI 适配器、本地审批 Promise 阻塞网关、Unified Diff 生成、`coding_flow` 内存包装与安全接入 | **可脱离 Tauri 独立运行**以便阶段 4 自动化集成测试；严禁访问未授权本机目录 |
| `apps/web/` | React 19 + Vite 6 + Tailwind CSS v4 共享三端界面（极简灵偶风 + 手动深浅色切换 + 响应式桌面/手机布局 + 官方 Logo `nbot-logo.png`） | 严格禁止拷贝 `.docs/NBot/原型/` HTML 源码当实现；Web / Desktop / Android 100% 共用业务组件 |
| `apps/desktop/` | Tauri 2（Rust 壳）窗口管理、原生目录选择对话框、托盘常驻与 `packages/worker` 边车进程托管 | Rust 层只做轻量系统桥接与边车保活，业务逻辑一律收口在 TypeScript 层 |
| `apps/mobile/` | Capacitor 7 安卓壳配置、原生录音与本地通知插件桥接 | 仅通过 `.github/workflows/android-apk.yml` 在云端构建签名 APK，不提交 keystore 或签名口令 |
| `deploy/` & `.github/workflows/` | Oracle ARM64 `docker-compose.yml`（PostgreSQL 16 + Hub + Caddy HTTPS）与 GitHub Actions 安卓 APK 自动打包脚本 | 仅提交 `.env.example`，真实 `.env` 与密钥全部加入 `.gitignore` |

---

### 7. 可靠性、测试接缝与交付自检

#### 可靠性与安全设计

1. **事务与原子性边界**：成员移除（更新状态 + 递增 `token_version` + 吊销会话 + 可选清空私密数据）、审批状态流转（乐观锁 `WHERE status='pending'`）、内置工作流刷新（先全量校验源目录核心文件，任一缺失不改原副本）全部具备原子性保证。
2. **并发与幂等**：Chat/Code 发消息支持 `clientMsgId` 唯一索引防双击重复；同群协作通过 `uq_active_collab_per_conv` 唯一部分索引保证同一时刻仅 1 轮活跃编排；Code 同目录故意不加互斥锁以支持多助手并行分析，靠本地 Worker 审批网关逐条串行确认写入。
3. **外部调用超时与降级**：大模型流式响应支持首包超时（30s）与手动中断；硅基流动语音识别 15s 超时并保留输入框原文；备用通知通道 5s 超时、异步即发即忘绝不阻塞主审批；异地加密备份失败不影响主业务并仅向主人告警。
4. **权限与脱敏边界**：服务端所有接口强制校验角色与数据归属，不依赖前端隐藏按钮；数据库凭据 `AES-256-GCM` 密文存储；日志过滤器自动擦除 `Bearer`、`api_key`、`webhook` 等敏感字段；异地备份文件端到端加密后上传。

#### 核心测试接缝（Seam，1 对 1 映射 `01` 第 6 节全部黄金验收样例）

| 对应黄金样例 | 自动化测试观察接缝（阶段 4 `npm test` 必须覆盖） | 须转交人工 / 真机验证的项 |
| --- | --- | --- |
| **黄金成功样例 1**（语音派活与三层隐私隔离） | ① Mock 硅基流动 ASR 接口断言 `POST /voice/transcribe` 只返文字不落消息；② 集成测试调用 `buildMemoryContext` 与家庭群发消息，断言发送给大模型的上下文含 `妈妈对海鲜过敏` 且 **0 条包含伴侣私密记忆**；③ 家人 Token 查 `/bots`、`/memories` 与 `/code/*` 断言严格过滤与 `403`；④ 主人 Token 查 `/memories` 断言可全局读取与修改。 | 安卓真机按住语音按钮说话实测识别准确度与三端 WebSocket 实时肉眼同步。 |
| **黄金成功样例 2**（Code 远程派活、6 助手、同目录并行与审批） | ① 启动 headless `packages/worker` + Mock ACP Agent，针对同一临时目录 `demo-repo` 并发开 3 个会话，断言并发提示计数 `≥2` 且读会话互不阻塞；② 写 `README.md` 触发 `code_approvals(pending)` 后断言磁盘文件字节未变，调用 `POST /code/approvals/:id/decision(approve)` 后断言磁盘实际写入 `NBot 验收测试通过`；③ 6 个适配器均有协议契约与 `detect()` 单测。 | 主力电脑上全部 6 个真实外部助手账号（含补齐 `codebuddy`）各跑 1 次真实问答/派活闭环；国内安卓锁屏时备用通知通道送达确认。 |
| **黄金成功样例 3**（群聊模式 B/C、沉默跳过与防烧钱打断） | ① Mock LLM 驱动 `GroupOrchestrator`：验证单人专属群无需 `@` 启动、串行轮次推进、`[[SILENT_SKIP]]` 被静默丢弃、满 5 轮由主控汇总强制停手；② 运行中调用 `/stop` 或发新消息，断言旧流 `AbortSignal` 立即触发且队列清空；③ 多人家庭群切模式 C 发闲聊断言 LLM 调用次数为 `0`，传 `triggerCollab: true` 后最多 6 次发言停手。 | 前端界面观察顶部进度胶囊展开、停止按钮手感与视觉流畅度。 |
| **黄金成功样例 4**（内置工作流免命令、随时切换与零污染） | ① 对空临时目录 `clean-repo` 依次以默认 `auto` → 切 `wf-review` → 切 `none` 派活，断言每次下发给 Mock Agent 的提示词携带对应工作流规范且 `code_messages.workflow_skill` 标签准确；② 断言执行全程 `clean-repo` 内未创建 `.agents/` 或 `AGENTS.md`；③ 测试「一键刷新」（含缺文件回滚保护）与「接入当前项目」（不覆盖已有同名文件）。 | 浏览器/手机端展开工作流下拉框肉眼核对 10 项简短描述排版与深浅色可读性。 |
| **黄金失败样例**（离线拦截、拒绝/久等保护与语音故障兜底） | ① 断开 Worker 连接后调 `POST /code/sessions/:id/messages` 断言返回 `409 WORKER_OFFLINE` 且数据库无排队任务；② 触发写文件审批后调用 `reject` 以及模拟等待后（无任何自动定时器）断言磁盘文件零改动；③ Mock ASR 返回 429/超时，断言接口返回 `userMessage` 为通俗中文且无英文堆栈。 | 真实断网/关机场景及 10 分钟等待审批人工观察。 |
| **补充场景**（空态与被移除成员越权拦截） | ① 新邀请码成员零数据查会话/记忆列表断言返回空数组 `[]` 无异常；② 主人执行 `DELETE /family/members/:id`（分别测 `archive` 与 `purge`）后，用原成员 Token 再发消息/查记忆/连 WS 均断言立即返回 `401 AUTH_REVOKED` 且 WS 被服务端踢断；③ 家人 Token 直访 `/code/*` 与 `/settings/*` 全返回 `403`。 | 新成员安卓端扫码冷启动空态画面与移除瞬间页面跳回登录态的真机观感。 |

---

#### 交付前 7 项自检结果

| 序号 | 自检项 | 结果与说明 |
| --- | --- | --- |
| 1 | `01` 需求、黄金样例与用户本轮指令 100% 落实（无需求口径推翻） | **通过**：完整覆盖 `D-01`~`D-13`、`Q-01`~`Q-02` 与第 6 节全部 6 个验收场景；业务口径严格以 `01` 为准，仅参考初始纪要文末技术调研备忘。 |
| 2 | 前半截纯人话可读，与后半截技术附录语义完全一致 | **通过**：第 1~4 章纯大白话并完成术语首次即译；第 6~7 章表结构、接口、审批、隔离与刹车逻辑 100% 服从前半截业务语义。 |
| 3 | 触发选型时已通过决策卡确认，新项目已同步生成 `项目基线.md` | **通过**：已停机经用户拍板「方案 B + `slice-auto` + `auto`」，并已生成 `.agents/rules/项目基线.md`。 |
| 4 | 带界面已确认三态单文件原型（含假设标签） | **通过**：按用户提供的 19 张参考图与官方 Logo 完成 `.docs/NBot/原型/prototype.html`（零依赖单文件、三态+角色+手机+深浅切换+假设标签），并获用户明确确认。 |
| 5 | 完全遵守 `通用工程与表达底线.md` 与 `项目基线.md` 全部专属红线 | **通过**：全部 6 条项目专属红线（ARM64 兼容、三层记忆对话隔离、审批永久等待、工作流零污染、凭据加密脱敏、家人端人话兜底）均已在数据模型、接口契约与测试接缝中显式落实。 |
| 6 | 已明确可靠性边界、测试接缝与不可静态核验项 | **通过**：第 7 章逐项写清原子性、幂等、断线兜底、脱敏边界，并将 6 个黄金样例拆分至自动化接缝与人工真机核验项。 |
| 7 | 正文无 `〈…〉` 占位符残留，`Q-xx` 与状态清晰闭环 | **通过**：全文零占位符残留，`Q-01`/`Q-02` 均对齐 `01` 标明 `获批按默认推进`，无阻断开工项。 |
