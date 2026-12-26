# NBot 二期方案设计

> 2026-12-25 · 阶段 2 定稿（第 8 轮独立设计终审通过 `F0A70108…`，主人在事项 85 `e1314` 确认定稿，附 `e1307` 阶段 2 书面风险例外）。第 8 轮过审原版 SHA-256 `FC43CC05D3448B5FE9D21646C6E11857506D38F0AE467DCF8F0708B567B3634E`。依据 [定稿需求](01-NBot二期-需求说明.md) D-01～D-55、场景 1～50 和 [项目基线](../../.agents/rules/项目基线.md)。Q-08～Q-16 已拍板（主人接受推荐方案及对应代价，依据事项 85 e1298）。主人已批准进入阶段 3 切片规划。隔离实测边界见 §7.5。
>
> 第 1～4 节供主人判断使用效果与代价。第 5～7 节供开发和审查核对。若前后含义冲突，以前半部为准并停下请主人裁决。路径以 NBot 根目录为准。

## 第一部分　通俗方案说明

### 1. 一句话看懂怎么实现

家人打开 Chat 就能问事、找回多年以前的原话、做图或视频。主人还能从同一处找项目团队或巡检服务器。NBot 先看是谁、在哪段对话、这次允许做什么，再把事情交给对应的助手，结果回到原来的消息或任务。

| 交付范围 | 你能用它办什么事 | 怎样看出办对了 |
| --- | --- | --- |
| P2-1 家庭聊天优先 | 首次有人带着配，家人可以用自己的助手。管家先读开放通知，再查天气。聊天多年以后仍能按人和时间找回依据。 | 搬家前钥匙在书房，现在在玄关。两处都能打开出处。纠正后按新说法回答，要求忘记后立刻停用。 |
| P2-2 项目团队 | 在手机选办公室电脑的轻舟商城，把订单搜索和导出交给主管。每个项目有自己的分工、进度和预算。 | 搜索通过但导出多了一单，就能看到哪项失败。点进原任务看文件和检查记录，等原助手停笔才能接手。 |
| P2-3 家庭协作 | 飞书收发、朗读、群内任务板和长期目标。主人能把自己选定的一小段需求交给项目，也能在 Chat 直接找工作岗位。 | 手机答过的待办在电脑也显示已处理。家人留在家庭群，工作内容只到主人核对的项目。 |
| P2-4 受控操作 | 主人登记多台服务器，授权指定应用，按需开放外部工具，多语言使用，预览办公文件的新副本。 | 电脑关机仍可巡检生产机。说“重启香港机”会先请你选机器，再查现场，最后请你逐次批准。电脑上的操作可随时停止并由本机接手。 |

二期交付全部 20 项家庭记忆、原工作能力第 1～8 与第 11 项，以及 24 项原生助手能力。自动巡视工作、独立成果中心、实时画面接管、录制学技能、持续双向同步等八项原生扩展、创作画布与全自动成片留在三期。文字分镜只作建议。批量付费创作、跨电脑自动搬任务和项目文件、自研通用编程助手均在本期范围外。

### 2. 技术路线与选型决定

沿用项目基线。网页、Windows 桌面和安卓共用界面。云端中枢保存原话、决定和任务，家庭管家借助 Pi（按结果安排下一步的工具）办事，Hindsight（自己部署的记忆整理服务）帮忙找线索。项目工作由指定电脑上已登录的助手执行。D-28、D-32、D-53、D-55 已确定这些路线，本轮没有新增选型决定。

| 已确定的做法 | 使用与维护代价 |
| --- | --- |
| 云端办家庭事务，单独维护记忆服务 | 开发电脑关机也能用。需要维护整理服务、核算它用掉的费用并验证备份。服务暂停时仍能聊天、搜原话、改正或要求忘记。 |
| 本地项目继续用主人指定的电脑和助手 | 文件留在原电脑。电脑掉线时保留草稿，上线后先核对上次做到了哪一步。各款助手能否回到原对话要逐款核对。 |
| Windows 安装时按需补浏览器运行环境 | 电脑已有 WebView2（显示桌面界面的组件）就直接装。缺少时需要联网或先手动补装。安装包仍带着启动本地助手所需的 Node.js。 |
| 运维由云端专用入口连接服务器 | 主人把公钥贴到指定服务器。私钥（代为登录的秘密凭证）只在后台加密保管。换地址、撤权或现场变化都要重新核对，共用一把密钥时吊销会影响所有关联机器。 |

现有聊天、搜索、记忆、工具、项目审批、费用和备份承担原有职责。新增入口都要同时顾到直接发送、排队、重试、定时任务、提醒、旧链接及换账号后的结果。主人可以管理全家普通聊天记录，助手回答问题时只能取当前对话允许使用的资料。

### 3. 界面原型与使用效果

打开 [正式离线原型](原型/p2-formal-prototype.html)。顶部切换桌面或手机、跟随系统或浅深主题、主人或家人、正常或空态或异常。黄色标签表示示例假设。按钮演示当前页面里的状态变化，刷新可重置，地址、公钥、执行结果和费用都是演示数据。

**首次配置**。按主人确认的三步流程，先选使用起点，再集中配置，最后检查结果。

1. **选择使用起点**。选“先和家人聊天”或“先做项目”，也可点“稍后再配”。先做项目时可直接进入 Code，按所选电脑核对项目、编程助手和预算。
2. **连接服务与配置模型**。点“添加模型提供商”，每家只需填写一次名称、接口地址、接口格式和密钥。获取清单后，按用途先选模型提供商，再选该家可用的模型。可以从一家开始，缺哪种能力就添加另一家。例如在原型里用“日常助手”做文本聊天和语音输入，用“创作工坊”生成图片与视频，回复由本机朗读。首次有多个聊天模型时，会先给一条建议。例如“推荐聊天演示 · qwen-plus。示例清单已确认它支持连续对话，适合和家人接着聊。”依据不足时显示“能力待核实，请自行选择”。你可以改选其他模型。点“试聊”后，先看接收方、模型和可能的费用，金额未知会明说。你确认后才发送一次示例问候。
3. **配置检查与完成**。点“保存并检查”，逐项核对模型提供商、完整模型名和实际状态。仅文本通过试聊即可完成。聊天未选、待试或失败时，可返回修改或稍后继续，入口持续显示缺项，收到所选文本模型的真实回复后才能标记家庭配置完成。其他项按“已保存，待验证”“稍后再配”“本机可用”或“需要处理”显示。检查页只读，点“上一步”可修改。检查和返回不会自动试用。以后在“设置 → 模型与服务 → 模型提供商”查看同一份选择，添加或编辑各家连接。

**切步与朗读**。点侧栏的“配置检查与完成”或手机的“看结果”只查看已保存的选择。有草稿时，“留下保存”让你回到刚才点的按钮继续编辑，“放弃修改”才丢弃草稿。要保留新选择，请点“保存并检查”。朗读默认用本机。开启云端前先核对谁会收到文字、谁可以使用和可能的费用。原型以“仅主人”为例。点“改用本机”并保存后，原来的模型提供商和完整模型名还在。要删掉选择，另点“清除模型”再保存。

**可以试一下**。把文本聊天从“日常助手”换到“创作工坊”。即使再选同名的 qwen-plus，也需要重新试聊。切到异常态查看创作服务连接失败时的提示，日常聊天和语音输入仍可用。系统会请你修复连接或手动重选，避免把内容发给意料之外的服务。

编辑模型提供商时，先看哪些用途正在使用它。可在“离线返回示例”里试空清单、密钥失效、连接失败、超时和视频下架。改地址要重新填密钥。试用新连接失败，原来能用的配置仍可用。切页时选择“留下保存”可继续编辑，“放弃修改”会回到已保存的内容。 新连接先点“试用并核对用途”，成功后再确认切换。要换回原连接，请重新填写并核实。展开“停用或删除模型提供商”，核对受影响的用途、家人助手和待发项。停用后未发任务结束，已经发出且回执不明的只查本地记录。重新启用要再次核实、确认。删除前先解绑，历史来源和费用仍可查。

**其他演示入口**

1. **主人巡检**。Chat → 运维 Bot。对照东京主站和香港中转 A 的磁盘与容器。点“重启香港机”，看到两台候选，选中后核对环境、地址、完整命令和影响。切到异常态看“结果待核对”，点“只读核对现场”。 输入“重启香港机并格式化数据盘”时，整条请求直接拦截，旧审批卡失效。
2. **主人管钥匙**。设置 → 安全与备份 → 第三个分段“服务器与密钥”。在家用存储生成示例密钥，复制公钥，验证连通，试点吊销。上方可展开登记表。该分段按本次指定排第三。
3. **妈妈建助手**。家人视角 → Chat → 新建我的专属 Bot → 填入示例。试改“每日英语练习”的用途，从五个徽章中选一个，保存后进入单聊。试加入家庭群会看到原因。排队一条，再切主人到设置 → 记忆与家庭 → 家庭成员与权限，关闭“允许家人自建 Bot”或撤回“家人默认安全聊天模型”。回到妈妈的助手，查看停用提示，删除前能看到清理范围。 改选或重新指定安全模型后，主人逐个确认助手，妈妈回到原会话核对待发内容，再点确认发送或放弃。也可用“载入两位旧助手与排队消息示例”对比已确认与仍暂停的助手。
4. **撤销整理**。Chat → 记忆状态 → 撤销本次整理。先看撤回、保留和冲突原因，确认后仅去掉本批自动整理的贡献。周五接送有独立确认，车匙位置仍以本人后来的更正为准。

#### 3.1 界面与体验

**设计简报**

| 项目 | 设计取向 |
| --- | --- |
| 产品 | 一家人共用的聊天与工作中枢。 |
| 使用者 | 日常用手机的家人、管理多个项目和多台服务器的主人。 |
| 高频任务 | 打开即聊，查出处，补充要求，核准一次操作，回原任务收结果。 |
| 气质 | 保留已确认的浅色薄雾、深色静态四向微光和磨砂层次。长内容优先清晰，风险提示贴着执行目标。 |
| 唯一识别点 | 几何 N 折线和右上智能节点。头像与导航沿用同一套简约线条。 |
| 构图与视口 | 宽屏 1440×840 左侧找人、中间办理、右侧按需展开。手机 390×844 单列，关键决定与命令放在同一张卡里。 |

**视觉令牌（页面共用的颜色和尺寸）**。项目基线当前到第 6 节。视觉依据为 D-24、D-50～D-52、主人确认的主干和本页所链原型。沿用既有组件与排版。新内容只增加任务需要的主机状态条、点选候选、审批内容、个人创建表单和成员策略。

| 用途 | 共用取值与交互要求 |
| --- | --- |
| 背景与表面 | 浅色 #EEF4FD → #F6F8FD → #FDF1EF，深色 #0B152A → #101933 → #1E1439。钴蓝、青、紫、玫色静态微光。浅色白玻璃 60% 或 80%，深色 #182440 50% 或 #202F50 68%，模糊 22px、饱和度 165%、顶部 1px 高光。正文面板 #FFFFFF / #141E33。 |
| 文字及操作 | 主文 #1A1F2B / #F4F7FF，次文 #4D5D73 / #C0CEE6。主蓝 #0071E3，辅助链接 #005EBD / #92C8FF。深浅背景上分别复核文字对比，白字小按钮用 #0563CA。成功 #15803D / #4ADE80，等待 #A14A06 / #FBBF24，生产或拦截 #B91C1C / #FCA5A5，创作 #6D28D9 / #C4B5FD。标签同时写明状态。 |
| 字体与空间 | 系统中文无衬线，优先苹方、微软雅黑，数字等宽。标题 20～24px 粗体，正文 14px、行高约 1.6，辅助 12～13px，代码 Consolas 等宽 12～13px。间隔 4/8/12/16/24px，行项圆角 11～14px，面板 16～20px。面板阴影下移 4px、模糊 14px。长标题可省略并展开，审批目标和命令完整折行。 |
| 标志与徽章 | N 标志在 56、38、26px 核对。等边圆角方形、半透明底、细亮边、单色符号。沿用屋檐、星枢、双人、画框、视频、暖碗、叶脉与八个项目岗位的十五枚徽章。运维复用蓝色设备栈。自传头像优先。群图固定等宽高，禁止拉伸。 |
| 反馈与可达 | 开关立即显示生效范围，展开让来源就地出现，排队条随状态增减，抽屉指明去向。约 140 毫秒过渡。系统减少动态效果（prefers-reduced-motion）下直接切换，内容和操作照常可用。键盘打开抽屉或弹层时焦点进入首个可操作控件，Tab/Shift+Tab 只在当前层循环，Escape 关闭，处理或关闭后回到原触发控件。焦点线 2px，手机主要触控区 40～48px。正文对比目标至少 4.5∶1，大字、图标和焦点至少 3∶1。 |
| 参考与新增依赖 | 按基线第 2 节，开关与抽屉可参考 Motion Primitives、Animate UI。Cult UI、React Bits、Aceternity UI、libraries.dev 仅供查阅。新增界面依赖为无。原型使用内联样式和脚本近似动效，实现时按基线选型。 |

#### 3.2 页面区域与核心交互

| 入口与焦点 | 正常时 | 等待、空白、异常或无权 | 演示假设 |
| --- | --- | --- | --- |
| 首次配置 | ① 选起点 → ② 添加一家或多家模型提供商，按五种用途分别选模型提供商和模型 → ③ 核对结果，按已验证情况完成或续办。识图、记忆和工具另按实际能力核验。 | “正在获取可用模型”“请检查授权”“稍后再配”。无配置可跳过，缺少某项时可使用已就绪项目。 | 离线清单仅为演示。正常态示例已试聊，空态可从头填写。 |
| 模型提供商与家庭成员设置 | 设置搜索进入同一份配置。主人核对每家的名称、地址、接口格式、用途和完整模型名。家人默认安全聊天模型同时选定来源。 | 异常只提示受影响项。家人只见开放的助手与个人偏好，缺服务请主人配置，管理直链显示“无访问权限”。 | 两端均可用键盘选择、返回和确认。切页提示默认聚焦“留下保存”，按 Esc 回原入口。改选、停用和删除见第 4.1 节。 |
| Chat 总览 | 中央输入、置顶与最近、可折叠分组、铃铛。仅有待答、待批、完成待看或异常时浮现任务条。宽屏最多两窗，手机一窗。铃铛内的 Code 待批卡直接展示目标电脑、项目和作用范围，卡内一次操作完成同意或拒绝，仍保留去 Code 原任务详情入口。 | 首次直接输入。回复中显示排队、立即插话和停止本轮。无权时关闭旧详情。 | 主人已有一项待批 |
| 记忆与创作 | 从原消息查来源、纠错、撤销。看原话、优化稿和手改稿，确认后在原处收作品。 | “已保存，待整理”“未查全”“结果待核对”。缺素材可重选。 | 示例作品与记录 |
| Code 工作台 | 顶部单行电脑、项目、工作树（任务所用的那份文件）。岗位主聊和活动任务在左，右侧详情默认收起。思考摘要、工具分别折叠，代码、改动和文档可查。 | “未指定工作树”“上次确认”“该电脑已离线，草稿已保留”。 | 办公室电脑和家中笔记本 |
| 设置与助手 | 桌面三组六项，每次只显示当前项，最多三个分段。手机从状态摘要进入详情。关键词直达，离开未保存表单先选择留下或放弃。 | 搜索无结果可清空。家人仅通用与外观、我的记忆。越权旧链接显示“无访问权限”。 | 家人示例为妈妈 |
| 个人专属助手 | 名称、用途备注、人设、头像。五选一、全库或上传。保存即单聊。 | 空名称和用途时给通用图标。无权生图时隐藏生成入口。停用后可核对清理范围。 | 演示采用全家开关，妈妈未获生图权限 |
| 服务器与密钥、运维对话 | 主人登记、生成、复制公钥、核验、吊销。巡检按机列结果，歧义先选，审批逐次确认。 | “正在核对现场”“请先登记”“连接前已拦截”。结果不明只查当前状态。 | 成功与失败样本合并展示，多列一台香港测试机和一台家用机 |

高危破坏和无法确认安全的混合指令在选机前整条拦下。普通操作按下图办理。
```mermaid
flowchart TD
 A["打开原对话或任务"] --> B{"此刻还有权办理吗"}
 B -->|否| C["停止后续操作，收起无权内容"]
  B -->|是| R{"含高危破坏或未知运维动作吗"}
  R -->|是| X["整单拦截，旧卡失效"]
  R -->|否| D{"目标与依据清楚吗"}
 D -->|否| E["只列有权看到的候选，请本人选择"]
 E --> B
 D -->|是| F{"需要本人确认吗"}
 F -->|是| G["展示目标、内容、去向与影响"]
 G -->|拒绝| H["保留原状"]
 G -->|同意| I["再次核对权限、现场与本次决定"]
 F -->|否| I
 I -->|已变化| B
 I -->|有效| J["办理一次，结果回原处"]
  J -->|回执中断| K["结果待核对，失权或来源停删后只查本地"]
```

### 4. 局限、风险与待确认事项

| 最容易出错的操作 | 影响 | 使用者会看到的恢复结果 |
| --- | --- | --- |
| 同名亲属、私聊转共享、换机恢复旧记录 | 答错人，已忘内容又出现 | 先选人、时间和原话。本人确认哪句才共享哪句。旧备份缺最新决定时暂停引用。忘记后 30 天内可核对找回，永久清除需另行确认。 |
| 读扫描件、改稿、两端点生成 | 资料发错地方、重复付费 | 识别前看接收服务。旧稿失效，保留手改。查不到结果就保留原单，停止后仍可核对已发生的费用。 |
| 跨电脑派活、切助手、并行合并 | 同名项目写错、冲突覆盖成果 | 原电脑离线就等原机，副本失败只能查看。冲突时主项目回到本次合并前，双方改动留在各自副本，取舍请主人决定。 |
| 项目达到暂停金额 | 在途费用迟到，最后账单可能超出 | 同项目暂停新增付费请求，已知金额和未知次数分列。主人调整后再确认继续。 |
| 家人助手排队后撤权、旧飞书窗口收到结果 | 未授权调用、私人资料误发 | 已排队的在执行前拦下，已发出的核对原记录，撤权或模型提供商停删后仅查本地，迟到回执仅供受限对账，交付另核，权限失效处停止展示。删除专属助手保留个人通用和家庭共享记忆。 |
| “重启香港机”、误用旧服务名或操作中断 | 错机停服、重复重启 | 包含高危破坏或未知操作就整单拦截。普通重启先选机器，再现场查服务名。生产每次都要点“本次同意”。备份失败就停。断线后明确显示“结果待核对”，主人查清后再决定。 |
| 缺 WebView2 又断网 | 安装后白屏或丢掉原有设置 | 安装前提示“缺少 WebView2 浏览器运行时，联网后重试，或先手动安装再重试”。原程序、偏好和授权目录完好。 |
| 换地址、停用或删除模型提供商 | 可能把旧密钥或家人的消息发错地方，也可能把已接单的作品再付费生成一次 | 换址重填密钥，失效后拦住新发送。查不到结果时保留原单和已知费用，显示“结果待核对”。受影响用途请主人核对，其他家仍可用。 |

**独立核对进度**。切片规划员先后固定 65 条和 21 条场景，设计者已逐条核对。第 6 轮独立复核已核销换号泄露草稿等六项修订。九项业务规则已确认。本机八款助手中五款已实际交接，接入限制见第 6.4 节。云端联跑和旧备份恢复缺少同规格隔离主机。第 8 轮独立设计终审通过，主人已在事项 85 `e1314` 确认阶段 2 定稿并批准进入阶段 3。`e1307` 仅适用于阶段 2，后续必验项见 §7.6。

| 编号 | 状态 | 事项 | 本文采用 | 调整位置 |
| --- | --- | --- | --- | --- |
| Q-01 | 获批按默认推进 | 扫描件 | 优先现有识图，可选专用文字识别 | 家庭材料读取 |
| Q-02 | 获批按默认推进 | 岗位名称 | 八个默认岗位可改名，另有全局小助理 | 团队模板 |
| Q-03 | 已拍板 | 首个平台与朗读 | 飞书优先，本机优先，云端默认关 | 家庭联动 |
| Q-04 | 已拍板 | 外部和电脑权限 | 默认关，主人核对后开通与撤销 | 安全与备份 |
| Q-05 | 已拍板 | 预算 | 每项目选提醒或暂停 | 用量与预算 |
| Q-06 | 已拍板 | 遗忘 | 即时停用、原话按权可读、30 天内找回 | 记忆状态 |
| Q-07 | 已拍板 | 工作范围 | 二期九项，三期四项 | 第 1 节 |

#### 4.1 本轮九项业务裁决

Q-08～Q-16 已拍板（主人接受推荐方案及对应代价，依据事项 85 e1298）。以下按 01 §5 执行，Q-01～Q-07 沿用原决定。

| 编号 | 状态 | 使用效果与代价 | 对照场景 |
| --- | --- | --- | --- |
| Q-08 | 已拍板（主人接受推荐方案及对应代价，依据事项 85 e1298） | 逐条撤销本批自动整理的贡献，保留后来更正、单独确认和其他有效依据。已遗忘、撤权及永久清除的内容持续停用。展示撤回项、保留项、冲突与原因，部分撤销后可能仍有本批涉及的事实有效。 | AC-052 |
| Q-09 | 已拍板（主人接受推荐方案及对应代价，依据事项 85 e1298） | 以已核实的 Windows 64 位离线整包 NBot_0.1.0_x64-setup.exe 为基准，体积至少减少 40%。保留同等功能和内置便携运行环境，真实安装、升级均须通过。每次发布对账范围和工具差异，详见 §5 K08。 | AC-057 |
| Q-10 | 已拍板（主人接受推荐方案及对应代价，依据事项 85 e1298） | 简体中文与英语，桌面客户端、宽屏网页、安卓、窄屏网页共用文案。覆盖首次引导、Chat、Code、设置、审批及加载、空态、错误和无权提示。缺译显示中文并登记缺项。用户原文、代码、路径及外部助手原始输出保持来源文本。代价为双语维护和四端复验。 | AC-049 |
| Q-11 | 已拍板（主人接受推荐方案及对应代价，依据事项 85 e1298） | 二期对清空系统目录、格式化、可能破坏登录的 远程登录或防火墙改动、无可验证恢复依据的数据销毁等高危破坏类全部硬拦截，混合请求整条拒绝，旧卡失效。普通可逆维护仍每次审批、只执行一次，生产禁止免审，全环境禁止超时自动批准。代价是这些高危事项需主人另行处理。 | AC-059 |
| Q-12 | 已拍板（主人接受推荐方案及对应代价，依据事项 85 e1298） | 停用前列出用途、家人助手和待发项，确认后保留失效选择，终止未发任务。删除须先解绑和处理依赖，再移除连接与密钥，保留历史来源与费用记录。重新启用要复验、重新确认，同名新建要重选。代价是修复后需重新提交。 | AC-073～075、078 |
| Q-13 | 已拍板（主人接受推荐方案及对应代价，依据事项 85 e1298） | 失去原授权或连接停用、删除后只查本地记录，迟到回执只供受限对账，交付另核。回执不明时显示“结果待核对”，禁止自动重发、改投或向失权者交付，可能需主人另找原服务核实。 | AC-076、078 |
| Q-14 | 已拍板（主人接受推荐方案及对应代价，依据事项 85 e1298） | 改选或撤回后再指定时，主人逐个确认旧助手跟随或复启，使用者看清待发送范围后另行确认旧会话内容与排队消息。代价是各方多一步操作，旧消息不会自动转发。 | AC-078～079 |
| Q-15 | 已拍板（主人接受推荐方案及对应代价，依据事项 85 e1298） | 家庭线只有文本试聊收到真实回复才标完成。未选、已存待试或失败都可稍后继续，入口会持续提示缺项，期间无法标完成。其他四项可后补。 | AC-080、082 |
| Q-16 | 已拍板（主人接受推荐方案及对应代价，依据事项 85 e1298） | 新连接先试用，各受影响用途重新核实后由主人确认切换。试用失败保留原可用连接。切换后验证失败或日后失效时暂停受影响项，回退需重新输入并核实原连接。代价是切换慢，可能短暂停用。 | AC-067、069 |

首轮 65 条中，14 条触发补齐，其中 4 条涉及业务裁决。新增 21 条中，3 条直接覆盖，18 条触发方案或原型补齐。核对记录见验收场景第 2 节、第 3.2 节与本文第 7.6 节。 **云端验证延期（事项 85 e1307）**　2026-12-25 主人书面选择「先在现有测试服上仅预演旧备份数据库部分，云端 ARM64 与 Hindsight 风险由我书面接受留到后续验证」。目前缺少 ARM64（目标云主机架构）2 核 24 GB 隔离主机。对话、记忆和数据库三项服务一起运行时资源是否够用、记忆服务停机后能否补齐处理、从旧备份重建记忆会不会让已忘内容重现，仍须在目标机实测。这次只允许阶段 2 延后这两组验证（DR-02、DR-04）。目标机就绪即补测，阶段 4 和 5 仍须核验，两组都通过才能上线。

---

## 第二部分　技术方案与开发对齐附录

### 5. 核心指标取数与计算口径总表

按 `01` §3.1.3、§3.1.10、§3.2.13。所有调用、报表、任务卡和导出共用本表。统计先鉴权，再筛选、去重和聚合。时间统一存带时区时间点，查询按所选时区左闭右开。金额只给主人，按币种分别展示。以下 K 编号与记忆 M 编号独立。

