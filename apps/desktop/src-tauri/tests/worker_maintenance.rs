//! M3/S14 桌面壳集成测试：恢复后三类 404 出口、安装/更新预停与回滚、升级保留密文与断网卸载仅清专属资料。
//! 夹具全部使用占位 UUID、43 位假短票与临时目录，不含真实密钥、生产地址或内网主机。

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
#[path = "../src/worker_maintenance.rs"]
mod worker_maintenance;

use ed25519_dalek::SigningKey;
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::Duration;
use worker_maintenance::{
    acquire_maintenance_lock, build_resource_set, commit_install_update, desktop_storage_root,
    has_maintenance_capability, is_process_alive, maintenance_lock_held, prepare_private_root,
    prepare_shell_startup, prepare_update_switch, purge_desktop_product_data,
    read_prestop_request, read_prestop_receipt, read_resource_set, read_switch_record,
    recover_interrupted_update, replace_with_rollback, rollback_install_update,
    validate_install_update, validate_prestop_receipt, validate_switch_state_for_recovery,
    verify_and_record_update, verify_resource_set, write_capability_marker,
    write_prestop_receipt, write_prestop_request, write_resource_set, MaintenanceErrorKind,
    MaintenanceMode, PreStopReceipt, PreStopRequest, ShellStartupBlockKind, SwitchState,
    UNINSTALL_PROMPT_TEXT,
};
use worker_pairing::{
    HubTransport, HttpRequest, HttpResponse, PairingErrorKind, PairingHooks, PairingRuntime,
    TransportError, TransportErrorKind,
};
use worker_session::{
    normalize_hub_base, ActiveSession, SessionFence, SessionRegistry, WorkerSessionSnapshot,
};
use worker_storage::{
    base64url_decode, base64url_encode, sha256_bytes, CredentialRecord, DeviceIdentityRecord,
    PendingPairingRecord, SigningKeyMaterial, WorkerStorage,
};

const HUB_BASE: &str = "https://hub.example.test";
const OWNER_ID: &str = "11111111-1111-4111-8111-111111111111";
const OTHER_OWNER_ID: &str = "55555555-5555-4555-8555-555555555555";
const SID: &str = "22222222-2222-4222-8222-222222222222";
const DATA_EPOCH: &str = "33333333-3333-4333-8333-333333333333";
const NEW_EPOCH: &str = "44444444-4444-4444-8444-444444444444";
const PERMISSION_GENERATION: &str = "42";
const LOGIN_INSTANCE: &str = "login-fixture-s14";
const ACCESS_TOKEN: &str = "fixture-access-token-s14";
const HOSTNAME: &str = "fixture-desktop-s14";

static DIR_SEQ: AtomicU64 = AtomicU64::new(0);

struct TestDir {
    path: PathBuf,
}

impl TestDir {
    fn new(label: &str) -> Self {
        let seq = DIR_SEQ.fetch_add(1, Ordering::SeqCst);
        let path = std::env::temp_dir().join(format!(
            "nbot-s14-{}-{}-{}",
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
}

impl Drop for TestDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

fn uuid_n(n: u64) -> String {
    format!("00000000-0000-4000-8000-{:012x}", n)
}

fn fixture_43(prefix: char, n: u64) -> String {
    let mut value = prefix.to_string();
    while value.len() < 43 {
        value.push_str(&format!("{n:04x}"));
    }
    value.truncate(43);
    value
}

fn sample_key(seed: u8) -> SigningKeyMaterial {
    let seed_bytes = [seed; 32];
    let signing_key = SigningKey::from_bytes(&seed_bytes);
    SigningKeyMaterial {
        private_key_seed: base64url_encode(&seed_bytes),
        public_key: base64url_encode(&signing_key.verifying_key().to_bytes()),
    }
}

fn fingerprint(public_key_b64: &str) -> String {
    let raw = base64url_decode(public_key_b64).expect("decode public key");
    base64url_encode(&sha256_bytes(&raw))
}

fn owner_snapshot(owner_id: &str, data_epoch: &str, role: &str) -> WorkerSessionSnapshot {
    WorkerSessionSnapshot {
        base: HUB_BASE.to_string(),
        access_token: ACCESS_TOKEN.to_string(),
        user_id: owner_id.to_string(),
        sid: SID.to_string(),
        role: role.to_string(),
        data_epoch: data_epoch.to_string(),
        permission_generation: PERMISSION_GENERATION.to_string(),
        login_instance_id: LOGIN_INSTANCE.to_string(),
        service_generation: 1,
        bridge_handle: None,
        bridge_sequence: None,
    }
}

fn registry_with(owner_id: &str, data_epoch: &str, role: &str) -> (SessionRegistry, SessionFence) {
    let registry = SessionRegistry::new();
    let snapshot = owner_snapshot(owner_id, data_epoch, role);
    let normalized = normalize_hub_base(HUB_BASE).expect("fixture hub base");
    let session = ActiveSession::from_verified_snapshot(snapshot, normalized);
    registry.with_write(|state| {
        state.generation = 1;
        state.session = Some(session);
    });
    let fence = registry.current_fence().expect("current owner fence");
    (registry, fence)
}

fn pending_initial(
    key: &SigningKeyMaterial,
    client_request_id: &str,
    attempt_id: &str,
    install_id: Option<&str>,
    data_epoch: &str,
) -> PendingPairingRecord {
    PendingPairingRecord {
        client_request_id: client_request_id.to_string(),
        attempt_id: attempt_id.to_string(),
        intent: "initial".to_string(),
        install_id: install_id.map(str::to_string),
        expected_revision: None,
        previous_attempt_id: None,
        previous_client_request_id: None,
        data_epoch: data_epoch.to_string(),
        public_key_fingerprint: fingerprint(&key.public_key),
        public_key: key.public_key.clone(),
        hostname: HOSTNAME.to_string(),
    }
}

fn credential(
    install_id: &str,
    revision: u64,
    data_epoch: &str,
    secret: &str,
) -> CredentialRecord {
    CredentialRecord {
        install_id: install_id.to_string(),
        revision,
        data_epoch: data_epoch.to_string(),
        hostname: HOSTNAME.to_string(),
        credential: Some(secret.to_string()),
        phase: "active".to_string(),
    }
}

// ---------------------------------------------------------------------------
// 极简真校验签名上下文的中枢桩：只实现 S14 三类恢复出口与首次签发。
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, PartialEq, Eq)]
enum RecoveryMode {
    FirstPending404,
    Offline,
    RestoreDeleted,
}

struct RecoveryState {
    mode: RecoveryMode,
    owner_id: String,
    data_epoch: String,
    old_install_id: Option<String>,
    old_device_present: bool,
    cancel_status: u16,
    requests: Vec<(String, String, Option<Value>)>,
    new_install_id: Option<String>,
    new_credential: Option<String>,
    issued_count: u32,
    seq: u64,
    signing: Option<(Value, String)>,
}

#[derive(Clone)]
struct RecoveryHub {
    state: Arc<Mutex<RecoveryState>>,
}

fn next_fixture_uuid(st: &mut RecoveryState) -> String {
    st.seq += 1;
    format!("00000000-0000-4000-8000-{:012x}", st.seq + 0x1000)
}

impl RecoveryHub {
    fn new(mode: RecoveryMode, owner_id: &str, data_epoch: &str) -> Self {
        Self {
            state: Arc::new(Mutex::new(RecoveryState {
                mode,
                owner_id: owner_id.to_string(),
                data_epoch: data_epoch.to_string(),
                old_install_id: None,
                old_device_present: false,
                cancel_status: 409,
                requests: Vec::new(),
                new_install_id: None,
                new_credential: None,
                issued_count: 0,
                seq: 1,
                signing: None,
            })),
        }
    }

    fn set_old_device(&self, install_id: &str, present: bool) {
        let mut st = self.state.lock().unwrap();
        st.old_install_id = Some(install_id.to_string());
        st.old_device_present = present;
    }

    fn set_cancel_status(&self, status: u16) {
        self.state.lock().unwrap().cancel_status = status;
    }

    fn set_mode(&self, mode: RecoveryMode) {
        self.state.lock().unwrap().mode = mode;
    }

    fn requests(&self) -> Vec<(String, String, Option<Value>)> {
        self.state.lock().unwrap().requests.clone()
    }

    fn new_install_id(&self) -> Option<String> {
        self.state.lock().unwrap().new_install_id.clone()
    }

    fn ok(data: Value) -> HttpResponse {
        HttpResponse {
            status: 200,
            body: serde_json::to_vec(&json!({"ok": true, "data": data})).unwrap(),
        }
    }

