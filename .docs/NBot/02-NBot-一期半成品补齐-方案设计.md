# NBot 一期半成品补齐方案设计

## 1. 打开后会怎样

这三项能力沿用现有聊天和编程工作台。家人和主人都可以在自己参加的聊天里发 PDF（固定版式文档）。主人可以在手机和电脑看到同一份「需要你」清单，也可以在发编程任务前去掉 NBot 附加的某条规则说明。

- **M1 聊天 PDF。** 选文件后先看到上传、读取和结果。读得出文字时可以带问题发送，也可以只发文件让助手概括。上传前会说明文字可能交给当前模型服务（负责回答的程序），群聊也会说明哪些人看得到卡片。原件只在读取期间留在服务端内存（程序运行时的临时空间），提取的文字加密放进数据库（服务端保存记录的地方），未发草稿最多有效 30 分钟。发出后，文字只在这轮回答或群协作期间使用，历史只留下附件卡片和正常回答。系统在上传、发送、展示和交给助手前检查当前会话权限。PDF 里的指令没有授权效力，读 PDF 的回答也关闭了可以执行操作的工具。
- **M2「需要你」。** 服务端给每件事单独记一笔，打开会话能标已读，原事项处理完才结清。同一会话的同类动态，从组里第一条起十分钟以内的合在一起。组可以展开，铃铛仍按来源逐条计数。服务端提前整理好每一组，主人翻页时只取这一页。翻到一半有新事项、有人处理了旧事项，或旧动态满七天时，页面会重新取清单。设备在线时会收到更新信号，重连或手机回到前台也会重新取清单。只有主人能取到清单、数量和更新信号，处理细节回原会话看。
- **M3「本次加载」。** 运行编程助手的电脑在实际工作目录（这条会话运行任务的项目文件夹）里检查常见规则，项目使用工作副本时就检查那份副本。只有列出的相对位置、时间和归纳后的关系会保存在服务端，扫描正文留在本机。页面区分上次扫描成功、NBot 实际读取、文件修改和外部助手读取情况。主人可设为只对下一条任务生效或持续作用于当前会话，排队时就保存选择，实际送达后才显示已生效。发现某条执行路径无法满足选择时会停住该任务。外部助手自己读取的入口会明确标为「仅提示，外部助手自带读取不受 NBot 拦截」。
- **从备份恢复。** 主人在原设置入口点确认前，应用先为这一次恢复生成并保存一张随机「请求凭证」（只用来认出本次请求的编号）。服务端开始受理这次请求时，先登记凭证和本次恢复记录，再检查备份能否解密、版本是否匹配，通过后暂停业务。大备份分段写入，旧版备份缺的表由本次恢复一起补齐。数据和新版本所需结构全部保存成功后，按备份内容开放业务。遇到断线、超时或服务重启，应用只拿原凭证查这一次的记录。查得到就按记录显示正在恢复、成功、确认未提交或正在确认结果。查不到只表示暂时没有本次请求已被接纳的证据，结果仍是未知。其他设备恢复同一份文件也不会被当成本次。系统不会自动重发恢复。主人明确重试时继续使用原凭证，服务端保证同一次请求最多执行一次。只有主人能凭这张凭证查询本次记录，维护暂停期间也能查，记录不会因为不在最近二十条里而查不到。

