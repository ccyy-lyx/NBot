# 修护记录单：安卓签名 APK 工作流 setup-android 拉取已废弃 tools 包报错

> 通道类型：通道一（修护轻量流 `wf-fix`）｜日期：`2026-12-22`｜状态：`待人工验收`
> 工作区根：`C:/Users/Administrator/orca/workspaces/NBot/fix-apk-workflow`（以下路径均相对于该根目录）
> **前半截给人看，后半截给开发与审查 AI 看。**

---

## 第一部分：问题与结果说明（非技术人员必读）

### 1. 问题现象与期望结果
- **之前出了什么问题**：在 GitHub 上手动触发「Build Signed Android APK」打包安卓安装包时，流程在第 5 步「配置 Android SDK」就失败了，后面的构建网页、同步安卓工程、签名、上传 APK 等步骤全部被跳过，没有产出安装包。
- **修完后应该是什么样**：同一流水线重新触发后，「配置 Android SDK」步骤能正常完成（只安装仍在维护的 `platform-tools` 工具包，不再去找已经下架的旧 `tools` 包），后续构建、签名和上传步骤按原样继续执行。

### 2. 原因与修改思路（人话版）
- **真正原因**：流水线用到的第三方准备步骤（`android-actions/setup-android@v3`）如果没写明要装哪些 Android SDK 工具包，就会默认去装 `tools` 和 `platform-tools` 两个包；而谷歌已经从官方 SDK 仓库里移除了旧的 `tools` 包，命令找不到它就直接报错退出。流水线里没有写明要装哪些包，于是沿用了这个已经失效的默认值。
- **本次怎么修**：只在流水线的「配置 Android SDK」步骤里补上明确参数，告诉它只装 `platform-tools`。改动仅新增 2 行，不动签名、验签、清理、上传等任何其他步骤；对已构建产物的内容与安全校验没有影响。

### 3. 请你这样复测验证
- **启动/打开方式**：把本提交推送并合并进 `main` 后（由研发主管执行），在 GitHub Actions 手动触发 `Build Signed Android APK`（Actions 页面点 Run workflow，或 `gh workflow run android-apk.yml -R ccyy-lyx/NBot --ref main`）。
- **复测点检单**：
  - [ ] 打开本次运行，确认第 5 步「配置 Android SDK」变为绿色成功；展开日志应看到 `sdkmanager platform-tools`，不再出现 `sdkmanager tools` 或 `Failed to find package 'tools'`。
  - [ ] 确认后续步骤按原流程继续：依赖安装与 Web 构建、Capacitor 同步、签名 Secrets 校验、Gradle 打包与 `zipalign`/`apksigner sign`/`apksigner verify`、上传产物；若更后面出现新的报错，属于另一问题，不在本次改动范围。
  - [ ] 核对产物 `NBot-Android-Signed-APK`（`NBot-release.apk` 与 `NBot-release.apk.sha256`）上传成功，验签日志通过。

### 4. 下一步选择
- [ ] **直接验收**：按上面步骤复测通过后告知研发主管/主人；本地提交已按 `slice-auto` 落盘，推送与合并由研发主管统一处理。
- [ ] **按需启动独立审查**：由研发主管另派代码审查员按 `preflight --mode module --fix-record .docs/修护/2026-12-22-安卓APK工作流setup-android废弃tools包.md` 对照本修护单与本轮完整改动只读复查，输出 `.docs/修护/2026-12-22-安卓APK工作流setup-android废弃tools包-审查.md`。

---

## 第二部分：技术详情与新鲜证据（供开发与审查 AI 核对，非技术人员可跳过）

### 5. 根因定位与改动清单
- **仓库与分支**：`.`
  - 起始 `HEAD`：detached HEAD `8d3d42e6cc804973d23393c51d9a7a969371ad0d`（与 `origin/main` 相同，提交信息 `fix(server): allow PUT/PATCH/DELETE in CORS preflight for desktop client`）；本地 `main` 分支在 `b70d0c217b3b6be2bca5cc680df5cca5dae13d88`，本轮未移动 `main`。
  - 交付提交：本地提交 `fix(ci): install only platform-tools in android setup-android step`（不推送、不合并，推送与合并由研发主管统一处理）。
