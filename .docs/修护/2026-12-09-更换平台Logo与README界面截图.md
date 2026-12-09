# 修护记录单：更换平台 Logo 并更新 README 最新界面示意图

> 通道类型：通道一（修护轻量流 `wf-fix`）｜日期：`2026-12-09`｜状态：`待人工验收`
> **前半截给人看，后半截给开发与审查 AI 看。**

---

## 第一部分：问题与结果说明（非技术人员必读）

### 1. 问题现象与期望结果
- **之前出了什么问题**：平台各端仍在用最初那版扁平 256×256 Logo；README 里的 3 张界面示意图还是 2026-12-07 的旧界面，没有 M9 的 Chat/Code 模式切换、新工作区侧栏和逐行 Diff 审批界面。
- **修完后应该是什么样**：网页、安卓、Windows 桌面端和 README 顶部统一显示新的 3D 质感灵偶 Logo；README 三张图全部换成当前最新 M9 界面的真实截图。

### 2. 原因与修改思路（人话版）
- **真正原因**：Logo 源文件分散在 Web、移动端、桌面端多处，之前只维护了旧版 256 图标；README 的示意图是 M9 改版前截的，改版后没有重新截图覆盖。
- **本次怎么修**：把新 Logo 按各端需要的尺寸重新生成并覆盖原文件名（业务代码引用不变）；用本地临时演示库启动最新前端，按原三个场景重新截图并覆盖 `docs/images/` 下的旧图；README 只补充了一句“截图取自最新 M9 界面”的说明。

### 3. 请你这样复测验证
- **启动/打开方式**：刷新当前 Web 页面即可看到左上角新 Logo；README 直接在 GitHub 或本地 Markdown 预览中查看。
- **复测点检单**：
  - [ ] 打开 Web 登录页和主界面，确认左上角 / 登录卡片 Logo 已变为新版 3D 灵偶图标
  - [ ] 打开 README，确认顶部 Logo 与三张示意图均为新版，且图片能正常加载
  - [ ] 安装或打开安卓 / Windows 桌面端时，确认应用图标已更新（需重新打包或重新安装才会刷新系统图标缓存）

### 4. 下一步选择
- [ ] **直接验收**：复测通过后告知我
- [ ] **按需启动独立审查**：调用 `wf-review` 对照本修护单与当前未提交改动做只读复查

---

## 第二部分：技术详情与新鲜证据（供开发与审查 AI 核对，非技术人员可跳过）

### 5. 根因定位与改动清单
- **仓库与分支**：`NBot`，分支 `feat/code-workspace-redesign`，HEAD `e40c7b2`
- **根因位置**：`apps/web/src/assets/nbot-logo.png`、`apps/web/public/nbot-logo.png`、`apps/mobile/resources/icon.png`、`apps/mobile/resources/splash.png`、`apps/desktop/src-tauri/icons/icon.png`、`apps/desktop/src-tauri/icons/icon.ico`、`docs/images/ui-*.png`
- **改动文件清单**：
  - `[修改]` `apps/web/src/assets/nbot-logo.png`：替换为 512×512 新版 3D Logo（裁掉源图外围白边，让圆角图标铺满）
  - `[修改]` `apps/web/public/nbot-logo.png`：替换为 256×256 新版 favicon
  - `[修改]` `apps/mobile/resources/icon.png`、`splash.png`：替换为 1024×1024 新版安卓图标/启动图源文件
  - `[修改]` `apps/desktop/src-tauri/icons/icon.png`：替换为 512×512 桌面图标
  - `[修改]` `apps/desktop/src-tauri/icons/icon.ico`：重新打包 7 个尺寸（16/24/32/48/64/128/256）的新版 ICO
  - `[修改]` `.docs/NBot/原型/nbot-logo.png`：同步原型目录中的官方 Logo 资产，避免设计文档继续引用旧图
  - `[修改]` `docs/images/ui-family-memory-light.png`：重拍为最新 M9 家庭群聊浅色界面（含新 Logo、Chat/Code 模式切换、三层记忆轻提示）
  - `[修改]` `docs/images/ui-code-approval-light.png`：重拍为最新 M9 Code 工作台浅色界面（工作区侧栏、并发提醒、逐行 Diff 永久等待审批）
  - `[修改]` `docs/images/ui-group-dark.png`：重拍为最新 M9 专属参谋群深色界面（模式 B 多助手串行协作）
  - `[修改]` `README.md`：更新界面风格说明为“全新 3D 质感灵偶 Logo + 极简灵偶风界面”，并注明截图取自最新 M9 界面
- **未改动**：业务组件、接口、数据库迁移、测试断言、三端构建配置均未改；Logo 文件名保持不变，因此 `Sidebar.tsx`、`AuthPage.tsx`、`index.html` 的引用无需调整。

### 6. 新鲜验证证据
- `[自动]` 根目录 `npx vitest run apps/web/tests/s0.test.tsx apps/web/tests/nativeBridge.test.ts` → 退出码 `0`，结果：`2 passed (2)`、`5 passed (5)`，覆盖官方 Logo 渲染、主题切换与安卓 Logo 资产存在性检查。
- `[自动]` 根目录 `npm run build --workspace @nbot/web` → 退出码 `0`，`vite v6.4.6` 成功构建，产物包含新版 `assets/nbot-logo-Bp8sQ9LM.png`（329.40 kB）。
- `[人工]` 逐张查看 `docs/images/` 三张最终图（1180×690 / 1180×787 / 1180×690），确认：新 Logo 显示正常、无真实密钥/账号/个人信息、截图内容与 README 标题一致。
- **截图环境说明（非生产）**：截图使用本地临时 PGlite 演示库 + headless Chrome 完成；Code 图的“主力电脑在线 + 7 助手就绪”由本地临时假 Worker 维持视觉状态，未改动任何生产代码或真实数据。临时库、截图脚本和原始大图均放在已忽略的 `tmp/` 下，不在提交范围内。
- **无法仅凭命令验证的项（转交人工）**：安卓 APK 与 Windows 桌面端的系统级图标缓存需要重新打包/安装后确认；Web 端刷新页面即可确认。