    fn err(status: u16, code: &str) -> HttpResponse {
        HttpResponse {
            status,
            body: serde_json::to_vec(&json!({
                "ok": false,
                "error": {"code": code, "message": "fixture", "userMessage": "fixture"}
            }))
            .unwrap(),
        }
    }
}

impl HubTransport for RecoveryHub {
    fn send(&self, request: &HttpRequest) -> Result<HttpResponse, TransportError> {
        let body: Option<Value> = request
            .body
            .as_ref()
            .and_then(|bytes| serde_json::from_slice(bytes).ok());
        let mut st = self.state.lock().unwrap();
        st.requests
            .push((request.method.to_string(), request.url.clone(), body.clone()));
        if st.mode == RecoveryMode::Offline {
            return Err(TransportError {
                kind: TransportErrorKind::Timeout,
                detail: "fixture offline".to_string(),
            });
        }
        let path = request.url.trim_start_matches(HUB_BASE);
        if request.method == "GET" && path.starts_with("/api/v1/code/worker-devices/") {
            let install_id = path.trim_start_matches("/api/v1/code/worker-devices/");
            if st.old_device_present && st.old_install_id.as_deref() == Some(install_id) {
                return Ok(RecoveryHub::ok(json!({
                    "installId": install_id,
                    "phase": "active",
                    "revision": 1
                })));
            }
            return Ok(RecoveryHub::err(404, "NOT_FOUND"));
        }
        if request.method == "POST" && path == "/api/v1/code/worker-devices/challenges/cancel" {
            return Ok(RecoveryHub::err(st.cancel_status, "PAIRING_REQUEST_CONFLICT"));
        }
        if request.method == "POST" && path == "/api/v1/code/worker-devices/challenges" {
            if st.mode == RecoveryMode::FirstPending404 {
                return Ok(RecoveryHub::err(404, "WORKER_PAIRING_NOT_FOUND"));
            }
            let object = body.as_ref().and_then(Value::as_object).cloned().unwrap_or_default();
            let client_request_id = object
                .get("clientRequestId")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let attempt_id = object
                .get("attemptId")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let public_key = object
                .get("installationPublicKey")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let hostname = object
                .get("hostname")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            if public_key.is_empty() {
                return Ok(RecoveryHub::err(400, "PAIRING_INVALID_REQUEST"));
            }
            let install_id = next_fixture_uuid(&mut st);
            let nonce = fixture_43('n', st.seq);
            st.seq += 1;
            let signing = json!({
                "version": 1,
                "purpose": "initial",
                "nonce": nonce,
                "service": "nbot-hub",
                "dataEpoch": st.data_epoch,
                "ownerId": st.owner_id,
                "sid": SID,
                "installId": install_id,
                "publicKeyFingerprint": fingerprint(&public_key),
                "expectedRevision": 0,
                "attemptId": attempt_id,
                "params": {
                    "kind": "initial",
                    "clientRequestId": client_request_id,
                    "previousClientRequestId": Value::Null,
                    "hostname": hostname
                }
            });
            let signing_b64 = base64url_encode(&serde_json::to_vec(&signing).unwrap());
            st.signing = Some((signing, signing_b64.clone()));
            st.new_install_id = Some(install_id.clone());
            return Ok(RecoveryHub::ok(json!({
                "status": "pending",
                "clientRequestId": client_request_id,
                "installId": install_id,
                "attemptId": attempt_id,
                "challengeId": uuid_n(9001),
                "signingBytes": signing_b64,
                "expiresAt": "2099-01-01T00:00:00.000Z"
            })));
        }
        if request.method == "POST" && path.ends_with("/issue") {
            let install_id = path
                .trim_start_matches("/api/v1/code/worker-devices/")
                .trim_end_matches("/issue")
                .to_string();
            let object = body.as_ref().and_then(Value::as_object).cloned().unwrap_or_default();
            let attempt_id = object
                .get("attemptId")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let challenge_id = object
                .get("installationProof")
                .and_then(|proof| proof.get("challengeId"))
                .and_then(Value::as_str)
                .unwrap_or("");
            if challenge_id != uuid_n(9001) || st.signing.is_none() {
                return Ok(RecoveryHub::err(409, "PAIRING_CHALLENGE_INVALID"));
            }
            let secret = fixture_43('c', st.seq);
            st.seq += 1;
            st.issued_count += 1;
            st.new_credential = Some(secret.clone());
            return Ok(HttpResponse {
                status: 201,
                body: serde_json::to_vec(&json!({
                    "ok": true,
                    "data": {
                        "installId": install_id,
                        "revision": 1,
                        "attemptId": attempt_id,
                        "credential": secret
                    }
                }))
                .unwrap(),
            });
        }
        Ok(RecoveryHub::err(404, "NOT_FOUND"))
    }
}

// ---------------------------------------------------------------------------
// 1. 三类 404 / 恢复出口
// ---------------------------------------------------------------------------

#[test]
fn first_pending_404_and_offline_keep_original_application_without_new_number() {
    let dir = TestDir::new("first-pending");
    let partition = WorkerStorage::new(dir.path().join("storage")).partition(HUB_BASE, OWNER_ID);
    let key = sample_key(1);
    partition.save_signing_key(&key).unwrap();
    let original = pending_initial(&key, &uuid_n(11), &uuid_n(12), None, DATA_EPOCH);
    partition.save_pending_pairing(&original).unwrap();

    let hub = RecoveryHub::new(RecoveryMode::FirstPending404, OWNER_ID, DATA_EPOCH);
    let (registry, fence) = registry_with(OWNER_ID, DATA_EPOCH, "owner");
    let hooks = PairingHooks::default();
    let runtime = PairingRuntime::new(&partition, &registry, &hub, HOSTNAME, &hooks);
    let failure = runtime
        .ensure_ready_for(&fence)
        .err()
        .expect("first pending 404 must require confirmation");
    assert!(matches!(
        failure.kind,
        PairingErrorKind::FirstPairingPendingConfirm | PairingErrorKind::PairingPendingConfirm
    ));
    assert_eq!(failure.reason_code(), "first_pairing_pending_confirm");
    let kept = partition.load_pending_pairing().unwrap().expect("pending retained");
    assert_eq!(kept.client_request_id, original.client_request_id);
    assert_eq!(kept.attempt_id, original.attempt_id);
    assert!(kept.install_id.is_none());
    assert_eq!(
        partition.load_signing_key().unwrap().unwrap().public_key,
        key.public_key,
        "first pending 404 must not rotate signing key"
    );
    let requests = hub.requests();
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0].0, "POST");
    assert!(requests[0].1.ends_with("/challenges"));
    let body = requests[0].2.as_ref().unwrap();
    assert_eq!(body["purpose"], "initial");
    assert_eq!(body["clientRequestId"], original.client_request_id);
    assert!(
        hub.new_install_id().is_none(),
        "first pending 404 must not create or issue a device row"
    );

    // 离线：不换请求号/密钥；重试仍沿同一未决申请。
    hub.set_mode(RecoveryMode::Offline);
    let offline1 = runtime.ensure_ready_for(&fence).err().expect("offline");
    assert_eq!(offline1.kind, PairingErrorKind::Network);
    let offline2 = runtime.ensure_ready_for(&fence).err().expect("offline retry");
    assert_eq!(offline2.kind, PairingErrorKind::Network);
    let requests = hub.requests();
    assert_eq!(requests.len(), 3);
    for (index, request) in requests.iter().enumerate().skip(1) {
        let body = request.2.as_ref().unwrap_or_else(|| panic!("request {index} body"));
        assert_eq!(body["clientRequestId"], original.client_request_id);
        assert_eq!(body["attemptId"], original.attempt_id);
    }
    let kept_after = partition.load_pending_pairing().unwrap().expect("pending retained");
    assert_eq!(kept_after.client_request_id, original.client_request_id);
    assert_eq!(kept_after.attempt_id, original.attempt_id);
    assert!(kept_after.install_id.is_none());
}

#[test]
fn other_owner_or_unauthorized_404_preserves_binding_and_never_starts_repair() {
    // 同一主人同数据代 404：拒绝且保留原安装标记/密钥，不自动重配、不发挑战。
    let dir = TestDir::new("other-404");
    let partition = WorkerStorage::new(dir.path().join("storage")).partition(HUB_BASE, OWNER_ID);
    let key = sample_key(2);
    partition.save_signing_key(&key).unwrap();
    let old_install = uuid_n(21);
    partition
        .save_identity_marker(&DeviceIdentityRecord {
            install_id: old_install.clone(),
            revision: 3,
            data_epoch: DATA_EPOCH.to_string(),
            hostname: HOSTNAME.to_string(),
        })
        .unwrap();
    let hub = RecoveryHub::new(RecoveryMode::RestoreDeleted, OWNER_ID, DATA_EPOCH);
    hub.set_old_device(&old_install, false);
    let (registry, fence) = registry_with(OWNER_ID, DATA_EPOCH, "owner");
    let hooks = PairingHooks::default();
    let runtime = PairingRuntime::new(&partition, &registry, &hub, HOSTNAME, &hooks);
    let failure = runtime
        .explicit_confirm_re_pair_for(&fence)
        .err()
        .expect("same-epoch 404 must not wipe or repair");
    assert_eq!(failure.kind, PairingErrorKind::DeviceNotFound);
    assert_eq!(
        partition.load_identity_marker().unwrap().unwrap().install_id,
        old_install
    );
    assert!(partition.load_signing_key().unwrap().is_some());
    assert!(partition.load_pending_pairing().unwrap().is_none());
    let requests = hub.requests();
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0].0, "GET");
    assert!(requests[0].1.ends_with(&old_install));
    assert!(hub.new_install_id().is_none());

    // 他人/无权：主人 A 的分区在主人 B 会话下直接拒绝，零请求且不改写 A 的绑定。
    let dir2 = TestDir::new("foreign-owner");
    let partition_a =
        WorkerStorage::new(dir2.path().join("storage")).partition(HUB_BASE, OWNER_ID);
    let key_a = sample_key(3);
    let credential_a = credential(&uuid_n(31), 2, DATA_EPOCH, &fixture_43('s', 31));
    partition_a.save_signing_key(&key_a).unwrap();
    partition_a.save_credential(&credential_a).unwrap();
    partition_a
        .save_identity_marker(&DeviceIdentityRecord {
            install_id: uuid_n(31),
            revision: 2,
            data_epoch: DATA_EPOCH.to_string(),
            hostname: HOSTNAME.to_string(),
        })
        .unwrap();
    let hub_b = RecoveryHub::new(RecoveryMode::RestoreDeleted, OTHER_OWNER_ID, DATA_EPOCH);
    let (registry_b, fence_b) = registry_with(OTHER_OWNER_ID, DATA_EPOCH, "owner");
    let runtime_b = PairingRuntime::new(&partition_a, &registry_b, &hub_b, HOSTNAME, &hooks);
    assert_eq!(
        runtime_b.ensure_ready_for(&fence_b).unwrap_err().kind,
        PairingErrorKind::Superseded
    );
    assert_eq!(
        runtime_b.explicit_confirm_re_pair_for(&fence_b).unwrap_err().kind,
        PairingErrorKind::Superseded
    );
    assert!(hub_b.requests().is_empty(), "other owner must not reach A's hub data");
    let kept = partition_a.load_credential().unwrap().unwrap();
    assert_eq!(kept.install_id, credential_a.install_id);
    assert_eq!(kept.credential, credential_a.credential);
    assert!(partition_a.load_pending_pairing().unwrap().is_none());

    // 家人/非主人角色同样拒绝且零网络。
    let hub_family = RecoveryHub::new(RecoveryMode::FirstPending404, OWNER_ID, DATA_EPOCH);
    let (registry_family, mut fence_family) = registry_with(OWNER_ID, DATA_EPOCH, "owner");
    fence_family.role = "family".to_string();
    let runtime_family =
        PairingRuntime::new(&partition_a, &registry_family, &hub_family, HOSTNAME, &hooks);
    assert_eq!(
        runtime_family
            .explicit_confirm_re_pair_for(&fence_family)
            .unwrap_err()
            .kind,
        PairingErrorKind::PairingSessionForbidden
    );
    assert!(hub_family.requests().is_empty());
}