- **根因位置**：
  - `.github/workflows/android-apk.yml:49-50`（修前；修后为 `:49-52`）：`配置 Android SDK` 步骤只写了 `uses: android-actions/setup-android@v3`，没有 `with.packages`。
  - 上游 `android-actions/setup-android@v3` 的 `action.yml`：`inputs.packages.default = 'tools platform-tools'`；其 README 写明默认 `packages` 为 `tools platform-tools`，会执行 `sdkmanager tools platform-tools`。
  - 失败运行 `https://github.com/ccyy-lyx/NBot/actions/runs/51061081984`（run id `51061081984`，job `build-android-apk` id `157657284974`，event `workflow_dispatch`，`head_branch: main`，`head_sha: 3439131bf8ff2880134fcdb2e0727990ef09bb9b`，2026-12-22T12:46:34Z → 12:46:54Z，conclusion `failure`）：第 5 步「配置 Android SDK」失败，日志依次出现：
    - `[command]/usr/local/lib/android/sdk/cmdline-tools/16.0/bin/sdkmanager tools`
    - `Warning: Failed to find package 'tools'`
    - `Error: The process '/usr/local/lib/android/sdk/cmdline-tools/16.0/bin/sdkmanager' failed with exit code 1`
    - 步骤 6~9、11（依赖构建、Capacitor 同步、Keystore 校验、打包签名、上传产物）均为 skipped。
- **直接原因 / 根因 / 漏检原因**：
  - 直接原因：工作流没有给 `setup-android@v3` 传 `packages`，action 使用默认值 `tools platform-tools` 并执行 `sdkmanager tools`；旧 `tools` 包已从 Android SDK 仓库移除，`sdkmanager` 返回 `Failed to find package 'tools'` 且退出码 1，步骤失败。
  - 根因：工作流隐式依赖第三方 action 的默认包清单，而该默认值包含已被上游删除的 legacy `tools` 包；没有显式声明本流水线真正依赖的包（`platform-tools`）。
  - 漏检原因：仓库内没有校验工作流中第三方 action 默认输入/包清单的自动化断言；基线记录该流水线 2026-12-20 才配好签名 Secrets、尚未首次出包，本次为该工作流首次真实运行，配置层问题首次暴露，且本地没有可替代 GitHub Actions 的运行环境。
- **风险与同类排查**：
  - 同类入口：全仓检索 `setup-android|sdkmanager|android-actions|platform-tools`，仅命中 `.github/workflows/android-apk.yml` 本处；`.github/workflows/` 下只有 `android-apk.yml` 一个工作流，没有第二个 Android SDK 配置点需要同步。
  - 历史缺陷核对：已读 `.agents/skills/_shared/historical-defects/README.md` 及命中类别 `IO`（`外部依赖与通信.md`：仅 `IO-01` 结果丢失后误判执行归属）与 `TEST`（`测试证据有效性.md`：`TEST-01` 采样错过关键阶段、`TEST-02` 只检查本地变更漏掉已存档部分）；均不是“第三方 action 默认依赖包被上游移除”这一失效模式，无现成编号可复用。
  - 影响面与安全检查：`with.packages` 只影响 setup-android 调用 `sdkmanager` 安装哪些 SDK 包；action 仍会下载/使用 cmdline-tools 16.0 并接受 SDK 许可（`accept-android-sdk-licenses` 默认 `true` 未改）；签名 Secrets 注入、Keystore 临时文件清理、`apksigner verify` 强制验签、产物上传步骤逐字未改（`git diff` 仅 2 行新增、0 行删除）。
  - 范围外未动：build-tools / platforms 等 SDK 组件由 GitHub 托管 runner 预装镜像与 Android Gradle Plugin 处理（run 日志显示 runner 自带 `/usr/local/lib/android/sdk`），本次不改；其他工作流、签名/验签/清理逻辑、`.agents/`、`项目基线.md`、主工作区 `C:/liuyx/workSpace/NBot` 与 `phase1-auto` 均未触碰。

首次改动前逐仓起点：

| 仓库 | 起始提交 | 起始工作区 |
| --- | --- | --- |
| `.` | `8d3d42e6cc804973d23393c51d9a7a969371ad0d` | `干净`；`HEAD` detached（与 `origin/main` 一致），`git status --porcelain` 为空 |

- **改动文件清单**：
  - [修改] `.:.github/workflows/android-apk.yml`：第 49~52 行「配置 Android SDK」步骤为 `android-actions/setup-android@v3` 显式增加 `with.packages: platform-tools`（新增 2 行，未改其他步骤）。
  - [新增] `.:.docs/修护/2026-12-22-安卓APK工作流setup-android废弃tools包.md`：本修护记录。

