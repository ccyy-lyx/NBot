# NBot Code 派发状态机统一设计（批次 1 · R8）

> 专题方案补丁，继承 [正式需求 01](01-NBot-Hub队列自动派活-需求说明.md) 第 3～8 节，补充 [总体方案 02](02-NBot-Hub队列自动派活-方案设计.md) 的派发、停止、回执与恢复细节。对接 [实现切片 03](03-NBot-Hub队列自动派活-实现切片计划.md) 的 S1、S2 和 S4。工作区为 `NBot/phase1-auto`，查阅快照为 `feat/phase1-auto-batch@92e8cc3`。本专题按全自动模式定稿，业务口径以第 1～4 节为准。

## 第一部分　通俗方案

### 1. 三条派活规则

现有发送、停止、补派和恢复各自推断「现在是谁在跑」。一次补派改了任务编号，或一次恢复腾出了位置，另一条流程就可能把旧回复当成新回复。接下来由 Hub（云端中枢）统一记账，直接发送和排队共用一套规则。

1. **先记账再发活。** 先保存任务、轮次和发送资格，再交给 Worker（主力电脑上的任务代理）。如果连接突然断开，Hub 能分清任务仍在等待、已经尝试发送，还是主力电脑已确认接收。暂时查不清的任务保留原记录继续对账。
2. **谁的轮次归谁。** 同一条消息第一次获准发送时领一次轮次号。租约（每次补发使用的临时凭证）可以换，轮次号沿用。原轮仍有效时，晚到的真实结果照常保存。原轮已被新任务接替时，旧回执（收到任务的确认）只能结清旧队列项。
3. **停止永远压过在途派发。** 停止先落账时，已准备的直发和队首都失去发送资格。任务已交给主力电脑时，停止会通知它取消。该轮结果即使随后送到，会话仍显示已停止。其他等待中的任务在停止收尾后可以继续。

### 2. 决策记录

| 决策 | 采用方式与代价 | 状态 |
| --- | --- | --- |
| D-01　统一发送入口（推荐） | 继续用现有 Hub、Worker 和数据库。直发、队首和子任务起跑接入同一套规则，增加一次短的保存与复核。开发时需要一起改掉原先各自写状态的入口。将来更换发送工具可沿用已保存的任务身份。 | 已拍板（全自动接受推荐及对应代价） |
| D-01 比较项　维持现状 / 最小改动 | 按当前方式运行，每个故障单独加判断。短期改动少，发送、补发、停止和恢复仍会各自判断任务归属。以后统一时仍要梳理这些分支。 | 本次采用 D-01 推荐项 |
| D-02　保住一次执行 | 主力电脑先保存一条很短的接收记录，再立刻回执。电脑重启后，已接过的任务只查结果，没接过的排队任务可用原编号补发。若升级前的旧任务缺少接收凭据，最终会提示执行结果未知。代价是首次接收多一次本地保存，旧版连接可能要等到对账到期。以后更换本地记录格式时要带上旧任务编号与停止记录。 | 已拍板（全自动接受推荐及对应代价） |
| D-03　停止与继续 | 停止首先在 Hub 生效，主力电脑确认旧任务已退出或已被阻止启动后，其他任务才继续。沿用普通停止的 15 秒提示和强制结束时立即关闭提示的行为。电脑掉线或旧进程无法退出时，继续执行要等连接与恢复检查。 | 已拍板（全自动接受推荐及对应代价） |
| D-04　升级保存旧记录 | 沿用现有四种队列状态，给已有记录追加字段（数据库里的新栏位）。另加一份数据库升级脚本。升级前要留出建索引（给记录增加查找目录）的时间。退回旧版本时保留新增栏位，等在途任务结清再切换。 | 已拍板（全自动接受推荐及对应代价） |

### 3. 输入与结果示例

| 场景 | 输入 | 预期结果 |
| --- | --- | --- |
| 成功，空闲入队 | 在空闲会话把「整理本周退款记录」放入队列 | 即刻开始。主力电脑确认收到后，排队条移除这条记录。 |
| 成功，关闭页面与回执迟到 | A 在跑，B 排队，随后关掉全部页面。A 的回执丢失，Hub 准备补发时收到 A 完成和正文 | A 的正文只存一次。正在准备的 A 补发撤掉，B 自动开跑。 |
| 空数据 | A 已结束，后台检查队列，里面没有等待项 | 会话空闲，主力电脑收不到新的任务。 |
| 失败，主力电脑离线 | 空闲时直接发送，或通过现有入口放入一条排队消息 | 直接发送提示「主力电脑离线，请先开机连接」。已排队的任务保留原位置，电脑连回来并完成检查后继续。 |
| 失败，发送前按停止 | 一条指令已经准备好，还没交给主力电脑时按停止 | 会话显示已停止。这条准备中的任务不会发出，原先还在排队的其他任务等停止收尾后继续。 |

```mermaid
flowchart TD
    A["直接发送，或取队首"] --> B["保存消息和本次发送资格"]
    B --> C{"资格仍有效？"}
    C -- "停止先落账" --> D["撤掉本次发送资格，收尾停止"]
    C -- "离线或暂时无法发送" --> E["直发提示原因，排队项等下次检查"]
    C -- "有效" --> F["保存本轮归属，交给主力电脑"]
    F --> G{"收到回执或结果？"}
    G -- "暂未收到" --> H["按原轮次号查账或补发"]
    H --> G
    H -- "达到上限或结果无法确认" --> I["写清原因并结清等待项"]
    G -- "旧轮已被接替" --> J["只结清旧任务的送达记录"]
    G -- "本轮结束" --> K["保存本轮结果，检查下一条"]
    K -- "还有等待项" --> A
    K -- "队列为空" --> L["保持空闲"]
```

### 4. 用户能看到的边界

- 任务可能已经交给主力电脑时，停止需要它响应。未确认退出的助手仍走原有恢复流程。恢复接回原先的助手会话，已执行的命令和改文件操作不会自动重做。
- Hub 选定新轮次后可能恰逢断线，已被接替的轮次到此封口，新轮按发送结果或恢复流程收尾。准备新轮时若尚未选定，旧轮可以正常结束。
- 有的旧任务在升级前缺少核对凭据。到期时提示执行结果未知，保留聊天记录。后续任务按连接和恢复检查结果继续。
- 正式需求 Q-01 至 Q-05 均已采用默认口径。90 秒租约、最多 3 次、耗尽后取消并提示、保留旧页面的发送兜底、收到任务后尽早回执。专题取舍见第 2 节，待确认项为空。

## 第二部分　技术附录

### 5. 现状核对与并发边界

| 缺陷 | 核对结果与修正原则 |
| --- | --- |
| 1　重领时丢掉原轮终态 | `codeSendDispatcher.ts:321–347,553–598` 与 `codeTurnContext.ts:355–398` 把退租变成释放活动槽，`workerHub.ts:1641,1754,1843` 可能只结清送达。退租保留原轮归属。 |
| 2　旧回执抢占新世代 | `codeTurnContext.ts:339–352` 每发一次重写输入世代，`workerHub.ts:2111–2137` 用被改写的输入补快照。`packages/worker/src/client.ts:1357–1370` 去重时确实用新租约回旧 `runId`。世代只分配一次，先判归属再写快照。 |
| 3　无世代旧首帧复占 | `0048` 历史输入和快照世代可空，`codeRecovery.ts:355–369` 另行释放活动槽，`codeTurnContext.ts:367–398` 仍以创建时间和历史终态兜底。由会话高水位与持久封口标记裁决。 |
| 4　帧成功发出后回滚 | `routes/code.ts:3864–3901`、`codeSendDispatcher.ts:321–347`、`subagentOrchestrator.ts:1143–1160` 在事务回调里发帧，`db/index.ts:231–236` 随后才提交。发布归属先提交，发送结果随后单独记账。 |
| 5　二次登记覆盖停止 | `routes/code.ts:3710,3864–3887,3965–3998` 与 `codeSendDispatcher.ts:323–341` 的最后登记缺少完整停止复验。两条路径与停止复用同一个会话串行入口。 |
| 6　流事件扫描历史 | `workerHub.ts:1632–1643` 对活动轮也调用 `isRetiredCodeRun`，`codeTurnContext.ts:388–398` 搜索历史事件。`0015` 的现有索引按会话游标和事件身份组织。活动归属直接判定，历史走确切键查询。 |