#[test]
fn restore_deleted_row_requires_verified_reconfirmation_then_uses_new_identity() {
    let dir = TestDir::new("restore-deleted");
    let partition = WorkerStorage::new(dir.path().join("storage")).partition(HUB_BASE, OWNER_ID);
    let old_key = sample_key(4);
    let old_install = uuid_n(41);
    let old_secret = fixture_43('o', 41);
    let old_credential = credential(&old_install, 2, DATA_EPOCH, &old_secret);
    let old_pending = pending_initial(
        &old_key,
        &uuid_n(42),
        &uuid_n(43),
        Some(&old_install),
        DATA_EPOCH,
    );
    partition.save_signing_key(&old_key).unwrap();
    partition.save_credential(&old_credential).unwrap();
    partition.save_pending_pairing(&old_pending).unwrap();
    partition
        .save_identity_marker(&DeviceIdentityRecord {
            install_id: old_install.clone(),
            revision: 2,
            data_epoch: DATA_EPOCH.to_string(),
            hostname: HOSTNAME.to_string(),
        })
        .unwrap();

    let hub = RecoveryHub::new(RecoveryMode::RestoreDeleted, OWNER_ID, NEW_EPOCH);
    hub.set_old_device(&old_install, true); // 中枢仍有原记录：不得清空或开新号
    let (registry, fence) = registry_with(OWNER_ID, NEW_EPOCH, "owner");
    let hooks = PairingHooks::default();
    let runtime = PairingRuntime::new(&partition, &registry, &hub, HOSTNAME, &hooks);
    assert_eq!(
        runtime.ensure_ready_for(&fence).unwrap_err().kind,
        PairingErrorKind::DataEpochChanged
    );
    assert!(hub.requests().is_empty(), "epoch mismatch must not auto-query or pair");
    let failure = runtime
        .explicit_confirm_re_pair_for(&fence)
        .err()
        .expect("old record still present must refuse fresh");
    assert_eq!(failure.kind, PairingErrorKind::DataEpochChanged);
    assert_eq!(
        partition.load_credential().unwrap().unwrap().install_id,
        old_install,
        "old binding must remain when hub still has the row"
    );
    assert_eq!(
        partition.load_pending_pairing().unwrap().unwrap().client_request_id,
        old_pending.client_request_id
    );
    assert!(hub.new_install_id().is_none());
    assert!(hub
        .requests()
        .iter()
        .all(|request| request.0 == "GET" && request.1.ends_with(&old_install)));

    // 恢复确实删行：旧设备 404 且旧代申请被中枢判定旧代冲突 → 主人确认后才新密钥/新安装号。
    hub.set_old_device(&old_install, false);
    hub.set_cancel_status(409);
    let record = runtime
        .explicit_confirm_re_pair_for(&fence)
        .expect("verified restore re-pair should succeed");
    let new_install = hub.new_install_id().expect("new install id");
    assert_ne!(new_install, old_install);
    assert_eq!(record.install_id, new_install);
    assert_eq!(record.revision, 1);
    assert_eq!(record.data_epoch, NEW_EPOCH);
    assert_ne!(record.credential.as_deref(), Some(old_secret.as_str()));
    let new_key = partition.load_signing_key().unwrap().expect("new signing key");
    assert_ne!(new_key.public_key, old_key.public_key);
    assert!(partition.load_pending_pairing().unwrap().is_none());
    let identity = partition.load_identity_marker().unwrap().expect("new identity");
    assert_eq!(identity.install_id, new_install);
    assert_eq!(identity.data_epoch, NEW_EPOCH);
    assert!(
        !fs::read(partition.dir().join("credential.dpapi"))
            .unwrap()
            .windows(old_secret.len())
            .any(|window| window == old_secret.as_bytes()),
        "old plaintext credential must never appear in new credential file"
    );
    let requests = hub.requests();
    assert!(requests
        .iter()
        .any(|request| request.0 == "POST" && request.1.ends_with("/challenges/cancel")
            && request.2.as_ref().and_then(|body| body["clientRequestId"].as_str())
                == Some(old_pending.client_request_id.as_str())));
    assert!(requests
        .iter()
        .any(|request| request.0 == "POST" && request.1.ends_with("/challenges")));
    assert!(requests
        .iter()
        .any(|request| request.0 == "POST" && request.1.ends_with("/issue")));
}

// ---------------------------------------------------------------------------
// 2. 维护锁、预停回执、版本切换与回滚、升级保留、卸载清理
// ---------------------------------------------------------------------------

fn write_file(path: &Path, bytes: &[u8]) {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).unwrap();
    }
    fs::write(path, bytes).unwrap();
}

fn make_install(dir: &Path, version: &str, marker: &str) {
    write_file(&dir.join("nbot-desktop.exe"), marker.as_bytes());
    write_file(&dir.join("worker/node.exe"), format!("node-{marker}").as_bytes());
    write_file(&dir.join("worker/worker.mjs"), format!("worker-{version}-{marker}").as_bytes());
    write_file(
        &dir.join("worker/bundle-manifest.json"),
        format!("{{\"version\":\"{version}\"}}").as_bytes(),
    );
    write_file(&dir.join("resources/readme.txt"), format!("res-{version}").as_bytes());
}

fn receipt_for(id: &str, mode: MaintenanceMode) -> PreStopReceipt {
    PreStopReceipt {
        maintenance_id: id.to_string(),
        mode,
        shell_pid: 0,
        hosted_processes: 0,
        job_reaped: true,
        exit_dispatched: true,
        manual_confirmation: false,
        completed_at_ms: 1000,
    }
}

#[test]
fn maintenance_lock_is_exclusive_and_released_on_drop() {
    let dir = TestDir::new("maint-lock");
    let maint = dir.path().join("maintenance");
    let lock = acquire_maintenance_lock(&maint).expect("acquire first lock");
    let (tx, rx) = mpsc::channel();
    let maint_thread = maint.clone();
    thread::spawn(move || {
        let result = acquire_maintenance_lock(&maint_thread);
        let _ = tx.send(result.map(|_lock| ()).map_err(|error| error.kind));
    })
    .join()
    .expect("join contender");
    assert_eq!(rx.recv_timeout(Duration::from_secs(5)).unwrap(), Err(MaintenanceErrorKind::LockBusy));
    drop(lock);
    let reacquired = acquire_maintenance_lock(&maint).expect("lock released after drop");
    drop(reacquired);
}

#[test]
fn prestop_receipt_protocol_rejects_live_shell_and_unreaped_descendants() {
    let dir = TestDir::new("prestop");
    let maint = dir.path().join("maintenance");
    let id = uuid_n(51);
    let request = PreStopRequest {
        maintenance_id: id.clone(),
        mode: MaintenanceMode::Update,
        requested_at_ms: 123,
    };
    write_prestop_request(&maint, &request).unwrap();
    assert_eq!(read_prestop_request(&maint).unwrap().unwrap(), request);

    let good = receipt_for(&id, MaintenanceMode::Update);
    write_prestop_receipt(&maint, &good).unwrap();
    assert_eq!(read_prestop_receipt(&maint).unwrap().unwrap(), good);
    validate_prestop_receipt(&good, &id, MaintenanceMode::Update, false, false).unwrap();

    let mut live_shell = good.clone();
    live_shell.shell_pid = std::process::id();
    assert_eq!(
        validate_prestop_receipt(&live_shell, &id, MaintenanceMode::Update, true, false)
            .unwrap_err()
            .kind,
        MaintenanceErrorKind::TreeNotStopped
    );
    assert_eq!(
        validate_prestop_receipt(&live_shell, &id, MaintenanceMode::Update, false, false)
            .unwrap_err()
            .kind,
        MaintenanceErrorKind::TreeNotStopped
    );
    let mut descendants = good.clone();
    descendants.hosted_processes = 2;
    assert_eq!(
        validate_prestop_receipt(&descendants, &id, MaintenanceMode::Update, false, false)
            .unwrap_err()
            .kind,
        MaintenanceErrorKind::TreeNotStopped
    );
    let mut not_reaped = good.clone();
    not_reaped.job_reaped = false;
    assert_eq!(
        validate_prestop_receipt(&not_reaped, &id, MaintenanceMode::Update, false, false)
            .unwrap_err()
            .kind,
        MaintenanceErrorKind::TreeNotStopped
    );
    let mut no_exit = good.clone();
    no_exit.exit_dispatched = false;
    assert_eq!(
        validate_prestop_receipt(&no_exit, &id, MaintenanceMode::Update, false, false)
            .unwrap_err()
            .kind,
        MaintenanceErrorKind::TreeNotStopped
    );
    let mut manual = good.clone();
    manual.manual_confirmation = true;
    assert_eq!(
        validate_prestop_receipt(&manual, &id, MaintenanceMode::Update, false, false)
            .unwrap_err()
            .kind,
        MaintenanceErrorKind::ReceiptMismatch
    );
    validate_prestop_receipt(&manual, &id, MaintenanceMode::Update, false, true).unwrap();
    assert_eq!(
        validate_prestop_receipt(&good, &uuid_n(52), MaintenanceMode::Update, false, false)
            .unwrap_err()
            .kind,
        MaintenanceErrorKind::ReceiptMismatch
    );
    assert!(is_process_alive(std::process::id()));
    assert!(!is_process_alive(0));
    assert!(UNINSTALL_PROMPT_TEXT.contains("尚未补交"));
    assert!(UNINSTALL_PROMPT_TEXT.contains("离线也可以卸载"));
    assert!(UNINSTALL_PROMPT_TEXT.contains("CLI"));
}