| 编号与展示 | 数据与筛选 | 唯一计算规则 | 单位、精度及缺失 |
| --- | --- | --- | --- |
| K01 Chat 用量 | chat_usage_ledger，按今日、近 7/30 天或自定义、成员、会话、Bot、实际模型、用途、状态 | 以 request_id 去重。按 started_at 归期。各已知输入、输出、缓存读写分别求和。缓存子集不再加进总量。每次真实重试独立记，回执重放合并。跨会话整理以来源集合计一次。 | 次、token 整数。异常、中止、未核实分列。缺量标未知，无样本显示暂无调用。 |
| K02 估算与实收 | 每次真实调用和开始时最近生效的单价快照 | 优先已核实的同笔实际金额，否则 round6((输入×每百万输入价＋输出×每百万输出价)/1000000)。服务另计缓存或按件时按互斥的计价分项数量×当时单价求和。分项未知则整笔估算未知。 | 十进制定点 6 位，展示按币种取舍。零须有免费依据。旧 helper computeUsageCost 会将缺项按零处理，须先验证完整性，再复用 pickEffectivePrice、roundCost。 |
| K03 项目与任务 | 按电脑、项目、任务、岗位、助手、模型、用途过滤 usage 表与原始凭证。区分订阅、按量与未知 | 按真实调用唯一标识取最新有效结算。累计型按同源同周期连续快照取本次减上次，起点可证才从零算。父含子取父总额、子只展开。缺连续性、回退或覆盖关系不明挂待核。已知小计＝去重后已知金额之和，未知笔数另列。 | 分币种，订阅与上下文占用单列。累计 2、5 含子 1 再重复报 5，另一次无价，显示已知 5、未知 1。 |
| K04 预算 | 项目、币种、设置时区、日或月起点、有效阈值，取 K03；按消费发生时间归期 | 已知小计 ≥ 提醒值，按项目、周期起点、币种与阈值只提醒一次。已知小计 ≥ 暂停值，暂停新付费及无法证实免费的调用。任一阈值可单独启用。 | 未配置显示未设置保护。晚到归原周期。更改设置后按当前规则复核，主人确认续办一次。 |
| K05 跨年生活事件 | 当前可见、身份已核实、实际发生时间段与查询段相交，按人、主题、地点 | COUNT DISTINCT 事件稳定编号。跨年可在两年展示，跨年合计只计一次。计划、取消与已发生分列。补录按发生年，日期不明单列。 | 次。缺年列覆盖范围和缺口，不推断未发生。 |
| K06 记忆对照 | 同一脱敏题集、相同模型、权限、版本化期望，分别跑一期、二期基础、二期启用 Hindsight | 按题号分别计正确依据、正确回答、错人、错时、应拒却猜、撤权泄露。逐题保留耗时、K01/K02、原话补查及排除原因。指定事实逐条命中，错人错时、越权、复活或重复计数任一发生即该例失败。 | 题、次、毫秒、原币种。分母为实际完成题数，零题标未测；另报年份、条数、实际查找范围、未测与迁出复测。 |
| K08 安装包字节变化 | Windows x64 正式离线整包 `NBot_0.1.0_x64-setup.exe`，`333,515,381` 字节，SHA-256 `5586459E01F8E515FA8DBD3C7AB8FCE687AE4771347CA745BF59DA01EB4DE80C`，含离线 WebView2 和便携 Node。候选同架构，记录包名、来源、字节与指纹 | (旧包总字节数−候选包总字节数)÷旧包总字节数×100%，另报 WebView2、Node 和 Worker 资源项 | 用原始字节判断，显示百分比。Q-09 降幅 ≥40%，候选最多 200,109,228 字节，增加 1 字节即未达标 | 基准不符标“基准待核”。逐版核对同等功能、便携运行环境、工具版本和压缩差异，真实安装与覆盖升级全通才通过 |
| K07 运行状态 | 当前账号有效待办、步骤和巡检快照 | 铃铛按有效待办 ID 去重，完成待看与异常按任务版本合并；工具按实际发起数计，含并行；岗位整理仅完整交代与答复成对计轮。磁盘占用为已用字节除以可核实总字节，容器报运行数和总数。 | 次、轮、整数百分比。分母为零或失联标未知，过期显示采集时间。 |

### 6. 数据模型、契约与目录规划

#### 6.1 数据结构与存储设计

**部署与存储**。家庭自部署单 Hub，Oracle Cloud Linux ARM64 2 核 24 GB，Node.js 24、Fastify 5、Drizzle 0.40 系、Zod 3、PostgreSQL 16。静态前端 React 19 / Vite 6 / Tailwind 4，Tauri 2 Windows x64 内置 Node Worker，安卓 Capacitor 7。覆盖多成员、同一主人两台及以上电脑、每项目多岗位、多台服务器、十几年样本、桌面双窗。台账分页，按批次逐机取数。规模按实际样本记录，不扩展为多租户集群、高可用切换或吞吐承诺。

Pi 官方核心在 Hub 进程内限权调用，完整 Pi 作为独立本机编程助手。Hindsight 按已拍板的 D-32 在受限内网自托管，独立服务账号、数据卷和库，与 NBot 主库隔离。上游服务只保存可重建的获准投影。主库保存权威原文、范围、版本、变更、来源和迁出清单。大对象落私有存储，库内仅放受控引用与摘要，异地备份需覆盖对象及清单。按 §6.5 验证恢复。

**现有对象与兼容**。以 `apps/server/src/db/schema`、`apps/server/drizzle` 为准。业务元数据用关系列，变参用按 kind 校验的 JSON 对象。下面是候选 Schema，可对现有主表已具备的 PG16 库解析，供迁移设计核对，本阶段仅作文本。所有 id 使用服务端 UUID，rev 单调增加，时间点 timestamptz，带 NULL 为可缺，其他列必填。多态引用要在同一事务核对类型、归属、存在性和版本，对应资源删除时保留不可读墓碑或按确认范围清理。外部地址和名称只作展示或配置，禁止作为授权主键。

| 原有对象 | 复用与兼容条件 |
| --- | --- |
| users、user_sessions、member_profiles、provider_configs、model_routes | 每家模型提供商一条 provider_configs，以 id 区分同名来源。各自保存名称、kind、base_url、api_key_enc、api_key_mask、models_json、family_models_json、model_caps_json。按用途在 model_routes 保存 provider_id 和完整 model_name。已有单家配置直接沿用，保留原绑定。现有 0002_chat_base.sql 的用途检查和 packages/shared/src/chat.ts 的 ModelPurposeSchema 仅有 chat_default、memory_extract、asr_voice。沿用聊天、转写，保留独立记忆用途。图片、视频、云端朗读分别扩展为 image_generation、video_generation、speech_synthesis，见 §6.5。 |
| bots、conversations、conversation_members、chat_messages、chat_conversation_summaries、chat_tool_calls | 0002 的 visibility 仅允许 owner_only / family_shared。增设受限归属映射，底行始终 owner_only，先排除受限行再做普通主人/共享查询。专属入口按映射读取。旧版本无法识别时按 §6.5 拒绝开放。成员创建不接受通用 Bot 管理字段。 |
| memories、chat_usage_ledger、chat_model_prices | 保留 tier、owner_user_id、bot_id、source_message_id 与原文。新事实以版本和来源分片表达。用量沿用 request_id 唯一，补调用快照供 K01～K04。 |
| worker_device_bindings、worker_nodes、authorized_projects、code_sessions | 以安装标识、设备修订、数据代、工作区、授权根和会话为锚点。普通会话保持原归属。全局小助理主聊天独立于工作区，选项目后才关联项目执行会话。 |
| code_messages、code_session_events、code_turn_runs、code_send_queue、code_approvals、code_questions、code_permission_rules、code_subagent_runs、code_session_handoffs | 复用原消息、事件、审批、规则、执行回执与恢复。工作卡引用原件。新增任务层只记跨会话关系和业务决定。历史缺失显示未记录。 |
| backup_configs、backup_runs、backup_restore_data_epoch、code_attention_permission_state | 沿用维护控制面和代际切换，恢复时保住本机当前控制信息。 |

**新增实体定义**。下列 SQL 分组共用一份清单。索引先覆盖唯一性、按主体和目标查状态、按时间取增量。JSON 字段按 §6.2 的封闭字段集解码，拒绝未知属性、凭据和无界输出。加密密文仅凭据专表可持有。索引键不含明文日志。

```sql
-- 通用操作、可追溯回执与脱敏对象
CREATE TABLE p2_operations (
  id uuid PRIMARY KEY, actor uuid NOT NULL REFERENCES users(id), kind text NOT NULL,
  target_id uuid NOT NULL, origin_id uuid NOT NULL, epoch uuid NOT NULL,
  request_id uuid NOT NULL, request_digest text NOT NULL, binding jsonb NOT NULL,
  state text NOT NULL, rev bigint NOT NULL DEFAULT 1, result_ref uuid NULL,
  remote_ref text NULL, expires_at timestamptz NULL, updated_at timestamptz NOT NULL,
  UNIQUE(actor,epoch,kind,request_id)
);
CREATE INDEX p2_op_queue ON p2_operations(state,updated_at,id);
CREATE TABLE p2_steps (
  op_id uuid NOT NULL REFERENCES p2_operations(id), step_no integer NOT NULL,
  target_id uuid NOT NULL, effect_id uuid NOT NULL UNIQUE, state text NOT NULL,
  observed_rev bigint NOT NULL, summary text NOT NULL, recorded_at timestamptz NOT NULL,
  PRIMARY KEY(op_id,step_no), CHECK(octet_length(summary)<=8192)
);
CREATE TABLE p2_decisions (
  id uuid PRIMARY KEY, op_id uuid NOT NULL REFERENCES p2_operations(id),
  reviewer uuid NOT NULL REFERENCES users(id), purpose text NOT NULL, rev bigint NOT NULL,
  scope_digest text NOT NULL, expires_at timestamptz NOT NULL, answer text NULL,
  decided_at timestamptz NULL, UNIQUE(op_id,purpose,rev)
);
CREATE TABLE p2_assets (
  id uuid PRIMARY KEY, scope_id uuid NOT NULL, origin_id uuid NOT NULL,
  object_key text NOT NULL UNIQUE, media_type text NOT NULL, size_bytes bigint NOT NULL,
  digest text NOT NULL, state text NOT NULL, rev bigint NOT NULL, CHECK(size_bytes>=0)
);
-- 首次使用、成员策略与受限助手
CREATE TABLE p2_setup (
  actor uuid NOT NULL REFERENCES users(id), purpose text NOT NULL, state text NOT NULL,
  selection jsonb NOT NULL, rev bigint NOT NULL, checked_at timestamptz NULL,
  PRIMARY KEY(actor,purpose)
);
CREATE TABLE p2_family_policy (
  subject_id uuid PRIMARY KEY REFERENCES users(id), enabled boolean NOT NULL DEFAULT false,
  provider_id uuid NULL REFERENCES provider_configs(id), model_name varchar(128) NULL,
  rev bigint NOT NULL, CHECK((provider_id IS NULL)=(model_name IS NULL))
);
CREATE TABLE p2_bot_scope (
  bot_id uuid PRIMARY KEY REFERENCES bots(id), principal uuid NOT NULL REFERENCES users(id),
  kind text NOT NULL CHECK(kind IN ('personal','ops')), state text NOT NULL,
  avatar_asset uuid NULL REFERENCES p2_assets(id), rev bigint NOT NULL
);
CREATE INDEX p2_bot_owner ON p2_bot_scope(principal,kind,state);
CREATE TABLE p2_chat_queue (
  id uuid PRIMARY KEY REFERENCES p2_operations(id), conversation_id uuid NOT NULL REFERENCES conversations(id),
  bot_id uuid NOT NULL REFERENCES bots(id), position bigint NOT NULL,
  dispatch_mode text NOT NULL, message_ref uuid NOT NULL, UNIQUE(conversation_id,position)
);
CREATE TABLE p2_creations (
  id uuid PRIMARY KEY, origin_id uuid NOT NULL, version bigint NOT NULL,
  author_id uuid NOT NULL REFERENCES users(id), executor_id uuid NOT NULL,
  original_ref uuid NOT NULL, prompt_ref uuid NOT NULL, params jsonb NOT NULL,
  input_asset uuid NULL REFERENCES p2_assets(id), result_asset uuid NULL REFERENCES p2_assets(id),
  confirmation_id uuid NULL UNIQUE REFERENCES p2_decisions(id), op_id uuid NULL UNIQUE REFERENCES p2_operations(id)
);
-- 原话片段、人物、关系、事件与授权决定
CREATE TABLE p2_entities (
  id uuid PRIMARY KEY, scope_id uuid NOT NULL, kind text NOT NULL, label text NOT NULL,
  linked_user uuid NULL REFERENCES users(id), state text NOT NULL, rev bigint NOT NULL
);
CREATE TABLE p2_facts (
  fact_id uuid NOT NULL, rev bigint NOT NULL, scope_id uuid NOT NULL, subject_id uuid NOT NULL REFERENCES p2_entities(id),
  predicate text NOT NULL, object_id uuid NULL REFERENCES p2_entities(id), value_ref uuid NULL,
  event_id uuid NULL, fact_state text NOT NULL, pinned boolean NOT NULL,
  valid_from timestamptz NULL, valid_to timestamptz NULL, precision_kind text NOT NULL,
  recorded_at timestamptz NOT NULL, changed_by uuid NOT NULL, PRIMARY KEY(fact_id,rev),
  CHECK(valid_to IS NULL OR valid_from IS NULL OR valid_to>valid_from)
);
CREATE INDEX p2_fact_time ON p2_facts(scope_id,subject_id,valid_from,valid_to);
CREATE TABLE p2_evidence (
  fact_id uuid NOT NULL, rev bigint NOT NULL, source_id uuid NOT NULL, fragment integer NOT NULL,
  root_id uuid NOT NULL, speaker_id uuid NULL, source_kind text NOT NULL,
  source_time timestamptz NULL, state text NOT NULL, PRIMARY KEY(fact_id,rev,source_id,fragment),
  FOREIGN KEY(fact_id,rev) REFERENCES p2_facts(fact_id,rev)
);
CREATE INDEX p2_source_lookup ON p2_evidence(source_id,fragment);
CREATE TABLE p2_memory_actions (
  id uuid PRIMARY KEY REFERENCES p2_operations(id), scope_id uuid NOT NULL, fact_id uuid NOT NULL,
  fact_rev bigint NOT NULL, action text NOT NULL, digest text NOT NULL,
  effective_at timestamptz NOT NULL, recover_until timestamptz NULL, UNIQUE(fact_id,fact_rev,action,scope_id)
);
CREATE TABLE p2_recovery_anchors (
  id uuid PRIMARY KEY, scope_id uuid NOT NULL, action_id uuid NOT NULL,
  decision_kind text NOT NULL CHECK(decision_kind IN ('forget','permanent_clear','revoke')),
  effective_at timestamptz NOT NULL, data_epoch uuid NOT NULL, watermark bigint NOT NULL,
  coverage_digest text NOT NULL, anchor_seq bigint NOT NULL, sealed_at timestamptz NOT NULL,
  remote_state text NOT NULL CHECK(remote_state IN ('pending','sent','covered','unknown')),
  UNIQUE(scope_id,action_id), UNIQUE(scope_id,anchor_seq)
);
CREATE INDEX p2_recovery_anchor_state ON p2_recovery_anchors(scope_id,remote_state,effective_at);
-- 现库镜像仅用于索引和对账；无跨表外键，外部锚点允许先行存在。

-- 独立锚点存储与此 SQL 镜像是两个写入位置。遗忘、永久清除或撤权先向独立追加式存储写入并持久确认 pending_intent，之后现库事务写 action、墓碑和镜像，现库确认提交后再向外部追加 committed_proof。独立存储不依赖现库存在，灾后先按作用域、动作 ID 和锚点序号对账并幂等重放，镜像只便于查询与核对，不决定外部锚点是否成立。
CREATE TABLE p2_projection (
  scope_id uuid NOT NULL, source_id uuid NOT NULL, fragment integer NOT NULL,
  rev bigint NOT NULL, destination text NOT NULL, external_ref text NULL, state text NOT NULL,
  watermark bigint NOT NULL, PRIMARY KEY(scope_id,source_id,fragment,rev,destination)
);
-- 项目团队、主聊天、节点、证据、写入者与原生会话
CREATE TABLE p2_roles (
  id uuid PRIMARY KEY, project_id uuid NULL REFERENCES authorized_projects(id),
  role_key text NOT NULL, name text NOT NULL, profile jsonb NOT NULL,
  main_thread uuid NOT NULL UNIQUE, rev bigint NOT NULL, state text NOT NULL,
  CHECK((project_id IS NULL)=(role_key='global_assistant')),
  UNIQUE NULLS NOT DISTINCT(project_id,role_key)
);
CREATE TABLE p2_threads (
  id uuid PRIMARY KEY, role_id uuid NOT NULL REFERENCES p2_roles(id), kind text NOT NULL,
  session_id uuid NULL REFERENCES code_sessions(id), title text NOT NULL, state text NOT NULL,
  rev bigint NOT NULL, last_active timestamptz NOT NULL
);
CREATE TABLE p2_tasks (
  id uuid PRIMARY KEY, parent_id uuid NULL REFERENCES p2_tasks(id), thread_id uuid NOT NULL REFERENCES p2_threads(id),
  project_id uuid NOT NULL REFERENCES authorized_projects(id), role_id uuid NOT NULL REFERENCES p2_roles(id),
  spec jsonb NOT NULL, binding jsonb NOT NULL, phase text NOT NULL, state text NOT NULL, rev bigint NOT NULL
);
CREATE INDEX p2_task_active ON p2_tasks(project_id,role_id,state);
CREATE TABLE p2_dependencies (
  task_id uuid NOT NULL REFERENCES p2_tasks(id), predecessor uuid NOT NULL REFERENCES p2_tasks(id),
  required_state text NOT NULL, PRIMARY KEY(task_id,predecessor), CHECK(task_id<>predecessor)
);
CREATE TABLE p2_checks (
  task_id uuid NOT NULL REFERENCES p2_tasks(id), criterion uuid NOT NULL, rev bigint NOT NULL,
  requirement text NOT NULL, version_ref text NOT NULL, result text NOT NULL, evidence_refs jsonb NOT NULL,
  checked_by uuid NULL, checked_at timestamptz NULL, PRIMARY KEY(task_id,criterion,rev)
);
CREATE TABLE p2_work_groups (
  id uuid PRIMARY KEY, project_id uuid NOT NULL REFERENCES authorized_projects(id),
  member_ids uuid[] NOT NULL, admin_id uuid NOT NULL REFERENCES p2_roles(id),
  rev bigint NOT NULL, CHECK(admin_id=ANY(member_ids))
);
CREATE TABLE p2_work_schedules (
  id uuid PRIMARY KEY, role_id uuid NOT NULL REFERENCES p2_roles(id),
  project_id uuid NOT NULL REFERENCES authorized_projects(id), title text NOT NULL,
  prompt_ref uuid NOT NULL, target_kind text NOT NULL CHECK(target_kind IN ('thread','group')),
  thread_id uuid NULL REFERENCES p2_threads(id), group_id uuid NULL REFERENCES p2_work_groups(id),
  cron_expr text NOT NULL, zone text NOT NULL, enabled boolean NOT NULL,
  rev bigint NOT NULL, last_run_at timestamptz NULL, last_op_id uuid NULL UNIQUE REFERENCES p2_operations(id),
  CHECK((target_kind='thread' AND thread_id IS NOT NULL AND group_id IS NULL)
    OR (target_kind='group' AND thread_id IS NULL AND group_id IS NOT NULL))
);
CREATE INDEX p2_work_schedule_lookup ON p2_work_schedules(role_id,project_id,enabled,rev);
CREATE TABLE p2_work_schedule_claims (
  id uuid PRIMARY KEY, schedule_id uuid NOT NULL REFERENCES p2_work_schedules(id),
  schedule_rev bigint NOT NULL, scheduled_at timestamptz NOT NULL,
  op_id uuid NOT NULL UNIQUE REFERENCES p2_operations(id), claim_state text NOT NULL,
  claimed_at timestamptz NOT NULL, install_id varchar(64) NOT NULL,
  project_id uuid NOT NULL REFERENCES authorized_projects(id), role_id uuid NOT NULL REFERENCES p2_roles(id),
  thread_id uuid NULL REFERENCES p2_threads(id), group_id uuid NULL REFERENCES p2_work_groups(id),
  binding jsonb NOT NULL, UNIQUE(schedule_id,schedule_rev,scheduled_at)
);
CREATE INDEX p2_work_schedule_claim_state ON p2_work_schedule_claims(schedule_id,claim_state,claimed_at);
CREATE TABLE p2_agent_inventory (
  install_id varchar(64) NOT NULL, agent_key text NOT NULL, config jsonb NOT NULL,
  enabled boolean NOT NULL, state text NOT NULL, capabilities jsonb NOT NULL,
  checked_at timestamptz NULL, rev bigint NOT NULL, PRIMARY KEY(install_id,agent_key)
);
CREATE TABLE p2_native_links (
  id uuid PRIMARY KEY, task_id uuid NOT NULL REFERENCES p2_tasks(id), install_id varchar(64) NOT NULL,
  agent_key text NOT NULL, account_mark text NOT NULL, tree_key text NOT NULL, native_id text NULL,
  entry_kind text NOT NULL, checkpoint text NULL, rev bigint NOT NULL,
  FOREIGN KEY(install_id,agent_key) REFERENCES p2_agent_inventory(install_id,agent_key)
);
CREATE TABLE p2_writer (
  install_id varchar(64) NOT NULL, root_identity text NOT NULL, task_id uuid NOT NULL UNIQUE REFERENCES p2_tasks(id),
  holder text NOT NULL, generation bigint NOT NULL, state text NOT NULL, PRIMARY KEY(install_id,root_identity)
);
CREATE TABLE p2_work_notes (
  id uuid PRIMARY KEY, project_id uuid NULL, role_id uuid NULL, source_id uuid NOT NULL,
  scope_kind text NOT NULL, value_ref uuid NOT NULL, rev bigint NOT NULL, state text NOT NULL,
  CHECK(project_id IS NOT NULL OR role_id IS NOT NULL)
);
-- 结算与项目预算
CREATE TABLE p2_usage (
  call_key text PRIMARY KEY, source_key text NOT NULL, project_id uuid NULL, task_id uuid NULL,
  chat_request varchar(128) NULL UNIQUE REFERENCES chat_usage_ledger(request_id),
  effective_at timestamptz NOT NULL, currency text NULL, amount numeric(24,6) NULL,
  price_snapshot jsonb NOT NULL, attribution jsonb NOT NULL, state text NOT NULL, rev bigint NOT NULL
);
CREATE INDEX p2_usage_period ON p2_usage(project_id,currency,effective_at);
CREATE TABLE p2_budget (
  project_id uuid PRIMARY KEY REFERENCES authorized_projects(id), currency text NOT NULL,
  zone text NOT NULL, period text NOT NULL CHECK(period IN ('day','month')),
  warn_at numeric(24,6) NULL, pause_at numeric(24,6) NULL, rev bigint NOT NULL,
  CHECK(warn_at IS NULL OR warn_at>=0), CHECK(pause_at IS NULL OR pause_at>=0)
);
CREATE TABLE p2_notices (
  recipient uuid NOT NULL, subject_id uuid NOT NULL, event_key text NOT NULL,
  epoch uuid NOT NULL, state text NOT NULL, PRIMARY KEY(recipient,subject_id,event_key,epoch)
);
-- 飞书、群任务、网关、受控授权和运维
CREATE TABLE p2_channels (
  id uuid PRIMARY KEY, tenant text NOT NULL, account_ref text NOT NULL, window_ref text NOT NULL,
  user_id uuid NOT NULL REFERENCES users(id), conversation_id uuid NOT NULL REFERENCES conversations(id),
  rev bigint NOT NULL, state text NOT NULL, UNIQUE(tenant,account_ref,window_ref)
);
CREATE TABLE p2_group_items (
  id uuid PRIMARY KEY, conversation_id uuid NOT NULL REFERENCES conversations(id), assignee uuid NOT NULL REFERENCES users(id),
  title text NOT NULL, progress text NOT NULL, result_ref uuid NULL, rev bigint NOT NULL, state text NOT NULL
);
CREATE TABLE p2_grants (
  id uuid PRIMARY KEY, principal uuid NOT NULL, receiver_id uuid NOT NULL, scope jsonb NOT NULL,
  digest text NOT NULL, verifier text NULL UNIQUE, expires_at timestamptz NOT NULL, state text NOT NULL, rev bigint NOT NULL
);
CREATE TABLE p2_keys (
  id uuid PRIMARY KEY, owner_id uuid NOT NULL REFERENCES users(id), public_part text NOT NULL,
  cipher_envelope bytea NULL, fingerprint text NOT NULL, rev bigint NOT NULL, state text NOT NULL,
  CHECK(state<>'active' OR cipher_envelope IS NOT NULL)
);
CREATE TABLE p2_servers (
  id uuid PRIMARY KEY, owner_id uuid NOT NULL REFERENCES users(id), alias text NOT NULL,
  purpose text NOT NULL, environment text NOT NULL CHECK(environment IN ('生产','测试','家用')),
  address text NOT NULL, port integer NOT NULL CHECK(port BETWEEN 1 AND 65535), login_name text NOT NULL,
  host_identity text NULL, level text NOT NULL CHECK(level IN ('read','approve')),
  key_id uuid NULL REFERENCES p2_keys(id), rev bigint NOT NULL, state text NOT NULL
);
CREATE INDEX p2_server_env ON p2_servers(owner_id,environment,state);
CREATE TABLE p2_ops_records (
  id uuid PRIMARY KEY, server_id uuid NOT NULL REFERENCES p2_servers(id),
  op_id uuid NOT NULL REFERENCES p2_operations(id), kind text NOT NULL,
  safe_ref uuid NOT NULL, captured_at timestamptz NOT NULL, rev bigint NOT NULL,
  UNIQUE(server_id,op_id,kind,rev)
);
```

