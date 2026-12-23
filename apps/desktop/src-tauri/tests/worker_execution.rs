//! M2/S10 桌面壳集成测试：执行许可状态机、断网/到期/切换身份停工、停工账本与停工证据补证。
//! 夹具全部使用占位值（fixture UUID / 43 位假短票 / 测试专用 token / 临时目录内的演练私钥种子），
//! 不包含任何真实密钥、生产地址或内网主机。

#[path = "../src/worker_storage.rs"]
mod worker_storage;
#[path = "../src/worker_session.rs"]
mod worker_session;
#[path = "../src/worker_pairing.rs"]
mod worker_pairing;
#[path = "../src/worker_job.rs"]
mod worker_job;
#[path = "../src/worker_pipe.rs"]
mod worker_pipe;
#[path = "../src/worker_supervisor.rs"]
mod worker_supervisor;

use ed25519_dalek::{Signature, VerifyingKey};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use worker_supervisor::worker_execution::{
    build_stop_evidence_submission_text, compute_evidence_digest, ledger_accept_job,
    ledger_begin_stop, ledger_finalize_stop, ledger_finalize_stop_with_proof,
    ledger_mark_finished, ledger_mark_started, reconcile_pending_stop_evidence,
    reconcile_stop_evidence_entry, ExecutionClock, LedgerAcceptInput, PermitAction, PermitTracker,
    StopEvidenceContext, StopEvidenceStep, StopLedgerStore, EXECUTION_PERMIT_TTL_MS,
};
use worker_job::resolve_executable;
use worker_pairing::{HubTransport, HttpRequest, HttpResponse, PairingHooks, TransportError};
use worker_session::{
    now_utc_iso, worker_reason, SessionFence, WorkerSessionSnapshot, WorkerShellStatus,
};
use worker_storage::{
    base64url_decode, base64url_encode, format_unix_ms_utc_iso, sha256_bytes, CredentialRecord,
    DeviceIdentityRecord, DpapiCipher, PartitionStorage, SecretCipher, SigningKeyMaterial,
    StopLedgerEntry, StorageError, StorageErrorKind, WorkerStorage,
};
use worker_supervisor::{
    ExecutionObservation, StatusSink, SupervisorHooks, WorkerLaunch, WorkerSupervisor,
    WorkerSupervisorConfig,
};

// ---------------------------------------------------------------------------
// 夹具常量与临时目录
// ---------------------------------------------------------------------------

const HUB_BASE: &str = "https://hub.example.test";
const OWNER_ID: &str = "11111111-1111-4111-8111-111111111111";
const OTHER_OWNER_ID: &str = "55555555-5555-4555-8555-555555555555";
const SID: &str = "22222222-2222-4222-8222-222222222222";
const SID_RENEWED: &str = "22222222-2222-4222-8222-2222222222a2";
const OTHER_SID: &str = "77777777-7777-4777-8777-777777777777";
const DATA_EPOCH: &str = "33333333-3333-4333-8333-333333333333";
const OTHER_EPOCH: &str = "44444444-4444-4444-8444-444444444444";
const PERMISSION_GENERATION: &str = "42";
const LOGIN_INSTANCE: &str = "login-fixture-s10";
const TOKEN_OWNER: &str = "fixture-access-token-s10-owner";
const TOKEN_OWNER_RENEWED: &str = "fixture-access-token-s10-owner-renewed";
const TOKEN_OTHER: &str = "fixture-access-token-s10-other";
const HOSTNAME: &str = "fixture-desktop-s10";
const WORKER_NODE_ID: &str = "00000000-0000-4000-8000-0000000000d1";

// 停工账本/收据夹具标识（全部为占位 UUID 与短句，不含任何真实数据）
const SESSION_A: &str = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
const SESSION_B: &str = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2";
const SESSION_C: &str = "cccccccc-cccc-4ccc-8ccc-ccccccccccc3";
const RECEIPT_STORE_ID: &str = "dddddddd-dddd-4ddd-8ddd-ddddddddddd4";
const OTHER_RECEIPT_STORE_ID: &str = "dddddddd-dddd-4ddd-8ddd-ddddddddddd5";
const RUN_STARTED: &str = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1";
const RUN_ACCEPTED: &str = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee2";
const RUN_PRESTART: &str = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee3";
const RUN_CONNECTION_LOST: &str = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee4";
const RUN_IDENTITY_SWITCH: &str = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee5";
const RUN_NEGATIVE: &str = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee6";
const RUN_PERSIST_FAILED: &str = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee7";
const RUN_FINALIZE_FAIL: &str = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee8";
const RUN_ZERO_UNCONFIRMED: &str = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee9";
const CHALLENGE_1: &str = "00000000-0000-4000-8000-0000000000a1";
const CHALLENGE_2: &str = "00000000-0000-4000-8000-0000000000a2";
const CHALLENGE_X: &str = "00000000-0000-4000-8000-0000000000af";
const LEDGER_TIMEOUT: Duration = Duration::from_secs(15);

static DIR_SEQ: AtomicU64 = AtomicU64::new(0);

struct TestDir {
    path: PathBuf,
}

impl TestDir {
    fn new(label: &str) -> Self {
        let seq = DIR_SEQ.fetch_add(1, Ordering::SeqCst);
        let path = std::env::temp_dir().join(format!(
            "nbot-s10-{}-{}-{}",
            label,
            std::process::id(),
            seq
        ));
        let _ = fs::remove_dir_all(&path);
        fs::create_dir_all(&path).expect("create test dir");
        Self { path }
    }

    fn path(&self) -> &Path {
        &self.path
    }

    fn join(&self, rel: &str) -> PathBuf {
        self.path.join(rel)
    }
}

impl Drop for TestDir {
    fn drop(&mut self) {
        // 诊断用：设置 NBOT_KEEP_TEST_DIR 时保留现场目录以便排查偶发失败。
        if std::env::var_os("NBOT_KEEP_TEST_DIR").is_none() {
            let _ = fs::remove_dir_all(&self.path);
        }
    }
}

fn write_text(path: &Path, content: &str) {
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    fs::write(path, content).expect("write test file");
}

fn read_to_string(path: &Path) -> String {
    fs::read_to_string(path).unwrap_or_default()
}

fn read_jsonl(path: &Path) -> Vec<Value> {
    read_to_string(path)
        .lines()
        .filter(|line| !line.trim().is_empty())
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .collect()
}

