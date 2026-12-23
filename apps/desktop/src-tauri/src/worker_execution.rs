//! 桌面端执行许可与停工账本（事项 74 · M2/S10）
//! 职责：
//! 1. 执行许可状态机：绑定当前连接代，两端独立单调时钟；从请求发出起 15 秒（等于截止即过期），
//!    旧代/旧序号/晚到帧一律忽略，首请求超时或续期中断即封代并要求停止 Job；
//! 2. 停工账本：执行前把 S9 原键与本次 Job 关联持久落盘，停止时先写停工意图、封该代启动门，
//!    等真实活动进程归零后再写停止事实（已运行且已停 `interrupted`、已证实未启动 `canceled`、缺证保未知）；
//! 3. 停工证据补证：回原中枢后用新的有效主人桌面 sid 与同一安装当前设备证明领取挑战，
//!    先把停止水位持久推进到挑战版本再提交，使用 DPAPI 保护的原安装私钥按规范签名原文签名。
//! 边界声明：本模块不发起 WebSocket 连接，不读取任何明文凭证；所有秘密只在受保护分区密文中流转。

use crate::worker_pairing::{HubTransport, HttpRequest};
use crate::worker_session::{parse_rfc3339_utc_ms, SessionFence};
use crate::worker_storage::{
    base64url_decode, base64url_encode, is_base64url_len, is_canonical_uuid, is_canonical_version,
    sha256_bytes, PartitionStorage, StopLedgerEntry, StopLedgerRecord, StorageError,
};
use serde_json::{json, Map, Value};
use std::collections::HashSet;
use std::fs;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Instant;

/// 执行许可有效期（毫秒）：从本机请求发出时刻起算；等于截止即过期。
pub const EXECUTION_PERMIT_TTL_MS: u64 = 15_000;
/// 续期挑战目标间隔（毫秒）：由 Hub 在确认后约每 5 秒签发新挑战，壳收到即请求。
#[allow(dead_code)]
pub const EXECUTION_PERMIT_RENEW_MS: u64 = 5_000;

/// 单调时钟抽象：生产使用系统单调钟，测试注入可控假钟以精确验证「等于截止即过期」。
pub trait ExecutionClock: Send + Sync {
    fn now_ms(&self) -> u64;
}

/// 系统单调时钟：只使用 `Instant` 相对起点，绝不比较两端墙上时间。
pub struct SystemExecutionClock {
    origin: Instant,
}

impl SystemExecutionClock {
    pub fn new() -> Self {
        Self {
            origin: Instant::now(),
        }
    }
}

impl Default for SystemExecutionClock {
    fn default() -> Self {
        Self::new()
    }
}

impl ExecutionClock for SystemExecutionClock {
    fn now_ms(&self) -> u64 {
        self.origin.elapsed().as_millis() as u64
    }
}

/// 一次本机已发出的执行许可请求（挑战已转发、请求已通过私有管道交 Worker 发往 Hub）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PendingPermitRequest {
    pub sequence: u64,
    pub challenge_id: String,
    pub request_sent_ms: u64,
}

/// 当前已获准且尚未到期的执行许可；`deadline_ms = request_sent_ms + 15_000`。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GrantedPermit {
    pub sequence: u64,
    pub challenge_id: String,
    pub request_sent_ms: u64,
    pub deadline_ms: u64,
}