**锁顺序。** 沿用一个写入 Hub 进程和一个当前 Worker 连接。能改变 Code 会话派发资格或运行归属的写入先进入同一个按会话 ID 的串行入口 `G`，短事务里依次取 `S → Q → M → R → E`。`S` 为会话行锁，`Q` 为队列行，`M` 为输入消息行，`R` 为运行快照行，`E` 为事件。只取所需的锁。审批、提问和编排行同样在 `G/S` 之后进入该会话的写入约定。连续处理父子会话时分开提交并释放上一个会话的锁。必须一次锁多个会话（例如项目撤权）时，先以会话 ID 升序取得所涉 `G`，再按相同顺序取得 `S`，全部提交后才运行钩子。事务与钩子均禁止持有数据库行锁后再等待 `G`。广播、父子结算和再次派发在释放 `G` 后触发。切换期间只运行一个写入版本。

**发送与停止的先后。** 两条运行入口最终复验时，从锁内读取到提交后的同步 `ws.send` 均持有 `G`。提交确认返回后，同一调用栈验证 socket 对象、在线状态及安装，随即交帧，中间无异步等待。停止也从写入停止版本到同步交停止帧持续持有 `G`。停止先提交，旧准备过不了复验。运行帧先交付传输，停止随后取消已在途的运行。已到达 Hub 的同一会话回执和流帧按入站顺序入 `G`。本地助手停止后的启动守卫在第 6.2 节定义。

### 6. 数据模型、契约与状态迁移

#### 6.1 持久字段与单一事实源

| 实体 | 字段及生命周期 |
| --- | --- |
| `code_sessions` | `dispatch_seq` 为只增的会话高水位，空闲与恢复都保留。`active_dispatch_seq`、`active_dispatch_client_msg_id` 与 `active_run_id` 表示当前有权更新会话的轮次。首次可能发送时建立前两项，`active_run_id` 等可信回执或流帧绑定。`status` 是对外可见状态及审批、编排门禁。`dispatch_stop_epoch` 为停止版本，`dispatch_stop_ack_epoch` 为已确认安全停止的版本，两个新字段为空时均按零。`dispatch_stop_run_id` 记录与该停止版本绑定的已知目标，物理停止确认和终态应用可以分别结清。`stop_requested_at` 管现有 15 秒提示。`legacy_dispatch_fenced_at` 在停止、断线断轮或恢复封口时只写一次。`recovery_batch` 管恢复请求归属。 |
| `code_messages` | `(code_session_id, client_msg_id)` 标识逻辑输入，复用 `uq_code_msg_client`。`dispatch_reservation_id` 为每次直发准备的随机 UUID，撤回、关闭或发布后清理。`dispatch_seq` 首次发布才从空写为正数，此后只读。`dispatch_stop_epoch` 保存预占时版本，已发布即冻结。`dispatch_run_id` 从空绑定一次，关闭后保留。`dispatch_transport_state` 记录发布、送达或接收回执超期的证据，`dispatch_changed_at` 供对账定期检查。`dispatch_receipt_store_id` 绑定首个可能接单的 Worker 账本。`dispatch_close_reason` 记录终态或替换，写入后不可复活。父唤醒复用同一 `client_msg_id` 的系统摘要消息挂账，真实提示词仍取队列行。 |
| `code_send_queue` | `status` 沿用 `queued / sending / sent / canceled`。`lease_token` 即本设计的 `lease_id`，线上的字段仍是 `leaseToken`。`lease_version` 每次领取递增。`lease_transport_state` 记当前尝试阶段，`lease_mode` 记 `run`（运行）或 `receipt`（只查回执）。`last_receipt_probe_at` 记录最近一个只查回执的期限起点。`attempts` 只为运行帧计费，领取先占一次，能证明该租约未调用运行传输时返还一次。`run_id / worker_ack_at` 记录可信送达，来源可以是回执、流或终态。`sent` 表示已送达，轮次仍可在执行。 |
| `code_turn_runs` | `(code_session_id, run_id)` 唯一，是实际轮次快照。`client_msg_id / dispatch_seq` 绑定后恒定。已有 `running/waiting_approval/waiting_question` 之外，内部关闭状态用 `done/error/aborted/interrupted/superseded`，关闭后不回到活跃态。`terminal_seq / terminal_message_id` 为已应用终态的事件游标与可空结果消息 ID。`terminal_processed_at` 记录父子结算钩子已处理或已失效。`last_seq` 只增。尚无 Worker 快照时，活动输入和会话槽足以判定归属。 |
| `code_session_events` | 保存确已获准的流和终态，复用事件身份、会话游标及回放契约。确切键终态索引只服务历史证据与结算。正文缓冲、摘要、偏移、审批与提问、原生引用和广播都在归属校验之后。 |

**发送证据与关闭原因。** 输入的 `dispatch_transport_state` 为 `unstarted`（已知从未发布）、`reserved`（可恢复的已提交预占）、`call_pending`（允许发帧的写入已提交，调用结果待证实）、`invoked`（同步传输调用已发生）、`acknowledged`（收到可信送达证据）、`not_called`（首次发布后证明尚未调传输）、`receipt_expired`（已发布，接收回执超期，执行结果未知）。这里的「调用」指进入 WebSocket 传输接口，连接校验、序列化失败和有效负载准备都在此前。历史行该字段为空。租约使用 `reserved / call_pending / invoked`，`sent` 或 `canceled` 时清当前租约字段。一个已经可能送达的输入，其证据不能因退租回到 `reserved`。`dispatch_close_reason` 为 `done / error / aborted / superseded / interrupted / canceled`，与送达状态独立。后到回执可以为已关闭的轮次补记事实，关闭原因保持原值。

**回执超期后的回放与停止（R8-ENG-8）。** Worker 仍可能执行该输入。超期既不能证明「未启动」，也不能证明「已安全停止」。子会话仍有 `queued` / `sending` 追问、活动后代或可恢复门禁时，保持 `awaited`，保留可重放的结算证据（批 A）。项目撤权时，尚无精确停止或结束证明的超期输入必须进入停止清单，由 Worker 回传与本次 `stopEpoch` 精确匹配的 ACK；超期封口生成的 `interrupted` 或旧版本 ACK 不能结清该项（批 B）。

**提交和外部调用之间。** 资格提交后、调用前，或调用成功后、确认写回前退出，数据库都可能留下 `call_pending`。对账必须把它当作可能已发，通过同一账本安全补发或核对回执。提交失败时禁止发帧。首次发布 B 已提交后发现 socket 换线，即使能证明 B 尚未调用传输，已经提交的 A 替换仍有效。仅撤消 B 自己的活动槽，按 B 的来源回队或结束。准备 B 尚未发布时发生失败，A 保留原归属。

拟增量迁移 `apps/server/drizzle/0049_code_dispatch_state_machine.sql`。新增列均可空，已有列、约束和历史值继续有效。现有迁移器按文件名登记且逐文件用事务执行，故使用普通 `CREATE INDEX`。在应用版本切换前完成建索引并记录锁等待与耗时。