#[test]
fn prepare_update_refuses_unconfirmed_old_tree_or_legacy_without_touching_install() {
    let dir = TestDir::new("prestop-refuse");
    let install = dir.path().join("install");
    let maint = dir.path().join("maintenance");
    make_install(&install, "0.1.0", "old");
    let before = build_resource_set(&install, "0.1.0").unwrap();
    let lock = acquire_maintenance_lock(&maint).unwrap();
    let id = uuid_n(61);

    let mut bad = receipt_for(&id, MaintenanceMode::Update);
    bad.hosted_processes = 1;
    let failure = prepare_update_switch(
        &lock,
        &maint,
        &install,
        "0.1.0",
        "0.2.0",
        &id,
        &bad,
        false,
        false,
    )
    .expect_err("descendants not zero must refuse replacement");
    assert_eq!(failure.kind, MaintenanceErrorKind::TreeNotStopped);
    verify_resource_set(&install, &before).unwrap();
    assert!(read_switch_record(&maint).unwrap().is_none());
    assert!(!maint.join("rollback").exists());

    let mut live = receipt_for(&id, MaintenanceMode::Update);
    live.shell_pid = 24;
    assert_eq!(
        prepare_update_switch(
            &lock,
            &maint,
            &install,
            "0.1.0",
            "0.2.0",
            &id,
            &live,
            true,
            false
        )
        .unwrap_err()
        .kind,
        MaintenanceErrorKind::TreeNotStopped
    );
    let mut legacy_manual = receipt_for(&id, MaintenanceMode::Update);
    legacy_manual.manual_confirmation = true;
    assert_eq!(
        prepare_update_switch(
            &lock,
            &maint,
            &install,
            "0.1.0",
            "0.2.0",
            &id,
            &legacy_manual,
            false,
            false
        )
        .unwrap_err()
        .kind,
        MaintenanceErrorKind::ReceiptMismatch
    );

    // 旧版缺可靠回执、主人明确确认并核实旧树已清后才允许按 legacy manual 回执继续。
    let prepared = prepare_update_switch(
        &lock,
        &maint,
        &install,
        "0.1.0",
        "0.2.0",
        &id,
        &legacy_manual,
        false,
        true,
    )
    .expect("manual legacy confirmation allowed only when explicitly permitted");
    assert_eq!(prepared.record.state, SwitchState::Prepared);
    verify_resource_set(&prepared.backup_dir, &before).unwrap();
    drop(lock);
}

#[test]
fn replace_failure_rolls_back_complete_same_version_before_unlock() {
    let dir = TestDir::new("replace-fail");
    let install = dir.path().join("install");
    let maint = dir.path().join("maintenance");
    make_install(&install, "0.1.0", "old");
    let before = build_resource_set(&install, "0.1.0").unwrap();
    let lock = acquire_maintenance_lock(&maint).unwrap();
    let id = uuid_n(71);
    let prepared = prepare_update_switch(
        &lock,
        &maint,
        &install,
        "0.1.0",
        "0.2.0",
        &id,
        &receipt_for(&id, MaintenanceMode::Update),
        false,
        false,
    )
    .unwrap();
    assert_eq!(prepared.record.state, SwitchState::Prepared);
    let failure = replace_with_rollback(&lock, &maint, &install, &prepared, |target| {
        // 部分覆盖、删除与多余文件混在一起，模拟复制中途失败。
        fs::write(target.join("nbot-desktop.exe"), b"partial-new-exe").unwrap();
        fs::remove_file(target.join("worker/worker.mjs")).unwrap();
        fs::write(target.join("worker/new-only.bin"), b"new").unwrap();
        Err(worker_maintenance::MaintenanceError {
            kind: MaintenanceErrorKind::VerificationFailed,
            detail: "fixture interrupted copy".to_string(),
        })
    })
    .expect_err("replacement failure must surface");
    assert_eq!(failure.kind, MaintenanceErrorKind::VerificationFailed);
    verify_resource_set(&install, &before).expect("old full version restored exactly");
    assert!(!install.join("worker/new-only.bin").exists());
    let record = read_switch_record(&maint).unwrap().unwrap();
    assert_eq!(record.state, SwitchState::RolledBack);
    assert!(record.completed_at_ms.is_some());
    let history = fs::read_to_string(maint.join("switch-history.log")).unwrap();
    assert!(history.contains("rolledBack"));
    // 恢复并校验完整同版后才允许重新取得维护锁。
    drop(lock);
    let reacquired = acquire_maintenance_lock(&maint).expect("unlock after verified rollback");
    drop(reacquired);
}

#[test]
fn interrupted_update_restores_old_version_and_failed_verification_rolls_back() {
    let dir = TestDir::new("interrupted");
    let install = dir.path().join("install");
    let maint = dir.path().join("maintenance");
    make_install(&install, "0.1.0", "old");
    let before = build_resource_set(&install, "0.1.0").unwrap();

    // 1) 中断：准备后只写了半套新文件，模拟安装器进程崩溃；下次取得锁先恢复完整旧版。
    {
        let lock = acquire_maintenance_lock(&maint).unwrap();
        let id = uuid_n(81);
        prepare_update_switch(
            &lock,
            &maint,
            &install,
            "0.1.0",
            "0.2.0",
            &id,
            &receipt_for(&id, MaintenanceMode::Update),
            false,
            false,
        )
        .unwrap();
        fs::write(install.join("nbot-desktop.exe"), b"partial").unwrap();
        fs::remove_file(install.join("resources/readme.txt")).unwrap();
        fs::write(install.join("worker/half-new.bin"), b"half").unwrap();
        // 不放 rollback 状态，直接丢弃锁模拟安装器被终止（内核释放锁）。
    }
    let lock = acquire_maintenance_lock(&maint).unwrap();
    let recovered = recover_interrupted_update(&lock, &maint, &install)
        .expect("recover interrupted")
        .expect("active switch record");
    assert_eq!(recovered.state, SwitchState::RolledBack);
    verify_resource_set(&install, &before).expect("complete old version restored on recovery");
    assert!(!install.join("worker/half-new.bin").exists());
    assert!(fs::read_to_string(maint.join("switch-history.log"))
        .unwrap()
        .contains("interrupted-recovery"));

    // 2) 复制完成但校验失败（例如资源损坏）：verify-and-record 必须回滚完整旧版再解锁。
    let id2 = uuid_n(82);
    let prepared2 = prepare_update_switch(
        &lock,
        &maint,
        &install,
        "0.1.0",
        "0.2.0",
        &id2,
        &receipt_for(&id2, MaintenanceMode::Update),
        false,
        false,
    )
    .unwrap();
    fs::write(install.join("nbot-desktop.exe"), b"corrupt-new").unwrap();
    fs::remove_file(install.join("worker/node.exe")).unwrap();
    fs::write(install.join("worker/extra-new.bin"), b"extra").unwrap();
    let failure = verify_and_record_update(
        &lock,
        &maint,
        &install,
        &id2,
        "0.2.0",
        |_dir| Err("fixture bundle digest mismatch".to_string()),
    )
    .expect_err("validator failure must reject");
    assert_eq!(failure.kind, MaintenanceErrorKind::VerificationFailed);
    assert_eq!(
        read_switch_record(&maint).unwrap().unwrap().state,
        SwitchState::RolledBack
    );
    verify_resource_set(&install, &before).expect("old version restored after verify failure");
    let _ = prepared2;
    drop(lock);
    let reacquired = acquire_maintenance_lock(&maint).unwrap();
    drop(reacquired);
}

#[test]
fn successful_update_records_complete_old_and_new_resource_sets() {
    let dir = TestDir::new("switch-records");
    let install = dir.path().join("install");
    let maint = dir.path().join("maintenance");
    make_install(&install, "0.1.0", "old");
    let old_set = build_resource_set(&install, "0.1.0").unwrap();
    let lock = acquire_maintenance_lock(&maint).unwrap();
    let id = uuid_n(91);
    let prepared = prepare_update_switch(
        &lock,
        &maint,
        &install,
        "0.1.0",
        "0.2.0",
        &id,
        &receipt_for(&id, MaintenanceMode::Update),
        false,
        false,
    )
    .unwrap();
    let committed = replace_with_rollback(&lock, &maint, &install, &prepared, |target| {
        // 替换为完整新版本资源集。
        fs::remove_file(target.join("resources/readme.txt")).unwrap();
        fs::write(target.join("nbot-desktop.exe"), b"new-exe").unwrap();
        fs::write(target.join("worker/node.exe"), b"new-node").unwrap();
        fs::write(target.join("worker/worker.mjs"), b"new-worker").unwrap();
        fs::write(
            target.join("worker/bundle-manifest.json"),
            b"{\"version\":\"0.2.0\"}",
        )
        .unwrap();
        fs::write(target.join("resources/new.txt"), b"new-resource").unwrap();
        Ok(())
    })
    .expect("commit successful replacement");
    assert_eq!(committed.state, SwitchState::Committed);
    assert_eq!(committed.old_version.as_deref(), Some("0.1.0"));
    assert_eq!(committed.new_version, "0.2.0");
    let old_record_path = maint.join(committed.old_resources_file.as_deref().unwrap());
    let new_record_path = maint.join(committed.new_resources_file.as_deref().unwrap());
    let stored_old = read_resource_set(&old_record_path).unwrap();
    let stored_new = read_resource_set(&new_record_path).unwrap();
    assert_eq!(stored_old, old_set);
    let actual_new = build_resource_set(&install, "0.2.0").unwrap();
    assert_eq!(stored_new, actual_new);
    verify_resource_set(&prepared.backup_dir, &stored_old).unwrap();
    assert!(prepared.backup_dir.is_dir(), "recoverable old version set is retained");
    let history = fs::read_to_string(maint.join("switch-history.log")).unwrap();
    assert!(history.contains("|committed|"));
    drop(lock);
}