/// 许可事件处理结果（由看护器翻译成管道写入或停机动作）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PermitAction {
    /// 忽略（不产生任何管道写入或执行许可变化）。
    Ignore(&'static str),
    /// 向 Worker 写下 `permit.request`（Worker 随即向 Hub 发 `worker.permit_request`）。
    SendRequest {
        connection_id: String,
        sequence: u64,
        challenge_id: String,
        request_sent_ms: u64,
    },
    /// 向 Worker 写下 `permit.arm`（武装本机执行门并回确认）。
    Arm {
        connection_id: String,
        sequence: u64,
        challenge_id: String,
        remaining_ms: u64,
        deadline_ms: u64,
    },
    /// 本代已过期/作废：调用方必须封代并停止 Job（晚到帧不得解冻）。
    Expired { reason: &'static str },
}

/// 当前连接代的执行许可状态机（每托管 Worker 实例一份）。
#[derive(Debug, Default)]
pub struct PermitTracker {
    connection_id: Option<String>,
    sealed: bool,
    last_sequence: u64,
    pending: Option<PendingPermitRequest>,
    granted: Option<GrantedPermit>,
    /// 最近一次忽略的晚到/跨代帧原因（供观察口与测试核对）。
    last_ignored: Option<&'static str>,
    ignored_frames: u64,
    armed_events: u64,
    expired_once: bool,
}

impl PermitTracker {
    pub fn new() -> Self {
        Self::default()
    }

    /// 新连接登记确认后绑定连接代：旧代立即退休，执行门保持关闭直到首份许可确认。
    pub fn bind_connection(&mut self, connection_id: &str) {
        if self.connection_id.as_deref() == Some(connection_id) && !self.sealed {
            return;
        }
        self.connection_id = Some(connection_id.to_string());
        self.sealed = false;
        self.last_sequence = 0;
        self.pending = None;
        self.granted = None;
        self.expired_once = false;
    }

    pub fn connection_id(&self) -> Option<&str> {
        self.connection_id.as_deref()
    }

    pub fn is_sealed(&self) -> bool {
        self.sealed
    }

    /// 执行门是否已武装：只有收到本代本序号有效授予并确认过才为真（不等于尚未到期）。
    pub fn armed(&self) -> bool {
        !self.sealed && self.granted.is_some()
    }

    /// 执行门在给定时刻是否仍有效：已武装且严格早于本地截止（等于截止即过期）。
    pub fn gate_open_at(&self, now_ms: u64) -> bool {
        match &self.granted {
            Some(granted) => !self.sealed && now_ms < granted.deadline_ms,
            None => false,
        }
    }

    pub fn armed_sequence(&self) -> Option<u64> {
        self.granted.as_ref().map(|granted| granted.sequence)
    }

    /// 当前有效本地截止：有已获准许可时取最后一次获准请求发出 + 15 秒；否则取首个已发请求 + 15 秒。
    pub fn deadline_ms(&self) -> Option<u64> {
        if let Some(granted) = &self.granted {
            return Some(granted.deadline_ms);
        }
        self.pending
            .as_ref()
            .map(|pending| pending.request_sent_ms.saturating_add(EXECUTION_PERMIT_TTL_MS))
    }

    pub fn last_granted_request_sent_ms(&self) -> Option<u64> {
        self.granted.as_ref().map(|granted| granted.request_sent_ms)
    }

    pub fn pending_request_sent_ms(&self) -> Option<u64> {
        self.pending.as_ref().map(|pending| pending.request_sent_ms)
    }

    pub fn last_ignored(&self) -> Option<&'static str> {
        self.last_ignored
    }

    pub fn ignored_frames(&self) -> u64 {
        self.ignored_frames
    }

    pub fn armed_events(&self) -> u64 {
        self.armed_events
    }

    fn ignore(&mut self, reason: &'static str) -> PermitAction {
        self.last_ignored = Some(reason);
        self.ignored_frames = self.ignored_frames.saturating_add(1);
        PermitAction::Ignore(reason)
    }

    fn expire(&mut self, reason: &'static str) -> PermitAction {
        // 封代：清空待决与已获准许可并保持封存，晚到许可/续期都不能再解冻本代。
        self.sealed = true;
        self.pending = None;
        self.granted = None;
        self.expired_once = true;
        self.last_ignored = Some(reason);
        PermitAction::Expired { reason }
    }

    /// 在事件处理前先检查本地截止（严格早于截止才有效；等于截止即过期）。
    fn evaluate_deadline(&mut self, now_ms: u64) -> Option<PermitAction> {
        if self.sealed || self.connection_id.is_none() {
            return None;
        }
        if let Some(deadline) = self.deadline_ms() {
            if now_ms >= deadline {
                return Some(self.expire("deadline"));
            }
        }
        None
    }

    /// 处理 Hub 经 Worker 转发的 `worker.permit_challenge`。
    pub fn on_challenge(
        &mut self,
        connection_id: &str,
        sequence: u64,
        challenge_id: &str,
        expires_in_ms: u64,
        now_ms: u64,
    ) -> PermitAction {
        if self.sealed {
            return self.ignore("sealed");
        }
        if self.connection_id.as_deref() != Some(connection_id) {
            return self.ignore("connection_mismatch");
        }
        if let Some(expired) = self.evaluate_deadline(now_ms) {
            return expired;
        }
        if sequence == 0 || sequence <= self.last_sequence {
            return self.ignore("stale_sequence");
        }
        if expires_in_ms == 0 {
            return self.ignore("challenge_expired");
        }
        // 收到挑战即发本序号许可请求：本地 15 秒从此刻（请求发出）起算。
        let pending = PendingPermitRequest {
            sequence,
            challenge_id: challenge_id.to_string(),
            request_sent_ms: now_ms,
        };
        self.last_sequence = sequence;
        self.pending = Some(pending.clone());
        PermitAction::SendRequest {
            connection_id: connection_id.to_string(),
            sequence: pending.sequence,
            challenge_id: pending.challenge_id,
            request_sent_ms: pending.request_sent_ms,
        }
    }

    /// 处理 Hub 经 Worker 转发的 `worker.permit_granted`。
    pub fn on_granted(
        &mut self,
        connection_id: &str,
        sequence: u64,
        challenge_id: &str,
        expires_in_ms: u64,
        now_ms: u64,
    ) -> PermitAction {
        if self.sealed {
            return self.ignore("sealed");
        }
        if self.connection_id.as_deref() != Some(connection_id) {
            return self.ignore("old_connection");
        }
        if let Some(expired) = self.evaluate_deadline(now_ms) {
            return expired;
        }
        let Some(pending) = self.pending.clone() else {
            return self.ignore("no_pending_request");
        };
        if pending.sequence != sequence || pending.challenge_id != challenge_id {
            return self.ignore("grant_mismatch");
        }
        if expires_in_ms == 0 {
            return self.ignore("grant_expired");
        }
        // 本地截止只从本机请求发出时刻起算，Hub 剩余期限不延长本机截止。
        let deadline_ms = pending.request_sent_ms.saturating_add(EXECUTION_PERMIT_TTL_MS);
        if now_ms >= deadline_ms {
            return self.expire("deadline");
        }
        self.granted = Some(GrantedPermit {
            sequence,
            challenge_id: challenge_id.to_string(),
            request_sent_ms: pending.request_sent_ms,
            deadline_ms,
        });
        self.pending = None;
        self.armed_events = self.armed_events.saturating_add(1);
        PermitAction::Arm {
            connection_id: connection_id.to_string(),
            sequence,
            challenge_id: challenge_id.to_string(),
            remaining_ms: deadline_ms - now_ms,
            deadline_ms,
        }
    }

    /// 检查本地截止；到期即封代并返回 `Expired`（调用方据此停止 Job）。
    pub fn check_deadline(&mut self, now_ms: u64) -> Option<PermitAction> {
        self.evaluate_deadline(now_ms)
    }

    /// 连接断开、切换、撤销或退出时立即封代；返回此前是否处于武装/等待许可状态。
    pub fn seal(&mut self, reason: &'static str) -> bool {
        let was_active = self.granted.is_some() || self.pending.is_some();
        if !self.sealed {
            self.sealed = true;
            self.pending = None;
            self.granted = None;
            self.last_ignored = Some(reason);
        }
        was_active
    }

    pub fn was_sealed_after_expiry(&self) -> bool {
        self.expired_once
    }
}

// ---------------------------------------------------------------------------
// 停工账本：分区受保护密文 + 兼容原派发收据账本的开始执行证明
// ---------------------------------------------------------------------------

/// 分区级停工账本存取（串行化读改写，任何写入失败都显式返回错误）。
#[derive(Default)]
pub struct StopLedgerStore {
    lock: Mutex<()>,
}