- 请求正文、原稿、处理结果、头像、凭证以外的脱敏证据与长档案引用 `p2_assets.id` 或现有消息/事件 ID，读取时按类型和原始权限重新解析。`p2_steps.effect_id` 对应一次真实外部动作，接单记录先持久化；`p2_decisions` 锁定当前受审版本，另端读回相同决定。工作审批沿用 code_approvals 原行，避免双权威。
- `p2_setup.selection` 记录引导进度、用途、provider_configs.id、完整模型名及核验版本，跳过仅记录进度。有效路由以 model_routes 为准，引导与设置经同一服务按用途更新，成功时在同一事务写回。密钥只入对应模型提供商的加密字段。策略以主人行为全局、成员行为覆盖，关闭全局优先。个人助手绑定创建者，运维绑定主人。复用原助手时按内置稳定键识别，避免同名覆盖。专属新建事务一起写底行、归属、会话和成员。直接、归档、搜索、邀请、导出、旧客户端和广播路径先检查受限映射。删除保留阻断映射至底行及所有关联入口清理完成。
- 补充实体为岗位定时任务 p2_work_schedules（AC-064）。岗位任务与家庭 Chat 的 bot_schedules 分开存储。记录 role_id、project_id、目标类别、互斥 thread_id/group_id、cron_expr、zone、enabled、rev、last_run_at 和 last_op_id。另有持久化触发认领表 p2_work_schedule_claims，按 schedule_id、schedule_rev、scheduled_at 唯一认领，并保存 op_id、claim_state、install_id、project_id、role_id、thread_id/group_id 和 binding。目标必须属于当前岗位或同项目有效群。到点认领键包含计划 ID、计划修订及约定触发时刻，重复触发复用同一 opId。执行绑定岗位、项目、安装、目标与数据代。
- `p2_facts` 当前值取同一事实最新修订，再判断有效性，禁止先筛有效再回捞旧版。`p2_evidence` 片段绑定原发言与根证据，混合消息只抽取允许片段。`p2_memory_actions` 留存每次更正、共享、撤回、遗忘、恢复及永久清空的生效依据。授权范围、摘要覆盖区间、缺口、质量建议与整理游标由 scope、source、fragment、destination、watermark 关联。永久清除后只留防复活所需的不含内容标识。
- `profile` 固定职责、输入、预期成果、上报条件、技能和提示词版本、助手绑定、权限、排序、忙碌策略、Chat 显示及通知。主聊由 roles.main_thread 和 threads.id 在创建事务互核，工作主聊共用该 ID，跨项目的全局小助理将执行委托落到原项目任务。跨项目外键组合在写入事务复核。项目群管理员必须为同项目有效成员。任务依赖写入前锁项目查环。角色与项目记忆分别以 role_id、project_id 限域。
- `binding` 固定当前成员、原会话/任务、工具与授权修订、模型提供商 ID、模型完整标识、连接与用途修订、账号标记、installId、工作树、能力版本或服务器与密钥版本。`spec` 保存目标、完成标准引用、交付范围、依赖与文档位置。每个关键状态变化递增修订，判定旧写时返回现态。原生历史按准确会话键关联，目录锁与原生会话执行锁同时核对，机器失联保留锁待核。进程重启以持久化回执核对。
- `params` 仅含创作种类、选稿、模型提供商 ID、用途、版本、完整模型、接收方、时长画幅和回传位置。`attribution` 记实际主体、发起用途、模型提供商 ID、版本、模型、父子包含关系、回执版本和原计费区间。预算提醒事件键含周期、币种与阈值。`scope` 限助手、成员、群、目标安装、应用、标准目录、读写、外发与有效期。运维机和密钥必须同主人。`p2_ops_records` 分现场、审批依据、处理结果与已核实经验，safe_ref 只指脱敏内容。私钥由独立密钥访问层使用，外层加密主密钥在库外保管。

#### 6.2 接口、命令与模块契约

沿用 `/api/v1`、`packages/shared/src/common.ts` 的 `ApiResponse<T>`。成功 `{ok:true,data:T}`，失败 `{ok:false,error:{code,message,userMessage}}`。现有路由按权限与版本兼容旧请求响应，来源和凭据校验见 §6.2.2，以下为二期拟增接口与命名命令，新增字段按下表。HTTP 登录态取 `request.authUser`，设备反向通道取当前安装绑定，第三方回调先验证签名、租户、时效和事件归属。所有角色、审批人和权限均从可信身份推导。

400 字段不符，401 会话过期，403 无访问权限，404 原件已删除且本人有知情权，409 版本、状态或目标冲突，413 超限，422 能力不足，503 外部暂不可用。家人只收通俗中文与最小错误标记，message 同步净化。无权访问在查询对象详情、统计数量、下载和推送前拦截。分页无结果返回空数组与空游标；部分成功按目标返回分项，已受理异步请求用操作 ID 回查，结果未知是业务状态。

| 共享字段 | 方向与要求 | 语义 |
| --- | --- | --- |
| preview | 需展示决定的操作可入 bool | true 仅创建或查回当前待决定的预览，禁止执行业务动作。 |
| decisionId | 预览出 UUID | 绑定主体、目标、动作和修订。 |
| digest | 预览出 string | 规范范围与内容摘要。 |
| expiresAt | 预览出 time | 待办到期时间。 |
| impact | 预览出 string | 明确范围、停止条件、影响与恢复方式。 |
| requestId | 变更必入 UUID | 相同主体、数据代、动作与标识复用结果，同号异文拒绝。跨端同一确认另按决定 ID 唯一消费。 |
| expectedRev | 修改、撤销、审批必入 bigint | 目标当前修订。新建从首版起。 |
| cursor | 列表可入 string | 绑定主体、筛选和稳定排序，失效重新获取。 |
| opId | 异步必出 UUID | 仅原主体或当前授权对象可查，重连沿用。 |
| state | 操作必出 enum | 取 §7.2。 |
| rev | 资源必出 bigint | 判断是否应用刷新。 |
| nextCursor | 列表出 string 或 null | 末页为空。 |

下表逐条给出命令、权限和执行顺序。路径中的 id 为必填目标 UUID，首次配置以用户 ID 及用途定位，家庭策略以主人或成员 ID 定位，服务器新建由客户端提供新 UUID 并按主体去重，installId 为已配对的安装标识。`→` 右侧为结果类型。命令及下方同名字段表共同组成契约。命令不接收模型自由拼接的执行脚本。

| 契约 | 路径或内部命令、调用人 | 输入 → 输出 | 处理与失败边界 |
| --- | --- | --- | --- |
| C01 | `GET /setup` · 本人 | 空 → Progress | 按身份获取各用途有效选择和可用的模型提供商 → 合并验证记录和缺项 → 检查页与设置共读，家人响应省略模型提供商及模型明细 |
| C02 | `PUT /setup/:id` · 本人，服务配置限主人 | Setup → Progress | 按用途校验所选模型提供商、完整模型和修订 → 保存、清除或跳过 → 逐项回读，失败只影响该项 |
| C03 | `POST /setup/discover` · 主人 | Provider → Catalog | 单家地址和密钥齐备后停输获取 → 只更新该家的用途清单 → 空、失权和网络异常分别反馈，其余来源继续可用 |
| C04 | `POST /setup/verify` · 主人 | Choice → Progress | 主动点试聊 → 确认具体模型提供商、接收地址、模型和费用提示 → 只更新当前来源与用途的验证，旧版结果失效 |
| C05 | `POST /chat/jobs` · 会话内发起人 | Send → Job | 核会话和助手 → 保存顺序与权限版本 → 普通问答直接走原路，多步才进入 Pi |
| C06 | `POST /chat/jobs/:id/actions` · 原发起人 | Control → Job | 核对版本与执行阶段 → 补充、停止或查询原单（外部收尾受 Q-13 约束） → 已提交步骤单列 |
| C07 | `GET /operations/:id` · 本人或授权查看者 | 空 → Job | 按当前权限读取 → 逐个目标核对 → 隐藏无权结果并给可用后续动作 |
| C08 | `GET /memory/timeline` · 本人或按权代管 | Find → Facts | 先限可见范围 → 按人物时段合并原话和线索 → 返回来源、疑点及缺口 |
| C09 | `POST /memory/actions` · 有权者，共享限私密归属人 | Memory → Facts | 找候选 → 歧义仅返回可选项 → 锁定原记录与授权后追加修订，失效全部派生使用 |
| C10 | `POST /memory/reconcile` · 主人或受限后台 | Rebuild → Job | 确定处理范围与水位 → 逐片复核授权后整理、迁出或补办 → 仅推进已核实项 |
| C11 | `POST /creations` · 获授权成员，工作限主人 | Draft → Preview | 限定来源与接收方 → 保存原话和选稿 → 返回预览，优化仅调用聊天模型 |
| C12 | `POST /creations/:id/confirm` · 本人，工作限主人 | Decision → Job | 核对最新稿、素材、预算 → 原子占用本次确认 → 仅提交一个作品，原单核对受 Q-13 约束 |
| C13 | `GET /assets/:id` · 原会话或任务有权者 | 空 → Asset | 核原件及派生物权限 → 查对象及实际可读性 → 流式预览或下载，失效拒绝 |
| C14 | `PUT /family/bot-policy/:id` · 主人 | Policy → Policy | 核默认模型属于可用安全聊天范围 → 策略升版并作废旧派发 → 显式撤权停用并拦未发，改选与复启受 Q-14 约束 |
| C15 | `POST /personal-bots` · 获准本人 | Personal → PersonalView | 核开关、当前成员与默认模型 → 建立受限映射和本人单聊 → 只返回安全字段 |
| C16 | `PATCH /personal-bots/:id` · 创建者 | Personal → PersonalView | 校验归属 → 只更新白名单资料 → 保留手选头像，冲突返回当前版本 |
| C17 | `DELETE /personal-bots/:id` · 本人或授权清理的主人 | Decision → Job | 展示范围并二次确认 → 先禁止调用 → 分项清理专属数据并回报残项 |
| C18 | `GET /personal-bots` · 本人 | 空 → PersonalList | 由登录者限定创建者 → 过滤清理记录 → 仅本人返回可用或停用条目 |
| C19 | `POST /code/projects/:id/team` · 主人 | Team → TeamView | 核安装和项目 → 预览模板差异与职责复用 → 按确认修订增补，冲突保留定制 |
| C20 | `POST /code/projects/:id/groups` · 主人 | Group → TeamView | 核全部岗位归属 → 核唯一管理员 → 保存后只向工作入口同步 |
| C21 | `POST /code/tasks` · 主人或受限主管 | Task → TaskView | 核目标与标准 → 去重创建主任务或关联子单 → 按依赖、能力和目录锁派发，缺项暂停 |
| C22 | `GET /code/tasks/:id` · 主人或本任务岗位 | 空 → TaskView | 读取任务版本 → 关联节点、证据与工作树 → 按权限投影主线和详情 |
| C23 | `POST /code/tasks/:id/actions` · 主人或按职责上报的岗位 | WorkAction → TaskView | 校验当前持有者 → 执行本阶段允许的动作 → 按原执行凭证结算或待核 |
| C24 | `POST /code/tasks/:id/roundtable` · 主人或主管 | Round → Job | 核成员、主题和上限 → 串行发言、无增量跳过 → 停下或达限后汇总 |
| C25 | `GET /code/agents/by-device/:installId` · 主人 | 空 → Inventory | 核目标 → 读该机上次清单 → 离线标记时间，选择器过滤 |
| C26 | `POST /code/agents/by-device/:installId` · 主人 | Agent → Inventory | 校验在线目标和修订 → 按动作轻扫、核验或禁用 → 回传能力与受影响绑定，未核实标受限 |
| C27 | `POST /code/native` · 主人 | Native → NativeView | 按安装、规范工作副本、账号、版本及会话 ID查原始身份 → 核实§6.4 三项停写证明、差异和权限 → 交接或明确提供副本选项 |
| C28 | `PUT /code/projects/:id/budget` · 主人 | Budget → BudgetView | 预览当前规则 → 锁项目预算并保存 → 更新暂停状态，续办另需确认 |
| C29 | `GET /usage/overview` · 主人 | Usage → BudgetView | 按范围筛选 → 执行 K01～K04 → 同时返回已知、未知、更新时间和待核项 |
| C30 | `POST /channels/feishu/bind` · 主人与被绑定人确认 | Channel → Job | 验证双方身份 → 核会话成员与窗口 → 保存或解除映射并撤销旧投递 |
| C31 | `POST /channels/feishu/events` · 已签名平台 | Inbound → Job | 验签去重 → 依账号和窗口映射入原会话 → 回复前再验，重复回调只确认接收 |
| C32 | `POST /chat/speech` · 获准成员 | Speech → Job | 本机优先 → 仅云端授权时核对音色和原文 → 逐条合成可停止，失败回阅读 |
| C33 | `PUT /conversations/:id/board` · 群成员 | Board → Job | 核负责人和共享文本 → 保存目标进展 → 退出后作废链接和提醒 |
| C34 | `POST /chat/handoff` · 主人 | Handoff → TaskView | 预览脱敏摘要 → 核电脑、项目与接收人 → 仅在目标创建一次，原群无工作回流 |
| C35 | `POST /grants` · 主人或限权代拟 | Grant → GrantView | 列清范围和期限 → 预览或核主人批准 → 创建、缩小或撤销，外部令牌仅首次返回 |
| C36 | `POST /gateway/invoke` · 持有效令牌者 | External → Job | 查令牌校验值 → 取主体与助手及群权限交集 → 逐步执行并审计 |
| C37 | `POST /devices/:installId/actions` · 主人 | Device → Job | 复核应用、路径与内容指纹 → 由本机守卫执行 → 新副本取回或立即停止待接手 |
| C38 | `GET /ops/servers` · 主人 | 空 → Hosts | 只读本人台账 → 过滤移除项 → 按当前连接状态投影指纹 |
| C39 | `PUT /ops/servers/:id` · 主人 | Host → HostView | 新建或修订目标 → 绑定同主密钥及主机身份 → 变更使旧审批失效，移除即拦连接 |
| C40 | `POST /ops/keys` · 主人专用设置 | Key → Public | 生成或受保护导入 → 服务端加密并记录版本 → 只回公钥及脱敏指纹 |
| C41 | `POST /ops/keys/:id/revoke` · 主人 | Decision → Job | 列所有关联目标 → 确认后锁密钥并升版 → 禁用关联、阻断队列，单列已发送 |
| C42 | `POST /ops/servers/:id/verify` · 主人 | Identity → HostView | 核地址与目标身份 → 后端验证公钥部署 → 记录连通时间，身份变化暂停 |
| C43 | `POST /ops/runs` · 主人专属会话 | Ops → OpsView | 先对整句分类，高危或未识别整单拦截 → 解析范围 → 歧义返回候选 → 逐机巡检或先核现场生成待批快照 |
| C44 | `POST /ops/runs/:id/decision` · 主人 | Decision → OpsView | 仅普通可逆维护且风险版本有效时允许拒绝或本次同意 → 重核密钥、现场与快照 → 消费一次，检查执行结果与健康 |
| C45 | `POST /ops/runs/:id/check` · 主人 | 空 → OpsView | 按原记录锁定机器 → 只读查现状与原回执 → 保留无法证明项，禁止重发 |

**入参字段表**。空表示仅公共字段。复用类型在本表只定义一次。Policy 仅主人读写。所有个人表单显式拒绝其他字段。

| 类型 | 字段 | 类型与必填 | 校验 |
| --- | --- | --- | --- |
| Setup | purpose | enum · 必填 | 家庭、工作或模型用途 |
| Setup | action | enum · 必填 | 保存、清除、跳过或继续 |
| Setup | selection | Choice · 可空 | 保存模型时必填 |
| Provider | name | string · 必填 | 模型提供商显示名，沿用现有 64 字符上限。选择器需可区分同名来源。 |
| Provider | baseUrl | URL · 必填 | 保留自定义路径，校验外发目标 |
| Provider | protocol | enum · 必填 | OpenAI 或 Anthropic 兼容 |
| Provider | secret | writeOnly · 可空 | 新地址必须重新填写 |
| Provider | sourceId | uuid · 必填 | 已保存记录用原 ID，新增用本次独立草稿 ID。同一模型提供商同址才可沿用其原凭据。 |
| Provider | generation | bigint · 必填 | 每家每次清单请求的独立序号 |
| Provider | connectionRev | bigint · 必填 | 服务端校验的本家连接修订，草稿另按会话与草稿版本核对 |
| Choice | sourceId | uuid · 必填 | 实存用途指向 provider_configs.id。草稿清单项只引用预分配 ID，保存前不得写入路由 |
| Choice | model | string · 必填 | 完整模型标识，最长128 |
| Choice | purpose | enum · 必填 | 聊天、图、视频、语音输入、朗读等已核实用途 |
| Choice | generation | bigint · 必填 | 必须匹配该来源当前清单版本 catalogRev |
| Send | conversationId | uuid · 必填 | 本人参与 |
| Send | botId | uuid · 必填 | 本会话允许 |
| Send | messageRef | uuid · 必填 | 已授权正文 |
| Send | mode | enum · 必填 | 排队或插话 |
| Send | assetIds | uuid[] · 可空 | 当前会话附件 |
| Send | decisionId / scopeDigest / policyRev | uuid / 摘要 / bigint · 旧内容换源时必填 | 使用者确认的旧会话选段、消息及目标策略，服务端复算后按原消息只消费一次 |
| Control | action | enum · 必填 | 停止、补充、插话、继续、核对 |
| Control | messageRef | uuid · 可空 | 补充时必填 |
| Find | q | string · 可空 | 人名、短词或主题 |
| Find | subjectId | uuid · 可空 | 仅可见实体 |
| Find | from | time · 可空 | 起点 |
| Find | until | time · 可空 | 晚于起点 |
| Find | view | enum · 必填 | 事实、时间轴、关系、来源、质量、建议或统计 |
| Memory | action | enum · 必填 | 记住、置顶、修正、变更、共享、撤回、忘记、恢复、清除、忽略、拆分、撤销整理 |
| Memory | factId | uuid · 可空 | 单条修改必填 |
| Memory | batchId | uuid · 可空 | 撤销整理必填，指向原整理操作 |
| Memory | sourceId | uuid · 可空 | 原文或人工决定 |
| Memory | fragment | int · 可空 | 获准片段 |
| Memory | subjectId | uuid · 可空 | 经确认的人物 |
| Memory | value | string · 可空 | 新增或纠正文字 |
| Memory | validFrom | time · 可空 | 原发生起点 |
| Memory | validTo | time · 可空 | 结束时间 |
| Memory | decisionId | uuid · 可空 | 共享、恢复、永久清除或撤销整理须核对本次范围 |
| Rebuild | scopeId | uuid · 必填 | 当前可处理域 |
| Rebuild | mode | enum · 必填 | 初整、补办、迁出、核对 |
| Rebuild | watermark | bigint · 可空 | 续办按已核对进度 |
| Draft | originId | uuid · 必填 | 原消息或工作任务 |
| Draft | executorId | uuid · 必填 | 被授权创作方 |
| Draft | kind | enum · 必填 | 单图、单视频、头像 |
| Draft | original | string · 必填 | 用户原文 |
| Draft | selected | string · 必填 | 最终正文 |
| Draft | variant | enum · 必填 | 原话、优化、手改 |
| Draft | reference | uuid · 可空 | 获授权的一张参考图 |
| Draft | choice | Choice · 主人必填，家人禁传 | 复核主人选定的实际生成来源。家人省略，服务端按已授权用途确定并绑定决定 |
| Draft | duration | int · 可空 | 视频按能力核对秒数 |
| Draft | aspect | string · 可空 | 画幅须支持 |
| Decision | decisionId | uuid · 必填 | 当前唯一决定 |
| Decision | answer | enum · 必填 | 本次同意、拒绝或该动作的确认 |
| Decision | digest | string · 必填 | 必须等于服务器展示的版本摘要 |
| Policy | enabled | bool · 必填 | 关停优先 |
| Policy | safeChoice | Choice · 可空 | 清空即撤回，禁用失权来源 |
| Policy | botId / decisionId | uuid · 逐个确认时必填 | 绑定助手和当前策略修订，家人重确认消息另走 C05 |
| Personal | name | string · 必填 | 1～64字 |
| Personal | note | string · 可空 | 最长160字 |
| Personal | persona | string · 必填 | 对话习惯，空值使用默认 |
| Personal | avatarId | string · 可空 | 内置徽章 |
| Personal | assetId | uuid · 可空 | 本人上传或确认的作品，与图标互斥 |
| Team | action | enum · 必填 | 预览、复用、新建、更新、恢复、删除、交接 |
| Team | roleKey | string · 必填 | 项目内稳定岗位键 |
| Team | profile | object · 可空 | 按§6.1固定字段 |
| Team | templateRev | string · 可空 | 模板版本 |
| Team | decisionId | uuid · 可空 | 变更时核对差异 |
| Group | name | string · 必填 | 非空 |
| Group | members | uuid[] · 必填 | 同项目有效且去重 |
| Group | adminId | uuid · 必填 | 必须在成员内 |
| Task | projectId | uuid · 必填 | 已授权工作区 |
| Task | installId | string · 必填 | 目标电脑 |
| Task | roleId | uuid · 必填 | 当前岗位 |
| Task | threadId | uuid · 必填 | 主聊或独立会话 |
| Task | goal | string · 必填 | 独立目标 |
| Task | criteria | string[] · 必填 | 可逐项验证 |
| Task | parentId | uuid · 可空 | 主管派活时填写 |
| Task | dependencies | uuid[] · 可空 | 禁止依赖环 |
| Task | contextRefs | uuid[] · 可空 | 最小材料 |
| Task | mode | enum · 必填 | 分步或自动 |
| WorkAction | action | enum · 必填 | 补充、暂停、接手、交还、确认、交付、恢复、取消、合并 |
| WorkAction | nodeId | uuid · 必填 | 当前节点 |
| WorkAction | version | string · 必填 | 实际核实版本 |
| WorkAction | evidence | uuid[] · 可空 | 交付须有依据 |
| WorkAction | decisionId | uuid · 可空 | 需要主人确认的动作必填 |
| WorkAction | comment | string · 可空 | 补充或变更原因 |
| Round | topic | string · 必填 | 当前议题 |
| Round | speakers | uuid[] · 必填 | 获准岗位 |
| Round | limit | int · 可空 | 2～15，默认6 |
| Agent | action | enum · 必填 | 重扫、启停、复检、添加、修改、删除 |
| Agent | agentKey | string · 可空 | 单项动作必填 |
| Agent | name | string · 可空 | 自定义显示名 |
| Agent | executable | string · 可空 | 真实程序或本机路径 |
| Agent | args | string[] · 可空 | 逐项参数 |
| Agent | protocol | enum · 可空 | ACP 或 CLI |
| Agent | note | string · 可空 | 用途 |
| Native | action | enum · 必填 | 检索、关联、接入、交还、分叉、回退、打开 |
| Native | installId | string · 必填 | 原机 |
| Native | projectId | uuid · 必填 | 授权项目 |
| Native | agentKey | string · 必填 | 已启用 |
| Native | accountMark | string · 必填 | 当前账号标记 |
| Native | treeKey | string · 必填 | 原副本 |
| Native | nativeId | string · 可空 | 精确编号或文件，续接必需 |
| Native | checkpoint | string · 可空 | 轮次与交接断点 |
| Native | filter | object · 可空 | 仅标题和起止时间 |
| Budget | currency | string · 必填 | 当前币种 |
| Budget | period | enum · 必填 | 日或月 |
| Budget | zone | string · 必填 | 有效时区 |
| Budget | warnAt | decimal · 可空 | 非负，可单独设 |
| Budget | pauseAt | decimal · 可空 | 非负，可单独设 |
| Usage | from | time · 必填 | 起始 |
| Usage | until | time · 必填 | 截止 |
| Usage | dimension | enum · 必填 | 聊天或项目 |
| Usage | filters | object · 可空 | 仅K01与K03筛选键 |
| Channel | userId | uuid · 必填 | 完成绑定验证 |
| Channel | conversationId | uuid · 必填 | 当前会话 |
| Channel | accountRef | string · 必填 | 已验证平台账号 |
| Channel | windowRef | string · 必填 | 私聊或群窗口 |
| Channel | action | enum · 必填 | 绑定或解绑 |
| Inbound | tenant | string · 必填 | 已验签租户 |
| Inbound | eventId | string · 必填 | 源事件标识 |
| Inbound | accountRef | string · 必填 | 平台发信人 |
| Inbound | windowRef | string · 必填 | 对应窗口 |
| Inbound | text | string · 必填 | 限长消息 |
| Speech | messageId | uuid · 必填 | 可播放原消息 |
| Speech | voice | string · 必填 | 已核实云端音色 |
| Speech | action | enum · 必填 | 试听、播放或停止 |
| Board | itemId | uuid · 必填 | 群内任务 |
| Board | title | string · 必填 | 目标 |
| Board | assignee | uuid · 必填 | 当前群成员 |
| Board | progress | string · 必填 | 当前进展 |
| Board | resultRef | uuid · 可空 | 获准结果 |
| Handoff | sourceId | uuid · 必填 | 允许摘取的会话 |
| Handoff | summary | string · 必填 | 已确认脱敏文字 |
| Handoff | projectId | uuid · 必填 | 目标项目 |
| Handoff | installId | string · 必填 | 目标电脑 |
| Handoff | recipient | uuid · 必填 | 主管或普通会话 |
| Handoff | decisionId | uuid · 必填 | 当前确认 |
| Grant | action | enum · 必填 | 拟定、开通、缩小、撤销 |
| Grant | principal | uuid · 必填 | 受权人 |
| Grant | receiverId | uuid · 必填 | 助手、群或设备 |
| Grant | scope | object · 必填 | §6.1限定字段 |
| Grant | expiresAt | time · 必填 | 有效截止 |
| Grant | decisionId | uuid · 可空 | 生效前主人确认 |
| External | receiverId | uuid · 必填 | 限令牌范围 |
| External | action | enum · 必填 | 授权读或写 |
| External | contentRef | uuid · 必填 | 本次允许的输入 |
| Device | grantId | uuid · 必填 | 有效授权 |
| Device | action | enum · 必填 | 预览、副本、执行、停止、交还 |
| Device | target | string · 必填 | 受控应用或授权文件 |
| Device | digest | string · 必填 | 当前插件或动作指纹 |
| Host | alias | string · 必填 | 非空，可重名 |
| Host | purpose | string · 必填 | 用途 |
| Host | environment | enum · 必填 | 生产、测试、家用 |
| Host | address | string · 必填 | 明确批准且可达的主机 |
| Host | port | int · 必填 | 1～65535 |
| Host | login | string · 必填 | 专用账号 |
| Host | level | enum · 必填 | 只读或逐次审批 |
| Host | keyId | uuid · 可空 | 同主有效密钥 |
| Host | action | enum · 必填 | 新建、编辑、移除 |
| Key | mode | enum · 必填 | 生成或导入 |
| Key | privateInput | writeOnly · 可空 | 仅专用导入，禁止日志及回传 |
| Key | scope | enum · 必填 | 单机、环境或显式共享 |
| Identity | fingerprint | string · 必填 | 通过可信渠道核对的服务器身份，与登录公钥区分 |
| Ops | conversationId | uuid · 必填 | 主人专属运维会话 |
| Ops | action | enum · 必填 | 巡检、消歧、准备变更 |
| Ops | serverIds | uuid[] · 可空 | 选定的稳定目标 |
| Ops | environment | enum · 可空 | 明确群选只读时使用 |
| Ops | intent | string · 必填 | 受控目标描述，禁止任意命令透传 |
| Ops | parentOpId | uuid · 可空 | 消歧续办时必填 |