#[test]
fn upgrade_keeps_dpapi_credential_and_install_id_offline_without_touching_cli() {
    let dir = TestDir::new("upgrade-preserve");
    let local_app_data = dir.path().join("LocalAppData");
    let install = dir.path().join("install");
    let maint = worker_maintenance::maintenance_root(&local_app_data);
    make_install(&install, "0.1.0", "old");
    let storage = WorkerStorage::new(desktop_storage_root(&local_app_data));
    let partition = storage.partition(HUB_BASE, OWNER_ID);
    let key = sample_key(5);
    let install_id = uuid_n(101);
    let secret = fixture_43('u', 101);
    partition.save_signing_key(&key).unwrap();
    partition
        .save_identity_marker(&DeviceIdentityRecord {
            install_id: install_id.clone(),
            revision: 2,
            data_epoch: DATA_EPOCH.to_string(),
            hostname: HOSTNAME.to_string(),
        })
        .unwrap();
    partition
        .save_credential(&credential(&install_id, 2, DATA_EPOCH, &secret))
        .unwrap();
    let credential_before = fs::read(partition.dir().join("credential.dpapi")).unwrap();
    let identity_before = fs::read(partition.dir().join("device-identity.json")).unwrap();

    let lock = acquire_maintenance_lock(&maint).unwrap();
    let id = uuid_n(102);
    let prepared = prepare_update_switch(
        &lock,
        &maint,
        &install,
        "0.1.0",
        "0.2.0",
        &id,
        &receipt_for(&id, MaintenanceMode::Update),
        false,
        false,
    )
    .unwrap();
    replace_with_rollback(&lock, &maint, &install, &prepared, |target| {
        fs::write(target.join("nbot-desktop.exe"), b"new-exe").unwrap();
        fs::write(target.join("worker/worker.mjs"), b"new-worker").unwrap();
        Ok(())
    })
    .unwrap();
    drop(lock);

    assert_eq!(
        fs::read(partition.dir().join("credential.dpapi")).unwrap(),
        credential_before,
        "upgrade must preserve DPAPI ciphertext byte-for-byte"
    );
    assert_eq!(
        fs::read(partition.dir().join("device-identity.json")).unwrap(),
        identity_before
    );
    let reloaded = partition.load_credential().unwrap().unwrap();
    assert_eq!(reloaded.install_id, install_id);
    assert_eq!(reloaded.credential.as_deref(), Some(secret.as_str()));
    assert_eq!(
        partition.load_signing_key().unwrap().unwrap().public_key,
        key.public_key
    );
}

#[test]
fn offline_uninstall_purges_only_desktop_product_data_and_keeps_independent_cli() {
    let dir = TestDir::new("uninstall");
    let local_app_data = dir.path().join("LocalAppData");
    let product = worker_maintenance::product_root(&local_app_data);
    let worker_dir = desktop_storage_root(&local_app_data);
    // 本产品专属资料：DPAPI 密文、身份分区、待补证账本与维护记录。
    write_file(&worker_dir.join("partitions/hash/credential.dpapi"), b"dpapi");
    write_file(&worker_dir.join("partitions/hash/stop-ledger.dpapi"), b"ledger");
    write_file(&worker_dir.join("partitions/hash/worker-home/receipts.json"), b"{}");
    write_file(&product.join("maintenance/switch-state.ini"), b"state=committed\n");
    // 独立 CLI 与其他应用目录：卸载绝不能触碰。
    let cli_home = local_app_data.join("nbot-cli");
    let user_nbot = dir.path().join("home/.nbot");
    let other_app = local_app_data.join("other-app");
    write_file(&cli_home.join("config.json"), b"{\"cli\":true}");
    write_file(&user_nbot.join("config.json"), b"{\"cli-home\":true}");
    write_file(&other_app.join("data.bin"), b"keep");

    let report = purge_desktop_product_data(&local_app_data).unwrap();
    assert!(report.removed_existed);
    assert!(!product.exists(), "desktop product root removed");
    assert!(!worker_dir.exists());
    assert_eq!(fs::read(cli_home.join("config.json")).unwrap(), b"{\"cli\":true}");
    assert_eq!(fs::read(user_nbot.join("config.json")).unwrap(), b"{\"cli-home\":true}");
    assert_eq!(fs::read(other_app.join("data.bin")).unwrap(), b"keep");
    // 幂等：重复卸载清理不报错。
    let again = purge_desktop_product_data(&local_app_data).unwrap();
    assert!(!again.removed_existed);
}

#[test]
fn maintenance_lock_held_reports_external_holder() {
    let dir = TestDir::new("lock-held");
    let maint = dir.path().join("maintenance");
    assert!(!maintenance_lock_held(&maint));
    let lock = acquire_maintenance_lock(&maint).unwrap();
    assert!(maintenance_lock_held(&maint));
    drop(lock);
    assert!(!maintenance_lock_held(&maint));
}

#[test]
fn shell_startup_gate_blocks_busy_incomplete_corrupt_and_allows_after_complete_recovery() {
    let dir = TestDir::new("shell-gate");
    let local = dir.path().join("LocalAppData");
    let install = dir.path().join("install");
    let maint = worker_maintenance::maintenance_root(&local);
    make_install(&install, "0.1.0", "old");
    let before = build_resource_set(&install, "0.1.0").unwrap();

    // 1) 维护锁占用：阻断启动且不登记 PID。
    let lock = acquire_maintenance_lock(&maint).unwrap();
    let blocked = prepare_shell_startup(&local).expect_err("lock busy must block startup");
    assert_eq!(blocked.kind, ShellStartupBlockKind::MaintenanceInProgress);
    assert!(!maint.join("shell-runtime.pid").exists());
    drop(lock);

    // 2) prepared / replacing / 损坏状态：均阻断启动看护器。
    let lock = acquire_maintenance_lock(&maint).unwrap();
    let id = uuid_n(201);
    prepare_update_switch(
        &lock,
        &maint,
        &install,
        "0.1.0",
        "0.2.0",
        &id,
        &receipt_for(&id, MaintenanceMode::Update),
        false,
        false,
    )
    .unwrap();
    drop(lock);
    let state_path = maint.join("switch-state.ini");
    let prepared_text = fs::read_to_string(&state_path).unwrap();
    assert!(prepared_text.contains("state=prepared"));
    assert_eq!(
        prepare_shell_startup(&local).unwrap_err().kind,
        ShellStartupBlockKind::IncompleteSwitch
    );
    assert!(!maint.join("shell-runtime.pid").exists());

    fs::write(&state_path, prepared_text.replace("state=prepared", "state=replacing")).unwrap();
    assert_eq!(
        prepare_shell_startup(&local).unwrap_err().kind,
        ShellStartupBlockKind::IncompleteSwitch
    );

    fs::write(&state_path, "maintenanceId=broken\nstate=prepared\n").unwrap();
    assert_eq!(
        prepare_shell_startup(&local).unwrap_err().kind,
        ShellStartupBlockKind::CorruptSwitchState
    );

    // 3) 恢复完整旧版本后放行：清理陈旧预停文件、登记当前 PID，持锁期间保持互斥。
    fs::write(&state_path, &prepared_text).unwrap();
    fs::write(install.join("nbot-desktop.exe"), b"partial-new").unwrap();
    fs::remove_file(install.join("worker/worker.mjs")).unwrap();
    fs::write(install.join("worker/half-new.bin"), b"half").unwrap();
    write_file(&maint.join("prestop-request.ini"), b"maintenanceId=stale\n");
    write_file(&maint.join("prestop-receipt.ini"), b"maintenanceId=stale\n");
    let lock = acquire_maintenance_lock(&maint).unwrap();
    let recovered = recover_interrupted_update(&lock, &maint, &install)
        .unwrap()
        .expect("prepared switch record recovered");
    assert_eq!(recovered.state, SwitchState::RolledBack);
    verify_resource_set(&install, &before).unwrap();
    assert!(!install.join("worker/half-new.bin").exists());
    drop(lock);

    let guard = prepare_shell_startup(&local).expect("complete recovery allows startup");
    assert!(!maint.join("prestop-request.ini").exists());
    assert!(!maint.join("prestop-receipt.ini").exists());
    let pid_text = fs::read_to_string(maint.join("shell-runtime.pid")).unwrap();
    assert_eq!(pid_text.trim(), std::process::id().to_string());
    assert_eq!(
        acquire_maintenance_lock(&maint).unwrap_err().kind,
        MaintenanceErrorKind::LockBusy
    );
    drop(guard);
    let reacquired = acquire_maintenance_lock(&maint).expect("startup guard released lock");
    drop(reacquired);

    // 4) committed 终态允许启动。
    fs::write(
        &state_path,
        prepared_text.replace("state=prepared", "state=committed"),
    )
    .unwrap();
    let guard = prepare_shell_startup(&local).expect("committed terminal state allows startup");
    drop(guard);
}

#[test]
fn recovery_validation_rejects_corrupt_and_unsafe_switch_paths() {
    let dir = TestDir::new("validate-state");
    let product = dir.path().join("com.nbot.desktop");
    let maint = product.join("maintenance");
    prepare_private_root(&product, &maint).unwrap();
    assert_eq!(
        prepare_private_root(&product, &dir.path().join("other"))
            .unwrap_err()
            .kind,
        MaintenanceErrorKind::UnsafePath
    );
    let install = dir.path().join("install");
    fs::create_dir_all(&install).unwrap();
    assert!(validate_switch_state_for_recovery(&maint, &install)
        .unwrap()
        .is_none());

    write_file(
        &maint.join("switch-state.ini"),
        b"maintenanceId=bad\nmode=update\nstate=prepared\n",
    );
    assert_eq!(
        validate_switch_state_for_recovery(&maint, &install)
            .unwrap_err()
            .kind,
        MaintenanceErrorKind::InvalidState
    );

    let id = uuid_n(202);
    let traversal = format!(
        "maintenanceId={id}\nmode=update\nstate=prepared\noldVersion=0.1.0\nnewVersion=0.2.0\nbackupDir=..\\escape\noldResourcesFile=records\\{id}\\old-resources.json\nsnapshotMode=sha256\n"
    );
    fs::write(maint.join("switch-state.ini"), traversal).unwrap();
    assert_eq!(
        validate_switch_state_for_recovery(&maint, &install)
            .unwrap_err()
            .kind,
        MaintenanceErrorKind::UnsafePath
    );

    let legacy = format!(
        "maintenanceId={id}\nmode=update\nstate=prepared\noldVersion=0.1.0\nnewVersion=0.2.0\nbackupDir=rollback\\{id}\noldResourcesFile=\nsnapshotMode=legacy\n"
    );
    fs::write(maint.join("switch-state.ini"), legacy).unwrap();
    assert_eq!(
        validate_switch_state_for_recovery(&maint, &install)
            .unwrap_err()
            .kind,
        MaintenanceErrorKind::InvalidState
    );
}