impl StopLedgerStore {
    pub fn new() -> Self {
        Self::default()
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, ()> {
        self.lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// 读取当前账本快照（不改写）。
    pub fn snapshot(&self, partition: &PartitionStorage) -> Result<StopLedgerRecord, StorageError> {
        let _guard = self.lock();
        partition.load_stop_ledger()
    }

    /// 串行读改写；只有保存成功才返回业务结果，写失败不宣称任何状态变化。
    fn mutate<T>(
        &self,
        partition: &PartitionStorage,
        f: impl FnOnce(&mut StopLedgerRecord) -> Result<T, StorageError>,
    ) -> Result<T, StorageError> {
        let _guard = self.lock();
        let mut record = partition.load_stop_ledger()?;
        let result = f(&mut record)?;
        record.prune();
        record.validate()?;
        partition.save_stop_ledger(&record)?;
        Ok(result)
    }
}

/// 记录一次执行前登记（`job.accepted`）：在放行执行前把原键与本次 Job 关联持久写入账本。
pub fn ledger_accept_job(
    store: &StopLedgerStore,
    partition: &PartitionStorage,
    input: &LedgerAcceptInput<'_>,
    now_iso: &str,
) -> Result<StopLedgerEntry, StorageError> {
    store.mutate(partition, |record| {
        if let Some(existing) = record
            .entries
            .iter_mut()
            .find(|entry| entry.run_id == input.run_id)
        {
            if existing.receipt_store_id != input.receipt_store_id
                || existing.session_id != input.session_id
                || existing.client_msg_id != input.client_msg_id
                || existing.dispatch_seq != input.dispatch_seq
            {
                return Err(StorageError::new(
                    crate::worker_storage::StorageErrorKind::ContextMismatch,
                    "执行前登记与原账本同运行标识不一致",
                ));
            }
            return Ok(existing.clone());
        }
        let entry = StopLedgerEntry {
            install_id: input.install_id.to_string(),
            receipt_store_id: input.receipt_store_id.to_string(),
            session_id: input.session_id.to_string(),
            client_msg_id: input.client_msg_id.to_string(),
            dispatch_seq: input.dispatch_seq.to_string(),
            run_id: input.run_id.to_string(),
            stop_epoch: input.stop_epoch.to_string(),
            connection_id: input.connection_id.to_string(),
            phase: "accepted".to_string(),
            accepted_at: now_iso.to_string(),
            started_at: None,
            finished_at: None,
            finish_outcome: None,
            stop_intent_at: None,
            stop_reason: None,
            stop_zero_at: None,
            outcome: None,
            outcome_basis: None,
            stop_watermark: "0".to_string(),
            hub_stop_epoch: None,
            evidence_digest: None,
            confirmation: "unconfirmed".to_string(),
            hub_receipt_id: None,
            confirmed_at: None,
            last_error: None,
            updated_at: now_iso.to_string(),
        };
        entry.validate()?;
        record.entries.push(entry.clone());
        Ok(entry)
    })
}

/// `job.accepted` 的输入字段（全部为 S9 原键 + 当前连接代）。
pub struct LedgerAcceptInput<'a> {
    pub install_id: &'a str,
    pub connection_id: &'a str,
    pub receipt_store_id: &'a str,
    pub session_id: &'a str,
    pub client_msg_id: &'a str,
    pub dispatch_seq: &'a str,
    pub run_id: &'a str,
    pub stop_epoch: &'a str,
}

/// 记录开始执行证明（`job.started`）：只有收到本信号或 Worker 收据账本记录 `startedAt` 才按已运行处理。
pub fn ledger_mark_started(
    store: &StopLedgerStore,
    partition: &PartitionStorage,
    install_id: &str,
    run_id: &str,
    now_iso: &str,
) -> Result<bool, StorageError> {
    store.mutate(partition, |record| {
        let Some(entry) = record
            .entries
            .iter_mut()
            .find(|entry| entry.run_id == run_id && entry.install_id == install_id)
        else {
            return Ok(false);
        };
        if entry.phase == "finished" || entry.phase == "stopped" {
            return Ok(false);
        }
        if entry.started_at.is_none() {
            entry.started_at = Some(now_iso.to_string());
        }
        if entry.phase == "accepted" {
            entry.phase = "started".to_string();
        }
        entry.updated_at = now_iso.to_string();
        Ok(true)
    })
}

/// 记录本轮自然结束（`job.finished`）：已处于停止流程的条目保留停止阶段，只补充完成事实。
pub fn ledger_mark_finished(
    store: &StopLedgerStore,
    partition: &PartitionStorage,
    install_id: &str,
    run_id: &str,
    outcome: &str,
    now_iso: &str,
) -> Result<bool, StorageError> {
    store.mutate(partition, |record| {
        let Some(entry) = record
            .entries
            .iter_mut()
            .find(|entry| entry.run_id == run_id && entry.install_id == install_id)
        else {
            return Ok(false);
        };
        entry.finished_at = Some(now_iso.to_string());
        entry.finish_outcome = Some(outcome.to_string());
        if entry.phase == "accepted" || entry.phase == "started" {
            entry.phase = "finished".to_string();
        }
        entry.updated_at = now_iso.to_string();
        Ok(true)
    })
}

/// 停止第一步：封该代启动门并原子落盘停工意图（必须在终止进程/写停止结果之前成功）。
pub fn ledger_begin_stop(
    store: &StopLedgerStore,
    partition: &PartitionStorage,
    install_id: &str,
    connection_id: &str,
    reason: &str,
    now_iso: &str,
) -> Result<usize, StorageError> {
    if connection_id.is_empty() {
        return Ok(0);
    }
    store.mutate(partition, |record| {
        let mut changed = 0usize;
        for entry in record.entries.iter_mut() {
            if entry.install_id != install_id
                || entry.connection_id != connection_id
                || !entry.is_active_for_stop()
            {
                continue;
            }
            if entry.stop_intent_at.is_none() {
                entry.stop_intent_at = Some(now_iso.to_string());
            }
            entry.stop_reason = Some(reason.to_string());
            entry.phase = "stopping".to_string();
            entry.updated_at = now_iso.to_string();
            changed += 1;
        }
        Ok(changed)
    })
}

/// 从 Worker 的派发收据账本（`dispatch-receipts.json`）读取的不可变视图。
#[derive(Debug, Clone)]
pub struct WorkerReceiptView {
    pub store_id: String,
    pub install_id: String,
    pub receipts: Vec<WorkerReceipt>,
}

#[derive(Debug, Clone)]
pub struct WorkerReceipt {
    pub session_id: String,
    pub client_msg_id: String,
    pub dispatch_seq: String,
    pub run_id: String,
    pub started_at: Option<String>,
}

impl WorkerReceiptView {
    pub fn find(&self, entry: &StopLedgerEntry) -> Option<&WorkerReceipt> {
        self.receipts.iter().find(|receipt| {
            receipt.session_id == entry.session_id
                && receipt.client_msg_id == entry.client_msg_id
                && receipt.dispatch_seq == entry.dispatch_seq
                && receipt.run_id == entry.run_id
        })
    }
}

/// 严格解析 Worker 派发收据账本；文件缺失、损坏、安装号/账本号不符均返回 `None`（视为缺证，保持未知）。
pub fn read_worker_receipts(worker_home: &Path, install_id: &str) -> Option<WorkerReceiptView> {
    let raw = fs::read(worker_home.join("dispatch-receipts.json")).ok()?;
    if raw.len() > 4 * 1024 * 1024 {
        return None;
    }
    let value: Value = serde_json::from_slice(&raw).ok()?;
    let object = value.as_object()?;
    if object.get("version").and_then(Value::as_u64) != Some(1) {
        return None;
    }
    if object.get("installId").and_then(Value::as_str) != Some(install_id) {
        return None;
    }
    let store_id = object.get("id").and_then(Value::as_str)?;
    if !is_canonical_uuid(store_id) {
        return None;
    }
    let receipts_value = object.get("receipts")?.as_array()?;
    let mut receipts = Vec::with_capacity(receipts_value.len());
    for item in receipts_value {
        let receipt = item.as_object()?;
        let field = |name: &str| receipt.get(name).and_then(Value::as_str);
        let session_id = field("sessionId")?;
        let client_msg_id = field("clientMsgId")?;
        let dispatch_seq = field("dispatchSeq")?;
        let run_id = field("runId")?;
        if !is_canonical_uuid(session_id)
            || client_msg_id.is_empty()
            || !is_canonical_version(dispatch_seq)
            || !is_canonical_uuid(run_id)
        {
            return None;
        }
        let started_at = match receipt.get("startedAt") {
            None | Some(Value::Null) => None,
            Some(Value::String(text)) if !text.is_empty() => Some(text.clone()),
            _ => return None,
        };
        receipts.push(WorkerReceipt {
            session_id: session_id.to_string(),
            client_msg_id: client_msg_id.to_string(),
            dispatch_seq: dispatch_seq.to_string(),
            run_id: run_id.to_string(),
            started_at,
        });
    }
    Some(WorkerReceiptView {
        store_id: store_id.to_string(),
        install_id: install_id.to_string(),
        receipts,
    })
}

/// 停止第二步（只在真实活动进程归零后调用）：写停止事实与证据摘要。
///
/// - 已有开始执行证明（壳账本 `startedAt`、本进程观察到 `job.started` 或 Worker 收据 `startedAt`）→ `interrupted`；
/// - 收据账本完整且证明该输入从未开始（同键收据存在且无 `startedAt`）→ `canceled`；
/// - 收据账本缺失/损坏/不匹配等缺证情况 → `unknown`（绝不冒充已停）。
pub fn ledger_finalize_stop(
    store: &StopLedgerStore,
    partition: &PartitionStorage,
    worker_home: &Path,
    install_id: &str,
    connection_id: &str,
    observed_started: &HashSet<String>,
    now_iso: &str,
) -> Result<usize, StorageError> {
    ledger_finalize_stop_with_proof(
        store,
        partition,
        worker_home,
        install_id,
        connection_id,
        observed_started,
        true,
        now_iso,
    )
}

/// 带原 Job 归零证明的停止收口。
///
/// 只有 `zero_confirmed == true` 才允许写 `stop_zero_at` 与可上报结果；
/// 若仍缺原 Job 归零证据，则只把活动条目保留在 `stopping` 并记录 `unknown`，
/// 不写归零时间、不产出可提交证据，等待后续可核验时再行收口（绝不伪造已停或重复执行）。
pub fn ledger_finalize_stop_with_proof(
    store: &StopLedgerStore,
    partition: &PartitionStorage,
    worker_home: &Path,
    install_id: &str,
    connection_id: &str,
    observed_started: &HashSet<String>,
    zero_confirmed: bool,
    now_iso: &str,
) -> Result<usize, StorageError> {
    if connection_id.is_empty() {
        return Ok(0);
    }
    let receipt_view = if zero_confirmed {
        read_worker_receipts(worker_home, install_id)
    } else {
        None
    };
    let result = store.mutate(partition, |record| {
        let mut finalized = 0usize;
        for entry in record.entries.iter_mut() {
            if entry.install_id != install_id
                || entry.connection_id != connection_id
                || !entry.is_active_for_stop()
            {
                continue;
            }
            if !zero_confirmed {
                // 缺原 Job 归零证明：只保留恢复入口与未知事实，绝不写停止时间或证据摘要。
                if entry.stop_intent_at.is_none() {
                    entry.stop_intent_at = Some(now_iso.to_string());
                }
                entry.phase = "stopping".to_string();
                entry.stop_zero_at = None;
                entry.outcome = Some("unknown".to_string());
                entry.outcome_basis = Some("insufficient_evidence".to_string());
                entry.evidence_digest = None;
                entry.last_error = Some("stop_zero_unconfirmed".to_string());
                entry.updated_at = now_iso.to_string();
                finalized += 1;
                continue;
            }
            let observed = entry.started_at.is_some() || observed_started.contains(&entry.run_id);
            let receipt_evidence = receipt_view.as_ref().and_then(|view| {
                if view.store_id != entry.receipt_store_id {
                    None
                } else {
                    view.find(entry).cloned()
                }
            });
            let (outcome, basis) = if observed
                || receipt_evidence
                    .as_ref()
                    .map(|receipt| receipt.started_at.is_some())
                    .unwrap_or(false)
            {
                ("interrupted", "executed_and_stopped")
            } else if receipt_evidence.is_some() {
                ("canceled", "proven_not_started")
            } else {
                ("unknown", "insufficient_evidence")
            };
            entry.stop_zero_at = Some(now_iso.to_string());
            entry.phase = "stopped".to_string();
            entry.outcome = Some(outcome.to_string());
            entry.outcome_basis = Some(basis.to_string());
            entry.evidence_digest = Some(compute_evidence_digest(entry));
            entry.last_error = None;
            entry.updated_at = now_iso.to_string();
            finalized += 1;
        }
        Ok(finalized)
    })?;
    if zero_confirmed {
        let _ = write_pending_stop_marker(store, partition, worker_home);
    }
    Ok(result)
}

/// 证据摘要：对稳定字段顺序的紧凑 JSON 做 SHA-256，取 32 字节 base64url（43 字符），纳入规范签名。
pub fn compute_evidence_digest(entry: &StopLedgerEntry) -> String {
    let canonical = format!(
        "{{\"version\":1,\"installId\":{},\"connectionId\":{},\"receiptStoreId\":{},\"sessionId\":{},\"clientMsgId\":{},\"dispatchSeq\":{},\"runId\":{},\"stopEpoch\":{},\"outcome\":{},\"basis\":{},\"stopZero\":true}}",
        json_string(&entry.install_id),
        json_string(&entry.connection_id),
        json_string(&entry.receipt_store_id),
        json_string(&entry.session_id),
        json_string(&entry.client_msg_id),
        json_string(&entry.dispatch_seq),
        json_string(&entry.run_id),
        json_string(&entry.stop_epoch),
        json_string(entry.outcome.as_deref().unwrap_or("unknown")),
        json_string(entry.outcome_basis.as_deref().unwrap_or("insufficient_evidence")),
    );
    base64url_encode(&sha256_bytes(canonical.as_bytes()))
}

fn json_string(value: &str) -> String {
    serde_json::to_string(value).unwrap_or_else(|_| "\"\"".to_string())
}

/// Worker 启动时读取的待补证会话清单文件名（非秘密标识，位于本分区 Worker 运行目录）。
pub const PENDING_STOP_MARKER_FILE: &str = "pending-stop-evidence.json";

/// 把当前账本里仍待补证的会话写入 Worker 运行目录，供其拒绝用普通 abort_ack 替代停工证据。
pub fn write_pending_stop_marker(
    store: &StopLedgerStore,
    partition: &PartitionStorage,
    worker_home: &Path,
) -> Result<(), StorageError> {
    let record = store.snapshot(partition)?;
    let mut sessions: Vec<String> = record
        .entries
        .iter()
        .filter(|entry| entry.needs_evidence())
        .map(|entry| entry.session_id.clone())
        .collect();
    sessions.sort();
    sessions.dedup();
    let payload = json!({
        "version": 1,
        "sessions": sessions,
    });
    let bytes = serde_json::to_vec(&payload)
        .map_err(|_| StorageError::new(crate::worker_storage::StorageErrorKind::Corrupt, "序列化待补证清单失败"))?;
    fs::create_dir_all(worker_home)
        .map_err(|_| StorageError::new(crate::worker_storage::StorageErrorKind::Io, "创建 Worker 运行目录失败"))?;
    let target = worker_home.join(PENDING_STOP_MARKER_FILE);
    let temp = worker_home.join(format!(
        ".{PENDING_STOP_MARKER_FILE}.{}.{}.tmp",
        std::process::id(),
        MARKER_COUNTER.fetch_add(1, Ordering::Relaxed)
    ));
    let result = (|| -> Result<(), StorageError> {
        fs::write(&temp, &bytes)
            .map_err(|_| StorageError::new(crate::worker_storage::StorageErrorKind::Io, "写入待补证清单失败"))?;
        fs::rename(&temp, &target)
            .map_err(|_| StorageError::new(crate::worker_storage::StorageErrorKind::Io, "替换待补证清单失败"))?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temp);
    }
    result
}

static MARKER_COUNTER: AtomicU64 = AtomicU64::new(0);

// ---------------------------------------------------------------------------
// 停工证据补证：领取挑战 → 核对签名原文 → 先持久推进停止水位 → 规范签名 → 提交
// ---------------------------------------------------------------------------

/// 补证结果摘要（供集成测试与诊断直接驱动整批补证，不含任何秘密或签名）。
#[allow(dead_code)]
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct StopEvidenceReport {
    pub attempted: usize,
    pub confirmed: usize,
    pub skipped: usize,
    pub failed: usize,
    pub last_error: Option<String>,
}

/// 补证依赖的当前会话材料（全部来自壳内存与 DPAPI 分区；调用方保证属于当前代际）。
pub struct StopEvidenceContext<'a> {
    pub partition: &'a PartitionStorage,
    pub worker_home: &'a Path,
    pub install_id: &'a str,
    pub access_token: &'a str,
    pub fence: &'a SessionFence,
    pub credential_secret: &'a str,
    pub credential_revision: u64,
    pub signing_key: &'a crate::worker_storage::SigningKeyMaterial,
    pub transport: &'a dyn HubTransport,
    pub store: &'a StopLedgerStore,
}