```sql
ALTER TABLE code_sessions
  ADD COLUMN IF NOT EXISTS active_dispatch_client_msg_id VARCHAR(64),
  ADD COLUMN IF NOT EXISTS dispatch_stop_epoch BIGINT,
  ADD COLUMN IF NOT EXISTS dispatch_stop_ack_epoch BIGINT,
  ADD COLUMN IF NOT EXISTS dispatch_stop_run_id VARCHAR(128),
  ADD COLUMN IF NOT EXISTS legacy_dispatch_fenced_at TIMESTAMPTZ;

ALTER TABLE code_messages
  ADD COLUMN IF NOT EXISTS dispatch_transport_state VARCHAR(16),
  ADD COLUMN IF NOT EXISTS dispatch_reservation_id UUID,
  ADD COLUMN IF NOT EXISTS dispatch_stop_epoch BIGINT,
  ADD COLUMN IF NOT EXISTS dispatch_run_id VARCHAR(128),
  ADD COLUMN IF NOT EXISTS dispatch_receipt_store_id UUID,
  ADD COLUMN IF NOT EXISTS dispatch_changed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS dispatch_close_reason VARCHAR(16);

ALTER TABLE code_send_queue
  ADD COLUMN IF NOT EXISTS lease_transport_state VARCHAR(16),
  ADD COLUMN IF NOT EXISTS lease_mode VARCHAR(16),
  ADD COLUMN IF NOT EXISTS last_receipt_probe_at TIMESTAMPTZ;

ALTER TABLE code_turn_runs
  ADD COLUMN IF NOT EXISTS terminal_seq BIGINT,
  ADD COLUMN IF NOT EXISTS terminal_message_id UUID,
  ADD COLUMN IF NOT EXISTS terminal_processed_at TIMESTAMPTZ;

CREATE UNIQUE INDEX IF NOT EXISTS uq_code_message_dispatch_generation
  ON code_messages (code_session_id, dispatch_seq)
  WHERE dispatch_seq IS NOT NULL AND dispatch_transport_state IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_code_message_dispatch_reservation
  ON code_messages (code_session_id)
  WHERE dispatch_transport_state = 'reserved' AND dispatch_close_reason IS NULL;
CREATE INDEX IF NOT EXISTS idx_code_message_dispatch_reconcile
  ON code_messages (dispatch_changed_at, id)
  WHERE dispatch_close_reason IS NULL
    AND dispatch_transport_state IN ('reserved', 'call_pending', 'invoked', 'not_called');
CREATE INDEX IF NOT EXISTS idx_code_queue_lease_expiry
  ON code_send_queue (last_attempt_at, id)
  WHERE status = 'sending' AND last_attempt_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_code_sessions_stop_unconfirmed
  ON code_sessions (updated_at, id)
  WHERE dispatch_stop_epoch > COALESCE(dispatch_stop_ack_epoch, 0);
CREATE INDEX IF NOT EXISTS idx_code_runs_pending_terminal
  ON code_turn_runs (code_session_id, terminal_seq)
  WHERE terminal_seq IS NOT NULL AND terminal_processed_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_code_events_run_replay
  ON code_session_events (code_session_id, run_id, seq)
  WHERE run_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_code_events_run_applied_terminal
  ON code_session_events (code_session_id, run_id, seq DESC)
  WHERE run_id IS NOT NULL AND kind IN ('done', 'error')
    AND payload->>'terminalApplied' = 'true';
```

**历史承接与封口。** `0048` 已写过的消息世代可能因旧重试而重记，`dispatch_transport_state IS NULL` 的行按历史处理。以下顺序在启动对账及流准入共用。

1. 启动前暂停新派发。已有活动 `runId` 的历史会话，只有同安装、已存在该快照、仍为活动状态、无停止或恢复封口时可承接。有正世代还要核对快照世代等于旧活动世代。数据不一致用中断流程释放槽。历史输入及快照保留原字段。
2. 当前有效的新轮只凭已持久化的新格式输入、相同世代及相同活动消息键获得归属。补派、停止或恢复绝不从时间、旧事件最大游标、队列 `run_id` 或单独一个租约重新推定新世代。
3. 历史无序号首帧在 `dispatch_seq > 0`、封口标记存在、恢复已收尾中的任一条件下均失去占槽资格。`dispatch_seq = 0` 且未封口时，也只有已明确保存的历史活动 `runId` 可承接。未知历史帧至多核对旧队列送达。可领取的历史待排队项若从未尝试且无任何发送或运行证据，可按新任务首次发布。
4. 旧在途项缺少快照或可靠证据时以 0044 的保护口径对账。可信回执可以结清自己，证据耗尽则取消并提示旧任务执行结果未知。启动批次收口无主的历史 `running` 后才开放派发，保留输入、世代及未开始的队首。

#### 6.2 入口与 Worker 契约

| 入口 | 入参、权限与结果 |
| --- | --- |
| `POST /api/v1/code/sessions/:id/messages` | 主人权限，`clientMsgId` 必填，内容或附件至少一项。首次直发使用现有 `201` 消息结果。重复的已发布输入使用现有 `200 deduplicated`，同键活动队列用 `202 {queued, clientMsgId, queueStatus, message?}`，队列 `sent` 用现有 `200`，队列 `canceled` 或已关闭且确定未送达的直发用现有错误封装。开放的 `unstarted` 输入可用相同请求重占，同键尚在准备时返回既有忙碌错误。安装、连接、停止、工作树、恢复、提问门禁沿用现有错误码。 |
| `/api/v1/code/sessions/:id/send-queue` | 主人权限。`POST` 按原请求体入队，提交后唤醒 dispatcher。先锁会话，核对归档、待答提问和同键输入，以现有去重结果或冲突错误避免同键直发再入队。直发准备失败留下未曾发布的开放 `unstarted` 输入时，相同请求可复用该输入入队。`GET` 使用既有活动列表与 `clientMsgIds` 对账。`DELETE` 仅删除 `queued`，若该项之前有在途尝试，同时关闭它的重发资格及属于它的活动槽，其他轮照常执行。 |
| `POST /api/v1/code/sessions/:id/abort` | 主人权限，`force` 可选。输出沿用 `aborted / stopping / stopRequestedAt / sessionId`，会话不存在返回 `404`。`force` 可清理界面提示，持久停止版本与未确认的本机停止仍能拦截发活。 |
| `code.run_turn`、`code.queue_ack` 与轮次流 | 沿用已认证 WebSocket。入站核对实际连接、安装和会话的对应关系。回执与流携带 `runId`、原 `clientMsgId` 和原 `dispatchSeq`。运行帧另带 `stopEpoch`、接收账本 ID 以及当次可选 `leaseToken`。世代和停止版本通过十进制字符串与 SQL `BIGINT` 比较。去重命中用收到的**当次租约**回**原世代、原 runId**。新增字段留在 Hub 与 Worker，Web 沿用已有 DTO。 |
| `code.queue_receipt_probe` | 只查询接收记录，携带会话、消息键、可选原世代和本次查询租约。匹配时回原 `code.queue_ack`，明确查不到则回 `code.queue_receipt_result` 并回显当次租约。查到已接收且 Worker 重启后无存活执行时附 `interrupted`。查询不得分配 `runId`、进入本地队列或启动助手。 |
| `code.abort_session` 与 `code.abort_ack` | 升级 Worker 收 `stopEpoch` 后立即阻拦旧版本启动并取消已有运行，确认旧执行结束或启动被截住后才回对应版本。执行过的现代 Worker 先发该轮终态，再发确认帧。切换前遗留的停止记录可用明确证明任务已停止的终态或同安装上线对账确认。`aborted` 是内部终态，识别新 Worker 明确中止及现有 `kind=error` 的中止结果。对 Web 仍使用现有事件种类。 |

**Worker 接收与去重。** `worker.hello` 声明协议能力与接收账本 ID。新 Worker 按 `(sessionId, clientMsgId)` 在助手启动和 agy 入本地队列前原子保存接收事实，然后回执，早于 `ensure()`。账本为每会话保存已接受的最高世代、消息键、`runId` 和停止版本，较早回执可按现有容量有界保留。低于水位的运行帧只回已有事实或拒绝。相同世代只能复用已有身份。本机重启后已接收且无存活执行时回 `interrupted`，Hub 收口为执行中断。接收账本 ID 和内容一起原子保存，丢失或重建时 ID 改变。Hub 仅向同一账本自动重发可能已经收到的运行帧。较早回执若已淘汰，按有界等待和未知结果处理。账本写入失败时不得启动助手，保存方式复用 `NBOT_HOME` 与进程注册表的独占写入、唯一临时文件和原子替换约定，账本只含标识和状态。测试隔离 `NBOT_HOME`。