#[cfg(target_os = "windows")]
#[test]
fn reparse_points_are_rejected_for_startup_and_switch_paths() {
    let dir = TestDir::new("reparse");
    // 1) 维护目录本身是 junction → 启动门禁阻断。
    let local = dir.path().join("LocalAppData");
    let product = local.join("com.nbot.desktop");
    fs::create_dir_all(&product).unwrap();
    let elsewhere = dir.path().join("elsewhere");
    fs::create_dir_all(&elsewhere).unwrap();
    let maintenance_junction = product.join("maintenance");
    let status = std::process::Command::new("cmd")
        .args(["/C", "mklink", "/J"])
        .arg(&maintenance_junction)
        .arg(&elsewhere)
        .status()
        .expect("run mklink");
    assert!(status.success(), "junction fixture must be created");
    let blocked = prepare_shell_startup(&local).expect_err("junction maintenance root must be blocked");
    assert_eq!(blocked.kind, ShellStartupBlockKind::UnsafeLayout);
    assert!(!elsewhere.join("shell-runtime.pid").exists());
    let _ = std::process::Command::new("cmd")
        .args(["/C", "rmdir"])
        .arg(&maintenance_junction)
        .status();

    // 2) 切换记录备份目录为 junction → validate_switch_state_for_recovery 拒绝。
    let dir2 = TestDir::new("reparse-switch");
    let product2 = dir2.path().join("com.nbot.desktop");
    let maint2 = product2.join("maintenance");
    prepare_private_root(&product2, &maint2).unwrap();
    let install2 = dir2.path().join("install");
    fs::create_dir_all(&install2).unwrap();
    let backup_target = dir2.path().join("backup-target");
    fs::create_dir_all(&backup_target).unwrap();
    let rollback_junction = maint2.join("rollback");
    let status = std::process::Command::new("cmd")
        .args(["/C", "mklink", "/J"])
        .arg(&rollback_junction)
        .arg(&backup_target)
        .status()
        .expect("run mklink rollback");
    assert!(status.success(), "rollback junction fixture must be created");
    let id = uuid_n(203);
    let record = format!(
        "maintenanceId={id}\nmode=update\nstate=prepared\noldVersion=0.1.0\nnewVersion=0.2.0\nbackupDir=rollback\\{id}\noldResourcesFile=rollback\\{id}\\old-resources.json\nsnapshotMode=sha256\n"
    );
    fs::write(maint2.join("switch-state.ini"), record).unwrap();
    assert_eq!(
        validate_switch_state_for_recovery(&maint2, &install2)
            .unwrap_err()
            .kind,
        MaintenanceErrorKind::UnsafePath
    );
    let _ = std::process::Command::new("cmd")
        .args(["/C", "rmdir"])
        .arg(&rollback_junction)
        .status();
}

// ---------------------------------------------------------------------------
// 3. M3 R3：安装阶段 A/B 拆分、首次安装失败回滚与中断恢复
// ---------------------------------------------------------------------------

fn fresh_switch_text(
    id: &str,
    state: &str,
    backup_rel: &str,
    old_rel: &str,
    fresh_dir_existed: bool,
    target_dir: &str,
) -> String {
    let flag = if fresh_dir_existed { "1" } else { "0" };
    format!(
        "maintenanceId={id}\nmode=fresh\nstate={state}\noldVersion=\nnewVersion=0.2.0\nbackupDir={backup_rel}\noldResourcesFile={old_rel}\nnewResourcesFile=\nsnapshotMode=sha256\ntargetDir={target_dir}\nfreshDirExisted={flag}\noldFileCount=0\noldTotalBytes=0\nstartedAtMs=1000\ncompletedAtMs=\n"
    )
}

fn write_fresh_backup_fixture(
    maint: &Path,
    install: &Path,
    id: &str,
    state: &str,
    fresh_dir_existed: bool,
) -> (String, String) {
    let backup_rel = format!("rollback/{id}");
    let old_rel = format!("records/{id}/old-resources.json");
    let backup_dir = maint.join(&backup_rel);
    fs::create_dir_all(&backup_dir).unwrap();
    if fresh_dir_existed {
        for entry in fs::read_dir(install).unwrap() {
            let entry = entry.unwrap();
            let src = entry.path();
            if src.is_dir() {
                copy_fixture_tree(&src, &backup_dir.join(entry.file_name()));
            } else {
                let dst = backup_dir.join(entry.file_name());
                fs::create_dir_all(dst.parent().unwrap()).unwrap();
                fs::copy(&src, &dst).unwrap();
            }
        }
    }
    let backup_set = build_resource_set(&backup_dir, "0.1.0").unwrap();
    write_resource_set(&maint.join(&old_rel), &backup_set).unwrap();
    let target_dir = if cfg!(windows) {
        install.to_string_lossy().replace('/', "\\")
    } else {
        install.to_string_lossy().into_owned()
    };
    fs::write(
        maint.join("switch-state.ini"),
        fresh_switch_text(id, state, &backup_rel, &old_rel, fresh_dir_existed, &target_dir),
    )
    .unwrap();
    (backup_rel, old_rel)
}

fn copy_fixture_tree(src: &Path, dst: &Path) {
    fs::create_dir_all(dst).unwrap();
    for entry in fs::read_dir(src).unwrap() {
        let entry = entry.unwrap();
        let target = dst.join(entry.file_name());
        if entry.path().is_dir() {
            copy_fixture_tree(&entry.path(), &target);
        } else {
            fs::copy(entry.path(), target).unwrap();
        }
    }
}

fn simulate_new_install_copy(install: &Path) {
    write_file(&install.join("nbot-desktop.exe"), b"new-exe");
    write_file(&install.join("worker/node.exe"), b"new-node");
    write_file(&install.join("worker/worker.mjs"), b"new-worker");
    write_file(
        &install.join("worker/bundle-manifest.json"),
        b"{\"version\":\"0.2.0\"}",
    );
    write_file(&install.join("maintenance-capability"), b"version=0.2.0\nsnapshotCli=1\n");
}

#[test]
fn validate_and_commit_install_update_commits_only_after_phase_b_registration_checks() {
    let dir = TestDir::new("install-ab");
    let install = dir.path().join("install");
    let maint = dir.path().join("maintenance");
    make_install(&install, "0.1.0", "old");
    write_file(&install.join("uninstall.exe"), b"old-uninstaller");
    let lock = acquire_maintenance_lock(&maint).unwrap();
    let id = uuid_n(301);
    let prepared = prepare_update_switch(
        &lock,
        &maint,
        &install,
        "0.1.0",
        "0.2.0",
        &id,
        &receipt_for(&id, MaintenanceMode::Update),
        false,
        false,
    )
    .unwrap();

    // 模拟模板复制新版本资源（系统登记与卸载器尚未写入）。
    write_file(&install.join("nbot-desktop.exe"), b"new-exe");
    write_file(&install.join("worker/node.exe"), b"new-node");
    write_file(&install.join("worker/worker.mjs"), b"new-worker");
    write_file(
        &install.join("worker/bundle-manifest.json"),
        b"{\"version\":\"0.2.0\"}",
    );
    fs::remove_file(install.join("resources/readme.txt")).unwrap();
    write_file(&install.join("resources/new.txt"), b"new-resource");

    // 阶段 A：校验通过只持久化 replacing + 校验后资源集，不写 committed、不释放维护锁。
    let validated = validate_install_update(&maint, &install, &id, "0.2.0", |target| {
        write_capability_marker(target, "0.2.0").map_err(|error| error.detail)
    })
    .expect("phase A validate");
    assert_eq!(validated.state, SwitchState::Replacing);
    assert!(validated.new_resources_file.is_some());
    assert!(has_maintenance_capability(&install));
    assert_eq!(
        read_switch_record(&maint).unwrap().unwrap().state,
        SwitchState::Replacing
    );
    assert!(maintenance_lock_held(&maint), "阶段 A 后维护锁仍由安装器持有");

    // 阶段 B：出现未校验的新增文件或卸载器为空时必须拒绝提交且保持 replacing。
    write_file(&install.join("uninstall.exe"), b"new-uninstaller");
    write_file(&install.join("stray-user-file.txt"), b"stray");
    let stray = commit_install_update(&maint, &install, &id, "0.2.0")
        .expect_err("unvalidated stray file must reject commit");
    assert_eq!(stray.kind, MaintenanceErrorKind::VerificationFailed);
    assert_eq!(
        read_switch_record(&maint).unwrap().unwrap().state,
        SwitchState::Replacing
    );
    fs::remove_file(install.join("stray-user-file.txt")).unwrap();

    fs::write(install.join("uninstall.exe"), b"").unwrap();
    let empty_uninstaller = commit_install_update(&maint, &install, &id, "0.2.0")
        .expect_err("empty uninstaller must reject commit");
    assert_eq!(empty_uninstaller.kind, MaintenanceErrorKind::VerificationFailed);
    write_file(&install.join("uninstall.exe"), b"new-uninstaller");

    let committed = commit_install_update(&maint, &install, &id, "0.2.0").expect("phase B commit");
    assert_eq!(committed.state, SwitchState::Committed);
    assert!(committed.completed_at_ms.is_some());
    let current = build_resource_set(&install, "0.2.0").unwrap();
    assert_eq!(
        read_resource_set(&maint.join(committed.new_resources_file.as_deref().unwrap())).unwrap(),
        current
    );
    assert!(prepared.backup_dir.is_dir(), "升级提交后仍保留旧版本恢复副本");
    assert_eq!(
        read_switch_record(&maint).unwrap().unwrap().state,
        SwitchState::Committed
    );
    let late = rollback_install_update(&maint, &install, &id, "0.2.0", "late-rollback")
        .expect_err("committed switch must refuse rollback");
    assert_eq!(late.kind, MaintenanceErrorKind::InvalidState);
    drop(lock);
    let reacquired = acquire_maintenance_lock(&maint).unwrap();
    drop(reacquired);
}