**出参字段表**。复用输入结构时剔除写入专用字段。所有列表在鉴权后分页，失败走公共错误，状态与操作编号见公共字段。

| 类型 | 字段 | 类型与必填 | 返回范围与空态 |
| --- | --- | --- | --- |
| Progress | steps | object[] · 必填 | 按用途返回可用、已保存待验证、需处理或稍后，附最后核对时间。家人只见获准能力和本机偏好。 |
| Progress | providers | object[] · 主人可见 | 每家返回 sourceId、显示名、接口格式、脱敏地址、密钥掩码、状态、受影响用途、配置修订和最近核验时间。家人响应省略此字段。 |
| Progress.steps | selection | Choice · 可空 | 主人可见模型提供商标识与完整模型名，未选或已清除为空。 |
| Progress.steps | verification | enum · 必填 | 未验证、通过、失败、已失效。仅与本次来源、用途、完整模型及版本一致的成功记录算通过。 |
| Progress.steps | playback | enum · 可空 | 仅朗读使用。区分本机可用、本机缺音色、云端候选、云端已授权。 |
| Progress | missing | string[] · 必填 | 空表示当前无缺项 |
| Catalog | sourceId | uuid · 必填 | 所属模型提供商标识。新增时先按草稿标识核对，保存时沿用预分配 ID。 |
| Catalog | generation | bigint · 必填 | 本家请求代，拒绝旧响应。 |
| Catalog | connectionRev、catalogRev | bigint · 各必填 | 本次连接与清单修订，分家核对 |
| Catalog | choices | Choice[] · 必填 | 保留全名，空列表可重取 |
| Catalog | unverified | string[] · 必填 | 用途待核实 |
| Catalog | chatRecommendation | object · 可空，限主人 | 返回当前 choices 中一个已核实的聊天 choice 和一句基于能力证据的 reason。无可靠依据时为空，选择和验证状态分别回读。 |
| Job | steps | object[] · 必填 | 目标、步骤号、状态、时间、脱敏摘要 |
| Job | resultRef | uuid · 可空 | 已有成果按需查 |
| Job | reason | string · 可空 | 失败、未执行或待核原因 |
| Facts | items | object[] · 必填 | 事实编号、修订、主体、状态、有效期和可见内容 |
| Facts | sources | uuid[] · 必填 | 经授权的出处 |
| Facts | gaps | string[] · 必填 | 覆盖缺口 |
| Facts | candidates | object[] · 必填 | 歧义候选，未选前零修改 |
| Facts | batchId / changes / conflicts / decisionStatus | uuid / object[] / object[] / enum · 整理撤销必返 | 见 §6.2.1，按当前权限投影 |
| Preview | draftId | uuid · 必填 | 当前稿 |
| Preview | selected | string · 必填 | 实际提交正文 |
| Preview | recipient | string · 必填 | 执行者及获准范围内的接收说明，家人省略模型提供商管理信息 |
| Preview | parameters | object · 必填 | 本次选定素材与参数 |
| Preview | feeNotice | string · 必填 | 收费提示，金额仅主人 |
| Preview | decisionId | uuid · 必填 | 一次确认 |
| Asset | contentType | string · 必填 | 已核对媒体类型 |
| Asset | body | stream · 必填 | 限权内容，读取失败不标完成 |
| PersonalView | botId | uuid · 必填 | 本人助手 |
| PersonalView | conversationId | uuid · 必填 | 本人单聊 |
| PersonalView | profile | Personal · 必填 | 安全字段投影 |
| PersonalList | items | PersonalView[] · 必填 | 无数据为空 |
| TeamView | roles | object[] · 必填 | 岗位键、名称、就绪与权限 |
| TeamView | changes | string[] · 必填 | 复用、新增或冲突项 |
| TeamView | decisionId | uuid · 可空 | 需确认时返回 |
| TaskView | taskId | uuid · 必填 | 原任务 |
| TaskView | threadId | uuid · 必填 | 主聊或子会话 |
| TaskView | nodes | object[] · 必填 | 岗位、状态与检查结果 |
| TaskView | tree | object · 可空 | 指定、实际、审查目标和确认时间 |
| TaskView | evidenceRefs | uuid[] · 必填 | 获准证据 |
| TaskView | pendingIds | uuid[] · 必填 | 当前待办 |
| Inventory | installId | string · 必填 | 归属电脑 |
| Inventory | items | object[] · 必填 | 助手键、版本、分组、限制与核对时间 |
| Inventory | affected | uuid[] · 必填 | 受影响任务或岗位 |
| NativeView | items | object[] · 必填 | 原生标识、来源、最后活动与关联 |
| NativeView | mode | enum · 必填 | 同会话、复制、分叉、摘要或受限 |
| NativeView | missing | string[] · 必填 | 缺失范围 |
| BudgetView | rules | Budget[] · 必填 | 项目策略 |
| BudgetView | metrics | object · 必填 | K01～K04按币种汇总 |
| BudgetView | updatedAt | time · 必填 | 统计截止时间 |
| GrantView | grantId | uuid · 必填 | 本次范围 |
| GrantView | results | object[] · 必填 | 各项生效、失败或待本人操作 |
| GrantView | token | once · 可空 | 仅创建外部令牌时返回一次 |
| Hosts | items | HostView[] · 必填 | 仅主人列表 |
| HostView | serverId | uuid · 必填 | 台账编号 |
| HostView | profile | object · 必填 | Host去动作字段 |
| HostView | fingerprint | string · 可空 | 脱敏指纹 |
| HostView | checkedAt | time · 可空 | 未核对为空 |
| HostView | connection | enum · 必填 | 待验证、连通、失败或吊销 |
| Public | keyId | uuid · 必填 | 后台引用 |
| Public | publicPart | string · 必填 | 可复制公钥 |
| Public | fingerprint | string · 必填 | 脱敏指纹 |
| OpsView | items | object[] · 必填 | 候选或逐机别名、环境、地址、现场时间与脱敏结果 |
| OpsView | command | string · 可空 | 无秘密的完整审批命令，仅主人审批详情 |
| OpsView | impact | string · 可空 | 影响、停止条件与恢复说明 |
| OpsView | decisionId | uuid · 可空 | 待批才有 |
| OpsView | riskClass / policyVersion / decisionStatus / reasons | 分类、版本、决定、原因数组 · 必填 | 硬拦截为 blocked，decisionId 为空 |
| OpsView | health | string · 可空 | 已核实健康情况 |

**共用写入和长连接语义**

1. 读取 `/auth/me` 的主体与当前数据代，服务端从目标反查归属。以客户端请求号和规范内容摘要建立操作行，命中重复时先验当前可见性。审批只认已持久化的待办 ID 和本次摘要。确认卡由发起动作的预览阶段产生，读详情只取已有卡片，预览保留待批状态。决定类清理、吊销和授权共用同一预览与决定结构，预览为独立分支，首次仅申请预览时传 `preview=true` 和目标修订，免填 Decision 三个决定字段，返回范围、影响、decisionId、digest、rev 和期限，后续确认才变更。创建操作与返回卡片的主体绑定，以免不同端各建一张有效卡。
2. 短事务锁定主体策略、目标、操作及当前版本，检查状态并写执行意图、步骤和待发送事件。领取和意图只登记待办。首次真实出站与撤权提交按下述公共出站规则串行裁决。外部执行与数据库提交不可共同回滚，出站前已写凭据关联和 effect_id，越过发送边界失联就按未知处理。网络等待期间释放业务锁。收到结果时按原对象、原状态、修订和数据代提交，通知由已提交记录产生，重放去重。
3. `/ws/client` 发送经权限投影的变更事件，`/ws/worker` 承载安装绑定的任务及回执。事件必含 `epoch、opId、subjectId、rev、seq、kind、state`，可选 `preview、resultRef`。旧连接注销时清空订阅。断档重查 C07/C22，已知终态拒绝旧进度。服务端和客户端分别检查代与可见性，换号清空缓存、草稿、搜索、详情、在途请求和通知。
4. 现有 `/conversations/:id/messages、/chat/search、/conversations/:id/summary、/memories、/bots、/family/members、/settings/providers、/settings/routes、/voice/transcribe、/chat/mcp、/chat/skills、/usage/chat` 等沿用共享契约。分页、摘要、归档、恢复、删除、导出、群成员变更与会话广播统一执行下节权限策略。Code 保留 `/code/sessions/:id/messages、/send-queue`（会话子路径）、`/code/approvals/:id/decision、/code/permission-rules、/code/questions/:id/answer、/code/attention`，工作助手卡直接调用原问答及审批，不设第二套决议。

**公共出站规则（DR-01）。** 所有队列、直发、子代理、工具下一步、重试和恢复统一走单一受控出站门禁（Outbound Gate）。模型 HTTP、工具 HTTP、创作 API、受限网关、SSH 建连与发指令均由实际持有套接字的连接器执行。只有门禁能访问目标网络和出站凭据。执行器只交操作标识，禁止直连、保留可写通道、使用 SDK 自动重发或绕过门禁排队写入。远端必须由受控代理或 Worker 的同一同步撤权屏障覆盖实际写端，不能保证时拒绝派发。

1. **登记待发。** 短事务锁定主体、目标、操作、决定和当前版本，按 `opId/effectId` 唯一登记 `intent_committed`。领取后在门禁登记可中止句柄并提交 `dispatching`，绑定一次性栅栏令牌 `fence_token`（`authorizationRev、budgetRev、keyRev` 三代次）、主体、目标、scopeDigest、epoch、决定版本、连接器实例与短租约截止。复用 p2_operations.binding 和 p2_steps 的唯一 effect_id、状态与修订。提交前后均可按作用域找到待发步骤，未交到连接器的也能作废。两次提交都不授予脱离门禁的发送权。
2. **首次真实出站。** 门禁取同一作用域的出站互斥锁，在新短事务内按固定顺序锁定与撤权共用的代次行，读当前有效值。锁持有到首次实际 socket 写入、HTTP 发包或 SSH 发起建连，覆盖最后校验、一次性出站登记与真实 I/O 起点，三者对撤权不可分割。发起端在该瞬间复核主体、目标、决定、epoch、证书/实例代次、三代次及短租约。连接池取连接、构造请求、写入用户态缓冲、预约回调均不算出站。若会挂起、排队或暂不可写，保持未发，恢复后必须重入门禁。禁止在最终校验与真正写入之间解锁或把发送交还执行器。仅锁到非阻塞发起，释放后再等待网络回执。SSH 建连和发指令分别绑定独立 effectId，复用连接仍逐条复核，已建连不授权后续指令。
3. **撤权提交与生效确认。** 撤权、停用、预算暂停、密钥吊销、换号或目标变化先在同一代次行上排他推进相应库内代次，冻结旧资格、作废排队并提交。提交释放行锁后再取同一出站互斥锁，避免持行锁等待连接器。若首次 I/O 已持行锁，撤权提交须等其实际发起或放弃；若升代先提交，写端必读到新代。按作用域清点全部旧意图和在途句柄，包括已提交 `dispatching` 但尚未实际出站者，同步置 `revoked_before_send`，中止句柄、撤掉待写回调、关闭未建连通道。各实际出口确认旧代未发句柄为零、拒收迟到旧令牌后才返回“已生效”。远端失联或清点未完成时保持封闭，显示“撤权待确认”，重连先同步代次并完成清点，禁止凭超时宣布成功。
4. **挂起与过期。** 执行器挂起不能持有网络写权。实际写端按自身可信时钟强制执行租约截止，暂停恢复、实例接替、断线重连均不得沿用旧校验结果。对过期租约、旧证书或任一代次失效的未发句柄，在首次写入或建连前硬拦并转 `revoked_before_send`，外部请求和 SSH 建连均为 0。即使只过期未撤权也不得续用原句柄。门禁本身暂停或失去锁时，最后出站端必须仍能在 I/O 起点拒绝过期写；缺少该保障的连接器不得启用。

**已出站与恢复。** 第一次真实发包或 SSH 建连已发起、回执未核实时再撤权，原步骤转 `dispatched_unknown`，切断后续步骤。仅由仍获授权的主体经门禁只读查原单或现场，命中 Q-13 时仅限本地原记录，停止外查与取消，迟到回执仅供受限对账，交付另核，禁止重发、借核对重新写入或向失权主体展示结果、通知、推送及派生内容。已核实的 `acknowledged` 保留原回执并重新过滤可见性。出站登记与网络副作用无法共同回滚，崩溃后按原 opId/effectId 对照门禁和接收端凭证，不能证明未发则按未知封闭核对，禁止仅凭 dispatching 推断已发或未发。

#### 6.2.1 本轮交叉核对补齐的契约

以下补齐对应固定首轮 AC 场景，继承 §6.2 的公共身份、版本和幂等规则。所列运行断言供后续真实链路验证，本轮只核查设计与离线原型。

**AC-024/037/042/059 共用四段强制断言。** 模型 HTTP、工具 HTTP、创作 API、受限网关、SSH 建连及每条指令必须经过 §6.2 的单一 Outbound Gate。AC-073～079、086 按 §6.2.2 共用此屏障。分别以来源停用或删除、撤权、预算暂停、密钥吊销触发适用的代次变化。按同一 opId/effectId 对齐意图与 dispatching 提交、fence_token 三代次、租约截止、撤权提交、门禁清点确认、实际写端起点与隔离接收端计数，外发只计被测动作，核单另计。

| 顺序 | 现场控制 | 强制结果 |
| --- | --- | --- |
| ① 意图前 | 先撤权再尝试提交 intent_committed | 拒绝旧代意图，外发 = 0、SSH 建连 = 0 |
| ② 意图后 | intent_committed 与 dispatching 提交之间撤权 | revoked_before_send，外发 = 0、SSH 建连 = 0 |
| ③ 待发已登记 | dispatching 提交后、首次真实写入或建连前挂起执行器，分别保持租约有效及等到过期，再提交撤权，门禁确认后放行。另测只过期未撤权、旧实例重连 | 同一出站互斥边界内清零未发旧句柄，实际写端拒绝旧代或过期租约，revoked_before_send，外发 = 0、SSH 建连 = 0。已连未发指令时另断言新增指令 = 0 |
| ④ 已真实出站 | 首次真实出站先发生，回执前撤权 | dispatched_unknown，只读核原记录（外部查询受 Q-13 约束），重发 = 0，失权主体结果、通知、推送和派生内容各 = 0 |

| 场景与现有入口 | 补齐的数据、约束及失败处理 | 观察入口与负例 |
| --- | --- | --- |
| AC-010，C05～C07 | 一次原始用户请求以同一 opId 保存已用轮次、工具次数、开始时间及待发步骤。并行预留也计入 3 轮、8 次与 60 秒边界，重连、服务重启、补充和迟到回执均沿用原计数。群协作发言计数独立。恢复只核原步骤，停止或撤权后迟到结果不启动下一步。 | 原操作步骤、实际请求及群发言分别计数。分别触及轮次与次数上限，重启后再投迟到结果，断言新增工具为零。 |
| AC-014、AC-020，C08～C10 | 事实标明长期约束、临时偏好、适用时段与来源性质。已确认过敏等重要约束只有有权者明确更正并核对后才能改变，临时菜谱、一次偏好、助手推测和他人转述均无解除资格。主动建议引用当前有效依据，关闭后以最新版本拦住在途建议及通知。 | 核对来源、当前事实版本、实际上下文与建议。先置重要约束再加入一次相反偏好，关闭建议后重放旧事件，核对约束仍在及新增建议为零。 |
| AC-024，C14/C17 | 停用或删除个人助手先提交停用映射、提升授权代次并作废排队，再经 Outbound Gate 清点旧句柄并确认。已提交 dispatching 仍按实际出站分界。清理逐项回报残项。 | 对队列、直发、工具下一步执行四段断言，覆盖重试、断线和重启。通用与共享范围不误删。 |
| AC-035、AC-061，岗位与项目记忆 | 普通问答、临时要求、重复进度、长日志、源码片段及凭据不进入长期岗位记忆。只提取稳定偏好与经确认约定，项目共享需主人确认。10 轮只计完整用户与助手往返，工具事件和进度不计轮。多条件同时触发按岗位、会话、新增来源水位合为同次整理；空增量不再提取。归档保留，删除唯一自动来源则停用该来源贡献，另有有效依据或人工确认的条目逐条复核。旧提炼提交前复核来源墓碑。 | 记忆来源集合、整理水位、真实提取请求、归档与删除前后状态。对 10 轮、结束和 30 分钟闲置同时触发计一次；删除后重放旧提炼，已失效贡献为零。 |
| AC-037，C21、C23、C28、C29 与收费派发 | 项目预算与收费领取共用项目锁及当前预算修订。结算触发暂停先升代，已领取、子代理、重试及两类创作仍须通过 Outbound Gate。已发单保留迟到费用。恢复决定绑定当前周期、币种、规则修订，重复恢复仅一次。 | 记录达到阈值、并行领取与实际发送顺序，按四段断言检查受影响项目。已知 5 元与未知 1 笔按 K03，金额上限不作硬封顶。 |
| AC-042，C11～C13/C27 | 原生和创作 Bot 分开确认，结果回原任务，素材、预算、版本和接收方组成决定摘要。创作提交与原生直发共用 Outbound Gate，首次发包前再次核对素材撤权、预算暂停和决定版本。 | 记录原任务、实际文件和账本；失权素材、失效链接、预算暂停和断线均不得生成或重复提交。执行四段断言。若实际发包先成而随后失权，只能核原记录（受 Q-13 约束），失权主体收到结果和通知为零。 |
| AC-044，/voice/transcribe 与 C32 | 录音授权、转写、草稿确认和聊天发送各有独立动作。识别成功仅填本人草稿，取消或切换账号使草稿与待发决定失效，不产生聊天发送。试听和朗读使用已核实来源，未知是否联网的音色需先获云端授权。 | 同时核转写服务请求与 chat 发送记录。取消转写稿时发送为零，未授权联网音色的试听请求为零。 |
| AC-050、AC-051，双会话、通知与设置 | 宽屏最多两个面板，手机仅一个。各面板按主体、模式、会话和目标分别保存草稿、队列、订阅与允许上下文。显式跨会话引用只提交来源及选段 ID，服务端按接收会话权限重新取文，禁止前端把源文直接拼入另一会话。换号清空旧面板与在途请求。发现待批后打开铃铛为第 1 次点击，铃铛内的 Code 卡直接展示目标电脑、项目、完整作用范围并在第 2 次点击消费同一决定，去 Code 原任务详情是次要入口。异常、失权、过期或已撤回待办在铃铛与 Code 原页均显示原因并禁用批准/拒绝按钮，共用处理器再次核验后保持原决定不变。无待办时首页活动条收起。 | 双窗使用互异的家庭、工作标记，再显式引用无权选段并换家人账号，核对出站上下文、订阅与旧链接。四端记录待批至批准点击数、空态、Code 卡目标/范围、无效待批双入口禁用及处理器负例、减少动效下的键盘可达。 |
| AC-052，C09、C10 | 整理操作沿用 p2_operations.id 为批次键。binding.manifestRef 指向受限 p2_assets 中的差异清单，列 factId、beforeRev、afterRev、来源、贡献关系及后续决定修订。C09 增加 action=撤销整理、batchId，preview=true 仅取差异和冲突。结果 Facts 增加 batchId、changes、conflicts、decisionStatus。changes 逐项含当前修订、原批贡献、后续人工决定、仍有效的独立依据及处理理由，均按当前权限投影。Q-08 确认绑定 batchId、清单摘要和当前修订。再次验权并锁定各条，逐条移除本批自动依据，保留后续更正、单独确认和其他有效依据。冲突列明原因，无法拆分的项保留现状待核。过期预览重取，按批次与事实去重，返回预览、已撤销或部分撤销及撤回、保留、冲突明细。经 P-06 记录决定，C10 仅补未完成的投影。 | 正常查看差异，后续更正或共享撤回后重开预览，应显示当前事实与冲突。误把普通确认用于批次撤销必须零写入，遗忘及撤权始终优先。30 天遗忘恢复使用 Memory 的原 action，不能拿作批次撤销恢复依据。 |
| AC-059，C43～C45 | 在 OpsView 增加 riskClass、policyVersion、decisionStatus 与 reasons，审批依据记录相同字段。Q-11 先查整句，再解析目标。高危、未识别或混合命中即 decisionStatus=blocked，拒绝旧卡，零审批、零建连、零执行。仅普通可逆维护允许 C44 逐次审批，消费前重查风险版本与完整命令。SSH 建连和发指令分别执行 Outbound Gate 四段断言。 | 原型只按完整白名单示例放行巡检或普通维护。「重启香港机」先选机，「重启香港中转A」直接常规审批。附带格式化数据盘、清理未知目录或任何未识别子句均整单硬拦截，无普通同意按钮，旧卡处理器拒绝变更。另在隔离环境核对建连与命令实收。 |
| AC-064，岗位定时任务 | 现有 Chat 路由 /bots/:id/schedules 与 botScheduleService.ts 已实查。其目标为 conversations，会直接生成 Chat 消息，不能把工作岗位定时投递接到该消息通路。二期新增下述 C46，以同一调度时间计算驱动工作任务入口 C21，投递仍走原岗位、原线程或同项目群。 | 核对一岗两条定时任务分别到单聊和工作群。已改绑定、缺登录、停用或移除群成员时核对暂停原因及实际出站数，另台同名项目收到数为零。 |
| C46 | GET/POST /code/roles/:id/schedules、PATCH/DELETE /code/roles/:id/schedules/:scheduleId · 主人 | Schedule → ScheduleView | 校验计划修订、岗位和同项目单聊/群目标 → 原子认领计划版本和触发时刻 → 以 C21 创建原任务 → 返回原任务 ID 与触发状态；结果未知沿原 opId 查询 |

**C46 岗位定时任务的拟增契约。** 路径为 GET、POST /code/roles/:id/schedules，PATCH、DELETE /code/roles/:id/schedules/:scheduleId，均限主人。GET 返回本岗位计划、可选单聊与同项目群和历史触发状态。POST 与 PATCH 入参除公共字段外包含 title、promptRef、cronExpr、enabled、targetKind，以及互斥的 threadId / groupId。目标必须含该岗位，threadId 仅该岗位单独会话，groupId 仅同项目有效群。时间解释沿用已核实的现有 Asia/Shanghai 调度规则，页面明示时区。出参为 scheduleId、rev、target、state、lastRunAt、lastOpId 与 reason，列表无数据为空数组。

保存时核对岗位、目标成员、提示内容权限和当前修订；到点以 scheduleId、计划修订和约定触发时刻原子认领一次，创建 p2_operations 后引用 C21，绑定当次 installId、projectId、roleId、目标线程或群、配置修订和数据代。新触发用当前有效岗位配置，旧在途保持原快照。改目标、停用、撤权后旧排队计划失效；助手缺登录或电脑离线按原未完成态暂停，恢复先查原 opId，未知不再发单。DELETE 只停未来及未发送触发，保留历史任务，已发送单独核对。家庭定时推送继续使用原身份过滤，工作结果不进入家庭广播。

#### 6.2.2 多模型提供商与首次配置增量契约

本节覆盖 AC-066～086。Q-12～Q-16 已拍板（主人接受推荐方案及对应代价，依据事项 85 e1298）。C01 向主人返回影响清单和当前版本，连接管理沿用 settingsProviders 入口。预览绑定主体、来源 ID、连接修订、用途及依赖清单摘要，变更后重取并重新确认，旧决定返回 409。C07 仅投影当前有权范围，C14 确认绑定单个助手。下述约束适用于通用保存、原单回查、恢复和交付。

**连接、清单和试聊（C01～C04）。** 设置与引导走同一服务。拒绝非主人的模型提供商列表、变更、探测、清单、路由和试聊管理请求。旧入口 `settingsProviders.ts` 的列表发现和能力探测可按 ID 读密钥，更新可沿用原密钥，删除检查 model_routes 后还涉及 Bot 解绑。二期必须在服务端统一核查清单、单测与批测、编辑、路由保存、停用和删除，旧端缺少必要身份或修订时拒绝并提示刷新。原有删除路径不能代替 Q-12 的决定。

- 每条记录唯一标识为 provider_configs.id，显示名只用于区分。新增时主人在会话内取得独立草稿 UUID，C03 的 sourceId 使用该预分配 ID，保存原子绑定同一 ID，草稿仅可按原主体、登录代和当前草稿版本试取清单。密钥只交给对应接收方的认证头。同一家同址且明确留空才能从加密字段取旧钥，换地址先清空并强制重填，跨家、重定向和旧端均不得借用。拒绝携带凭据、查询串或片段的地址。协议、主机、端口和完整自定义路径都要比对。
- 解析路径段，保留前缀，末段已有 v1 时仅追加资源段，否则在需要该版本的接口补一次 v1，重复版本段报错。以 OpenAI 兼容为例，`/gateway/v1/` 取清单落到 `/gateway/v1/models`，图片落到 `/gateway/v1/images/generations`。不同协议按实际能力匹配，禁止用模型名前缀猜协议。仅两个必需输入有效且停输后才发现清单，空列表、密钥失效、地址错误、连接失败和超时分别给检查授权、更换密钥、修址、查连通性和重取提示。重取只发当前一家清单。未明用途只在 unverified 中展示“用途待核实”。
- 服务端以 p2_setup 的主人行按 `provider/<id>` 隔离连接，rev 作并发版本，selection 中的 connectionRev、keyRev、catalogRev 分别标记连接、密钥和清单。C03 的 generation 表示本次请求代，另带 connectionRev，响应回显两者。Catalog.choices 内 Choice.generation 指 catalogRev。C04 试聊绑定主人本次明确确认的连接与选择，尚未保存的候选验证和实存验证分开。C04 另用 requestId 绑定当前试聊、连接修订、用途修订、清单版本和 `provider_id + model_name`。清单与试聊各自只收当前主体、来源、草稿或实存版本对应的最新请求。编辑、换源或换模型立刻撤销对应候选的旧请求资格，迟到回复只可核费。仅手动试聊收到该模型实际回复才记聊天验证。无关用途与其他家现有验证保留。
- **Q-16**。候选的地址、格式或密钥变动时，旧清单与验证不能用于该候选。新连接试用失败，原本可用的生效配置继续有效（D-38）。候选保存与生效分离。先主动试用，再逐项检查受影响的用途、模型与授权，付费试聊仍需本人单独确认。试用失败或缺项禁止切换。主人确认后同事务校验候选摘要及旧版本，更新连接与授权代次，作废旧凭据、旧验证及未发资格。原单只核原来源。地址、格式和密钥都与当前连接一致时，刷新失败属于生效连接故障。C01 立即把密钥失效、超时、空清单或连接失败映射到该来源的每个绑定用途，检查页和设置页均提供定向修复。取消表单仍保留探测结果。阻断受影响的调用，保留原绑定，重取成功后逐项核对清单和有效验证。切换后验证失败或日后失效暂停受影响项，回退须重新输入并核实原连接，重新走确认切换。