fn wait_until(timeout: Duration, mut cond: impl FnMut() -> bool) -> bool {
    let deadline = Instant::now() + timeout;
    loop {
        if cond() {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        thread::sleep(Duration::from_millis(20));
    }
}

fn now_ms() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

fn future_iso(seconds: u64) -> String {
    format_unix_ms_utc_iso(now_ms() + u128::from(seconds) * 1000)
}

fn uuid_n(n: u64) -> String {
    format!("00000000-0000-4000-8000-{:012x}", n)
}

fn fixture_43(prefix: char, n: u64) -> String {
    format!("{}{:0>42}", prefix, n)
}

fn key_fingerprint(public_key_b64: &str) -> String {
    let raw = base64url_decode(public_key_b64).expect("fixture public key is base64url");
    base64url_encode(&sha256_bytes(&raw))
}

fn signing_key_with(seed: u8) -> SigningKeyMaterial {
    let key = ed25519_dalek::SigningKey::from_bytes(&[seed; 32]);
    SigningKeyMaterial {
        private_key_seed: base64url_encode(&[seed; 32]),
        public_key: base64url_encode(&key.verifying_key().to_bytes()),
    }
}

fn process_alive(pid: u32) -> bool {
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Threading::{
        GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    if pid == 0 {
        return false;
    }
    unsafe {
        match OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) {
            Ok(handle) => {
                let mut code: u32 = 0;
                let ok = GetExitCodeProcess(handle, &mut code).is_ok();
                let _ = CloseHandle(handle);
                ok && code == 259 // STILL_ACTIVE
            }
            Err(_) => false,
        }
    }
}

fn ok_response(data: Value) -> HttpResponse {
    HttpResponse {
        status: 200,
        body: serde_json::to_vec(&json!({"ok": true, "data": data})).expect("encode ok"),
    }
}

fn err_response(status: u16, code: &str) -> HttpResponse {
    HttpResponse {
        status,
        body: serde_json::to_vec(&json!({
            "ok": false,
            "error": { "code": code, "message": "fixture error", "userMessage": "fixture error" }
        }))
        .expect("encode err"),
    }
}

// ---------------------------------------------------------------------------
// 可控单调钟与可切换失败的 DPAPI 密码器
// ---------------------------------------------------------------------------

struct FakeClock {
    now: AtomicU64,
}

impl FakeClock {
    fn new(ms: u64) -> Self {
        Self {
            now: AtomicU64::new(ms),
        }
    }

    fn set(&self, ms: u64) {
        self.now.store(ms, Ordering::SeqCst);
    }

    fn get(&self) -> u64 {
        self.now.load(Ordering::SeqCst)
    }
}

impl ExecutionClock for FakeClock {
    fn now_ms(&self) -> u64 {
        self.now.load(Ordering::SeqCst)
    }
}

/// 仅按开关拒绝 `protect`：用于验证账本/水位落盘失败时绝不冒充已停或已确认。
struct ToggleFailCipher {
    fail_protect: Arc<AtomicBool>,
}

impl SecretCipher for ToggleFailCipher {
    fn protect(&self, plaintext: &[u8], entropy: &[u8]) -> Result<Vec<u8>, StorageError> {
        if self.fail_protect.load(Ordering::SeqCst) {
            return Err(StorageError::new(
                StorageErrorKind::DpapiProtect,
                "fixture toggle protect failure",
            ));
        }
        DpapiCipher.protect(plaintext, entropy)
    }

    fn unprotect(&self, ciphertext: &[u8], entropy: &[u8]) -> Result<Vec<u8>, StorageError> {
        DpapiCipher.unprotect(ciphertext, entropy)
    }
}

/// 仅按载荷阶段文本触发失败：用于区分「停工意图（stopping）」与「最终停止事实（stopped）」落盘失败。
struct PhaseFailCipher {
    fail_token: Arc<Mutex<Option<String>>>,
}

impl SecretCipher for PhaseFailCipher {
    fn protect(&self, plaintext: &[u8], entropy: &[u8]) -> Result<Vec<u8>, StorageError> {
        let blocked = self
            .fail_token
            .lock()
            .ok()
            .and_then(|guard| guard.clone())
            .map(|token| String::from_utf8_lossy(plaintext).contains(&token))
            .unwrap_or(false);
        if blocked {
            return Err(StorageError::new(
                StorageErrorKind::Io,
                "fixture transient sharing conflict on ledger phase",
            ));
        }
        DpapiCipher.protect(plaintext, entropy)
    }

    fn unprotect(&self, ciphertext: &[u8], entropy: &[u8]) -> Result<Vec<u8>, StorageError> {
        DpapiCipher.unprotect(ciphertext, entropy)
    }
}

// ---------------------------------------------------------------------------
// 执行许可状态机纯单测（独立单调钟，精确到毫秒边界）
// ---------------------------------------------------------------------------

#[test]
fn permit_tracker_deadline_is_request_sent_plus_15s_and_equality_expires() {
    let ttl = EXECUTION_PERMIT_TTL_MS;
    assert_eq!(ttl, 15_000);
    let mut tracker = PermitTracker::new();
    assert!(!tracker.gate_open_at(0));

    tracker.bind_connection("conn-a");
    // 跨代/旧连接帧一律忽略，不产生请求/武装/确认。
    assert!(matches!(
        tracker.on_challenge("conn-b", 1, "ch-1", 15_000, 100),
        PermitAction::Ignore("connection_mismatch")
    ));
    assert!(matches!(
        tracker.on_granted("conn-b", 1, "ch-1", 15_000, 100),
        PermitAction::Ignore("old_connection")
    ));
    assert!(matches!(
        tracker.on_granted("conn-a", 1, "ch-1", 15_000, 100),
        PermitAction::Ignore("no_pending_request")
    ));

    // 收到挑战即发请求：本地 15 秒从请求发出时刻起算，与 Hub 的 expiresInMs 无关。
    let action = tracker.on_challenge("conn-a", 1, "ch-1", 15_000, 1_000);
    assert_eq!(
        action,
        PermitAction::SendRequest {
            connection_id: "conn-a".to_string(),
            sequence: 1,
            challenge_id: "ch-1".to_string(),
            request_sent_ms: 1_000,
        }
    );
    assert_eq!(tracker.pending_request_sent_ms(), Some(1_000));
    assert_eq!(tracker.deadline_ms(), Some(1_000 + ttl));
    assert!(!tracker.armed());
    assert!(!tracker.gate_open_at(1_000 + ttl - 1));

    // 旧序号重复挑战、过期挑战（expiresInMs=0）与错配授予均被忽略。
    assert!(matches!(
        tracker.on_challenge("conn-a", 1, "ch-2", 15_000, 1_100),
        PermitAction::Ignore("stale_sequence")
    ));
    assert!(matches!(
        tracker.on_challenge("conn-a", 2, "ch-0", 0, 1_100),
        PermitAction::Ignore("challenge_expired")
    ));
    assert!(matches!(
        tracker.on_granted("conn-a", 1, "ch-x", 15_000, 1_200),
        PermitAction::Ignore("grant_mismatch")
    ));
    // 恰在请求发出后 15 秒（等于截止）收到授予：过期封代，门不再打开。
    assert!(matches!(
        tracker.on_granted("conn-a", 1, "ch-1", 15_000, 1_000 + ttl),
        PermitAction::Expired { reason: "deadline" }
    ));
    assert!(tracker.is_sealed());
    assert!(tracker.was_sealed_after_expiry());
    assert!(!tracker.armed());
    assert!(!tracker.gate_open_at(1_001));
    // 封代后晚到挑战/授予一律忽略；即使后续序号更高也不能解冻。
    assert!(matches!(
        tracker.on_challenge("conn-a", 3, "ch-9", 15_000, 1_000 + ttl + 1),
        PermitAction::Ignore("sealed")
    ));
    assert!(matches!(
        tracker.on_granted("conn-a", 3, "ch-9", 15_000, 1_000 + ttl + 1),
        PermitAction::Ignore("sealed")
    ));
    assert!(!tracker.armed());
}

#[test]
fn permit_tracker_grant_arms_until_deadline_renews_and_blocks_late_grants() {
    let ttl = EXECUTION_PERMIT_TTL_MS;
    let mut tracker = PermitTracker::new();
    tracker.bind_connection("conn-a");
    assert!(matches!(
        tracker.on_challenge("conn-a", 1, "ch-1", 15_000, 0),
        PermitAction::SendRequest { .. }
    ));
    // 在截止前收到本序号有效授予：截止仍按本机请求发出时刻 +15 秒，不采纳 Hub 的更长期限。
    assert_eq!(
        tracker.on_granted("conn-a", 1, "ch-1", 15_000, 500),
        PermitAction::Arm {
            connection_id: "conn-a".to_string(),
            sequence: 1,
            challenge_id: "ch-1".to_string(),
            remaining_ms: 14_500,
            deadline_ms: 15_000,
        }
    );
    assert!(tracker.armed());
    assert_eq!(tracker.armed_sequence(), Some(1));
    assert_eq!(tracker.last_granted_request_sent_ms(), Some(0));
    assert_eq!(tracker.pending_request_sent_ms(), None);
    assert_eq!(tracker.armed_events(), 1);
    assert!(tracker.gate_open_at(14_999));
    assert!(!tracker.gate_open_at(15_000));
    // 重复授予（已无待决请求）被忽略。
    assert!(matches!(
        tracker.on_granted("conn-a", 1, "ch-1", 15_000, 600),
        PermitAction::Ignore("no_pending_request")
    ));

    // 续期：新序号挑战发起新请求；续期授予把截止推进到新请求发出时刻 +15 秒。
    assert!(matches!(
        tracker.on_challenge("conn-a", 2, "ch-2", 15_000, 4_000),
        PermitAction::SendRequest { request_sent_ms: 4_000, .. }
    ));
    // 续期尚未获准期间，旧截止仍生效。
    assert_eq!(tracker.deadline_ms(), Some(15_000));
    assert_eq!(
        tracker.on_granted("conn-a", 2, "ch-2", 15_000, 4_500),
        PermitAction::Arm {
            connection_id: "conn-a".to_string(),
            sequence: 2,
            challenge_id: "ch-2".to_string(),
            remaining_ms: 14_500,
            deadline_ms: 4_000 + ttl,
        }
    );
    assert_eq!(tracker.armed_sequence(), Some(2));
    assert_eq!(tracker.deadline_ms(), Some(4_000 + ttl));
    assert_eq!(tracker.last_granted_request_sent_ms(), Some(4_000));
    assert_eq!(tracker.armed_events(), 2);
    assert!(tracker.gate_open_at(4_000 + ttl - 1));
    assert!(!tracker.gate_open_at(4_000 + ttl));
    // 续期后旧序号授予不能覆盖当前许可。
    assert!(matches!(
        tracker.on_granted("conn-a", 1, "ch-1", 15_000, 4_600),
        PermitAction::Ignore("no_pending_request")
    ));
    // 到续期截止：检查线程在等于截止时返回过期。
    assert_eq!(
        tracker.check_deadline(4_000 + ttl),
        Some(PermitAction::Expired { reason: "deadline" })
    );
    assert!(!tracker.armed());
    assert!(tracker.is_sealed());
}

#[test]
fn permit_tracker_renewal_unconfirmed_expires_at_old_deadline_and_seal_rebinds_connection() {
    let ttl = EXECUTION_PERMIT_TTL_MS;
    let mut tracker = PermitTracker::new();
    tracker.bind_connection("conn-a");
    tracker.on_challenge("conn-a", 1, "ch-1", 15_000, 0);
    tracker.on_granted("conn-a", 1, "ch-1", 15_000, 100);
    // 续期请求已发出但未获准：旧截止（请求发出 0 + 15 秒）到达即过期。
    assert!(matches!(
        tracker.on_challenge("conn-a", 2, "ch-2", 15_000, 12_000),
        PermitAction::SendRequest { .. }
    ));
    assert_eq!(tracker.deadline_ms(), Some(ttl));
    assert_eq!(tracker.check_deadline(ttl - 1), None);
    assert_eq!(
        tracker.check_deadline(ttl),
        Some(PermitAction::Expired { reason: "deadline" })
    );
    assert!(matches!(
        tracker.on_granted("conn-a", 2, "ch-2", 15_000, ttl + 1),
        PermitAction::Ignore("sealed")
    ));

    // 封代与新连接绑定：旧代帧一律忽略，新代未确认前门保持关闭。
    let mut tracker = PermitTracker::new();
    tracker.bind_connection("conn-a");
    tracker.on_challenge("conn-a", 1, "ch-1", 15_000, 0);
    tracker.on_granted("conn-a", 1, "ch-1", 15_000, 0);
    assert!(tracker.armed());
    assert!(tracker.seal("connection_lost"));
    assert!(!tracker.armed());
    assert!(!tracker.gate_open_at(1));
    assert!(tracker.is_sealed());
    assert!(matches!(
        tracker.on_challenge("conn-a", 2, "ch-2", 15_000, 2),
        PermitAction::Ignore("sealed")
    ));
    tracker.bind_connection("conn-b");
    assert!(!tracker.is_sealed());
    assert!(!tracker.armed());
    assert_eq!(tracker.connection_id(), Some("conn-b"));
    assert_eq!(tracker.deadline_ms(), None);
    assert!(matches!(
        tracker.on_granted("conn-a", 1, "ch-1", 15_000, 3),
        PermitAction::Ignore("old_connection")
    ));
    assert!(!tracker.gate_open_at(3));
}

// ---------------------------------------------------------------------------
// 停工账本纯单测（真实 DPAPI 分区 + 真实收据文件证据）
// ---------------------------------------------------------------------------

fn accept_entry(
    store: &StopLedgerStore,
    partition: &PartitionStorage,
    install_id: &str,
    connection_id: &str,
    receipt_store_id: &str,
    session_id: &str,
    client_msg_id: &str,
    dispatch_seq: &str,
    run_id: &str,
    iso: &str,
) {
    ledger_accept_job(
        store,
        partition,
        &LedgerAcceptInput {
            install_id,
            connection_id,
            receipt_store_id,
            session_id,
            client_msg_id,
            dispatch_seq,
            run_id,
            stop_epoch: "1",
        },
        iso,
    )
    .expect("accept job into stop ledger");
}

#[test]
fn ledger_finalize_stop_derives_interrupted_canceled_unknown_from_real_evidence() {
    let dir = TestDir::new("ledger");
    let storage = WorkerStorage::new(dir.join("storage"));
    let partition = storage.partition(HUB_BASE, OWNER_ID);
    let store = StopLedgerStore::new();
    let install = uuid_n(0x1001);
    let conn = uuid_n(0x1002);
    let worker_home = partition.worker_home();
    let iso = "2026-12-22T00:00:00Z";

    // E1 已观察开始执行；E2 仅接收且收据无 startedAt；E3 仅接收且收据账本缺该输入；E4 已自然结束。
    accept_entry(&store, &partition, &install, &conn, RECEIPT_STORE_ID, SESSION_A, "msg-1", "1", RUN_STARTED, iso);
    assert!(ledger_mark_started(&store, &partition, &install, RUN_STARTED, "2026-12-22T00:00:01Z").unwrap());
    accept_entry(&store, &partition, &install, &conn, RECEIPT_STORE_ID, SESSION_B, "msg-2", "1", RUN_ACCEPTED, iso);
    accept_entry(&store, &partition, &install, &conn, OTHER_RECEIPT_STORE_ID, SESSION_C, "msg-3", "1", RUN_NEGATIVE, iso);
    accept_entry(&store, &partition, &install, &conn, RECEIPT_STORE_ID, SESSION_A, "msg-4", "2", RUN_PRESTART, iso);
    assert!(ledger_mark_started(&store, &partition, &install, RUN_PRESTART, iso).unwrap());
    assert!(ledger_mark_finished(&store, &partition, &install, RUN_PRESTART, "done", iso).unwrap());

    // 尚未归零前绝无停止结果：begin_stop 只写停工意图并封存阶段。
    let before = store.snapshot(&partition).unwrap();
    assert_eq!(before.entries.len(), 4);
    assert!(before.entries.iter().all(|entry| entry.outcome.is_none() && entry.stop_zero_at.is_none()));
    let changed = ledger_begin_stop(&store, &partition, &install, &conn, "permit_expired", iso).unwrap();
    assert_eq!(changed, 3, "已自然结束的条目不得被停止流程改写");
    let stopping = store.snapshot(&partition).unwrap();
    for entry in &stopping.entries {
        if entry.run_id == RUN_PRESTART {
            assert_eq!(entry.phase, "finished");
            assert!(entry.stop_intent_at.is_none());
        } else {
            assert_eq!(entry.phase, "stopping");
            assert_eq!(entry.stop_intent_at.as_deref(), Some(iso));
            assert_eq!(entry.stop_reason.as_deref(), Some("permit_expired"));
            assert!(entry.stop_zero_at.is_none(), "进程归零前不得写停止时间");
            assert!(entry.outcome.is_none(), "进程归零前不得写停止结果");
        }
    }
    assert!(!store.snapshot(&partition).unwrap().entries.iter().any(|entry| entry.needs_evidence()));

    // Worker 真实收据文件：msg-1 有 startedAt；msg-2 无 startedAt；msg-3 属于其他账本号（缺证）。
    let receipts = json!({
        "version": 1,
        "installId": install,
        "id": RECEIPT_STORE_ID,
        "sessions": [],
        "receipts": [
            {"sessionId": SESSION_A, "clientMsgId": "msg-1", "dispatchSeq": "1", "stopEpoch": "1", "runId": RUN_STARTED, "startedAt": "2026-12-22T00:00:01Z"},
            {"sessionId": SESSION_B, "clientMsgId": "msg-2", "dispatchSeq": "1", "stopEpoch": "1", "runId": RUN_ACCEPTED}
        ]
    });
    write_text(&worker_home.join("dispatch-receipts.json"), &receipts.to_string());

    let observed: HashSet<String> = HashSet::new();
    let finalized = ledger_finalize_stop(
        &store,
        &partition,
        &worker_home,
        &install,
        &conn,
        &observed,
        "2026-12-22T00:00:02Z",
    )
    .unwrap();
    assert_eq!(finalized, 3);
    let record = store.snapshot(&partition).unwrap();
    let find = |run: &str| record.entries.iter().find(|entry| entry.run_id == run).cloned().expect("entry");
    let e1 = find(RUN_STARTED);
    assert_eq!(e1.outcome.as_deref(), Some("interrupted"));
    assert_eq!(e1.outcome_basis.as_deref(), Some("executed_and_stopped"));
    assert_eq!(e1.stop_zero_at.as_deref(), Some("2026-12-22T00:00:02Z"));
    assert_eq!(e1.phase, "stopped");
    assert!(e1.needs_evidence());
    let digest = e1.evidence_digest.clone().expect("digest");
    assert_eq!(digest.len(), 43);
    assert_eq!(digest, compute_evidence_digest(&e1), "证据摘要必须可由稳定字段复算");
    let e2 = find(RUN_ACCEPTED);
    assert_eq!(e2.outcome.as_deref(), Some("canceled"));
    assert_eq!(e2.outcome_basis.as_deref(), Some("proven_not_started"));
    assert!(e2.started_at.is_none());
    assert!(e2.needs_evidence());
    // 缺证条目保持未知：不写 available 证据、不宣称已停。
    let e3 = find(RUN_NEGATIVE);
    assert_eq!(e3.outcome.as_deref(), Some("unknown"));
    assert_eq!(e3.outcome_basis.as_deref(), Some("insufficient_evidence"));
    assert!(!e3.needs_evidence());
    let e4 = find(RUN_PRESTART);
    assert_eq!(e4.phase, "finished");
    assert!(e4.outcome.is_none());
    assert!(e4.stop_zero_at.is_none());
    // 已停止条目不再接受开始执行证明。
    assert!(!ledger_mark_started(&store, &partition, &install, RUN_ACCEPTED, "2026-12-22T00:00:03Z").unwrap());

    // 待补证清单只含 interrupted/canceled 的会话并去重排序。
    let marker: Value = serde_json::from_str(&read_to_string(&worker_home.join("pending-stop-evidence.json")))
        .expect("pending stop marker json");
    assert_eq!(marker["version"], json!(1));
    assert_eq!(marker["sessions"], json!([SESSION_A, SESSION_B]));

    // 收据文件损坏：缺证仍保未知，不冒充已停/取消。
    let conn2 = uuid_n(0x1006);
    accept_entry(&store, &partition, &install, &conn2, RECEIPT_STORE_ID, SESSION_C, "msg-5", "1", RUN_PERSIST_FAILED, iso);
    ledger_begin_stop(&store, &partition, &install, &conn2, "connection_lost", iso).unwrap();
    write_text(&worker_home.join("dispatch-receipts.json"), "{not-json");
    ledger_finalize_stop(&store, &partition, &worker_home, &install, &conn2, &observed, "2026-12-22T00:00:04Z").unwrap();
    let corrupt = store.snapshot(&partition).unwrap();
    let e5 = corrupt.entries.iter().find(|entry| entry.run_id == RUN_PERSIST_FAILED).cloned().unwrap();
    assert_eq!(e5.outcome.as_deref(), Some("unknown"));
    assert_eq!(e5.outcome_basis.as_deref(), Some("insufficient_evidence"));
    assert!(!e5.needs_evidence());
}

#[test]
fn ledger_write_failure_keeps_previous_state_and_never_reports_stopped() {
    let dir = TestDir::new("ledger-fail");
    let flag = Arc::new(AtomicBool::new(false));
    let cipher: Arc<dyn SecretCipher> = Arc::new(ToggleFailCipher {
        fail_protect: Arc::clone(&flag),
    });
    let storage = WorkerStorage::with_cipher(dir.join("storage"), cipher);
    let partition = storage.partition(HUB_BASE, OWNER_ID);
    let store = StopLedgerStore::new();
    let install = uuid_n(0x1011);
    let conn = uuid_n(0x1012);
    let iso = "2026-12-22T00:00:00Z";

    accept_entry(&store, &partition, &install, &conn, RECEIPT_STORE_ID, SESSION_A, "msg-fail", "1", RUN_PERSIST_FAILED, iso);
    assert_eq!(store.snapshot(&partition).unwrap().entries.len(), 1);

    flag.store(true, Ordering::SeqCst);
    // 开始执行证明落盘失败：报错且账本保持 accepted，不记录 startedAt。
    assert!(ledger_mark_started(&store, &partition, &install, RUN_PERSIST_FAILED, iso).is_err());
    let after_started = store.snapshot(&partition).unwrap();
    assert_eq!(after_started.entries[0].phase, "accepted");
    assert!(after_started.entries[0].started_at.is_none());
    // 停工意图落盘失败：报错且账本不出现 stopping/停止结果。
    assert!(ledger_begin_stop(&store, &partition, &install, &conn, "connection_lost", iso).is_err());
    let after_intent = store.snapshot(&partition).unwrap();
    assert_eq!(after_intent.entries[0].phase, "accepted");
    assert!(after_intent.entries[0].stop_intent_at.is_none());
    assert!(after_intent.entries[0].outcome.is_none());
    assert!(!after_intent.entries[0].needs_evidence());
    // 停止事实落盘失败：报错且账本不出现 stopped/outcome/stop_zero_at。
    assert!(ledger_finalize_stop(&store, &partition, &partition.worker_home(), &install, &conn, &HashSet::new(), iso).is_err());
    let after_finalize = store.snapshot(&partition).unwrap();
    assert_eq!(after_finalize.entries[0].phase, "accepted");
    assert!(after_finalize.entries[0].outcome.is_none());
    assert!(after_finalize.entries[0].stop_zero_at.is_none());
}

#[test]
fn ledger_finalize_without_zero_proof_keeps_unknown_and_never_claims_stopped() {
    let dir = TestDir::new("ledger-zero-missing");
    let storage = WorkerStorage::new(dir.join("storage"));
    let partition = storage.partition(HUB_BASE, OWNER_ID);
    let store = StopLedgerStore::new();
    let install = uuid_n(0x1021);
    let conn = uuid_n(0x1022);
    let worker_home = partition.worker_home();
    let iso = "2026-12-22T00:00:00Z";

    accept_entry(&store, &partition, &install, &conn, RECEIPT_STORE_ID, SESSION_A, "msg-zero-missing", "1", RUN_ZERO_UNCONFIRMED, iso);
    ledger_begin_stop(&store, &partition, &install, &conn, "connection_lost", iso).unwrap();

    // 缺原 Job 归零证明：只记 unknown 并保留活动条目，绝不写停止时间、证据摘要或可上报结果。
    let finalized = ledger_finalize_stop_with_proof(
        &store,
        &partition,
        &worker_home,
        &install,
        &conn,
        &HashSet::new(),
        false,
        "2026-12-22T00:00:01Z",
    )
    .unwrap();
    assert_eq!(finalized, 1);
    let unknown = store
        .snapshot(&partition)
        .unwrap()
        .entries
        .into_iter()
        .find(|entry| entry.run_id == RUN_ZERO_UNCONFIRMED)
        .expect("entry");
    assert_eq!(unknown.phase, "stopping");
    assert_eq!(unknown.outcome.as_deref(), Some("unknown"));
    assert_eq!(unknown.outcome_basis.as_deref(), Some("insufficient_evidence"));
    assert_eq!(unknown.last_error.as_deref(), Some("stop_zero_unconfirmed"));
    assert!(unknown.stop_zero_at.is_none());
    assert!(unknown.evidence_digest.is_none());
    assert!(!unknown.needs_evidence());
    assert_eq!(pending_marker_sessions(&partition), Vec::<String>::new());

    // 后续补获真实归零证明（同一原键）仍可收口为 interrupted，不强制重复执行。
    let observed: HashSet<String> = [RUN_ZERO_UNCONFIRMED.to_string()].into_iter().collect();
    let finalized = ledger_finalize_stop_with_proof(
        &store,
        &partition,
        &worker_home,
        &install,
        &conn,
        &observed,
        true,
        "2026-12-22T00:00:02Z",
    )
    .unwrap();
    assert_eq!(finalized, 1);
    let stopped = store
        .snapshot(&partition)
        .unwrap()
        .entries
        .into_iter()
        .find(|entry| entry.run_id == RUN_ZERO_UNCONFIRMED)
        .expect("entry");
    assert_eq!(stopped.phase, "stopped");
    assert_eq!(stopped.outcome.as_deref(), Some("interrupted"));
    assert_eq!(stopped.outcome_basis.as_deref(), Some("executed_and_stopped"));
    assert!(stopped.stop_zero_at.is_some());
    assert!(stopped.needs_evidence());
    assert_eq!(stopped.last_error, None);
}

// ---------------------------------------------------------------------------
// 假中枢（HTTP 传输替身）：/auth/me、取票、停工证据挑战/提交（真实校验 Ed25519）
// ---------------------------------------------------------------------------

#[derive(Clone, Debug)]
struct ExecTicket {
    install_id: String,
    ticket: String,
    connection_id: String,
    revision: u64,
}

#[derive(Clone)]
struct ExecDevice {
    owner_id: String,
    data_epoch: String,
    credential: String,
    public_key: String,
    revision: u64,
    phase: String,
}

#[derive(Clone)]
struct StopChallenge {
    challenge_id: String,
    install_id: String,
    owner_id: String,
    receipt_store_id: String,
    session_id: String,
    client_msg_id: String,
    dispatch_seq: String,
    run_id: String,
    stop_epoch: String,
    stop_watermark: String,
    expected_revision: u64,
    challenge_text: String,
    submitted: bool,
}

struct ExecHubState {
    identities: Vec<(String, String, String, String)>, // token, user_id, sid, data_epoch
    devices: HashMap<String, ExecDevice>,
    tickets: Vec<ExecTicket>,
    connection_seq: u64,
    uuid_seq: u64,
    requests: Vec<(String, String)>,
    stop_challenges: Vec<StopChallenge>,
    stop_challenge_sids: Vec<String>,
    stop_challenge_requests: u32,
    stop_submits: u32,
    receipts: Vec<Value>,
    verified_signatures: u32,
    rejected_signatures: u32,
    expected_outcomes: HashMap<String, String>,
    tamper_sid: Option<String>,
    reject_submit: Option<(u16, String)>,
    watermark_persisted_at_submit: Option<bool>,
    stop_epoch: String,
    stop_watermark: String,
}

struct ExecHub {
    state: Arc<Mutex<ExecHubState>>,
    storage_root: Mutex<Option<PathBuf>>,
}

impl ExecHub {
    fn new() -> Self {
        Self {
            storage_root: Mutex::new(None),
            state: Arc::new(Mutex::new(ExecHubState {
                identities: Vec::new(),
                devices: HashMap::new(),
                tickets: Vec::new(),
                connection_seq: 0,
                uuid_seq: 0,
                requests: Vec::new(),
                stop_challenges: Vec::new(),
                stop_challenge_sids: Vec::new(),
                stop_challenge_requests: 0,
                stop_submits: 0,
                receipts: Vec::new(),
                verified_signatures: 0,
                rejected_signatures: 0,
                expected_outcomes: HashMap::new(),
                tamper_sid: None,
                reject_submit: None,
                watermark_persisted_at_submit: None,
                stop_epoch: "7".to_string(),
                stop_watermark: "7".to_string(),
            })),
        }
    }

    /// 宿主目录：设置后中枢在受理提交前会回读该分区的停工账本，核对水位是否已先落盘。
    fn set_storage_root(&self, root: &Path) {
        if let Ok(mut slot) = self.storage_root.lock() {
            *slot = Some(root.to_path_buf());
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, ExecHubState> {
        self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn add_identity(&self, token: &str, user_id: &str, sid: &str, data_epoch: &str) {
        self.lock().identities.push((
            token.to_string(),
            user_id.to_string(),
            sid.to_string(),
            data_epoch.to_string(),
        ));
    }

    fn add_device(&self, install_id: &str, owner_id: &str, data_epoch: &str, credential: &str, public_key: &str) {
        self.lock().devices.insert(
            install_id.to_string(),
            ExecDevice {
                owner_id: owner_id.to_string(),
                data_epoch: data_epoch.to_string(),
                credential: credential.to_string(),
                public_key: public_key.to_string(),
                revision: 1,
                phase: "active".to_string(),
            },
        );
    }

    fn set_expected_outcome(&self, client_msg_id: &str, outcome: &str) {
        self.lock()
            .expected_outcomes
            .insert(client_msg_id.to_string(), outcome.to_string());
    }

    fn set_reject_submit(&self, reject: Option<(u16, &str)>) {
        self.lock().reject_submit = reject.map(|(status, code)| (status, code.to_string()));
    }

    fn set_tamper_sid(&self, sid: Option<&str>) {
        self.lock().tamper_sid = sid.map(str::to_string);
    }

    fn tickets(&self) -> Vec<ExecTicket> {
        self.lock().tickets.clone()
    }

    fn stop_challenge_requests(&self) -> u32 {
        self.lock().stop_challenge_requests
    }

    fn stop_submits(&self) -> u32 {
        self.lock().stop_submits
    }

    fn verified_signatures(&self) -> u32 {
        self.lock().verified_signatures
    }

    fn rejected_signatures(&self) -> u32 {
        self.lock().rejected_signatures
    }

    fn receipts(&self) -> Vec<Value> {
        self.lock().receipts.clone()
    }

    fn watermark_persisted_at_submit(&self) -> Option<bool> {
        self.lock().watermark_persisted_at_submit
    }

    fn stop_challenge_sids(&self) -> Vec<String> {
        self.lock().stop_challenge_sids.clone()
    }

    fn request_count(&self, method: &str, path_suffix: &str) -> usize {
        self.lock()
            .requests
            .iter()
            .filter(|(recorded_method, recorded_path)| {
                recorded_method == method && recorded_path.ends_with(path_suffix)
            })
            .count()
    }
}

fn next_uuid(st: &mut ExecHubState) -> String {
    st.uuid_seq = st.uuid_seq.saturating_add(1);
    format!("00000000-0000-4000-8000-{:012x}", 0x2000 + st.uuid_seq)
}

fn json_str(value: &str) -> String {
    serde_json::to_string(value).unwrap_or_else(|_| "\"\"".to_string())
}

impl HubTransport for ExecHub {
    fn send(&self, request: &HttpRequest) -> Result<HttpResponse, TransportError> {
        let path = request
            .url
            .strip_prefix(HUB_BASE)
            .unwrap_or(&request.url)
            .to_string();
        let auth = request
            .headers
            .iter()
            .find(|(name, _)| name.eq_ignore_ascii_case("authorization"))
            .map(|(_, value)| value.clone())
            .unwrap_or_default();
        let token = auth.strip_prefix("Bearer ").unwrap_or("").to_string();
        let body: Value = request
            .body
            .as_ref()
            .and_then(|bytes| serde_json::from_slice::<Value>(bytes).ok())
            .unwrap_or(Value::Null);
        let mut st = self.lock();
        st.requests.push((request.method.to_string(), path.clone()));

        if request.method == "GET" && path == "/api/v1/auth/me" {
            let Some(identity) = st.identities.iter().find(|(candidate, ..)| *candidate == token).cloned() else {
                return Ok(err_response(401, "UNAUTHORIZED"));
            };
            return Ok(ok_response(json!({
                "user": {"id": identity.1, "role": "owner", "status": "active"},
                "sid": identity.2,
                "deviceType": "desktop",
                "dataEpoch": identity.3,
                "permissionGeneration": PERMISSION_GENERATION
            })));
        }

        if request.method == "POST" && path.starts_with("/api/v1/code/worker-devices/") {
            if let Some(rest) = path.strip_prefix("/api/v1/code/worker-devices/") {
                if let Some((install_id, action)) = rest.split_once('/') {
                    if action == "ticket" {
                        return Ok(handle_exec_ticket(&mut st, install_id, &body));
                    }
                    if action == "stop-evidence" {
                        return Ok(handle_exec_stop_evidence(self, &mut st, &token, install_id, &body));
                    }
                }
            }
        }
        Ok(err_response(404, "NOT_FOUND"))
    }
}

fn handle_exec_ticket(st: &mut ExecHubState, install_id: &str, body: &Value) -> HttpResponse {
    let Some(device) = st.devices.get(install_id).cloned() else {
        return err_response(404, "WORKER_DEVICE_NOT_FOUND");
    };
    let credential = body.get("credential").and_then(Value::as_str).unwrap_or("");
    let expected_revision = body.get("expectedRevision").and_then(Value::as_u64);
    if device.phase != "active" {
        return err_response(403, "WORKER_DEVICE_REVOKED");
    }
    if device.credential != credential {
        return err_response(403, "WORKER_DEVICE_CREDENTIAL_INVALID");
    }
    if expected_revision != Some(device.revision) {
        return err_response(409, "PAIRING_REVISION_CONFLICT");
    }
    st.connection_seq = st.connection_seq.saturating_add(1);
    let connection_id = format!("00000000-0000-4000-8000-{:012x}", 0xc0 + st.connection_seq);
    let ticket = fixture_43('t', u64::from(st.connection_seq) + 9000);
    st.tickets.push(ExecTicket {
        install_id: install_id.to_string(),
        ticket: ticket.clone(),
        connection_id: connection_id.clone(),
        revision: device.revision,
    });
    ok_response(json!({
        "ticket": ticket,
        "expiresAt": future_iso(60),
        "connectionId": connection_id
    }))
}

fn verify_exec_submission_signature(public_key_b64: &str, signature_b64: &str, message: &[u8]) -> bool {
    let Ok(public_raw) = base64url_decode(public_key_b64) else {
        return false;
    };
    let Ok(public_arr) = <[u8; 32]>::try_from(public_raw.as_slice()) else {
        return false;
    };
    let Ok(verifying_key) = VerifyingKey::from_bytes(&public_arr) else {
        return false;
    };
    let Ok(signature_raw) = base64url_decode(signature_b64) else {
        return false;
    };
    let Ok(signature) = Signature::from_slice(&signature_raw) else {
        return false;
    };
    verifying_key.verify_strict(message, &signature).is_ok()
}

fn handle_exec_stop_evidence(
    hub: &ExecHub,
    st: &mut ExecHubState,
    token: &str,
    install_id: &str,
    body: &Value,
) -> HttpResponse {
    let object = body.as_object().cloned().unwrap_or_default();
    let get = |key: &str| {
        object
            .get(key)
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string()
    };
    let Some(device) = st.devices.get(install_id).cloned() else {
        return err_response(404, "WORKER_DEVICE_NOT_FOUND");
    };
    let expected_revision = object.get("expectedRevision").and_then(Value::as_u64).unwrap_or(0);
    if device.credential != get("credential") {
        return err_response(403, "WORKER_DEVICE_CREDENTIAL_INVALID");
    }
    if device.phase != "active" {
        return err_response(403, "WORKER_DEVICE_REVOKED");
    }
    if device.revision != expected_revision {
        return err_response(409, "PAIRING_REVISION_CONFLICT");
    }
    let challenge_id = get("challengeId");
    if challenge_id.is_empty() {
        // 第一步：领取挑战（原安装设备证明 + 当前有效主人桌面 sid）。
        let Some(identity) = st
            .identities
            .iter()
            .find(|(candidate, ..)| candidate == token)
            .cloned()
        else {
            return err_response(401, "UNAUTHORIZED");
        };
        if identity.1 != device.owner_id || identity.3 != device.data_epoch {
            return err_response(403, "WORKER_DEVICE_SESSION_MISMATCH");
        }
        st.stop_challenge_requests = st.stop_challenge_requests.saturating_add(1);
        let sid_used = st.tamper_sid.clone().unwrap_or_else(|| identity.2.clone());
        st.stop_challenge_sids.push(sid_used.clone());
        let challenge_id_new = next_uuid(st);
        let nonce = format!("n{:042x}", st.stop_challenge_requests);
        let stop_epoch = st.stop_epoch.clone();
        let stop_watermark = st.stop_watermark.clone();
        let fingerprint = key_fingerprint(&device.public_key);
        let text = format!(
            "{{\"version\":1,\"purpose\":\"stopEvidence\",\"nonce\":{},\"service\":\"nbot-hub\",\"dataEpoch\":{},\"ownerId\":{},\"sid\":{},\"installId\":{},\"publicKeyFingerprint\":{},\"expectedRevision\":{},\"receiptStoreId\":{},\"sessionId\":{},\"clientMsgId\":{},\"dispatchSeq\":{},\"runId\":{},\"stopEpoch\":{}}}",
            json_str(&nonce),
            json_str(&device.data_epoch),
            json_str(&device.owner_id),
            json_str(&sid_used),
            json_str(install_id),
            json_str(&fingerprint),
            device.revision,
            json_str(&get("receiptStoreId")),
            json_str(&get("sessionId")),
            json_str(&get("clientMsgId")),
            json_str(&get("dispatchSeq")),
            json_str(&get("runId")),
            json_str(&stop_epoch),
        );
        let signing_bytes = base64url_encode(text.as_bytes());
        st.stop_challenges.push(StopChallenge {
            challenge_id: challenge_id_new.clone(),
            install_id: install_id.to_string(),
            owner_id: device.owner_id.clone(),
            receipt_store_id: get("receiptStoreId"),
            session_id: get("sessionId"),
            client_msg_id: get("clientMsgId"),
            dispatch_seq: get("dispatchSeq"),
            run_id: get("runId"),
            stop_epoch: stop_epoch.clone(),
            stop_watermark: stop_watermark.clone(),
            expected_revision: device.revision,
            challenge_text: text,
            submitted: false,
        });
        return ok_response(json!({
            "challengeId": challenge_id_new,
            "installId": install_id,
            "expectedRevision": device.revision,
            "receiptStoreId": get("receiptStoreId"),
            "sessionId": get("sessionId"),
            "clientMsgId": get("clientMsgId"),
            "dispatchSeq": get("dispatchSeq"),
            "runId": get("runId"),
            "stopEpoch": stop_epoch,
            "stopWatermark": stop_watermark,
            "signingBytes": signing_bytes,
            "expiresAt": future_iso(60)
        }));
    }

    // 第二步：提交补证。逐项核对挑战号/原键/水位/结果，并在受理前确认停止水位已先落入本地账本。
    let Some(index) = st
        .stop_challenges
        .iter()
        .position(|challenge| challenge.challenge_id == challenge_id && challenge.install_id == install_id)
    else {
        return err_response(404, "STOP_EVIDENCE_CHALLENGE_NOT_FOUND");
    };
    let challenge = st.stop_challenges[index].clone();
    if challenge.submitted
        || challenge.receipt_store_id != get("receiptStoreId")
        || challenge.session_id != get("sessionId")
        || challenge.client_msg_id != get("clientMsgId")
        || challenge.dispatch_seq != get("dispatchSeq")
        || challenge.run_id != get("runId")
        || challenge.stop_epoch != get("stopEpoch")
        || challenge.stop_watermark != get("stopWatermark")
        || challenge.expected_revision != expected_revision
    {
        return err_response(409, "STOP_EVIDENCE_TARGET_MISMATCH");
    }
    let outcome = get("outcome");
    let expected_outcome = st.expected_outcomes.get(&challenge.client_msg_id).cloned();
    if expected_outcome.as_deref() != Some(outcome.as_str()) || !matches!(outcome.as_str(), "interrupted" | "canceled") {
        return err_response(409, "STOP_EVIDENCE_OUTCOME_MISMATCH");
    }
    let evidence_digest = get("evidenceDigest");
    if evidence_digest.len() != 43 {
        return err_response(400, "STOP_EVIDENCE_DIGEST_INVALID");
    }
    // 关键时序断言：受理提交时本地账本必须已经把停止水位推进到本挑战版本。
    let ledger_root = hub
        .storage_root
        .lock()
        .ok()
        .and_then(|slot| slot.clone());
    if let Some(root) = ledger_root {
        let persisted = WorkerStorage::new(&root)
            .partition(HUB_BASE, &challenge.owner_id)
            .load_stop_ledger()
            .ok()
            .and_then(|record| record.entries.into_iter().find(|entry| entry.run_id == challenge.run_id))
            .map(|entry| {
                entry.stop_watermark == challenge.stop_watermark
                    && entry.hub_stop_epoch.as_deref() == Some(challenge.stop_epoch.as_str())
            })
            .unwrap_or(false);
        st.watermark_persisted_at_submit = Some(persisted);
        if !persisted {
            return err_response(409, "STOP_WATERMARK_NOT_PERSISTED");
        }
    }
    if let Some((status, code)) = st.reject_submit.clone() {
        return err_response(status, &code);
    }
    let prefix = challenge.challenge_text.strip_suffix('}').unwrap_or("");
    let submission_text = format!(
        "{prefix},\"outcome\":{},\"stopWatermark\":{},\"evidenceDigest\":{}}}",
        json_str(&outcome),
        json_str(&challenge.stop_watermark),
        json_str(&evidence_digest)
    );
    // 与共享契约同构：签名原文必须是挑战原文追加三个字段后的精确字节。
    let reconstructed = build_stop_evidence_submission_text(
        &challenge.challenge_text,
        &outcome,
        &challenge.stop_watermark,
        &evidence_digest,
    )
    .unwrap_or_default();
    if reconstructed != submission_text
        || !verify_exec_submission_signature(&device.public_key, &get("signature"), submission_text.as_bytes())
    {
        st.rejected_signatures = st.rejected_signatures.saturating_add(1);
        return err_response(403, "STOP_EVIDENCE_SIGNATURE_INVALID");
    }
    st.verified_signatures = st.verified_signatures.saturating_add(1);
    st.stop_submits = st.stop_submits.saturating_add(1);
    st.stop_challenges[index].submitted = true;
    let receipt = json!({
        "applied": true,
        "alreadyApplied": false,
        "receiptId": next_uuid(st),
        "challengeId": challenge_id,
        "installId": install_id,
        "sessionId": challenge.session_id,
        "clientMsgId": challenge.client_msg_id,
        "dispatchSeq": challenge.dispatch_seq,
        "runId": challenge.run_id,
        "stopEpoch": challenge.stop_epoch,
        "stopWatermark": challenge.stop_watermark,
        "outcome": outcome,
        "evidenceDigest": evidence_digest,
        "appliedAt": now_utc_iso()
    });
    st.receipts.push(receipt.clone());
    ok_response(receipt)
}

// ---------------------------------------------------------------------------
// 托管 Worker 替身（Node 私有管道桥）与夹具
// ---------------------------------------------------------------------------

const MOCK_EXEC_WORKER: &str = r#"'use strict';
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const crypto = require('crypto');

const control = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const stateDir = control.stateDir;
fs.mkdirSync(stateDir, { recursive: true });
function record(name, value) {
  fs.appendFileSync(path.join(stateDir, name), JSON.stringify(value) + '\n');
}
record('starts.jsonl', {
  pid: process.pid,
  authMode: process.env.NBOT_WORKER_AUTH_MODE || null,
  installId: process.env.NBOT_WORKER_INSTALL_ID || null,
  home: process.env.NBOT_HOME || null
});
let child = null;
if (control.spawnChild) {
  const { spawn } = require('child_process');
  child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  record('child.jsonl', { pid: child.pid, parent: process.pid });
}
function send(obj) { process.stdout.write(JSON.stringify(obj) + '\n'); }

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  record('shell-to-worker.jsonl', { pid: process.pid, msg });
  if (msg.type === 'ticket.response') record('events.jsonl', { event: 'ticket', pid: process.pid });
  else if (msg.type === 'ticket.error') record('events.jsonl', { event: 'ticket_error', pid: process.pid, error: msg.error });
});
rl.on('close', () => {
  record('events.jsonl', { event: 'stdin_closed', pid: process.pid });
  if (child && !child.killed) { try { child.kill(); } catch {} }
  setTimeout(() => process.exit(0), 10);
});
process.on('SIGTERM', () => {
  if (child && !child.killed) { try { child.kill(); } catch {} }
  process.exit(0);
});

// 测试经 hub-commands.jsonl 注入 Worker 上行帧（模拟 Hub 经 WS 转发的许可挑战/授权与任务事件）。
const commandsPath = path.join(stateDir, 'hub-commands.jsonl');
function commandLines() {
  try {
    const parts = fs.readFileSync(commandsPath, 'utf8').split('\n');
    // 最后一段没有换行符：可能正写到一半，不消费，等下一次轮询读到完整行。
    parts.pop();
    return parts.filter((line) => line.trim());
  } catch { return []; }
}
let handled = commandLines().length; // 只处理本进程启动后追加的命令
setInterval(() => {
  try {
    pollCommands();
  } catch (error) {
    record('mock-errors.jsonl', { pid: process.pid, reason: 'poll', message: String(error) });
  }
}, 10);
function pollCommands() {
  const lines = commandLines();
  while (handled < lines.length) {
    const line = lines[handled++];
    let cmd;
    try { cmd = JSON.parse(line); } catch {
      record('mock-errors.jsonl', { pid: process.pid, reason: 'parse', line });
      continue;
    }
    if (typeof cmd.emitRaw === 'string') {
      process.stdout.write(cmd.emitRaw + '\n');
      record('worker-to-shell.jsonl', { pid: process.pid, raw: cmd.emitRaw });
    } else if (cmd.exitNow === true) {
      process.exit(0);
    } else {
      record('mock-errors.jsonl', { pid: process.pid, reason: 'unknown_command', line });
    }
  }
}

if (control.requestTicket !== false) {
  send({ type: 'ticket.request', requestId: crypto.randomUUID() });
}
setInterval(() => {}, 1024);
"#;

fn node_executable() -> PathBuf {
    resolve_executable("node").expect("node executable must be available for tests")
}

fn write_exec_worker(dir: &Path) -> PathBuf {
    let script = dir.join("mock_exec_worker.cjs");
    write_text(&script, MOCK_EXEC_WORKER);
    script
}

fn write_exec_control(state_dir: &Path, spawn_child: bool) -> PathBuf {
    let control = state_dir.join("worker-control.json");
    write_text(
        &control,
        &json!({
            "stateDir": state_dir.to_string_lossy(),
            "spawnChild": spawn_child,
            "requestTicket": true
        })
        .to_string(),
    );
    control
}

fn owner_snapshot(user_id: &str, sid: &str, data_epoch: &str, token: &str) -> WorkerSessionSnapshot {
    WorkerSessionSnapshot {
        base: HUB_BASE.to_string(),
        access_token: token.to_string(),
        user_id: user_id.to_string(),
        sid: sid.to_string(),
        role: "owner".to_string(),
        data_epoch: data_epoch.to_string(),
        permission_generation: PERMISSION_GENERATION.to_string(),
        login_instance_id: LOGIN_INSTANCE.to_string(),
        service_generation: 1,
        bridge_handle: None,
        bridge_sequence: None,
    }
}

struct ExecHarness {
    _dir: TestDir,
    state_dir: PathBuf,
    storage_root: PathBuf,
    hub: Arc<ExecHub>,
    clock: Arc<FakeClock>,
    statuses: Arc<Mutex<Vec<WorkerShellStatus>>>,
    supervisor: WorkerSupervisor,
}

impl ExecHarness {
    fn new(
        label: &str,
        hub: Arc<ExecHub>,
        cipher: Option<Arc<dyn SecretCipher>>,
        spawn_child: bool,
        initial_clock_ms: u64,
    ) -> Self {
        let dir = TestDir::new(label);
        let storage_root = dir.join("storage");
        let state_dir = dir.join("worker-state");
        fs::create_dir_all(&state_dir).expect("create state dir");
        let script = write_exec_worker(dir.path());
        let control = write_exec_control(&state_dir, spawn_child);
        let clock = Arc::new(FakeClock::new(initial_clock_ms));
        let statuses: Arc<Mutex<Vec<WorkerShellStatus>>> = Arc::new(Mutex::new(Vec::new()));
        let sink_statuses = Arc::clone(&statuses);
        let status_sink: StatusSink = Arc::new(move |status: WorkerShellStatus| {
            if let Ok(mut guard) = sink_statuses.lock() {
                guard.push(status);
            }
        });
        let supervisor = WorkerSupervisor::with_config(WorkerSupervisorConfig {
            storage_root: storage_root.clone(),
            cipher,
            transport: hub.clone() as Arc<dyn HubTransport>,
            hostname: HOSTNAME.to_string(),
            hooks: PairingHooks::default(),
            supervisor_hooks: SupervisorHooks::default(),
            launch: WorkerLaunch::Fixed {
                executable: node_executable(),
                args: vec![
                    script.to_string_lossy().into_owned(),
                    control.to_string_lossy().into_owned(),
                ],
            },
            node_key: Some("desktop-exec-fixture".to_string()),
            retry_base: Duration::from_millis(60),
            retry_max: Duration::from_millis(320),
            status_sink: Some(status_sink),
        });
        supervisor.set_execution_clock(clock.clone());
        hub.set_storage_root(&storage_root);
        Self {
            _dir: dir,
            state_dir,
            storage_root,
            hub,
            clock,
            statuses,
            supervisor,
        }
    }

    fn partition(&self, owner_id: &str) -> PartitionStorage {
        WorkerStorage::new(&self.storage_root).partition(HUB_BASE, owner_id)
    }

    fn preseed(&self, owner_id: &str, data_epoch: &str, secret: &str, seed: u8) -> (String, SigningKeyMaterial) {
        let key = signing_key_with(seed);
        let install_id = uuid_n(0x1000 + u64::from(seed));
        self.hub
            .add_device(&install_id, owner_id, data_epoch, secret, &key.public_key);
        let partition = self.partition(owner_id);
        partition.save_signing_key(&key).expect("save signing key");
        partition
            .save_identity_marker(&DeviceIdentityRecord {
                install_id: install_id.clone(),
                revision: 1,
                data_epoch: data_epoch.to_string(),
                hostname: HOSTNAME.to_string(),
            })
            .expect("save identity marker");
        partition
            .save_credential(&CredentialRecord {
                install_id: install_id.clone(),
                revision: 1,
                data_epoch: data_epoch.to_string(),
                hostname: HOSTNAME.to_string(),
                credential: Some(secret.to_string()),
                phase: "active".to_string(),
            })
            .expect("save credential");
        (install_id, key)
    }

    fn emit_raw(&self, line: &str) {
        append_command_line(&self.state_dir, line);
    }

    fn emit(&self, value: &Value) {
        self.emit_raw(&value.to_string());
    }

    fn shell_lines(&self) -> Vec<Value> {
        read_jsonl(&self.state_dir.join("shell-to-worker.jsonl"))
    }

    fn starts(&self) -> Vec<Value> {
        read_jsonl(&self.state_dir.join("starts.jsonl"))
    }

    fn children(&self) -> Vec<Value> {
        read_jsonl(&self.state_dir.join("child.jsonl"))
    }

    fn ticket_event_count(&self) -> usize {
        read_jsonl(&self.state_dir.join("events.jsonl"))
            .iter()
            .filter(|event| event.get("event").and_then(Value::as_str) == Some("ticket"))
            .count()
    }

    fn last_pid(&self) -> u32 {
        self.starts()
            .last()
            .and_then(|entry| entry.get("pid"))
            .and_then(Value::as_u64)
            .expect("worker start recorded") as u32
    }

    fn child_of(&self, parent: u32) -> u32 {
        let found = wait_until(Duration::from_secs(5), || {
            self.children().iter().any(|entry| {
                entry.get("parent").and_then(Value::as_u64) == Some(u64::from(parent))
            })
        });
        assert!(found, "模拟 Worker 未记录子进程");
        self.children()
            .into_iter()
            .find(|entry| entry.get("parent").and_then(Value::as_u64) == Some(u64::from(parent)))
            .and_then(|entry| entry.get("pid").and_then(Value::as_u64))
            .expect("child pid") as u32
    }

    fn wait_shell(
        &self,
        pid: u32,
        timeout: Duration,
        pred: impl Fn(&Value) -> bool,
        label: &str,
    ) -> Value {
        let mut found: Option<Value> = None;
        let ok = wait_until(timeout, || {
            found = self
                .shell_lines()
                .into_iter()
                .find(|entry| {
                    entry.get("pid").and_then(Value::as_u64) == Some(u64::from(pid))
                        && entry.get("msg").map(&pred).unwrap_or(false)
                })
                .and_then(|entry| entry.get("msg").cloned());
            found.is_some()
        });
        assert!(ok, "等待壳→Worker 管道消息超时：{label}；已记录：{:?}", self.shell_lines());
        found.expect("matched shell message")
    }

    fn shell_messages(&self, pid: u32) -> Vec<Value> {
        self.shell_lines()
            .into_iter()
            .filter(|entry| entry.get("pid").and_then(Value::as_u64) == Some(u64::from(pid)))
            .filter_map(|entry| entry.get("msg").cloned())
            .collect()
    }

    fn sync(&self, user_id: &str, sid: &str, data_epoch: &str, token: &str) {
        self.supervisor
            .sync_worker_session(owner_snapshot(user_id, sid, data_epoch, token))
            .expect("sync worker session");
    }

    /// 等第 `index` 张连接票被 Worker 领取后，以该票的连接代发出 `worker.registered` 并等待上线。
    fn register_next(&self, index: usize, install_id: &str, revision: u64) -> String {
        let ready = wait_until(LEDGER_TIMEOUT, || {
            self.hub.tickets().len() > index && self.ticket_event_count() > index
        });
        assert!(
            ready,
            "等待第 {} 张连接票被领取超时；status={:?}",
            index + 1,
            self.supervisor.status()
        );
        let grant = self.hub.tickets()[index].clone();
        assert_eq!(grant.install_id, install_id, "连接票应属于预期安装号");
        self.emit(&json!({
            "type": "worker.registered",
            "payload": {
                "installId": install_id,
                "workerNodeId": WORKER_NODE_ID,
                "revision": revision,
                "connectionId": grant.connection_id
            }
        }));
        let online = wait_until(LEDGER_TIMEOUT, || {
            let status = self.supervisor.status();
            status.state == "online"
                && status.connection_id.as_deref() == Some(grant.connection_id.as_str())
                && status.install_id.as_deref() == Some(install_id)
        });
        assert!(online, "等待托管 Worker 上线超时：{:?}", self.supervisor.status());
        grant.connection_id
    }

    fn status_history_contains(&self, state: &str, reason: Option<&str>) -> bool {
        self.statuses
            .lock()
            .map(|guard| {
                guard.iter().any(|status| {
                    status.state == state
                        && match reason {
                            Some(code) => status.reason_code.as_deref() == Some(code),
                            None => true,
                        }
                })
            })
            .unwrap_or(false)
    }

    fn observation(&self) -> Option<ExecutionObservation> {
        self.supervisor.execution_observation()
    }
}

impl Drop for ExecHarness {
    fn drop(&mut self) {
        self.supervisor.shutdown();
    }
}

/// 以单次 write_all 追加一条命令（整行含换行），避免模拟 Worker 轮询读到半行。
fn append_command_line(state_dir: &Path, raw: &str) {
    let payload = format!("{}\n", json!({ "emitRaw": raw }));
    let mut file = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(state_dir.join("hub-commands.jsonl"))
        .expect("open hub commands file");
    file.write_all(payload.as_bytes()).expect("append hub command");
}

fn ledger_entry(partition: &PartitionStorage, run_id: &str) -> Option<StopLedgerEntry> {
    partition
        .load_stop_ledger()
        .ok()
        .and_then(|record| record.entries.into_iter().find(|entry| entry.run_id == run_id))
}

fn wait_ledger_entry(
    partition: &PartitionStorage,
    run_id: &str,
    timeout: Duration,
    pred: impl Fn(&StopLedgerEntry) -> bool,
    label: &str,
) -> StopLedgerEntry {
    let mut found: Option<StopLedgerEntry> = None;
    let ok = wait_until(timeout, || {
        found = ledger_entry(partition, run_id).filter(|entry| pred(entry));
        found.is_some()
    });
    assert!(
        ok,
        "等待停工账本条件超时（{label}）：当前={:?}",
        ledger_entry(partition, run_id)
    );
    found.expect("ledger entry")
}

fn wait_pending_marker_cleared(partition: &PartitionStorage, label: &str) {
    let cleared = wait_until(LEDGER_TIMEOUT, || pending_marker_sessions(partition).is_empty());
    assert!(
        cleared,
        "等待待补证清单清空超时（{label}）：{:?}",
        pending_marker_sessions(partition)
    );
}

fn pending_marker_sessions(partition: &PartitionStorage) -> Vec<String> {
    let path = partition.worker_home().join("pending-stop-evidence.json");
    let Ok(text) = fs::read_to_string(path) else {
        return Vec::new();
    };
    serde_json::from_str::<Value>(&text)
        .ok()
        .and_then(|value| value.get("sessions").cloned())
        .and_then(|value| serde_json::from_value::<Vec<String>>(value).ok())
        .unwrap_or_default()
}

fn job_accepted(run_id: &str, session_id: &str, client_msg_id: &str, dispatch_seq: &str, stop_epoch: &str) -> Value {
    json!({
        "type": "job.accepted",
        "receiptStoreId": RECEIPT_STORE_ID,
        "sessionId": session_id,
        "clientMsgId": client_msg_id,
        "dispatchSeq": dispatch_seq,
        "runId": run_id,
        "stopEpoch": stop_epoch
    })
}

fn permit_challenge(connection_id: &str, sequence: u64, challenge_id: &str) -> Value {
    json!({
        "type": "permit.challenge",
        "connectionId": connection_id,
        "sequence": sequence,
        "challengeId": challenge_id,
        "expiresInMs": 15000
    })
}

fn permit_granted(connection_id: &str, sequence: u64, challenge_id: &str, expires_in_ms: u64) -> Value {
    json!({
        "type": "permit.granted",
        "connectionId": connection_id,
        "sequence": sequence,
        "challengeId": challenge_id,
        "expiresInMs": expires_in_ms
    })
}

/// 完成一次许可握手：挑战 → 壳发 permit.request → 授予 → 壳发 permit.arm，返回 (请求发出时刻, arm 消息)。
fn handshake(
    harness: &ExecHarness,
    pid: u32,
    connection_id: &str,
    sequence: u64,
    challenge_id: &str,
    grant_at_ms: u64,
) -> (u64, Value) {
    let sent_at = harness.clock.get();
    harness.emit(&permit_challenge(connection_id, sequence, challenge_id));
    let request = harness.wait_shell(
        pid,
        LEDGER_TIMEOUT,
        |msg| {
            msg.get("type").and_then(Value::as_str) == Some("permit.request")
                && msg.get("sequence").and_then(Value::as_u64) == Some(sequence)
                && msg.get("challengeId").and_then(Value::as_str) == Some(challenge_id)
                && msg.get("connectionId").and_then(Value::as_str) == Some(connection_id)
        },
        "permit.request",
    );
    assert_eq!(request["type"], json!("permit.request"));
    harness.clock.set(grant_at_ms);
    harness.emit(&permit_granted(connection_id, sequence, challenge_id, 15000));
    let arm = harness.wait_shell(
        pid,
        LEDGER_TIMEOUT,
        |msg| {
            msg.get("type").and_then(Value::as_str) == Some("permit.arm")
                && msg.get("sequence").and_then(Value::as_u64) == Some(sequence)
                && msg.get("challengeId").and_then(Value::as_str) == Some(challenge_id)
                && msg.get("connectionId").and_then(Value::as_str) == Some(connection_id)
        },
        "permit.arm",
    );
    (sent_at, arm)
}

// ---------------------------------------------------------------------------
// 场景 1：首许可前零执行 → 握手 → 恰逢截止到期停工 → 账本判定 → 重启补证
// ---------------------------------------------------------------------------

#[test]
fn supervisor_permit_expiry_stops_job_tree_records_ledger_and_reconciles_evidence() {
    let hub = Arc::new(ExecHub::new());
    let harness = ExecHarness::new("expiry", Arc::clone(&hub), None, true, 1_000);
    hub.add_identity(TOKEN_OWNER, OWNER_ID, SID, DATA_EPOCH);
    hub.set_expected_outcome("msg-started", "interrupted");
    hub.set_expected_outcome("msg-accepted", "canceled");
    let (install_id, _key) = harness.preseed(OWNER_ID, DATA_EPOCH, &fixture_43('c', 1), 7);
    let partition = harness.partition(OWNER_ID);

    // 1) 未取得任何许可前：连接已绑定但执行门关闭，job.accepted 必须被拒且账本零写入。
    harness.sync(OWNER_ID, SID, DATA_EPOCH, TOKEN_OWNER);
    let conn1 = harness.register_next(0, &install_id, 1);
    let pid1 = harness.last_pid();
    let child1 = harness.child_of(pid1);
    let obs = harness.observation().expect("execution observation");
    assert_eq!(obs.connection_id.as_deref(), Some(conn1.as_str()));
    assert!(!obs.armed && !obs.sealed);
    assert_eq!(obs.deadline_ms, None);
    assert_eq!(obs.armed_events, 0);
    assert!(obs.observed_started.is_empty());

    harness.emit(&job_accepted(RUN_PRESTART, SESSION_A, "msg-pre", "1", "1"));
    let ack = harness.wait_shell(
        pid1,
        LEDGER_TIMEOUT,
        |msg| {
            msg.get("type").and_then(Value::as_str) == Some("job.ack")
                && msg.get("runId").and_then(Value::as_str) == Some(RUN_PRESTART)
        },
        "首许可前 job.ack 拒绝",
    );
    assert_eq!(ack["ok"], json!(false), "执行门未武装时不得持久登记放行");
    assert!(partition.load_stop_ledger().unwrap().entries.is_empty());

    // 2) 跨代挑战与错配授予被忽略，不产生任何管道写入。
    harness.emit(&permit_challenge(&uuid_n(0xdead), 1, CHALLENGE_X));
    let ignored_cross = wait_until(Duration::from_secs(5), || {
        harness.observation().map(|o| o.last_ignored == Some("connection_mismatch")).unwrap_or(false)
    });
    assert!(ignored_cross, "跨代挑战必须被忽略");
    harness.emit(&permit_granted(&conn1, 1, CHALLENGE_X, 15000));
    let ignored_grant = wait_until(Duration::from_secs(5), || {
        harness.observation().map(|o| o.last_ignored == Some("no_pending_request")).unwrap_or(false)
    });
    assert!(ignored_grant, "无待决请求的授予必须被忽略");
    assert_eq!(harness.shell_messages(pid1).iter().filter(|m| m["type"] == json!("permit.request")).count(), 0);

    // 3) 挑战 → 许可请求：本地截止 = 请求发出时刻 1000 + 15000 = 16000（待决期同样 15 秒）。
    harness.emit(&permit_challenge(&conn1, 1, CHALLENGE_1));
    let request = harness.wait_shell(
        pid1,
        LEDGER_TIMEOUT,
        |msg| msg["type"] == json!("permit.request") && msg["sequence"] == json!(1),
        "首份许可请求",
    );
    assert_eq!(request["connectionId"], json!(conn1));
    assert_eq!(request["challengeId"], json!(CHALLENGE_1));
    let obs = harness.observation().unwrap();
    assert_eq!(obs.pending_request_sent_ms, Some(1_000));
    assert_eq!(obs.deadline_ms, Some(16_000));
    assert_eq!(obs.last_granted_request_sent_ms, None);
    assert!(!obs.armed);

    // 同一序号重复挑战（旧序号）被忽略。
    harness.emit(&permit_challenge(&conn1, 1, CHALLENGE_X));
    assert!(wait_until(Duration::from_secs(5), || {
        harness.observation().map(|o| o.last_ignored == Some("stale_sequence")).unwrap_or(false)
    }));

    // 4) 时刻 2500 收到授予：武装剩余 13500ms；截止仍是本机请求发出时刻 + 15 秒。
    harness.clock.set(2_500);
    harness.emit(&permit_granted(&conn1, 1, CHALLENGE_1, 15000));
    let arm = harness.wait_shell(
        pid1,
        LEDGER_TIMEOUT,
        |msg| msg["type"] == json!("permit.arm") && msg["sequence"] == json!(1),
        "首份许可武装",
    );
    assert_eq!(arm["connectionId"], json!(conn1));
    assert_eq!(arm["challengeId"], json!(CHALLENGE_1));
    assert_eq!(arm["remainingMs"], json!(13_500));
    let obs = harness.observation().unwrap();
    assert!(obs.armed && !obs.sealed);
    assert_eq!(obs.armed_sequence, Some(1));
    assert_eq!(obs.deadline_ms, Some(16_000));
    assert_eq!(obs.last_granted_request_sent_ms, Some(1_000));
    assert_eq!(obs.pending_request_sent_ms, None);
    assert_eq!(obs.armed_events, 1);

    // 5) 执行前登记：accepted 落盘并回执 ok=true，原键与连接代完整关联。
    harness.emit(&job_accepted(RUN_STARTED, SESSION_A, "msg-started", "1", "1"));
    let ack = harness.wait_shell(
        pid1,
        LEDGER_TIMEOUT,
        |msg| msg["type"] == json!("job.ack") && msg["runId"] == json!(RUN_STARTED),
        "开始前登记回执",
    );
    assert_eq!(ack["ok"], json!(true));
    let accepted = ledger_entry(&partition, RUN_STARTED).expect("accepted entry");
    assert_eq!(accepted.phase, "accepted");
    assert_eq!(accepted.install_id, install_id);
    assert_eq!(accepted.receipt_store_id, RECEIPT_STORE_ID);
    assert_eq!(accepted.session_id, SESSION_A);
    assert_eq!(accepted.client_msg_id, "msg-started");
    assert_eq!(accepted.dispatch_seq, "1");
    assert_eq!(accepted.stop_epoch, "1");
    assert_eq!(accepted.connection_id, conn1);
    assert_eq!(accepted.confirmation, "unconfirmed");

    // 6) 开始执行证明落盘（job.started）→ 账本 started。
    harness.emit(&json!({"type": "job.started", "runId": RUN_STARTED}));
    let started = wait_ledger_entry(
        &partition,
        RUN_STARTED,
        LEDGER_TIMEOUT,
        |entry| entry.phase == "started" && entry.started_at.is_some(),
        "开始执行证明",
    );
    assert_eq!(harness.observation().unwrap().observed_started, vec![RUN_STARTED.to_string()]);
    assert!(started.started_at.is_some());

    // 7) 截止前 1 毫秒（15999）仍可登记第二个 Job；它从未收到 job.started（仅接收未开始）。
    harness.clock.set(15_999);
    harness.emit(&job_accepted(RUN_ACCEPTED, SESSION_A, "msg-accepted", "2", "1"));
    let ack2 = harness.wait_shell(
        pid1,
        LEDGER_TIMEOUT,
        |msg| msg["type"] == json!("job.ack") && msg["runId"] == json!(RUN_ACCEPTED),
        "截止前最后一毫秒登记",
    );
    assert_eq!(ack2["ok"], json!(true));

    // Worker 真实收据账本：已开始者有 startedAt，未开始者无 startedAt。
    write_text(
        &partition.worker_home().join("dispatch-receipts.json"),
        &json!({
            "version": 1,
            "installId": install_id,
            "id": RECEIPT_STORE_ID,
            "sessions": [],
            "receipts": [
                {"sessionId": SESSION_A, "clientMsgId": "msg-started", "dispatchSeq": "1", "stopEpoch": "1", "runId": RUN_STARTED, "startedAt": "2026-12-22T00:00:01Z"},
                {"sessionId": SESSION_A, "clientMsgId": "msg-accepted", "dispatchSeq": "2", "stopEpoch": "1", "runId": RUN_ACCEPTED}
            ]
        })
        .to_string(),
    );

    // 8) 时钟到达本机截止 16000（等于截止即过期）：封代停 Job，整棵进程树归零，写停止事实。
    harness.clock.set(16_000);
    let stopped = wait_until(LEDGER_TIMEOUT, || !process_alive(pid1) && !process_alive(child1));
    assert!(stopped, "到期后旧 Job 进程树未归零（pid1={pid1}, child1={child1}）");
    assert!(
        harness.status_history_contains("offline", Some(worker_reason::PERMIT_EXPIRED)),
        "到期停工必须上报 permit_expired：{:?}",
        harness.statuses.lock().unwrap()
    );
    let e1 = wait_ledger_entry(
        &partition,
        RUN_STARTED,
        LEDGER_TIMEOUT,
        |entry| entry.phase == "stopped",
        "已开始条目停止事实",
    );
    assert_eq!(e1.outcome.as_deref(), Some("interrupted"));
    assert_eq!(e1.outcome_basis.as_deref(), Some("executed_and_stopped"));
    assert_eq!(e1.stop_reason.as_deref(), Some("permit_expired"));
    assert!(e1.stop_intent_at.is_some());
    assert!(e1.stop_zero_at.is_some());
    assert_eq!(e1.evidence_digest.as_deref().map(str::len), Some(43));
    assert_eq!(e1.evidence_digest.as_deref(), Some(compute_evidence_digest(&e1).as_str()));
    let e2 = wait_ledger_entry(
        &partition,
        RUN_ACCEPTED,
        LEDGER_TIMEOUT,
        |entry| entry.phase == "stopped",
        "未开始条目停止事实",
    );
    assert_eq!(e2.outcome.as_deref(), Some("canceled"));
    assert_eq!(e2.outcome_basis.as_deref(), Some("proven_not_started"));
    assert!(e2.started_at.is_none());
    assert!(e2.stop_zero_at.is_some());
    assert_eq!(e2.evidence_digest.as_deref().map(str::len), Some(43));
    // 停止事实落盘后再写待补证清单（异步紧随账本写入，等待其出现）。
    assert!(
        wait_until(LEDGER_TIMEOUT, || pending_marker_sessions(&partition) == vec![SESSION_A.to_string()]),
        "停工后待补证清单应列出待补证会话：{:?}",
        pending_marker_sessions(&partition)
    );

    // 9) 重启：新连接代重新取票注册（旧进程已死，新连接号不同）。
    let conn2 = harness.register_next(1, &install_id, 1);
    let pid2 = harness.last_pid();
    assert_ne!(conn2, conn1);
    assert_ne!(pid2, pid1);
    assert!(process_alive(pid2), "重启后的新 Worker 应在运行");

    // 10) 注册后按固定顺序先收到待补证清单，再收到补证确认；中枢真实验签并核对水位已先落盘。
    let final_check = wait_until(LEDGER_TIMEOUT, || {
        hub.verified_signatures() >= 2
            && ledger_entry(&partition, RUN_STARTED)
                .map(|e| e.confirmation == "confirmed")
                .unwrap_or(false)
            && ledger_entry(&partition, RUN_ACCEPTED)
                .map(|e| e.confirmation == "confirmed")
                .unwrap_or(false)
    });
    assert!(
        final_check,
        "等待停工证据补证确认超时：verified={} receipts={:?} e1={:?} e2={:?}",
        hub.verified_signatures(),
        hub.receipts(),
        ledger_entry(&partition, RUN_STARTED),
        ledger_entry(&partition, RUN_ACCEPTED)
    );
    assert_eq!(hub.stop_challenge_requests(), 2);
    assert_eq!(hub.stop_submits(), 2);
    assert_eq!(hub.rejected_signatures(), 0);
    assert_eq!(hub.watermark_persisted_at_submit(), Some(true), "提交前必须已把停止水位推进并落盘");
    let receipts = hub.receipts();
    assert_eq!(receipts.len(), 2);
    let receipt_for = |run_id: &str| {
        receipts
            .iter()
            .find(|receipt| receipt["runId"] == json!(run_id))
            .cloned()
            .expect("receipt for run")
    };
    let receipt1 = receipt_for(RUN_STARTED);
    let receipt2 = receipt_for(RUN_ACCEPTED);
    assert_eq!(receipt1["outcome"], json!("interrupted"));
    assert_eq!(receipt2["outcome"], json!("canceled"));
    for (run_id, receipt) in [(RUN_STARTED, &receipt1), (RUN_ACCEPTED, &receipt2)] {
        let entry = ledger_entry(&partition, run_id).unwrap();
        assert_eq!(entry.confirmation, "confirmed");
        assert_eq!(entry.hub_receipt_id.as_deref(), receipt["receiptId"].as_str());
        assert_eq!(entry.hub_stop_epoch.as_deref(), Some("7"));
        assert_eq!(entry.stop_watermark, "7");
        assert!(entry.confirmed_at.is_some());
        assert_eq!(entry.last_error, None);
        assert_eq!(entry.evidence_digest.as_deref(), receipt["evidenceDigest"].as_str());
        assert!(entry.stop_zero_at.is_some());
    }
    wait_pending_marker_cleared(&partition, "到期停工补证确认后");

    // 补证确认先落盘再经私有管道通知；模拟 Worker 记录管道消息是异步的，等两条确认都出现在其日志中。
    let notified = wait_until(LEDGER_TIMEOUT, || {
        let messages = harness.shell_messages(pid2);
        let confirmed = messages.iter().filter(|msg| msg["type"] == json!("stop.confirmed")).count();
        confirmed >= 2 && messages.iter().any(|msg| msg["type"] == json!("stop.pending"))
    });
    assert!(
        notified,
        "等待新 Worker 收到 stop.pending 与两次 stop.confirmed 超时：{:?}",
        harness.shell_messages(pid2)
    );
    let messages = harness.shell_messages(pid2);
    let pending_index = messages
        .iter()
        .position(|msg| msg["type"] == json!("stop.pending"))
        .expect("新 Worker 应收到 stop.pending");
    assert_eq!(messages[pending_index]["sessions"], json!([SESSION_A]));
    let confirmed_indexes: Vec<usize> = messages
        .iter()
        .enumerate()
        .filter(|(_, msg)| msg["type"] == json!("stop.confirmed"))
        .map(|(index, _)| index)
        .collect();
    assert_eq!(confirmed_indexes.len(), 2, "两个待补证条目都应通知确认：{messages:?}");
    assert!(confirmed_indexes.iter().all(|index| *index > pending_index), "stop.pending 必须先于 stop.confirmed");
    let mut confirmed_pairs: Vec<(String, String)> = messages
        .iter()
        .filter(|msg| msg["type"] == json!("stop.confirmed"))
        .map(|msg| {
            (
                msg["outcome"].as_str().unwrap_or("").to_string(),
                format!("{}:{}", msg["sessionId"].as_str().unwrap_or(""), msg["stopEpoch"].as_str().unwrap_or("")),
            )
        })
        .collect();
    confirmed_pairs.sort();
    assert_eq!(
        confirmed_pairs,
        vec![
            ("canceled".to_string(), format!("{SESSION_A}:7")),
            ("interrupted".to_string(), format!("{SESSION_A}:7")),
        ]
    );
    // 补证确认后新连接才可重新武装（新代尚未授权，门保持关闭）。
    let obs2 = harness.observation().unwrap();
    assert_eq!(obs2.connection_id.as_deref(), Some(conn2.as_str()));
    assert!(!obs2.armed);
    assert!(obs2.observed_started.is_empty());
}

// ---------------------------------------------------------------------------
// 场景 2：真实 close（worker.unregistered）立即停工并补证
// ---------------------------------------------------------------------------

#[test]
fn supervisor_connection_lost_stops_immediately_and_reconciles_from_observed_started() {
    let hub = Arc::new(ExecHub::new());
    let harness = ExecHarness::new("lost", Arc::clone(&hub), None, true, 1_000);
    hub.add_identity(TOKEN_OWNER, OWNER_ID, SID, DATA_EPOCH);
    hub.set_expected_outcome("msg-lost", "interrupted");
    let (install_id, _key) = harness.preseed(OWNER_ID, DATA_EPOCH, &fixture_43('c', 2), 7);
    let partition = harness.partition(OWNER_ID);

    harness.sync(OWNER_ID, SID, DATA_EPOCH, TOKEN_OWNER);
    let conn1 = harness.register_next(0, &install_id, 1);
    let pid1 = harness.last_pid();
    let child1 = harness.child_of(pid1);

    let (_sent_at, arm) = handshake(&harness, pid1, &conn1, 1, CHALLENGE_1, 1_500);
    assert_eq!(arm["remainingMs"], json!(14_500));
    harness.emit(&job_accepted(RUN_CONNECTION_LOST, SESSION_A, "msg-lost", "1", "1"));
    let ack = harness.wait_shell(
        pid1,
        LEDGER_TIMEOUT,
        |msg| msg["type"] == json!("job.ack") && msg["runId"] == json!(RUN_CONNECTION_LOST),
        "登记回执",
    );
    assert_eq!(ack["ok"], json!(true));
    harness.emit(&json!({"type": "job.started", "runId": RUN_CONNECTION_LOST}));
    wait_ledger_entry(
        &partition,
        RUN_CONNECTION_LOST,
        LEDGER_TIMEOUT,
        |entry| entry.phase == "started",
        "开始执行证明",
    );

    // 不写任何收据文件：仅凭壳进程内观察到的 job.started 也必须判为 interrupted。
    harness.emit(&json!({"type": "worker.unregistered"}));
    let stopped = wait_until(LEDGER_TIMEOUT, || !process_alive(pid1) && !process_alive(child1));
    assert!(stopped, "真实 close 必须立即终止整棵 Job 进程树");
    assert!(harness.status_history_contains("offline", Some(worker_reason::CONNECTION_LOST)));
    let entry = wait_ledger_entry(
        &partition,
        RUN_CONNECTION_LOST,
        LEDGER_TIMEOUT,
        |entry| entry.phase == "stopped",
        "连接关闭后的停止事实",
    );
    assert_eq!(entry.outcome.as_deref(), Some("interrupted"));
    assert_eq!(entry.outcome_basis.as_deref(), Some("executed_and_stopped"));
    assert_eq!(entry.stop_reason.as_deref(), Some("connection_lost"));
    assert!(entry.stop_zero_at.is_some());

    let conn2 = harness.register_next(1, &install_id, 1);
    assert_ne!(conn2, conn1);
    let confirmed = wait_until(LEDGER_TIMEOUT, || {
        hub.verified_signatures() >= 1
            && ledger_entry(&partition, RUN_CONNECTION_LOST)
                .map(|e| e.confirmation == "confirmed")
                .unwrap_or(false)
    });
    assert!(confirmed, "真实 close 停工后应回原中枢补交停工证据：verified={}", hub.verified_signatures());
    assert_eq!(hub.watermark_persisted_at_submit(), Some(true));
    let entry = ledger_entry(&partition, RUN_CONNECTION_LOST).unwrap();
    assert_eq!(entry.stop_watermark, "7");
    assert_eq!(entry.hub_stop_epoch.as_deref(), Some("7"));
    assert_eq!(entry.confirmation, "confirmed");
    assert_eq!(entry.hub_receipt_id.as_deref(), hub.receipts()[0]["receiptId"].as_str());
    assert_eq!(hub.receipts()[0]["outcome"], json!("interrupted"));
    wait_pending_marker_cleared(&partition, "真实 close 补证确认后");
    assert!(process_alive(harness.last_pid()));
}

// ---------------------------------------------------------------------------
// 场景 3：切换身份立即停旧 Job；回原主人新 sid 后按原安装凭证离线补证
// ---------------------------------------------------------------------------

#[test]
fn supervisor_identity_switch_stops_old_job_and_new_owner_sid_reconciles_evidence() {
    let hub = Arc::new(ExecHub::new());
    let harness = ExecHarness::new("identity", Arc::clone(&hub), None, true, 1_000);
    hub.add_identity(TOKEN_OWNER, OWNER_ID, SID, DATA_EPOCH);
    hub.add_identity(TOKEN_OWNER_RENEWED, OWNER_ID, SID_RENEWED, DATA_EPOCH);
    hub.add_identity(TOKEN_OTHER, OTHER_OWNER_ID, OTHER_SID, OTHER_EPOCH);
    hub.set_expected_outcome("msg-switch", "interrupted");
    let (install_owner, _key1) = harness.preseed(OWNER_ID, DATA_EPOCH, &fixture_43('c', 3), 7);
    let (install_other, _key2) = harness.preseed(OTHER_OWNER_ID, OTHER_EPOCH, &fixture_43('c', 4), 9);
    let partition_owner = harness.partition(OWNER_ID);
    let partition_other = harness.partition(OTHER_OWNER_ID);

    harness.sync(OWNER_ID, SID, DATA_EPOCH, TOKEN_OWNER);
    let conn1 = harness.register_next(0, &install_owner, 1);
    let pid1 = harness.last_pid();
    let child1 = harness.child_of(pid1);
    handshake(&harness, pid1, &conn1, 1, CHALLENGE_1, 1_200);
    harness.emit(&job_accepted(RUN_IDENTITY_SWITCH, SESSION_A, "msg-switch", "1", "1"));
    harness.wait_shell(
        pid1,
        LEDGER_TIMEOUT,
        |msg| msg["type"] == json!("job.ack") && msg["runId"] == json!(RUN_IDENTITY_SWITCH) && msg["ok"] == json!(true),
        "登记回执",
    );
    harness.emit(&json!({"type": "job.started", "runId": RUN_IDENTITY_SWITCH}));
    wait_ledger_entry(
        &partition_owner,
        RUN_IDENTITY_SWITCH,
        LEDGER_TIMEOUT,
        |entry| entry.phase == "started",
        "原身份开始执行证明",
    );

    // 切到另一个主人：旧 Job 立即被整树终止并写停止事实（不等待许可到期）。
    harness.sync(OTHER_OWNER_ID, OTHER_SID, OTHER_EPOCH, TOKEN_OTHER);
    assert!(
        wait_until(LEDGER_TIMEOUT, || !process_alive(pid1) && !process_alive(child1)),
        "切换身份后旧 Job 进程树必须归零"
    );
    let entry = wait_ledger_entry(
        &partition_owner,
        RUN_IDENTITY_SWITCH,
        LEDGER_TIMEOUT,
        |entry| entry.phase == "stopped",
        "切换身份后的停止事实",
    );
    assert_eq!(entry.outcome.as_deref(), Some("interrupted"));
    assert_eq!(entry.outcome_basis.as_deref(), Some("executed_and_stopped"));
    assert_eq!(entry.stop_reason.as_deref(), Some("identity_switched"));
    assert!(entry.stop_zero_at.is_some());
    assert_eq!(entry.confirmation, "unconfirmed");
    assert!(
        wait_until(LEDGER_TIMEOUT, || pending_marker_sessions(&partition_owner) == vec![SESSION_A.to_string()]),
        "切换身份停工后待补证清单应列出原会话：{:?}",
        pending_marker_sessions(&partition_owner)
    );

    // 新身份上线：另一个主人的 Worker 启动，原主人的待补证绝不能用其他身份提交。
    let conn2 = harness.register_next(1, &install_other, 1);
    let pid2 = harness.last_pid();
    assert_eq!(harness.supervisor.status().install_id.as_deref(), Some(install_other.as_str()));
    assert_ne!(conn2, conn1);
    thread::sleep(Duration::from_millis(250));
    assert_eq!(hub.stop_challenge_requests(), 0, "其他身份不得为原主人补交停工证据");
    assert_eq!(ledger_entry(&partition_owner, RUN_IDENTITY_SWITCH).unwrap().confirmation, "unconfirmed");
    assert!(partition_other.load_stop_ledger().unwrap().entries.is_empty());

    // 回到原主人（新的有效桌面 sid，同一安装凭证）：旧身份 Worker 先停，再用新 sid 离线补证。
    harness.sync(OWNER_ID, SID_RENEWED, DATA_EPOCH, TOKEN_OWNER_RENEWED);
    assert!(wait_until(LEDGER_TIMEOUT, || !process_alive(pid2)), "切回原主人后另一身份的 Worker 应停止");
    let conn3 = harness.register_next(2, &install_owner, 1);
    assert_ne!(conn3, conn1);
    let confirmed = wait_until(LEDGER_TIMEOUT, || {
        hub.verified_signatures() >= 1
            && ledger_entry(&partition_owner, RUN_IDENTITY_SWITCH)
                .map(|e| e.confirmation == "confirmed")
                .unwrap_or(false)
    });
    assert!(
        confirmed,
        "原主人新 sid 应能用同一安装凭证完成补证：verified={} challenges={}",
        hub.verified_signatures(),
        hub.stop_challenge_requests()
    );
    let challenges_sid = hub.stop_challenge_sids();
    assert_eq!(challenges_sid, vec![SID_RENEWED.to_string()], "补证必须绑定当前有效的新主人 sid");
    assert_eq!(hub.stop_challenge_requests(), 1, "另一身份的注册不得触发任何补证挑战");
    assert_eq!(hub.watermark_persisted_at_submit(), Some(true));
    let entry = ledger_entry(&partition_owner, RUN_IDENTITY_SWITCH).unwrap();
    assert_eq!(entry.confirmation, "confirmed");
    assert_eq!(entry.stop_watermark, "7");
    assert_eq!(entry.hub_stop_epoch.as_deref(), Some("7"));
    assert_eq!(entry.stop_reason.as_deref(), Some("identity_switched"));
    assert_eq!(hub.receipts().len(), 1);
    assert_eq!(hub.receipts()[0]["installId"], json!(install_owner));
    assert_eq!(hub.receipts()[0]["outcome"], json!("interrupted"));
    wait_pending_marker_cleared(&partition_owner, "新 sid 补证确认后");
}

// ---------------------------------------------------------------------------
// 场景 4：停工落盘短暂失败后经重连恢复原条目；持续失败时保持未知、不冒充已停
// ---------------------------------------------------------------------------

#[test]
fn supervisor_persistent_stop_persist_failure_keeps_entry_unknown_without_evidence() {
    let hub = Arc::new(ExecHub::new());
    let fail_token: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(Some(
        "\"phase\":\"accepted\"".to_string(),
    )));
    let cipher: Arc<dyn SecretCipher> = Arc::new(PhaseFailCipher {
        fail_token: Arc::clone(&fail_token),
    });
    let harness = ExecHarness::new("persist-fail", Arc::clone(&hub), Some(cipher), true, 1_000);
    hub.add_identity(TOKEN_OWNER, OWNER_ID, SID, DATA_EPOCH);
    hub.set_expected_outcome("msg-persist-failed", "interrupted");
    let (install_id, _key) = harness.preseed(OWNER_ID, DATA_EPOCH, &fixture_43('c', 7), 7);
    let partition = harness.partition(OWNER_ID);

    harness.sync(OWNER_ID, SID, DATA_EPOCH, TOKEN_OWNER);
    let conn1 = harness.register_next(0, &install_id, 1);
    let pid1 = harness.last_pid();
    handshake(&harness, pid1, &conn1, 1, CHALLENGE_1, 1_500);

    // 1) 执行前登记落盘失败：job.ack 必须为 false，账本零条目（不得以未落盘登记放行执行）。
    harness.emit(&job_accepted(RUN_PERSIST_FAILED, SESSION_A, "msg-persist-failed", "1", "1"));
    let rejected_ack = harness.wait_shell(
        pid1,
        LEDGER_TIMEOUT,
        |msg| {
            msg["type"] == json!("job.ack")
                && msg["runId"] == json!(RUN_PERSIST_FAILED)
        },
        "落盘失败时的登记回执",
    );
    assert_eq!(rejected_ack["ok"], json!(false));
    assert!(partition.load_stop_ledger().unwrap().entries.is_empty());

    // 2) 恢复登记与开始执行；随后令停工意图落盘持续失败（含重连后的恢复尝试）。
    *fail_token.lock().unwrap() = None;
    harness.emit(&job_accepted(RUN_PERSIST_FAILED, SESSION_A, "msg-persist-failed", "1", "1"));
    let ok_ack = harness.wait_shell(
        pid1,
        LEDGER_TIMEOUT,
        |msg| {
            msg["type"] == json!("job.ack")
                && msg["runId"] == json!(RUN_PERSIST_FAILED)
                && msg["ok"] == json!(true)
        },
        "恢复后的登记回执",
    );
    assert_eq!(ok_ack["ok"], json!(true));
    harness.emit(&json!({"type": "job.started", "runId": RUN_PERSIST_FAILED}));
    wait_ledger_entry(
        &partition,
        RUN_PERSIST_FAILED,
        LEDGER_TIMEOUT,
        |entry| entry.phase == "started" && entry.started_at.is_some(),
        "恢复后的开始执行证明",
    );

    *fail_token.lock().unwrap() = Some("\"phase\":\"stopping\"".to_string());
    harness.emit(&json!({"type": "worker.unregistered"}));
    assert!(
        wait_until(LEDGER_TIMEOUT, || !process_alive(pid1)),
        "即使账本落盘失败也必须先终止旧 Job 进程树"
    );
    let entry = ledger_entry(&partition, RUN_PERSIST_FAILED).expect("entry");
    assert_eq!(entry.phase, "started");
    assert!(entry.stop_intent_at.is_none());
    assert!(entry.stop_zero_at.is_none());
    assert!(entry.outcome.is_none());
    assert!(entry.outcome_basis.is_none());
    assert_eq!(entry.confirmation, "unconfirmed");
    assert!(!entry.needs_evidence());
    assert!(
        wait_until(Duration::from_secs(2), || {
            harness.supervisor.pending_stop_recovery_count() == 1
        }),
        "停工意图落盘失败应保留待恢复记录"
    );

    // 3) 落盘故障持续期间重连：仍保持未知，不出现虚假已停或可上报证据。
    let conn2 = harness.register_next(1, &install_id, 1);
    let pid2 = harness.last_pid();
    assert_ne!(conn2, conn1);
    thread::sleep(Duration::from_millis(400));
    let still = ledger_entry(&partition, RUN_PERSIST_FAILED).expect("entry");
    assert_eq!(still.phase, "started");
    assert!(still.stop_intent_at.is_none());
    assert!(still.stop_zero_at.is_none());
    assert!(still.outcome.is_none());
    assert!(!still.needs_evidence());
    assert_eq!(harness.supervisor.pending_stop_recovery_count(), 1);
    assert_eq!(hub.stop_challenge_requests(), 0);
    assert_eq!(hub.stop_submits(), 0);
    assert_eq!(hub.verified_signatures(), 0);
    assert_eq!(pending_marker_sessions(&partition), Vec::<String>::new());
    assert_eq!(harness.starts().len(), 2);
    assert_eq!(
        harness
            .shell_messages(pid2)
            .iter()
            .filter(|msg| msg["type"] == json!("job.ack"))
            .count(),
        0,
        "持久失败期间不得重新派发或重跑旧任务"
    );
}

#[test]
fn supervisor_failed_ledger_persist_blocks_registration_and_never_claims_stopped() {
    let hub = Arc::new(ExecHub::new());
    hub.add_identity(TOKEN_OWNER, OWNER_ID, SID, DATA_EPOCH);
    hub.set_expected_outcome("msg-persist-failed", "interrupted");
    let dir = TestDir::new("persist-fail");
    let storage_root = dir.join("storage");
    let state_dir = dir.join("worker-state");
    fs::create_dir_all(&state_dir).expect("create state dir");
    // 预置分区（正常写入），随后通过可切换失败密码器驱动托管壳。
    let flag = Arc::new(AtomicBool::new(false));
    let preset_storage = WorkerStorage::new(&storage_root);
    let key = signing_key_with(7);
    let install_id = uuid_n(0x1007);
    hub.add_device(&install_id, OWNER_ID, DATA_EPOCH, &fixture_43('c', 7), &key.public_key);
    let preset_partition = preset_storage.partition(HUB_BASE, OWNER_ID);
    preset_partition.save_signing_key(&key).unwrap();
    preset_partition
        .save_identity_marker(&DeviceIdentityRecord {
            install_id: install_id.clone(),
            revision: 1,
            data_epoch: DATA_EPOCH.to_string(),
            hostname: HOSTNAME.to_string(),
        })
        .unwrap();
    preset_partition
        .save_credential(&CredentialRecord {
            install_id: install_id.clone(),
            revision: 1,
            data_epoch: DATA_EPOCH.to_string(),
            hostname: HOSTNAME.to_string(),
            credential: Some(fixture_43('c', 7)),
            phase: "active".to_string(),
        })
        .unwrap();

    let cipher: Arc<dyn SecretCipher> = Arc::new(ToggleFailCipher {
        fail_protect: Arc::clone(&flag),
    });
    let script = write_exec_worker(dir.path());
    let control = write_exec_control(&state_dir, false);
    let clock = Arc::new(FakeClock::new(1_000));
    let statuses: Arc<Mutex<Vec<WorkerShellStatus>>> = Arc::new(Mutex::new(Vec::new()));
    let sink_statuses = Arc::clone(&statuses);
    let status_sink: StatusSink = Arc::new(move |status: WorkerShellStatus| {
        if let Ok(mut guard) = sink_statuses.lock() {
            guard.push(status);
        }
    });
    hub.set_storage_root(&storage_root);
    let supervisor = WorkerSupervisor::with_config(WorkerSupervisorConfig {
        storage_root: storage_root.clone(),
        cipher: Some(Arc::clone(&cipher)),
        transport: hub.clone() as Arc<dyn HubTransport>,
        hostname: HOSTNAME.to_string(),
        hooks: PairingHooks::default(),
        supervisor_hooks: SupervisorHooks::default(),
        launch: WorkerLaunch::Fixed {
            executable: node_executable(),
            args: vec![
                script.to_string_lossy().into_owned(),
                control.to_string_lossy().into_owned(),
            ],
        },
        node_key: Some("desktop-exec-fixture".to_string()),
        retry_base: Duration::from_millis(60),
        retry_max: Duration::from_millis(320),
        status_sink: Some(status_sink),
    });
    supervisor.set_execution_clock(clock.clone());
    let harness_view = HarnessView {
        hub: Arc::clone(&hub),
        state_dir: state_dir.clone(),
        clock: Arc::clone(&clock),
        supervisor: supervisor.clone(),
    };
    harness_view.sync(OWNER_ID, SID, DATA_EPOCH, TOKEN_OWNER);
    let conn1 = harness_view.register_next(0, &install_id, 1);
    let pid1 = harness_view.last_pid();
    handshake_view(&harness_view, pid1, &conn1, 1, CHALLENGE_1, 1_000);
    let partition = preset_storage.partition(HUB_BASE, OWNER_ID);

    // 1) 执行前登记落盘失败：job.ack 必须为 false，账本零条目（不得以未落盘登记放行执行）。
    flag.store(true, Ordering::SeqCst);
    harness_view.emit(&job_accepted(RUN_PERSIST_FAILED, SESSION_A, "msg-persist-failed", "1", "1"));
    let rejected_ack = harness_view.wait_shell(
        pid1,
        LEDGER_TIMEOUT,
        |msg| msg["type"] == json!("job.ack") && msg["runId"] == json!(RUN_PERSIST_FAILED),
        "落盘失败时的登记回执",
    );
    assert_eq!(rejected_ack["ok"], json!(false));
    assert!(partition.load_stop_ledger().unwrap().entries.is_empty());

    // 2) 恢复正常后登记并开始执行；再次令写入失败后发生真实 close。
    flag.store(false, Ordering::SeqCst);
    harness_view.emit(&job_accepted(RUN_PERSIST_FAILED, SESSION_A, "msg-persist-failed", "1", "1"));
    let ok_ack = harness_view.wait_shell(
        pid1,
        LEDGER_TIMEOUT,
        |msg| msg["type"] == json!("job.ack") && msg["runId"] == json!(RUN_PERSIST_FAILED) && msg["ok"] == json!(true),
        "恢复后的登记回执",
    );
    assert_eq!(ok_ack["ok"], json!(true));
    harness_view.emit(&json!({"type": "job.started", "runId": RUN_PERSIST_FAILED}));
    wait_ledger_entry(
        &partition,
        RUN_PERSIST_FAILED,
        LEDGER_TIMEOUT,
        |entry| entry.phase == "started" && entry.started_at.is_some(),
        "恢复后的开始执行证明",
    );

    flag.store(true, Ordering::SeqCst);
    harness_view.emit(&json!({"type": "worker.unregistered"}));
    let killed = wait_until(LEDGER_TIMEOUT, || !process_alive(pid1));
    assert!(killed, "即使账本落盘失败也必须先终止旧 Job 进程树");

    // 3) 停工落盘失败：Job 已停，但账本绝不出现 stopped/outcome/stop_zero_at（不冒充已停）。
    let entry = ledger_entry(&partition, RUN_PERSIST_FAILED).expect("entry");
    assert_eq!(entry.phase, "started");
    assert!(entry.stop_intent_at.is_none());
    assert!(entry.stop_zero_at.is_none());
    assert!(entry.outcome.is_none());
    assert!(entry.outcome_basis.is_none());
    assert_eq!(entry.confirmation, "unconfirmed");
    assert!(!entry.needs_evidence());
    assert!(
        wait_until(Duration::from_secs(2), || {
            supervisor.pending_stop_recovery_count() == 1
        }),
        "停工阶段落盘失败应保留待恢复收口记录，供锁释放/重连重放"
    );

    // 4) 释放短暂落盘故障并重连：原条目经重新收口恢复为 interrupted 并补证；旧任务绝不重跑。
    flag.store(false, Ordering::SeqCst);
    let conn2 = harness_view.register_next(1, &install_id, 1);
    let pid2 = harness_view.last_pid();
    assert_ne!(conn2, conn1);
    let confirmed = wait_until(LEDGER_TIMEOUT, || {
        hub.verified_signatures() >= 1
            && ledger_entry(&partition, RUN_PERSIST_FAILED)
                .map(|e| e.confirmation == "confirmed")
                .unwrap_or(false)
    });
    assert!(
        confirmed,
        "短暂落盘失败释放后重连应恢复原条目并完成补证：verified={} challenges={} submits={} entry={:?}",
        hub.verified_signatures(),
        hub.stop_challenge_requests(),
        hub.stop_submits(),
        ledger_entry(&partition, RUN_PERSIST_FAILED)
    );
    assert_eq!(hub.stop_challenge_requests(), 1);
    assert_eq!(hub.stop_submits(), 1);
    assert_eq!(hub.watermark_persisted_at_submit(), Some(true));
    let entry = ledger_entry(&partition, RUN_PERSIST_FAILED).expect("entry");
    assert_eq!(entry.phase, "stopped");
    assert_eq!(entry.outcome.as_deref(), Some("interrupted"));
    assert_eq!(entry.outcome_basis.as_deref(), Some("executed_and_stopped"));
    assert_eq!(entry.stop_reason.as_deref(), Some("connection_lost"));
    assert!(entry.stop_intent_at.is_some());
    assert!(entry.stop_zero_at.is_some());
    assert_eq!(entry.confirmation, "confirmed");
    assert_eq!(entry.stop_watermark, "7");
    assert_eq!(entry.hub_stop_epoch.as_deref(), Some("7"));
    assert_eq!(entry.last_error, None);
    assert_eq!(hub.receipts().len(), 1);
    assert_eq!(hub.receipts()[0]["outcome"], json!("interrupted"));
    assert_eq!(hub.receipts()[0]["clientMsgId"], json!("msg-persist-failed"));
    assert_eq!(harness_view.starts().len(), 2, "只应新起一份重连 Worker，不得重跑旧任务");
    let pid2_messages = |view: &HarnessView| -> Vec<Value> {
        view.shell_lines()
            .into_iter()
            .filter(|line| line.get("pid").and_then(Value::as_u64) == Some(u64::from(pid2)))
            .filter_map(|line| line.get("msg").cloned())
            .collect()
    };
    assert!(
        wait_until(LEDGER_TIMEOUT, || {
            let messages = pid2_messages(&harness_view);
            messages.iter().any(|msg| msg["type"] == json!("stop.pending"))
                && messages.iter().any(|msg| msg["type"] == json!("stop.confirmed"))
        }),
        "重连 Worker 应收到待补证清单与停工确认：{:?}",
        pid2_messages(&harness_view)
    );
    let pid2_messages = pid2_messages(&harness_view);
    assert_eq!(
        pid2_messages.iter().filter(|msg| msg["type"] == json!("job.ack")).count(),
        0,
        "恢复补证不得重新派发/执行旧任务"
    );
    wait_pending_marker_cleared(&partition, "释放落盘故障重连补证后");
    assert!(
        wait_until(Duration::from_secs(2), || {
            supervisor.pending_stop_recovery_count() == 0
        }),
        "恢复收口成功后应清空待恢复记录"
    );
    supervisor.shutdown();
}

#[test]
fn supervisor_stop_finalize_failure_keeps_unknown_until_reconnect_after_release() {
    let hub = Arc::new(ExecHub::new());
    let fail_token: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
    let cipher: Arc<dyn SecretCipher> = Arc::new(PhaseFailCipher {
        fail_token: Arc::clone(&fail_token),
    });
    let harness = ExecHarness::new("finalize-fail", Arc::clone(&hub), Some(cipher), true, 1_000);
    hub.add_identity(TOKEN_OWNER, OWNER_ID, SID, DATA_EPOCH);
    hub.set_expected_outcome("msg-finalize-fail", "interrupted");
    let (install_id, _key) = harness.preseed(OWNER_ID, DATA_EPOCH, &fixture_43('c', 8), 7);
    let partition = harness.partition(OWNER_ID);

    harness.sync(OWNER_ID, SID, DATA_EPOCH, TOKEN_OWNER);
    let conn1 = harness.register_next(0, &install_id, 1);
    let pid1 = harness.last_pid();
    let child1 = harness.child_of(pid1);
    handshake(&harness, pid1, &conn1, 1, CHALLENGE_1, 1_500);
    harness.emit(&job_accepted(RUN_FINALIZE_FAIL, SESSION_A, "msg-finalize-fail", "1", "1"));
    harness.wait_shell(
        pid1,
        LEDGER_TIMEOUT,
        |msg| {
            msg["type"] == json!("job.ack")
                && msg["runId"] == json!(RUN_FINALIZE_FAIL)
                && msg["ok"] == json!(true)
        },
        "登记回执",
    );
    harness.emit(&json!({"type": "job.started", "runId": RUN_FINALIZE_FAIL}));
    wait_ledger_entry(
        &partition,
        RUN_FINALIZE_FAIL,
        LEDGER_TIMEOUT,
        |entry| entry.phase == "started" && entry.started_at.is_some(),
        "开始执行证明",
    );

    // 仅最终停止事实（phase=stopped）落盘失败：停工意图（phase=stopping）仍成功持久。
    *fail_token.lock().unwrap() = Some("\"phase\":\"stopped\"".to_string());
    harness.emit(&json!({"type": "worker.unregistered"}));
    assert!(
        wait_until(LEDGER_TIMEOUT, || !process_alive(pid1) && !process_alive(child1)),
        "停工必须终止整棵 Job 进程树"
    );
    let stopping = wait_ledger_entry(
        &partition,
        RUN_FINALIZE_FAIL,
        LEDGER_TIMEOUT,
        |entry| entry.phase == "stopping" && entry.stop_intent_at.is_some(),
        "停工意图已落盘",
    );
    assert!(stopping.stop_zero_at.is_none(), "停止事实未落盘前不得写归零时间");
    assert!(stopping.outcome.is_none(), "停止事实未落盘前不得写结果");
    assert!(!stopping.needs_evidence());

    // 故障持续期间重连：仍保持未知，不产生虚假已停或可上报证据。
    let conn2 = harness.register_next(1, &install_id, 1);
    let pid2 = harness.last_pid();
    assert_ne!(conn2, conn1);
    thread::sleep(Duration::from_millis(400));
    let still = ledger_entry(&partition, RUN_FINALIZE_FAIL).expect("entry");
    assert_eq!(still.phase, "stopping");
    assert!(still.stop_zero_at.is_none());
    assert!(still.outcome.is_none());
    assert!(!still.needs_evidence());
    assert_eq!(hub.stop_challenge_requests(), 0);
    assert_eq!(hub.stop_submits(), 0);
    assert_eq!(hub.verified_signatures(), 0);
    assert_eq!(pending_marker_sessions(&partition), Vec::<String>::new());
    assert_eq!(
        harness.supervisor.pending_stop_recovery_count(),
        1,
        "最终停止事实持续落盘失败时应保留待恢复记录且不丢失原条目"
    );

    // 释放故障后再次重连：原条目可核验收口为 interrupted 并补证，绝不重跑旧任务。
    *fail_token.lock().unwrap() = None;
    harness.emit(&json!({"type": "worker.unregistered"}));
    assert!(wait_until(LEDGER_TIMEOUT, || !process_alive(pid2)), "第二次重连前旧 Worker 应停止");
    let conn3 = harness.register_next(2, &install_id, 1);
    let pid3 = harness.last_pid();
    assert_ne!(conn3, conn2);
    let confirmed = wait_until(LEDGER_TIMEOUT, || {
        hub.verified_signatures() >= 1
            && ledger_entry(&partition, RUN_FINALIZE_FAIL)
                .map(|entry| entry.confirmation == "confirmed")
                .unwrap_or(false)
    });
    assert!(
        confirmed,
        "释放最终停止事实落盘故障后重连应恢复原条目并补证：verified={} challenges={} entry={:?}",
        hub.verified_signatures(),
        hub.stop_challenge_requests(),
        ledger_entry(&partition, RUN_FINALIZE_FAIL)
    );
    let entry = ledger_entry(&partition, RUN_FINALIZE_FAIL).unwrap();
    assert_eq!(entry.phase, "stopped");
    assert_eq!(entry.outcome.as_deref(), Some("interrupted"));
    assert_eq!(entry.outcome_basis.as_deref(), Some("executed_and_stopped"));
    assert!(entry.stop_zero_at.is_some());
    assert_eq!(entry.confirmation, "confirmed");
    assert_eq!(entry.stop_watermark, "7");
    assert_eq!(entry.hub_stop_epoch.as_deref(), Some("7"));
    assert_eq!(entry.last_error, None);
    assert_eq!(hub.stop_challenge_requests(), 1);
    assert_eq!(hub.stop_submits(), 1);
    assert_eq!(hub.receipts().len(), 1);
    assert_eq!(hub.receipts()[0]["outcome"], json!("interrupted"));
    assert_eq!(harness.starts().len(), 3, "只应新起重连 Worker，不得重复执行旧任务");
    assert_eq!(
        harness
            .shell_messages(pid3)
            .iter()
            .filter(|msg| msg["type"] == json!("job.ack") && msg["runId"] == json!(RUN_FINALIZE_FAIL))
            .count(),
        0,
        "恢复补证不得重新派发/执行旧任务"
    );
    wait_pending_marker_cleared(&partition, "释放最终落盘故障重连补证后");
    assert!(
        wait_until(Duration::from_secs(2), || {
            harness.supervisor.pending_stop_recovery_count() == 0
        }),
        "最终停止事实恢复收口成功后应清空待恢复记录"
    );
}

/// 与 ExecHarness 相同的管道操作视图（用于自定义密码器/状态收集器的场景）。
struct HarnessView {
    hub: Arc<ExecHub>,
    state_dir: PathBuf,
    clock: Arc<FakeClock>,
    supervisor: WorkerSupervisor,
}

impl HarnessView {
    fn emit(&self, value: &Value) {
        append_command_line(&self.state_dir, &value.to_string());
    }

    fn shell_lines(&self) -> Vec<Value> {
        read_jsonl(&self.state_dir.join("shell-to-worker.jsonl"))
    }

    fn starts(&self) -> Vec<Value> {
        read_jsonl(&self.state_dir.join("starts.jsonl"))
    }

    fn last_pid(&self) -> u32 {
        self.starts()
            .last()
            .and_then(|entry| entry.get("pid"))
            .and_then(Value::as_u64)
            .expect("worker start recorded") as u32
    }

    fn ticket_event_count(&self) -> usize {
        read_jsonl(&self.state_dir.join("events.jsonl"))
            .iter()
            .filter(|event| event.get("event").and_then(Value::as_str) == Some("ticket"))
            .count()
    }

    fn wait_shell(&self, pid: u32, timeout: Duration, pred: impl Fn(&Value) -> bool, label: &str) -> Value {
        let mut found: Option<Value> = None;
        let ok = wait_until(timeout, || {
            found = self
                .shell_lines()
                .into_iter()
                .find(|entry| {
                    entry.get("pid").and_then(Value::as_u64) == Some(u64::from(pid))
                        && entry.get("msg").map(&pred).unwrap_or(false)
                })
                .and_then(|entry| entry.get("msg").cloned());
            found.is_some()
        });
        assert!(
            ok,
            "等待壳→Worker 管道消息超时：{label}；status={:?} obs={:?} 已记录：{:?}",
            self.supervisor.status(),
            self.supervisor.execution_observation(),
            self.shell_lines()
        );
        found.expect("matched shell message")
    }

    fn sync(&self, user_id: &str, sid: &str, data_epoch: &str, token: &str) {
        self.supervisor
            .sync_worker_session(owner_snapshot(user_id, sid, data_epoch, token))
            .expect("sync worker session");
    }

    fn register_next(&self, index: usize, install_id: &str, revision: u64) -> String {
        let ready = wait_until(LEDGER_TIMEOUT, || {
            self.hub.tickets().len() > index && self.ticket_event_count() > index
        });
        assert!(ready, "等待第 {} 张连接票被领取超时", index + 1);
        let grant = self.hub.tickets()[index].clone();
        assert_eq!(grant.install_id, install_id);
        self.emit(&json!({
            "type": "worker.registered",
            "payload": {
                "installId": install_id,
                "workerNodeId": WORKER_NODE_ID,
                "revision": revision,
                "connectionId": grant.connection_id
            }
        }));
        let online = wait_until(LEDGER_TIMEOUT, || {
            let status = self.supervisor.status();
            status.state == "online" && status.connection_id.as_deref() == Some(grant.connection_id.as_str())
        });
        assert!(online, "等待托管 Worker 上线超时：{:?}", self.supervisor.status());
        grant.connection_id
    }
}

fn handshake_view(
    view: &HarnessView,
    pid: u32,
    connection_id: &str,
    sequence: u64,
    challenge_id: &str,
    grant_at_ms: u64,
) -> (u64, Value) {
    let sent_at = view.clock.get();
    view.emit(&permit_challenge(connection_id, sequence, challenge_id));
    view.wait_shell(
        pid,
        LEDGER_TIMEOUT,
        |msg| msg["type"] == json!("permit.request") && msg["sequence"] == json!(sequence),
        "permit.request",
    );
    view.clock.set(grant_at_ms);
    view.emit(&permit_granted(connection_id, sequence, challenge_id, 15000));
    let arm = view.wait_shell(
        pid,
        LEDGER_TIMEOUT,
        |msg| msg["type"] == json!("permit.arm") && msg["sequence"] == json!(sequence),
        "permit.arm",
    );
    (sent_at, arm)
}

// ---------------------------------------------------------------------------
// 场景 5：停工证据补证的负例（错 sid / 水位落盘失败 / 中枢拒签）与成功闭环
// ---------------------------------------------------------------------------

#[test]
fn stop_evidence_rejects_tampered_context_and_unpersisted_watermark_before_signing() {
    let dir = TestDir::new("evidence-neg");
    let storage_root = dir.join("storage");
    let hub = Arc::new(ExecHub::new());
    hub.set_storage_root(&storage_root);
    hub.add_identity(TOKEN_OWNER, OWNER_ID, SID, DATA_EPOCH);
    hub.set_expected_outcome("msg-negative", "interrupted");
    let key = signing_key_with(7);
    let install_id = uuid_n(0x1017);
    hub.add_device(&install_id, OWNER_ID, DATA_EPOCH, &fixture_43('c', 9), &key.public_key);

    let flag = Arc::new(AtomicBool::new(false));
    let cipher: Arc<dyn SecretCipher> = Arc::new(ToggleFailCipher {
        fail_protect: Arc::clone(&flag),
    });
    let storage = WorkerStorage::with_cipher(&storage_root, cipher);
    let partition = storage.partition(HUB_BASE, OWNER_ID);
    partition.save_signing_key(&key).unwrap();
    partition
        .save_identity_marker(&DeviceIdentityRecord {
            install_id: install_id.clone(),
            revision: 1,
            data_epoch: DATA_EPOCH.to_string(),
            hostname: HOSTNAME.to_string(),
        })
        .unwrap();
    partition
        .save_credential(&CredentialRecord {
            install_id: install_id.clone(),
            revision: 1,
            data_epoch: DATA_EPOCH.to_string(),
            hostname: HOSTNAME.to_string(),
            credential: Some(fixture_43('c', 9)),
            phase: "active".to_string(),
        })
        .unwrap();

    let store = StopLedgerStore::new();
    let conn = uuid_n(0x1018);
    let iso = "2026-12-22T00:00:00Z";
    let worker_home = partition.worker_home();
    accept_entry(&store, &partition, &install_id, &conn, RECEIPT_STORE_ID, SESSION_A, "msg-negative", "1", RUN_NEGATIVE, iso);
    ledger_mark_started(&store, &partition, &install_id, RUN_NEGATIVE, "2026-12-22T00:00:01Z").unwrap();
    ledger_begin_stop(&store, &partition, &install_id, &conn, "connection_lost", iso).unwrap();
    let mut observed = HashSet::new();
    observed.insert(RUN_NEGATIVE.to_string());
    ledger_finalize_stop(&store, &partition, &worker_home, &install_id, &conn, &observed, "2026-12-22T00:00:02Z").unwrap();
    let stopped = ledger_entry(&partition, RUN_NEGATIVE).unwrap();
    assert_eq!(stopped.outcome.as_deref(), Some("interrupted"));
    assert!(stopped.needs_evidence());

    let credential = partition.load_credential().unwrap().unwrap();
    let signing_key = partition.load_signing_key().unwrap().unwrap();
    let fence = SessionFence {
        boot_nonce: "boot-fixture".to_string(),
        generation: 3,
        service_generation: 1,
        login_instance_id: LOGIN_INSTANCE.to_string(),
        sid: SID.to_string(),
        user_id: OWNER_ID.to_string(),
        role: "owner".to_string(),
        data_epoch: DATA_EPOCH.to_string(),
        permission_generation: PERMISSION_GENERATION.to_string(),
        base: HUB_BASE.to_string(),
        install_id: Some(install_id.clone()),
    };
    let context = StopEvidenceContext {
        partition: &partition,
        worker_home: &worker_home,
        install_id: &install_id,
        access_token: TOKEN_OWNER,
        fence: &fence,
        credential_secret: credential.credential.as_deref().unwrap(),
        credential_revision: credential.revision,
        signing_key: &signing_key,
        transport: hub.as_ref(),
        store: &store,
    };

    // 1) 挑战原文被换成其他 sid：必须拒绝且绝不提交、绝不推进水位。
    hub.set_tamper_sid(Some(OTHER_SID));
    assert_eq!(
        reconcile_stop_evidence_entry(&context, RUN_NEGATIVE),
        StopEvidenceStep::Failed {
            run_id: RUN_NEGATIVE.to_string(),
            code: "challenge_context_mismatch".to_string(),
        }
    );
    assert_eq!(hub.stop_submits(), 0);
    assert_eq!(hub.stop_challenge_requests(), 1);
    let after_tamper = ledger_entry(&partition, RUN_NEGATIVE).unwrap();
    assert_eq!(after_tamper.stop_watermark, "0");
    assert_eq!(after_tamper.hub_stop_epoch, None);
    assert_eq!(after_tamper.confirmation, "unconfirmed");
    assert_eq!(after_tamper.last_error.as_deref(), Some("challenge_context_mismatch"));
    assert_eq!(pending_marker_sessions(&partition), vec![SESSION_A.to_string()]);

    // 2) 挑战正常但停止水位落盘失败：不得提交（先落盘再签名提交），水位保持 0。
    hub.set_tamper_sid(None);
    flag.store(true, Ordering::SeqCst);
    assert_eq!(
        reconcile_stop_evidence_entry(&context, RUN_NEGATIVE),
        StopEvidenceStep::Failed {
            run_id: RUN_NEGATIVE.to_string(),
            code: "watermark_persist_failed".to_string(),
        }
    );
    assert_eq!(hub.stop_submits(), 0, "水位未持久推进前绝不提交");
    assert_eq!(hub.stop_challenge_requests(), 2);
    let after_watermark_fail = ledger_entry(&partition, RUN_NEGATIVE).unwrap();
    assert_eq!(after_watermark_fail.stop_watermark, "0");
    assert_eq!(after_watermark_fail.hub_stop_epoch, None);
    assert_eq!(after_watermark_fail.confirmation, "unconfirmed");
    // 落盘失败时错误码同样无法写入账本：保留上一次可落盘的错误码，但绝不写入成功态或推进水位。
    assert_eq!(after_watermark_fail.last_error.as_deref(), Some("challenge_context_mismatch"));
    flag.store(false, Ordering::SeqCst);

    // 3) 中枢拒收（如签名无效）：水位已先落盘但绝不冒充已确认。
    hub.set_reject_submit(Some((403, "STOP_EVIDENCE_SIGNATURE_INVALID")));
    assert_eq!(
        reconcile_stop_evidence_entry(&context, RUN_NEGATIVE),
        StopEvidenceStep::Failed {
            run_id: RUN_NEGATIVE.to_string(),
            code: "http_403_STOP_EVIDENCE_SIGNATURE_INVALID".to_string(),
        }
    );
    assert_eq!(hub.stop_submits(), 0);
    assert_eq!(hub.verified_signatures(), 0);
    assert_eq!(hub.watermark_persisted_at_submit(), Some(true));
    let after_reject = ledger_entry(&partition, RUN_NEGATIVE).unwrap();
    assert_eq!(after_reject.stop_watermark, "7");
    assert_eq!(after_reject.hub_stop_epoch.as_deref(), Some("7"));
    assert_eq!(after_reject.confirmation, "unconfirmed");
    assert_eq!(after_reject.hub_receipt_id, None);
    assert_eq!(
        after_reject.last_error.as_deref(),
        Some("http_403_STOP_EVIDENCE_SIGNATURE_INVALID")
    );
    assert_eq!(pending_marker_sessions(&partition), vec![SESSION_A.to_string()]);

    // 4) 故障解除：签名经中枢真实 Ed25519 验签通过，回执落盘确认，待补证清单清空。
    hub.set_reject_submit(None);
    let report = reconcile_pending_stop_evidence(&context);
    assert_eq!(report.attempted, 1);
    assert_eq!(report.confirmed, 1);
    assert_eq!(report.skipped, 0);
    assert_eq!(report.failed, 0);
    assert_eq!(hub.verified_signatures(), 1);
    assert_eq!(hub.stop_submits(), 1);
    let confirmed = ledger_entry(&partition, RUN_NEGATIVE).unwrap();
    assert_eq!(confirmed.confirmation, "confirmed");
    assert_eq!(confirmed.hub_receipt_id.as_deref(), hub.receipts()[0]["receiptId"].as_str());
    assert_eq!(confirmed.stop_watermark, "7");
    assert_eq!(confirmed.hub_stop_epoch.as_deref(), Some("7"));
    assert!(confirmed.confirmed_at.is_some());
    assert_eq!(confirmed.last_error, None);
    assert_eq!(confirmed.evidence_digest.as_deref(), hub.receipts()[0]["evidenceDigest"].as_str());
    assert_eq!(pending_marker_sessions(&partition), Vec::<String>::new());
    // 已确认后再次驱动补证不会重复提交。
    let again = reconcile_pending_stop_evidence(&context);
    assert_eq!(again.attempted, 0);
    assert_eq!(hub.stop_submits(), 1);
}