### 6. 新鲜验证证据
- **防复发用例（先红后绿）**：本轮在仓库外临时脚本 `C:/Users/Administrator/AppData/Roaming/orca/chat-scratch/54025112f1801f1001063619dffac4b5/yaml-tools/check_android_apk_workflow.py`（不进仓库）用 PyYAML `yaml.safe_load` 解析工作流并断言：唯一的 `android-actions/setup-android*` 步骤必须自带 `with.packages`，且不得含 `tools`、必须含 `platform-tools`。
  - [自动] 执行目录：工作区根；`C:/Users/Administrator/.cache/codex-runtimes/codex-primary-runtime/dependencies/python/python.exe C:/Users/Administrator/AppData/Roaming/orca/chat-scratch/54025112f1801f1001063619dffac4b5/yaml-tools/check_android_apk_workflow.py .github/workflows/android-apk.yml`（修复前）→ 退出码：`1`；结果摘要：`yaml.safe_load: OK`；`FAIL: setup-android step has no 'with' mapping; action default 'tools platform-tools' requests the removed legacy 'tools' package`。
  - [自动] 同一命令（仅修改 `.github/workflows/android-apk.yml` 后）→ 退出码：`0`；结果摘要：`yaml.safe_load: OK`；`setup-android step: job=build-android-apk name='配置 Android SDK' uses='android-actions/setup-android@v3'`；`OK: with.packages='platform-tools' (no 'tools', includes 'platform-tools')`。
- **YAML 语法与 diff 检查**：
  - [自动] 上述命令内含 `yaml.safe_load` 解析（PyYAML 6.0.5）→ 退出码：`0`，输出 `yaml.safe_load: OK`。
  - [自动] 执行目录：工作区根；`git diff --check` → 退出码：`0`；无空白/冲突标记问题。
  - [自动] 执行目录：工作区根；`git diff` 核对 → 仅 `.github/workflows/android-apk.yml` 第 49–52 行新增 2 行（`with:`、`packages: platform-tools`），0 删除；其余步骤未变。
- **关键条件与禁止结果**：
  - 真实触发证据（本轮通过 gh 重新取证）：`gh api repos/ccyy-lyx/NBot/actions/runs/51061081984` → `conclusion=failure`、`head_branch=main`、`head_sha=3439131bf8ff2880134fcdb2e0727990ef09bb9b`；`gh api repos/ccyy-lyx/NBot/actions/runs/51061081984/jobs` → 第 5 步「配置 Android SDK」`failure`，步骤 6~9、11 `skipped`；`gh api repos/ccyy-lyx/NBot/actions/jobs/157657284974/logs --allow-escape-sequences` 匹配到 `sdkmanager tools` → `Warning: Failed to find package 'tools'` → `failed with exit code 1`（命中 3 行，命令退出码 0）。
  - 上游默认值证据：`gh api repos/android-actions/setup-android/contents/action.yml?ref=v3` 显示 `packages` 的 `default: 'tools platform-tools'`；同版本 README 写明默认值即 `tools platform-tools` 并对应 `sdkmanager tools platform-tools`。
  - 修后本地核对：解析结果中 setup-android 步骤 `with.packages == 'platform-tools'`（不含 `tools`）；`git diff` 仅 2 行新增，签名/验签/清理/上传步骤零改动（禁止结果：不得改其他步骤、不得把 `tools` 留在 packages 中、不得放宽验签或清理——均未触发）。
- **无法仅凭命令验证的项（转交人工）**：
  - GitHub Actions 真实运行需要推送/合并后触发；本轮按约束只做本地提交、未推送，无法在本地执行 ubuntu-latest 上的 `sdkmanager platform-tools` 与完整 APK 打包签名链路。需由研发主管合并/推送后触发 `Build Signed Android APK`，按第一部分第 3 节复测。
  - 若后续步骤（Capacitor 同步、Gradle 下载 build-tools/platforms、签名等）出现新的失败，属于本次两行改动之外的问题，需另行取证排查。
- **缺陷复用候选**（待审批，未改工作流源仓库或 `.agents/`）：
  - 触发条件：CI 工作流使用第三方 action 时未显式指定/固定其包或依赖清单，沿用会随上游漂移的默认值；上游 SDK 仓库移除旧包（如 Android SDK legacy `tools`）后默认行为失效，步骤直接失败。
  - 应保持结果：工作流显式声明实际需要的依赖包，不依赖可能被上游移除的默认清单；配置改动只影响依赖安装步骤，不改安全/验签/清理逻辑。
  - 归类：跨项目通用失效模式（外部依赖/CI 工作流配置类，可考虑补入历史缺陷 `IO` 或 CI 配置类条目）；仅作候选记录，待审批后再决定是否回填规则。