**停止的 Worker 启动门。** 按会话串行化「接受启动」和「登记停止」。停止版本先于异步清理更新并持久保存，跨重连有效。收到运行帧时、异步准备返回后、进入助手执行与本地 agy 队列真正起跑前均核对停止版本及取消信号。停止回执须等旧待启任务已被撤掉、同一轮的执行或清理已结束。若本机仍有无法确认退出的进程，沿用 `blockedSessions` 与恢复阻断。`worker.hello` 核对当前接收账本身份后再处理重放。旧版遗留输入按已保存的准确归属对账。无轮次身份的旧连接级提示可走独立提示分支，禁止用它改运行归属、审批、提问或原生引用。

切换前的历史输入缺 `code.abort_ack` 时，可用明确的原生中止终态确认。旧接入没有终态的场景保持停止待确认，由升级后同一安装的进程注册表检查及停止/恢复对账收口。带有未确认停止的会话在恢复成功前仍拒绝发活。已确认停止版本的旧请求即使再次送达，也不得取消此版本之后获准启动的新轮次。

**成套升级（主人 2026-12-21 拍板，e1032）。** 先停旧 Hub 与 Worker，再成套升级。现行 Hub 在 `hello` 握手时严格拒绝 `authorizationSync !== 3`，包括缺字段的 pre-v1、v1 和 v2。上述历史记录对账不开放旧连接；批 C 由此消除 R8-BIZ-2、R8-BIZ-3、R8-ENG-1 的混跑风险。项目撤权继续按 §5 的全项目有序 `G → S` 在同一事务内提交。跨项目阻塞优先通过目录收紧与停止解耦、超时游标推进缓解。

**统一发帧三步。** ① 预占事务保存幂等输入、停止版本和租约。上下文准备在 `G` 外执行。② 最终复验重新读取资格和预占，检查会影响目录、权限、工作流和会话引用的输入，变化时重建或返还预占。首次发布写固定世代、`call_pending` 和活动槽。原轮补派只更新当次租约。只查回执不分配世代。③ 提交确认后同步调用传输。后续独立条件更新只记录 `invoked` 或确定未调用的补偿，按原世代、停止版本和当次租约限权。提交确认不明时以新连接读回保留状态并对账。调用后记账失败不触发无条件重发。

**安装连接与重放。** Worker 发出 `hello` 后可立即重放。Hub 只在安装身份已经持久登记且 socket 仍是当前连接时应用这些帧。登记期间进有界缓冲，登记完成按连接到达顺序处理。先接收尚可应用的原轮证据及核对停止，再执行原生恢复、编排和队列补派。当前连接替换时废弃旧连接未执行的回调。升级 Worker 将待确认帧继续保留在有界重放缓冲，Hub 落库后回 `code.stream_ack`，重放沿用原 `eventId`。有确定失效结论的帧可回可丢弃确认，瞬时查库失败继续等待确认。租约只对所属安装有效。

#### 6.3 状态迁移矩阵

下表中的锁符号沿用第 5 节。轮次获得写入权需要活动元组 `(active_dispatch_seq, active_dispatch_client_msg_id, active_run_id)` 与持久输入一致。运行态允许 `active_run_id` 暂空，同时保留前两项。只在已明确承接的历史活跃轮允许两个新标识为空。普通终态关闭三项，`status=running` 不得在所有标识均为空时持久存在。停止等待期间，活动元组只标记待停止目标。恢复、待审批和待答提问、等待子任务都继续约束直发与队首。