/// 一次补证操作的结果；只有 `Confirmed` 才代表中枢已封口原输入。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StopEvidenceStep {
    NotNeeded,
    Confirmed {
        run_id: String,
        session_id: String,
        stop_epoch: String,
        outcome: String,
    },
    Failed {
        run_id: String,
        code: String,
    },
}

fn value_str<'a>(object: &'a Map<String, Value>, key: &str) -> Option<&'a str> {
    object.get(key).and_then(Value::as_str)
}

fn value_u64(object: &Map<String, Value>, key: &str) -> Option<u64> {
    match object.get(key) {
        Some(Value::Number(number)) => number.as_u64(),
        Some(Value::String(text)) if is_canonical_version(text) => text.parse::<u64>().ok(),
        _ => None,
    }
}

fn exact_keys(object: &Map<String, Value>, expected: &[&str]) -> bool {
    object.len() == expected.len() && expected.iter().all(|key| object.contains_key(*key))
}

fn api_error_code(status: u16, body: &[u8]) -> String {
    let code = serde_json::from_slice::<Value>(body)
        .ok()
        .and_then(|value| {
            value
                .get("error")
                .and_then(|error| error.get("code"))
                .and_then(Value::as_str)
                .map(str::to_string)
        });
    match (status, code) {
        (status, Some(code)) => format!("http_{status}_{code}"),
        (status, None) => format!("http_{status}"),
    }
}