**按用途保存和跨端续办（C01/C02）。** 以主人、用途、expectedRev、requestId 和具体选择为准。单项锁住用途与目标来源，复核版本、清单、授权和模型全名，同事务更新 model_routes 与 p2_setup。清除只移除该用途的路由并推进其修订，跳过只记进度。并发提交按 §6.2 幂等，旧版本返回 409，按 C01 回读当前值与修订，主人对照差异后重新确认。提交前断网的未存项仍待办，提交后丢回执先凭原请求核对，成功项不重建助手、不重复试用或开权。升级按已有 ID 对照旧助手、会话和路线，仅补缺项。**Q-15** 按已保存的当前文本选择与匹配的 C04 真实回复判定家庭配置完成。未选、已存待试或试聊失败均可稍后继续，入口持续提示缺项，其他四项可后补。项目线按版本与权限引导电脑、项目、编程助手、预算，未设预算如实提示。

**来源与实际出站（C03～C07、C11～C18、C29、C32、C35）。** 下列动作共用 §6.2 的 Outbound Gate，执行 §6.2.1 和 §7.2 的四段断言。作用域增加来源 ID、连接修订、用途、完整模型名、用途修订和适用的家人策略修订，落入 binding 与 scopeDigest。按来源、用途与成员定位受影响操作。来源、路由或策略失效推进 authorizationRev，换钥或吊销还推进 keyRev，保留 budgetRev。沿用相同代次行、出站互斥与实际写端确认，覆盖旧客户端、直发、已领取、排队、重试及重连。

1. **Q-12**。停用、删除、撤权或确认连接失效先于实际发包时，依次验证意图前拒绝、意图后作废、dispatching 后含挂起到期在写端拦截。被测新发均为零。停用前先列受影响用途、家人助手、待发项与在途清单。主人确认后保留失效标记，revoked_before_send 的未发任务终止，恢复须复验并重新确认，旧任务只能重新提交。删除前须解除 model_routes、p2_family_policy 及 Bot 等关联并处理待发依赖。事务内重查引用，仍有依赖时拒绝删除。移除连接与密钥，历史来源快照与费用记录按原单保留。旧 ID 失效后，同名配置不得继承授权。其他来源正常使用。
2. **Q-13**。第四段若真实写入在先，已受理保留回执，已发未明记 dispatched_unknown，显示“结果待核对”。原单号、来源快照和已知费用可供当前有权者本地核对。失联且原授权仍有效时按已确认的原单规则核查。来源停用、删除、授权撤回或原凭据不可用时，只查本地，外部查询、取消和换凭据取回均为零，迟到回执只供受限对账，交付须另核当前权限与接收范围，禁止借原单回查绕过。迟到凭证限权去重对账，失权者的结果、链接、缩略图、缓存、推送、通知、摘要和记忆新增均为零。禁止重发、改投、把未知算未执行或承诺退款。
3. **Q-14**。主人独享 C14 的安全聊天选择，取启用、授权且支持聊天的具体来源和全名，复核 p2_family_policy、成员与创建者。关闭自建、撤回默认或停用成员立即拒新建、停用旧助手、拦截未发。仅来源失效时也封锁相关调用，恢复依 Q-12/14。直接改选与撤回后重设均推进策略版本。新建按当前明确授权检查，旧助手保持暂停，主人在 C14 按助手逐个确认跟随或复启。C05 先向使用者展示旧会话选段和排队消息范围，按消息、内容摘要与新策略修订重新确认才可发送一次。拒绝或未确认零外发，Q-12 已终止的任务不可复启，旧决定不能送往新来源。普通聊天、同名模型均不能代替。权限变更广播按身份投影，家人不收 provider.access_changed 的来源字段。专属 Bot 跨成员的列表、检索、邀请和历史零命中，链接统一无权。
4. **AC-086**。C11 优化只走所选聊天来源，取消零生成。C12 用独立图或视频选择，锁定原会话、来源、模型、版本、选稿、材料、预算和授权。失效后须重看新预览并另确认。仅向对应一家提交本次获批描述及素材一次，C13 按原会话交付。binding、params 和 p2_usage.attribution 保存当次来源 ID、完整名、用途及版本，按原 effectId 对应唯一 call_key，优化和生成分账。C29 按 §5 对账，名称变化或删除不得回写旧作品或费用，未发零计费。

**界面、身份和证据。** 主人离开设置编辑、引导切步、手机返回先触发草稿保护，步骤导航只读实存，留下时原触发处复焦，放弃时丢弃草稿再读目标页。只有“保存并检查”提交用途选择。切主题或视口时，当前编辑器内的演示密钥、已填提示、清单和保存资格同步恢复。改址、放弃、保存成功或换号立即清掉密钥输入。换号或失权优先取消在途、卸载表单、清搜索、草稿及缓存，旧标签和历史直链重新验权。家人仅收获准助手和个人偏好，缺服务提示“请主人完成设置”。C01、错误、预览和推送均省略管理字段、模型全名、地址、凭据和单价。按验收场景 §3.1 在隔离接收方以同一窗口先证正例可见，再按主体、用途、来源、全名、脱敏材料标记、密钥匹配布尔值和请求时序分计清单、试聊、提交、查询、取消。真实双端、设备和账本证据待实现采集。

#### 6.3 代码落点与模块边界

| 已核实目录或定义 | 复用范围、改动依据与实际入口 |
| --- | --- |
| `packages/shared/src` 的 common、chat、memory、usage、code、workerDevices、codeAttentionProtocol | 共享 DTO、权限枚举、拒绝原因和版本。新增受限类型采用显式投影。旧端未知能力保持禁用。 |
| `apps/server/src/routes` 的 bots、conversations、family、memories、usage、settingsProviders 与 `ws/clientHub` | 当前 bots 主人查全部、家人筛 family_shared；广播已有 broadcastAll 分支。D-54 需改为先限域，模型提供商变更明细只发主人，个人事件只发本人，运维只发主人。复核 toBotDto、sanitizeConversationForViewer、broadcastConversationToMembers、搜索、任务与清理调用。 |
| `apps/server/src/services` 的 memoryContext、memoryExtractor、chatSummary、chatLinkReader、chatPdfReader、chatToolLoop、groupOrchestrator、chatUsage、chatPricing、modelProbe、outboundGuard | 复用工具上限、资料解析、计费和模型核验。新增 Pi 编排、Hindsight 投影、创作任务与受控 SSH 连接边界，分别解决跨步、跨年、付费回查与云端代连。定时任务同样走服务层。 |
| `apps/server/src/routes/code*.ts`、workerDevices 与 services 的 codeSendDispatcher、codeRecovery、workerDeviceDispatch、codeAttention、codeWorktree、subagentOrchestrator | 主聊天、角色直聊、普通会话、主管派发、群点名、圆桌、手机工作卡、定时与队列共享安装校验、接手、回执和审批。新增任务依赖与证据关系，沿用既有原任务身份。 |
| `packages/worker/src` 的 pathGuard、permissionPolicy、approvalGate、worktreeManager、dispatchReceiptStore、sessionManager 与已有七款适配 | 目标机核验路径、账号、权限、停止证明与助手能力。自定义程序分离路径和参数，禁 shell 拼接。注册表串行写、唯一临时文件原子替换。 |
| `apps/web/src` 的 AppShell、Sidebar、ChatThread、ComposerBar、BotAvatar、ChatSearchModal、FamilyMemberCard、MemoryManagerCard、SettingsPage、CodeWorkbench、CodeThread、CodeWorktreePanel、CodeAttentionInbox、MobileSheet、MessageMarkdown | 复用主题、登录、消息、Markdown 清洗、工具时间线、头像和移动抽屉。只挂当前设置项。新增个人表单、运维台账和运维审批，避免工作通用审批带出“总是允许”。 |
| `apps/desktop/src-tauri`、`apps/desktop/scripts`、`apps/mobile` | 桌面安装、托盘、目录授权和 Worker 生命周期。安卓复用共享网页与录音、通知桥。真实 APK 由项目既有签名流程验证。 |
| `apps/server/drizzle`、`apps/server/src/db/schema`、backupService、backupRestoreArchive、backupRestoreSql、backupRestoreMaintenance | 增量迁移、版本清单、归档恢复与维护。禁止把真实凭据、备份主密钥、签名文件或原型放进源码和发布包。 |
| DR-02、DR-04 隔离可行性 | 第 7 轮环境阻塞原因仍在，缺 ARM64 2 核 24 GB 隔离主机。事项 85 e1307 仅豁免阶段 2 的目标环境实测。阶段 4/5 按 §6.4、P-06 核 Pi、Hindsight、PG16 同机联跑峰值及停服补办、旧备份真实 Hindsight 投影恢复及零复活。两项通过方可部署上线。 |
| DR-03 运行时与守卫 | packages/worker/src/runtime 按下表核验可执行文件、协议与能力。sessionManager 和进程登记负责执行端证据，Hub C27 绑定安装与单写代次，缺证暂停。设计依据为[八助手隔离实测](审查/证据/DR-03-八助手隔离实测.md) §2～§6。 |

**DR-03 适配约束。** 实测入口与当前 Worker 能力分开登记，按安装、工作副本、账号、实际程序版本及协议入口核验。每个能力独立开放，失败保留上次成功记录并标过期。