| 事件 | 当前状态与前置校验 | 锁顺序与写入 | 拒绝、补偿与下一步 |
| --- | --- | --- | --- |
| 1a　直发预占 | 请求为新消息，Worker 在线且归属正确，会话当前许可直接发送。用户直接发送可按现有规则接替活动轮。 | `G/S/Q/M`。保存输入、当前停止版本与 `reserved`。待接替轮的归属留给自己，直至发布。 | 发现同键队列走原队列响应，发现同键已发布仅回读。另有预占时返回 `SESSION_BUSY`。归档、待答提问、审批、子会话工作目录准备或未完成恢复继续拒绝。 |
| 1b　直发发布或失败 | 原预占 UUID 匹配，停止版本相等、停止已同步、准备所依据的会话设置仍匹配。 | `G/S/Q/M/R`。按第 6.2 节发布 B 并原子替换 A，若 A 未有快照则只封 A 的输入。提交后发送，再条件补记 `invoked`。 | 发布前可恢复失败只撤自己的预占到 `unstarted`，停止关闭自己的预占，原活动轮仍可收尾。发布后确定未调传输，关闭 B 为 `canceled` 并清自己的活动槽。若 A 可能执行、且连接已断，走中断与恢复门禁。可能已发时保留 B 等可信收件或终态。直发无自动运行重发，超期查不到时结清为中断并给出实际原因。已发布的同键重复请求只查结果。 |
| 2a　队首领取 | 当前安装在线且对账完成。队列无另一 `sending`，首项按 `position, created_at, id` 选。首次派发需要空闲门禁，唯一例外是仅有同一原轮的未确认送达待重试。已替换的队首只准查回执。 | `G/S/Q/M`。`queued → sending`，写新租约及版本，运行帧占一次 `attempts`，只查回执记 `last_receipt_probe_at`。真正的首次输入可置 `reserved`，原轮已发则保留原阶段。按现有幂等键插入输入。 | `empty/busy/offline/blocked` 无运行副作用。遇到可结清的确切快照直接处理 5 类事件。后台选候选时包含仍 `running` 的同原轮待补派项，避免被通用空闲筛选饿死。 |
| 2b　队首发前复验 | 重新读 `S` 与该队首，核对 `sending`、相同租约和版本、停止版本、恢复及所有派发门禁。已知送达立即结清。 | `G/S/Q/M/R`。首次发布固定消息世代，只有首次可以取得新槽。仍为活动原轮的补发保留现有槽和原始 `runId`，只写租约状态。查回执只发布查询资格。事务提交后同步交相应帧。 | 载荷或发前查库异常、失效连接且能证明未调用时，同一租约原子退回 `queued` 并返还占额。已有真实回执或租约已换时旧补偿空操作。首次尚未发布则撤掉预占，首次已发布但证实未调且仍可继续时标 `not_called`。仅在会话水位和停止版本仍等于该输入、未封口且空闲时复用其世代。任一先前尝试可能发过时始终保留原轮归属。调用不确定进入 4 类对账。 |
| 3a　`POST /abort`，停止先提交 | 任意活跃态、预占、恢复中或空闲。重复普通停止复用尚未确认的停止版本，`force` 调整同次停止提示。 | `G/S/Q/M/R`。新增停止版本并写 `aborted`，普通停止写时间，强制停止清提示。废止之前准备的直发、在途队首租约及待重领的同一个任务，准备期队列返还占额，置目标队列为 `canceled` 或保留已证实的 `sent`。同事务关闭旧审批、提问，递增恢复批次使旧写回失效，写入历史封口。恢复中止时门禁转回 `pending`，留给后续恢复领取。已经可能接单时保留停止目标，在 `dispatch_stop_run_id` 留存已知 `runId`。 | 旧准备即使稍后恢复也未取得发送资格。其他普通 `queued` 项保持顺序。提交后只向所属安装发停止帧，随后做子任务级联取消和原有广播。停止帧不可送达时保留待同步版本，重连先对账停止。 |
| 3b　确认停止 | `code.abort_ack` 或可证明旧轮安全结束的同安装终态/恢复证据，匹配当前停止版本及 `dispatch_stop_run_id`。有准确证据证明没有任务交给 Worker 时可本地确认。 | `G/S/M/R`。更新 `dispatch_stop_ack_epoch`，清停止目标标记和仍属于该目标的活动槽，缺终态时关闭输入与快照为 `aborted`，保持会话 `aborted`。`force` 清提示，普通停止沿用 15 秒的禁止发送窗口。 | 迟到的停止确认不得覆盖更新的停止或新轮。15 秒到期只解除界面时间窗。缺少本机结束证据时保留停止门禁，走既有恢复阻断。条件满足后下一条独立消息可以起跑。 |
| 4a　租约超时或重启，未确认送达 | 扫描按 `(last_attempt_at,id)` 分批取候选，锁内核对 `sending`、令牌、版本与时间。先查本轮输入、运行快照、已证实回执。 | `G/S/Q/M/R`。超时 `reserved` 且能证明未调用则返还额。原轮仍有效且尝试未耗尽时，退为 `queued` 并清旧租约。活动序号、消息键、已绑定 `runId` 和 `running` 均保留。新领取只换租约，即便新租约已经产生，原轮首个可信终态仍走 7a。 | 在同账本、新协议条件下才可复发运行帧。旧协议或账本变更时降为只查回执。未知的 `call_pending` 按已占额度对账。旧扫描或补偿碰到已确认回执的新状态时空操作。 |
| 4b　扫描见旧轮或耗尽 | 收到确切送达证据，或已替换、旧格式、连续 3 次未获证。 | `G/S/Q/M/R`。有证据进入 5 类处理。已关闭但仍待确认的项至多发一次只查回执，90 秒到期或明确无记录后结清为 `canceled`，同事务写一次原因提示。当前活跃原轮耗尽也关闭其输入与槽，按是否可能启动走停止同步或恢复。 | 保留送达过的历史记录。未确认旧进程时让后续任务等停止或恢复。一个租约的超时只处理一次，重启依据持久字段补做。 |
| 5a　`code.queue_ack`，当前原轮 | 实际 socket 与安装匹配。新队列回执需匹配当前已允许发帧的租约与身份。已轮换的旧租约不确认新租约，已知同一轮的流或终态另走证据路径。直发回执仅接收精确的活动输入身份及空租约。 | `G/S/Q/M/R`。验证后才绑定输入 `dispatch_run_id` 和快照。根据原始世代补齐 `active_run_id`，保留已有等待态。可信送达同事务置队列 `sent`、写 `run_id/worker_ack_at` 并清租约。 | 冲突的 `runId` 或原世代拒绝且保留租约。重复只补已有证据。可信 `interrupted` 回执结清送达并结束活动轮，按现有本机进程与恢复门禁处理。 |
| 5b　`code.queue_ack`，已替换/已终态/历史 | 对同一消息和本次租约已有可信证据，原输入已关闭、较低世代或处于历史隔离。A 原来无快照时仍按 A 自己的输入或历史旧记录判断。 | `G/S/Q/M/R`。只结清 A 的送达，快照可补记 A 的原世代及 `superseded` 等关闭态。`wake_delivered_at` 仅按当前相同 `wake_client_msg_id` 写入。 | 保留 B 的状态、高水位、槽位和快照。已 `canceled` 的队列保持取消。历史缺租约只可用既有已绑定快照或已应用终态精确对账，禁止将空租约作为通配。证据不齐等 4b 结清。 |
| 6　高频流 | 文本增量、工具、状态等先判断连接和停止/恢复，再比较活动 `runId` 以及当前世代与消息键。首帧 `runId` 尚未绑定时走精确索引查输入和快照。 | `G/S` 快路径判归属，随后按需 `Q/M/R/E` 落库，事件身份和会话游标唯一。同首个可信流确认送达时一次绑定及结算，后续帧无需再查归属历史。 | 历史、冲突、无身份的轮次流在正文聚合前拒绝。停用连接级事件的隐式运行状态更新。索引路径及计划见第 6.4 节。 |
| 7a　`done/error/aborted`，活动轮 | 同原始世代、消息键、有效运行身份。允许活跃轮在未收到首帧或已重领未发的窗口以终态建立身份。停止等待期间仅精确目标可补结并按 `aborted` 映射。 | `G/S/Q/M/R/E`。首次有效终态写 `terminalApplied=true`。同事务写本轮正文及摘要、快照终态与 `terminal_seq/terminal_message_id`、输入关闭、结清同消息队列并撤销重领、清活动槽。会话写 `idle/failed/aborted`，父等待条件成立时投影为 `waiting_subagent`。`aborted` 广播沿用 Web 支持的终态事件种类，显式投影为已停止，会话高水位保持。 | 按 `eventId` 去重并按已关闭轮次阻止不同事件 ID 的重复结算。旧终态只作为已验证的送达证据，逻辑标记 `terminalApplied=false`，禁止写正文、更新游标或广播成活跃流。停止版本优先于成功和失败映射。 |
| 7b　终态后父子结算 | 仅首次应用的终态，或重启后仍待处理的确切终态。锁内再读 `terminal_seq`、世代、停止版本和当前子任务批次。 | 释放流的 `G` 后进入各目标会话自己的 `G/S`。有新轮、排队追问、待恢复、待审批/提问或未完后代时按现有规则延后。已停子会话走取消。父汇总、入队和待醒批次标记同事务，仍以 `subagent-wake:<batchHash>` 去重。处理成功或被新轮/停止替代后记 `terminal_processed_at`。 | 提交后广播终态与送达，先处理编排和唤醒，再触发 `dispatchNext`。回执只按精确唤醒键结清送达。定期对账补跑未处理终态与未送达唤醒。原终态不能误结算更新中的追问，也不能清掉后继批次的待醒标记。 |
| 8　原生进程恢复 | 宽限期内保留原运行等重连补发。确定断轮后按当前安装和活动身份封口。恢复领取需匹配可恢复状态与 `recovery_batch`，以及停止版本。 | 断轮 `G/S/Q/M/R`，将对应输入及快照关闭为 `interrupted`，清三个活动字段，同事务记旧数据封口与恢复门禁。恢复只发 `code.recovery.resume`，核对原生引用、账号和目录。成功写回 `G/S/M/R`，同一事务核对批次和停止版本、结清中断目标、写 `recovered` 与一次系统提示、可用时释放槽转空闲。 | 失败/阻断保留门禁，放弃递增批次并维持封口。迟到成功不能清理之后的活动槽，旧连接产生的流也不能重占。已 `aborted` 的会话在恢复写回时保留停止状态。恢复完成并核对连接后触发编排与队首。 |

**对账补充规则。** 30 秒对账同时覆盖队列租约、直发遗留预占/`call_pending`、未同步的停止和未消费的终态。直发等待中的未知传输可用同账本只读查询补证；首次预占超期且无发布记录可以直接撤回。发送前需要回退的路径只能消费或返还自己的额度，示例为从 `attempts=2` 领取到 `3`，发前失败只允许回到 `2` 一次。`sending` 初始提交后再发既有队列通知，同会话按提交顺序发布 `sending/queued/sent/canceled`，通知故障使用既有 GET 对账。系统提示和队列取消同事务写入。任何终态、确切流或送达回执只操作该消息 ID 的队列项，不以「会话正在跑」替代送达证据。

**并发分支细则。**