struct StopEvidenceHttp<'a> {
    ctx: &'a StopEvidenceContext<'a>,
}

impl<'a> StopEvidenceHttp<'a> {
    fn post(&self, body: &Value) -> Result<(u16, Value), (String, Option<String>)> {
        let body_bytes = serde_json::to_vec(body).map_err(|_| ("encode_failed".to_string(), None))?;
        let request = HttpRequest {
            method: "POST",
            url: format!(
                "{}/api/v1/code/worker-devices/{}/stop-evidence",
                self.ctx.fence.base.trim_end_matches('/'),
                self.ctx.install_id
            ),
            headers: vec![
                ("Accept".to_string(), "application/json".to_string()),
                (
                    "Authorization".to_string(),
                    format!("Bearer {}", self.ctx.access_token),
                ),
                ("Content-Type".to_string(), "application/json".to_string()),
            ],
            body: Some(body_bytes),
        };
        let response = self
            .ctx
            .transport
            .send(&request)
            .map_err(|error| (format!("transport_{:?}", error.kind), None))?;
        let status = response.status;
        let parsed: Value = serde_json::from_slice(&response.body).unwrap_or(Value::Null);
        if status != 200 {
            return Err((api_error_code(status, &response.body), None));
        }
        let object = parsed.as_object().ok_or(("protocol_failed".to_string(), None))?;
        if object.get("ok").and_then(Value::as_bool) != Some(true) {
            return Err(("protocol_failed".to_string(), None));
        }
        let data = object
            .get("data")
            .cloned()
            .ok_or(("protocol_failed".to_string(), None))?;
        Ok((status, data))
    }
}