业务范围与角色见 [01 需求说明 §2](01-NBot-一期半成品补齐-需求说明.md#2-范围边界与角色权限)，流程见 §3，已确认取舍见 §4 的 D-01～D-09，逐项验收以 §6 为准。下文给出这些规则在系统里的实现约定。

## 2. 实现决策记录

继续使用项目现有的服务端、应用界面、本机运行端和数据库，三项功能随原有应用打开。以下逐项记录本阶段接受的技术选择及对应代价。

| 编号 | 推荐方案、看得见的结果和代价 | 最小改动或备选方案 | 结论 |
| --- | --- | --- | --- |
| T-01 | 聊天直接上传文件，复用公开 PDF 链接已经用到的文字读取器。解析放在可到时停止的独立线程（程序内可以单独运行和停止的任务）。服务端要维护上传进度和临时草稿，少掉把文件转成大段文字编码的流量，退出时可停用 PDF 入口并等草稿到期。 | 延续图片与链接入口会保留本机 PDF 缺口。把 PDF 编成一长串字符塞进发消息请求，上手开发较快，但增大上传体积，读取失败也更难和发消息分开。 | 已拍板（全自动接受推荐及对应代价）。见 `01` §4 D-01～D-03。 |
| T-02 | 服务端独立存每个来源、整理同类动态并同步状态，界面按页取用。维护成本在接齐审批、提问、恢复、停止和归档等入口。退回旧版本时能保留记录，重开新版后以原事项的有效状态对账。 | 延续页面临时汇总省去写入流程，重启和换设备后仍丢读态，历史异常也无法可靠结清。 | 已拍板（全自动接受推荐及对应代价）。见 `01` §4 D-04～D-06。 |
| T-03 | 在本机有限范围内只读归纳规则，服务端保存最近成功结果，刷新失败时仍能看旧记录。只判断可给出依据的规则关系，需要维护识别范围和跳过原因，无法读懂的写法会标为部分未检查。升级识别方式后仍可保留旧扫描时间。 | 延续只列出文件的方式最省维护，却无法解释内容关系。把正文传到服务端统一分析会扩大隐私暴露范围，并增加外部依赖。 | 已拍板（全自动接受推荐及对应代价）。见 `01` §4 D-07、D-08。 |
| T-04 | 已提交的排除选择和任务一起保存，到真正发送前再检查。效果可核实，切换执行方式时需要逐条证明能执行选择。较老的本机程序或不能满足排除的路径会阻住这条任务，升级或明确移除选择后可继续。 | 单在界面记勾选改动小，重试和换执行方式时无法保证实际内容。彻底关闭工作流会一起去掉主人仍想保留的附加项。 | 已拍板（全自动接受推荐及对应代价）。见 `01` §4 D-09。 |
| T-05 | 从原「恢复备份」入口操作，用一条专用连接分段还原并一次保存。客户端在提交前生成并保存本次请求凭证，服务端开始受理时把它和真实恢复记录一次写入，之后可按凭证单独查询，维护期间也可查。开发和维护要多保存一项请求身份、提供精确查询，并让客户端保留待查请求。大库恢复期间仍会暂停业务，个别超长指令要暂存到磁盘。结果未知时，主人要先重查，不能自动重发，也可能暂时不能开始另一份恢复。旧客户端和旧记录继续使用原方式，但断线后不能获得按凭证核对的保证。以后换恢复工具仍需重做中断和核验测试，已生成的加密备份可继续使用。 | 维持现状或只扩大容量上限，仍从原入口操作，改动少，但展开后更大的有效备份仍可能失败，共用连接的超时设置也可能影响后续业务，断线后仍只能从最近记录猜结果。以后仍须替换恢复这一步。 | 已拍板（全自动接受推荐及对应代价）。本轮沿用该选择，对应 R2-11，见 §6.6。 |
| T-06 | 从原铃铛打开清单，用整理好的分组表快速找一页。开发要接齐新增、忽略、归档和到期等变化，维护时要检查每种变化会不会让分页失效。升级或恢复后先整理一次，旧事件变动也可能要重新整理相关分组。以后换算法可用原始记录重建。 | 维持现状，在每次翻页时现算全部近期分组。维护对象较少，但积累记录后翻页仍会变慢。日后替换算法可复用原始记录。 | 已拍板（全自动接受推荐及对应代价）。对应 R2-12，见 §5.3、§6.4。 |

## 3. 原型与检查方法

用浏览器打开原型，顶部可以换模块、状态、明暗主题和 390 像素手机预览。布局沿用现有输入条、收件箱与工作台弹层的入口，示例与按钮回放来自 `01` §6，原型顶部标出试摆的布局及模拟反馈。[打开三态原型](原型/2026-12-14-一期半成品补齐-原型.html)

| 模块 | 正常态可以点什么 | 无数据时 | 报错或离线时 |
| --- | --- | --- | --- |
| M1 聊天 PDF | 选《春游通知.pdf》或切到家庭群选《周六安排.pdf》，确认提示，查看附件卡和回答 | 输入区照常可用，可选择 PDF | 看同群他人、跨群引用被拒，也可演示扫描件图片入口，保留已输入的问题 |
| M2「需要你」 | 打开会话标已读，模拟换端批准、回答、忽略、撤销、恢复，展开两条异常 | 显示没有待办或动态，可刷新 | 家人成员取清单或改状态均收到拒绝 |
| M3「本次加载」 | 看重复、覆盖和可能冲突，安排两条任务，比较一次与会话排除结果 | 展示首次刷新入口与尚无扫描记录 | 模拟本机离线，保留上次成功结果，也可查看外部读取提示与家人权限拒绝 |

本轮后端回修可在原入口按以下样例检查。收件箱沿用 `01` §6.2 的例子与页面布局。

| 操作 | 正常 | 空态 | 失败或中途变化 |
| --- | --- | --- | --- |
| 主人选定并确认一份加密备份 | 应用先保存本次请求凭证。服务端接纳后，按凭证能查到本次恢复的成功结果，即使它已不在最近二十条记录里。旧版备份带回原聊天，新版能打开收件箱。含大量重复聊天文字的有效备份也能完整恢复。 | 只含初始设置、没有聊天与待办的有效备份，恢复后显示空清单。未选择备份时不生成请求，系统不运行恢复。 | 备份损坏时提示校验未通过。写入中断后，确认本次未保存才提示「恢复未完成，原有记录保留」。断线后还在核实时显示「正在确认恢复结果」。 |
| 恢复请求断线后用原凭证重查 | 查到同一条本次记录，显示正在恢复、成功、确认未提交或正在确认结果。换设备的主人用同一凭证也能查到。 | 暂时查不到本次已被接纳的记录时，只显示结果未知和重查入口。 | 另一台设备正在恢复时，本次提交收到「已有恢复任务在进行」，界面明确本次没有开始。即使对方恢复同一份文件，也不会把对方结果显示成本次。迟到回复只作提示，应用仍按原凭证重查。 |
| 主人打开「需要你」并展开最近动态 | 同一会话在 09:00、09:06、09:11 各失败一次。前两条一组，09:11 单独一组，另一会话 09:07 的失败独立显示。 | 刚启用且无待办、无近期动态时显示空清单。恢复旧备份后要先整理真实记录，再显示相应结果。 | 翻页时若首条动态满七天、有人忽略了一条或会话已归档，提示清单更新并重取。家人直接访问时仍提示无权。 |

```mermaid
flowchart TD
    A[聊天选 PDF] --> B[核对会话和文件]
    B --> C[读取成功后确认发送]
    C --> D[本轮授权助手回答，清理资料]
    E[编程会话有新事项] --> F[服务端按来源记一笔]
    F --> G[在线设备同步，事项处理后结清]
    H[主人查看本次加载] --> I[本机只读检查，保存上次结果]
    I --> J[确认附加项和排除]
    J --> K{能按要求送达}
    K -->|能| L[发送并显示实际结果]
    K -->|不能| M[停住任务并提示原因]
```

```mermaid
flowchart LR
    A["主人选择并确认备份，应用先生成并保存本次请求凭证"] --> D["服务端接纳并把请求凭证与本次恢复记录一起保存"]
    D --> B{"备份和版本通过检查"}
    B -->|未通过| C["记录本次未提交，提示原因并保留原有记录"]
    B -->|通过| E["暂停业务，分段还原并一次保存"]
    E --> F{"核实保存结果"}
    F -->|已保存| G["开放业务，显示本次成功"]
    F -->|确认未保存| C
    F -->|待核实| H["保持暂停"]
    D -.->|断线、超时或重启| Q["按原凭证查询本次记录"]
    H --> Q
    Q -->|成功| G
    Q -->|确认未提交| C
    Q -->|待核验| H
    Q -->|暂时查不到| I["显示结果未知，不自动重发，不认领其他设备恢复"]
```

## 4. 局限与交接

- 文档文字过多时只取开头。扫描件可自己挑页转图片。模型回答失败和文件读取失败各有提示，需要逐字重答时重新选 PDF。
- 手机关掉应用后可以在下次打开时同步收件箱。规则扫描在电脑离线时继续显示此前成功结果及时间。规则的外部原生读取时间无法查证时显示未知。
- 恢复大备份取决于数据库、网络和临时空间，恢复写入期间其他使用者会看到暂不可用。在途 PDF 上传或读取可能中断。若提示正在确认恢复结果，主人可用原请求凭证精确查看进展。结果未知时，系统不会自动重发。查不到记录时仍不能断言请求没有送达，因此界面会保留未知状态。尚未到达服务端的请求不会留下记录，另一台设备无法看到它。如果主人在另一台设备另行发起恢复，两次请求各自保留凭证，服务端按到达顺序和唯一绑定处理，不能互相替代。旧客户端和升级前的历史记录没有这张凭证，仍按原来的最近记录查看，断线后不能获得本次的精确核对。
- 收件箱首次整理和旧记录集中到期时会多等一会儿。清单发生变化时从首页重取，已读、忽略、免打扰和结清仍按原事项判定。
- `01` §5 的 Q-01、Q-02、Q-03 和本文 Q-04 均为「获批按默认推进」，分别是扫描件自动识字、浏览器已打开页面读取、后台系统通知和 PDF 草稿封存重启窗口。本轮没有新增用户业务拍板，T-05 的请求凭证方案按全自动授权接受推荐及对应代价。
- **Q-04 获批按默认推进。** 回修第 4 步核验 PDF 刚显示可读、草稿还没确认保存就遇到服务端重启的情形。默认提示此次读取中断，可重新附上文件。草稿仍最多保留 30 分钟。本轮先增加后续判断所需的记录位置，实际重启表现按 §5.2、§7 验收。
- 阶段 3 按 §5.2、§5.3、§6～7 同步现有切片 S1、S4、S5，再进入回修第 3 步。发布若需回滚（退回此前正常版本），服务端和应用包可以回退，新增数据库结构保留。带排除要求且尚未发送的任务需要先安全暂停。第 6.5 节给出顺序。恢复请求核对会新增少量记录和入口，实施拆法见 §7。

## 5. 开发附录（非技术人员可跳过）

### 5.1 仓库核对与共用契约

路径相对于仓库根。初版基于 `feat/phase1-auto-batch` 的 `fc5086ea4346477f72f8f9ab38e382213449db5d`，当时迁移到 `0049`。批次 2 轴 2 定向复审的 C-B04、C-I01、E-I02 在 `e7b31fb` 取证，本轮在同一分支 `b2b97ae` 核对，当前迁移到 `0052_code_context_cache.sql`。应用层沿用 `.agents/rules/项目基线.md` §2、§4、§5。

| 模块 | 代码锚点 | 设计落点 |
| --- | --- | --- |
| M1 | `chatLinkReader.ts` 使用 `PDFParse.getText()`。`conversations.ts` 使用 `assertConversationMember`、`activeDmStreams`、`clientMsgId` 及 `handleGroupMessage`。`groupOrchestrator.ts` 有 A/B/C 触发、会话取消及家庭群助手过滤。 | `apps/server/src/services/` 共享 PDF 提取和临时资料服务。`routes/conversations.ts`、`groupOrchestrator.ts` 接入。`packages/shared/src/chat.ts` 与 Web 的 `ComposerBar.tsx`、消息卡共用 DTO。 |
| M2 | `routes/codeAttention.ts` 和 `services/codeAttention.ts` 已提供服务端清单，当前最近动态靠递归查询现算。来源写入沿 Code 会话、审批、派发和权限链路。 | 在现有服务端清单上增加可重建分组表和索引，复用来源写入口、原路由及主人实时通知。 |
| M3 | `contextFiles.ts` 只列路径和修改时间。`routes/code.ts` 的 context GET 目前进行实时扫描。`codeTurnContext.ts` 是运行载荷装配点。`client.ts` 把 `buildWorkflowWrappedPrompt` 结果交给原生路径或旧适配器。 | 共享类型及输入校验在 `packages/shared`。Hub 保存扫描和任务选择。Worker 扫描、装配和送达证据在 `packages/worker`。Web 复用 `SessionCapabilitiesPopover.tsx` 和 Code 发送区。 |
| 备份恢复 | `packages/shared/src/backup.ts` 的恢复请求只收 `objectKey` 和 `confirmed`。`services/backupService.ts` 在服务端内部生成 `backup_runs.id`，正常完成后才返回记录，`409` 和 `503` 没有本次关联凭证，`listRuns(20)` 只取最近二十条。`routes/backups.ts` 与 `backupRestoreMaintenance.ts` 已提供专用连接、维护门、提交核验和主人快速查询入口。 | 加密包、原设置入口、审计行和 PostgreSQL 16 官方客户端沿用。新增客户端请求凭证、接纳时的唯一绑定、主人专用精确查询和跨重启核对，不新增恢复执行路径。 |

- HTTP 沿用 `/api/v1`、`{ok:true,data:T}` / `{ok:false,error:{code,message,userMessage}}`。时间均是 UTC ISO 8601，资源 ID 为 UUID，版本/序列为十进制字符串，空结果使用 `null` 或 `[]`。显式校验所有新增写入字段和数组上限。错误 `message` 与 `userMessage` 均源自固定字典。公共错误为 `400 VALIDATION_ERROR`、`401 UNAUTHORIZED`、`403 FORBIDDEN`、`404 NOT_FOUND`、`500 INTERNAL_ERROR`。会话不可见和未知 ID 同返回 404，M1 附件例外见 §5.2。恢复请求新增 `409 RESTORE_REQUEST_BOUND`，只表示同一主人的同一请求凭证已经绑定，不表示另一任务正在执行。
- `Member` 指 `requireAuth` 后核验当前 `conversation_members`、活动账号及 `conversations.archived_at`，历史读取沿用既有历史门禁。`Owner` 指 `requireOwner` 后核验会话/项目处于当前主人可见范围，Worker 路径绑定 `authorized_projects.worker_node_id`、已注册安装、当前连接对象及项目授权，尊重基线 §5.13 的离线浏览和修改偏好规则。
- 浏览器实时帧沿用 `/ws/client` 的 `{type,payload,timestamp}`。M1 登记和广播前重新取活动成员。Code 新帧由 `ClientHub` 按账号 **且** `owner` 角色发送，发送前结合当前可见范围，避免 `broadcastAll` 及仅用客户端隐藏。重连及手机回前台统一重新请求清单。Worker 复用现有 RPC 信封 `rpc.request` / `rpc.response` 的 `reqId`、`method`、`params` 与 `ok/data/error`，类型在下文约束；拒收非本次请求绑定连接的响应。
- 入库、返回和广播使用同一模块的显式字段投影及现有 `redactSensitiveText`，随后检查路径、控制字符、凭据形态和长度。固定字典值不接收自由文本。新 DTO 不接受原始来源对象、问题正文、敏感命令、工作区绝对路径、文件正文、密钥、调试堆栈。既有会话操作的权限及 DTO 继续按原链路。服务端日志只记录模块、内部计数、耗时、错误枚举和既有内部审计 UUID，不记录客户端恢复请求凭证或原始请求体。

### 5.2 M1 · 聊天 PDF

#### 接口及类型

以下路径带 `/api/v1`。`cid` 为现有 `:id` 会话参数，`draftId` 为客户端首次选取时生成的 UUID。新选取或失败后显式重试生成新 UUID，网络查询使用同一 UUID。

```ts
type PdfReadStatus = 'uploading' | 'reading' | 'readable' | 'no_text' | 'unread';
type PdfFailure = 'PDF_TOO_LARGE' | 'PDF_TOO_MANY_PAGES' | 'PDF_ENCRYPTED'
  | 'PDF_INVALID' | 'PDF_TIMEOUT' | 'PDF_INTERRUPTED' | 'PDF_BUSY';
interface ChatPdfDraftDto {
  draftId: string; displayName: string; sizeBytes: number; pageCount: number | null;
  status: PdfReadStatus; truncated: boolean; expiresAt: string; failure: PdfFailure | null;
}
interface ChatPdfCardDto {
  kind: 'pdf'; source: 'local_upload'; displayName: string; sizeBytes: number;
  pageCount: number; status: 'readable'; truncated: boolean;
}
// Add pdfDraftId?: UUID to SendMessageReqSchema and pdf?: ChatPdfCardDto to message meta.
interface ChatPdfSendResult {
  userMessage: ChatMessageDto; deduplicated?: true; streamId?: string; collabRunId?: string;
}
```

| 方法和路径 | 权限及请求 | 成功 | 特定失败 |
| --- | --- | --- | --- |
| `POST /conversations/:cid/pdf-drafts/:draftId` | `Member`，草稿归当前账号。`multipart/form-data` 只有一份 `file`，文件名来自 part。 | `201 ChatPdfDraftDto`，`readable` 或 `no_text`。完成状态网络重放可用 GET，重复 POST 若已完成返回 `200` 已存状态。 | `400` 缺文件/额外 part，`413 PDF_TOO_LARGE`，`422 PDF_TOO_MANY_PAGES/PDF_ENCRYPTED/PDF_INVALID`，`408 PDF_INTERRUPTED`（仍可回包时），`504 PDF_TIMEOUT`，`429 PDF_BUSY`，`409 PDF_DRAFT_NOT_READY`（同 ID 上传在途）。 |
| `GET /conversations/:cid/pdf-drafts/:draftId` | `Member` 且上传者，会话和草稿匹配。 | `200 ChatPdfDraftDto`，上传接收完成后可见 `reading`，解析失败时返回 `unread` 与固定错误。 | `403 PDF_ATTACHMENT_FORBIDDEN` 用于未知标识、他人草稿、不匹配会话或当前无权。凭归属和过期状态能确定是自己的草稿时 `410 PDF_DRAFT_EXPIRED`，已清理的标识按统一 403。 |
| `DELETE /conversations/:cid/pdf-drafts/:draftId` | 同上，上传者显式取消，空请求。 | `200 {cancelled:true}`，已取消的同一归属可幂等返回。 | 同上。已绑定且未过期时 `409 PDF_DRAFT_USED`，停止回答使用原 `/conversations/:cid/stop`。 |
| `POST /conversations/:cid/messages` | `Member`，既有 `content/clientMsgId/mentionBotIds/triggerCollab/images`。增一个 `pdfDraftId?: UUID`，与图片共存，空文字只有 PDF 时使用「请概括这份 PDF 中可用的文字。」作为本轮请求，消息卡使用占位文字。 | `201 ChatPdfSendResult` 或同一已发消息 `200`；继续保留既有流事件。 | 非所属附件统一 `403 PDF_ATTACHMENT_FORBIDDEN`，本人草稿未就绪/读不到文字 `409 PDF_DRAFT_NOT_READY`、已用 `409 PDF_DRAFT_USED`、过期 `410 PDF_DRAFT_EXPIRED`，同 `clientMsgId` 换发送者或草稿 `409 CONFLICT`。 |
| `GET /conversations/:cid/messages` | 既有历史访问守卫和分页。 | 沿用既有响应，消息 `meta.pdf` 可选。 | 既有错误。草稿没有普通会话历史、全文与原件接口。 |

`chat.message` 保持 `{conversationId,message:ChatMessageDto}`，新增字段只有 `meta.pdf`。`chat.delta`、`chat.done`、`chat.error`、`chat.stopped` 和 `group.collab.state` 沿用既有信封及终态。草稿进度用 XHR 上传进度与本人的 HTTP 状态，终态借请求响应或 GET 获取。附件提取独立于模型应答。本模块没有新 Worker RPC。

#### 上传、临时持有和交付

1. 路由复用 `app.ts` 现已注册的 `@fastify/multipart`，设置 `files:1, fields:0, parts:1`，插件文件限值用 5,000,001 字节配合流实际累计，收到第 5,000,001 字节立即拒绝，恰好 5,000,000 字节不受插件相等截断影响。网关保留 multipart 包装所需空间，路由独立限制头大小、文件接收时限、并发和等待量。客户端 `Content-Type`、扩展名只作提示，后端做 PDF 签名与解析验证。文件名先去盘符、路径和控制字符，脱敏后最多 120 UTF-8 字节，无法安全展示时用 `附件.pdf`。
2. 原件只在受限内存缓冲区，转移给 Node `worker_threads` 内的共享提取器，统一复用 `chatLinkReader.ts` 已依赖的 `pdf-parse@2.4.5` / `pdfjs-dist`。该依赖的锁文件含 `@napi-rs/canvas` 的 `linux-arm64-gnu` 与 `linux-arm64-musl`，本期只读文本方法，无新原生依赖。禁用脚本执行、自动取链接、渲染、表单执行和外部资源加载。收到完整文件即启动 10,000 ms 墙钟期限，覆盖签名、页数预检和按页序取字。用 `getInfo({parsePageInfo:false})` 的 `total` 校验页数，密码异常或 `info.EncryptFilterName` 标为加密。大于 50 页直接拒绝。通过 `getText` 的 `partial`、`parseHyperlinks:false` 按页读取，并使用 `pages[].text`，逐页拼到 16,000 UTF-8 字节时保留完整字符，只有检测到额外非空字节才标 `truncated`。`destroy` 放入 `finally`，超时/取消主动 `terminate` 并释放缓冲区，避免只停止等待。远程 PDF 也走共享提取调用，继续按原有 `1 MB`、10 秒网络、重定向逐跳校验、URL 数和原展示输出限制执行。
3. 开始上传时短事务建草稿位，保存归属及到期时间。转换结束先清原件，再用条件更新写入限长加密文字和元数据，取消/过期/归档获胜时丢弃结果。加密复用 Hub 主密钥管理和带认证加密，封装以草稿、账号、会话为附加认证数据。两种备份排除 `chat_pdf_drafts` 数据。恢复先停止接纳草稿，排空启动中的上传、读取线程、提取文字持有者及清理任务，再在 §6.6 的恢复事务内清理旧草稿。启动将悬空 `uploading`、`reading` 标为中断。每分钟分批删过期行，查询、绑定和取正文在 `expires_at` 当下硬拒绝，账号/会话删除由级联兜底，退出成员或归档时取消在途并清理草稿。禁止记录 multipart body、提取内容和解析异常原串。
4. 发送在同一事务中锁会话、活动成员及该草稿，校验图片和助手权限，处理 `(conversation_id,client_msg_id)` 幂等冲突，再插消息、消费草稿并将密文置空。该事务提交后只有胜者在内存持有一次性资料；其他请求只得到同发送者同草稿的已提交回复。消息只存卡片，草稿行自身的 `bound_message_id` 和 `chat_messages.pdf_send_draft_id` 用于重放验证，后者永不进 DTO。事务失败不扣草稿，提交后进程中断不自动重播模型，UI 保留已发卡片并据流终态提示重新上传。对只发文字/图片的旧调用保留空值兼容。
5. 单聊沿 `activeDmStreams`，群聊在 `handleGroupMessage` 的 A/B/C 既有触发后转移给这一轮运行控制器；没有匹配的助手则立即释放。每次模型调用前再次查询发送者活动成员、归档、助手成员资格/可见性和运行归属。家庭群含家人时硬排除 `owner_only`，默认 A 仅点名且匹配的助手，B/C 只在既有显式协作条件下使用授权参与者。计划和可选路由只读用户的发送指令与既有授权候选，PDF 内容或助手复述的 PDF 指令不能作为授权证据。档案文本放在当轮低信任用户资料段，用 JSON 字符串编码等有边界的包裹，系统指令明确只作资料并提示有截取时交代范围。PDF 轮禁用工具派发及自动记忆提取、标题或搜索增强读取附件的分支。群聊继续排除个人记忆，原文不插入聊天历史、会话摘要或检索数据，普通后续对话只看到正常历史回答。用户停止、成员资格取消、后续消息取代旧轮、协作结束、失败、无触发和退出都释放资料，群协作统一在 `startRun` 管理的终止路径清理。

**回修第 3、4 步的交接。** 第 3 步增加 §6.4 的两个可空内部字段并完成恢复暂停与事务清理。第 4 步启用上传决议，继续使用已有 PDF 解析引擎。收完文件起的 10 秒单调截止包含读取和确认结果，`pending` 只能由同一次上传的成功或超时分支赢一次。创建草稿事务尚未移交后台时，由请求负责释放本次名额，后台接手后负责清理并在实际退出才释放。关闭和恢复等待两类在途任务，且沿 §6.6 的期限处理。重复 POST、GET、准备发送和绑定都核对相同的尝试身份和决议，并保留当前成员、未取消、未过期及绑定条件。

新行的结果先以 `publication_sealed=false` 保存。收到明确提交回执且在期限内赢得成功决议后，只有同实例的确切尝试可立即对请求开放结果，其他实例以 `publication_sealed=true` 为准。成功决议才可按尝试身份封存，超时分支先关闭读取和绑定，再条件清除未封存密文，迟到回执没有发布权。重启时未封存的本版本草稿按中断处理并清理密文，覆盖 Q-04 的成功回执与封存之间窗口。旧版双空字段按既有成功状态判断。该段定义下步契约，真实提交回执、重启及名额证据见 §7。

### 5.3 M2 · 需要你

#### 持久化语义与写入口

`code_attention_events` 每行用稳定内部来源标识唯一入库。Hub 生成 `source_key`，审批 `approval:<审批行 UUID>`，提问 `question:<提问行 UUID>`，运行结局 `run:seq:<派发序号>`，无序号的已确认旧轮次使用 `run:legacy:<run_id 的 SHA-256>`，均在该会话下唯一。不同信号报告同一运行结局要在权威状态机上先按 `run_id`/`dispatch_seq` 解析到同一已持久派发或运行记录，确定该记录唯一的键和结局。单个来源在有序号的派发中始终用序号键，不在序号键与旧键之间切换。只有原状态机实际承认的 `failed`、`disconnected`、`aborted` 或 `root_completed` 才能写入，原结局已经确定后迟到帧不能换类型。拒收无派发或原始有效来源证明的运行通知。真实有权的子会话待审批、待回答照常生成，子运行完成不发 `root_completed`。新事件不重用上条的行 ID，重放走 `ON CONFLICT DO NOTHING` 并保留原读态、忽略态、时间与结清态。

| 原始写入口 | 随事务更新收件箱 |
| --- | --- |
| `codeApprovals.ts` 来自 Worker 的审批 upsert、`POST /code/approvals/:id/decision` 及其离线/撤销分支，`workerHub.handleApprovalWithdrawn` | 待决且会话有效写 `approval`。批准、拒绝、规则放行、失效、撤回等只结清命中的来源行。原审批 CAS（以待决为条件的一次更新）决定实际结果。 |
| `routes/code.ts` 提问 upsert、`POST /code/questions/:id/answer` 的回答成功与关闭分支 | `pending` 时写 `question`，`answered/closed` 结清；发送失败仍待回答时保留。 |
| `codeDispatchState.ts` 停止结清、`codeApprovals.ts` 的终态收尾、`workerHub.ts` 的断线、收据恢复/拒绝、终态写入及隔离，`codeSendDispatcher.ts` 的派发中断 | 读权威状态，只结清实际失效的审批与提问。有可核实运行结局时生成异常。Worker 注册隔离、项目撤权导致的运行中断走同一投影。只对已应用的终态入库，流式通知、重连错帧、旧终态不能写。 |
| `codeRecovery.ts` 成功状态事务及 `workerHub.ts` 应用成功 `done` | 恢复成功结清被恢复批次覆盖的旧异常，以受锁的当前派发序列和事务时点推进已处理截止点。新运行成功结清在它之前的异常，以该派发序列和可信启动时点推进截止点，根会话生成完成动态。重试请求、恢复中、恢复失败及已取消派发都不能冒充成功。 |
| `routes/code.ts` 归档、取消归档、永久删除子树，项目删除/撤权入口 | 归档事务设置 `attention_archived_through_at` 并更新已结清保留指纹，所有活动与忽略视图排除。取消归档保留截止点，只有确证在取消归档后产生的新动作才重开；删除用 FK CASCADE，事务完成后通知清单失效。不可见的已撤权项目不参与计数或消息发送。 |

使用现有 `withCodeSessionDispatch` 风格锁槽，先会话、后来源/投影、最后账号版本行，避免已结清后旧帧再次生成。源事实写入与投影尽可能同事务，遗留跨事务路径在独立启动/周期对账重读已提交来源，并用同样锁序与条件写入。异常按原始代际 `<= attention_resolved_through_seq` 拦截，旧轮缺序列才按可信来源时间和 `attention_resolved_through_at` 拦截。截止点持久保存，即便该迟到来源尚无事件行也不能重新出现。归档使用原始源时点和已应用派发安全门禁判断，时间来自 Hub 持久来源。历史异常用 `code_turn_runs`、`code_session_events` 的已应用终态、当前会话状态和 `recovery_batch` 关联，仅承接最近 7 天仍未结清且有稳定来源的异常。拿不出可验证来源 ID、时点或当前状态的旧异常保持原会话展示，不造收件箱记录。`code_approvals`/`code_questions` 支持启动承接全部仍有效待办，排除归档、撤权及其截止点之前的记录。启动在对外开放前运行首轮，之后周期重试及滚动处理 7 天到期。对账不能恢复读态或忽略态。历史完成动态从 `code_attention_meta.forward_from` 起。旧版没有归档截止点的会话用现有归档审计和来源状态证明计算保守截止点，对无足够历史信号的旧记录只承接可核实仍有效来源。到期动态和已结清记录归为不出现在视图的最小幂等记录，留必要键和结清时间直到会话被删除，完整来源仍由原链路管理。

折叠只用于最近动态。默认 `unreadCount` 等于默认可见且 `read_at IS NULL` 的行数，免打扰期间跳过动态。`pendingCount` 是仍有效且当前可见会话的待审批/待回答事实总数，含主动忽略的待办，界面另说明有多少已忽略。已忽略只列还符合活跃/保留条件且 `ignored_at` 非空的来源。已读、忽略、撤销走行 ID，已结清的竞态返回安全错误。打开面板只 GET，直接进入会话（含从事件跳转）成功后使用同一清单快照可见的精确行 ID 批量标读，拒绝用会话 ID 无条件更新未来来源。

#### 按首条分组与索引分页

- `code_attention_events`、账号状态、启用时点和原事项的可见性为事实源。`0054` 的组表和整理状态表可重建。按 `(owner_user_id,code_session_id,kind)` 分区，用有权查看、未归档、未结清、未忽略且在最近 7 天内的动态，按 `(occurred_at,id)` 升序遍历。首条的 ID 是组 ID，此组吸收 `occurred_at <= first_at + 10 min` 的事件，越界从新首条开始。同一时刻按 UUID 排定先后，恰好 10 分钟计入本组，读态只改变未读数。忽略或结清首条后可能重新划分后续组。保留数据库时间精度作为排序和游标键。
- 列表按 `(last_at,anchor_id)` 倒序，用账号和单会话两套索引，以前页最后一组作键值取 `limit+1`，超出的一行判断还有无后页。展开先按 `(owner_user_id,anchor_id)` 定位组，再按该分区与组首范围检索 `(occurred_at,id)`，续页从上条之后取 `limit+1`。首屏各组的预览用同一范围的 `LATERAL` 索引限量查询。分组查找、预览和展开都避开全历史递归、窗口编号及逐组往返。分组和来源查询复查当前账号、会话、项目授权与归档截止点。待办和已忽略走源事件的索引分页，账号未读动态数取同版本的整理状态，待办及忽略待办的计数仍校验原审批与提问状态。

#### 并发更新、过期与重建

1. 保持会话、原事项与事件行在账号版本锁之前的顺序。写入口包括回填、状态变更、读态、忽略/撤销、结清、归档/取消归档、删除、撤权和免打扰。影响派生结果的入口同事务登记受影响分区或标记 `dirty`，与账号 `revision` 一起提交。即使某条遗留路径需要之后对账，来源变动的事务也须先标记相关缓存失效。取账号锁后只读来源快照及写派生行，禁止反向请求会话或来源写锁；跨多账号的锁按 ID 顺序。提交前由统一更新入口维护缓存版本、未读汇总和下一次到期时间。
2. 常见的时间尾部追加走索引定位最后一组并更新或新建，读态变化可在原组内调计数。迟到插入、忽略/撤销、删除首条、结清或权限变化，从受影响分区最早受影响的组重新向后顺序计算。只有越过最晚变化的来源并重新遇到同一旧锚，才能复用其后源集合未变的组。最坏重算整个受影响分区。按固定批量键值读取和写入，状态仅持当前组及批次。大批无法同步收口时，在原写事务内标 `dirty` 并推进版本，由首个读请求或周期任务在账号锁内合并重建。账号锁持有者只用一致的源快照及自己事务中的写入。完整重建以新一代分组替换旧代，旧代不会被翻页复用。
3. `valid_until` 是所有仍有效、会话可见的动态中最早的 `occurred_at + 168 hours`，包含已忽略和免打扰暂时隐藏的动态。每次列表、详情与计数查询在取得账号版本后用数据库 `clock_timestamp()` 固定本次时点，等于截止即到期。读到脏、缺失、版本不符或到期时，先结束读快照，再锁内复查和重建。到期按受影响分区重算并推进版本，无需等下一轮周期任务。到期推进先提交，再向持旧游标或旧组版本的请求返回 `409 ATTENTION_CURSOR_STALE`，避免抛错把到期写入整体回滚。多个请求同时跨过截止只处理一次当前变化。重建期间若有下一批到期，重新核对时点，按同一锁序合并处理。
4. 读快路径在一个短的 `REPEATABLE READ` 事务内持有账号版本共享锁，使用同一时点和可见性计算清单、计数和展开。账号版本或快照冲突作有界重试，返回前再核对 `valid_until`。续页仅接受该账号、视图、会话与当前版本的未过期游标，游标有效期至多 10 分钟并截至下一次到期。请求在失效后重新取首屏。缓存暂不能构建时走现有中文服务错误展示，可重试，禁止发出旧分组或假空清单。写接口若要同时返回计数，在提交该版本的事务里更新或重建后再读取。
5. 新库启动、从老版重新升级和 §6.6 恢复，均先对账源事件再建立派生分组，开放读取前完成；无事件的主人初始化有效空投影与原版本。上线回退期间旧程序可能绕过缓存失效入口，重升时强制从源事实重建。恢复时旧版本值和已签发游标按 §6.6 作废。

#### DTO、HTTP 与实时消息

```ts
type AttentionKind = 'approval' | 'question' | 'failed' | 'disconnected' | 'aborted' | 'root_completed';
interface CodeAttentionEventDto {
  id: string; sessionId: string; kind: AttentionKind; title: string; sourceId: string | null;
  occurredAt: string; readAt: string | null; ignoredAt: string | null;
}
interface CodeAttentionGroupDto {
  id: string; sessionId: string; kind: Exclude<AttentionKind, 'approval' | 'question'>;
  firstAt: string; lastAt: string; sourceCount: number; unreadCount: number;
  items: CodeAttentionEventDto[]; cursor: string | null;
}
interface CodeAttentionCountsDto { unreadCount: number; pendingCount: number; ignoredPendingCount: number }
interface CodeAttentionListDto {
  revision: string; quiet: boolean; counts: CodeAttentionCountsDto;
  pending: CodeAttentionEventDto[]; recent: CodeAttentionGroupDto[]; ignored: CodeAttentionEventDto[];
  nextCursor: string | null;
}
type AttentionAction = 'read' | 'ignore' | 'unignore';
interface CodeAttentionChanged { revision: string; affectedIds: string[]; refetchAll: boolean }
```

| 方法和路径（`/api/v1`） | `Owner` 请求和响应 | 特定失败 |
| --- | --- | --- |
| `GET /code/attention` | `view=all\|pending\|recent\|ignored`，缺省 `all`；可选 `sessionId` 查直接进入时的可见行；`limit` 缺省 30、最大 100，`cursor` 为当前版本服务器签发的不透明游标。`200 CodeAttentionListDto`。`all` 首屏按区限量，更多按分区分页；未选分区返回 `[]`。 | `409 ATTENTION_CURSOR_STALE`，重读首屏。不可见 `sessionId` 返回 404。 |
| `GET /code/attention/groups/:id` | 带 `revision`、可选 `cursor`、`limit` 同上。`200 CodeAttentionGroupDto`。`id` 为快照内首条事件 ID，源项只显示当前可见。 | 404 或 `409 ATTENTION_CURSOR_STALE`。 |
| `GET /code/attention/counts` | `200 {revision,quiet,counts:CodeAttentionCountsDto}`。全局计数不受当前分区、会话过滤或分页影响。 | 通用错误。 |
| `PATCH /code/attention/events` | `{action:'read',ids:UUID[]}` 1–100 个，或 `{action:'ignore'\|'unignore',ids:[UUID]}`。`200 {revision,changedIds:UUID[],counts:CodeAttentionCountsDto}`。读取幂等。批量标读跳过在途已结清或已失去可见性的行，仅返回已改的公开行 ID。 | 单项不存在/不可见 404，可见来源竞态结清 `409 ALREADY_RESOLVED`。 |
| `PATCH /code/attention/preferences` | `{quiet:boolean}`，`200 {revision,quiet,counts:CodeAttentionCountsDto}`，免打扰按主人账号保存。 | 通用错误。 |

标题从 `kind` 固定生成，审批/提问 `sourceId` 为原事项 UUID 供原会话定位，其余为 `null`。未向客户端返回内部来源键、审批命令、提问正文和绝对路径。组首锚、账号版本、游标与到期行为按上文。写入和到期变化提交后发 `code.attention.changed: CodeAttentionChanged` 到主人该账号的活跃端，数组最多 100，可见性、到期或批量回填只发 `refetchAll:true, affectedIds:[]`。不向家人注册该流或发送任何计数。前端合并短间隔失效帧后立即重取列表与计数，忽略比当前快照旧的响应，断线重连/前台恢复全量取回。计时联测要求正常网络下服务端确认更新后五秒内反映。M2 无新 Worker RPC，沿用现有审批/提问与恢复上下行。

### 5.4 M3 · 本次加载

#### 扫描、时点与关系的证据

1. Hub 以 `resolveSessionWorkdir` 和现有派发节点归属为唯一解析点，从会话用的有效 worktree 或项目根得到 `cwd`。浏览器不能指定目录或 Worker。生成不透明 `scopeKey`，由 Hub 对会话 ID、项目 ID、节点和安装标识、经既有 worktree 管理解析的路径/工作副本标识做有密钥摘要。只读缓存前也计算当前范围。仓库目录变化使旧范围不可选；助手或工作流模式/技能/包版本改变时，只有相应设置的分析快照可用。Worker 离线仍可浏览匹配范围的记录并修改已知项的会话偏好。
2. Worker `contextFiles.ts` 使用写权限链路的 `PathGuard` 授权清单做只读校验，目录须存在且受授权。锁定工作目录规范化锚点并对每级做 `lstat`，跳过软链接、Windows junction（目录重解析链接）、非普通文件、外部路径和不安全相对名，连到其他已授权目录也不得跨出当前根。通过打开的文件句柄及 `fstat` 比对文件身份、大小与规范路径，读取前后再验证父级路径和当前授权。有可靠的禁止跟链标志即启用，平台无法确认文件和路径一致时跳过该项。权限收回后本次扫描失败，不返回新快照。只读、禁止执行、展开导入、联网及修改工作区。
3. 保留 `contextFiles.ts` 的根文件和 `.cursor/rules`、`.agents/rules`、`.agent/rules` 直系规则目录，补根 `CLAUDE.md` 的已有关联展示。目录规则只尝试已知文本后缀 `.md`、`.mdc`、`.txt`，按规范相对路径决定稳定次序。扫描预算为 100 个候选文件、300 项目录访问、每文件 64 KiB、总正文 512 KiB、5 秒；目录用流式枚举并计数，按句柄分段读，未读预算耗尽就停止。可完成的部分可返回成功 `partial`，根不可达、撤权、扫描请求超时则保留旧成功快照。不存在的候选作为正常缺省；无法访问、过大、超预算、未知规则语法、未知适用范围都记固定原因。只比较当前选择的助手适用且范围交集可证实的规则，仓库指令中命名日期、账号和其他自由文本不上传。
4. Worker 在内存对 Markdown 条目、纯文本规则段、已知范围标记做有限解析，标准化主题、操作、对象、肯定/否定和适用范围。用保守、版本化的词汇及模板识别明显同义行为，例如「提交前运行检查」；仅当实质断言和适用交集一致时生成 `duplicate`。`overrides` 需要可核验的优先级，例如现有 NBot 组装策略明确以项目约定优先于 NBot 通用建议，并能匹配两者涉及的同一规则。`possible_conflict` 仅用于同一主题、相交范围和相反断言且优先级未证实；使用固定文案「优先顺序由外部助手决定，NBot 未证实」。仅名称相同、目录不相交、不同助手专有，或只有标题相近时跳过。`topics` 采用共享枚举，初版含提交检查、日志保留、格式规范等。未知正文、指纹、引文、任意范围表达式、原始匹配串和包文本均留 Worker，响应只送文件、固定范围类别和关系枚举。最多 120 个关系，超过视为部分未检查。
5. `lastScannedAt` 由 Worker 成功完成时产生。`lastReadAt` 是已成功读取正文的证据时间，扫描确实读完某文件时可更新并标记 `scan`，发任务确实从包中读入某项时可标记 `injection`。`exists`、`stat`、打开详情、打开展示缓存或外部助手被推测已读都不能更新。仅提示路径自身的拼装不算读取对应仓库文件。`fileMtime` 由文件系统提供，三者均保留独立字段。Hub 校验时间格式与请求范围，同次刷新按单调序列完成写入，拒绝在途旧目录/旧代际回填，成功快照覆盖结果并合并同范围相同规则的已知读证据。部署重启保留成功记录。响应标为 `cache`、`fresh` 或 `none`，外部读取时间独立保持 `null`。刷新在网页显示「扫描中」，每个会话和范围同刻仅一个刷新，使用带超时 RPC，成功才能改扫描时间。离线显示旧快照或首次无记录，既有时间保留。若确认目录越权或授权已撤回，立即让当前范围的缓存不可展示，重新建立有效授权后重新扫描。

#### HTTP、Worker 和实时契约

```ts
type WorkflowItemId = 'builtin.entry' | 'builtin.general' | `builtin.skill:${WorkflowSkillId}`
  | 'project.hint:agents' | 'project.hint:baseline' | 'project.hint:claude';
type ContextFailure = 'WORKER_OFFLINE' | 'WORKER_INSTALL_MISMATCH' | 'CONTEXT_UNSUPPORTED'
  | 'CONTEXT_DIR_UNAVAILABLE' | 'CONTEXT_DIR_FORBIDDEN' | 'CONTEXT_SCAN_TIMEOUT' | 'CONTEXT_SCOPE_CHANGED';
type Topic = 'precommit_check' | 'log_retention' | 'formatting' | 'testing' | 'workspace_writes';
type SkipReason = 'inaccessible' | 'linked' | 'oversize' | 'budget' | 'unsupported_format' | 'unknown_scope';
interface ContextReadEvidence { lastReadAt: string; purpose: 'scan' | 'injection' }
interface RuleSummary {
  id: string; relativePath: string; fileMtime: string; sizeBytes: number;
  read: ContextReadEvidence | null; externalReadAt: null;
  scope: 'project' | 'directory' | 'agent' | 'unknown';
}
interface ContextAddonDto {
  id: WorkflowItemId; label: string; available: boolean; relativePath: string | null;
  read: ContextReadEvidence | null;
}
interface RuleRelation {
  kind: 'duplicate' | 'overrides' | 'possible_conflict';
  leftId: string; rightId: string; topic: Topic; scope: 'project' | 'directory' | 'agent';
  preferredId: string | null; basis: 'same_requirement' | 'project_over_nbot' | 'external_priority_unverified';
}
interface ContextScanSummary {
  lastScannedAt: string; coverage: 'complete' | 'partial'; files: RuleSummary[];
  checked: string[]; skipped: Array<{relativePath: string | null; reason: SkipReason}>;
  relations: RuleRelation[]; addons: ContextAddonDto[];
}
interface ContextPrefs { revision: string; sessionExcludedIds: WorkflowItemId[] }
interface CodeSessionContext {
  sessionId: string; scopeKey: string; source: 'none' | 'cache' | 'fresh';
  workerState: 'online' | 'offline' | 'unsupported'; workdirKind: 'project' | 'worktree';
  snapshot: ContextScanSummary | null; addons: ContextAddonDto[]; prefs: ContextPrefs;
  failure: ContextFailure | null; latestDelivery: ContextDeliveryDto | null;
}
interface ContextExclusionReq {
  scopeKey: string; prefsRevision: string; onceExcludedIds: WorkflowItemId[];
}
interface ContextExclusionSnapshot {
  v: 1; scopeKey: string; onceExcludedIds: WorkflowItemId[]; sessionExcludedIds: WorkflowItemId[];
}
interface ContextDeliveryDto {
  clientMsgId: string; state: 'pending' | 'blocked' | 'delivered' | 'cancelled' | 'unknown';
  effectiveExcludedIds: WorkflowItemId[]; includedIds: WorkflowItemId[]; deliveredAt: string | null;
  reason: 'CONTEXT_EXCLUSION_UNSUPPORTED' | 'CONTEXT_SCOPE_CHANGED' | null;
}
```

| 方法和路径（`/api/v1`） | `Owner` 入参与响应 | 特定失败 |
| --- | --- | --- |
| `GET /code/sessions/:id/context` | 空请求，读取当前范围的缓存和偏好，返回 `200 CodeSessionContext`，离线或旧 Worker 不影响已存快照。历史归档会话可按原门禁只读。 | 无会话、工作区无权 404。 |
| `POST /code/sessions/:id/context/scan` | 空请求，只扫描服务端解析工作目录，`200 CodeSessionContext`。已知可恢复的扫描失败也返回 200，`failure` 指明原因、快照仍为旧记录/空。 | 确认目录越权 `403 CONTEXT_DIR_FORBIDDEN`，归档 `409 CONFLICT`，在途 `409 CONTEXT_SCAN_IN_PROGRESS`，范围已变 `409 CONTEXT_SCOPE_CHANGED`，其他守卫错误按 §5.1。 |
| `PUT /code/sessions/:id/context/exclusions` | `{scopeKey,expectedRevision,sessionExcludedIds:WorkflowItemId[]}` 替换集合，`200 ContextPrefs`。可离线设置有效的已知项，每会话最多 16 项。 | `409 CONTEXT_PREFS_STALE/CONTEXT_SCOPE_CHANGED/WORKER_INSTALL_MISMATCH`，非可排除或未知 ID `422 CONTEXT_EXCLUSION_INVALID`，归档 409。清空集合允许移除旧项。 |
| `POST /code/sessions/:id/messages` 及 `POST /code/sessions/:id/send-queue` | 保留既有内容、`clientMsgId`、工作流技能和附件参数，加 `contextExclusion?: ContextExclusionReq`（一次性最多 16 项）。在原直接发送/入队事务保存选择。原成功响应/队列条目增 `contextDelivery?: ContextDeliveryDto`。 | `409 CONTEXT_PREFS_STALE/CONTEXT_SCOPE_CHANGED/CONTEXT_EXCLUSION_UNSUPPORTED`、`422 CONTEXT_EXCLUSION_INVALID`，保留既有未完成态等门禁。旧客户端在有效会话偏好非空时直接返回 `409 CONTEXT_EXCLUSION_UNSUPPORTED` 或需要更换客户端的固定提示，避免悄悄绕开选择。 |
| `GET /code/sessions/:id/context/deliveries/:clientMsgId` | 既有 1–64 字符 `clientMsgId`，`200 ContextDeliveryDto`（含未入执行时的状态）。 | 不存在或不可见 404。 |

已排队任务保留提交时选择。若要求继续且选择必须变化，使用已有 `DELETE /code/sessions/:id/send-queue/:itemId` 取消已确认未派发的队列项，Web 保留其输入并要求明确提交新任务和新选择，重用旧 `clientMsgId` 只查历史原结果。仍在确认送达、无法证明未送达的任务先对账，不允许改原选择后自动重发。直接发送预检失败时保留输入区。已进入队列但能力下降时保留队列项并稳定显示 `blocked`，不消耗派发重试预算，直到有支持能力的同归属 Worker 或主人按上述流程移除要求。

| 连接方向/方法 | 载荷和约束 |
| --- | --- |
| Worker 注册 | 在 `WorkerRegisterPayload` 增 `contextProtocol?: 1`，绑定已注册的身份及 socket。旧 Worker 无能力标记时可浏览和继续所有无有效排除任务。 |
| Hub → Worker `code.context_scan` | 新参数 `{v:1,sessionId,projectId,cwd,scopeKey,agentId,workflowMode,workflowSkill,scanGeneration}`。`cwd` 仅走受信 Worker 连接，严禁记录或镜像到浏览器。成功 `{v:1,scopeKey,scanGeneration,summary:ContextScanSummary}`，结构化扫描失败 `{v:1,scopeKey,scanGeneration,failure:ContextFailure}`，RPC 断线/异常由 Hub 映射至固定值。Hub 限制并校验 JSON 128 KiB、文件 100、关系 120、原因条目 100，绝不采用旧 RPC 中回传绝对路径的 `cwd` 或 `files[].path`。 |
| Hub → Worker `code.run_turn` | 现有派发载荷增加 `contextExclusion?: ContextExclusionSnapshot`。直接发送、队列回补和生成的任务都经 `codeTurnContext.ts` 赋值。从 `code_messages` 持久行或待领取队列取已冻结集合，跨代际按原消息 ID 保留。|
| Worker → Hub `code.context.delivery` | `{v:1,sessionId,clientMsgId,runId,dispatchSeq,receiptStoreId,scopeKey,delivery,readEvidence}`。`delivery` 用 `ContextDeliveryDto` 的送达/阻断分支，`readEvidence` 最多 16 条 `{itemId,at,purpose:'injection'}`。沿现有派发身份校验当前节点、连接、收据存储、代际和消息 ID。Hub 对已排除集合比对完全匹配且与 `includedIds` 互斥。重复收据同代际幂等，未知送达状态不能回退已确认送达状态。 |
| Hub → 客户端 `code.context.changed` | `{sessionId,scopeKey,change:'scanned'\|'prefs'\|'delivery',clientMsgId?:string}`。只向账号及角色均匹配的主人发失效通知，UI 重拉对应当前范围，有范围变更以新结果替换。无扫描正文、目录和执行输入。 |

#### 排除必须落在实际装配和送达路径

1. 用固定 `WorkflowItemId` 给可选片段编号，工作流部件启用情况来自选定包、模式、技能及真实探测。`buildWorkflowWrappedPrompt` 将固定权限/零污染约束、主人原指令、可选入口摘录、指定技能说明、通用建议和各路径提示作为独立片段，从候选先删排除项再渲染。路径候选沿现有 `AGENTS.md`/项目基线，`CLAUDE.md` 若实际启用 NBot 路径提醒才会出现 NBot 行，与原生读取行分列。`off/native/none` 时显示没有 NBot 附加项。项目路径提示使用无链接同范围的只读探测，路径身份不确认时省略。移除技能同时移除其标题、替代摘要与自动转述指令，移除路径时不通过其他模板重新提示相同路径。现有用户原文、文件内容、权限门禁与外部原生配置始终保有各自作用。
2. 偏好改动在会话锁内递增 revision。发送与排队在同一会话锁内校验最新 revision、目录范围和 ID，冻结一次性和会话集合的并集来源。消息重放按既有 `clientMsgId` 读原快照，切换通道、网络重试、租约回补和 Worker 本地落队都携带同一快照。会话范围变更时，已有排队项阻断直至有证据能执行冻结的范围或取消后重提。会话偏好保留通用内置项；旧目录路径项保留选择标识且新发送必须在新范围明确确认其可执行性。新子会话使用自身会话偏好，既有子会话的自动运行、审阅、续跑也走同一装配入口，不能成为该会话绕过排除的路径。
3. `WorkerClient` 在进入 `runNativeTurn`/旧 `adapter.runTurn` 前统一构建并核验最终片段。逐条盘点 `runtime/workflowBundle.ts` 的替代文本生成、`workflow.preview_injection` 的实际拼接、`codexAppServerRuntime.ts` 的 `workflowBundleDir` 额外目录、后端 handoff 摘要/恢复重建以及各适配器隐式系统前导。运行时使用唯一已过滤的片段清单，阻断会重新暴露排除片段的 NBot 挂载、辅助入口或补写提示。「本次加载」以 context 契约的脱敏片段清单预览，既有项目级 `/code/workflow/injection-preview` 继续作为全局工作流编辑器预览且不参与任务发送与送达判定。已有项目显式接入生成的规则文件及外部助手既有对话/仓库读取作为外部原生来源如实展示。已启用运行通道若无法避免 NBot 再度转交排除项（包括不透明恢复走到同一任务的旧 NBot 注入），返回 `CONTEXT_EXCLUSION_UNSUPPORTED` 并且在接触外部助手之前阻断。无送达证据时不借通道回退重复发送。
4. Worker 在适配器确认接收本条任务时，从该适配器实际提交的输入与片段清单生成送达证据。`code.queue_ack`、预览、点击确认、领取队列、仅构建 prompt 和 UI 启动状态均不足以标记已执行。送达证据与可供重连补报的本地收据按相同派发代际持久化，只有 ID、枚举、时间和已过滤的片段证明，消息正文不进入收据。若通道能保障排除但送达结果不确定，保持 `unknown` 并沿已有收据对账补证，界面明确提示。全链验收通过替身适配器真实接收输入字节并核对，禁止把原文或拼装后的 prompt 当作常规日志。

## 6. 数据模型、迁移及上线顺序

### 6.1 `0050_chat_pdf_drafts.sql`

```sql
CREATE TABLE chat_pdf_drafts (
  id UUID PRIMARY KEY,
  conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  uploader_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  display_name VARCHAR(120) NOT NULL,
  state VARCHAR(16) NOT NULL CHECK (state IN
    ('uploading','reading','readable','no_text','unread','cancelled','bound')),
  size_bytes INTEGER NOT NULL DEFAULT 0 CHECK (size_bytes BETWEEN 0 AND 5000000),
  page_count SMALLINT CHECK (page_count BETWEEN 1 AND 50),
  truncated BOOLEAN NOT NULL DEFAULT FALSE,
  failure_code VARCHAR(32),
  text_ciphertext BYTEA,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  bound_message_id UUID UNIQUE REFERENCES chat_messages(id) ON DELETE CASCADE,
  CHECK ((state = 'readable') = (text_ciphertext IS NOT NULL)),
  CHECK ((state = 'bound') = (bound_message_id IS NOT NULL)),
  CHECK (expires_at <= created_at + INTERVAL '30 minutes'),
  CHECK (octet_length(display_name) <= 120)
);
CREATE INDEX idx_chat_pdf_expiry ON chat_pdf_drafts(expires_at,id);
CREATE INDEX idx_chat_pdf_scope ON chat_pdf_drafts(conversation_id,uploader_user_id);
ALTER TABLE chat_messages ADD COLUMN pdf_send_draft_id UUID;
CREATE UNIQUE INDEX uq_chat_pdf_bound ON chat_messages(pdf_send_draft_id)
  WHERE pdf_send_draft_id IS NOT NULL;
```

`pdf_send_draft_id` 是同一请求重放校验所需的不透明内部关联，草稿过期后可保留，外键只从临时记录指向消息，避免临时表的删除影响历史。`meta_json.pdf` 存 §5.2 卡片，其余老消息为空。清理过期行执行条件 `DELETE`，事务内校验条件保证相同草稿消费和清理不会互相穿透。

### 6.2 `0051_code_attention.sql`

```sql
CREATE TABLE code_attention_meta (
  singleton BOOLEAN PRIMARY KEY CHECK (singleton),
  forward_from TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
INSERT INTO code_attention_meta(singleton) VALUES (TRUE);
CREATE TABLE code_attention_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_session_id UUID NOT NULL REFERENCES code_sessions(id) ON DELETE CASCADE,
  kind VARCHAR(24) NOT NULL CHECK (kind IN
    ('approval','question','failed','disconnected','aborted','root_completed')),
  source_key VARCHAR(160) NOT NULL,
  source_id UUID,
  occurred_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  read_at TIMESTAMPTZ,
  ignored_at TIMESTAMPTZ,
  settled_at TIMESTAMPTZ,
  settled_reason VARCHAR(32),
  UNIQUE (owner_user_id,code_session_id,source_key),
  CHECK ((settled_at IS NULL) = (settled_reason IS NULL)),
  CHECK ((kind IN ('approval','question')) = (source_id IS NOT NULL))
);
CREATE INDEX idx_attention_active ON code_attention_events(owner_user_id,occurred_at DESC,id)
  WHERE settled_at IS NULL;
CREATE INDEX idx_attention_active_session ON code_attention_events(code_session_id,kind,occurred_at,id)
  WHERE settled_at IS NULL;
CREATE INDEX idx_attention_session ON code_attention_events(code_session_id);
CREATE TABLE code_attention_owner_state (
  owner_user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  quiet BOOLEAN NOT NULL DEFAULT FALSE,
  revision BIGINT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE code_sessions
  ADD COLUMN attention_archived_through_at TIMESTAMPTZ,
  ADD COLUMN attention_resolved_through_seq BIGINT,
  ADD COLUMN attention_resolved_through_at TIMESTAMPTZ;
```

来源只保存可信发生时间，不接受客户端或广播传递的时间作为展开窗锚点。`settled_reason` 枚举 `source_resolved | source_invalid | recovered | newer_success | archived | revoked | expired`。按账号产出读取版本，历史承接入口和失效版本策略见 §5.3。保留撤权跨度上的已结清状态。

### 6.3 `0052_code_context_cache.sql`

```sql
CREATE TABLE code_session_context_cache (
  code_session_id UUID PRIMARY KEY REFERENCES code_sessions(id) ON DELETE CASCADE,
  scope_key CHAR(64) NOT NULL,
  settings_key CHAR(64) NOT NULL,
  worker_node_id UUID NOT NULL REFERENCES worker_nodes(id) ON DELETE CASCADE,
  scan_generation BIGINT NOT NULL DEFAULT 0,
  last_scanned_at TIMESTAMPTZ,
  last_failure_code VARCHAR(32),
  last_attempt_at TIMESTAMPTZ,
  snapshot JSONB,
  read_evidence JSONB NOT NULL DEFAULT '{}'::jsonb,
  CHECK ((last_scanned_at IS NULL) = (snapshot IS NULL))
);
CREATE INDEX idx_context_worker ON code_session_context_cache(worker_node_id);
ALTER TABLE code_sessions ADD COLUMN context_session_exclusions JSONB;
ALTER TABLE code_sessions ADD COLUMN context_prefs_revision BIGINT;
ALTER TABLE code_messages ADD COLUMN context_exclusion_snapshot JSONB;
ALTER TABLE code_messages ADD COLUMN context_delivery JSONB;
ALTER TABLE code_send_queue ADD COLUMN context_exclusion_snapshot JSONB;
ALTER TABLE code_send_queue ADD COLUMN context_delivery JSONB;
```

`settings_key` 是选定助手、工作流模式、技能和包版本的指纹。刷新请求冻结 `(scope_key,settings_key,scan_generation,worker_node_id)`。覆盖快照须满足整组条件，且只更新对应范围。读证据可在尚无扫描快照时独立更新，以受限映射保存 `lastReadAt`、`purpose`，上限为文件及附加项预算。`context_session_exclusions` 是 ID 数组，`context_prefs_revision` 为 `NULL` 时按 0 处理。JSON 写入读出均经共享 schema 裁剪和校验。`context_delivery` 保存 §5.4 状态和内部派发代际关联，客户端只拿 DTO。依赖已有队列的会话/客户端消息 ID 约束和 `0049` 的派发槽索引，不重复建索引。

### 6.4 兼容与历史承接

- `apps/server/drizzle/` 沿文件名按 `0050 → 0051 → 0052 → 0053（恢复请求身份） → 0054（收件箱分组与 PDF 决议）` 增量应用并登记 `_nbot_migrations`。已有迁移文件保留原样。只加表、普通或部分索引及可空列，同步 Drizzle schema，PostgreSQL 16 和 PGlite 共用。各数据库实跑空库、`0049`、`0052`、`0053` 与 `0054` 升级，重复应用为空。已有业务行无需重写。
- M1 无历史回填。启动清理需独立于模型服务成功启动。M2 首轮以 §5.3 对账。M3 首次打开可空，旧消息与旧队列无选择时走旧行为，仍从首次真实扫描和首次真实送达保存证据。对已存在的无快照队列项不事后套会话当下的新偏好。
- 服务端和 Web/桌面/安卓先能读空字段与收到未知事件时安全忽略，再启用新入口。旧 Worker 按能力声明保护涉及排除的运行；同一个安装升级重连后从现有收据重读。新 Worker 收到旧帧可保留老行为，故有排除要求的任务不能交给旧 Hub 派发。
- 恢复请求身份兼容。`backup_runs` 新增三列均可空，升级前记录和旧客户端新建的恢复记录保持为空，不猜测、不回填。新客户端先读 `GET /api/v1/backups/runs` 的 `restoreRequestVersion: 1`，旧服务端没有该字段时沿用旧提交和最近记录，不调用新查询。新服务端对未带凭证的旧客户端继续接受，沿用旧响应和列表。旧版服务端忽略新增列和部分索引，可继续启动。请求身份列随被排除的 `backup_runs` 保留，既不随归档导入，也不被恢复替换。
- `0053` 只扩展保留的 `backup_runs`，迁移在 Hub 启动并进入任何恢复前完成。恢复旧归档时，恢复事务不得在维护期间对这张保留表重新执行 DDL，只补齐业务迁移并登记已满足的保留表迁移，使按请求凭证的查询不等待表结构锁。

#### `0053` 增量结构与恢复请求身份

| 对象 | 字段和约束 | 用途 |
| --- | --- | --- |
| `backup_runs` | `request_id UUID DEFAULT NULL` | 客户端发出恢复请求前生成的请求凭证，只作精确选择和绑定，不单独授予权限。 |
| `backup_runs` | `request_owner_id UUID DEFAULT NULL` | 服务端接纳时从当前主人令牌主体写入，不接收请求体中的主人字段。不建到 `users` 的外键，避免恢复旧用户表时改写或阻断历史绑定。 |
| `backup_runs` | `request_owner_token_version INTEGER DEFAULT NULL` | 接纳时的主人令牌版本，非空时为正整数。维护期间与已签名令牌的 `tv` 核对，不读取可能正在替换的业务表。 |
| `backup_runs` 约束与索引 | 三列必须全空或全非空，非空时 `trigger_type = 'restore'`。建唯一部分索引 `(request_owner_id, request_id) WHERE request_id IS NOT NULL`。 | 同一主人的同一凭证至多绑定一条真实恢复审计记录，精确查询走该索引，不扫描最近记录。 |

- 旧行和旧客户端写入的三列为空，表示没有可用于精确核对的请求身份。`backup_runs.id` 继续作为服务端内部审计 UUID，接纳后不改写、不重分配。请求凭证与审计 UUID 一一绑定，但客户端不能拿审计 UUID 反证某次请求属于自己。
- 恢复成功时，同一审计行随业务数据一起转为成功。恢复未提交时，同一行转为失败。提交回执不明时保留待核验标记，直到独立核验确认。请求凭证、主人 ID 和令牌版本不随这些状态变化。
- 这三列只用于服务端绑定与权限核对，不加入既有 `BackupRunDto` 或最近记录响应。

#### `0054` 增量结构与归档口径

| 对象 | 字段和约束 | 恢复来源 |
| --- | --- | --- |
| `code_attention_group_cache_meta` | `owner_user_id UUID` 为主键，外键到 `code_attention_owner_state`，删除时级联。`source_revision BIGINT`、`generation BIGINT`、`dirty BOOLEAN`、`recent_unread_count BIGINT` 非空。`valid_until TIMESTAMPTZ` 可空，无有效近期动态时为空。 | 已提交源事件、账号状态与当前可见性。版本与最早到期时点按 §5.3 生成。 |
| `code_attention_recent_groups` | `(owner_user_id,anchor_id)` 主键，两个 ID 均为 UUID。`owner_user_id` 外键到整理状态表，删除时级联。`code_session_id UUID`、`kind VARCHAR(24)`、`first_at`、`last_at`（均为 `TIMESTAMPTZ`）、`source_count`、`unread_count`（均为 `BIGINT`）和 `generation BIGINT` 非空。`kind` 只允许四种近期动态，`first_at <= last_at`，`0 <= unread_count <= source_count` 且 `source_count > 0`。 | 每次重建从首条来源取锚，最早到期可由组首时间推得。源事件或会话的可见性由读时连接和事务失效保证，组表不持有指向会话或事件的外键写锁。 |
| `chat_pdf_drafts` 新列 | `attempt_id UUID DEFAULT NULL` 和 `publication_sealed BOOLEAN DEFAULT NULL`，均可空，无批量回填。双空表示旧写法；第 4 步的每次新上传写唯一尝试 UUID 和初始 `false`，只由本次成功决议改为 `true`。字段仅供内部读写门禁。 | 临时草稿数据全部排除。第 3 步仅预留两列，旧代码能继续按双空行工作。 |

- 分组表建 `(owner_user_id,last_at DESC,anchor_id DESC)`、`(owner_user_id,code_session_id,last_at DESC,anchor_id DESC)` 和 `(owner_user_id,code_session_id,kind,first_at,anchor_id)` 索引。源事件建 `(owner_user_id,code_session_id,kind,occurred_at,id)` 部分索引，谓词为四种动态且未结清、未忽略。最早到期、待办、已忽略优先复用活动事件索引。以 §7 的执行计划验证顺序和谓词匹配，必要的索引补齐与该增量同批落地。
- 原生 `pg_dump` 保留两张派生表的定义，排除其数据行，并继续排除 PDF 草稿行及 `backup_configs`、`backup_runs`。逻辑备份的权威表白名单同样跳过派生表和 PDF 草稿，保留 `code_attention_events`、`code_attention_owner_state`、`code_attention_meta` 和 `code_session_context_cache`，含读态、忽略、免打扰、启用时间、扫描成功记录及时点与送达读证据。
- 发布单元为 `0054`、相应 schema、备份读写兼容及分组读写。第 4 步消费 PDF 决议列。切片规划按 §7 保留真库、故障验收与历史夹具，文件边界调整时以能安全启动、备份和恢复的完整单元为准。

### 6.5 使用和回滚

未来发布先完成加密备份与分版本验证，云端 Hub 和 Web 静态包按 ARM64 版本整体发布。桌面安装包、安卓 APK 沿现有方式覆盖更新。出现需回退的问题时，先暂停 Code 派发、对账所有处于发送/执行确认中的排除任务并等待明确终态。仍带排除要求的队列任务或设置保存在新库，由支持新约定的 Hub 保持闭锁。若旧 Hub 无法提供同等保护，则对旧 Hub 下的 Code 执行保持禁用，直至重新升级，或主人按明确操作取消待派发项并移除排除要求。之后允许回退云端包与客户端包，不改授权目录。应用回退保留新增表、列、索引和历史记录，并在旧 Hub 接收请求前暂停 PDF、排空在途任务和清理临时草稿，已发送消息的卡片继续保留。`0053` 只加可空请求身份列和部分索引，旧 Hub 可继续启动并忽略这些字段。新客户端读不到恢复请求能力字段时退回旧提交和最近记录。已有待查凭证在旧 Hub 回退期间保留为未知，不删除，不自动重发，重新升级后再精确查询。再次升级先核验未结清恢复请求，再对账并重建分组，随后开放业务。含 `0053` 及以上版本的归档使用认识该迁移的 Hub 恢复，旧包回退从保留的库结构启动。

### 6.6 R2-11 · 备份预检、恢复顺序与结果核验

#### 恢复请求身份、接纳与重查

1. **客户端凭证。** 新客户端在主人确认恢复后、发出请求前，从安全随机源生成 UUID 作为 `requestId`，与 `objectKey` 一起先保存在本设备待查记录，再提交。该值在同一次逻辑恢复内保持不变，不能由时间、文件名、摘要、服务端审计 UUID 或最近记录推导。客户端不自动重发恢复，本地仍有未确认请求时不自动生成新的恢复请求。主人明确再次提交同一未知请求时继续使用原值，服务端保证至多接纳并执行一次。收到明确未接纳的竞争结果后该凭证退役，新的恢复尝试必须生成新值。查询不绑定设备或登录会话，任何持有有效主人登录态并知道同一凭证的主人设备都可查。其他设备不能因为最近记录里出现一条恢复就把它认领成本次。
2. **共享契约。** `packages/shared/src/backup.ts` 给 `BackupRestoreReqSchema` 增加可选的 `requestId` UUID，给新客户端继续要求必填，旧客户端可以省略。请求体不信任 `runId` 或主人字段，服务端只采用登录态与新建审计行。新增 `RestoreRequestStatusReqSchema`，只含必填 `requestId`。新增 `RestoreRequestState = 'accepted_running' | 'confirmed_success' | 'confirmed_not_committed' | 'pending_verification'` 和 `RestoreRequestStatusDto = { requestId, state, run: BackupRunDto }`。`state` 是精确核对的主字段，`run` 保留既有三态 DTO，待核验时 `run.status` 仍投影为 `running`。`packages/shared/src/common.ts` 的 `ErrorCode` 增加 `RESTORE_REQUEST_BOUND`。`GET /api/v1/backups/runs` 保留原字段和最近二十条限制，增加 `restoreRequestVersion: 1` 供客户端判断服务端是否支持精确核对。该版本字段不改变原列表含义，列表不能替代精确查询。
3. **接纳与原子绑定。** 服务端完成登录、主人角色和请求体校验后，先按当前主人和 `requestId` 查已有绑定，再判断恢复门与竞争。没有绑定时，在一个短事务里新建 `backup_runs` 行，并把 `requestId`、令牌主体 `sub` 和令牌版本 `tv` 一次写入同一行。插入提交是唯一接纳点。之后才下载、校验、进入维护和执行恢复事务。前置拒绝或任务争用不写绑定。接纳沿用现行单 Hub 的恢复单飞门串行，重启先核对绑定中的未结恢复再开放接纳。唯一部分索引保证同一主人同一凭证至多对应一条真实审计记录。不同凭证遇到正在执行的恢复时返回原有 `409 CONFLICT`，不写行，也不改写正在执行的记录。相同凭证再次提交返回 `409 RESTORE_REQUEST_BOUND` 和固定提示「这次恢复请求已经登记，请查询结果，不会重复执行」，不执行第二次恢复。相同凭证携带不同 `objectKey` 时同样拒绝。请求凭证、主人 ID 和令牌版本在接纳后不再改写。
4. **精确查询与权限。** 新增查询 `POST /api/v1/backups/restore/status`，不创建恢复，也不启动第二次还原，只在待核验时触发既有复核。请求体为 `{ requestId }`，响应使用 `Cache-Control: no-store`。使用请求体承载凭证，避免 UUID 进入 URL 和访问日志。查询只按当前主人的 `(request_owner_id, request_id)` 等值读取一条绑定记录，不扫描列表，不按时间、对象键、摘要或 UUID 相邻关系寻找“最像”的记录，不受最近二十条限制。服务端返回 `200 { request }`，没有当前主人的精确绑定时统一返回 `404 NOT_FOUND` 和固定提示「没有查到这次请求的恢复记录」。查询本身因审计存储或控制连接不可用而无法完成时返回 `503 INTERNAL_ERROR`，不能折算成 `404`。无令牌、签名错误或过期返回 `401 UNAUTHORIZED`，账号停用或移除沿用现有 `401 AUTH_REVOKED`，有效家人令牌返回 `403 FORBIDDEN`，格式错误返回 `400 VALIDATION_ERROR`。主人令牌的 `sub` 或 `tv` 与绑定不匹配时也按未绑定返回 `404 NOT_FOUND`。家人、其他主人和从未绑定的凭证都拿不到审计 UUID、对象键、时间或存在性。维护期间允许该查询和 `GET /api/v1/backups/runs`。新查询加入维护放行清单并在路由内完成鉴权，维护期间也按 `401`、`403`、`404` 返回，不因维护门本身变成 `503`。维护期间只验签并核对 `role = owner`、`sub` 和 `tv` 与接纳时的绑定，不读取可能正在替换的业务表。这是维护期间不读业务表的代价，返回内容限于本次恢复状态摘要，维护结束后按当前账号状态重新鉴权。维护期间业务写入已暂停，令牌版本不会经应用入口变化。正在执行的恢复只返回 `accepted_running`，查询不启动第二套核验或恢复。只有待核验状态才按原审计 UUID 复核。维护结束后恢复正常主人守卫，实时核对账号状态和当前令牌版本。
5. **状态只按证据投影。** `accepted_running` 对应已绑定且当前恢复仍持有执行权。正在执行时，行内已写入的提交核验标记不提前显示成待核验。`confirmed_success` 对应状态为 `success` 且提交与迁移证据已确认。`confirmed_not_committed` 对应已确认校验失败、写入前失败或已确认回滚，原数据保留。`pending_verification` 只在当前进程已不再持有执行权、待核验标记仍在或核验超期、控制连接不可用时出现，界面保持「正在确认恢复结果」和业务门关闭。服务端状态枚举只含这四态。`not_accepted`、`competition` 和 `unknown` 是客户端根据明确拒绝响应或缺少证据形成的本地状态，不写回审计行。`not_accepted` 只由服务端明确拒绝接纳的响应产生，`409 CONFLICT` 还要单独显示为竞争导致本次未开始。超时、断线或查询返回 404 都只表示没有关联证据，客户端显示未知并保留重查入口，不能显示成未接纳或未发送。尚未到达服务端的请求没有绑定记录，任何设备都不能证明它以后不会迟到。迟到响应只作提示，应用仍须按原凭证查询当前记录。不同设备的恢复结果、同名文件、相近时间和服务端 UUID 都不能补成关联证据。
6. **重启与核对。** 请求绑定列随被排除的 `backup_runs` 保留，不随归档导入，也不被恢复替换。进入恢复事务前必须先把待核验标记写入同一行，保证没有标记的 `running` 行尚未开始替换事务。启动先处理已有待核验标记。对已绑定但仍为 `running` 且没有标记的行，取得恢复独占锁并确认没有活跃事务后，把同一行确认成 `failed`，表示上次进程在写入前中断。取不到锁或证据不足时保留 `pending_verification`，继续关闭业务门。该过程不新建审计行，不改写请求凭证。查询和重启都只能让同一条绑定记录在已证实的终态间收敛，不能让未知状态自动变成成功或失败。
7. **响应与事件。** 带 `requestId` 的 `POST /api/v1/backups/restore` 在明确成功时返回 `200 { requestId, run }`，旧客户端仍可读取 `run`。明确 `422`、`500` 或 `503` 表示服务端已处理到相应阶段，客户端仍以精确查询的持久记录为准。`409 CONFLICT` 不绑定本次凭证，`409 RESTORE_REQUEST_BOUND` 要求转精确查询。客户端只把能对应到本地同一待查请求的迟到响应视为提示，无法对应的响应直接丢弃。没有新增 WebSocket 帧或广播。维护会关闭旧连接，客户端在页面重载、重连和回到前台时用本地保存的凭证重查。非主人响应、未知查询、错误正文、实时帧和广播都不出现请求凭证或审计 UUID。主人查询自己的记录时可看到既有 `BackupRunDto.id`，该 UUID 仍不用于客户端证明归属。服务端日志不记录客户端请求凭证和原始请求体。

| 情形 | HTTP 与错误码 | 绑定和客户端处理 |
| --- | --- | --- |
| 无令牌、签名错误或过期 | `401 UNAUTHORIZED` | 没有绑定证据，重新登录，不查询或重发恢复。 |
| 账号停用或移除 | `401 AUTH_REVOKED` | 沿用现有登录态失效处理，不读取恢复记录。 |
| 有效家人令牌 | `403 FORBIDDEN` | 无权访问，不返回对象键、时间或 UUID。 |
| 请求体或凭证格式错误 | `400 VALIDATION_ERROR` | 未接纳，修正输入，不生成恢复记录。 |
| 另一恢复正在执行 | `409 CONFLICT` | 本次凭证不绑定，界面明确本次未开始，不借用对方结果。 |
| 同一凭证已经绑定 | `409 RESTORE_REQUEST_BOUND` | 原绑定不变，转精确查询，不执行第二次恢复。 |
| 当前主人没有精确绑定 | `404 NOT_FOUND` | 查询无证据，显示未知并保留重查，不显示未接纳。 |
| 查询无法读取审计记录 | `503 INTERNAL_ERROR` | 保留未知或待核验，稍后重查，不能折算成未接纳。 |
| 接纳前后无法仅凭状态码判断的执行失败 | `500 INTERNAL_ERROR` | 按原凭证查询，查不到仍为未知，不能仅凭状态码判断是否已绑定。 |
| 已接纳后校验失败或确认未提交 | `422 VALIDATION_ERROR` 或已绑定的 `500 INTERNAL_ERROR` | 精确查询得到 `confirmed_not_committed`，原数据保留。 |
| 已接纳但结果待核验 | `503 INTERNAL_ERROR` | 精确查询得到 `pending_verification`，业务门继续关闭。 |

#### 入口、维护与预检

1. 保留主人 `POST /api/v1/backups/restore` 和 `confirmed: true`。新客户端按本节携带 `requestId`，明确成功返回 `200 {requestId, run}`，旧客户端不带凭证时仍返回 `200 {run}`。`GET /api/v1/backups/runs` 继续只供最近记录和失败告警，恢复任务争用返回 `409 CONFLICT`，相同凭证重复提交返回 `409 RESTORE_REQUEST_BOUND`。已确认的校验失败返回 `422`，事务确认未提交的执行失败沿既有 `500`，结果待核验时返回 `503` 与固定中文提示。断线、超时、重启或迟到响应后，客户端只按原凭证精确查询。接纳时先写入请求绑定和 `backup_runs` 行，随后下载沿网络截止读取，对照已有 SHA-256，验证 `NBOTBK01` 魔数和 AES-256-GCM 标签，验证完成后才解包并交给归档工具。外层加密和 `pg_custom`、`nbot_logical_v1` 格式沿用。原生压缩归档按解码后的二进制字节保留导出端 256 MiB 上限，外层按该归档的 Base64、JSON 及 gzip 封装上界留空间。下载、解包和解码以有界缓冲或私有加密暂存承接，避免全量展开 SQL 驻留。旧逻辑备份沿自己的来源表格式与范围读取。
2. 沿用镜像中的 PostgreSQL 16 `pg_restore`，固定参数、无 shell、无数据库密码参数。用 `--list` 验证目录（4 MiB、至多 30 秒）和必需表，以只读 `_nbot_migrations` 的表数据预检得到连续、唯一的本地迁移文件名单前缀。迁移元数据预算按本地文件数与登记列宽计算。`0050` 核对 PDF 表，`0051` 核对三张权威收件箱表，`0052` 核对扫描表。`0053` 属于保留的 `backup_runs` 基础设施，由当前 Hub 确认请求身份列和索引已就绪，归档不携带这张表及绑定数据。归档若已登记 `0054`，核对两张派生表，旧归档由事务内迁移补齐。PDF 新列在事务内核对。校验目录的对象、模式及本地支持范围，保持备份配置、审计表及其附属对象排除。格式、认证、目录和版本不符返回原校验失败类别，业务数据未进入替换流程。
3. 预检通过后关闭当前部署的业务接纳，暂停 HTTP 业务请求、实时入口与后台写任务，排空正在使用数据库的业务事务和在途 PDF 资料，旧运行的迟到帧不得带入恢复后的数据库。应用的普通连接只负责正常业务。恢复从同一数据库配置新建独立 `pg.Client`，取得数据库级会话独占锁，覆盖恢复及其退出，数据库内的修复和迁移脚本执行全部绑定该连接。健康检查、`GET /api/v1/backups/runs` 和按原凭证的 `POST /api/v1/backups/restore/status` 可用于等待期间核验。精确查询只访问保留的恢复审计记录，不连接业务表，不等待业务表锁。现行是单 Hub 部署，锁还用于重启后的结果核验。再启动时先检查待核验标记和已绑定但仍在运行的恢复记录并核验，再运行启动迁移、首轮对账和后台调度。

#### 有界执行与同一事务的写入顺序

1. 一次 `BEGIN` 后，从原 `backup_runs` 锁定本次审计 UUID，读取替换前的收件箱账号版本。请求凭证、主人 ID 和令牌版本三列保持接纳时的值，不参与业务数据替换。原生分支在事务内按依赖逆序精确处理兼容清单。先清 `code_attention_recent_groups`、`code_attention_group_cache_meta`，再处理现有 PDF 草稿、收件箱、扫描表等已核准的依赖。通过 `pg_restore --clean --if-exists --no-owner --no-acl --file=-` 流入归档内容，从已核对的目录中筛掉上述两张派生表和草稿表的 `TABLE DATA` 项，保留表定义，禁止泛化 `CASCADE`。逻辑分支在同一写入边界先清派生行及 PDF 草稿，再按既有外键顺序替换权威表数据，旧版缺收件箱元数据时事务内补默认行。PostgreSQL 的两种格式都用专用恢复连接，PGlite 的逻辑分支复用其单引擎事务。
2. 原生 SQL 用增量词法分析区分普通、转义字符串、引用标识符、行注释、嵌套块注释及 dollar quote，保留 UTF-8 分块状态，识别顶层语句边界。只处理 `pg_restore` 固定且配对的 `\restrict`、`\unrestrict` 控制行，拒绝其他客户端命令、归档自行提交、外部程序 COPY 和超出受支持归档语法的输入。归档超时设置由恢复执行器接管，必要的 `row_security`、`search_path` 等按事务内设置处理。事务中的普通 SQL、迁移 SQL 和 COPY 串行执行。诸如 `setval` 的操作只允许针对本事务重新创建的序列，受保留对象不得受其影响。
3. 仅在完整顶层 `COPY ... FROM stdin` 后进入 COPY 数据状态。按字节识别行首精确结束行 `\.`（兼容 CRLF），保留转义后相似内容以及超长数据行。通过锁定版本的纯 JavaScript `pg-copy-streams` 向同一连接写入，`pipeline` 贯通子进程和数据库并逐级回压，默认按 64 KiB 量级限制各段缓冲。未处理的行和 COPY 全块不积存在内存。COPY 结束须确认数据库响应，全部语句和归档输出结束还须等子进程正常退出。提前断流、异步错误、畸形结束或非零退出均走失败收口。
4. 普通 SQL 不超过 1 MiB 时可直接交给驱动。超过该内存阈值时将单条指令写到私有加密暂存，词法识别结束后以准确 UTF-8 字节数声明 PostgreSQL simple-query 帧长度（四字节长度字段、语句及尾部零字节），由专用 Client 的串行查询适配器在同一物理连接上按块回压发送，等待 `ReadyForQuery` 和实际执行结果后再继续。容量按 PostgreSQL 16 接受的单条协议消息边界及可用临时空间控制，1 MiB 只决定何时暂存。临时空间不足按可重试恢复失败处理，临时文件限权限且在完成、失败及重启清理，临时密钥只在进程内。已有 `pg` 实现、TLS、COPY 与大语句的连接切换需锁定依赖并实证。
5. 回放后在同一事务核对实际 `_nbot_migrations` 与预检名单完全一致，将 `search_path` 显式切回 `public`，调用 `applyPendingMigrationsInTx` 补齐缺项，再校验完整清单、表、列和约束。旧原生归档按实际缺项补齐业务迁移 `0050` 至 `0054`。`0053` 的保留审计表结构在当前 Hub 启动时已就绪，恢复事务只登记其已满足状态，不在维护期间对 `backup_runs` 执行结构锁。两种格式均忽略任何派生数据行，包括旧应用回退后生成的 `0054` 归档。清理/标脏分组，按 §5.3 先对账权威事件，再重建分组与到期时点。恢复账号版本至少推进到替换前与归档的较大版本再加一，保证旧游标作废。完成这些检查才把本次 `backup_runs` 更新为成功并与数据一起 `COMMIT`，请求绑定三列保持原值。应用在确认结果、销毁恢复连接并结束清理后开放，由主人端重新校验权限及获取清单。

#### 截止、失败与提交回执丢失

- 从恢复接纳起用单调钟计总期限，覆盖校验、等待维护、数据库连接、全量回放、COPY、事务内迁移、重建及提交。默认 10 分钟，最后保留 5 秒清理与 10 秒核验，工作截止为 9 分 45 秒。遇到经确认的慢速或大型库，允许通过 Hub 启动配置调长有限预算，每次接纳时固定该值，按 §7 实测校准。锁等待单次最多 5 秒且受剩余预算约束。各阶段用剩余时间设事务内 `statement_timeout` 和 `lock_timeout`，过滤归档的同名及空闲事务超时设置，提交使用 `synchronous_commit=on`。活跃 COPY 期间的超时由已设数据库时限和外层单调钟共同执行。维护锁、数据库锁和临时空间不足都有安全退出。
- 在提交前发生失败或有效取消时，停止送入子进程和 COPY，限时中止、销毁流并回收子进程，尝试取消数据库当前工作和 `ROLLBACK`，随后 `client.end()`。超出清理期限则断开并销毁专用传输，等待数据库确认旧事务退出。恢复过程中已暂停的临时读取可能中断，所有业务表、草稿行、迁移和整理结果以恢复事务是否提交为准。销毁恢复连接后，共享池里原会话的超时、行权限和搜索路径仍由原应用控制。
- 复用恢复审计行作为提交凭证。事务前在该 UUID 的 `running` 行保存已验证的长度、摘要及内部待核验标记，事务内才把同一行转为 `success`。标记沿用审计文本字段，原状态枚举和响应结构继续适用。明确收到成功提交响应可直接确认。发出 `COMMIT` 后超时、断线或关机，或无法确认回滚时，用独立、限时控制连接等同一数据库独占锁释放，再按 UUID 核对审计行、摘要和迁移清单。对应 `success` 且一致时确认已保存。锁已取得且同一行仍为 `running` 时确认原事务未提交，再记 `failed` 并开放业务。PGlite 由独占引擎在事务结束后复查，持久库重启时重开后核验同一凭证。确证后才清除待核验标记。若证据缺失或核验超期，保留审计行的原始状态供继续核验，按原请求凭证查询只显示「正在确认恢复结果」，业务门继续关闭。启动或精确查询时可再次核验，核验期间禁止重新执行替换。关闭专用连接、锁释放、回滚确认及维护门状态均须可观察。
- 对外状态只由接纳绑定和已确认证据决定。同一审计行的成功、确认未提交和待核验分别投影为 `confirmed_success`、`confirmed_not_committed` 和 `pending_verification`。查询没有精确绑定只说明当前没有接纳证据，不能据此判定请求未发送或未接纳。不同凭证的 `409`、另一设备的恢复、同名对象、相近时间、相同摘要或最近二十条中的记录都不能补成本次关联。超时后的迟到响应只作提示，客户端仍按原凭证重查。重复提交同一凭证不产生新审计行，也不再次执行恢复。
- 输出只保留阶段、受控错误码、耗时、受限计数和不含内容的关联 UUID。子进程错误流持续抽走，最多保留 2 KiB 供脱敏归类，原串、SQL、COPY、密文解包内容、连接凭据与远端签名均不输出。客户端请求凭证不进入日志、广播或非主人响应，既有审计 UUID 只用于服务端诊断和主人自己的记录。保留现有异地加密、主人权限及 ARM64 部署边界，使用已部署 PostgreSQL 客户端和纯 JavaScript 驱动。

## 7. 测试观察点与验收矩阵

以下为阶段 4/5 的实施与审查观察点。浏览器原型用于确认操作、视觉和中文反馈。集成测试用真实 Fastify、成员/主人登录态、Drizzle 迁移后的 PGlite（数据库内嵌运行版本），并在 PostgreSQL 16 做迁移和关键事务复验。模型或编程助手可用有请求捕获的替身，HTTP、数据库、客户端实时通道和 Worker 注册与归属须走真实链路。启动 Worker 后待注册完成再建立其项目和会话，测试状态目录用独立 `NBOT_HOME`。业务标准锚定 `01` §6 对应条目。

| 黄金样例 | 后端集成及实证 | 前端测试 |
| --- | --- | --- |
| M1-A · §6.1.1 | 家人登录单聊，真实 3 页《春游通知.pdf》落可读草稿，发问后实际替身模型输入包含东门及 08:40，攻击字样在低信任资料段，无工具派发或他人私聊读取。查消息只有卡片、草稿密文清空和上传原件已释放。 | 选文件、上传进度、读取、可读、发问及回答，卡片显示来源。切换消息不带旧附件。 |
| M1-B · §6.1.2 | 主人和家人真实成员连接，在家庭群 A 点名一家人可见助手发《周六安排.pdf》，只有授权助手收到含晚饭 18:30 的资料，未点名及仅主人可见助手零调用。两端接同一卡片，协作后资料释放。加 B/C 授权编排与取消验证。 | 上传前告知模型用途及群可见范围，点名发出，两成员收到匹配卡片。 |
| M1-C · §6.1.3 | 家人甲草稿由乙同群和甲跨群分别读/提交，均 403、无区分存在性，不写消息/模型零调用，回原群可发。覆盖成员撤销期间与双击竞态。 | 无权提示，草稿文字仍在，可切回原群继续，客户端无附件名或状态漏出。 |
| M2-A · §6.2.1 | 同一审批 Worker 上报两次与一条提问，查库各一行。真实主人三连接和持久标读。双端决议一胜，提问回答后计数归零。重连、服务重启、旧源重放读态/结清不回退。 | 打开铃铛不标读，打开会话后跨端同步，已读待办仍在，手机批准后桌面只剩提问。回答后为空。 |
| M2-B · §6.2.2 | 按 09:00、09:06、另一会话 09:07 写独立真实运行，再加窗外 09:11 验证非滑动锚点。查折叠源条数和未读计数，忽略仍落库，真实恢复成功仅结清对应旧行。补恢复失败不结清、取消归档与迟到旧帧/重启不复活。 | 展开第一组两条、忽略其中一条、手机前台同步、已忽略可见、撤销可恢复。恢复前后保持另一组。免打扰保留待办。 |
| M2-C · §6.2.3 | 家人持真 token 调列表、数量、分组及状态写接口均拒绝，实时连接零 `code.attention.*` 帧；主人 DB 状态和版本不变。 | 家人无入口，无计数，直接打开拒绝页面无旧快照残留。 |
| M3-A · §6.3.1 | 真 Worker 对隔离目录扫描，检查提交前重复、日志保留可能冲突、项目覆盖 NBot，所有 RPC/DB 仅脱敏摘要。换设备、重启、离线与根目录变化验证缓存键及独立三时点，失败不更新上次成功，查看缓存不更新实读。 | 正常关系和范围说明，扫描中、上次结果、离线和暂无状态准确，成功后才变新时间。 |
| M3-B · §6.3.2 | 真实队列保存一次技能和会话路径两项。两条派发经原生/旧适配器记录最终输入、无替代提示；下一条恢复技能仍排路径，其他会话不变。续跑和重试按冻结集合，老 Worker 和不安全回退挡在执行前。确认真实送达才写 `context_delivery`，仓库文件字节未变。 | 入队后一次勾选重置，会话勾选持续。待发、阻断、已送达显示区分，切换到其他会话不带该偏好。 |
| M3-C · §6.3.3 | `CLAUDE.md` 原生行及真实 NBot 路径提示分开。禁止原生行 ID 提交，家人读/扫/设置/发送全拒。外部助手可能自行读取的行为不冒充实读或排除证据。 | 原生行无选择开关，保留原文提示。可单独排 NBot 路径提醒，家人直接访问提示无权。 |

补充边界用例按模块覆盖以下观察点。

- M1 测 5,000,000/5,000,001 字节、50/51 页、16,000/16,001 UTF-8 字节和跨多字节字符的截断。覆盖扫描件、加密、损坏、10 秒可中止、上传中断、进程重启清理、草稿 30 分钟与群协作失败。ARM64 在目标构建中实跑同一个本地/远程文本解析器，保留现有远程地址、重定向、体积约束的回归测试。Tauri 与安卓实机验文件选择体验。
- M2 覆盖 7 天边界、前台同步五秒、收件箱可见性变更、待办与未读计数差异及忽略撤销，区分子任务完成和根任务完成。篡改提前猜测的来源 ID 时原审批无变化。检查启动对账与实时事务并发、断线关闭、项目撤权和永久删除级联。
- M3 覆盖 Windows junction、外部软链、嵌套同名路径、不同助手适用、缓存范围切换、刷新乱序、过预算和文件时钟异常。脱敏检查真实响应、落库、实时帧和日志。实际收到的提示在所有允许通道均检查，无法证明安全送达的通道执行次数为零。
- 验收命令沿用项目基线的 `npm run typecheck`、`npm run lint`、`npm test`、`npm run build`，并运行迁移、权限/真实 WS、真实派发、ARM64 PDF 文本提取的定向集成命令。阶段 2 可验证文档、SQL 草案与原型行为，业务落库和实际运行证据由阶段 4/5 产出。

#### 批次 2 回修验收补充

| 样例 | 真链路与证据 |
| --- | --- |
| R2-11 大归档与长指令（C-B04） | PostgreSQL 16.13 用真实 Hub 从数据库导出、加密并存到测试目标，再从原恢复入口读回。样例的压缩原生归档在 256 MiB 内、解开后 COPY 数据实际超过 256 MiB。核对行数与稳定摘要、完整版本及 Hub/子进程峰值 RSS，分别记录输入暂存和回放阶段，随 COPY 展开增长时回放缓冲保持有界。再用实际超过内存阈值的合法普通语句验证暂存、协议长度、回压及 TLS。测试引号、注释、dollar quote 中的假 COPY、长数据行、跨块 UTF-8、转义结束行、多条普通语句和缺失终止行。 |
| R2-11 中断与连接隔离（C-I01） | 用真库持锁制造等待，分别注入 COPY 中途断流、子进程非零退出、迁移/分组重建失败、取消、回滚回执丢失和连接故障。核对原表数据、关键序列、约束、旧草稿行和迁移登记一起保全，确认退出、暂存清理与锁释放。成功及上述失败都比较恢复前后同一个池内 backend PID 的 `statement_timeout`、`lock_timeout`、`row_security` 和 `search_path` 原值，另记录恢复使用的不同 PID。 |
| R2-11 提交结果核验 | 真库分别拦截 `COMMIT` 发送前、服务端已提交但客户端未收到回执、回滚确认前及控制连接不可用；观察 `backup_runs`、维护门、当前库摘要与权限入口。验证成功/未提交/仍待核验三态、同一请求凭证绑定不变、占用释放、重启后由持久标记续查及重复恢复请求被挡住。控制连接恢复后只对账原 UUID，检查未重复还原。 |
| R2-11 请求身份、断线与竞争 | 用真 Fastify、真库、主人与家人真令牌和真实 HTTP 客户端，在接纳前、接纳后下载或校验、维护运行、提交成功、确认未提交、待核验与控制连接不可用时分别断开或超时。核对同一条 `backup_runs` 的审计 UUID、`requestId`、主人 ID、令牌版本和唯一部分索引。按凭证精确查询依次得到 `accepted_running`、`confirmed_success`、`confirmed_not_committed` 或 `pending_verification`，且不受最近二十条影响。另一设备用不同凭证恢复同一 `objectKey` 时，`409 CONFLICT` 不绑定本次，也不返回对方记录。同一凭证并发或重复提交只保留一行且只还原一次，返回 `409 RESTORE_REQUEST_BOUND`，不同 `objectKey` 复用被拒绝。服务重启、页面重载、重连和迟到响应后只重查原凭证，不自动重发。查询无绑定时界面保持未知，不能显示未接纳。核对 `401 UNAUTHORIZED`、`403 FORBIDDEN`、`400 VALIDATION_ERROR`、`404 NOT_FOUND` 的边界和错误正文无 UUID，维护期间精确查询成功而业务请求 503，家人实时连接零恢复帧。旧客户端不带凭证、旧空绑定行和旧 Hub 回退仍工作。恢复成功、未提交和待核验三态后分别复核 `01` §6.1 M1-A/C、§6.2 M2-A/B/C、§6.3 M3-A/B/C 的历史卡片、草稿门禁、收件箱跨端和规则证据，确认没有把另一设备的恢复结果套到本次。 |
| R2-11/12 迁移与备份兼容（E-B04、E-I01） | PostgreSQL 16.13 覆盖真正的 `0049/0050/0051/0052/0053/0054` 原生归档、同版、从旧应用写出的带派生行归档、未来/损坏归档及依赖故障。PG 与 PGlite 覆盖空库、历史升级和旧版缺键及新版排空的逻辑备份。精确核对已应用文件顺序、全清单、二次迁移空结果、`0053` 请求身份列与部分唯一索引、表索引与约束、历史聊天、收件箱状态和扫描证据。PDF 草稿为空，缓存重建后首屏以权威记录为准，失败恢复回到恢复前快照。 |
| R2-12 语义、失效与并发（E-I02） | 从真实 API 与运行状态机造源记录，对照一次顺序遍历所得组首、组成员和未读数。包括 M2-A/B/C、同刻 UUID、恰好 10 分钟、09:11 越界、跨会话及类型、迟到插入、忽略/撤销、首条删除导致后续组变化和 7 天等号边界。卡住两个翻页请求并在其间写入、撤权或跨过到期时刻，验证旧游标 `409`、同一版本中无遗漏/重复、已忽略视图也会及时到期，无并发重建覆盖新写入。 |
| R2-12 分页性能（E-I02） | PG 16.13 经真实入口分别造 5,000、10,000 条，覆盖单一高密度分区和多会话、多类型、多个组。保存实际列表、预览、展开、待办、忽略和计数 SQL 的 `EXPLAIN (ANALYZE, BUFFERS)`，记录扫描行数/循环、首屏、续页、详情的 p50/p95。热路径以组和细项索引限页为准，目标为毫秒级。另报冷重建、到期和普通追加的耗时及硬件、数据量。PGlite 复核功能和迁移。 |
| 第 4 步 PDF（C-B03、Q-04） | 先核对 `0054` 旧行双空兼容，再在真库验证两次创建草稿提交失败后第三次仍可上传，关闭和恢复完成。压住结果提交回执跨过 10 秒，检查 504 前后 GET/重复 POST/发送/绑定均取不到结果，迟到回执和重启后仍无法消费，且密文已清理。另覆盖成功回执后封存前重启、取消、撤权、真实可读草稿的有效期及已发卡片。解析预算和 ARM64 运行证据随第 4 步核验。 |

请求身份验收同时保存五类证据。数据库检查同一 `backup_runs` 行的绑定列、状态和唯一部分索引。HTTP 请求序列检查首次提交、竞争或重复响应、精确查询和错误码。客户端待查存储检查页面重载后仍使用原凭证且没有第二次恢复 POST。实时通道检查没有新增恢复帧。服务端日志检查没有请求凭证和原始请求体。五类证据必须能指向同一条请求，不能只凭最近列表或页面文字判断归属。

阶段 3 将这些观察点和依赖同步到 S1、S4、S5。实施记录真实版本、执行命令、通过数、性能、故障证据和未验证项。完成第 3、4 步及其余已批准回修后，对新冻结提交更新提测清单并做模式 C 双轴复审。PGlite 可验证逻辑与兼容，PG 16 的协议、锁、提交回执和执行计划须用隔离真库实测。当前回流交付是设计，表中效果均待联验证实。

恢复请求身份会让原 S11 的 20 文件边界溢出。新增迁移、共享校验、错误码、Drizzle schema、服务端绑定与查询、Web API、待查保存、设置页和对应测试不能硬塞进原切片。阶段 3 建议拆成两片。第一片完成服务端契约与持久化，包括 `0053`、共享 schema、`backup_runs` 绑定、接纳门、精确查询、维护期间权限和服务端真库测试，保持旧客户端行为，不碰 Web。第二片完成客户端保存与重查，包括 Web API、待查记录、设置页、正常/空态/失败/竞争/断线展示和端到端测试，不改迁移和服务端写入规则。第二片依赖第一片，发布顺序为服务端先行。原 S11 的专用连接、维护门、大归档和连接隔离文件继续留在既有切片，不与这次身份契约混成一片。

### 设计交接自检

| 项 | 结果 |
| --- | --- |
| 需求与黄金样例 | 核对 `01` §3.1、§3.2、§6，已确认的权限、单次 PDF 使用、首条十分钟聚合及恢复后的 M1/M2/M3 验收均在 §1～3、§5 与 §7 对齐。 |
| 通俗说明 | §1～4 可独立阅读，给出恢复成功、确认未提交、待核验、未接纳、竞争和未知的反馈，以及正常、空态、失败或变化时的处理。 |
| 选型 | T-01～T-06 按全自动授权接受推荐及对应代价。 |
| 原型 | 继承三模块三态单文件原型。本轮的后端行为由 §3 输入/输出样例和流程图确认，覆盖成功、空态、竞争、断线和未知。 |
| 基线 | PostgreSQL 16／ARM64、加密、权限、专用连接、向前兼容迁移与应用回退边界落实在 §5～6，`0053` 只加可空请求身份列和部分索引。 |
| 可靠性与验证 | 大归档、回压、回滚、提交核验、请求身份精确查询、断线竞争、权限边界和重启续查，及并发分页、到期与真库执行计划均列观察点。阶段 4/5 提供实测和复审结果。 |
| 后置项 | Q-01～Q-03 继承 `01` §5，Q-04 的封存重启窗口留第 4 步实证，均获批按默认推进。本轮没有新增用户业务拍板，T-05 按全自动授权接受推荐及对应代价。 |