#[test]
fn validate_install_failure_rolls_back_update_with_uninstaller_and_removes_state() {
    let dir = TestDir::new("install-ab-fail");
    let install = dir.path().join("install");
    let maint = dir.path().join("maintenance");
    make_install(&install, "0.1.0", "old");
    write_file(&install.join("uninstall.exe"), b"old-uninstaller");
    let old_set = build_resource_set(&install, "0.1.0").unwrap();
    let lock = acquire_maintenance_lock(&maint).unwrap();
    let id = uuid_n(302);
    prepare_update_switch(
        &lock,
        &maint,
        &install,
        "0.1.0",
        "0.2.0",
        &id,
        &receipt_for(&id, MaintenanceMode::Update),
        false,
        false,
    )
    .unwrap();

    // 半套新文件、新卸载器与能力标记已覆盖，随后阶段 A 校验失败。
    write_file(&install.join("nbot-desktop.exe"), b"partial-new");
    write_file(&install.join("uninstall.exe"), b"partial-new-uninstaller");
    fs::remove_file(install.join("worker/worker.mjs")).unwrap();
    write_file(&install.join("worker/half-new.bin"), b"half");
    write_file(&install.join("maintenance-capability"), b"version=0.2.0\n");

    let failure = validate_install_update(&maint, &install, &id, "0.2.0", |_| {
        Err("fixture bundle digest mismatch".to_string())
    })
    .expect_err("phase A failure must roll back");
    assert_eq!(failure.kind, MaintenanceErrorKind::VerificationFailed);
    verify_resource_set(&install, &old_set).expect("完整旧版（含旧卸载器）已恢复");
    assert_eq!(fs::read(install.join("uninstall.exe")).unwrap(), b"old-uninstaller");
    assert!(!install.join("worker/half-new.bin").exists());
    assert!(!install.join("maintenance-capability").exists());
    assert!(
        read_switch_record(&maint).unwrap().is_none(),
        "回滚核对一致后才清理切换记录"
    );
    let history = fs::read_to_string(maint.join("switch-history.log")).unwrap();
    assert!(history.contains("rolledBack") && history.contains("validate-failed"));
    assert!(maintenance_lock_held(&maint), "回滚后维护锁仍由安装器持有");
    drop(lock);
    let reacquired = acquire_maintenance_lock(&maint).unwrap();
    drop(reacquired);
}

#[test]
fn fresh_install_validate_failure_preserves_preexisting_files_and_cleans_new_ones() {
    let dir = TestDir::new("fresh-rollback-existing");
    let install = dir.path().join("install");
    let maint = dir.path().join("maintenance");
    write_file(&install.join("notes.txt"), b"user-notes");
    write_file(&install.join("user/data.bin"), b"user-data");
    let pre = build_resource_set(&install, "0.1.0").unwrap();
    let id = uuid_n(303);
    write_fresh_backup_fixture(&maint, &install, &id, "prepared", true);
    let lock = acquire_maintenance_lock(&maint).unwrap();

    simulate_new_install_copy(&install);
    let failure = validate_install_update(&maint, &install, &id, "0.2.0", |_| {
        Err("fixture fresh validation failed".to_string())
    })
    .expect_err("fresh validation failure must roll back");
    assert_eq!(failure.kind, MaintenanceErrorKind::VerificationFailed);
    verify_resource_set(&install, &pre).expect("安装前目录内容恢复一致");
    assert_eq!(fs::read(install.join("notes.txt")).unwrap(), b"user-notes");
    assert_eq!(fs::read(install.join("user/data.bin")).unwrap(), b"user-data");
    assert!(!install.join("nbot-desktop.exe").exists());
    assert!(!install.join("worker").exists());
    assert!(!install.join("maintenance-capability").exists());
    assert!(read_switch_record(&maint).unwrap().is_none());
    assert!(maintenance_lock_held(&maint));
    drop(lock);
    let reacquired = acquire_maintenance_lock(&maint).unwrap();
    drop(reacquired);
}

#[test]
fn fresh_install_rollback_removes_created_dir_and_commit_cleans_backup() {
    // (a) 安装前目录不存在：失败回滚只移除本次创建的空目录。
    let dir = TestDir::new("fresh-rollback-absent");
    let install = dir.path().join("install");
    let maint = dir.path().join("maintenance");
    let id = uuid_n(304);
    write_fresh_backup_fixture(&maint, &install, &id, "prepared", false);
    let lock = acquire_maintenance_lock(&maint).unwrap();
    simulate_new_install_copy(&install);
    let rolled = rollback_install_update(&maint, &install, &id, "0.2.0", "fixture-fresh-failed")
        .expect("fresh rollback");
    assert_eq!(rolled.state, SwitchState::RolledBack);
    assert!(!install.exists(), "首次安装新建目录在回滚后仅移除空目录");
    assert!(read_switch_record(&maint).unwrap().is_none());
    assert!(maintenance_lock_held(&maint));
    drop(lock);
    let reacquired = acquire_maintenance_lock(&maint).unwrap();
    drop(reacquired);

    // (b) 安装前目录已存在且含无关用户文件：正常提交后新文件保留、原有文件保留、备份副本清理。
    let dir2 = TestDir::new("fresh-commit-existing");
    let install2 = dir2.path().join("install");
    let maint2 = dir2.path().join("maintenance");
    write_file(&install2.join("notes.txt"), b"keep-me");
    let id2 = uuid_n(305);
    let (backup_rel, old_rel) =
        write_fresh_backup_fixture(&maint2, &install2, &id2, "prepared", true);
    let lock2 = acquire_maintenance_lock(&maint2).unwrap();
    simulate_new_install_copy(&install2);
    let validated = validate_install_update(&maint2, &install2, &id2, "0.2.0", |target| {
        write_capability_marker(target, "0.2.0").map_err(|error| error.detail)
    })
    .expect("fresh phase A validate");
    assert_eq!(validated.state, SwitchState::Replacing);
    write_file(&install2.join("uninstall.exe"), b"new-uninstaller");
    let committed =
        commit_install_update(&maint2, &install2, &id2, "0.2.0").expect("fresh phase B commit");
    assert_eq!(committed.state, SwitchState::Committed);
    assert_eq!(fs::read(install2.join("notes.txt")).unwrap(), b"keep-me");
    assert_eq!(fs::read(install2.join("nbot-desktop.exe")).unwrap(), b"new-exe");
    assert_eq!(fs::read(install2.join("uninstall.exe")).unwrap(), b"new-uninstaller");
    assert!(
        !maint2.join(&backup_rel).exists(),
        "首次安装提交后清理安装前目录备份"
    );
    assert!(!maint2.join(&old_rel).exists());
    assert_eq!(
        read_switch_record(&maint2).unwrap().unwrap().state,
        SwitchState::Committed
    );
    drop(lock2);
}

#[test]
fn interrupted_fresh_install_recovery_restores_preexisting_directory() {
    let dir = TestDir::new("fresh-recover");
    let install = dir.path().join("install");
    let maint = dir.path().join("maintenance");
    write_file(&install.join("notes.txt"), b"user-notes");
    let pre = build_resource_set(&install, "0.1.0").unwrap();
    let id = uuid_n(306);
    write_fresh_backup_fixture(&maint, &install, &id, "prepared", true);

    // 模拟安装器中途崩溃：已写入部分新文件，未完成校验/提交。
    simulate_new_install_copy(&install);
    fs::remove_file(install.join("notes.txt")).unwrap();
    let lock = acquire_maintenance_lock(&maint).unwrap();
    let recovered = recover_interrupted_update(&lock, &maint, &install)
        .expect("recover interrupted fresh install")
        .expect("active fresh switch record");
    assert_eq!(recovered.state, SwitchState::RolledBack);
    verify_resource_set(&install, &pre).expect("首次安装中断恢复安装前目录内容");
    assert_eq!(fs::read(install.join("notes.txt")).unwrap(), b"user-notes");
    assert!(!install.join("nbot-desktop.exe").exists());
    assert!(!install.join("worker").exists());
    assert!(fs::read_to_string(maint.join("switch-history.log"))
        .unwrap()
        .contains("interrupted-recovery"));
    drop(lock);
    let reacquired = acquire_maintenance_lock(&maint).unwrap();
    drop(reacquired);
}

#[cfg(target_os = "windows")]
#[test]
fn install_state_machine_requires_installer_held_lock() {
    let dir = TestDir::new("install-lock-required");
    let install = dir.path().join("install");
    let maint = dir.path().join("maintenance");
    make_install(&install, "0.1.0", "old");
    let id = uuid_n(307);
    let error = validate_install_update(&maint, &install, &id, "0.2.0", |_| Ok(()))
        .expect_err("no installer lock must refuse");
    assert_eq!(error.kind, MaintenanceErrorKind::InvalidState);
    let error = commit_install_update(&maint, &install, &id, "0.2.0")
        .expect_err("no installer lock must refuse commit");
    assert_eq!(error.kind, MaintenanceErrorKind::InvalidState);
    let error = rollback_install_update(&maint, &install, &id, "0.2.0", "no-lock")
        .expect_err("no installer lock must refuse rollback");
    assert_eq!(error.kind, MaintenanceErrorKind::InvalidState);
}

// ---------------------------------------------------------------------------
// 4. M3 R4：切换记录绑定规范 targetDir 与半写登记恢复（M3-ENG-06 / M3-SPEC-07）
// ---------------------------------------------------------------------------

fn canonical_target_text(path: &Path) -> String {
    if cfg!(windows) {
        path.to_string_lossy().replace('/', "\\")
    } else {
        path.to_string_lossy().into_owned()
    }
}