/// 核对 Hub 下发的 `worker_device_stop_evidence` 签名字段与当前请求完全一致，返回规范挑战原文文本。
fn verify_stop_evidence_signing_text(
    ctx: &StopEvidenceContext<'_>,
    entry: &StopLedgerEntry,
    challenge: &Map<String, Value>,
    challenge_id: &str,
    stop_epoch: &str,
    stop_watermark: &str,
    signing_bytes_b64: &str,
) -> Result<String, String> {
    let decoded = base64url_decode(signing_bytes_b64).map_err(|_| "challenge_encoding_invalid".to_string())?;
    let text = String::from_utf8(decoded).map_err(|_| "challenge_encoding_invalid".to_string())?;
    if !text.starts_with('{') || !text.ends_with('}') || text.contains('\n') || text.contains('\r') {
        return Err("challenge_encoding_invalid".to_string());
    }
    let value: Value = serde_json::from_str(&text).map_err(|_| "challenge_json_invalid".to_string())?;
    let object = value.as_object().ok_or_else(|| "challenge_json_invalid".to_string())?;
    if !exact_keys(
        object,
        &[
            "version",
            "purpose",
            "nonce",
            "service",
            "dataEpoch",
            "ownerId",
            "sid",
            "installId",
            "publicKeyFingerprint",
            "expectedRevision",
            "receiptStoreId",
            "sessionId",
            "clientMsgId",
            "dispatchSeq",
            "runId",
            "stopEpoch",
        ],
    ) {
        return Err("challenge_fields_invalid".to_string());
    }
    if value_u64(object, "version") != Some(1)
        || value_str(object, "purpose") != Some("stopEvidence")
        || value_str(object, "service") != Some("nbot-hub")
    {
        return Err("challenge_fields_invalid".to_string());
    }
    let nonce = value_str(object, "nonce").unwrap_or("");
    if !is_base64url_len(nonce, 43) {
        return Err("challenge_fields_invalid".to_string());
    }
    let public_raw = base64url_decode(&ctx.signing_key.public_key)
        .map_err(|_| "signing_key_invalid".to_string())?;
    if public_raw.len() != 32 {
        return Err("signing_key_invalid".to_string());
    }
    let mut public_bytes = [0u8; 32];
    public_bytes.copy_from_slice(&public_raw);
    let expected_fingerprint = crate::worker_session::public_key_fingerprint(&public_bytes);
    if value_str(object, "publicKeyFingerprint") != Some(expected_fingerprint.as_str()) {
        return Err("challenge_key_mismatch".to_string());
    }
    if value_str(object, "dataEpoch") != Some(ctx.fence.data_epoch.as_str())
        || value_str(object, "ownerId") != Some(ctx.fence.user_id.as_str())
        || value_str(object, "sid") != Some(ctx.fence.sid.as_str())
        || value_str(object, "installId") != Some(entry.install_id.as_str())
        || value_str(object, "installId") != Some(ctx.install_id)
        || value_u64(object, "expectedRevision") != Some(ctx.credential_revision)
    {
        return Err("challenge_context_mismatch".to_string());
    }
    if value_str(object, "receiptStoreId") != Some(entry.receipt_store_id.as_str())
        || value_str(object, "sessionId") != Some(entry.session_id.as_str())
        || value_str(object, "clientMsgId") != Some(entry.client_msg_id.as_str())
        || value_str(object, "dispatchSeq") != Some(entry.dispatch_seq.as_str())
        || value_str(object, "runId") != Some(entry.run_id.as_str())
        || value_str(object, "stopEpoch") != Some(stop_epoch)
        || stop_epoch != stop_watermark
        || value_str(challenge, "challengeId") != Some(challenge_id)
    {
        return Err("challenge_target_mismatch".to_string());
    }
    Ok(text)
}

/// 构造规范提交签名原文：挑战原文全部字段 + `outcome` / `stopWatermark` / `evidenceDigest`（与共享契约字段顺序一致）。
pub fn build_stop_evidence_submission_text(
    challenge_text: &str,
    outcome: &str,
    stop_watermark: &str,
    evidence_digest: &str,
) -> Result<String, String> {
    if !matches!(outcome, "interrupted" | "canceled") {
        return Err("outcome_invalid".to_string());
    }
    if !is_canonical_version(stop_watermark) || stop_watermark == "0" {
        return Err("watermark_invalid".to_string());
    }
    if !is_base64url_len(evidence_digest, 43) {
        return Err("digest_invalid".to_string());
    }
    let Some(prefix) = challenge_text.strip_suffix('}') else {
        return Err("challenge_encoding_invalid".to_string());
    };
    Ok(format!(
        "{prefix},\"outcome\":\"{outcome}\",\"stopWatermark\":\"{stop_watermark}\",\"evidenceDigest\":\"{evidence_digest}\"}}"
    ))
}