- 只查回执优先处理快照或已知 `runId`。需要发查询帧时，由同一队首租约限权。查询窗口结束即结清，重启不续延。查询首次领取且证明未调传输时可退回 `queued` 并清这次查询时间。端侧缺能力时只等一个同样有界的证据窗口。回执查不到只能说明当前账本无法证明曾接收，取消文案按「执行结果未知」表达。
- 只查回执帧与某次运行帧一样带本次租约。收到 A 的真实首帧或终态时，可凭原身份确认它已送达，当前的 L2 即使还没发也一并结清。收到 L1 的队列 ACK 时，只能核对已有运行快照或等待同一轮流证据，不得直接确认 L2。旧格式无租约在途的精确关联回执必须来自已绑定快照或既有终态，空租约不作通配。
- 首次入队的输入尚未发布时为 `unstarted/reserved`，其正文与附件以同键输入的原值为准。历史的已排队未发送项升级为新格式前须满足 `attempts=0`、无任何在途租约、无旧输入派发世代且无运行证据。已取得世代但 `not_called` 的输入若遇更新的会话世代，按替换收口。历史上有发出可能的 `queued` 项保留历史身份。附着旧租约又无运行快照时，来自同一安装的确切旧输入终态或首帧，可为自己补记送达，活动槽保持原归属。
- 主动直发与自动派发共同使用当前所有权。若一次直发发布时旧轮的队列仍在 `sending`，同事务保持旧队列送达可对账，原租约收到真实回执可立即结清，过期后只允许查回执。B 的调度/终态不会等待已替换的 A 获得运行权。
- 停止尚可能执行的目标时，先撤掉它的启动和增量写入权。当前 `aborted` 且停止未确认时，精确目标的首个可信 `done/error` 可保存已收到的真实正文并映射为 `aborted`。该 `runId` 留在独立停止标记上，直到收到明确的本机停止证据。通用终态只证明这条轮次已收尾，停止后尚不能确认已退出的本地活动也要结清。有明确中止证据的终态可同时确认停止。停止确认先完成时关闭目标，后续帧只补送达事实。客户端 15 秒窗口结束、`force`、socket 上线及定时扫描均无法单独证明旧进程已退出。恢复领取可由中断、失败或 `aborted + pending` 进入，要求停止已确认。恢复完成后可用，界面保持 `aborted` 到新任务开始。
- 子任务起跑保持 `subagent-run:<id>`，也走发布后发送。编排器最后一次复验对齐 `G → S → code_subagent_runs`，随后按需 `Q/M/R`。取消、超时、项目撤权和审批选择中止的路径一起接入停止与封口，停止后不得迟发会话级取消误伤后续轮次。级联先保存父停止及精确的被取消批次，各子会话独立复验，不持父锁等待子锁。保留既有角色、权限与 worktree 策略。
- 在同一会话，处理终态的通知批次在 `G` 内按提交顺序入内存发送序列，由独立广播逻辑消费，回执和补派不参与等待。若终态后须做父子结算，则派发复验先查该会话的 `idx_code_runs_pending_terminal`，待结算标记完成后再继续。结算后需要派发的请求先记为提交后的触发动作，避免钩子等自己的派发资格。旧轮的待处理标记根据停止版本和新世代确定失效。重启或实时广播中断时，由持久终态和现有查询入口恢复。
- Worker 从持久接收记录回执 `interrupted` 时，写出已送达证据并关闭本轮及运行槽，已知其他轮保持原状态。原生会话仍有可能执行过工具时保留恢复门禁与提示。队首在关闭结果的同事务结为 `sent`，避免因客户端重连而无限重派已接收的消息。
- 用户删除已回到 `queued` 的原轮，或重试耗尽时，沿用停止同步门禁安全释放该原轮，可能已经送达的轮次仍要等 Worker 确认停止或恢复完成。已被替换的旧轮只关闭自己的队列资格。在线停机确认仅证明旧执行已停，不能证明之前从未收到。`last_error` 和系统提示说明已知失败或结果未知。
- `attempts=3` 时可能还处在第三次预占。先查该原轮的送达证据，再核对该租约有无调用。若能证明该租约没有调用传输，返还到 2 后仍可重领。
- 父子结算回放使用精确的 `terminal_seq / terminal_message_id`，禁止取会话最近一条系统消息充当本轮结果。`terminal_processed_at` 只在结算事务和必须的后续持久动作已生效，或本轮已失效时落账。派发后的重复钩子读既有任务结果，父摘要与唤醒通过已有批次键重跑，只有对应批次可以更新 `wake_delivered_at`。

#### 6.4 流归属快路径与索引计划

`text`、`thought`、`tool_call`、`status` 和同类增量在 `S` 内做固定次数比较。在线 socket 与安装身份有效、停止/恢复门禁通过、`runId == active_run_id`，且携带的世代和消息键与活动元组一致时直接接收。升级前 Worker 缺世代字段时，只在由当前输入或明确承接的历史快照已经绑定准确 `runId` 后走直通。任何携带的身份冲突都拒绝。同一运行的 Provider 内部 ID 不能覆盖 Worker 回执使用的外层 `runId`。该分支不查 `isRetiredCodeRun`、输入历史或终态历史。复杂度按归属判定计为 O(1)，事件追加仍使用固定次数的索引读写。

| 用途 | 访问条件 | PostgreSQL 16 `EXPLAIN` 预期 |
| --- | --- | --- |
| 活动直通 | `code_sessions.id=$1 FOR UPDATE OF s`，用同一行上的活动字段比较。按当前项目主键核对安装。 | `LockRows` 下为会话主键 `Index Scan`，必要的安装归属为项目主键点查。归属分支没有 `code_session_events` 或历史轮次表节点。 |
| 去重与事件游标 | `code_session_id=$1 AND event_id=$2`，会话最新游标用 `WHERE code_session_id=$1 ORDER BY seq DESC LIMIT 1`。禁止用事件的 `kind/payload` 搜索是否退休。 | 分别复用 `uq_code_session_events_identity` 的点查，以及 `uq_code_session_events_seq` 或 `idx_code_session_events_replay` 的 `Index Scan Backward` / `Index Only Scan Backward`。游标访问返回至多一条索引记录。 |
| 首帧及非活动回退 | 输入按 `sessionId + clientMsgId`，新输入世代反查按 `sessionId + dispatch_seq` 并命中同名部分索引谓词。快照按 `sessionId + runId`。队列按 `sessionId + clientMsgId`。依次独立查，避免 `OR + ORDER BY` 从整场历史挑最新。 | `uq_code_msg_client`、`uq_code_message_dispatch_generation`、`code_turn_runs_session_run_unique`、`code_send_queue_session_client_unique` 上的点查询，单项最多一条。会话已封口的旧首帧无需访问历史事件。 |
| 历史确切终态证据 | `WHERE code_session_id=$1 AND run_id=$2 AND kind IN ('done','error') AND payload->>'terminalApplied'='true' ORDER BY seq DESC LIMIT 1`，仅用于历史确切 `runId` 对账。 | `Limit` 下为 `idx_code_events_run_applied_terminal`，`Index Cond` 同时含 `code_session_id` 与 `run_id`，无 `Sort`，无历史非终态堆表扫描。 |
| 重启后正文重建 | 终态发现该轮缓冲缺前缀时，从 `sessionId + runId` 指定轮次按 `seq` 分页取已应用、已脱敏的事件，以已知最后游标为界。热流归属无此步骤。 | `idx_code_events_run_replay` 的有界范围扫描。保留现有字节预算和分页上限，同一会话其他轮次不参与拼接。 |

流处理顺序为去重与归属、同轮增量准备、事务落库、提交后更新内存与发 ACK/广播。缓冲及偏移按 `(sessionId, runId)` 隔离，重复事件不追加，未通过归属的旧帧不修改任一缓冲。落库失败时保留已提交前缀，重试同 `eventId`。终态继续走 `resolveFinalTurnText`，以该轮正文为准，无正文时仅沿用已批准的工具/错误摘要规则。原生引用、能力回退、审批和提问的写入沿用有效轮次与安装门禁，拒绝后不播给 Web，也不通过事件回放当作有效结果。旧拒绝终态若留在以往事件记录中，现有回放按已记录的 `terminalApplied=false` 排除其运行副作用。正文、工具、命令、Diff 及嵌套数据继续通过既有脱敏和字段白名单，保留 8 KB 摘要、64 KB 文本及 256 KB Diff 的 UTF-8 字节限制与单事件详情回查。