#[test]
fn switch_record_target_dir_binding_requires_canonical_match() {
    let dir = TestDir::new("target-binding");
    let install = dir.path().join("install");
    let other = dir.path().join("other-dir");
    let maint = dir.path().join("maintenance");
    make_install(&install, "0.1.0", "old");
    write_file(&other.join("keep.txt"), b"other-keep");
    let before_other = build_resource_set(&other, "0.1.0").unwrap();
    let lock = acquire_maintenance_lock(&maint).unwrap();
    let id = uuid_n(310);
    let prepared = prepare_update_switch(
        &lock,
        &maint,
        &install,
        "0.1.0",
        "0.2.0",
        &id,
        &receipt_for(&id, MaintenanceMode::Update),
        false,
        false,
    )
    .unwrap();
    let expected = canonical_target_text(&install);
    let state_text = fs::read_to_string(maint.join("switch-state.ini")).unwrap();
    assert!(
        state_text.contains(&format!("targetDir={expected}")),
        "record must bind canonical targetDir: {state_text}"
    );
    assert_eq!(prepared.record.target_dir.as_deref(), Some(expected.as_str()));
    assert_eq!(
        read_switch_record(&maint).unwrap().unwrap().target_dir.as_deref(),
        Some(expected.as_str())
    );

    // 规范相等（含大小写差异）通过；异目录拒绝，且不触碰异目录。
    validate_switch_state_for_recovery(&maint, &install).expect("bound target matches");
    let upper = PathBuf::from(expected.to_ascii_uppercase());
    validate_switch_state_for_recovery(&maint, &upper).expect("case-insensitive canonical match");
    let mismatch = validate_switch_state_for_recovery(&maint, &other)
        .expect_err("other dir must be rejected");
    assert_eq!(mismatch.kind, MaintenanceErrorKind::InvalidState);
    verify_resource_set(&other, &before_other).expect("other dir untouched");

    // 缺失 targetDir / 相对路径 / 含 .. / 尾斜杠 / 引号均拒绝。
    let without_target = state_text
        .lines()
        .filter(|line| !line.starts_with("targetDir="))
        .collect::<Vec<_>>()
        .join("\n")
        + "\n";
    fs::write(maint.join("switch-state.ini"), &without_target).unwrap();
    assert_eq!(
        validate_switch_state_for_recovery(&maint, &install)
            .expect_err("missing targetDir must reject")
            .kind,
        MaintenanceErrorKind::InvalidState
    );
    for bad in ["relative\\dir", "C:\\a\\..\\b", "C:\\a\\", "\"C:\\a\\b\""] {
        fs::write(
            maint.join("switch-state.ini"),
            format!("{without_target}targetDir={bad}\n"),
        )
        .unwrap();
        assert_eq!(
            validate_switch_state_for_recovery(&maint, &install)
                .expect_err("unsafe targetDir must reject")
                .kind,
            MaintenanceErrorKind::UnsafePath,
            "bad targetDir={bad}"
        );
    }
    fs::write(maint.join("switch-state.ini"), &state_text).unwrap();
    let _ = prepared;
    drop(lock);
    verify_resource_set(&other, &before_other).unwrap();
    assert_eq!(fs::read(other.join("keep.txt")).unwrap(), b"other-keep");
}

#[test]
fn recovery_and_install_commands_reject_other_target_dir_and_preserve_both_dirs() {
    let dir = TestDir::new("target-recovery");
    let install_a = dir.path().join("DirA");
    let install_b = dir.path().join("DirB");
    let maint = dir.path().join("maintenance");
    write_file(&install_a.join("notes.txt"), b"a-notes");
    write_file(&install_a.join("user/data.bin"), b"a-data");
    write_file(&install_b.join("notes.txt"), b"b-notes");
    write_file(&install_b.join("user/data.bin"), b"b-data");
    let before_a = build_resource_set(&install_a, "0.1.0").unwrap();
    let before_b = build_resource_set(&install_b, "0.1.0").unwrap();

    // 首次安装中断现场：绑定 targetDir=A，快照为 A 的安装前内容；换选 B 重试必须拒绝且 B 零改动。
    let id = uuid_n(311);
    write_fresh_backup_fixture(&maint, &install_a, &id, "replacing", true);
    simulate_new_install_copy(&install_a);
    fs::remove_file(install_a.join("notes.txt")).unwrap();
    let lock = acquire_maintenance_lock(&maint).unwrap();
    let wrong = recover_interrupted_update(&lock, &maint, &install_b)
        .expect_err("recovery must refuse another target dir");
    assert_eq!(wrong.kind, MaintenanceErrorKind::InvalidState);
    assert!(read_switch_record(&maint).unwrap().is_some(), "record preserved on mismatch");
    verify_resource_set(&install_b, &before_b).expect("B must be untouched by refused recovery");
    assert!(install_a.join("nbot-desktop.exe").exists(), "A untouched by refused recovery");
    assert_eq!(
        validate_switch_state_for_recovery(&maint, &install_b)
            .expect_err("validate-state must refuse other dir")
            .kind,
        MaintenanceErrorKind::InvalidState
    );

    // 原目录 A 恢复成功，仅还原 A 安装前内容。
    let recovered = recover_interrupted_update(&lock, &maint, &install_a)
        .expect("recover bound target")
        .expect("active record");
    assert_eq!(recovered.state, SwitchState::RolledBack);
    assert_eq!(
        recovered.target_dir.as_deref(),
        Some(canonical_target_text(&install_a).as_str())
    );
    verify_resource_set(&install_a, &before_a).expect("A restored to pre-install content");
    assert!(!install_a.join("nbot-desktop.exe").exists());
    drop(lock);

    // 阶段 A 之后，validate/commit/rollback 传入异目录 B 一律拒绝且 A/B 与记录零改动。
    let lock = acquire_maintenance_lock(&maint).unwrap();
    let id2 = uuid_n(312);
    prepare_update_switch(
        &lock,
        &maint,
        &install_a,
        "0.1.0",
        "0.2.0",
        &id2,
        &receipt_for(&id2, MaintenanceMode::Update),
        false,
        false,
    )
    .unwrap();
    validate_install_update(&maint, &install_a, &id2, "0.2.0", |_| Ok(()))
        .expect("phase A at bound target");
    let before_state = fs::read_to_string(maint.join("switch-state.ini")).unwrap();
    for error in [
        validate_install_update(&maint, &install_b, &id2, "0.2.0", |_| Ok(()))
            .expect_err("validate-install other dir refused"),
        commit_install_update(&maint, &install_b, &id2, "0.2.0")
            .expect_err("commit-install other dir refused"),
        rollback_install_update(&maint, &install_b, &id2, "0.2.0", "wrong-dir")
            .expect_err("rollback-install other dir refused"),
    ] {
        assert_eq!(error.kind, MaintenanceErrorKind::InvalidState);
    }
    assert_eq!(
        fs::read_to_string(maint.join("switch-state.ini")).unwrap(),
        before_state,
        "record untouched by refused other-dir commands"
    );
    verify_resource_set(&install_b, &before_b).expect("B untouched by refused install commands");
    verify_resource_set(&install_a, &before_a).expect("A untouched by refused install commands");
    let rolled = rollback_install_update(&maint, &install_a, &id2, "0.2.0", "bound-dir")
        .expect("rollback at bound target");
    assert_eq!(rolled.state, SwitchState::RolledBack);
    verify_resource_set(&install_a, &before_a).expect("A restored after bound-dir rollback");
    drop(lock);
}

#[test]
fn half_written_registration_recovery_uses_bound_target_dir_and_snapshot() {
    let dir = TestDir::new("half-written");
    let install_a = dir.path().join("DirA");
    let install_b = dir.path().join("DirB");
    let maint = dir.path().join("maintenance");
    write_file(&install_a.join("notes.txt"), b"user-notes");
    write_file(&install_a.join("user/data.bin"), b"user-data");
    write_file(&install_b.join("notes.txt"), b"other-notes");
    let before_a = build_resource_set(&install_a, "0.1.0").unwrap();
    let before_b = build_resource_set(&install_b, "0.1.0").unwrap();

    // 首次安装在写入单侧登记处中断：绑定 A、持久登记快照存在（此前无任何旧登记）。
    let id = uuid_n(313);
    let (backup_rel, old_rel) = write_fresh_backup_fixture(&maint, &install_a, &id, "replacing", true);
    let snapshot_dir = maint.join("records").join(&id);
    write_file(
        &snapshot_dir.join("registration-snapshot.ini"),
        b"version=1\nuninstKeyExisted=0\nmanuKeyExisted=0\ndisplayName=\ndisplayIcon=\ndisplayVersion=\npublisher=\ninstallLocation=\nuninstallString=\nmainBinaryName=\nestimatedSize=\nnoModify=\nnoRepair=\nurlInfoAbout=\nurlUpdateInfo=\nhelpLink=\nmanuDefault=\nstartMenuExisted=0\ndesktopExisted=0\nstartMenuPath=\ndesktopPath=\n",
    );
    simulate_new_install_copy(&install_a);
    fs::remove_file(install_a.join("notes.txt")).unwrap();
    fs::write(install_a.join("uninstall.exe"), b"partial-uninstaller").unwrap();

    let lock = acquire_maintenance_lock(&maint).unwrap();
    let active = validate_switch_state_for_recovery(&maint, &install_a)
        .expect("bound record accepted")
        .expect("active record");
    assert_eq!(active.maintenance_id, id);
    assert_eq!(
        active.target_dir.as_deref(),
        Some(canonical_target_text(&install_a).as_str())
    );
    assert_eq!(
        validate_switch_state_for_recovery(&maint, &install_b)
            .expect_err("other dir rejected before half-write recovery")
            .kind,
        MaintenanceErrorKind::InvalidState
    );
    assert_eq!(
        recover_interrupted_update(&lock, &maint, &install_b)
            .expect_err("recovery at other dir refused")
            .kind,
        MaintenanceErrorKind::InvalidState
    );
    verify_resource_set(&install_b, &before_b).expect("B untouched");

    let recovered = recover_interrupted_update(&lock, &maint, &install_a)
        .expect("recover bound target")
        .expect("active record");
    assert_eq!(recovered.state, SwitchState::RolledBack);
    verify_resource_set(&install_a, &before_a).expect("A restored pre-install content");
    assert!(!install_a.join("uninstall.exe").exists());
    assert!(maint.join("records").join(&id).join("registration-snapshot.ini").is_file());
    assert!(maint.join(&backup_rel).is_dir() && maint.join(&old_rel).is_file());
    drop(lock);

    // 恢复后按原目录 A 重新开始首次安装可正常校验并提交（模拟 PREINSTALL 探测后继续）。
    let id2 = uuid_n(314);
    write_fresh_backup_fixture(&maint, &install_a, &id2, "prepared", true);
    let lock = acquire_maintenance_lock(&maint).unwrap();
    simulate_new_install_copy(&install_a);
    validate_install_update(&maint, &install_a, &id2, "0.2.0", |target| {
        write_capability_marker(target, "0.2.0").map_err(|error| error.detail)
    })
    .expect("fresh phase A after recovery");
    write_file(&install_a.join("uninstall.exe"), b"new-uninstaller");
    let committed = commit_install_update(&maint, &install_a, &id2, "0.2.0")
        .expect("fresh phase B after recovery");
    assert_eq!(committed.state, SwitchState::Committed);
    assert_eq!(fs::read(install_a.join("notes.txt")).unwrap(), b"user-notes");
    assert_eq!(fs::read(install_a.join("user/data.bin")).unwrap(), b"user-data");
    assert_eq!(fs::read(install_a.join("nbot-desktop.exe")).unwrap(), b"new-exe");
    drop(lock);
}