/// 对单条已停止记录执行一次两步补证；任何落盘失败都中止提交，绝不冒充已停。
pub fn reconcile_stop_evidence_entry(
    ctx: &StopEvidenceContext<'_>,
    run_id: &str,
) -> StopEvidenceStep {
    let record = match ctx.store.snapshot(ctx.partition) {
        Ok(record) => record,
        Err(_) => {
            return StopEvidenceStep::Failed {
                run_id: run_id.to_string(),
                code: "ledger_unreadable".to_string(),
            }
        }
    };
    let Some(entry) = record
        .entries
        .iter()
        .find(|entry| entry.run_id == run_id)
        .cloned()
    else {
        return StopEvidenceStep::NotNeeded;
    };
    if !entry.needs_evidence() || entry.install_id != ctx.install_id {
        return StopEvidenceStep::NotNeeded;
    }
    let (Some(outcome), Some(evidence_digest)) = (entry.outcome.clone(), entry.evidence_digest.clone())
    else {
        return StopEvidenceStep::NotNeeded;
    };
    let http = StopEvidenceHttp { ctx };
    let challenge_body = json!({
        "expectedRevision": ctx.credential_revision,
        "credential": ctx.credential_secret,
        "receiptStoreId": entry.receipt_store_id,
        "sessionId": entry.session_id,
        "clientMsgId": entry.client_msg_id,
        "dispatchSeq": entry.dispatch_seq,
        "runId": entry.run_id,
    });
    let (_, challenge_data) = match http.post(&challenge_body) {
        Ok(result) => result,
        Err((code, _)) => {
            record_stop_evidence_error(ctx, run_id, &code);
            return StopEvidenceStep::Failed {
                run_id: run_id.to_string(),
                code,
            };
        }
    };
    let Some(challenge) = challenge_data.as_object() else {
        record_stop_evidence_error(ctx, run_id, "challenge_response_invalid");
        return StopEvidenceStep::Failed {
            run_id: run_id.to_string(),
            code: "challenge_response_invalid".to_string(),
        };
    };
    let challenge_id = value_str(challenge, "challengeId").unwrap_or("");
    let stop_epoch = value_str(challenge, "stopEpoch").unwrap_or("");
    let stop_watermark = value_str(challenge, "stopWatermark").unwrap_or("");
    let signing_bytes = value_str(challenge, "signingBytes").unwrap_or("");
    let expires_at = value_str(challenge, "expiresAt").unwrap_or("");
    let challenge_valid = is_canonical_uuid(challenge_id)
        && is_canonical_version(stop_epoch)
        && stop_epoch != "0"
        && is_canonical_version(stop_watermark)
        && value_str(challenge, "installId") == Some(entry.install_id.as_str())
        && value_u64(challenge, "expectedRevision") == Some(ctx.credential_revision)
        && value_str(challenge, "receiptStoreId") == Some(entry.receipt_store_id.as_str())
        && value_str(challenge, "sessionId") == Some(entry.session_id.as_str())
        && value_str(challenge, "clientMsgId") == Some(entry.client_msg_id.as_str())
        && value_str(challenge, "dispatchSeq") == Some(entry.dispatch_seq.as_str())
        && value_str(challenge, "runId") == Some(entry.run_id.as_str())
        && !signing_bytes.is_empty();
    if !challenge_valid {
        record_stop_evidence_error(ctx, run_id, "challenge_response_invalid");
        return StopEvidenceStep::Failed {
            run_id: run_id.to_string(),
            code: "challenge_response_invalid".to_string(),
        };
    }
    match parse_rfc3339_utc_ms(expires_at) {
        Ok(expires_ms) => {
            let now_ms = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|duration| duration.as_millis())
                .unwrap_or(0);
            if expires_ms <= now_ms {
                record_stop_evidence_error(ctx, run_id, "challenge_expired");
                return StopEvidenceStep::Failed {
                    run_id: run_id.to_string(),
                    code: "challenge_expired".to_string(),
                };
            }
        }
        Err(_) => {
            record_stop_evidence_error(ctx, run_id, "challenge_expires_invalid");
            return StopEvidenceStep::Failed {
                run_id: run_id.to_string(),
                code: "challenge_expires_invalid".to_string(),
            };
        }
    }
    let challenge_text = match verify_stop_evidence_signing_text(
        ctx,
        &entry,
        challenge,
        challenge_id,
        stop_epoch,
        stop_watermark,
        signing_bytes,
    ) {
        Ok(text) => text,
        Err(code) => {
            record_stop_evidence_error(ctx, run_id, &code);
            return StopEvidenceStep::Failed {
                run_id: run_id.to_string(),
                code,
            };
        }
    };
    // 先持久推进停止水位到原轮挑战版本（水位只能单调递增）；落盘失败即中止，绝不提交。
    let watermark_value: u64 = match stop_watermark.parse::<u64>() {
        Ok(value) if value > 0 => value,
        _ => {
            record_stop_evidence_error(ctx, run_id, "watermark_invalid");
            return StopEvidenceStep::Failed {
                run_id: run_id.to_string(),
                code: "watermark_invalid".to_string(),
            };
        }
    };
    let now_iso = crate::worker_session::now_utc_iso();
    let persisted = ctx.store.mutate(ctx.partition, |record| {
        let Some(current) = record.entries.iter_mut().find(|item| item.run_id == run_id) else {
            return Err(StorageError::new(
                crate::worker_storage::StorageErrorKind::Corrupt,
                "停工账本条目在补证期间消失",
            ));
        };
        let current_watermark: u64 = current.stop_watermark.parse::<u64>().unwrap_or(0);
        if watermark_value < current_watermark {
            return Err(StorageError::new(
                crate::worker_storage::StorageErrorKind::ContextMismatch,
                "停止水位不可回退",
            ));
        }
        if watermark_value > current_watermark {
            current.stop_watermark = stop_watermark.to_string();
        }
        current.hub_stop_epoch = Some(stop_epoch.to_string());
        current.updated_at = now_iso.clone();
        Ok(())
    });
    if persisted.is_err() {
        // 水位未落盘：不提交（不能把未持久化的水位冒充已确认）。
        return StopEvidenceStep::Failed {
            run_id: run_id.to_string(),
            code: "watermark_persist_failed".to_string(),
        };
    }
    let submission_text = match build_stop_evidence_submission_text(
        &challenge_text,
        &outcome,
        stop_watermark,
        &evidence_digest,
    ) {
        Ok(text) => text,
        Err(code) => {
            record_stop_evidence_error(ctx, run_id, &code);
            return StopEvidenceStep::Failed {
                run_id: run_id.to_string(),
                code,
            };
        }
    };
    let signature = match crate::worker_pairing::sign_installation_message(
        ctx.signing_key,
        submission_text.as_bytes(),
    ) {
        Ok(signature) => signature,
        Err(_) => {
            record_stop_evidence_error(ctx, run_id, "sign_failed");
            return StopEvidenceStep::Failed {
                run_id: run_id.to_string(),
                code: "sign_failed".to_string(),
            };
        }
    };
    let submit_body = json!({
        "expectedRevision": ctx.credential_revision,
        "credential": ctx.credential_secret,
        "receiptStoreId": entry.receipt_store_id,
        "sessionId": entry.session_id,
        "clientMsgId": entry.client_msg_id,
        "dispatchSeq": entry.dispatch_seq,
        "runId": entry.run_id,
        "challengeId": challenge_id,
        "stopEpoch": stop_epoch,
        "stopWatermark": stop_watermark,
        "outcome": outcome,
        "evidenceDigest": evidence_digest,
        "signature": signature,
    });
    let (_, receipt_data) = match http.post(&submit_body) {
        Ok(result) => result,
        Err((code, _)) => {
            record_stop_evidence_error(ctx, run_id, &code);
            return StopEvidenceStep::Failed {
                run_id: run_id.to_string(),
                code,
            };
        }
    };
    let Some(receipt) = receipt_data.as_object() else {
        record_stop_evidence_error(ctx, run_id, "receipt_invalid");
        return StopEvidenceStep::Failed {
            run_id: run_id.to_string(),
            code: "receipt_invalid".to_string(),
        };
    };
    let receipt_id = value_str(receipt, "receiptId").unwrap_or("");
    let receipt_valid = receipt.get("applied").and_then(Value::as_bool) == Some(true)
        && is_canonical_uuid(receipt_id)
        && value_str(receipt, "outcome") == Some(outcome.as_str())
        && value_str(receipt, "sessionId") == Some(entry.session_id.as_str())
        && value_str(receipt, "clientMsgId") == Some(entry.client_msg_id.as_str())
        && value_str(receipt, "dispatchSeq") == Some(entry.dispatch_seq.as_str())
        && value_str(receipt, "runId") == Some(entry.run_id.as_str())
        && value_str(receipt, "stopEpoch") == Some(stop_epoch)
        && value_str(receipt, "stopWatermark") == Some(stop_watermark);
    if !receipt_valid {
        record_stop_evidence_error(ctx, run_id, "receipt_invalid");
        return StopEvidenceStep::Failed {
            run_id: run_id.to_string(),
            code: "receipt_invalid".to_string(),
        };
    }
    let confirmed_at = now_iso;
    let saved = ctx.store.mutate(ctx.partition, |record| {
        let Some(current) = record.entries.iter_mut().find(|item| item.run_id == run_id) else {
            return Err(StorageError::new(
                crate::worker_storage::StorageErrorKind::Corrupt,
                "停工账本条目在提交确认期间消失",
            ));
        };
        current.confirmation = "confirmed".to_string();
        current.hub_receipt_id = Some(receipt_id.to_string());
        current.confirmed_at = Some(confirmed_at.clone());
        current.hub_stop_epoch = Some(stop_epoch.to_string());
        current.last_error = None;
        current.updated_at = confirmed_at.clone();
        Ok(())
    });
    let _ = write_pending_stop_marker(ctx.store, ctx.partition, ctx.worker_home);
    if saved.is_err() {
        // 确认回执落盘失败不得冒充已确认：尽力记录领域错误码后按失败回报，待下次补证重试。
        record_stop_evidence_error(ctx, run_id, "confirm_persist_failed");
        return StopEvidenceStep::Failed {
            run_id: run_id.to_string(),
            code: "confirm_persist_failed".to_string(),
        };
    }
    StopEvidenceStep::Confirmed {
        run_id: run_id.to_string(),
        session_id: entry.session_id.clone(),
        stop_epoch: stop_epoch.to_string(),
        outcome,
    }
}

