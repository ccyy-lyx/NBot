<div align="center">

<img src="apps/web/src/assets/nbot-logo.png" alt="NBot Logo" width="96" height="96" />

# NBot

**打造一个真正 NB（牛逼）的全能个人与家庭 AI 中枢 Bot**

一个自托管、隐私绝对可控、三端同步（Web / Windows 桌面端 / Android APK）的全能 AI 中枢：  
**对家人**，它是零门槛、懂忌口、能按住说话、绝不串私密记忆的日常多助手聊天与群聊空间；  
**对主人**，它是免内网穿透、直连主力电脑 7 大外部代码助手、内置 10 项零污染工作流、带逐行 Diff 与分级权限审批的随身 **Code 远程工作台**。

![Node.js 24](https://img.shields.io/badge/Node.js-24%20LTS-16A34A?style=flat-square)
![TypeScript 5](https://img.shields.io/badge/TypeScript-5-2563EB?style=flat-square)
![ARM64 Ready](https://img.shields.io/badge/Linux-ARM64%20%26%20AMD64-111827?style=flat-square)
![PostgreSQL 16](https://img.shields.io/badge/PostgreSQL-16-336791?style=flat-square)
![Tauri 2 + Capacitor 7](https://img.shields.io/badge/Clients-Web%20%7C%20Tauri%202%20%7C%20Capacitor%207-EA7A1F?style=flat-square)
![License: MIT](https://img.shields.io/badge/License-MIT-0EA5E9?style=flat-square)

</div>

---

## 一、核心亮点（为什么它够 NB）

| 能力域 | 核心设计 | 关键安全与体验底线 |
| --- | --- | --- |
| **双视角家庭隔离** | 主人拥有完整后台与 Code 工作台；家人用邀请码注册自己的登录账号和密码，之后退出可直接用账号登录 | 家人越权访问受限路由/接口硬拦截 `403`；移除成员支持「保留归档 / 彻底清空」并秒级踢断所有在线 WS |
| **多模型与免费语音** | 自由对接多套 OpenAI 兼容、Anthropic 兼容与硅基流动语音源；模型列表可自动拉取，也可手填 | 全部 API Key 采用 `AES-256-GCM` 加密落库永不回显；可点模型名测试能否识图；不能看图的模型收到图片会拦住并提醒；`gpt-image` 可绑到助手专门生图；按住说话先转文字确认再发 |
| **聚合联网搜索** | 没有自带联网的模型，提问时先聚合搜索再回答。DuckDuckGo、搜狗默认可用 | Tavily、Brave、谷歌可编程搜索和中转站 Grok 按需配置；每个来源可存多个 Key 并轮流使用，界面只显示掩码 |
| **助手定时推送** | 在聊天里点顶部助手名字，给该助手加定时任务，按北京时间生成内容 | 可发到和该助手的单聊，或有这个助手的群聊；同一分钟不重复发；仅主人可配置 |
| **三层长期记忆** | `个人私密` + `家庭共享` + `助手专属` 三层记忆，对话后后台静默提炼并在消息下弹轻提示 | 服务端对话上下文物理隔离：**家庭群 0 读取任何成员私密记忆**，单聊 0 串读他人私密，轻提示可原地改删 |
| **多助手可控群聊** | 创建助手可从 **30 款内置 3D 机器人头像**中任选；支持 **模式 A（仅 `@` 回复） / 模式 B（主控统筹） / 模式 C（圆桌讨论）** 串行协作 | 单人专属群直触、多人家庭群日常闲聊不烧钱；无新观点静默跳过、满轮硬刹车、点停止或发新消息瞬间清空队列 |
| **Code 远程工作台** | 主力电脑通过反向长连主动连云端（零公网端口 / 零内网穿透），手机随时远程派活 | 同目录多会话并发提醒；统一适配 **Codex / Claude Code / Cursor / WorkBuddy / agy / dsh / OpenCode** 7 大外部代码助手 |
| **内置工作流零污染** | 内置 `coding_flow` 10 项带通俗描述的技能下拉，随时免命令切换，尊重项目已有规则 | 默认纯内存注入、**目标仓库零新增 `.agents/` 或 `AGENTS.md`**；按需接入须二次确认且跳过已有同名文件绝不覆盖 |
| **敏感操作分级审批** | 完全访问下工作区内免审批；工作区外写/删文件或执行命令仍由本地代理硬阻塞并推送逐行 Unified Diff | **严禁任何超时自动批准**；工作区外可选本次同意 / 总是允许 / 不允许（规则按工作区隔离可撤销）；拒绝 / 撤销 / 电脑断线均保证本地硬盘零改动 |
| **每日加密异地备份** | 定时/手动导出数据库，经 `AES-256-GCM` 端到端加密 + SHA-256 校验上传 R2 / S3 / WebDAV | 换机一键恢复前强制验签与 GCM 标签校验（篡改 1 字节即拒恢复、原库零改动）；备份失败仅推主人告警对家人隐藏 |

---

## 二、界面视觉参考图

> 采用**全新 3D 质感灵偶 Logo + 30 款内置机器人头像 + 极简灵偶风界面**（浅色纯白画布 + 炭黑主控件 / 深色碳灰主题自由切换，三端 100% 共用同一套 React 19 界面，完整适配 390px 手机端）。以下三张示意截图均取自当前最新界面。

### 1. 家庭群聊 · 三层记忆硬隔离与轻提示纠偏（浅色模式）
![家庭群聊与三层记忆隔离](docs/images/ui-family-memory-light.png)

### 2. Code 远程工作台 · 7 助手并行、内置工作流与逐行 Diff 分级权限审批
![Code 远程工作台与逐行 Diff 分级权限审批](docs/images/ui-code-approval-light.png)

### 3. 专属参谋群 · 多助手模式 B 串行协作与碳灰深色模式
![多助手群聊与深色模式](docs/images/ui-group-dark.png)

---

## 三、系统总体架构

```mermaid
flowchart TB
  subgraph Clients["三端共用界面（React 19 + Vite 6 + Tailwind v4）"]
    Web["Web 浏览器<br/>主人 & 家人"]
    Android["Android 签名 APK<br/>Capacitor 7 原生录音/通知"]
    Desktop["Windows 轻量桌面端<br/>Tauri 2 托盘 + 目录选择器"]
  end

  subgraph Cloud["云端中枢（VPS / Oracle Cloud ARM64 & AMD64）"]
    Caddy["Caddy 2<br/>自动 HTTPS / WSS 反向代理"]
    Hub["NBot Hub（apps/server）<br/>Fastify 5 · WS 房间隔离 · 三层记忆 · 群聊编排 · 聚合搜索 · 定时推送 · 审批路由"]
    PG[("PostgreSQL 16<br/>业务数据 + 加密凭据")]
    Backup["加密备份引擎<br/>AES-256-GCM + SHA-256"]
  end

  subgraph External["外部云服务（按需配置）"]
    LLM["多套大模型与搜索<br/>OpenAI / Anthropic 兼容 · 硅基流动 ASR<br/>DuckDuckGo / 搜狗 / Tavily / Brave / Grok"]
    Storage["异地加密存储<br/>Cloudflare R2 / S3 / WebDAV"]
    Notify["可选备用审批提醒<br/>ntfy / 飞书 / 企微 Webhook"]
  end

  subgraph LocalPC["主力开发电脑（无需公网 IP / 无需内网穿透）"]
    Worker["本地代理 Worker（packages/worker）<br/>PathGuard 目录白名单 · 分级权限审批 · coding_flow 零污染"]
    Agents["7 大外部代码助手（ACP v1 优先 + 只读 CLI 降级）<br/>Codex · Claude Code · Cursor · WorkBuddy · agy · dsh · OpenCode"]
    Repo[("已授权本地项目目录")]
  end

  Web & Android & Desktop -->|"HTTPS / WSS /ws/client"| Caddy
  Caddy --> Hub
  Hub <--> PG
  Hub --> LLM
  Hub -.->|"异步 5s 超时（不阻塞）"| Notify
  Hub --> Backup -->|"仅上传密文"| Storage

  Desktop -.->|"边车托管与保活"| Worker
  Worker ==>|"反向出站 WSS /ws/worker<br/>15s 心跳 · 45s 离线中断"| Caddy
  Worker <-->|"JSON-RPC 2.0 over stdio"| Agents
  Worker -->|"审批 approve 后落盘"| Repo
```

### 二期家庭 Chat 的目标分工（需求已确认，待实现）

上图描述现有系统。二期家庭 Chat 将直接引入 Pi 官方轻量核心和 Hindsight 官方自托管记忆服务。家人继续从 NBot 聊天，使用同一套成员身份和会话权限。

| 组成 | 二期职责 |
| --- | --- |
| NBot | 保存获准保留的原话、已确认事实和变更记录，决定本次能使用哪些资料。个人私密、家庭共享、助手专属分别授权，家庭群只用群内获准资料。 |
| Pi | 按任务需要查资料、接续上一步结果，遵守当前成员、会话和工具授权。 |
| Hindsight | 在授权范围内提取和整理事实，结合关键词、语义、时间和关系查找历史依据。返回的线索由 NBot 按最新更正、撤权和遗忘记录核对。 |

记忆服务中断时，普通聊天和有权查阅的历史仍可使用。涉及多年记录的回答要标明查询缺口，恢复后按最新权限补齐。二期范围及验收见 [二期需求说明](.docs/NBot-二期/01-NBot二期-需求说明.md) §3.1.8～§3.1.11、D-28、D-30 和 D-32。

---

## 四、仓库目录结构

```text
NBot/
├── apps/
│   ├── server/                 # 云端中枢 Hub（Fastify 5 + WS + Drizzle PG16 + 加密备份）
│   │   └── drizzle/            # 顺序 SQL 迁移（0001 账号家庭 ~ 0010 助手定时推送）
│   ├── web/                    # 三端共用前端界面（React 19 + Vite 6 + Tailwind v4）
│   ├── desktop/                # Tauri 2 轻量桌面端（异步原生目录选择、托盘常驻、Worker 边车托管）
│   └── mobile/                 # Capacitor 7 安卓壳配置与官方图标资源
├── packages/
│   ├── shared/                 # 全仓共享 Zod 契约、脱敏工具、内置 coding_flow 副本（10 项元数据）
│   └── worker/                 # 可独立运行的本地开发代理（PathGuard / ApprovalGate / 7 助手适配）
├── deploy/                     # Oracle ARM64 / AMD64 生产部署（Dockerfile / Compose / Caddyfile）
├── .github/workflows/
│   └── android-apk.yml         # GitHub Actions 云端自动构建、zipalign、apksigner 签名验签 APK
├── docs/images/                # README 界面视觉参考图
├── .env.example                # 脱敏环境变量模板（严禁提交真实 .env）
└── package.json                # npm workspaces 根脚本（dev / typecheck / lint / test / build）
```

---

## 五、快速上手与用法指南

### 1. 本机 3 分钟体验（免装 PostgreSQL / Docker / Rust）

前置环境：**Node.js 24 LTS**（已内置 `.env` 读取与加密能力）。

```powershell
# 1）安装工作区依赖
npm install

# 2）复制环境变量模板（将 DATABASE_URL 改为 pglite://./data/nbot-pg 即可零依赖持久化本地库）
Copy-Item .env.example .env

# 3）并行启动云端 Hub (3001) 与前端开发服务器 (5173)
npm run dev
```

启动后访问 **`http://localhost:5173`**：
1. 首次打开自动进入 **「初始化主人账号」**，创建主人账号后即可登录；
2. 进 **「记忆与中枢设置」**。左侧目录可跳到对应配置：大模型 API Key（OpenAI / Anthropic 兼容，模型列表可自动获取）、识图与生图、聚合搜索、助手、备份；
3. 生成家庭邀请码。家人注册时自己设置登录账号和密码，退出后在「账号登录」再次进入。用隐私窗口可体验家人视角与双视角隔离。

> **本地体验 Code 远程工作台（不依赖桌面壳）**：先运行 `npm run build`，另开终端启动 headless 本地代理：
> ```powershell
> $env:NBOT_HUB_WS_URL="ws://127.0.0.1:3001/ws/worker"
> $env:NBOT_WORKER_TOKEN="与 .env 中 WORKER_TOKEN 保持一致"
> $env:NBOT_AUTHORIZED_DIRS="D:\repos\demo-repo"
> node packages/worker/dist/cli.js
> ```

---

### 2. VPS / Oracle Cloud ARM64 一键 Docker 部署

- **最低配置**：1 核 1GB（建议 1~2GB Swap）、≥ 10GB 磁盘、Ubuntu 22.04+ / Debian 12，支持 `linux/arm64` 与 `linux/amd64`；
- **推荐配置**：2 核 2GB 及以上 + 1 个指向 VPS 的域名（Caddy 自动签发免费 Let's Encrypt HTTPS 证书，浏览器麦克风语音功能需 HTTPS）。

```bash
# 1）在仓库根目录复制并编辑 .env（填入 NBOT_DOMAIN、POSTGRES_PASSWORD、APP_MASTER_KEY、JWT_SECRET、BACKUP_ENCRYPTION_KEY、WORKER_TOKEN）
cp .env.example .env
nano .env

# 2）拉起 PostgreSQL 16 + NBot Hub（含同版本 pg_dump 16）+ Caddy 自动 HTTPS
docker compose --env-file .env -f deploy/docker-compose.arm64.yml up -d --build

# 3）查看服务健康状态
docker compose --env-file .env -f deploy/docker-compose.arm64.yml ps
curl -fsS https://<你的域名>/api/v1/health
```

> 服务端配置 `CORS_ORIGIN` 时已自动合并放行 Capacitor 7 安卓壳与 Tauri 2 桌面端的固定本地 Origin，原生双端可直接填云端域名登录。

---

### 3. 安卓签名 APK 云端自动打包（零本机 Android SDK 占用）

通过 GitHub Actions 在云端自动编译并签名可安装的 Release APK：

1. **生成一次性签名证书（仅需做一次，严禁提交到仓库）**：
   ```bash
   keytool -genkeypair -v -keystore nbot-release.jks \
     -alias nbot -keyalg RSA -keysize 2048 -validity 10000
   # 转为单行 Base64（macOS/Linux）
   base64 -w 0 nbot-release.jks
   ```
   *(Windows PowerShell 转 Base64：`[Convert]::ToBase64String([IO.File]::ReadAllBytes("nbot-release.jks"))`)*
2. 在你的 GitHub **私有仓库**中打开 **Settings → Secrets and variables → Actions**，新增 4 项 Secret：
   - `ANDROID_KEYSTORE_B64`：上一步生成的 Base64 字符串
   - `KEYSTORE_PASS`：Keystore 口令
   - `KEY_ALIAS`：证书别名（如 `nbot`）
   - `KEY_PASS`：Key 口令
3. 进入仓库 **Actions → Build Signed Android APK → Run workflow**（或推送 `v*` 标签自动触发），等待构建完成后下载产物 **`NBot-Android-Signed-APK`**（含已 `zipalign` + `apksigner verify` 验签的 `NBot-release.apk` 与 SHA-256 校验文件）。
4. 安装到安卓手机，首次打开在登录页填写你的云端 HTTPS 域名即可登录使用（支持原生按住说话录音与 Code 待审批通知点击直达）。

---

### 4. Windows 轻量桌面端（Tauri 2）

主力开发电脑安装 **Rust（`rustup`）+ Visual Studio C++ 构建工具**后：

```powershell
# 检查 Rust 壳编译
cargo check --manifest-path apps/desktop/src-tauri/Cargo.toml

# 开发模式启动桌面窗（系统原生文件夹选择器 + 托盘常驻 + 自动托管本地 Worker）
npm run dev:desktop

# 构建正式安装包
npm run build:desktop
```

---

## 六、常用开发与验证命令

```powershell
npm run typecheck   # 全 4 个工作区 TypeScript 严格类型检查
npm run lint        # 全仓 ESLint 9 代码规范检查
npm test            # 全量自动化测试（内置 PGlite 真实 SQL 执行）
npm run build       # 全 4 个工作区生产构建（shared / worker / server / web）
npm run db:migrate  # 对 DATABASE_URL 显式执行全部增量 DDL 迁移
```

> M9 Code 工作区改版的人工验收清单、7 助手矩阵与当前缺口见 [`.docs/NBot/审查/最新提测.md`](.docs/NBot/审查/最新提测.md)。

---

## 七、安全与隐私底线

- 严禁将真实 `.env`、`.jks` / `.keystore`、API Key、备份密钥提交到任何 Git 仓库（已在 `.gitignore` 默认拦截）。
- 生产环境务必妥善离线保管 `APP_MASTER_KEY` 与 `BACKUP_ENCRYPTION_KEY`——缺失后者将无法解密历史异地加密备份。
- 本地开发代理仅允许访问主人显式加入 `authorized_projects` 白名单的目录，所有写/删/终端操作在主人点击「批准」前本地磁盘严格零改动。

---

## 八、开源协议

本项目基于 [MIT License](LICENSE) 开源，Copyright © 2026 **liuyx**。