### 7. 六条回归探针与验收标准

以当前真实 HTTP 路由、WebSocket、Worker 客户端及数据库为观测面，助手本身用可暂停适配器代替。每个实例使用独立 `NBOT_HOME`，先连 Worker 并等完成安装注册，再创建项目和会话。通过事务/传输屏障确定交错次序，租约使用可控时钟。表内 `n` 表示 A 原始派发世代，`n+1` 表示另一个新任务的首次世代。定向从 `codeR5Integration`、`codeSendDispatcher`、`codeSendQueueAck`、`codeSessionStopping`、`codeRecovery`、`codeHubFinalize` 与 `subagentOrchestrator` 既有测试接缝扩展。

| 探针 | 精确前置与故障注入 | 持久化及外部验收 |
| --- | --- | --- |
| P-01　重领到发帧间的真终态 | A 是队首，已有世代 `n`、租约 L1，Worker 已接收但丢弃 ACK，另有 B 排队。在 90 秒超时扫描后让 A 进入 `queued`，再重领为 L2，在 L2 准备已提交、最终复验之前暂停。此时从同一 Worker 送 A 带真实正文的 `done`。分别做原 `runId` 已绑定与无快照首个终态两种。 | 注入前 A 仍有自己的活动世代与消息键。终态后事件 `terminalApplied=true`，`code_messages` 只有一份 A 助手正文，A 快照 `done`、`terminal_seq` 非空，A 输入关闭、队列 `sent` 且租约清空。释放 L2 后 Worker 侧没有第二次 A 运行调用，最终 B 仅发一次且取得 `n+1`。未开始 B 的观察点应为 `idle` 加三个空活动字段。同一 `eventId` 与不同 ID 的重复终态都无第二条正文或唤醒。 |
| P-02　新租约返回旧 runId | 先发 A 得到 `n`，截住全部 ACK 与首帧，使 A 无快照，Worker 接收账本有 A 的 `runA`。直接发送 B 接替 A，收完 B 终态，再令 A 超时领取 L2。通过 `code.queue_receipt_probe` 让 Worker 回原 `runA` 和新 L2，另模拟 L1 迟到与 `runId` 身份冲突。 | A 输入世代始终 `n`，A 队列 `sent` 且 `run_id=runA`，补建快照若有则是 `superseded` 与 `n`。B 只应用一次终态，会话水位仍为 `n+1`，空闲且三个活动值全空。无 A 第二个运行帧、无 A 正文串到 B、无错误唤醒。L1 或冲突回执不能先吃掉 L2。加一组 Worker 重启/滚动缓存淘汰，确认账本能证明原轮时只回原身份，无法证明时有界等待并提示。 |
| P-03　恢复后拦住历史首帧 | 导入 `0048` 之前造型的 A，输入世代和快照世代为空，原输入有旧队列租约但特意不发首帧。另发 B 取得正世代，不让 B 发终态，模拟超出离线宽限，将 B 标中断并执行真实 `/recovery/retry`。恢复成功、三个活动值清空后，再送 A 的第一条 `text` 和后续 `error`。再跑会话水位仍为零、只有 `legacy_dispatch_fenced_at` 的变体。 | 原生恢复只调一次 `code.recovery.resume`，不发 B 运行帧。B 旧输入和快照 `interrupted`，会话仅在恢复成功同事务转可用。A 不能占槽、不能改状态和正文、不能生成已应用终态。准确 A 租约/明确身份下允许其队列 `sent`，世代保持历史空值。新 C 可发且 C 获得下一世代。另测无封口且已有准确历史活动 `runId` 的会话继续正确落终态。 |
| P-04　提交失败与发送后写回失败 | A 活跃，B 直发。第一组让 B 发布事务在 `COMMIT` 前真实失败。第二组让 B 发布事务提交并使 Worker 确认已收帧，然后使写 `invoked` 的独立事务失败，或终止 Hub 并重启。第三组在数据库接受发布但回报丢失时抛错。 | 第一组 B 发帧计数为 0，A 活动归属可继续应用终态。第二组数据库从另一连接仍读到 B 活动世代和输入 `call_pending`，A 已替换。B 真实终态 `terminalApplied=true` 并只写 B 正文，A 不复活，无 B 立即重发。第三组只允许读回后按未决状态对账，HTTP 异常本身不能触发帧发送。另断开最终提交后的 socket，证明未调用时只补偿 B，旧 A 指针保持关闭。 |
| P-05　停止压过直发与队首 | 两入口各跑普通停止与 `force`。暂停在候选已准备、最后一次复验前，调用 `/abort` 并等持久 `aborted`，再释放暂停。队首初始 `attempts=2`，补一组 SQL 异常与恢复补偿重复触发。反向让运行帧先交付，再停在 Worker `ensure()` 或启动恢复处，注入旧 `done` 及延迟的停止确认。 | 先停止时无新运行帧，停止版本递增，原准备无新世代，直发拿既有忙碌/停止反馈，队首目标结清且占额只返还一次，其他队列仍可等待。送达先发生时停止帧在同连接排在运行帧之后，Worker 已登记停止后旧 `ensure()` 返回也不得开始执行。只有通用 `done`、时间窗已过、或 `force` 清 UI 时，未确认停止都会继续拦住起跑。匹配停止确认后只允许一条全新消息取得下一世代。旧 ACK/终态不能把会话改成 `running`。 |
| P-06　两万行历史与流归属成本 | 同一会话插入至少 20,000 条历史 `text/tool/status`，准备活跃准确元组，同时造一条旧指定 `runId` 的已应用终态及一条无快照旧帧，执行 `ANALYZE`。分别发送 100 帧活动混合流，再注入旧首帧与旧终态。用真实 PostgreSQL 16 捕捉处理时实际 SQL，并执行 `EXPLAIN (ANALYZE, BUFFERS)`。以 2,000 行历史时同样负载复跑。 | 活动帧只走会话主键锁、精准去重、末游标读与必要追加/快照写入，归属 SQL 无历史事件表查询。断言第 6.4 节的节点和 `Index Cond`，历史终态查询 `actual rows` 为 0 或 1，无 `Seq Scan`、`Bitmap Heap Scan` 或按会话全日志过滤。活动末游标为反向索引读取一行，历史归属开始时仅固定数量索引查找。比较两种数据量的实际候选行数及锁内 SQL 次数，均与历史长度无关。A 旧帧的正文、偏移和状态不进入活动缓冲。 |

全链路保留 `01` 的八个黄金样例。P-01 覆盖排队、关前端及丢回执，P-02/P-04 覆盖并发去重和重启，P-03/P-05 覆盖恢复、停止及后续推进，P-06 覆盖常数归属。补查空队列、Worker 离线、达到上限的取消提示以及父子批次结算过程中退出时的恢复。实际 SQL 的节点检查使用计划文本和语句计数，避免以单次耗时作为通过标准。定向集成后运行项目基线的 `npm run typecheck`、`npm run lint`、`npm test`、`npm run build`，由 R8 当批 `wf-review` 双轴核验。

本轮设计验证使用隔离的内存 PGlite（PostgreSQL 16.4 内核）。按真实迁移器的登记方式重放既有 46 个迁移，拟议 0049 连续执行两次。0047 样例通过 0048 和拟议 0049 后仍保留旧输入、运行快照与在途租约。两万条非终态及额外终态的数据集上，末游标使用 `idx_code_session_events_replay` 反向索引只读扫描，精确终态使用 `idx_code_events_run_applied_terminal` 并带会话和轮次两键，均返回一行。P-01 至 P-06 的运行链路及独立 PostgreSQL 16 的计划断言随实现验收。

### 8. 实施影响、切片登记与发布顺序