fn record_stop_evidence_error(ctx: &StopEvidenceContext<'_>, run_id: &str, code: &str) {
    let now_iso = crate::worker_session::now_utc_iso();
    let _ = ctx.store.mutate(ctx.partition, |record| {
        if let Some(entry) = record.entries.iter_mut().find(|item| item.run_id == run_id) {
            entry.last_error = Some(code.chars().take(120).collect());
            entry.updated_at = now_iso.clone();
        }
        Ok(())
    });
}

/// 处理当前账本里全部待补证条目的顺序补证；每条独立尝试，单条失败不阻塞其他条目。
#[allow(dead_code)]
pub fn reconcile_pending_stop_evidence(ctx: &StopEvidenceContext<'_>) -> StopEvidenceReport {
    let mut report = StopEvidenceReport::default();
    let record = match ctx.store.snapshot(ctx.partition) {
        Ok(record) => record,
        Err(_) => {
            report.failed += 1;
            report.last_error = Some("ledger_unreadable".to_string());
            return report;
        }
    };
    for entry in record.entries.iter() {
        if entry.install_id != ctx.install_id {
            continue;
        }
        if !entry.needs_evidence() {
            if entry.phase == "stopped" && entry.confirmation != "confirmed" {
                report.skipped += 1;
            }
            continue;
        }
        report.attempted += 1;
        match reconcile_stop_evidence_entry(ctx, &entry.run_id) {
            StopEvidenceStep::Confirmed { .. } => report.confirmed += 1,
            StopEvidenceStep::NotNeeded => report.skipped += 1,
            StopEvidenceStep::Failed { code, .. } => {
                report.failed += 1;
                report.last_error = Some(code);
            }
        }
    }
    report
}

/// 供看护器把补证结果映射为 Worker 管道通知（`stop.confirmed`）。
pub fn confirmed_pipe_notice(step: &StopEvidenceStep) -> Option<(String, String, String)> {
    match step {
        StopEvidenceStep::Confirmed {
            session_id,
            stop_epoch,
            outcome,
            ..
        } => Some((session_id.clone(), stop_epoch.clone(), outcome.clone())),
        _ => None,
    }
}

/// 到期检查线程的轮询间隔（毫秒，实际等待时间由调用方 Clock 控制）。
pub const PERMIT_TIMER_POLL_INTERVAL_MS: u64 = 20;