| 差口 | 对应组件与实现要求 | 核验边界 |
| --- | --- | --- |
| G-01 | codexAppServerRuntime 的 turn/interrupt 只表示轮次中断。必须按任务登记的 PID、启动标识与执行代终止写进程树（killTree），查残留子进程为 0，并对非空标记文件二次稳定采样。 | 仅中断、残留、采样增长或回滚均拒绝接手。只处理本次任务进程。 |
| G-02 | Codex 原生 thread/fork 已产生新 ID，适配器 supportsFork=false，待补协议映射。 | 重验原 rollout 完整、新旧 ID 分离后开放。 |
| G-03 | 本机缺 claude-agent-acp，claudeAcpRuntime 返回 CLAUDE_AGENT_ACP_UNAVAILABLE。单列已核实的 claude.exe CLI 路径，使用 -p、stream-json、--resume、--fork-session 与 control_request(interrupt)。 | ACP 标缺配置。CLI 仅在本机显式选定、账号及读写限制、审批、事件、停写验证通过后独立就绪，缺控制的岗位拦截，禁止静默换入口。 |
| G-04 | opencodeServerRuntime 对 2.6.6 改按 Basic 用户 opencode、受控临时口令及 /api/*。GET /api/info 核 JSON 与实际版本，POST /api/session 传 location.directory，POST /api/session/{id}/prompt 传 text。GET /api/session 及单项查回，POST /api/session/{id}/interrupt 与 /api/session/{id}/fork。 | 旧 /global/health 返回 HTML、POST /session 为 405、用户 nbot 为 401，均判不兼容。仅版本命中不能就绪，实际适配前阻断该路径。 |
| G-05 | OpenCode 不在 PATH，npm 2.6.7 为占位脚本，实测可执行文件为 .cli-zNwu9teB/bin/opencode.exe 2.6.6。 | 校验规范路径、文件身份与真实版本，允许手动指定后复检，禁硬编码临时目录。 |
| G-06 | agy 的 session/fork 已验证新 ID，acpRuntime 仍报 supportsFork=false，按入口补齐。 | 避免连带开放 dsh。 |
| G-07 | dsh --profile acp 默认 deepseek-official 缺密钥，不能假设 agent-default-model 生效。实测用 session/set_config_option 选 magpie，仅向本次子进程传 MAGPIE_GATEWAY_KEY。 | 按实际授权核实模型和密钥环境，缺项停在配置，日志不含值。 |
| G-08 | dsh 的 session/list 在打开期间漏当前会话。按确认过的 ID 查回，关闭后再核列表唯一性。 | 暂缺显示同步中，禁止据此重建、改绑或重发。 |
| G-09 | Cursor CLI 未登录，ls 需要 TTY，SDK 存在只证明依赖在场。 | 标受限，完成登录后复验会话、恢复与停写。 |
| G-10 | workbuddyRuntime 所需 codebuddy --acp 不可用，CodeBuddy IDE CLI 拒绝 --cli 且报产品未就绪。 | WorkBuddy/CodeBuddy 无头入口本机不支持，桌面另验。 |
| G-11 | 完整 Pi 未安装，Worker 无对应运行时。 | 本地入口待验证，与云端 Pi 核心分开记录。 |
| G-12 | C27 与 Worker 在恢复、接手及每次写入前同时核 installId、规范工作副本、账号、实际版本、原生 ID 和持有代次。 | NBot 强制拒绝跨安装同名目录，换号或升级冻结并重新核验。禁止依赖原生目录隔离。 |

**保护区**。参考项目只研究行为，不复制 Orca、Oryn、oryn-core 的代码、程序、服务或数据目录。构建清单、进程、网络和差异四处核验。清除继承的其他工作台身份、回报目标和会话环境，仅传本任务身份。工作流权威源为相邻 coding_flow 仓库。二期消费当前内置版本，默认上下文注入。仅主人选择“接入当前项目”并核对新增、跳过清单后二次确认，已有同名文件保留；目标项目 `.agents/` 与 `AGENTS.md` 其余情形零写入。

**依赖边界**。本次实查 server 清单已有 pdf-parse 2.4 系、pg 8 系和 Fastify WebSocket，前端已有 lucide-react、react-markdown 与 rehype-sanitize。拟新增 Pi 官方 pi-agent-core 及必要配套、官方 Hindsight 自托管服务、服务端受控 SSH 客户端。Pi 只接收 NBot 暴露的限域工具，Hindsight 只经适配层写入、召回、删除和重建。SSH 只在后台受限执行器中加载。优先复用现有 HTTP、加密和对象存储能力。具体锁定版本、许可证、ARM64 镜像或可复现构建、服务资源占用及连接库主机身份校验须以同一候选实测登记，未获证据前保持待核。前端基线白名单外依赖另行拍板。

#### 6.4 决策落实与端到端规则

**范围与顺序**。D-01 的批次代码保留。D-25 的 13 项按 D-29、D-31 收敛为第 1～8、11 项，三期再验 9、10、12、13。D-45 的 A-25～A-32 和 D-40 的画布、全自动制作留至三期。工具团队自动门禁 D-04 是 NBot 产品里的主人操作。本仓阶段 2 仍按独立职责交接，当前没有启动开发批次。

**家庭、首次使用与创作**

- D-37、D-38、D-39，C01～C04，AC-001、AC-002、AC-044、AC-066～086。三步界面见 §3。第一步选择家庭或工作，允许跳过和跨端续办。第二步集中管理多家模型提供商，按五种用途分别选一家及一个完整模型。第三步只按 C01 展示 C02 保存结果及独立验证状态。入口、页签、字段、校验逻辑和默认路由均以用途及当前来源为准。Magpie 仅是 `01` §2.3 和场景 24 的样例来源，产品无需绑定特定服务。Q-15 家庭线仅在当前文本试聊收到真实回复后标完成，未选、待试、失败可稍后继续并持续显示缺项，普通成员仅试用已开放助手和设备偏好。
- **首次聊天推荐（DR-18）**。第二步首次出现多个聊天候选时，在文本选择框下展示一条 C03 推荐，注明模型提供商、完整模型名和一句日常用语的理由。推荐须来自该家当前清单，且有已核实的能力说明支撑，如支持连续对话。只知道可聊天却缺少推荐依据时显示“能力待核实，请自行选择”。用途未知的模型只列入 unverified。切换来源或连接、清单变更时撤掉过期建议。推荐不预选、不写 C02、不触发 C04。点击试聊后先确认接收方、地址、全名和可能费用，未知明示，再按 §6.2.2 单次验证。
- 服务连接复用 `apps/server/src/routes/settingsProviders.ts` 的 `/settings/providers`、`/settings/providers/:id`、`/settings/providers/discover-models` 和 `/settings/routes`。C01～C04 只组织引导和核对流程。模型提供商保存与用途保存分开，新增一家不自动改写其他用途。地址保留自定义路径与唯一版本段，如 `/gateway/v1`。OpenAI 兼容、Anthropic 兼容按每家实际配置选择。两字段填入顺序不限。每家单独取消过期请求，校验登录主体、该家 ID 或草稿 ID、配置修订与请求代。换地址清空旧密钥。同一模型提供商同址才允许留空沿用。其他模型提供商凭据禁止复用。
- 每项绑定键为 `purpose + sourceId + 完整模型名`，验证证据另绑定连接修订。候选按该家已确认用途过滤，未知项标“用途待核实”。变更名称只更新展示。地址、密钥、接口格式变化先使该草稿的旧清单和验证失效，生效边界见 Q-16，列出受影响用途并提示重新核对。换到不同模型提供商的同名聊天模型也要重新试聊。某家失联、失权、清单为空或模型下架时只标受影响项，保留其余绑定和核验。禁止同名替换、跨家自动重试或转送材料。按模型提供商及模型串行探测，失败只写 probeNote、probedAt、stale，保留最后成功记录供核对。
- 相关入口包括默认聊天、家人安全模型、语音、创作、管家工具、费用和配置检查。D-54 主人端安全选择器按获准的模型提供商与完整模型展示，失权拦队列。D-34 云端朗读换接收方后重新授权。D-40～42 已提交的作品按原模型提供商和原任务核对，外部取回受 Q-13 约束，待确认稿变更来源需重新确认。费用按实际服务、模型、用途和当时价格记账。
- 获取清单、选择、保存、前后切步和重新打开均不自动试聊、生成、转写或朗读。试聊由主人确认后单独发起。云端朗读候选与 D-34 授权分别保存，默认关闭，启用前核对文字去向、适用成员与费用。设备的本机优先偏好独立于授权。改用本机撤销云端授权并恢复本机优先，保留来源与模型全名。显式清除模型同时撤销对应授权。每次播放前核对当前成员、来源、模型和授权版本，未授权仅走本机，缺音色则提示安装或阅读，C32 外发为零。四个非聊天用途可逐项清除。未填项目选择“稍后再配”即可继续。C02 逐项写入时，以用户、用途、来源和当前版本核对，失败或断线先读原记录；未提交的用途保留原实存与本人草稿，成功项不重复提交。Q-16 候选先试用核对再确认切换，失败保留原连接。切换后故障暂停关联用途，回退重填重验。第三步与设置共读，返回修改只重验受影响项。
- D-08、D-09，C05～C10、C29。按当前模型有效窗口预留回复和工具空间，接近窗口时浓缩较早部分，保留近期原文、有效摘要和本会话可用记忆。现有单聊 20、群聊 24 条及摘要门槛只限制处理批次。摘要覆盖到消息及版本，允许本人查看纠偏，缺口主动回查。中文两字短词和完整短语以参数化转义匹配，先权限过滤再按时间与 ID 分页、高亮并定位原话。删除消息、成员清空、可见性变化同步使摘要、索引与派生入口失效，异步补办。主人管理检索可按成员查全家普通私聊；家人仅本人参与会话。D-54 的专属 Bot 及专属对话按更具体的仅本人规则隔离，主人保留策略、停用和协助清理权。管理检索结果禁止灌入 AI。费用入口与响应仅主人，覆盖测试、语音、整理、检索、OCR、多步、工具、优化和生成。
- D-10、D-11、D-28。普通聊天和单份阅读沿用原助手，群内维持纯点名、主控接力、圆桌与停手上限。管家确需多步才将最小上下文交 Pi。一个用户请求累计最多 3 轮、8 次工具调用，已有及并行逐次计，沿用工具总时限 60 秒。补充只改未提交步骤，达到上限展示已办、缺项和继续入口。结果卡含工具、用途、参数摘要、来源、耗时及状态。公开网页每跳解析并绑定已核实公网目标，拒绝本机、私网、元数据地址及重定向绕行，校验实际连接地址。PDF 按页分段，扫描件先明确去向再调用识图或可选 OCR，失败保留原件。材料统一作不可信数据。MCP 与文本技能默认关闭，按助手、成员、会话取交集，家人仅明确获准的安全只读。主人专属助手的本地只读走原安装与已授权目录，离线拒绝，不入补发队列。普通 Chat 写删和命令均拦截。
- D-29、D-30、D-32、D-48 采用下表。Hindsight 整理和检索以权限域分开，使用最小化片段、稳定来源键和来源版本。请求前、入库、召回后、拼接、引用跳转和主动建议均核对 NBot 当前版本。服务返回推断仅作线索。无片段级排除能力时整段停供，改用已核实的独立依据。停用期间保留原话搜索、核心记忆、更正和遗忘。补办以来源水位和内容版本防重复。迁出保留可见事实版本、来源、关系、缺口、处理清单与停用决定，停用服务后从获准资料重建，恢复期限按首次生效时间。
- DR-02 真实可行性前置。取得合规主机后，隔离环境必须固定 ARM64 主机规格、镜像/构建标识、许可证、PG16 扩展清单、合成资料集和资源上限。执行顺序为安装并启动 Pi 核心、Hindsight 和 PG16，导入合成历年资料，运行普通 Chat、按上一步结果继续的只读多步、Hindsight 停服、重启、恢复补办和权限过滤。通过判据是全部服务在目标架构真实启动，PG16 扩展可用，普通 Chat 在整理停服时仍可用，恢复只补缺项，中文整理与召回按题集命中且无越权，记录峰值/耗时/失败与恢复后状态。当前缺 ARM64 2 核 24 GB 隔离主机，第 7 轮所列 DR-02 同机资源和 DR-04 真实 Hindsight 投影恢复风险仍在。按事项 85 e1307 仅豁免阶段 2。目标机就绪即补做上述全量同机实测（含并行负载）及 P-06 真实投影恢复，阶段 4/5 核齐证据后方可生产部署。
- D-40、D-41、D-42，C11～C13。原专用生图助手继续沿用明确文字即单图、无文字提示补充；新内置生图和视频 Bot 直聊只优化时零生成。按角色分别处理构图光影和运动节奏。允许用原话、优化稿或手改，原样转交逐字保留，选稿、参考图、途径、接收服务或参数变动即旧确认失效。只传获批正文和单张获准参考图。生成入口根据所选模型提供商的实际能力核对 `/v1/images/generations` 与 `/v1/videos`，转写与云端朗读分别核 `/v1/audio/transcriptions` 与 `/v1/audio/speech`。实际进度、回查、取消和取回按服务核实，来源失效或撤权按 Q-13；文件可重新打开、视频可播放下载才完成。专业 Bot 在原处署名直接交付，群内明确交给某 Bot 计本次点名。离群者禁止获取标题、缩略图或下载，来源和授权仍有效时原群其他授权人依当前权限取回。Code 生成计入原项目，家庭不可见。
- D-54，C14～C18。服务端固定创建者、个人可见和默认安全对话路由。创建、编辑、直链、邀请、历史、搜索、记忆提炼、工具、队列与广播全链同域，普通外部问答不得以人设提升权限。默认安全模型按来源与全名核对，显式撤权立即停用，来源失效即拦新发，旧发送资格作废。Q-12 停用前列影响，确认后终止未发，删除先解绑，恢复须复验并确认。Q-13 已发失权只查本地，未知标“结果待核对”，迟到回执仅作受限对账，交付另核。Q-14 改选或重设后主人逐个确认旧助手，使用者核对旧会话及待发范围再确认。本人单聊仅本人私密、家庭共享、该 Bot 习惯。禁多人群、Code、本地目录、命令、外部写与高危插件。生成头像仅有单独授权时进入专用确认，个人表单隐藏模型源与金额。清理事务先停用并解除对话访问，再清会话、摘要、专属记忆及孤立附件，通用个人和家庭记录按独立来源保留，失败项可续清。

| 家庭记忆编号 | 数据、动作与观察点 |
| --- | --- |
| M-01、M-02、M-03 | 核心置顶独立取用，取消重点转普通。按姓名、编号、日期、同义线索与有效时段召回；主动补查授权原文，受工具上限约束，列已查时期。 |
| M-04、M-05、M-06 | 自然语言记改忘先定人和事实。只合并同人、同范围、语义及时间相容的记录，独立事件分开保存。变化切有效期，记错则修订旧归属；候选多时先问，未选零修改。 |
| M-07、M-08、M-09 | 私密归属人逐次核文字和接收范围。撤回即时失效，仅展示获准片段。回到原问题追溯独立根来源，猜测的摘要仍归同一根。无摘要也可定位临时原话。 |
| M-10、M-11、M-12 | 定期增量整理，失败保留未处理区间。相对日期按发言当时当地解释，发生、补录、生效分存；长期事实不因年代失效，计划、取消、发生分开。 |
| M-13、M-14、M-15 | 冲突标疑点请有权者核对。保留变更人、时间与前后版本。恢复先查新值与范围。重复、缺来源、身份不清、过期和未处理按问题键去重，可纠正或忽略。 |
| M-16、M-17、M-18 | 关系边按时点与权限逐跳过滤，支持别名与拆错人。按发生年展示人与主题，未知日期另列。跨年分析按 K05，结论可下钻。 |
| M-19、M-20 | 多次有效习惯且已允许才建议，可看理由、纠正、忽略、关闭，零自动对外动作。留真实 Hindsight 处理与召回凭证、原文补证、停机迁出和 K06 对照。 |

Q-08 整理撤销按 §6.2.1 AC-052 逐条撤回本批贡献。撤回项、保留项、冲突原因与当前生效值同屏核对，人工更正、单独确认及其他有效来源优先，遗忘、撤权、永久清除持续生效。

**工作团队与三端界面**

- D-02、D-03、D-06、D-14、D-16、D-17、D-46，C19～C24。全局小助理唯一且不可删，内置词沿用 `01` §3.2.2，可改可还原。先读授权项目说明、结构与已有角色，空项目补目标，读不到允许手填。先建议复用，再预览差异。每项目复制研发主管、需求澄清员、方案设计员、切片规划员、前端工程师、后端工程师、代码审查员、交付沉淀员及对应技能，允许多岗同助手、缺配置先保存。审查只读，文档岗按职责限写。可改主管、提示词、排序、群和定时目标。删除前交接在办任务、主管及管理员；内置岗可恢复，自建岗历史节点只读。项目加号含建岗、群、普通对话和管理。普通对话默认无团队流程，原工作流记录可查，技能在会话设置按需启用。
- D-04、D-07、D-13、D-21。一个目标一单，派活写接收人和位置、目标成果、逐条标准、依据与停机条件。补充与返工回原单。主线只汇报摘要及成果位置，节点钻取完整任务、证据与未解决项。分步逐阶段确认；产品 Auto 停在需求、方案、开发后独立审查二选一、人工通过后交付。状态含待验证、已通过、未通过、待主人确认。标准或版本变更使相关检查回待验证。必做项、子任务、待核操作、约定合并或人工验收未完成时列卡点与责任人。取消记录取消。Bug 按依赖串行处理，修后自审并由另一端核接口，同问题三轮未果停机。圆桌一次一岗，无新增跳过，默认 6 次、可选 2～15，停止或插话清空未发言队列，主管收束。
- D-05、D-12、D-15、D-18、D-19、D-20。按电脑和项目分组，工作区单开可全收，折叠保留目标与草稿。岗位各一主聊，左列活动会话，右侧历史按来源、标题和状态找。结束后可归档，恢复回已结束；已归档禁发、改、分叉，排除活跃统计。永久删除限已归档且确认，交付证据独立保留。群内明确点名优先，其次本条下拉，最后唯一管理员；自动回复不再触发，失效保草稿。排队和插话按 Bot 选择，Enter 与按钮同路；仅支持中断再发先解释，无法插话保草稿。跨岗、阶段、切片、审查均新会话，同子任务返工可续。跨岗按接收岗配置，岗内子代理显式同助手、模型和思考强度，任一缺失或跨职责启动数为零。
- D-22、D-23、D-26、D-27。岗位记忆与确认后的项目共同约定分域，工作群只用群可见资料和获准约定。明确记改忘立即处理，其余按 `01` 建议每 10 轮、任务或会话结束先到者整理，主聊闲置 30 分钟补办，水位防重复。会话删除清理仅由该会话自动提炼的记忆，手工确认独立复核。小助理可见主人专属与当前项目获准资料。验证全新电脑独立安装、登录、运行、断线、更新和共存环境。工作执行由现有外部助手承担。
- D-36、D-43、D-44、D-47、D-51，C25～C29。按安装、助手、账号、版本缓存能力。启动、上线、重扫仅轻量存在性与版本核验，排除会启服务、自动升级或调用交互终端的列表命令，停用跳过；完整模型与档位在配置、启用、派活时加载。就绪、需登录或缺配置、未安装默认折叠、已停用四组。选择器只列当前机已安装且启用项，未就绪说明缺项，空态直达设置。扩展 Gemini CLI、Kimi CLI、Qwen Code、GitHub Copilot CLI 等目录，非标准路径立即复检。自定义 ACP/CLI 在隔离环境无副作用核验，禁止触发安装器、批量拉会话、付费或写项目。不能证明拦截能力时封锁需该能力的操作。编辑、停用、删除先核受影响绑定和在途任务。离线可看最后核对时间。绑定更新只改新派任务；在办显式交接先停写、核审批和未知结果，再预览摘要，新助手启动失败保留原配置与工作副本。
- 工作树标签按未指定、任务指定、正在使用、审查目标、上次确认分别显示。打开呈现电脑、分支和完整目录。任务与实际不符同时标出，失败回主目录时当前仅可查看。按任务 ID、启动代和序号接收执行端依据，不持续监控命令。项目预算从引导和设置共用 K04，预算闸覆盖岗位、后台、子代理、重试和两种创作途径。
- D-24、D-49、D-50、D-52。设置左侧按日常与家庭、AI 能力与助手、工作台与运维分组。通用与外观管资料、主题、朗读与通知；记忆与家庭管记忆状态、家庭成员、飞书；模型与服务管理模型提供商、搜索识图、用量预算；助手与工具管 Bot、技能、MCP；本地编程助手管扫描、模型可见性、内置工作流；安全与备份管授权、备份、服务器。搜索基于角色许可清单，页面和子项只装当前分段。设备记主题，离开编辑先保护草稿。模型提供商为设置、搜索、表单、按用途选源、安全模型入口、检查、故障与修复提示的统一名称。平台前缀属于完整模型名，接口格式、OCR 服务和本地编程助手独立标注。头像由本地名称、用途关键词排序，缺项补足五枚，首枚默认，手选优先。只有手动生成确认后外发脱敏描述；失败保留表单，迟到结果只供预览，用户选用才替换。

| 原生能力 | 实现与逐款核查 |
| --- | --- |
| A-01、A-02、A-03、A-04、A-05 | 适配器按权限列工具、技能来源、MCP、插件与 Hooks、模型和档位，实际调用核目标、前后动作和限制。 |
| A-06、A-07、A-08、A-09、A-10 | 按原机、账户、项目、副本及原生编号定位，按时间和标题筛历史，核双方续接与历史缺口。进程事件与真实作品关联，失效链接不标交付。 |
| A-11、A-12、A-13、A-14 | 无付费检测和能力差异表。版本或登录变化后重新核验。按停止证据单方接手；未知时只读。 |
| A-15、A-16、A-17、A-18 | 完整 Pi 核模型、工具、技能、恢复和停止。Claude Code 核计划、审批、压缩、重启与插件。原生子代理和后台任务展示实际配置、待办与停止结果，未决时父任务保持待处理。 |
| A-19、A-20 | 已结束轮次才分叉或回退，先预览消息和文件范围。保留已发命令、外发和费用。展示原生上下文、压缩与记忆来源，缺失标未知。 |
| A-21、A-22、A-23、A-24 | 项目创作分别确认图与视频，绑定来源、工具、轮次、版本与费用，原工作任务取回。项目落盘由获权岗位执行。回原助手先停写核身份，缺直达能力列编号打开、副本或摘要交接。 |

每项在 Codex、Claude Code、Cursor、WorkBuddy、agy、dsh、OpenCode、完整 Pi 按终端与桌面入口分别记版本、账号标记和“已验证、受限、不支持、待验证”。分别判回看、重启可续、原生列表可见、双方轮流续同一会话。原生有能力而适配遗漏记待补。仅复制、分叉或摘要交接时明确新会话，主人同意才继续。

**DR-03 本机原生能力矩阵。** 2026-12-25 取证。Claude Code、Codex、agy、dsh 已跨原生进程按同 ID 续聊。五款深测入口均已验证同 ID 对话、停写及 A→B 有序交接，OpenCode 的服务重启续聊单列为待验证（DR-21）。下列数字是探针分项结果，保留初测失败和补证。按 §6.3 G-01～G-12 落实接入边界。

| 原生入口 | 分级及会话核对 | 停写与分叉实证 |
| --- | --- | --- |
| Claude Code 2.1.353 CLI | 已验证，37/37，原生记录唯一，ACP 缺桥 G-03 | 中断后 8→8，B 一次，--fork-session 新 ID |
| Codex 0.180.0 app-server | 已验证，网关可用，OpenAI 账号未登录。初测 33/37，补证 14/14，thread/list 唯一 | G-01、G-02，killTree 后 59→59，B 一次，thread/fork 新 ID |
| OpenCode 2.6.6 CLI/HTTP | 34/34，原服务内同 ID 第二轮读回上下文，消息 3→6，列表唯一。原 `opencode serve` 退出重启后按原 ID 续接未测，适配受 G-04、G-05 限制 | `POST /api/session/{id}/interrupt` 后写进程归零，标记 13→13 稳定 8 秒，A 在前、B 接手一次，fork 新 ID |
| agy 1.6.4 ACP | 已验证，29/29，列表唯一 | cancel 后 12→12，B 一次，session/fork 新 ID，G-06 |
| dsh 0.3.0-rc.4 ACP | 已验证，27/28，关闭后列表补见唯一 ID，G-07、G-08 | cancel 后 14→14，B 一次，session/fork 返回 Method not found，不支持 |
| Cursor CLI 2026.12.15-99da7c2 | 受限，未登录，G-09 | 会话与停写未测 |
| WorkBuddy / CodeBuddy | 本机无头 CLI/ACP 不支持，G-10 | 桌面能力待验证 |
| 完整 Pi | 未安装待验证，G-11 | 会话、工具、停止待验证 |

**DR-21 重启续接门禁。** 另一服务共用数据目录读回原 ID 仅证明可读取。阶段 4 重写 OpenCode 适配器时须对齐 G-04 的 `/api/*` 接口与 Basic 用户 `opencode`，先记录原 `opencode serve` 进程退出，再以同一安装、账号、工作副本和数据目录启动新进程，核对新 PID、按原 ID 续发一轮、正确读回前文及列表中该 ID 唯一。缺任一证据则该能力保持待验证。阶段 5 复核同一链路。

**DR-03 停写与接手。** Codex 单发 `turn/interrupt` 虽返回 interrupted，两个写进程仍活着，8 秒内标记从 7 行增至 49 行，另轮写满 120 行。禁止单独将中断回执视为停写证明。Codex 必须叠加 `killTree`。所有入口都要有原生停止回执、任务写进程树及残留子进程为 0、非空标记文件二次采样稳定（探针间隔 2.5 秒，核文件身份、行数和内容，防回滚假稳）。缺证、超时或后台仍可写时暂停原单，第二写入者写入数为 0。证据绑定当前任务、执行代与 G-12 身份，原子争用单写权，只有一个接手者能换代。旧代迟到事件拒绝，接手后所有 A 行应在唯一 B 行之前。四款可分叉入口仅在完成轮次后显式另开新 ID，dsh 只可经确认另建复制或摘要会话。

**安装与能力边界。** Claude Code、Codex、OpenCode、agy 原生均允许从同名目录跨安装访问同 ID，仅 dsh 按 cwd 拒绝。守卫探针对五款全部拒绝跨安装。Claude 空配置与 Codex 空 CODEX_HOME 的负例成立，OpenCode、dsh、agy 换号仅验证守卫。仅 agy 在探测中真实从 1.5.32 更新至 1.6.4，其余版本变化由守卫模拟。桌面 GUI 受限，仅核存在性与可取版本，含 Codex MSIX、Antigravity、WorkBuddy、CodeBuddy CN、DeepSeek Harness。Claude Code 和 Cursor 桌面未安装。上述限制含证据 G-13～G-15。

**跨端与运维**

- D-33、D-34、D-35，C30～C37。飞书以租户、账号、窗口、原会话双绑定，平台事件 ID 和发送结果防重；解绑或移除成员即失效。私聊分享先确认文本，群任务板继承当前成员范围，提醒与链接同步撤回。朗读只能自动使用已证明离线的本机音色，不能核实时给安装指引。云端显式开通前零上传，试听、播放、停止与语音输入分开，切换先停上一条。家庭转工作仅主人核准的脱敏摘要。聊天中的工作助手默认逐岗关闭，打开后引用同一主聊和工作待办，阶段提醒默认关，审批、提问、完成和异常默认提醒。关闭显示保留 Code 与必需铃铛。工作助手和家庭管家相互无上下文。
- 网关、插件和电脑控制默认关闭。管家只拟家庭请求，工作小助理列主体、设备、应用、目录、读写、外发和期限，由主人确认。缩小或修改范围作废旧卡。第三方本人登录显示待办理。令牌只展示一次，服务端只留不可逆校验值，按成员、群、助手、动作与期限缩权。插件按代码内容和权限指纹启用，变更重批。Q-10 简体中文与英语覆盖桌面客户端、宽屏网页、安卓、窄屏网页的引导、Chat、Code、设置、审批及加载、空态、错误与无权提示。缺译显示中文并登记缺项，用户原文、代码、路径和外部助手原始输出保真。Word、Excel、PPT 默认写新副本再预览，失败只清本次临时对象。电脑操作限指定应用，停机键抢先封锁后续输入，本机人工接手需确认停写。实时画面与录制保留三期。
- D-55，C38～C45。主人单独打开 owner_only 运维会话，云端 Pi 只提交服务器编号和有界动作，批查按明确环境展开授权集合，逐机返回采集时间、磁盘、容器、服务或脱敏日志尾部。先按 Q-11 整句检查，高危破坏、混合请求含未知子句均硬拦截。通过后，模糊单机目标返回别名、环境、地址，点选绑定稳定 ID。后台只读目录限定允许的操作、参数和输出字段，禁止把模型自由文本交给终端。写类统一核实时服务、路径、状态、禁区和风险。清空系统目录、格式化、可能破坏登录的远程连接或防火墙改动、无可验证恢复依据的数据销毁一律硬拦截，旧卡全部拒绝。普通可逆维护才生成审批。完整命令由后端按已验证目标生成，含敏感内容则驳回重新拟定，审批保留完整无秘密命令，通用摘要仅脱敏预览。
- 每次审批绑定目标 ID、地址端口、账号、环境、主机身份、密钥修订、授权、完整命令摘要、影响、现场快照、期限与数据代。只允许本次同意或拒绝；生产、测试、家用一律逐次审批，超时失效。密钥或目标变化使所有旧决定失效。真正发起连接前再核主人会话和有效密钥，严格核服务器主机身份；写前复查实时状态，变化则撤下审批并解释差异。备份、重启和健康检查分别留结果，只能在成功核实本次备份后重启。断线或超时冻结未执行步骤，先查原凭证与现场，新的写动作要求重新审批。已确认结果才更新独立运维档案，禁区优先于建议。
- 后台自动生成或专用表单单向导入，支持单机、同环境或显式多机共用。私钥加密封装，库外主密钥，连接器按需解封，禁止在前端、命令参数、模型、聊天、摘要、记忆、通知、追踪或错误中输出。私钥索取在模型前拒绝，疑似秘密输入在存消息前拦截。服务端不提供私钥读取接口。撤销先禁引用、作废密钥版本与排队连接，再处理在途结果和远端公钥移除提示。家庭、工作、公共搜索、通用记忆及 Hindsight 均不得读取运维档案。
- 全部受控出站按 §6.2 单一 Outbound Gate 和 §6.2.1 四段断言裁决。意图与 dispatching 都是待发登记，首次真实出站前撤权、暂停或吊销均拦截，外发与 SSH 建连为零。已出站只读核原单，外部核查和迟到交付遵循 Q-13，失权主体结果、通知和派生展示为零。断线、重启和恢复按原 opId/effectId 重查，禁止从旧卡或缓存重发。
- D-53 的安装次序与发布回退见下节。D-55 入口归 P2-4，普通 P2-1 Chat 继续执行 D-10 上限。

#### 6.5 迁移、安装、退版与恢复维护

**P-01 新增数据库对象。** §6.1 SQL 是本批拟新增表及索引的唯一来源，清单按围栏内全部 CREATE TABLE 与 CREATE INDEX 逐项取名，共 **36 张表、10 个显式索引**，主键和唯一约束生成的索引随约束核对。含 `p2_recovery_anchors`、`p2_work_schedules`、`p2_work_schedule_claims` 及其唯一约束和对应索引 `p2_recovery_anchor_state`、`p2_work_schedule_lookup`、`p2_work_schedule_claim_state`。实现时以实际迁移清单逐项对账，包含主键、唯一、外键、检查约束与索引。当前设计无新增触发器或函数。新增表要同时检查以下三处。

1. `apps/server/src/services/backupRestoreArchive.ts` 的原生归档 TOC（归档对象目录）校验按迁移版本精确列出 public 下预期表、TABLE DATA、索引和约束。保留控制表排除、保留表策略。旧 0057/0058 归档按自身版本判定，新版不得少对象，旧版不得夹入新版对象。
2. `apps/server/src/services/backupRestoreSql.ts` 的 SQL 回放只接受对应表、列和规范语句。精确匹配 public 限定、触发列、条件、函数体与结尾。保留 `worker_device_bindings_node_detach` 和 `worker_device_bindings_revoke_on_node_detach` 的原约束。若迁移增加函数或触发器，同步精确登记两条通路，禁止放宽通用匹配。核对 `RESTORE_DATA_EXCLUDED_TABLES`、`RESTORE_RETAINED_TABLES`。`p2_recovery_anchors` 与两张岗位定时表必须在 TOC、回放白名单、版本预检和恢复对账中逐项出现。派生投影重建，密钥只备份密文，临时票与可执行旧队列不得原样恢复，匹配旧代的岗位待发计划不得恢复为有效投递。
3. `backupService.ts` 的版本预检、列和约束清单、隔离恢复与替换顺序同步更新。隔离 PG16 做真实 `pg_dump` 原生归档和恢复，比较新旧版本、行数、引用、权限、对象摘要及回放结果。负例包含伪同名表、异 schema、错列或条件、改函数、尾随语句、缺表及版本伪配。应在切换前拒绝，当前库与对象清单零污染。保留失败、中断和成功复试证据。

**P-01 阶段 2 实证。** [DR-04 PG16 隔离预演](审查/证据/DR-04-PG16隔离预演.md) §三（SHA-256 见 §7.5）在 `nbot-test` 的 x86_64 PostgreSQL 16.16 原样执行 §6.1，建成 36 张新表、10 个显式索引。`pg_dump -Fc` 归档、`pg_restore --list` 核对 225 条 TOC，实际执行 `pg_restore`。探针拒绝缺表、异 schema 同名表、同 schema 同名但列错误的表三例。产品版本迁移、回放白名单及其余负例仍按上文实测。

**既有用途约束兼容。** §6.1 中 model_routes 的 purpose 检查按迁移版本扩展原有取值，同时更新共享枚举、服务端校验、旧端投影、归档约束与回放白名单。旧快照仍按原三值验证，新版校验六值，拒绝未知用途。新增三类若无可核实来源则保留缺项。逐项比对原路由、助手及旧会话，退版前确认旧程序可安全隔离新增用途和失效来源，否则保持封闭。按 P-01 验证新旧归档和错配负例。此项涉及既有检查约束，新增表、索引以 §6.1 唯一清单为准。

**P-06 维护顺序。**

1. 升级前加密全量备份，核对成功时间、校验摘要、对象和独立保管的解密条件。扩展表和可空字段先行，兼容读取、分批回填、来源去重、比对后开放。缺授权的历史记录待核。旧程序无法理解新受限对象时先隔离这些记录或停服。
2. 退版前先停止接收新写和派发，暂停定时、通知、后台回调消费和设备连接；记录在途与已发送未确认的每项操作，取得维护锁与维护前快照。在维护事务中撤销全部设备凭证、清配对票与挑战、注销登录代、清凭据摘要、解绑节点、升 revision，保留撤销墓碑与 bound_at。旧实例不得继续持有连接。
3. 按 `worker_device_input_migration_ledger` 和执行回执核对历史输入。已发保留核对状态，确证未发才具备重新派发前提，无法证明未发全部隔离。若旧派发器仍能领取未决输入、旧版能绕过专属权限或无法识别遗忘决定，禁止开放旧库。验证隔离清单后才退 Hub 与 Web 版本，保留新增表、列和记录，禁止 DROP。维护失败保持封闭，从已核验检查点重试。
4. 恢复锚点有两个存储位置和职责。独立于现库、无现库外键的加密追加式存储是裁决依据，先追加并持久确认 `pending_intent`，随后现库事务写 `p2_memory_actions`、墓碑及 `p2_recovery_anchors` 镜像，现库事务成功后再向独立存储追加 `committed_proof`。现库镜像只用于索引与对账，允许外部锚点先行存在，不能反向要求先有现库 action。启动和灾后重放按 scope_id、action_id、anchor_seq 对齐两边，重复追加幂等，保留原始顺序与证明。
5. 若独立存储只有 `pending_intent`，现库提交又未取得 `committed_proof` 即发生灾损，不得推断现库决定已生效，也不得把该意图当成已确认的永久清除。关联域保持只读封闭与“待主人/凭证对账”，不向 AI、搜索或派生视图开放可能受影响范围。凭现库提交凭证、事务回执或一致备份核实已提交后补写 `committed_proof`；核实未提交则保留原状态，经主人确认或重建完整证据后再决定是否补执行。无法证明连续覆盖或无法限定缺口时，关闭旧快照全部可能受影响入口，包括原话检索、AI 上下文、Hindsight 投影、摘要、统计、通知、恢复和调度；各域独立证明覆盖完整后逐域解封。
6. 事务切换前后复用 `backup_restore_data_epoch` 与现有 `finalizeRestoredDeviceStateTx`、`settleRestoredDispatchInputsTx`。统一换代，旧登录会话、票、设备凭证、旧审批决定、订阅和通知失效。旧外发仅核原记录（Q-13 失权或来源停删只查本地，迟到回执仅供受限对账，交付另核），禁止复用已消费决定。凭据失效后本人重新登录、设备重新绑定、主机身份与密钥重新核验。重建派生索引与 Hindsight 投影，核对逐机逐人权限、墓碑、来源与账单后依次开放查询、受控写入和调度。失败回到维护快照并保留审计，应用回退与数据恢复分别验证。隔离验证必须覆盖四种中断点：外部 `pending_intent` 已持久、现库尚未提交即损毁；现库事务已提交但外部证明未追加；外部记录已接收但未回确认；外部确认覆盖后旧 Hub 才损毁。第一种断言不得把未证明决定清除生效，关联域保持只读封闭，未核清前 AI/派生可见条目为零；其余各点从隔离 PG16 旧备份恢复，重放锚点并实际恢复 Hindsight 投影，核对旧原话、检索、摘要、统计和 AI 回复均为零复活。普通遗忘按原 effective_at + 30 days 在第 29 天仍可按权恢复，第 30 天到达边界即不可恢复，第 31 天仍不可恢复，永久清除和撤权三天均不可恢复。无法证明时保持封闭，不得以维护前导出代替锚点。

**P-06 阶段 2 实证。** [DR-04 PG16 隔离预演](审查/证据/DR-04-PG16隔离预演.md) §四～五（SHA-256 见 §7.5）在 x86_64 PG16 用库外本机临时文件模拟独立存储，实际加密追加并重放 AES-256-GCM 锚点。四个中断点均按上述裁决处理。连续覆盖缺证时 7 域全部封闭，可见数为 0，逐域核清才开放。旧代定时认领作废。按原生效点模拟第 29/30/31 天，普通遗忘仅第 29 天授权恢复一次，永久清除、撤权均拒。探针以 `p2_projection` 索引行模拟 Hindsight 残留。ARM64 旧备份与真实 Hindsight 投影恢复按 e1307 在阶段 4/5 补验，生产部署前必须通过。

**D-53 与 P-02～P-05 桌面安装。** 实查 `apps/desktop/src-tauri/tauri.conf.json` 为 `offlineInstaller`、NSIS currentUser，构建前执行 prepare-worker-bundle 和 verify-worker-bundle。目标为按需在线引导 `downloadBootstrapper`。保留已校验的便携 Node、Worker 资源、安装归属和既有用户目录。受控定制面为 `windows/installer-template.nsi`、`installer-hooks.nsh`、`nbot-reinstall.nsh`。模板当前在 PREINSTALL 之前包含 webview2.nsh；须检查真实生成脚本各安装分支执行顺序与错误码。 Q-09 以 §5 K08 的固定整包、原始字节和通过线对账，安装器正反例及升级链均须实测。

| 阶段 | 必须发生的动作 | 失败与证据 |
| --- | --- | --- |
| 运行时前置 | 检测可用 WebView2，已装零下载。缺失才从受信引导补装并复验。GUI、静默、全新、维护升级都在旧程序预停、卸载、备份覆盖及写安装目录之前完成检测。 | 缺失且断网、拒绝、下载或安装失败、复检未通过均中文提示和非零退出，静默记录同义错误。只清本次暂存。比较既有程序、授权目录、配置与偏好前后摘要。 |
| 安装与回退 | 维护锁核实旧目录，预停、完整备份、覆盖、核校和启动，失败按现有钩子恢复。已有版原目录锁定。 | Windows 10/11 无系统 Node 也应上线。比较同基准安装包字节数、资源清单和下载记录。旧版回退保留授权配置。 |
| P-02 | 构建授权后依次 `npm run build`、`npm run build:desktop`，在 src-tauri 跑 `cargo test --locked`。升级 Tauri 前核 include 与替换页。 | `../desktop-bundled-worker-review/evidence/M3/R4-fe/scripts/` 下运行 `node run-flow-tests.mjs all`、`node run-gui-page-tests.mjs`、`node nsis-inspect.mjs`。锁定当前 `apps/desktop/src-tauri/target/release/nsis/x64/installer.nsi`，流程、GUI、静态对账均通过且 missing=0 extra=0。宏直调与简化夹具不能代替。 |
| P-03、P-04 | 生成的 acl-manifests.json、capabilities.json、desktop-schema.json、windows-schema.json 按生成物计入指纹，禁止提交。运行 `node apps/desktop/scripts/verify-worker-bundle.mjs --self-test --negative-tests`。 | 核标准路径、`\\?\C:\...` 逐字资源路径、短长路径同根、中文空格和自包含启动。只在已校验入口归一化，越界拒绝。临时 CARGO_HOME 和缓存隔离，仓库内禁止写 .cargo/config.toml。 |
| P-05 | 夹具等候扫描句柄释放，可静置约 3 秒或轮询。 | 记录 Restart Manager 占用、退出码与 prepared 位置。保持防护开启和原断言，排除环境干扰后复跑真实流程。 |

云端 Hub 和 Web 一同回退，数据库独立维护。安卓签名 APK 核提交与校验摘要，回退到上一稳定版并复核云端数据。生产部署逐次批准。此处列出后续执行要求，阶段 2 只完成设计与隔离演示。

### 7. 可靠性、测试接缝与交付自检

#### 7.1 风险分级及独立职责

按 `01` §3.5、风险策略 §1～§3 与基线 §5、§6 逐行为取最高等级。当前总体**极高**。下表“必需”表示检查要求，当前独立复核与实测进度见 §7.5。纯展示的局部低风险仍纳入关联入口回归。

| 功能 | 风险与命中事实 | 独立验收场景及依据 | 独立设计审查及依据 | 历史条目与专项证据 |
| --- | --- | --- | --- | --- |
| 多家模型提供商与首次配置 | 高，凭据跨址、付费重放、撤权与跨成员泄露 | 必需，AC-066～086 已独立固定 | 必需，旧端、执行前换源与已发送收尾已通过独立设计审查 | AUTH-01、DATA-01、STATE-01、IO-01、RACE-01、CALC-01、TEST-01，按 §6.2.2 正例校准后核实收、授权、落库与账本 |
| 家庭聊天、Pi、工具、个人助手 | 高，成员越权与延迟执行 | 必需，撤权先于派发 | 必需，旧 API 与广播绕行 | AUTH-01、IO-01、FILE-01，真实出站捕获、拒绝后零副作用 |
| 长期记忆、迁移与恢复 | 极高，永久清除和旧备份重放 | 必需，跨年时态与混合片段 | 必需，恢复后错误复活 | DATA-01、STATE-01、AUTH-01，隔离 PG16、Hindsight 对照、P-01/06 |
| 创作、语音和飞书 | 高，付费、异步、多方接收 | 必需，同单重放与离群 | 必需，外发与回执错位 | RACE-01、IO-01、STATE-01，真实结果、计费与失败回查 |
| 统计、预算 | 业务复杂，跨岗并发暂停升至高风险 | 必需，独立手算、跨期与去重 | 必需，多入口共享价格和预算 | CALC-01、RACE-01，明细与汇总、交叠时间和实际调用次数 |
| 多机 Code、原生接续与合并 | 极高，跨设备写入及接管 | 必需，同名项目与断线 | 必需，双写和旧授权 | AUTH-01、IO-01、RACE-01、STATE-01，双机回执、文件摘要、停止证明 |
| 三端、头像与设置 | 展示低、表单普通，账号切换和付费受高风险约束 | 纯样式复用 42～46，跨角色必需 | 纯样式随关联模块核查，权限共用必需 | TEST-01、AUTH-01，实际渲染、键盘、对比度、角色网络负例 |
| 安装器和运行时 | 高，覆盖升级、外部运行时与路径 | 必需，断网及保配置 | 必需，受控脚本分支 | FILE-01、DATA-01、TEST-02，P-02～05 真实候选与全清单 |
| 插件、办公副本与电脑控制 | 极高，跨设备输入与外部授权 | 必需，撤销和人工接手 | 必需，目标身份与停止证明 | AUTH-01、IO-01、FILE-01，外发、原件及停止后输入次数 |
| 运维 Bot | 极高，生产改动、托管凭据、回执未知 | 必需，消歧、重启及吊销 | 必需，命令绑定、记忆隔离 | AUTH-01、RACE-01、STATE-01、IO-01，隔离目标的写计数、模型出站与日志核验 |

#### 7.2 状态转换与中断恢复

| 当前状态 | 事件与操作者 | 权限和前置条件 | 下一状态 | 重复或竞争裁决 | 中断恢复与查询 | 禁止转换与终态保护 | 场景 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 待配置 | 主人填齐一家地址与密钥 | 本家标识及配置代 | 获取中→可选或需处理 | 按模型提供商分别拒绝旧应答 | C03 只重取该家清单 | 换址清密钥，禁止串用 | 24 |
| 已配置多家 | 编辑候选或换同名模型 | 主人、当前用途及目标来源 | 候选待重选或重验，Q-16 试用通过并核对全部关联用途后主人确认切换 | 仅更新该模型提供商及引用它的用途 | C01 核其他来源，C04 主动试聊 | 无自动改投，禁止沿用另一家的通过记录 | 24、25 |
| 可选 | 第二步按用途选择、手动试聊、保存或跳过 | 当前来源、用途及版本有效 | 已验证、待验证、稍后或需处理 | 仅当前选择的有效结果可写 | C02 分项回读实存，按 Q-16 隔离候选 | 选模型不得自动开通联网朗读 | 24、25 |
| 已保存 | 主人第三步核对、回改或换端 | C01 读实存，设置同源 | 只读检查→Q-15 当前文本真实回复才完成，未选、待试、失败仅续办并提示缺项 | 旧版本返回差异 | 可返回修改或跳过续办 | 禁自动收费测试、开权或补建助手 | 24、25、AC-080/082 |
| 获取或试聊中 | 主人换地址、密钥、格式或用途 | C03/C04 的主体、来源和代次 | 候选重验，旧响应丢弃 | 同名跨家也重验 | 空、失权、超时、下架分项修复 | 候选试用失败保留原可用配置，切换后失效暂停受影响项，回退重填重验 | AC-066～072 |
| 未存编辑 | 主人离开、断网或换号 | 留下保存或放弃，换号先清除总览、家庭单聊、群聊、创作草稿和临时队列视图再挂载新账号 | 续编、回到实存或无权 | expectedRev 过期须重核 | C01 比对提交前后，已成功项不重做 | 旧确认零覆盖，家人零管理字段 | AC-081/084/085 |
| 来源或安全策略有效 | 停用、删除、撤权、改选 | 同代次行与四段屏障 | 旧发送资格封锁，明确撤权立即停用，改选旧助手待核 | 旧确认不能换源 | Q-12 影响预览后确认停用，保留失效标记、终止未发，重启用须复验重确认 | 不自动转送、复用同名授权或改挂历史 | AC-073～075/077～079 |
| 已停用或待删除 | 主人解绑并处理依赖 | 引用及未发依赖清零 | 移除连接和密钥 | 重查依赖，冲突刷新 | 历史来源与费用按原单查 | 同名重建需重选，旧任务禁复活 | AC-073～075 |
| 旧助手暂停 | 主人改选或重设默认后逐个确认 | 当前成员、策略与来源可用 | Q-14 跟随或复启，旧内容待确认 | 策略再变旧决定失效 | 使用者核对旧会话及排队消息范围，再确认发送 | 零自动转发，拒绝时不发 | AC-078～079 |
| 原单已发 | 来源停用、删除或授权撤回 | C07 本地限权核对 | 已受理留原凭证，未知显示结果待核对 | 按原调用对账一次 | Q-13 只查本地，迟到回执仅受限对账，交付另核 | 失权零交付，禁止补发 | AC-076/078 |
| 草稿 | 本人发送 | 有权且目标可用 | 已排队→执行中 | 请求号去重，按队首 | C07 查首条回执 | 未核不越过首条 | 1、9、13、42 |
| 执行中 | 补充或停止 | 原发起人，支持插话 | 待补充、停止后续或完成 | 保留有效步骤 | 原单查外部状态 | 不撤销已发生费用 | 16、18 |
| 有效记忆 | 本人更正或分享 | 指向唯一、范围未变 | 新版、待确认或共享 | 旧编辑冲突 | C08 查依据 | 未批共享零可见 | 20～23、38、39 |
| 已遗忘 | 有权者恢复或永久清除 | 恢复在 30 天内且新旧核对，清除二次确认 | 恢复新版或永久清除 | 同决定只一次 | 墓碑和动作水位 | 到期、已清除禁恢复 | 22、23 |
| 待整理 | 后台领取 | 片段版本有效 | 已整理、部分失败或失效 | 同片同版一次 | 仅补缺项，C10 | 旧结果禁止重新生效 | 20～23 |
| 整理批次 | 本人预览并确认撤销 | C09 验权与修订 | Q-08 按事实撤回自动贡献，列保留与冲突原因 | 同项仅撤一次，过期重取 | 原批清单、当前依据与 C10 补投影 | 禁覆盖后续更正与单独确认，禁复活停用项 | AC-052 |
| 待选稿 | 用户确认 | 当前版本、模型、授权和预算 | 已锁定→已受理→待取回 | 原子消费，旧稿失效 | 核原任务，见 Q-13 | 禁止自动换模型 | 17、27～31、33、43、AC-086 |
| 已受理 | 服务回传、取消或断线 | 原单、来源和授权仍有效，例外见 Q-13 | 已交付、失败或待核对 | 真实作品去重 | C07、C13 | 受理不等于可播放 | 18、27、28、34 |
| 等待依赖 | 主管派发 | 上游通过、配置齐、独占目录 | 执行中或暂停 | 占用者排队 | C22 查节点 | 副本失败只读 | 4～10、14、36 |
| 执行中 | 角色提问或审批 | 绑定操作及当前电脑 | 待答、待批→续办或暂停 | 首个有效决定胜 | 原待办同步 | 过期、撤回和离线禁批准 | 5、11、40、41 |
| 执行中 | 主人接手或换助手 | G-12 身份一致，§6.4 停写三证齐全，Codex 必须 killTree | 暂停中→人工或交接 | 执行代唯一 | 失败保留历史和副本 | 未确认停写禁止接管 | 6、14、32、34 |
| 待合并 | 主人发起再确认 | 目标版本和检查有效 | 合并中→已合并或冲突 | 按项目串行 | 查目标和副本记录 | 冲突禁止覆盖主项目 | 7、10、13 |
| 待验收 | 主人核标准 | 必做项、依赖、决定均闭合 | 已交付、返工或取消 | 标准改变重验 | 原任务追证 | 未通过禁止整单通过 | 4、11、36 |
| 已结束 | 主人归档、恢复、删除 | 限非主聊无在途 | 已归档→已结束或已删除 | 锁会话修订 | 同步旧链接和来源 | 删除后重扫禁复活 | 8、32 |
| 预算生效 | 新回执或主人调额 | 原项目与周期 | 提醒、暂停或确认续办 | 阈值去重 | K03、K04 回查 | 已暂停禁新付费 | 12、26、34 |
| 已绑定 | 离群、解绑、撤权 | 当前成员与关系 | 失效 | 旧事件去重 | 重查窗口映射 | 禁转发到别处 | 19、25、28 |
| 助手启用 | 主人停用或换号 | 当前安装或成员 | 受限、停用 | 旧授权代作废 | 家人旧助手按 Q-14 逐个确认复启，其余重新核验后新请求 | 禁止偷换、补发 | 43～46、48 |
| 待选服务器 | 主人选定 | 仅本人台账 | 现场核验→待审批 | 快照不符重查 | C43 | 歧义和旧记忆零写 | 49、50 |
| 运维请求 | 主人提交混合或高危动作 | C43 整句检查 | Q-11 整单硬拦截 | 旧卡拒绝 | 查拦截原因 | 禁普通同意、建连或写入 | AC-059 |
| 普通可逆维护待变更 | 本次同意、拒绝或吊销 | 当前目标、密钥、完整命令一致 | 单次执行、失效或拒绝 | 按决定锁定唯一动作 | C45 只读核对 | 禁免审、超时放行 | 49、50 |
| ① 旧代尚未登记意图 | 撤权、预算暂停或密钥吊销先提交 | 模型/工具 HTTP、创作 API、受限网关、SSH 建连与指令共用 Outbound Gate | 拒绝旧代 intent_committed | 先升代再取同一出站互斥锁清点 | 核对代次提交与意图顺序 | 外发 = 0、SSH 建连 = 0 | AC-024/037/042/059 |
| ② intent_committed | dispatching 提交前撤权、暂停或吊销 | 旧意图未发 | revoked_before_send | 作废意图和排队步骤 | 核对旧代意图与接收端 | 外发 = 0、SSH 建连 = 0 | AC-024/037/042/059 |
| ③ dispatching 已提交，尚未真实出站 | 挂起执行器，租约有效或过期时提交撤权、暂停或吊销，待确认再放行；另测仅过期 | 首次 socket 写入、HTTP 发包、SSH 建连或发指令与撤权提交共享互斥屏障 | 旧代或过期转 revoked_before_send | 复核证书、fence_token 三代次与短租约，登记与首次实际 I/O 不可分割 | 中止未发句柄并关未连通道，确认无残留才报生效；恢复时写端硬拦 | 外发 = 0、SSH 建连 = 0；已连未发时新增指令 = 0 | AC-024/037/042/059 |
| ④ 首次真实出站已越过门禁 | 回执前撤权、暂停、吊销或失联 | 原 effectId 和实际出站证据 | dispatched_unknown → 核实原回执 | 禁止重发及后续步骤 | 仅按当前权限只读核原单或现场，受 Q-13 约束 | 重发 = 0；失权主体结果、通知、推送与派生内容各 = 0 | AC-024/037/042/059 |
| 已发送 | 失联、重启 | 当前身份及来源仍有效，例外见 Q-13 | 待核对→已核实或继续待核 | 先查原凭证 | 逐项查现场 | 禁重发写入 | 9、18、34、50 |
| 安装预检 | 本机启动安装 | 已有或在线补齐运行时 | 维护、完成或中止 | 维护锁互斥 | 查退出码和目录摘要 | 未就绪禁覆盖 | 47 |
| 维护中 | 主人核准恢复 | 备份、版本、决定水位齐 | 换代→核验→开放 | 同次恢复请求唯一 | 维护快照或停服 | 禁开放不安全旧库 | 20～23、50 |
| 灾后恢复封闭 | 旧 Hub 损毁且决定覆盖或缺口未证实，含仅有 pending_intent 的记录 | 外部追加锚点、现库 action/镜像、旧 PG16 备份、异地清单与 Hindsight 投影可对账 | pending_intent 无 committed_proof 时保持待主人/凭证对账；连续覆盖无法证明时封闭旧快照全部可能受影响域 | 按 scope/action/序号幂等重放；有证明后逐域开放 | 首先验证外部 pending_intent 已持久、现库未提交即损毁的负例 | 未证明决定不生效、不清除；AI/派生视图不开放，所有可能受影响入口逐域对账 | 18、22、23、52 |
| 待整理且来源有效 | 定时或闲置触发 | 按岗位/会话与新增来源水位核对 | 一次领取整理→已整理、部分失败或失效 | 工具事件不计用户往返；多条件同次合并，重复水位不再提取 | 归档保留来源，删除时屏蔽该来源贡献 | 遗忘、撤权优先，旧批次禁止复活 | 14、35、61 |
| 转写草稿 | 语音识别已完成 | 发起成员仍有效，结果仅返回本人草稿 | 已确认发送或已取消 | 取消、换号和重复确认使旧决定失效 | 按原请求核对，受 Q-13 约束 | 识别成功不等于发送 | 44 |
| 双会话打开 | 收到显式跨会话引用 | 源和接收会话均通过当前鉴权 | 已筛选引用或拒绝 | 只传来源选段 ID，服务端在接收会话重新过滤 | 用目标会话权限查回 | 禁止直接注入源私密全文 | 50、51 |
| 待批且目标版本有效 | 主人同意、拒绝或目标撤权 | 决定摘要/版本一致，主体仍为主人，状态可操作 | 仅一个决定被消费；异常、无权、过期或撤回即不可操作并保持原决定 | 同一决定 ID 唯一消费，处理器入口二次核验 | 铃铛与 Code 原页同步显示状态/原因及 disabled | 旧卡、异常态、换号缓存不得放行或改变决定 | 41、46、50、59 |
| 工作定时计划启用 | 计划时刻到达 | 岗位/成员/项目/安装/目标及修订当前有效 | 创建唯一原任务或暂停 | 计划+版本+时刻唯一，沿用 opId | 查 lastOpId 原回执 | 目标变化、撤权或未知结果禁止重派 | 64 |

#### 7.3 可靠性与安全设计

- **执行边界**。Hub 从登录态推导身份，Worker 等待设备注册后建立项目与会话。仅另一在线安装占用目标返回归属冲突 409；离线仍可查看与修改偏好。派活、直发、队列、审批恢复、重试与定时入口复用未完成态门禁。恢复中、阻断、失败、已放弃及子会话待发追问同时拦截直发与派发，父单不能提前结算。重连先查原 receipt 和执行代，再处理第二条。取消与原回执各存事实。
- **权限和执行位置**。完全访问默认允许工作区内写删命令；区外须本地审批。需审批模式区内外均审批；只读岗拦写删与命令。长期允许仅从真实 pending 的 always_allow 产生，按工作区、工具、规范绝对路径、完整命令精确匹配。禁通配、前缀和前端直建。撤销、拒绝、断线、超时不得放行。审批和规则变化审计。运维审批永远不继承 Code 规则。
- **并行与恢复**。同一实体目录按安装和规范文件身份独占，Windows 短长路径同根去重。可写子任务复用统一 worktree helper，审查不建副本。失败回主目录提示且仅可查看。独立副本可并行，依赖项等待。合并在项目锁内核对最新基点和目标，预先保存本次前态，冲突只撤本次合并，保留副本。无法确认前态时阻断并交主管，禁止覆盖人工作业。人工接手须有停止证明，交还重读差异。原执行结果未知时禁止清副本或另机接续。
- **流式和脱敏**。按原轮次、运行代及序列归并，正文沿 `resolveFinalTurnText` 或等价逻辑累计。done/error 分字段，状态文案不覆盖正文，无正文不造完成气泡。分别验证有正文完成、仅工具、注入前言回传。入库、日志、消息、模型请求、广播与通知统一白名单，含命令、标题、工具名、嵌套字段、预览、异常与附件元数据。带虚构凭据标记的事件须在 events_json、code_session_events.payload 与消息响应均查不到原值。主人可见的审批必要差异单独限权。模型提供商、语音、通知、备份凭据与 SSH 私钥加密保存；异地备份 AES-256-GCM 后上传。
- **大载荷存储边界**。消息事件和 Diff 单项预览各最多 8 KB。完整内容留事件表按 eventId 读，普通与大内容沿基线按 UTF-8 字节核 64 KB / 256 KB，禁止按字符截断。二进制、UTF-16 走附件。沿用链接单次最多 2 个、每个 1,000,000 字节、正文 8,000 字、重定向 3 次、超时 10 秒。PDF 5,000,000 字节、50 页、文本批次 16,000 字节。按需读分段，正文截断明示。媒体流式限额、类型核验和失败暂存清理，向客户端只发授权引用。用真实上限附近和越界材料采峰值与清理结果。
- **证据**。真实落库链路覆盖正文终态、权限、删除级联、广播与通知。自动化记录入口、命中条件、执行数量、时间区间和最终持久化状态；人为交换先后或故意改变预期确认断言能失败。并测隔离 NBOT_HOME，单独临时目录，验证后清理本次内容。后续候选运行 `npm run typecheck`、`npm run lint`、`npm test`、`npm run build`，逐项记录真实退出码。清单覆盖起点到候选全部提交及磁盘内容，核审查日期和范围。

#### 7.4 黄金样例与观察入口

下表为设计者对 `01` §6 的对照索引。每行回查上游同号完整前提和禁止结果，独立场景另由主管收取。页面和实体需对读，涉及跨端、安装、第三方服务与控制权时另做实机或隔离环境验证。

| 场景 | 设计入口 | 可核对结果和关键禁止结果 |
| --- | --- | --- |
| 1 | C05、历史搜索、K01～02 | 第 36 条能接第 3 条素食不辣，35 条原文在，命中外婆家，股票复盘不可见。 |
| 2 | 工具卡、附件与 Worker | 菜谱和说明书有来源，主人获准周报读出三点，家庭群本地调用零。 |
| 3 | outboundGuard、目录守卫、K02 | 回环、越权、写盘、掉线均拦，重连不补做，缺用量显示未知。 |
| 4 | C21～24 主线和节点 | 博客收藏夹一单、三轮圆桌、四次停机，先接口再页面，取消收藏文案修复后自审。 |
| 5 | 设备及原审批 | 未登录暂停，审查员零写，拒绝或断线保原文件，三轮未果停止。 |
| 6 | C19、C23、目录锁 | 全局一位，两项目各八岗。独立副本并行，接手结算页保留“本单已省”。 |
| 7 | 目标基点与冲突卡 | 第二次冲突保留首次合并，双方文案可查，主人决定后再验再合。 |
| 8 | 会话、群与岗位记忆 | 折叠不换目标，归档再删除跨端同步，点名只答一次，320 像素偏好仅本人岗位可见。 |
| 9 | 安装回执与副本 | 离线保草稿，另一同名机零收到，三项绑定缺失零启动，副本失败只读。 |
| 10 | 双机安装和进程网络 | 同路径分属两机，重启后原任务及 360 像素偏好可查，参考程序调用零。 |
| 11 | C22、检查行与旧问答卡 | 筛 1234 只含 201234、211234，导出含 215678 则未交付，旧答复无效。 |
| 12 | 项目约定、K03 | 共享退款两位小数，岗位私有布局隔离；已知 5 元、未知 1 次。巡视留三期。 |
| 13 | 包清单、队列、权限规则 | 查来源，插话失败保草稿，甲文件批准不覆盖乙，原合并只生效一次。 |
| 14 | 执行绑定与交接记录 | Codex 和 Claude 各按岗位，切换失败保留原改动及审批，单实例明确队位。 |
| 15 | D-31 范围核对 | 实时画面接管与示范复用归三期。二期仅验原任务暂停、授权应用受控执行和本机接手。 |
| 16 | Pi 工具轨迹 | 日期改变后天气查询跟变，先推荐 13 日、再 19 日上午，无他人生日蛋糕。 |
| 17 | C11～13、调用账 | 蓝纸船描述零生成，双击生成一张，原管家对话仅生图 Bot 署名一次。 |
| 18 | 步骤与外发记录 | 撤权后天气零请求，生图已受理失联按 Q-13 核原记录，停止不报退款。 |
| 19 | C30～34 | 飞书重复消息仅答一次“南门 2 号柱”，解绑后零投递。月份筛选仅到家中相册项目一次。 |
| 20 | C08～10、K06 | 2014 书房保险柜、现玄关蓝盒，百条干扰仍守过敏约束，摘要缺口可找回集合点。 |
| 21 | 人物关系、K05 | 同名先确认，厦门跨年一次，取消单列，苏州归姨妈，缺年说明，关闭建议零触达。 |
| 22 | 动作水位、旧备份 | 蓝围巾更正绿围巾，旧编辑失败。第 29 天恢复一次，第 31 天关闭，永久清除项无复活。 |
| 23 | Hindsight 实际凭证 | 蓝盒改白盒，混合原话的礼物片段停用，停服、重整与迁出后逐项复验。 |
| 24 | C01～04、首次配置、设置 | 一家只用文本，或单家聊天 3 项及其余四组 3/3/3/2 共 11 项，逐名对照 01 §2.3。另验两家能力互补及新增第三家，按用途核模型提供商和全名。保留 gateway 路径，换地址不送旧密钥，同名跨家须重验。首次多候选核对推荐来源、全名、理由和无依据提示，推荐、改选、返回、取消均零试聊。单家失败按当前连接和候选分别核，其他来源有效。检查页只读，与设置一致。 |
| 25 | C32、C35 | 第二步朗读与输入分别选择，第三步展示实际状态。仅联网音色且未授权上传零次，缩小范围旧确认失效，撤销即拦。 |
| 26 | C28、K04 | 办公室 40 提醒、50 暂停，晚到后 52 加一次未知，调到 60 确认只续一次。家中仅提醒。 |
| 27 | 创作原单、对象下载 | 5 秒竖屏纸船跨端可播放下载，图转视频另确认，不支持参考图时零提交。 |
| 28 | 受理凭证与群关系 | 两端一单，断线待核，离群者无缩略图，来源及授权有效时其他获准群员可取回，例外见 Q-13。 |
| 29 | 原话与实际提示词 | 橘猫直聊只优化零生图，手改暖黄灯光后交付一次，无多余转交。 |
| 30 | 视频详情 | 固定机位、眨眼一次和所选图保留，纸船原样转交逐字核对，额外优化零次。 |
| 31 | 稿件修订和素材授权 | 迟到优化不能覆盖手改，过期确认和失权素材零生成，旧作品缺稿标未记录。 |
| 32 | C27、原生两入口 | 12 月订单同一原生会话往返，实付与两位小数接续，家中电脑零指令。 |
| 33 | A-10、A-21～23、K03 | 纸船插画与 10 秒视频原任务各一份，示例合计 9 元。指定原生创作时内置生成零次。 |
| 34 | 写入者、账号与原订单 | 未停写禁止接手，账号变化隐藏历史，恢复后补原结果，已暂停项目零新增付费。 |
| 35 | 原生能力矩阵 | 逐款记录真实调用、工具撤销、后台停止、第二轮分叉及回退影响，已付记录在。 |
| 36 | C19～23 | 复用既有只读审查岗，导出与金额分项判定，撤权项待核，补充只到原单一次。 |
| 37 | 工作树标签与执行回报 | 指定、实际、只读目标三者可辨，打开见 feat/order-filter 和完整路径，旧回报无覆盖。 |
| 38 | C09 候选 | 群内只问周三或周五，选前零改，选后只改周五 17:00，周六私聊线索零。 |
| 39 | 根证据 | 能找到原话答书房蓝盒；仅有助手猜测及其摘要时答“没有查到能确认位置的记录”。 |
| 40 | 工作主聊与任务 ID | 仅办公室岗位可见，付款筛选一单，答复和完成提醒一次，重新开启回原对话。 |
| 41 | 原审批与设备回执 | 手机先同意，仅一次读取。旧卡撤回后零读取。换家人账号无工作内容与角标。 |
| 42 | 总览、并排与队列 | 无事隐藏，回复可补充，处理后角标同步，双窗隔离，记忆入口可达，Q-08 撤销明细逐项可查，Code 顶栏单行。 |
| 43 | 头像与模型出站 | 菜谱离线五枚，清空回通用。手动确认一次，失败保留输入，迟到不覆盖手选。 |
| 44 | C25～26 | 两机独立目录、四组，停用跳过，OpenCode 安装后重扫，真实版本与协议核验通过才可用，扫描零付费与自动安装。 |
| 45 | ACP 和 CLI 试验 | 无效路径拒绝，合规自定义可用，缺只读拦截则零写，停用不换助手，家人无权。 |
| 46 | 设置页与身份请求 | 六项真切换、手机两级，预算及模型提供商编辑未存拦切，换号清草稿，旧直链拒绝，家人仅两项，搜预算、飞书、Codex 均零命中。 |
| 47 | §6.5 安装器 | 先核 K08 ≥40% 及等功能，再核已有运行时零下载，缺少才补，断网中文退出且原文件零改，保留便携 Node 和授权目录。 |
| 48 | C14～18、Chat 队列 | 妈妈建每日英语练习，爸爸列表与搜索零命中，直链拒绝；多人群禁入，撤权零新增调用，改选按 Q-14 双方分别确认，删除保通用记忆。 |
| 49 | C38～45 | 电脑关机时仅东京和香港 A 两台生产机，测试机零次。先查现场，批前零变更，批后一次、健康检查、档案更新。模型与记录私钥零出现。 |
| 50 | 运维回执和身份 | 高危混合整单硬拦截，普通重启核香港 A/B 候选，拒绝索取私钥，web-v1 与 web-v2 差异先确认。失联不重写，吊销后零新连接，家人直链拒绝。 |

#### 7.5 本轮设计自验与交接

**版本锚点**。工作区 `C:/liuyx/workSpace/NBot`，只读起点 main @ bae9c12a809a984f29cd1d8601e55845c030caee。以当前磁盘内容为准，尤其是已修改的 01 和未跟踪的正式原型。旧草图独立保留。第 8 轮过审原版指纹见文首，[独立设计终审记录](审查/设计审查.md) SHA-256 `F0A701081CAE6ED85B7ADE885361205BCEDB25A9A9A899E320F6D9EBBDE9743E`。

| 输入或产物 | SHA-256 |
| --- | --- |
| 第 6 轮送审 01（多模型提供商） | 154B39E905CA8E0EDC771D66A82EB32A08D74CA7671F45164FC5A00316DD9DF1 |
| 当前 01（事项 85 e1298） | 267282918CE05F2262CF1F3D39F864633C85DE62E7CF66A7CA8DE87A3C70E570 |
| 第 6 轮设计审查 | 71AD86608A843DC719444759E307ADFB17BAA4895B4C1FBEBA059822E53D6D1C |
| 第 7 轮独立设计审查 | ABEA575CC7913E066DE38ED121097472D420EC59B03F3B8EF6B667B50DA40821 |
| DR-03 原生入口实测 | 7BAFDA5B8E6905FD6D503818B1722D416955EEB648E5AA12BA4C8266D6203521 |
| [DR-04 PG16 隔离预演](审查/证据/DR-04-PG16隔离预演.md) | 160A6D6257F35C32302767F00DEB4A2E4C6196996CCB411C6C187ABC42F908CE |
| 项目基线 | 273AD280D5105AEF0DAC039D00606AF4D27075F3D21E99D919AF8E3F40E43A5D |
| 原型更新前 | CC4A305EE9E22B0FADA3389E8279E16D3BD2224A07CC9CA3CF9398985471219D |
| 更新后正式原型（第 4 轮） | 831B5502B8704525B56016726528D35420B8B500FFABD2A23EB5D77CC6DFDFF4 |
| 历史原型（首次配置三步） | 6DE71BE499547FD892CC8195EEFBF20DC21CD56AA3E0B462913553D5A4E55016 |
| 增量核对前正式原型（多模型提供商） | 8484E29B65409A6460DAF7268BF4D4BBF2EF554E45ABD94A5C944A1839C1FC67 |
| 原场景第 1～2 节 | 74526E6B923AB5ABD0603CC74B8F26029921BA419D8F1124DFD27C5B72E18FC5 |
| 增量核对前 02 | 40E8276A5EF78F346B4B5D07667854D3AD267E8C6DD44C6AE4C738B73CF59FDA |
| 第 3.1 节固定交接全文 | EDAE667CA9660699E895DDD150FB88A2CDC3BE04494E49E06A3373EF26BD3FE5 |
| 第 5 轮送审原型 | FEAFE48D9D78BC423C1A296257A50E70857E416CC3033C8771C0F4BF52AC9659 |
| 第 5 轮送审验收场景 | 3599958A565B8C1C0975E0A4BE590DD10F4389E80D9C9F9E89999D88BD289EC1 |
| 第 6 轮送审正式原型 | 97ABF2BC7094F91DFA47E512DCF9B84B899EB1B9812E51E13E3736049A504874 |
| 第 6 轮送审验收场景含 §3.2 | E2DA08355621B2355D3AD381406553A475CAEBB8B81632474BEF8EC8BB0E8687 |
| 当前正式原型 | 7E288B9CABE7F587A47D82FD3B93CEC3186869D9276C45865784CD9616DD2B54 |
| 第 7 轮送审验收场景含 §3.2 | 79477C79BC42B92D3CC74CF8682FFFAD8CD37F6FF56249C8439967C88943A5B6 |
| 当前验收场景含 §3.2 | 6C49C89D72FFC0293AF3CB8D9F592C6DCB2A92A3ACE0D5FB76DE47ED0EC11781 |
| 固定独立原文第 203～266 行（含末 LF） | 259D1D1B4FFDEE54179C298200D835B4F8C099A806AB79C9A969F4E123B89FEE |

**离线原型核验记录，2026-12-25**。Chrome 无头实例、单独临时配置、本地文件打开，脚本语法与运行异常、外部 HTTP(S) 请求和滚动宽度同步检查。按 §3 路径复现。

| 核验 | 触发与观察 | 处理与复测 |
| --- | --- | --- |
| 桌面 1440×840 | 深色巡检、浅色台账、成员策略、建助手与审批 | 首轮台账比页签区窄，头像在宽表单中分散。台账对齐设置宽度，五枚头像控制在 340px 内。复看目标、环境、地址和操作主次。 |
| 手机 390×844 | 深色两机巡检、歧义点选、审批和台账，浅色表单与单聊，另测登记、空表、异常及系统主题 | 首轮四个快捷动作三加一、核实文字末字落单。调整为两列，精简文字并保留命令全文，增加可输入的示例请求。吊销后转到检查连接。 |
| 布局与资源 | 复截主路径 10 个画面，另查 360px 页面内 348px 运维区及 4 个补充画面 | 应用框、滚动区、表单与分段等所测容器横向溢出清单为空。运行异常与外部请求均为零。 |
| 演示交互 | 主人巡检、候选、同意后按钮消失、拒绝、索取私钥、旧记录、断线、生成与吊销、角色切换、五枚首选、群拦截、撤权、删除和设置过滤 | 离线 Chrome 实开本轮 24 组视口/身份/主题/状态组合，200 项断言通过。铃铛内 Code 待批卡展示目标电脑、项目和作用范围，打开铃铛到直接批准为 2 次点击。真实键盘实走 Enter 打开、Tab/Shift+Tab 在层内循环、Escape 关闭、焦点回到铃铛，未保存提醒同样打开、Escape 关闭并回到原页签。减少动效开启时上述路径仍通过。JavaScript 运行异常 0、外部 HTTP(S) 请求 0、所测横向溢出 0。 |

**隔离可行性小试**。仅用内存中的离散状态和虚拟时序，不接真实设备、数据库、密钥或付费服务。以下是设计者的可重复推演边界，不能替代 DR-02、DR-03 或 DR-04 的真实隔离证据。


- 对“手机批准、桌面批准、撤权、领取、失联、恢复”六事件全排列 720 种。只允许首个有效决定改变待批态，领取必须再次验权。180 种在批准后撤权再领取被阻断，96 种发送后失联转未知，其中 30 种后续进入只读核对。只在批准时验权会漏掉前述 180 种。每个序列仅一个领取事件，数据库并发领取仍需独立实测。
- 对“请求停写、停止证明、接手、旧事件、重启”五事件全排列 120 种。无停止证明保持原持有者或待核。4 种旧事件落在换代之后，按旧代过滤。该模型只验证转移条件，实际停止和残余输入须双机隔离验证。
- 旧备份模拟第 2、29、30、31 天，交叉永久清除和决定水位有无共 16 组，连续两次点恢复。按 effective_at + 30 days 判定，普通遗忘第 29 天可恢复一次，第 30 天到达边界即关闭，第 31 天仍关闭，永久清除与撤权三天均为零复活。实际 PG16 归档、异地覆盖前后中断、独立恢复锚点和 Hindsight 投影恢复待核。

**DR-04 数据库层。** NBot实施工程师于 2026-12-25 19:59:58～20:17:29（UTC−08:00）在 `nbot-test`（GCP x86_64，2 vCPU，958 MiB）完成[DR-04 PG16 隔离预演](审查/证据/DR-04-PG16隔离预演.md)。容器限额 `160m`，真实 PostgreSQL 16.16 上探针模型 246/246 项断言通过。P-01 的 36 表、10 个显式索引、225 条 TOC 和 3 个拒绝负例，以及 P-06 的库外 AES-256-GCM 锚点、四中断、7 域封闭、旧代定时认领作废和原生效点 29/30/31 天边界见 §6.5。线上服务零影响，`nbot-server` 与 `nbot-postgres` 前后均健康，启动时间相同，`RestartCount=0`。该探针只验证数据库层，未运行 Hindsight 容器，未验证 ARM64 或产品代码。

**DR-02 与 DR-04 的阶段 2 例外。** 事项 85 e1298 已授权隔离验证。第 7 轮因缺 ARM64 2 核 24 GB 隔离主机判定环境阻塞，目标架构证据仍缺。2026-12-25 主人于 e1307 书面确认「先在现有测试服上仅预演旧备份数据库部分，云端 ARM64 与 Hindsight 风险由我书面接受留到后续验证」。例外仅限阶段 2 的上述环境门禁。目标机就绪即按 §6.4 补齐 DR-02 全量同机实测，按 P-06 补齐 DR-04 旧备份与真实 Hindsight 投影恢复、零复活实测。阶段 4/5 仍须验证，两项均通过方可生产部署。真实安装器、安卓设备、权限网络和可访问性待对应环境核查。正式实现按 §6.5、§7.1～7.4 复验。

**DR-03 隔离实测与剩余验证。** NBot后端工程师于 2026-12-25 18:35～19:15（UTC−08:00）在 Windows Server 2022 x64 同机两份同名工作目录完成[八入口摸底及五款深测](审查/证据/DR-03-八助手隔离实测.md)。Claude Code 2.1.353、Codex 0.180.0、agy 1.6.4、dsh 0.3.0-rc.4 已跨原生进程续聊。OpenCode 2.6.6 已验证同 ID 对话、`POST /api/session/{id}/interrupt` 后写进程归零、标记 13→13 稳定 8 秒以及 A 停写后 B 接手一次（报告 §3.4、§8.4）。原 `opencode serve` 退出重启后按原 ID 续接未覆盖（DR-21）。阶段 4 重写适配器时按 G-04 对齐 `/api/*` 和 Basic 用户 `opencode`，必验 §6.4 同安装重启、新 PID、原 ID 上下文回复与列表唯一，阶段 5 复核。Cursor CLI 未登录、桌面 GUI 仅核存在与版本，均受限。WorkBuddy/CodeBuddy 无可用无头入口，dsh 分叉不支持。完整 Pi 未安装待验证。G-01～G-12 逐项约束见 §6.3，原生实证及 G-13～G-15 边界见 §6.4。守卫为隔离探针，产品适配、真实双端并发接手及未覆盖的换号和升级路径仍须核验。第 8 轮终审已核销 DR-21 的覆盖声明问题，重启续接仍须实测。

矩阵阶段工作区快照增删改各 0、付费生成 0、素材外发 0。深测使用真实调用。工作区外 agy 自动升级并留下旧二进制，OpenCode 列表触发后台服务，已停止。探针会话、临时目录已清理，未发现探针孤儿进程。只读轻扫需同时核安装目录、进程与网络，单看工作区无法判断副作用。

**第 3 轮增量原型复验，2026-12-25**。Chrome 159 无头实例以 CDP 发送真实键盘/输入事件，在第 3 轮原型副本上完成 24 组回归组合（桌面/手机 × 主人/家人 × 浅/深色 × 正常/空/异常）及定向验证，共 173 项全部通过。当时 DR-05 高危未分类假请求已与普通审批隔离（现按 Q-11 硬拦截），页面无普通同意按钮，旧卡显示失效拒绝，普通可逆维护审批仍可达。DR-08 的 agents 页签、全局顶栏、手机版返回均实测 Enter 打开、Tab/Shift+Tab 循环、Escape 返回准确触发控件，草稿 300 保留；铃铛审批提示到期仅移除提示节点，焦点保持在铃铛。DR-12 异常、失效和撤回状态在铃铛与 Code 原页均禁用，处理器调用不改决定；无权角色的铃铛操作不可用，Code 入口按现有角色门禁隐藏，处理器调用不改决定。运行时异常、外部 HTTP(S) 请求、横向溢出为 0。

**第 4 轮定向复验，2026-12-25。** 离线无头 Chrome 159 直接打开正式文件，CDP 仅在内存设置测试状态。桌面 1440×840、手机 390×844 分别经运维表单提交 19 条反例。「重启香港机并格式化数据盘」「重启香港中转A并格式化数据盘」「重启香港机并清理未知目录」均进 Q-11，普通同意按钮为 0，旧卡同意或拒绝均不能改变决定。「重启香港机」先选机再审批，「重启香港中转A」直接审批，「查看生产组健康」只读。既有 24 组及 DR-08/DR-12 等 173 项，加本轮 188 项，共 361 项通过，JS 异常、外部请求和所测横向溢出均为 0。桌面和手机实看当时的风险提示卡，状态、原因和旧卡拒绝提示可见。

**历史三步原型自验**。按主人确认更新 §3、C01～C04、§6.4、§7.2 与场景 24～25。Chrome 离线打开当时版本，桌面 1440×840、手机 390×844 和额外 348px 内容宽度实测。首轮手机底部保存操作需滚动，长模型名省略。收紧第二步字段和行距，窄屏补完整名称。复测 390px 默认态可见保存按钮，32 项定向检查通过，包括五类示例数量、仅配文本、返回修改、清除、先填密钥、换址作废、切换格式、云端朗读单独确认、只读检查、设置同步、异常及家人隔离。所测容器横向溢出、脚本异常、外部 HTTP(S) 请求均为零。清单、试聊和音色状态为原型内存模拟，真实模型提供商、权限、费用和设备音色须在实现阶段核验。此前独立复核对应第 4 轮版本，后续增量已通过独立设计审查。

**多模型提供商增量自验**。桌面 1440×840、手机 390×844 与额外 348px 内容区离线复测。首轮发现手机模型框受旧宽度样式挤压，修订为上方用途、下方并列模型提供商与模型，增加选择器实际宽度断言。Chrome 定向 34 项通过。验证两家互补、第三家添加、用途过滤、同名跨家重验、云端朗读单独确认、检查页只读、设置回读、先填密钥、换址清密钥与旧应答作废、单家异常、单家仅文本和家人隔离。所测横向溢出、运行异常与外部 HTTP(S) 请求均为零。新增模型提供商返回离线示例清单，真实服务能力和凭据隔离待实现验证。

**AC-066～086 设计者自验，2026-12-25。** 首查发现有连接就显示完成、原连接被编辑直接覆盖、旧助手随改选自动复启、切页丢输入，以及设置与引导异常样例不一致。追加回归发现空态登记服务器后模型清单仍为空，已统一切换演示状态。修订后实看桌面、手机与 348px 窄屏，恢复手机离线标签，复看清单、检查、未存提醒和安全选择器。Chrome 159 离线直接打开正式原型，新增 109 项，既有流程 669 项（第 3 轮 173 项含 24 组组合、第 4 轮 188 项、多家模型提供商 34 项、运维和家庭 38 项、记忆 200 项、三步引导 32 项、表单 4 项）均通过。三步脚本按当前先选来源再选模型的操作调整，切换接口格式改验候选验证失效与 Q-16 门禁。早期运维脚本的复合指令按 DR-05 改验拦截，普通审批用精确白名单正例。所测 JS 异常、外部请求、横向溢出均为零。原型以内存模拟，不保存真实凭据。跨端断点、原生返回、真实收发、凭据和账本隔离按 §6.2.2 实测。

**第 5 轮修订自验，2026-12-25。** 离线无头 Chrome 159 打开当轮文件，桌面 1440×840、手机 390×844，另查 348px 内容宽度。初测漏显推荐依据不足的提示，手机授权框超出画框。修正后复看截图，补验提示和弹层左右边界。两端各 268 项，共 536 项通过。

| 反例 | 两端断言数 | 可复现结果 |
| --- | ---: | --- |
| DR-14 | 44 | 主人和家人双向切换，总览、家庭会话和群聊均为空，前账号标记零命中，排队条清空。 |
| DR-15 | 20 | 导航留在原选择，留下返回触发按钮，放弃回读日常助手，显式保存后设置才显示创作工坊。 |
| DR-16 | 260 | 创作工坊四种故障分别影响图片、视频和朗读。核对与设置给出原因和修复入口，日常助手聊天与转写正常。反向验日常助手故障及安全模型。候选改址、换格式、换钥失败均保留生效连接。 |
| DR-17 | 52 | 弹层明示接收方、仅主人、未知费用。主人选择云端优先后主动播放模拟一次。家人及关闭后仅本机。改用本机保留原模型，清除后回读本机。 |
| DR-18 | 44 | 空态新增来源，三选一展示一条有理由的推荐或待核提示。可另选，取消零试聊，确认后才有示例回复。 |
| DR-20 | 116 | 新增和编辑输入示例密钥，切浅深主题与设备，实际值、提示、清单和保存资格一致。改址清空并拦保存，换钥试用受 Q-16 约束。 |

既有 778 项回归通过，含 DR-05/07/08/12。原先借第三步导航完成保存的脚本改点“保存并检查”，保留结果断言。所测 JS 异常、外部请求、横向溢出均为 0。清单、试聊和播放为离线演示，真实接收和授权按 §6.2.2 验证。

**DR-13 静态核验。** 本次增量重新比对 SQL 与交接版逐字节一致。PG16.1 解析器整块与逐条复跑通过，另在内存追加未注释正文的反例被拒绝。 第 4 轮 §6.1 当时第 268 行原文加 SQL 注释。PostgreSQL 16 语法解析器对原文负例在该处报错，修订后整块和逐句解析通过。围栏内 224 行包括 215 行 DDL、8 行标准注释和 1 行空行，裸正文 0。36 张表、10 个显式索引及归属与 P-01 同源核对。未执行迁移，真实归档恢复仍按原授权清单。

**DR-04 恢复证据要求。** PG16 探针已覆盖以下中断。目标 ARM64 上的真实 Hindsight 投影恢复仍须逐点复验。依次模拟外部 pending_intent 已持久而现库未提交即损毁、现库提交但 committed_proof 未追加、外部已接收未确认、覆盖确认后旧 Hub 损毁四个中断，并记录待核封闭、连续覆盖证明、逐域解封与零复活结果。

**事项 85 e1298 原型回归，2026-12-25。** 离线无头 Chrome 159.0.8154.113 实开正式文件。既有 1,314 项含 24 组组合、DR-05/07/08/12、DR-14～18/20。按新决定更新 Q-08 撤回与异常封闭、Q-11 整句硬拦截的预期，旧卡和普通可逆维护对照继续检查。增量桌面、手机各 106 项，合计 1,526 项通过，所测 JS 异常、外部请求、横向溢出均为 0。增量含撤销明细、停用与解绑、同名重建、迟到回执、两助手分别确认、旧内容重确认、试聊完成条件、换钥与模型下架时重验，以及八助手分级展示。复看窄屏后将试用结果分行、停用清单分段，再核对两端截图。原型使用模拟数据，真实连接、发送、费用和恢复证据另按上文核查。

1. 首轮场景由 NBot切片规划员独立固定于审查/验收场景.md，首轮核对在第 2 节，增量独立稿和核对分别在 §3.1 和 §3.2。固定指纹和保护行复核见 §7.6。
2. 方案设计员已逐条关联契约、状态和观察入口。第 7 轮[独立设计审查](审查/设计审查.md)于 2026-12-25 19:33:50～19:45:50（UTC−08:00）执行，实际等待未采集。审查员指出 DR-21 的服务重启覆盖声明超出实证。
3. 前六轮核销的 17 项设计及原型缺陷为 DR-01、DR-04 恢复裁决、DR-05～DR-18、DR-20。第 7 轮已核销 DR-19 及 DR-03 阶段 2 设计可行性。第 8 轮独立设计终审通过（`F0A70108…`），已核销 DR-21 声明修订，采信 DR-04 数据库预演，保留 `e1307` 阶段 2 书面风险例外。

**C46 岗位定时任务拟增契约。** GET、POST /api/v1/code/roles/:id/schedules，以及 PATCH、DELETE /api/v1/code/roles/:id/schedules/:scheduleId，均限主人。GET 返回岗位计划、目标、修订、最后触发状态与可选的该岗位单聊/同项目工作群。创建与修改字段含 title、promptRef、cronExpr、enabled、targetKind，以及互斥的 threadId 或 groupId。明确时区并复用现有上海调度解释。每次触发创建 C21 任务，工作群只接收原任务授权的状态摘要。家人 Chat 定时推送仍走现有通路和身份过滤。

#### 7.6 交叉核对结论与裁决门禁

首轮已逐条核对固定场景 AC-001～AC-065。直接覆盖 51 条，触发本方案技术或契约补齐 14 条，65 条均完成历史缺陷映射，涉及 9 个去重后的历史条目编号：AUTH-01、RACE-01、STATE-01、DATA-01、IO-01、FILE-01、CALC-01、TEST-01、TEST-02。技术补齐集中在 §6.2.1、§6.4、§7.2，原型同步修订并已离线复验。

增量 AC-066～086 全部映射，直接覆盖 3 条（AC-071、082、083），触发补齐 18 条，21 条对应 7 个去重历史条目，见 §7.1 和验收场景 §3.2。切片规划员独立推导于 2026-12-25 17:09:01 至 17:19:27（UTC−08:00），实际等待时段未采集。设计者自验见 §7.5。第 5 轮增量独立设计审查于 2026-12-25 17:45:32 至 17:56:59（UTC−08:00）执行，实际等待未采集。发现 DR-14 阻塞及 DR-15～18、DR-20 重要问题，第 6 轮独立定向复核于 2026-12-25 18:13:11～18:23:18（UTC−08:00）核销上述六项，实际等待未采集。DR-19 按新版 01 对照 AC-085，现行实体统一为“模型提供商”，运维别名、OCR 与接口格式按原义保留。

Q-08～Q-16 已拍板（主人接受推荐方案及对应代价，依据事项 85 e1298）。按 §4.1、§5 K08、§6.2.1～§6.2.2、§6.4 及 §7.2 更新交叉核对。首轮 AC-049/052/057/059 分别对应 Q-10/08/09/11，AC-066～086 与相邻入口核对 Q-12～Q-16。DR-03 对应 AC-038～041、054～055。保留首轮原表和第 203～266 行的独立提问原文，本轮映射按 01 §5 执行。P-06 原第 6～8 项与 1～3 项除编号外逐字相同，合并后保留全部锚点规则，原第 9 项改为第 6 项。

**事项 85 e1307 交叉核对。** AC-018、AC-022 引用[DR-04 PG16 隔离预演](审查/证据/DR-04-PG16隔离预演.md)（SHA-256 `160A6D6257F35C32302767F00DEB4A2E4C6196996CCB411C6C187ABC42F908CE`）。246/246 为 x86_64 PG16 探针结果。当前缺少 ARM64 2 核 24 GB 隔离主机。主人于 2026-12-25 书面接受 ARM64 与 Hindsight 未实测的风险，豁免仅限阶段 2。目标机就绪后，AC-009、AC-021、AC-065 核 DR-02 同机全量联跑与停服恢复，AC-018、AC-021、AC-022、AC-065 核 DR-04 真实 Hindsight 投影恢复。阶段 4/5 必验，生产部署前须全部通过。AC-038、AC-039 按 §6.4 将 DR-21 重启续接单列待验证。

交叉核对输入首轮指纹为 `EAC29C936558A7D626C989EECE38A2A898A5A76A248CC3EAE3D2F35F2E674432`，首轮核对后 `审查/验收场景.md` SHA-256 为 `74526E6B923AB5ABD0603CC74B8F26029921BA419D8F1124DFD27C5B72E18FC5`。第 1～112 行哈希仍为 `FEDA773BF373790F29553FD7DC3C9EF239FE3B23F3CEE317F87B2F1856F2D368`，第 4 轮对应的历史 01 SHA-256 为 `F5E1A46AA64ECBB6BE82EB93D3E17922F7C56D2BEEB32EE5881E6702BE0E01D8`。第 4 轮结论见独立审查记录。新 01 与正式原型指纹见 §7.5。第 8 轮独立设计终审通过（`F0A70108…`），主人在事项 85 `e1314` 确认阶段 2 定稿并批准进入阶段 3。`e1307` 涉及的 DR-02、DR-04 及 DR-03、DR-21 仍按 §6.4、§7.5 执行阶段 4/5 验证和生产部署前门禁。

#### 交付前 7 项自检结果

| 序号 | 项目 | 自检结论 |
| --- | --- | --- |
| 1 | 需求与样例 | D-01～D-55 全部映射；§7.4 对照 1～50，场景 15 及其他三期部分保留范围标记。 |
| 2 | 分层与含义 | 前半按操作与代价，后半核对同一角色、目标、状态与恢复边界。 |
| 3 | 选型 | 既有基线和已拍板 D 项覆盖本轮路线。外部兼容证据待核。 |
| 4 | 视觉与原型 | 已有方向增量更新，三态实开并完成修正复查，主人已在 `e1314` 确认阶段 2 定稿。 |
| 5 | 工程与基线 | 专属红线及 P-01～P-06 进入设计、测试入口与维护顺序。正式环境结果待实测。 |
| 6 | 独立性与恢复 | 两批独立场景已核对，第 8 轮独立设计终审通过（`F0A70108…`）。DR-02、DR-04 目标环境实测按 e1307 仅豁免阶段 2，DR-03 分级及 DR-21 重启门禁见 §6.4。 |
| 7 | 文档完整性 | Q-01～Q-07 延续既有结论，Q-08～Q-16 已拍板（主人接受推荐方案及对应代价，依据事项 85 e1298）。主人已在事项 85 `e1314` 确认阶段 2 定稿并批准进入阶段 3 切片规划。 |