| 文件 | 修改边界 |
| --- | --- |
| `apps/server/src/services/codeTurnContext.ts` | 保留载荷构造、工作目录和权限计算。将 `recordCodeDispatch`、`resetIdleAfterQueueDispatch`、`bindQueuedRun` 与旧轮查询收敛为共享的预占、发布、停止版本校验、送达结算和有界归属。 |
| `apps/server/src/services/codeSendDispatcher.ts` | 队首领取与发送前复验、原轮重试、查询租约、失败返还和限额取消，补全超时、停止、直发预占和终态的对账入口。 |
| `apps/server/src/routes/code.ts` | `/messages`、`/abort`、`/send-queue` 接共享操作。项目撤权、事件补拉和提问写入仅涉及相同门禁和旧帧过滤所需调整。 |
| `apps/server/src/ws/workerHub.ts` | 对齐连接、回执、流与终态入口，落实 `G` 与提交后的发送边界。原生引用和账号通知等轮次消息也走归属，已有恢复 RPC 仍按批次管理。 |
| `apps/server/src/services/codeRecovery.ts` | 合并成功写回、关闭活动轮、历史封口及停机条件。保留原账号、目录及旧进程门禁。 |
| `apps/server/src/services/subagentOrchestrator.ts`、`apps/server/src/app.ts` | 子任务起跑与取消同样进入统一状态迁移。父子终态钩子消费持久终态身份并可复跑，保留已有唤醒幂等键与队列。共享串行服务与对账由 app 统一注入。 |
| `apps/server/src/routes/codeApprovals.ts` | 将停止时关闭审批和提问接到同一会话事务。审批选择中止走同一个停止版本。保留审批、拒绝、撤销原有规则与脱敏范围。 |
| `apps/server/src/db/schema/code.ts`、`apps/server/drizzle/0049_code_dispatch_state_machine.sql` | 补齐 0048 字段及 0049 扩展的类型映射和索引。迁移器继续按文件名和事务登记，`db/index.ts` 维持事务语义。 |
| `packages/worker/src/client.ts`、`packages/worker/src/runtime/processRegistry.ts` | 客户端统一接收原轮身份、新租约、只查回执和停止版本。接收账本可按进程注册表现有的本地写锁与原子替换方式独立保存。对正在开发的 Worker 内部协议可共享类型，既有 Web DTO 继续适用。 |
| `apps/server/tests/`、`packages/worker/tests/` | 补第 7 节探针及明确的跨重启、旧格式、真正数据库锁与查询计划断言。 |

实施仅涉及上述后端与 Worker 边界，`apps/web` 不进入 R8 重构范围。继续复用既有工作树 helper、目录授权与权限检查、`resolveFinalTurnText`、脱敏入口和 B2-2 agy 排队规则。原型形式为第 3 节样例与流程图。

**迁移和退版。** 已提交的 `0048` 按原文件顺序应用或跳过。`_nbot_migrations` 以文件名为键，原地扩写 0048 无法让已跑过的环境补齐。新文件负责余下列与索引。实现后用 0047、0048 快照和空库三套数据验证，检查重复运行、历史快照和仍活跃队列。应用版本切换前加密备份并等待停派、在途对账及停止对账，先完成增量 DDL，再切换单写 Hub 与 Worker 客户端。现行握手按 §6.2 拒绝旧连接。退版时先暂停派发，结清新格式未决接收、待停止和待结算记录，再退应用版本，增量字段及索引保留。未能确认的任务在重新开放执行前按安全中断流程交代状态。

退版前按会话和消息键逐项核对 `receipt_expired` 输入：查明物理停止证明及关联子任务结算结果。已有证据的逐项结清；仍缺证明的逐项交代未知结果、待确认的停止版本及待回放的子任务结算，保留停止门禁与证据。不得静默标为完成或跳过停止确认。

**03 第 1.2 节与第 5 节登记。** 第 1.2 节原文仍是「本批不新增数据库迁移」，第 5 节保留原先的迁移决定与前端适配记录。由 `wf-plan` 或实施交接按原表登记这次局部覆盖，并在第 1.2 节该禁区旁引用第 5 节的已拍板条目。条目回链本文 §6.1、§7 和 §8。01 第 4 节的业务口径与现有四种队列状态继续适用。

| 日期与切片 | 变更或受阻描述 | 覆盖条款与回写 | 处理状态 |
| --- | --- | --- | --- |
| 2026-12-13 · S1/S2/S4 | 收录 `0048_code_dispatch_generation.sql` 已提交的事实，该文件最后一次变更见 `5348b2c`。 | 执行中的结构变化已有专题记录。原第 1.2 节的覆盖以同表 0049 决策条目承接。 | `仅记录(不改契约)` |
| 2026-12-13 · S1/S2/S4 | 0049 追加向前兼容字段和索引，沿用原有业务状态及客户端契约。 | 覆盖 03 §1.2 的「不新增数据库迁移」，附本文件作为 02 实现依据。01 第 4 节无需改动。R8 实施回填迁移、探针和实际验证证据。 | `已拍板(覆盖契约)` |
| 2026-12-21 · e1032 | 主人拍板先停旧 Hub 与 Worker，再成套升级。 | §6.2 以 `authorizationSync === 3` 为握手条件，拒绝 pre-v1、v1、v2，覆盖 R8-BIZ-2、R8-BIZ-3、R8-ENG-1 的混跑口径。 | `已拍板(覆盖契约)` |
| 2026-12-21 · e1032 | 主人拍板保持项目撤权锁顺序。 | 沿用 §5 全项目有序 `G → S` 原子事务，不拆事务；批 C 以目录收紧与停止解耦、超时游标推进缓解阻塞。 | `仅记录(不改契约)` |

`待拍板(受阻)` 只用于实施碰到新的契约硬冲突或必要环境缺失，例如无法按单写切换或无法得到迁移输入。`已废止` 用于被新决策明确取代的执行变更。已有 0048 继续登记为已发生事实，03 的历史行照实保留。第 1.2 节的迁移例外以 `已拍板(覆盖契约)` 的覆盖条目为准。本文附登记内容供下一阶段回写，当前工作区写入范围为本专题 02 一份文档。

#### R8 尾项收口索引

| 批次 | 本地提交 | 收口范围 | 状态 |
| --- | --- | --- | --- |
| A | `dd67dbd7` | R8-BIZ-1、R8-ENG-7 | 待独立双轴复审 |
| B | `bbe53e68` | R8-ENG-2 | 待独立双轴复审 |
| C | `95fcd9b5` | e1032 拒旧连接、R8-BIZ-4、R8-ENG-3、R8-ENG-5（超时游标推进、目录收紧与停止解耦） | 待独立双轴复审 |
| D | `b1be888e` | R8-ENG-4、R8-ENG-6，对齐 `codeSendQueueAck:603` | 待独立双轴复审 |
| E | `d443a60f` | R8-BIZ-5，4 个浏览器联测脚本的 `hello` 对齐 v3 | 待独立双轴复审 |

#### 交付前 7 项自检结果

| 序号 | 自检项 | 结果与说明 |
| --- | --- | --- |
| 1 | 正式 01、黄金样例与专题范围 | 已核对 01 第 3～8 节，租约、重试额度、队列状态和旧页面发送兜底均已落到矩阵及验收。 |
| 2 | 通俗方案与技术契约一致 | 已核对三条派活规则、停止窗口、历史收口与续接方式。 |
| 3 | 选型决策 | 第 2 节有推荐、最小改动选项和全自动决策记录。沿用现有技术栈。 |
| 4 | 使用效果与三态 | 第 3 节给出成功、空队列、失败输入与输出及 Mermaid 流程。 |
| 5 | 工程、权限和数据红线 | 扩展使用可空列及增量索引。现有权限、工作目录、脱敏、正文及回滚约束纳入设计。 |
| 6 | 可靠性与真实链路点检 | 第 7 节给出六条探针、真实持久状态及查询计划断言。实现后的运行证据与双轴审查随 S4 回填。 |
| 7 | 完整性与待确认事项 | 八类迁移、实施影响和 03 的 4 态登记齐备。待确认项为空，可进入 `wf-plan`。 |
