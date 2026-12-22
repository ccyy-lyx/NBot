//! M1/S3 桌面壳 Rust 集成测试：DPAPI 安全存储、Ed25519 配对状态机、代际栅栏、Windows Job 与私有管道。
//! 夹具全部使用占位值（fixture UUID / 43 位假短票 / 测试专用 access token），不包含任何真实密钥或生产地址。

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
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use worker_job::{resolve_executable, JobObject, SpawnSpec, SuspendedProcess};
use worker_pairing::{
    verify_worker_session, HubTransport, HttpRequest, HttpResponse, PairingErrorKind,
    PairingHooks, PairingRuntime, TransportError, TransportErrorKind,
};
use worker_pipe::{
    encode_ticket_error, encode_ticket_response, parse_worker_line, spawn_pipe_reader,
    PipeEventHandler, PipeError, PipeWriter, RegisteredPayload, WorkerPipeIncoming,
};
use worker_session::{
    derive_worker_ws_url, normalize_hub_base, ActiveSession, BridgeToken, SessionFence,
    SessionRegistry, SessionVerifyFailure, WorkerSessionEnvelope, WorkerSessionSnapshot,
    WorkerShellStatus,
};
use worker_storage::{
    base64url_decode, base64url_encode, current_user_sid_string, format_unix_ms_utc_iso,
    random_uuid_v4, read_dacl_sddl, sha256_bytes, CredentialRecord, DeviceIdentityRecord,
    DpapiCipher, PartitionStorage, PendingPairingRecord, SecretCipher, SigningKeyMaterial,
    StorageError, StorageErrorKind, WorkerStorage,
};
use worker_supervisor::{
    build_worker_environment, inherited_env_allowlist, StatusSink, SupervisorHooks, WorkerLaunch,
    WorkerSupervisor, WorkerSupervisorConfig,
};

// ---------------------------------------------------------------------------
// 测试夹具常量与临时目录
// ---------------------------------------------------------------------------

const HUB_BASE: &str = "https://hub.example.test";
const OWNER_ID: &str = "11111111-1111-4111-8111-111111111111";
const OTHER_OWNER_ID: &str = "55555555-5555-4555-8555-555555555555";
const OTHER_OWNER_ID_2: &str = "66666666-6666-4666-8666-666666666666";
const SID: &str = "22222222-2222-4222-8222-222222222222";
const OTHER_SID: &str = "77777777-7777-4777-8777-777777777777";
const DATA_EPOCH: &str = "33333333-3333-4333-8333-333333333333";
const OTHER_EPOCH: &str = "44444444-4444-4444-8444-444444444444";
const PERMISSION_GENERATION: &str = "42";
const LOGIN_INSTANCE: &str = "login-fixture-1";
const ACCESS_TOKEN: &str = "fixture-access-token-owner";
const HOSTNAME: &str = "fixture-desktop";
const CONNECTION_ID: &str = "00000000-0000-4000-8000-0000000000c1";
const WORKER_NODE_ID: &str = "00000000-0000-4000-8000-0000000000d1";

static DIR_SEQ: AtomicU64 = AtomicU64::new(0);

struct TestDir {
    path: PathBuf,
}

impl TestDir {
    fn new(label: &str) -> Self {
        let seq = DIR_SEQ.fetch_add(1, Ordering::SeqCst);
        let path = std::env::temp_dir().join(format!(
            "nbot-s3-{}-{}-{}",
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
        let _ = fs::remove_dir_all(&self.path);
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

fn sha256_fingerprint(public_key_b64: &str) -> String {
    let raw = base64url_decode(public_key_b64).expect("fixture public key is base64url");
    base64url_encode(&sha256_bytes(&raw))
}

fn sample_signing_key() -> SigningKeyMaterial {
    let seed = ed25519_dalek::SigningKey::from_bytes(&[7u8; 32]);
    let public = seed.verifying_key().to_bytes();
    SigningKeyMaterial {
        private_key_seed: base64url_encode(&[7u8; 32]),
        public_key: base64url_encode(&public),
    }
}

fn sample_pending() -> PendingPairingRecord {
    let key = sample_signing_key();
    PendingPairingRecord {
        client_request_id: uuid_n(101),
        attempt_id: uuid_n(102),
        intent: "initial".to_string(),
        install_id: None,
        expected_revision: None,
        previous_attempt_id: None,
        previous_client_request_id: None,
        data_epoch: DATA_EPOCH.to_string(),
        public_key_fingerprint: sha256_fingerprint(&key.public_key),
        public_key: key.public_key.clone(),
        hostname: HOSTNAME.to_string(),
    }
}

fn sample_credential(install_id: &str, revision: u64, secret: &str) -> CredentialRecord {
    CredentialRecord {
        install_id: install_id.to_string(),
        revision,
        data_epoch: DATA_EPOCH.to_string(),
        hostname: HOSTNAME.to_string(),
        credential: Some(secret.to_string()),
        phase: "active".to_string(),
    }
}

// ---------------------------------------------------------------------------
// 受控密码器：验证保存失败与回读异常阻断
// ---------------------------------------------------------------------------

struct FailingCipher;

impl SecretCipher for FailingCipher {
    fn protect(&self, _plaintext: &[u8], _entropy: &[u8]) -> Result<Vec<u8>, StorageError> {
        Err(StorageError::new(
            StorageErrorKind::DpapiProtect,
            "fixture protect failure",
        ))
    }

    fn unprotect(&self, _ciphertext: &[u8], _entropy: &[u8]) -> Result<Vec<u8>, StorageError> {
        Err(StorageError::new(
            StorageErrorKind::DpapiUnprotect,
            "fixture unprotect failure",
        ))
    }
}

/// 写入可成功加密，但回读解密内容被破坏：用于命中保存后的回读校验。
struct MismatchReadbackCipher {
    inner: DpapiCipher,
}

impl SecretCipher for MismatchReadbackCipher {
    fn protect(&self, plaintext: &[u8], entropy: &[u8]) -> Result<Vec<u8>, StorageError> {
        self.inner.protect(plaintext, entropy)
    }

    fn unprotect(&self, ciphertext: &[u8], entropy: &[u8]) -> Result<Vec<u8>, StorageError> {
        let mut plaintext = self.inner.unprotect(ciphertext, entropy)?;
        if let Some(first) = plaintext.first_mut() {
            *first = first.wrapping_add(1);
        }
        Ok(plaintext)
    }
}

// ---------------------------------------------------------------------------
// 测试屏障：确定性挂起后切代
// ---------------------------------------------------------------------------

struct Gate {
    state: Mutex<GateInner>,
    cv: Condvar,
}

#[derive(Default)]
struct GateInner {
    armed: bool,
    entered: bool,
    released: bool,
}

impl Gate {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            state: Mutex::new(GateInner::default()),
            cv: Condvar::new(),
        })
    }

    fn arm(&self) {
        let mut state = self.state.lock().unwrap_or_else(|p| p.into_inner());
        state.armed = true;
        state.entered = false;
        state.released = false;
    }

    fn enter_if_armed(&self) {
        let mut state = self.state.lock().unwrap_or_else(|p| p.into_inner());
        if !state.armed || state.released {
            return;
        }
        state.entered = true;
        self.cv.notify_all();
        while !state.released {
            state = self.cv.wait(state).unwrap_or_else(|p| p.into_inner());
        }
    }

    fn wait_entered(&self, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        let mut state = self.state.lock().unwrap_or_else(|p| p.into_inner());
        loop {
            if state.entered {
                return true;
            }
            let now = Instant::now();
            if now >= deadline {
                return false;
            }
            let (guard, _) = self
                .cv
                .wait_timeout(state, deadline - now)
                .unwrap_or_else(|p| p.into_inner());
            state = guard;
        }
    }

    fn release(&self) {
        let mut state = self.state.lock().unwrap_or_else(|p| p.into_inner());
        state.released = true;
        state.armed = false;
        self.cv.notify_all();
    }
}

// ---------------------------------------------------------------------------
// 假中枢：真实校验 Ed25519 挑战/证明，实现设备状态机与故障注入
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum AuthMode {
    Ok,
    Family,
    WebDevice,
    WrongEpoch,
    WrongSid,
    Unauthorized,
    ServerError,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum TamperMode {
    None,
    WrongHostname,
    WrongSid,
    ExtraParam,
}

#[derive(Clone)]
struct Device {
    install_id: String,
    revision: u64,
    credential: String,
    public_key: String,
    hostname: String,
    phase: String,
    attempt_id: String,
}

#[derive(Clone)]
struct Challenge {
    challenge_id: String,
    install_id: String,
    attempt_id: String,
    purpose: String,
    expected_revision: u64,
    previous_attempt_id: Option<String>,
    hostname: String,
    public_key: String,
    signing_b64: String,
    signing_raw: Vec<u8>,
    used: bool,
}

#[derive(Clone)]
struct AppRecord {
    client_request_id: String,
    install_id: String,
    attempt_id: String,
    public_key: String,
    hostname: String,
    challenge_id: String,
    issued: bool,
    cancelled: bool,
    previous_client_request_id: Option<String>,
}

#[derive(Clone, Debug)]
struct RequestRecord {
    method: String,
    path: String,
    body: Option<Value>,
    authorized: bool,
}

#[derive(Clone, Debug)]
struct IssuedTicket {
    install_id: String,
    ticket: String,
    connection_id: String,
    revision: u64,
}

struct HubState {
    owner_id: String,
    sid: String,
    data_epoch: String,
    permission_generation: String,
    access_token: String,
    auth_mode: AuthMode,
    tamper: TamperMode,
    devices: HashMap<String, Device>,
    challenges: HashMap<String, Challenge>,
    apps: HashMap<String, AppRecord>,
    requests: Vec<RequestRecord>,
    tickets: Vec<IssuedTicket>,
    ticket_fail: Option<(u16, String)>,
    drop_challenge_responses: u32,
    drop_issue_responses: u32,
    ticket_connection_id: String,
    seq: u64,
    verified_proofs: u32,
    rejected_proofs: u32,
    rejected_credentials: u32,
    challenge_drop_attempted: bool,
}

#[derive(Clone)]
struct FakeHub {
    state: Arc<Mutex<HubState>>,
}

impl FakeHub {
    fn new() -> Self {
        Self {
            state: Arc::new(Mutex::new(HubState {
                owner_id: OWNER_ID.to_string(),
                sid: SID.to_string(),
                data_epoch: DATA_EPOCH.to_string(),
                permission_generation: PERMISSION_GENERATION.to_string(),
                access_token: ACCESS_TOKEN.to_string(),
                auth_mode: AuthMode::Ok,
                tamper: TamperMode::None,
                devices: HashMap::new(),
                challenges: HashMap::new(),
                apps: HashMap::new(),
                requests: Vec::new(),
                tickets: Vec::new(),
                ticket_fail: None,
                drop_challenge_responses: 0,
                drop_issue_responses: 0,
                ticket_connection_id: CONNECTION_ID.to_string(),
                seq: 1,
                verified_proofs: 0,
                rejected_proofs: 0,
                rejected_credentials: 0,
                challenge_drop_attempted: false,
            })),
        }
    }

    fn snapshot_for(&self, role: &str) -> WorkerSessionSnapshot {
        let st = self.state.lock().unwrap_or_else(|p| p.into_inner());
        WorkerSessionSnapshot {
            base: HUB_BASE.to_string(),
            access_token: st.access_token.clone(),
            user_id: st.owner_id.clone(),
            sid: st.sid.clone(),
            role: role.to_string(),
            data_epoch: st.data_epoch.clone(),
            permission_generation: st.permission_generation.clone(),
            login_instance_id: LOGIN_INSTANCE.to_string(),
            service_generation: 1,
            bridge_handle: None,
            bridge_sequence: None,
        }
    }

    fn owner_snapshot(&self) -> WorkerSessionSnapshot {
        self.snapshot_for("owner")
    }

    fn set_auth_mode(&self, mode: AuthMode) {
        self.state.lock().unwrap_or_else(|p| p.into_inner()).auth_mode = mode;
    }

    fn set_tamper(&self, mode: TamperMode) {
        self.state.lock().unwrap_or_else(|p| p.into_inner()).tamper = mode;
    }

    fn set_ticket_fail(&self, status: u16, code: &str) {
        self.state
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .ticket_fail = Some((status, code.to_string()));
    }

    fn clear_ticket_fail(&self) {
        self.state
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .ticket_fail = None;
    }

    fn revoke_device(&self, install_id: &str) {
        let mut st = self.state.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(device) = st.devices.get_mut(install_id) {
            device.phase = "revoked".to_string();
            device.credential.clear();
            device.revision = device.revision.saturating_add(1);
        }
    }

    fn set_device_credential(&self, install_id: &str, credential: &str) {
        let mut st = self.state.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(device) = st.devices.get_mut(install_id) {
            device.credential = credential.to_string();
        }
    }

    /// 预置一台已激活设备（与测试预先写入本机分区的凭证匹配）。
    fn seed_active_device(&self, public_key: &str, credential: &str, revision: u64) -> String {
        let mut st = self.state.lock().unwrap_or_else(|p| p.into_inner());
        let install_id = next_uuid(&mut st);
        let attempt_id = next_uuid(&mut st);
        st.devices.insert(
            install_id.clone(),
            Device {
                install_id: install_id.clone(),
                revision,
                credential: credential.to_string(),
                public_key: public_key.to_string(),
                hostname: HOSTNAME.to_string(),
                phase: "active".to_string(),
                attempt_id,
            },
        );
        install_id
    }

    fn set_drop_challenge_responses(&self, count: u32) {
        self.state
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .drop_challenge_responses = count;
    }

    fn set_drop_issue_responses(&self, count: u32) {
        self.state
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .drop_issue_responses = count;
    }

    fn requests(&self) -> Vec<RequestRecord> {
        self.state
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .requests
            .clone()
    }

    fn challenge_requests(&self) -> Vec<RequestRecord> {
        self.requests()
            .into_iter()
            .filter(|r| r.path == "/api/v1/code/worker-devices/challenges")
            .collect()
    }

    fn issue_requests(&self) -> Vec<RequestRecord> {
        self.requests()
            .into_iter()
            .filter(|r| r.path.ends_with("/issue"))
            .collect()
    }

    fn ticket_requests(&self) -> Vec<RequestRecord> {
        self.requests()
            .into_iter()
            .filter(|r| r.path.ends_with("/ticket"))
            .collect()
    }

    fn status_requests(&self) -> Vec<RequestRecord> {
        self.requests()
            .into_iter()
            .filter(|r| r.method == "GET" && r.path.starts_with("/api/v1/code/worker-devices/"))
            .collect()
    }

    fn tickets(&self) -> Vec<IssuedTicket> {
        self.state
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .tickets
            .clone()
    }

    fn devices(&self) -> Vec<Device> {
        self.state
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .devices
            .values()
            .cloned()
            .collect()
    }

    fn device(&self, install_id: &str) -> Option<Device> {
        self.state
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .devices
            .get(install_id)
            .cloned()
    }

    fn verified_proofs(&self) -> u32 {
        self.state
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .verified_proofs
    }

    fn rejected_proofs(&self) -> u32 {
        self.state
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .rejected_proofs
    }

    fn rejected_credentials(&self) -> u32 {
        self.state
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .rejected_credentials
    }

    fn seed_pending_app_for_cancel_test(&self, key: &SigningKeyMaterial) -> (String, String) {
        // 仅登记申请与挑战，不落绑定行：用于显式确认取消后领取唯一后继的测试。
        let mut st = self.state.lock().unwrap_or_else(|p| p.into_inner());
        let client_request_id = next_uuid(&mut st);
        let attempt_id = next_uuid(&mut st);
        let install_id = next_uuid(&mut st);
        let challenge_id = next_uuid(&mut st);
        let nonce = next_b64(&mut st, 'n');
        let params = json!({
            "kind": "initial",
            "clientRequestId": client_request_id,
            "previousClientRequestId": Value::Null,
            "hostname": HOSTNAME,
        });
        let (raw, b64) = build_signing_payload(
            &st,
            "initial",
            &nonce,
            &install_id,
            &key.public_key,
            0,
            &attempt_id,
            params,
        );
        st.challenges.insert(
            challenge_id.clone(),
            Challenge {
                challenge_id: challenge_id.clone(),
                install_id: install_id.clone(),
                attempt_id: attempt_id.clone(),
                purpose: "initial".to_string(),
                expected_revision: 0,
                previous_attempt_id: None,
                hostname: HOSTNAME.to_string(),
                public_key: key.public_key.clone(),
                signing_b64: b64,
                signing_raw: raw,
                used: false,
            },
        );
        st.apps.insert(
            client_request_id.clone(),
            AppRecord {
                client_request_id: client_request_id.clone(),
                install_id: install_id.clone(),
                attempt_id: attempt_id.clone(),
                public_key: key.public_key.clone(),
                hostname: HOSTNAME.to_string(),
                challenge_id,
                issued: false,
                cancelled: false,
                previous_client_request_id: None,
            },
        );
        (client_request_id, install_id)
    }
}

fn next_uuid(st: &mut HubState) -> String {
    st.seq = st.seq.saturating_add(1);
    format!("00000000-0000-4000-8000-{:012x}", st.seq)
}

fn next_b64(st: &mut HubState, prefix: char) -> String {
    st.seq = st.seq.saturating_add(1);
    fixture_43(prefix, st.seq)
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
            "error": {
                "code": code,
                "message": "fixture error",
                "userMessage": "fixture error"
            }
        }))
        .expect("encode err"),
    }
}

fn already_issued_response(device: &Device) -> HttpResponse {
    HttpResponse {
        status: 409,
        body: serde_json::to_vec(&json!({
            "ok": false,
            "error": {
                "code": "ALREADY_ISSUED",
                "message": "fixture already issued",
                "userMessage": "fixture already issued"
            },
            "revision": device.revision,
            "phase": device.phase
        }))
        .expect("encode conflict"),
    }
}

fn build_signing_payload(
    st: &HubState,
    purpose: &str,
    nonce: &str,
    install_id: &str,
    public_key: &str,
    expected_revision: u64,
    attempt_id: &str,
    params: Value,
) -> (Vec<u8>, String) {
    let mut params = params;
    let mut sid = st.sid.clone();
    match st.tamper {
        TamperMode::WrongHostname => {
            if let Some(object) = params.as_object_mut() {
                object.insert("hostname".to_string(), json!("tampered-host"));
            }
        }
        TamperMode::WrongSid => {
            sid = OTHER_SID.to_string();
        }
        TamperMode::ExtraParam => {
            if let Some(object) = params.as_object_mut() {
                object.insert("unexpected".to_string(), json!("tampered"));
            }
        }
        TamperMode::None => {}
    }
    let value = json!({
        "version": 1,
        "purpose": purpose,
        "nonce": nonce,
        "service": "nbot-hub",
        "dataEpoch": st.data_epoch,
        "ownerId": st.owner_id,
        "sid": sid,
        "installId": install_id,
        "publicKeyFingerprint": sha256_fingerprint(public_key),
        "expectedRevision": expected_revision,
        "attemptId": attempt_id,
        "params": params
    });
    let raw = serde_json::to_vec(&value).expect("encode signing payload");
    let b64 = base64url_encode(&raw);
    (raw, b64)
}

fn verify_challenge_proof(challenge: &Challenge, signature_b64: &str) -> bool {
    let Ok(public_raw) = base64url_decode(&challenge.public_key) else {
        return false;
    };
    if public_raw.len() != 32 {
        return false;
    }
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
    verifying_key
        .verify_strict(&challenge.signing_raw, &signature)
        .is_ok()
}

fn handle_challenges(st: &mut HubState, body: &Value) -> Result<HttpResponse, TransportError> {
    let object = body.as_object().cloned().unwrap_or_default();
    let purpose = object
        .get("purpose")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let Some(attempt_id) = object.get("attemptId").and_then(Value::as_str).map(str::to_string)
    else {
        return Ok(err_response(400, "PAIRING_INVALID_REQUEST"));
    };
    let hostname = object
        .get("hostname")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    match purpose.as_str() {
        "initial" => {
            let Some(client_request_id) = object
                .get("clientRequestId")
                .and_then(Value::as_str)
                .map(str::to_string)
            else {
                return Ok(err_response(400, "PAIRING_INVALID_REQUEST"));
            };
            let Some(public_key) = object
                .get("installationPublicKey")
                .and_then(Value::as_str)
                .map(str::to_string)
            else {
                return Ok(err_response(400, "PAIRING_INVALID_REQUEST"));
            };
            let previous_client_request_id = object
                .get("previousClientRequestId")
                .and_then(Value::as_str)
                .map(str::to_string);
            if let Some(app) = st.apps.get(&client_request_id).cloned() {
                if app.attempt_id != attempt_id {
                    return Ok(err_response(409, "PAIRING_REQUEST_CONFLICT"));
                }
                if app.issued {
                    let device = st.devices.get(&app.install_id).cloned();
                    let (revision, phase) = device
                        .map(|d| (d.revision, d.phase))
                        .unwrap_or((1, "pending".to_string()));
                    return Ok(ok_response(json!({
                        "status": "issued",
                        "clientRequestId": client_request_id,
                        "installId": app.install_id,
                        "attemptId": app.attempt_id,
                        "revision": revision,
                        "phase": phase
                    })));
                }
                let challenge = st
                    .challenges
                    .get(&app.challenge_id)
                    .cloned()
                    .expect("fixture challenge exists");
                return Ok(ok_response(json!({
                    "status": "pending",
                    "clientRequestId": client_request_id,
                    "installId": app.install_id,
                    "attemptId": attempt_id,
                    "challengeId": challenge.challenge_id,
                    "signingBytes": challenge.signing_b64,
                    "expiresAt": future_iso(300)
                })));
            }
            let install_id = next_uuid(st);
            let challenge_id = next_uuid(st);
            let nonce = next_b64(st, 'n');
            let params = json!({
                "kind": "initial",
                "clientRequestId": client_request_id,
                "previousClientRequestId": previous_client_request_id,
                "hostname": hostname
            });
            let (raw, signing_b64) = build_signing_payload(
                st,
                "initial",
                &nonce,
                &install_id,
                &public_key,
                0,
                &attempt_id,
                params,
            );
            st.challenges.insert(
                challenge_id.clone(),
                Challenge {
                    challenge_id: challenge_id.clone(),
                    install_id: install_id.clone(),
                    attempt_id: attempt_id.clone(),
                    purpose: "initial".to_string(),
                    expected_revision: 0,
                    previous_attempt_id: None,
                    hostname: hostname.clone(),
                    public_key: public_key.clone(),
                    signing_b64: signing_b64.clone(),
                    signing_raw: raw,
                    used: false,
                },
            );
            st.apps.insert(
                client_request_id.clone(),
                AppRecord {
                    client_request_id: client_request_id.clone(),
                    install_id: install_id.clone(),
                    attempt_id: attempt_id.clone(),
                    public_key,
                    hostname,
                    challenge_id: challenge_id.clone(),
                    issued: false,
                    cancelled: false,
                    previous_client_request_id,
                },
            );
            let response = ok_response(json!({
                "status": "pending",
                "clientRequestId": client_request_id,
                "installId": install_id,
                "attemptId": attempt_id,
                "challengeId": challenge_id,
                "signingBytes": signing_b64,
                "expiresAt": future_iso(300)
            }));
            if st.drop_challenge_responses > 0 {
                st.drop_challenge_responses -= 1;
                st.challenge_drop_attempted = true;
                return Err(TransportError {
                    kind: TransportErrorKind::Timeout,
                    detail: "fixture dropped challenge response".to_string(),
                });
            }
            Ok(response)
        }
        "recoverPending" | "repair" => {
            let Some(install_id) = object
                .get("installId")
                .and_then(Value::as_str)
                .map(str::to_string)
            else {
                return Ok(err_response(400, "PAIRING_INVALID_REQUEST"));
            };
            let Some(expected_revision) = object.get("expectedRevision").and_then(Value::as_u64)
            else {
                return Ok(err_response(400, "PAIRING_INVALID_REQUEST"));
            };
            let previous_attempt_id = object
                .get("previousAttemptId")
                .and_then(Value::as_str)
                .map(str::to_string);
            let Some(device) = st.devices.get(&install_id).cloned() else {
                return Ok(err_response(404, "WORKER_DEVICE_NOT_FOUND"));
            };
            if device.phase == "revoked" {
                return Ok(ok_response(json!({
                    "status": "issued",
                    "clientRequestId": Value::Null,
                    "installId": device.install_id,
                    "attemptId": attempt_id,
                    "revision": device.revision,
                    "phase": "revoked"
                })));
            }
            if purpose == "recoverPending" && device.phase != "pending" {
                return Ok(err_response(409, "PAIRING_REQUEST_CONFLICT"));
            }
            if device.revision != expected_revision {
                return Ok(err_response(409, "PAIRING_REVISION_CONFLICT"));
            }
            match purpose.as_str() {
                "recoverPending" => {
                    if previous_attempt_id.as_deref() != Some(device.attempt_id.as_str()) {
                        return Ok(err_response(409, "PAIRING_REQUEST_CONFLICT"));
                    }
                }
                "repair" => {
                    if let Some(previous) = &previous_attempt_id {
                        if *previous != device.attempt_id {
                            return Ok(err_response(409, "PAIRING_REQUEST_CONFLICT"));
                        }
                    }
                }
                _ => {}
            }
            let challenge_id = next_uuid(st);
            let nonce = next_b64(st, 'n');
            let params = if purpose == "recoverPending" {
                json!({
                    "kind": "recoverPending",
                    "previousAttemptId": previous_attempt_id,
                    "hostname": hostname
                })
            } else {
                json!({
                    "kind": "repair",
                    "previousAttemptId": previous_attempt_id,
                    "hostname": hostname
                })
            };
            let (raw, signing_b64) = build_signing_payload(
                st,
                &purpose,
                &nonce,
                &install_id,
                &device.public_key,
                expected_revision,
                &attempt_id,
                params,
            );
            st.challenges.insert(
                challenge_id.clone(),
                Challenge {
                    challenge_id: challenge_id.clone(),
                    install_id: install_id.clone(),
                    attempt_id: attempt_id.clone(),
                    purpose: purpose.clone(),
                    expected_revision,
                    previous_attempt_id: previous_attempt_id.clone(),
                    hostname: hostname.clone(),
                    public_key: device.public_key.clone(),
                    signing_b64: signing_b64.clone(),
                    signing_raw: raw,
                    used: false,
                },
            );
            let response = ok_response(json!({
                "status": "pending",
                "clientRequestId": Value::Null,
                "installId": install_id,
                "attemptId": attempt_id,
                "challengeId": challenge_id,
                "signingBytes": signing_b64,
                "expiresAt": future_iso(300)
            }));
            if st.drop_challenge_responses > 0 {
                st.drop_challenge_responses -= 1;
                st.challenge_drop_attempted = true;
                return Err(TransportError {
                    kind: TransportErrorKind::Timeout,
                    detail: "fixture dropped challenge response".to_string(),
                });
            }
            Ok(response)
        }
        _ => Ok(err_response(400, "PAIRING_INVALID_REQUEST")),
    }
}

fn handle_issue(
    st: &mut HubState,
    install_id: &str,
    body: &Value,
) -> Result<HttpResponse, TransportError> {
    let object = body.as_object().cloned().unwrap_or_default();
    let Some(expected_revision) = object.get("expectedRevision").and_then(Value::as_u64) else {
        return Ok(err_response(400, "PAIRING_INVALID_REQUEST"));
    };
    let Some(attempt_id) = object.get("attemptId").and_then(Value::as_str).map(str::to_string)
    else {
        return Ok(err_response(400, "PAIRING_INVALID_REQUEST"));
    };
    let Some(intent) = object.get("intent").and_then(Value::as_str).map(str::to_string) else {
        return Ok(err_response(400, "PAIRING_INVALID_REQUEST"));
    };
    let hostname = object
        .get("hostname")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let previous_attempt_id = object
        .get("previousAttemptId")
        .and_then(Value::as_str)
        .map(str::to_string);
    let proof = object
        .get("installationProof")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let challenge_id = proof
        .get("challengeId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let signature = proof
        .get("signature")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();

    if let Some(device) = st.devices.get(install_id).cloned() {
        if device.attempt_id == attempt_id {
            // 同 attempt 重复提交只返回当前版本/阶段，绝不重发凭证。
            return Ok(already_issued_response(&device));
        }
    }
    if intent == "initial" {
        let matching_app = st
            .apps
            .values()
            .find(|app| app.install_id == install_id && app.attempt_id == attempt_id)
            .cloned();
        match matching_app {
            Some(app) if app.cancelled => {
                return Ok(err_response(409, "PAIRING_REQUEST_CANCELLED"));
            }
            Some(app) if app.issued => {
                if let Some(device) = st.devices.get(install_id).cloned() {
                    return Ok(already_issued_response(&device));
                }
                return Ok(err_response(409, "PAIRING_REQUEST_CONFLICT"));
            }
            None => return Ok(err_response(404, "WORKER_PAIRING_NOT_FOUND")),
            Some(_) => {}
        }
    } else if let Some(device) = st.devices.get(install_id) {
        if device.phase == "revoked" {
            return Ok(err_response(409, "PAIRING_REQUEST_CONFLICT"));
        }
        if intent == "recoverPending" && device.phase != "pending" {
            return Ok(err_response(409, "PAIRING_REQUEST_CONFLICT"));
        }
        if intent == "repair" && device.phase != "pending" && device.phase != "active" {
            return Ok(err_response(409, "PAIRING_REQUEST_CONFLICT"));
        }
        if device.revision != expected_revision {
            return Ok(err_response(409, "PAIRING_REVISION_CONFLICT"));
        }
        if intent == "recoverPending"
            && previous_attempt_id.as_deref() != Some(device.attempt_id.as_str())
        {
            return Ok(err_response(409, "PAIRING_REQUEST_CONFLICT"));
        }
        if intent == "repair" {
            if let Some(previous) = &previous_attempt_id {
                if *previous != device.attempt_id {
                    return Ok(err_response(409, "PAIRING_REQUEST_CONFLICT"));
                }
            }
        }
    } else {
        return Ok(err_response(404, "WORKER_DEVICE_NOT_FOUND"));
    }

    let Some(challenge) = st.challenges.get(&challenge_id).cloned() else {
        return Ok(err_response(409, "PAIRING_CHALLENGE_INVALID"));
    };
    let matches = challenge.install_id == install_id
        && challenge.attempt_id == attempt_id
        && challenge.purpose == intent
        && challenge.expected_revision == expected_revision
        && challenge.previous_attempt_id == previous_attempt_id
        && challenge.hostname == hostname
        && !challenge.used;
    if !matches {
        return Ok(err_response(409, "PAIRING_CHALLENGE_INVALID"));
    }
    if !verify_challenge_proof(&challenge, &signature) {
        st.rejected_proofs = st.rejected_proofs.saturating_add(1);
        return Ok(err_response(403, "PAIRING_PROOF_INVALID"));
    }
    st.verified_proofs = st.verified_proofs.saturating_add(1);
    if let Some(entry) = st.challenges.get_mut(&challenge_id) {
        entry.used = true;
    }

    let credential = next_b64(st, 'c');
    let revision;
    let status;
    if intent == "initial" {
        if expected_revision != 0 {
            return Ok(err_response(409, "PAIRING_REVISION_CONFLICT"));
        }
        revision = 1;
        status = 201;
        st.devices.insert(
            install_id.to_string(),
            Device {
                install_id: install_id.to_string(),
                revision,
                credential: credential.clone(),
                public_key: challenge.public_key.clone(),
                hostname: hostname.clone(),
                phase: "pending".to_string(),
                attempt_id: attempt_id.clone(),
            },
        );
        if let Some(app) = st
            .apps
            .values_mut()
            .find(|app| app.install_id == install_id && app.attempt_id == attempt_id)
        {
            app.issued = true;
        }
    } else {
        let Some(device) = st.devices.get(install_id).cloned() else {
            return Ok(err_response(404, "WORKER_DEVICE_NOT_FOUND"));
        };
        revision = device.revision.saturating_add(1);
        status = 200;
        st.devices.insert(
            install_id.to_string(),
            Device {
                install_id: install_id.to_string(),
                revision,
                credential: credential.clone(),
                public_key: device.public_key.clone(),
                hostname: hostname.clone(),
                phase: "pending".to_string(),
                attempt_id: attempt_id.clone(),
            },
        );
    }
    let response = HttpResponse {
        status,
        body: serde_json::to_vec(&json!({
            "ok": true,
            "data": {
                "installId": install_id,
                "revision": revision,
                "attemptId": attempt_id,
                "credential": credential
            }
        }))
        .expect("encode issue"),
    };
    if st.drop_issue_responses > 0 {
        st.drop_issue_responses -= 1;
        return Err(TransportError {
            kind: TransportErrorKind::Timeout,
            detail: "fixture dropped issue response".to_string(),
        });
    }
    Ok(response)
}

fn handle_ticket(st: &mut HubState, install_id: &str, body: &Value) -> HttpResponse {
    let object = body.as_object().cloned().unwrap_or_default();
    let expected_revision = object.get("expectedRevision").and_then(Value::as_u64);
    let credential = object
        .get("credential")
        .and_then(Value::as_str)
        .unwrap_or("");
    let Some(device) = st.devices.get(install_id).cloned() else {
        return err_response(404, "WORKER_DEVICE_NOT_FOUND");
    };
    if let Some((status, code)) = st.ticket_fail.clone() {
        return err_response(status, &code);
    }
    if device.phase == "revoked" {
        return err_response(403, "WORKER_DEVICE_REVOKED");
    }
    if device.credential != credential {
        st.rejected_credentials = st.rejected_credentials.saturating_add(1);
        return err_response(403, "WORKER_DEVICE_CREDENTIAL_INVALID");
    }
    if expected_revision != Some(device.revision) {
        return err_response(409, "PAIRING_REVISION_CONFLICT");
    }
    if device.phase == "pending" {
        if let Some(entry) = st.devices.get_mut(install_id) {
            entry.phase = "active".to_string();
        }
    }
    let ticket = next_b64(st, 't');
    let connection_id = st.ticket_connection_id.clone();
    st.tickets.push(IssuedTicket {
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

fn handle_cancel(st: &mut HubState, body: &Value) -> HttpResponse {
    let object = body.as_object().cloned().unwrap_or_default();
    let client_request_id = object
        .get("clientRequestId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let public_key = object
        .get("installationPublicKey")
        .and_then(Value::as_str)
        .unwrap_or("");
    let Some(app) = st.apps.get(&client_request_id).cloned() else {
        return err_response(404, "WORKER_PAIRING_NOT_FOUND");
    };
    if app.public_key != public_key {
        return err_response(409, "PAIRING_REQUEST_CONFLICT");
    }
    if app.issued {
        let device = st.devices.get(&app.install_id).cloned();
        let (revision, phase) = device
            .map(|d| (d.revision, d.phase))
            .unwrap_or((1, "pending".to_string()));
        return ok_response(json!({
            "status": "issued",
            "clientRequestId": client_request_id,
            "installId": app.install_id,
            "attemptId": app.attempt_id,
            "revision": revision,
            "phase": phase
        }));
    }
    if let Some(entry) = st.apps.get_mut(&client_request_id) {
        entry.cancelled = true;
    }
    ok_response(json!({
        "status": "cancelled",
        "clientRequestId": client_request_id,
        "installId": app.install_id,
        "attemptId": app.attempt_id,
        "successor": Value::Null
    }))
}

impl HubTransport for FakeHub {
    fn send(&self, request: &HttpRequest) -> Result<HttpResponse, TransportError> {
        let path = request
            .url
            .strip_prefix(HUB_BASE)
            .unwrap_or(&request.url)
            .to_string();
        let auth_header = request
            .headers
            .iter()
            .find(|(name, _)| name.eq_ignore_ascii_case("authorization"))
            .map(|(_, value)| value.clone())
            .unwrap_or_default();
        let body_json: Option<Value> = request
            .body
            .as_ref()
            .and_then(|bytes| serde_json::from_slice::<Value>(bytes).ok());
        let mut st = self.state.lock().unwrap_or_else(|p| p.into_inner());
        let expected_auth = format!("Bearer {}", st.access_token);
        let authorized = auth_header == expected_auth;
        st.requests.push(RequestRecord {
            method: request.method.to_string(),
            path: path.clone(),
            body: body_json.clone(),
            authorized,
        });

        if request.method == "GET" && path == "/api/v1/auth/me" {
            if !authorized {
                return Ok(err_response(401, "UNAUTHORIZED"));
            }
            let mode = st.auth_mode;
            let data = match mode {
                AuthMode::Ok => json!({
                    "user": {"id": st.owner_id, "role": "owner", "status": "active"},
                    "sid": st.sid,
                    "deviceType": "desktop",
                    "dataEpoch": st.data_epoch,
                    "permissionGeneration": st.permission_generation
                }),
                AuthMode::Family => json!({
                    "user": {"id": st.owner_id, "role": "family", "status": "active"},
                    "sid": st.sid,
                    "deviceType": "desktop",
                    "dataEpoch": st.data_epoch,
                    "permissionGeneration": st.permission_generation
                }),
                AuthMode::WebDevice => json!({
                    "user": {"id": st.owner_id, "role": "owner", "status": "active"},
                    "sid": st.sid,
                    "deviceType": "web",
                    "dataEpoch": st.data_epoch,
                    "permissionGeneration": st.permission_generation
                }),
                AuthMode::WrongEpoch => json!({
                    "user": {"id": st.owner_id, "role": "owner", "status": "active"},
                    "sid": st.sid,
                    "deviceType": "desktop",
                    "dataEpoch": OTHER_EPOCH,
                    "permissionGeneration": st.permission_generation
                }),
                AuthMode::WrongSid => json!({
                    "user": {"id": st.owner_id, "role": "owner", "status": "active"},
                    "sid": OTHER_SID,
                    "deviceType": "desktop",
                    "dataEpoch": st.data_epoch,
                    "permissionGeneration": st.permission_generation
                }),
                AuthMode::Unauthorized => return Ok(err_response(401, "UNAUTHORIZED")),
                AuthMode::ServerError => return Ok(err_response(500, "INTERNAL_ERROR")),
            };
            return Ok(ok_response(data));
        }

        if !authorized {
            return Ok(err_response(401, "UNAUTHORIZED"));
        }

        if request.method == "POST" && path == "/api/v1/code/worker-devices/challenges" {
            return handle_challenges(&mut st, body_json.as_ref().unwrap_or(&Value::Null));
        }
        if request.method == "POST" && path == "/api/v1/code/worker-devices/challenges/cancel" {
            return Ok(handle_cancel(&mut st, body_json.as_ref().unwrap_or(&Value::Null)));
        }
        if let Some(rest) = path.strip_prefix("/api/v1/code/worker-devices/") {
            if let Some((install_id, action)) = rest.split_once('/') {
                match (request.method, action) {
                    ("POST", "issue") => {
                        return handle_issue(
                            &mut st,
                            install_id,
                            body_json.as_ref().unwrap_or(&Value::Null),
                        );
                    }
                    ("POST", "ticket") => {
                        return Ok(handle_ticket(
                            &mut st,
                            install_id,
                            body_json.as_ref().unwrap_or(&Value::Null),
                        ));
                    }
                    _ => return Ok(err_response(404, "NOT_FOUND")),
                }
            } else if request.method == "GET" {
                let install_id = rest;
                let Some(device) = st.devices.get(install_id).cloned() else {
                    return Ok(err_response(404, "WORKER_DEVICE_NOT_FOUND"));
                };
                return Ok(ok_response(json!({
                    "installId": device.install_id,
                    "workerNodeId": Value::Null,
                    "hostname": device.hostname,
                    "phase": device.phase,
                    "revision": device.revision,
                    "online": false,
                    "connectionId": Value::Null,
                    "lastSeenAt": Value::Null
                })));
            }
        }
        Ok(err_response(404, "NOT_FOUND"))
    }
}

// ---------------------------------------------------------------------------
// 辅助：注册表、分区块、mock 托管 Worker
// ---------------------------------------------------------------------------

fn registry_with_owner(hub: &FakeHub) -> (SessionRegistry, SessionFence) {
    let registry = SessionRegistry::new();
    let snapshot = hub.owner_snapshot();
    let normalized = normalize_hub_base(HUB_BASE).expect("fixture base");
    let session = ActiveSession::from_verified_snapshot(snapshot, normalized);
    registry.with_write(|st| {
        st.generation = 1;
        st.session = Some(session);
    });
    let fence = registry.current_fence().expect("owner fence");
    (registry, fence)
}

fn registry_add_owner(hub: &FakeHub, registry: &SessionRegistry) -> SessionFence {
    let snapshot = hub.owner_snapshot();
    let normalized = normalize_hub_base(HUB_BASE).expect("fixture base");
    let session = ActiveSession::from_verified_snapshot(snapshot, normalized);
    registry.with_write(|st| {
        st.generation = st.generation.saturating_add(1);
        st.session = Some(session);
    });
    registry.current_fence().expect("owner fence")
}

fn write_mock_worker(dir: &Path) -> PathBuf {
    let script = dir.join("mock_worker.cjs");
    write_text(
        &script,
        r#"'use strict';
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const crypto = require('crypto');

const controlPath = process.argv[2];
const control = JSON.parse(fs.readFileSync(controlPath, 'utf8'));
const stateDir = control.stateDir;
fs.mkdirSync(stateDir, { recursive: true });
function record(name, value) {
  fs.appendFileSync(path.join(stateDir, name), JSON.stringify(value) + '\n');
}
const envKeys = Object.keys(process.env).sort();
record('starts.jsonl', {
  keys: envKeys,
  NBOT_HUB_WS_URL: process.env.NBOT_HUB_WS_URL || null,
  NBOT_WORKER_AUTH_MODE: process.env.NBOT_WORKER_AUTH_MODE || null,
  NBOT_WORKER_INSTALL_ID: process.env.NBOT_WORKER_INSTALL_ID || null,
  NBOT_NODE_KEY: process.env.NBOT_NODE_KEY || null,
  NBOT_HOME: process.env.NBOT_HOME || null,
  hasWorkerToken: Object.prototype.hasOwnProperty.call(process.env, 'NBOT_WORKER_TOKEN') || Object.prototype.hasOwnProperty.call(process.env, 'WORKER_TOKEN'),
  hasAuthorizedDirs: Object.prototype.hasOwnProperty.call(process.env, 'NBOT_AUTHORIZED_DIRS'),
  hasNodeOptions: Object.prototype.hasOwnProperty.call(process.env, 'NODE_OPTIONS'),
  hasTestForbidden: Object.prototype.hasOwnProperty.call(process.env, 'NBOT_S3_FORBIDDEN_ENV'),
  argv: process.argv.slice(2),
  pid: process.pid
});

let child = null;
if (control.spawnChild) {
  const { spawn } = require('child_process');
  child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  record('child.jsonl', { pid: child.pid, parent: process.pid });
}

function send(obj) { process.stdout.write(JSON.stringify(obj) + '\n'); }

if (control.mode === 'garbage') {
  send({ type: 'not-a-real-type' });
}
if (control.mode === 'exit_now') {
  setTimeout(() => process.exit(3), 20);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.type === 'ticket.response' && typeof msg.ticket === 'string') {
    record('events.jsonl', { event: 'ticket', len: msg.ticket.length, pattern: /^[A-Za-z0-9_-]{43}$/.test(msg.ticket), pid: process.pid });
    if (control.mode === 'register') {
      send({
        type: 'worker.registered',
        payload: {
          installId: process.env.NBOT_WORKER_INSTALL_ID,
          workerNodeId: control.workerNodeId,
          revision: control.revision || 1,
          connectionId: control.connectionId
        }
      });
      record('events.jsonl', { event: 'registered_sent', pid: process.pid });
    }
  } else if (msg.type === 'ticket.error') {
    record('events.jsonl', { event: 'ticket_error', error: msg.error, pid: process.pid });
  }
});
rl.on('close', () => {
  record('events.jsonl', { event: 'stdin_closed', pid: process.pid });
  if (child && !child.killed) { try { child.kill(); } catch {} }
  setTimeout(() => process.exit(0), 10);
});
process.on('SIGTERM', () => {
  record('events.jsonl', { event: 'sigterm', pid: process.pid });
  process.exit(0);
});

if (control.requestTicket !== false) {
  const requestId = crypto.randomUUID();
  const sendRequest = () => send({ type: 'ticket.request', requestId });
  if (typeof control.ticketDelayMs === 'number' && control.ticketDelayMs > 0) {
    setTimeout(sendRequest, control.ticketDelayMs);
  } else {
    sendRequest();
  }
}
setInterval(() => {}, 1024);
"#,
    );
    script
}

fn write_worker_control(dir: &Path, connection_id: &str, revision: u64, mode: &str) -> PathBuf {
    write_worker_control_extra(dir, connection_id, revision, mode, json!({}))
}

fn write_worker_control_extra(
    dir: &Path,
    connection_id: &str,
    revision: u64,
    mode: &str,
    extra: Value,
) -> PathBuf {
    let control = dir.join("worker-control.json");
    let mut document = json!({
        "stateDir": dir.join("worker-state").to_string_lossy(),
        "connectionId": connection_id,
        "workerNodeId": WORKER_NODE_ID,
        "revision": revision,
        "mode": mode
    });
    if let (Some(target), Some(extra_obj)) = (document.as_object_mut(), extra.as_object()) {
        for (key, value) in extra_obj {
            target.insert(key.clone(), value.clone());
        }
    }
    write_text(
        &control,
        &serde_json::to_string(&document).expect("control json"),
    );
    control
}

fn node_executable() -> PathBuf {
    resolve_executable("node").expect("node executable must be available for tests")
}

fn fixed_launch(dir: &Path, control: &Path) -> WorkerLaunch {
    WorkerLaunch::Fixed {
        executable: node_executable(),
        args: vec![
            write_mock_worker(dir).to_string_lossy().into_owned(),
            control.to_string_lossy().into_owned(),
        ],
    }
}

fn test_supervisor(
    dir: &Path,
    hub: Arc<FakeHub>,
    launch: WorkerLaunch,
    hooks: PairingHooks,
    supervisor_hooks: SupervisorHooks,
    cipher: Option<Arc<dyn SecretCipher>>,
    statuses: Option<Arc<Mutex<Vec<WorkerShellStatus>>>>,
) -> WorkerSupervisor {
    let status_sink: Option<StatusSink> = statuses.map(|sink| {
        let sink: StatusSink = Arc::new(move |status| {
            if let Ok(mut guard) = sink.lock() {
                guard.push(status);
            }
        });
        sink
    });
    WorkerSupervisor::with_config(WorkerSupervisorConfig {
        storage_root: dir.join("storage"),
        cipher,
        transport: hub,
        hostname: HOSTNAME.to_string(),
        hooks,
        supervisor_hooks,
        launch,
        node_key: Some("desktop-fixture".to_string()),
        retry_base: Duration::from_millis(80),
        retry_max: Duration::from_millis(400),
        status_sink,
    })
}

/// 便捷封装：维护当前窗口句柄/序号，模拟壳命令调用。测试用它保证每次调用都携带正确令牌。
struct ShellUi {
    supervisor: WorkerSupervisor,
    bridge: Option<BridgeToken>,
}

impl ShellUi {
    fn new(supervisor: WorkerSupervisor) -> Self {
        Self {
            supervisor,
            bridge: None,
        }
    }

    fn adopt(&mut self, envelope: &WorkerSessionEnvelope) {
        if envelope.bridge_handle.is_empty() {
            self.bridge = None;
        } else {
            self.bridge = Some(BridgeToken {
                handle: envelope.bridge_handle.clone(),
                sequence: envelope.bridge_sequence,
            });
        }
    }

    fn snapshot(&self, hub: &FakeHub, role: &str) -> WorkerSessionSnapshot {
        let mut snapshot = hub.snapshot_for(role);
        if let Some(token) = &self.bridge {
            snapshot.bridge_handle = Some(token.handle.clone());
            snapshot.bridge_sequence = Some(token.sequence);
        }
        snapshot
    }

    fn sync(&mut self, hub: &FakeHub, role: &str) -> Result<WorkerSessionEnvelope, String> {
        let snapshot = self.snapshot(hub, role);
        let envelope = self.supervisor.sync_worker_session(snapshot)?;
        self.adopt(&envelope);
        Ok(envelope)
    }

    fn status(&mut self) -> Result<WorkerSessionEnvelope, String> {
        let envelope = self
            .supervisor
            .get_worker_runtime_status(self.bridge.clone())?;
        self.adopt(&envelope);
        Ok(envelope)
    }

    fn restart(&mut self) -> Result<WorkerSessionEnvelope, String> {
        let envelope = self
            .supervisor
            .restart_worker_runtime(self.bridge.clone())?;
        self.adopt(&envelope);
        Ok(envelope)
    }

    fn confirm(&mut self) -> Result<WorkerSessionEnvelope, String> {
        let envelope = self
            .supervisor
            .confirm_worker_pairing(self.bridge.clone())?;
        self.adopt(&envelope);
        Ok(envelope)
    }

    fn invalidate(&mut self) -> Result<WorkerSessionEnvelope, String> {
        let envelope = self
            .supervisor
            .invalidate_worker_session(self.bridge.clone(), None)?;
        self.adopt(&envelope);
        Ok(envelope)
    }

    fn state(&self) -> String {
        self.supervisor.status().state
    }

    fn wait_state(&self, state: &str, timeout: Duration) -> bool {
        wait_until(timeout, || self.supervisor.status().state == state)
    }
}

// ---------------------------------------------------------------------------
// 1. DPAPI 存储：真实加解密、上下文绑定、ACL、明文不落盘与环境白名单
// ---------------------------------------------------------------------------

#[test]
fn dpapi_storage_roundtrip_context_binding_acl_and_no_plaintext_secret() {
    let dir = TestDir::new("storage");
    let storage = WorkerStorage::new(dir.join("storage"));
    let partition = storage.partition(HUB_BASE, OWNER_ID);
    let key = sample_signing_key();
    let pending = sample_pending();
    let secret = fixture_43('s', 9001);
    let credential = sample_credential(&uuid_n(9002), 1, &secret);
    let identity = DeviceIdentityRecord {
        install_id: credential.install_id.clone(),
        revision: 1,
        data_epoch: DATA_EPOCH.to_string(),
        hostname: HOSTNAME.to_string(),
    };
    partition.save_signing_key(&key).expect("save signing key");
    partition.save_pending_pairing(&pending).expect("save pending");
    partition.save_credential(&credential).expect("save credential");
    partition.save_identity_marker(&identity).expect("save identity");

    assert_eq!(partition.load_signing_key().unwrap().unwrap(), key);
    assert_eq!(partition.load_pending_pairing().unwrap().unwrap(), pending);
    assert_eq!(partition.load_credential().unwrap().unwrap(), credential);
    assert_eq!(partition.load_identity_marker().unwrap().unwrap(), identity);

    // 1) 明文秘密不在任何落盘文件中；目录内只有密文封装与非秘密身份标记，且无临时残留。
    let mut files = Vec::new();
    fn collect(path: &Path, files: &mut Vec<PathBuf>) {
        for entry in fs::read_dir(path).expect("read partition dir") {
            let entry = entry.expect("dir entry");
            let p = entry.path();
            if p.is_dir() {
                collect(&p, files);
            } else {
                files.push(p);
            }
        }
    }
    collect(partition.dir(), &mut files);
    assert!(!files.is_empty());
    for file in &files {
        let name = file.file_name().unwrap().to_string_lossy();
        assert!(!name.ends_with(".tmp"), "unexpected temp file left behind: {name}");
        let bytes = fs::read(file).expect("read partition file");
        let text = String::from_utf8_lossy(&bytes);
        assert!(
            !text.contains(&key.private_key_seed),
            "DPAPI ciphertext file must not contain plaintext signing seed"
        );
        assert!(
            !text.contains(&secret),
            "DPAPI ciphertext file must not contain plaintext device credential"
        );
    }
    let credential_text = read_to_string(&partition.dir().join("credential.dpapi"));
    let credential_envelope: Value = serde_json::from_str(&credential_text).expect("envelope json");
    assert!(credential_envelope.get("credential").is_none());
    assert!(credential_envelope.get("ciphertext").is_some());

    // 2) 上下文绑定：把同一密文复制到不同主人分区目录，即使熵/上下文不同也必须拒绝。
    let other_partition = storage.partition(HUB_BASE, OTHER_OWNER_ID);
    fs::create_dir_all(other_partition.dir()).unwrap();
    fs::copy(
        partition.dir().join("credential.dpapi"),
        other_partition.dir().join("credential.dpapi"),
    )
    .unwrap();
    let mismatched = other_partition.load_credential();
    assert!(
        matches!(mismatched, Err(ref error) if matches!(
            error.kind,
            StorageErrorKind::ContextMismatch | StorageErrorKind::DpapiUnprotect | StorageErrorKind::Corrupt
        )),
        "cross-owner copied ciphertext must not decrypt: {:?}",
        mismatched.map(|_| ())
    );

    // 不同中枢/主人分区目录名不同且互不共享读取。
    let different_base = storage.partition("https://hub2.example.test", OWNER_ID);
    assert_ne!(partition.dir(), different_base.dir());
    assert!(different_base.load_signing_key().unwrap().is_none());

    // 3) 篡改密文内容必须解密失败并阻断读取，不得返回旧值或静默忽略。
    let cred_file = partition.dir().join("credential.dpapi");
    let original = fs::read(&cred_file).unwrap();
    let mut envelope: Value = serde_json::from_slice(&original).unwrap();
    let cipher = envelope["ciphertext"].as_str().unwrap().to_string();
    let mut chars: Vec<char> = cipher.chars().collect();
    let idx = chars.len() / 2;
    chars[idx] = if chars[idx] == 'A' { 'B' } else { 'A' };
    envelope["ciphertext"] = json!(chars.into_iter().collect::<String>());
    fs::write(&cred_file, serde_json::to_vec(&envelope).unwrap()).unwrap();
    let tampered = partition.load_credential();
    assert!(tampered.is_err(), "tampered DPAPI ciphertext must fail closed");

    // 4) 私有目录 ACL 仅当前用户完全控制并移除继承。
    let sid = current_user_sid_string().expect("current user sid");
    let sddl = read_dacl_sddl(partition.dir()).expect("read private dir DACL");
    // Windows 会把内置 Administrator/域管理员等熟知的 SID 规范化为 SDDL 别名 LA/DA。
    let sid_alias = if sid.ends_with("-500") {
        Some("LA")
    } else if sid.ends_with("-512") {
        Some("DA")
    } else {
        None
    };
    let grants_current = sddl.contains(&sid)
        || sid_alias
            .map(|alias| sddl.contains(&format!(";;;{alias})")))
            .unwrap_or(false);
    assert!(
        grants_current,
        "DACL must grant current user sid or its well-known alias"
    );
    assert!(sddl.contains("D:P"), "DACL must be protected from inheritance");
    assert!(!sddl.contains(";;;WD)"), "DACL must not grant Everyone");
    assert!(!sddl.contains(";;;BU)"), "DACL must not grant Builtin Users");
    assert!(!sddl.contains(";;;AU)"), "DACL must not grant Authenticated Users");

    // 5) 直接 DPAPI 验证：附加熵不同或密文被改均失败。
    let dpapi = DpapiCipher;
    let protected = dpapi
        .protect(b"fixture-confidential", b"entropy-a")
        .expect("dpapi protect");
    assert_eq!(
        dpapi.unprotect(&protected, b"entropy-a").unwrap(),
        b"fixture-confidential"
    );
    assert!(dpapi.unprotect(&protected, b"entropy-b").is_err());
    let mut changed = protected.clone();
    let last = changed.len() - 1;
    changed[last] ^= 0x01;
    assert!(dpapi.unprotect(&changed, b"entropy-a").is_err());

    // 6) Debug 输出不得泄露秘密。
    let debug = format!(
        "{:?} {:?} {:?}",
        key, credential, credential.credential.as_ref().map(|_| "<redacted>")
    );
    assert!(!debug.contains(&key.private_key_seed));
    assert!(!debug.contains(&secret));

    // 7) 显式清理仅作用当前分区，其他分区不受影响。
    let other = storage.partition(HUB_BASE, OTHER_OWNER_ID_2);
    other.save_signing_key(&key).unwrap();
    partition.wipe_partition().unwrap();
    assert!(partition.load_credential().unwrap().is_none());
    assert!(partition.load_signing_key().unwrap().is_none());
    assert!(other.load_signing_key().unwrap().is_some());
}

#[test]
fn cli_token_environment_is_not_inherited_and_managed_env_is_allowlisted() {
    // 模拟父进程携带 CLI 长期令牌、加载注入与测试变量：受管 Worker 环境必须完全剔除。
    let parent = vec![
        ("PATH".to_string(), "C:\\Windows\\System32".to_string()),
        ("SystemRoot".to_string(), "C:\\Windows".to_string()),
        ("NBOT_WORKER_TOKEN".to_string(), "cli-legacy-token".to_string()),
        ("WORKER_TOKEN".to_string(), "legacy-token-2".to_string()),
        ("NBOT_AUTHORIZED_DIRS".to_string(), "C:\\secret-dir".to_string()),
        ("NODE_OPTIONS".to_string(), "--require C:\\evil.js".to_string()),
        ("NODE_PATH".to_string(), "C:\\node_modules".to_string()),
        ("NBOT_WORKER_ENTRY".to_string(), "C:\\custom-entry.js".to_string()),
        ("NBOT_NODE_BIN".to_string(), "C:\\custom-node.exe".to_string()),
        ("NBOT_S3_FORBIDDEN_ENV".to_string(), "should-not-pass".to_string()),
        ("CODING_FLOW_SOURCE_PATH".to_string(), "C:\\secret".to_string()),
        ("HTTPS_PROXY".to_string(), "http://proxy.example.test".to_string()),
        ("TEST_RANDOM".to_string(), "ignored".to_string()),
    ];
    let home = Path::new("C:\\Users\\fixture\\AppData\\Local\\com.nbot.desktop\\worker\\partitions\\abc\\worker-home");
    let env = build_worker_environment(
        &parent,
        "wss://hub.example.test/ws/worker",
        &uuid_n(77),
        "desktop-fixture",
        home,
    );
    let map: HashMap<String, String> = env.into_iter().collect();
    assert_eq!(map.get("NBOT_WORKER_AUTH_MODE").map(String::as_str), Some("device-ticket"));
    assert_eq!(map.get("NBOT_HUB_WS_URL").map(String::as_str), Some("wss://hub.example.test/ws/worker"));
    assert_eq!(map.get("NBOT_WORKER_INSTALL_ID").map(String::as_str), Some(uuid_n(77).as_str()));
    assert_eq!(map.get("NBOT_NODE_KEY").map(String::as_str), Some("desktop-fixture"));
    assert_eq!(map.get("NBOT_HOME").map(String::as_str), Some(home.to_string_lossy().as_ref()));
    assert_eq!(map.get("PATH").map(String::as_str), Some("C:\\Windows\\System32"));
    assert_eq!(map.get("SystemRoot").map(String::as_str), Some("C:\\Windows"));
    for forbidden in [
        "NBOT_WORKER_TOKEN",
        "WORKER_TOKEN",
        "NBOT_AUTHORIZED_DIRS",
        "NODE_OPTIONS",
        "NODE_PATH",
        "NBOT_WORKER_ENTRY",
        "NBOT_NODE_BIN",
        "NBOT_S3_FORBIDDEN_ENV",
        "CODING_FLOW_SOURCE_PATH",
        "HTTPS_PROXY",
        "TEST_RANDOM",
    ] {
        assert!(!map.contains_key(forbidden), "forbidden env inherited: {forbidden}");
    }
    let allowed = inherited_env_allowlist();
    for key in map.keys() {
        if key.starts_with("NBOT_") {
            continue;
        }
        assert!(
            allowed.iter().any(|name| name.eq_ignore_ascii_case(key)),
            "unexpected inherited env key: {key}"
        );
    }
}

#[test]
fn hub_base_normalization_and_ws_derivation() {
    assert_eq!(normalize_hub_base("HTTPS://Hub.Example.Test:443/").unwrap(), "https://hub.example.test");
    assert_eq!(normalize_hub_base("http://127.0.0.1:8080/prefix").unwrap(), "http://127.0.0.1:8080/prefix");
    assert!(normalize_hub_base("http://hub.example.test").is_err());
    assert!(normalize_hub_base("https://user:pass@hub.example.test").is_err());
    assert!(normalize_hub_base("https://hub.example.test?query=1").is_err());
    assert!(normalize_hub_base("ftp://hub.example.test").is_err());
    assert_eq!(
        derive_worker_ws_url("https://hub.example.test").unwrap(),
        "wss://hub.example.test/ws/worker"
    );
    assert_eq!(
        derive_worker_ws_url("http://127.0.0.1:9000").unwrap(),
        "ws://127.0.0.1:9000/ws/worker"
    );
}

// ---------------------------------------------------------------------------
// 2. 保存失败 / 回读异常阻断取票与启动
// ---------------------------------------------------------------------------

#[test]
fn storage_save_and_readback_failures_block_start_and_ticket() {
    let dir = TestDir::new("storage-fail");
    // 2.1 写入失败：加密器失败时保存返回错误，且不遗留目标/临时文件。
    let failing = WorkerStorage::with_cipher(dir.join("failing"), Arc::new(FailingCipher));
    let partition = failing.partition(HUB_BASE, OWNER_ID);
    assert!(partition.save_signing_key(&sample_signing_key()).is_err());
    assert!(partition.save_pending_pairing(&sample_pending()).is_err());
    assert!(partition
        .save_credential(&sample_credential(&uuid_n(1), 1, &fixture_43('s', 10)))
        .is_err());
    assert!(!partition.dir().join("signing-key.dpapi").exists());
    assert!(!partition.dir().join("pending-pairing.dpapi").exists());
    assert!(!partition.dir().join("credential.dpapi").exists());

    // 2.2 回读不一致：加密写入成功但回读明文不匹配，保存失败且目标不生效。
    let mismatch = WorkerStorage::with_cipher(
        dir.join("mismatch"),
        Arc::new(MismatchReadbackCipher {
            inner: DpapiCipher,
        }),
    );
    let mismatch_partition = mismatch.partition(HUB_BASE, OWNER_ID);
    let result = mismatch_partition.save_signing_key(&sample_signing_key());
    assert!(
        matches!(result, Err(ref error) if matches!(
            error.kind,
            StorageErrorKind::ReadbackMismatch | StorageErrorKind::DpapiUnprotect | StorageErrorKind::Corrupt
        )),
        "readback mismatch must fail save: {:?}",
        result.map(|_| ())
    );
    assert!(!mismatch_partition.dir().join("signing-key.dpapi").exists());
    let leftovers: Vec<_> = fs::read_dir(mismatch_partition.dir())
        .map(|it| {
            it.filter_map(|e| e.ok())
                .map(|e| e.file_name().to_string_lossy().into_owned())
                .filter(|name| name.ends_with(".tmp"))
                .collect()
        })
        .unwrap_or_default();
    assert!(leftovers.is_empty(), "temp files must be cleaned: {leftovers:?}");

    // 2.3 壳启动阶段保存失败：不得发起配对/取票，也不得拉起 Worker。
    let hub = Arc::new(FakeHub::new());
    let fail_dir = TestDir::new("start-fail");
    let control = write_worker_control(fail_dir.path(), CONNECTION_ID, 1, "register");
    let supervisor = test_supervisor(
        fail_dir.path(),
        Arc::clone(&hub),
        fixed_launch(fail_dir.path(), &control),
        PairingHooks::default(),
        SupervisorHooks::default(),
        Some(Arc::new(FailingCipher)),
        None,
    );
    let mut ui = ShellUi::new(supervisor);
    let envelope = ui.sync(&hub, "owner").expect("sync should return status");
    assert!(ui.wait_state("storage_error", Duration::from_secs(5)));
    let status = ui.supervisor.status();
    assert_eq!(status.reason_code.as_deref(), Some("credential_storage_failed"));
    assert_eq!(status.generation, envelope.status.generation);
    assert!(!fail_dir.join("worker-state").join("starts.jsonl").exists());
    assert!(hub.challenge_requests().is_empty());
    assert!(hub.ticket_requests().is_empty());
    assert!(hub.issue_requests().is_empty());
    // 仅允许 auth/me 核验请求。
    assert!(hub
        .requests()
        .iter()
        .all(|r| r.method == "GET" && r.path == "/api/v1/auth/me"));

    // 2.4 已保存凭证遭遇回读损坏：启动被阻断，且不消耗取票请求。
    let corrupt_dir = TestDir::new("corrupt-start");
    let corrupt_hub = Arc::new(FakeHub::new());
    let key = sample_signing_key();
    let secret = fixture_43('s', 777);
    let install_id = corrupt_hub.seed_active_device(&key.public_key, &secret, 1);
    let storage = WorkerStorage::new(corrupt_dir.join("storage"));
    let partition = storage.partition(HUB_BASE, OWNER_ID);
    partition.save_credential(&sample_credential(&install_id, 1, &secret)).unwrap();
    // 篡改密文使 load_credential 回读失败。
    let path = partition.dir().join("credential.dpapi");
    let mut env_json: Value = serde_json::from_str(&read_to_string(&path)).unwrap();
    let cipher = env_json["ciphertext"].as_str().unwrap().to_string();
    let mut chars: Vec<char> = cipher.chars().collect();
    let mid = chars.len() / 2;
    chars[mid] = if chars[mid] == 'Z' { 'Y' } else { 'Z' };
    env_json["ciphertext"] = json!(chars.into_iter().collect::<String>());
    fs::write(&path, serde_json::to_vec(&env_json).unwrap()).unwrap();
    let control = write_worker_control(corrupt_dir.path(), CONNECTION_ID, 1, "register");
    let supervisor = test_supervisor(
        corrupt_dir.path(),
        Arc::clone(&corrupt_hub),
        fixed_launch(corrupt_dir.path(), &control),
        PairingHooks::default(),
        SupervisorHooks::default(),
        None,
        None,
    );
    let mut ui = ShellUi::new(supervisor);
    ui.sync(&corrupt_hub, "owner").unwrap();
    assert!(ui.wait_state("storage_error", Duration::from_secs(5)));
    assert_eq!(
        ui.supervisor.status().reason_code.as_deref(),
        Some("credential_storage_failed")
    );
    assert!(!corrupt_dir.join("worker-state").join("starts.jsonl").exists());
    assert!(corrupt_hub.ticket_requests().is_empty());

    // 2.5 运行中凭证被破坏后的取票回读复核：重启 Worker 后取票被阻断并终止，不交付任何票。
    let live_dir = TestDir::new("corrupt-ticket");
    let live_hub = Arc::new(FakeHub::new());
    let key = sample_signing_key();
    let secret = fixture_43('s', 888);
    let install_id = live_hub.seed_active_device(&key.public_key, &secret, 1);
    let storage = WorkerStorage::new(live_dir.join("storage"));
    let partition = storage.partition(HUB_BASE, OWNER_ID);
    partition.save_identity_marker(&DeviceIdentityRecord {
        install_id: install_id.clone(),
        revision: 1,
        data_epoch: DATA_EPOCH.to_string(),
        hostname: HOSTNAME.to_string(),
    }).unwrap();
    partition.save_credential(&sample_credential(&install_id, 1, &secret)).unwrap();
    let control = write_worker_control(live_dir.path(), CONNECTION_ID, 1, "register");
    let supervisor = test_supervisor(
        live_dir.path(),
        Arc::clone(&live_hub),
        fixed_launch(live_dir.path(), &control),
        PairingHooks::default(),
        SupervisorHooks::default(),
        None,
        None,
    );
    let mut ui = ShellUi::new(supervisor);
    ui.sync(&live_hub, "owner").unwrap();
    assert!(ui.wait_state("online", Duration::from_secs(8)), "initial online");
    assert_eq!(live_hub.tickets().len(), 1);
    // 破坏磁盘上的凭证密文后重启：新 Worker 取票必须被阻断（零新票、零在线）。
    let cred_path = partition.dir().join("credential.dpapi");
    let mut env_json: Value = serde_json::from_str(&read_to_string(&cred_path)).unwrap();
    let cipher = env_json["ciphertext"].as_str().unwrap().to_string();
    let mut chars: Vec<char> = cipher.chars().collect();
    let mid = chars.len() / 2;
    chars[mid] = if chars[mid] == 'Q' { 'R' } else { 'Q' };
    env_json["ciphertext"] = json!(chars.into_iter().collect::<String>());
    fs::write(&cred_path, serde_json::to_vec(&env_json).unwrap()).unwrap();

    let envelope = ui.restart().expect("restart returns status");
    assert_eq!(envelope.status.generation, ui.supervisor.status().generation);
    assert!(ui.wait_state("storage_error", Duration::from_secs(8)));
    assert_eq!(
        ui.supervisor.status().reason_code.as_deref(),
        Some("credential_storage_failed")
    );
    assert_eq!(live_hub.tickets().len(), 1, "no new ticket may be issued after readback failure");
    assert_eq!(
        read_jsonl(&live_dir.join("worker-state").join("starts.jsonl")).len(),
        1,
        "restart must not spawn a worker after credential readback failure"
    );
    assert_eq!(ui.supervisor.active_hosted_processes(), Some(0));
}

#[test]
fn corrupt_credential_after_spawn_blocks_ticket_request() {
    let dir = TestDir::new("corrupt-ticket");
    let hub = Arc::new(FakeHub::new());
    let key = sample_signing_key();
    let secret = fixture_43('s', 999);
    let install_id = hub.seed_active_device(&key.public_key, &secret, 1);
    let storage = WorkerStorage::new(dir.join("storage"));
    let partition = storage.partition(HUB_BASE, OWNER_ID);
    partition
        .save_identity_marker(&DeviceIdentityRecord {
            install_id: install_id.clone(),
            revision: 1,
            data_epoch: DATA_EPOCH.to_string(),
            hostname: HOSTNAME.to_string(),
        })
        .unwrap();
    partition
        .save_credential(&sample_credential(&install_id, 1, &secret))
        .unwrap();
    let control = write_worker_control_extra(
        dir.path(),
        CONNECTION_ID,
        1,
        "register",
        json!({"ticketDelayMs": 700}),
    );
    let supervisor = test_supervisor(
        dir.path(),
        Arc::clone(&hub),
        fixed_launch(dir.path(), &control),
        PairingHooks::default(),
        SupervisorHooks::default(),
        None,
        None,
    );
    let mut ui = ShellUi::new(supervisor);
    ui.sync(&hub, "owner").unwrap();
    // 等待托管 Worker 已拉起并发出启动记录，但它延迟 700ms 才请求票据。
    assert!(wait_until(Duration::from_secs(5), || {
        !read_jsonl(&dir.join("worker-state").join("starts.jsonl")).is_empty()
    }));
    assert!(hub.ticket_requests().is_empty());

    // 在取票前破坏磁盘上的凭证密文：取票时必须重新回读并失败，禁止向中枢发取票请求。
    let cred_path = partition.dir().join("credential.dpapi");
    let mut env_json: Value = serde_json::from_str(&read_to_string(&cred_path)).unwrap();
    let cipher = env_json["ciphertext"].as_str().unwrap().to_string();
    let mut chars: Vec<char> = cipher.chars().collect();
    let mid = chars.len() / 2;
    chars[mid] = if chars[mid] == 'Q' { 'R' } else { 'Q' };
    env_json["ciphertext"] = json!(chars.into_iter().collect::<String>());
    fs::write(&cred_path, serde_json::to_vec(&env_json).unwrap()).unwrap();

    assert!(ui.wait_state("storage_error", Duration::from_secs(6)));
    assert_eq!(
        ui.supervisor.status().reason_code.as_deref(),
        Some("credential_storage_failed")
    );
    assert!(hub.ticket_requests().is_empty(), "ticket endpoint must never be called");
    assert!(hub.tickets().is_empty());
    assert_eq!(ui.supervisor.active_hosted_processes(), Some(0));
}

// ---------------------------------------------------------------------------
// 3. 首次请求前持久化 pendingPairing / 找回 installId 后先落盘再 issue / 上下文篡改拒绝
// ---------------------------------------------------------------------------

#[test]
fn pending_and_install_id_persisted_before_requests_and_tampered_context_rejected() {
    let dir = TestDir::new("pending-order");
    let hub = Arc::new(FakeHub::new());
    let storage_root = dir.join("storage");
    let partition = WorkerStorage::new(storage_root).partition(HUB_BASE, OWNER_ID);
    let observations = Arc::new(Mutex::new(Vec::<String>::new()));
    let obs = Arc::clone(&observations);
    let part_hook = partition.clone();
    let hooks = PairingHooks {
        before_commit: None,
        before_request: Some(Arc::new(move |phase| {
            match phase {
                "challenge-request" => {
                    let pending = part_hook
                        .load_pending_pairing()
                        .expect("load pending")
                        .expect("pending persisted before first challenge request");
                    assert!(pending.install_id.is_none());
                    assert_eq!(pending.data_epoch, DATA_EPOCH);
                    assert_eq!(pending.public_key_fingerprint.len(), 43);
                    assert_eq!(pending.public_key.len(), 43);
                    assert_eq!(pending.hostname, HOSTNAME);
                    assert!(uuid_like(&pending.client_request_id));
                    assert!(uuid_like(&pending.attempt_id));
                    obs.lock().unwrap().push("challenge:pending-ok".to_string());
                }
                "issue-request" => {
                    let pending = part_hook
                        .load_pending_pairing()
                        .expect("load pending")
                        .expect("pending still exists before issue");
                    assert!(pending.install_id.is_some(), "installId must persist before issue");
                    assert!(uuid_like(pending.install_id.as_deref().unwrap()));
                    assert_eq!(pending.expected_revision, None);
                    obs.lock().unwrap().push("issue:install-id-ok".to_string());
                }
                "ticket-request" => {
                    let record = part_hook
                        .load_credential()
                        .expect("load credential")
                        .expect("credential persisted before ticket");
                    assert_eq!(record.phase, "active");
                    assert!(record.credential.is_some());
                    obs.lock().unwrap().push("ticket:credential-ok".to_string());
                }
                _ => {}
            }
        })),
    };
    let control = write_worker_control(dir.path(), CONNECTION_ID, 1, "register");
    let supervisor = test_supervisor(
        dir.path(),
        Arc::clone(&hub),
        fixed_launch(dir.path(), &control),
        hooks,
        SupervisorHooks::default(),
        None,
        None,
    );
    let mut ui = ShellUi::new(supervisor);
    ui.sync(&hub, "owner").unwrap();
    assert!(ui.wait_state("online", Duration::from_secs(8)));
    let observed = observations.lock().unwrap().clone();
    assert_eq!(
        observed,
        vec![
            "challenge:pending-ok",
            "issue:install-id-ok",
            "ticket:credential-ok"
        ]
    );
    // 请求顺序：/auth/me → challenges → issue → ticket；证明未发送任何依赖缺失落盘的请求。
    let requests = hub.requests();
    let paths: Vec<String> = requests
        .iter()
        .map(|r| format!("{} {}", r.method, r.path))
        .collect();
    let challenge_pos = paths
        .iter()
        .position(|p| p == "POST /api/v1/code/worker-devices/challenges")
        .expect("challenge request");
    let issue_pos = paths
        .iter()
        .position(|p| p.ends_with("/issue"))
        .expect("issue request");
    let ticket_pos = paths
        .iter()
        .position(|p| p.ends_with("/ticket"))
        .expect("ticket request");
    assert!(challenge_pos < issue_pos && issue_pos < ticket_pos);
    assert_eq!(hub.verified_proofs(), 1);
    assert_eq!(hub.rejected_proofs(), 0);
    // 成功后 pendingPairing 已清理，凭证与 hub 下发一致（不打印凭证值）。
    assert!(partition.load_pending_pairing().unwrap().is_none());
    let saved = partition.load_credential().unwrap().unwrap();
    let device = hub.device(&saved.install_id).expect("device exists");
    assert_eq!(saved.revision, 1);
    assert_eq!(saved.credential.as_deref(), Some(device.credential.as_str()));
    assert_eq!(device.phase, "active");
    ui.supervisor.shutdown();

    // 负例：Hub 返回的签名上下文被篡改（hostname / 多余参数 / 错误 sid），壳必须拒绝签名且零写入、零 issue。
    for tamper in [TamperMode::WrongHostname, TamperMode::ExtraParam, TamperMode::WrongSid] {
        let bad_dir = TestDir::new("pending-tamper");
        let bad_hub = Arc::new(FakeHub::new());
        bad_hub.set_tamper(tamper);
        let bad_storage = WorkerStorage::new(bad_dir.join("storage"));
        let bad_partition = bad_storage.partition(HUB_BASE, OWNER_ID);
        let control = write_worker_control(bad_dir.path(), CONNECTION_ID, 1, "register");
        let bad_supervisor = test_supervisor(
            bad_dir.path(),
            Arc::clone(&bad_hub),
            fixed_launch(bad_dir.path(), &control),
            PairingHooks::default(),
            SupervisorHooks::default(),
            None,
            None,
        );
        let mut bad_ui = ShellUi::new(bad_supervisor);
        bad_ui.sync(&bad_hub, "owner").unwrap();
        assert!(
            bad_ui.wait_state("error", Duration::from_secs(5)),
            "tampered context ({tamper:?}) must end in error, status={:?}",
            bad_ui.supervisor.status()
        );
        assert!(bad_hub.issue_requests().is_empty(), "must not call issue for tampered context");
        assert_eq!(bad_hub.rejected_proofs(), 0);
        assert!(!bad_dir.join("worker-state").join("starts.jsonl").exists());
        let pending = bad_partition
            .load_pending_pairing()
            .expect("pending load")
            .expect("initial pending retained");
        assert!(
            pending.install_id.is_none(),
            "tampered context must not persist installId"
        );
        assert!(
            bad_partition.load_credential().expect("credential load").is_none(),
            "tampered context must not persist credential"
        );
    }
}

fn uuid_like(value: &str) -> bool {
    value.len() == 36
        && value.bytes().enumerate().all(|(index, byte)| {
            if matches!(index, 8 | 13 | 18 | 23) {
                byte == b'-'
            } else {
                byte.is_ascii_hexdigit()
            }
        })
}

// ---------------------------------------------------------------------------
// 4. 首次挑战/首次签发应答丢失后的找回；显式确认取消后继；认证失败零启动
// ---------------------------------------------------------------------------

#[test]
fn lost_challenge_and_issue_responses_recover_with_persisted_pending() {
    // 4.1 首次挑战应答丢失：沿用同一 pending（clientRequestId/attemptId）重试，不新开申请。
    let dir = TestDir::new("lost-challenge");
    let hub = Arc::new(FakeHub::new());
    hub.set_drop_challenge_responses(1);
    let control = write_worker_control(dir.path(), CONNECTION_ID, 1, "register");
    let supervisor = test_supervisor(
        dir.path(),
        Arc::clone(&hub),
        fixed_launch(dir.path(), &control),
        PairingHooks::default(),
        SupervisorHooks::default(),
        None,
        None,
    );
    let mut ui = ShellUi::new(supervisor);
    ui.sync(&hub, "owner").unwrap();
    assert!(ui.wait_state("online", Duration::from_secs(10)), "must recover after lost challenge response");
    let challenges = hub.challenge_requests();
    assert!(challenges.len() >= 2, "must retry challenge request");
    let first = challenges[0].body.as_ref().unwrap();
    let second = challenges[1].body.as_ref().unwrap();
    assert_eq!(first["clientRequestId"], second["clientRequestId"]);
    assert_eq!(first["attemptId"], second["attemptId"]);
    assert_eq!(first["purpose"], "initial");
    assert_eq!(hub.issue_requests().len(), 1);
    assert_eq!(hub.devices().len(), 1);
    assert_eq!(hub.tickets().len(), 1);
    ui.supervisor.shutdown();

    // 4.2 首次签发应答丢失：先查状态命中 pending，再自动转 recoverPending 换发并落盘新版本。
    let dir2 = TestDir::new("lost-issue");
    let hub2 = Arc::new(FakeHub::new());
    hub2.set_drop_issue_responses(1);
    let control2 = write_worker_control(dir2.path(), CONNECTION_ID, 2, "register");
    let supervisor2 = test_supervisor(
        dir2.path(),
        Arc::clone(&hub2),
        fixed_launch(dir2.path(), &control2),
        PairingHooks::default(),
        SupervisorHooks::default(),
        None,
        None,
    );
    let mut ui2 = ShellUi::new(supervisor2);
    ui2.sync(&hub2, "owner").unwrap();
    assert!(ui2.wait_state("online", Duration::from_secs(12)), "must recover after lost issue response");
    let issues = hub2.issue_requests();
    assert_eq!(issues.len(), 2, "initial issue then recoverPending issue");
    let first_issue = issues[0].body.as_ref().unwrap();
    let second_issue = issues[1].body.as_ref().unwrap();
    assert_eq!(first_issue["intent"], "initial");
    assert_eq!(first_issue["expectedRevision"], 0);
    assert_eq!(second_issue["intent"], "recoverPending");
    assert_eq!(second_issue["expectedRevision"], 1);
    assert_eq!(second_issue["previousAttemptId"], first_issue["attemptId"]);
    assert_ne!(second_issue["attemptId"], first_issue["attemptId"]);
    let statuses = hub2.status_requests();
    assert!(!statuses.is_empty(), "must reconcile device status before recoverPending");
    let challenge_recover = hub2
        .challenge_requests()
        .into_iter()
        .find(|r| r.body.as_ref().map(|b| b["purpose"] == "recoverPending").unwrap_or(false))
        .expect("recoverPending challenge");
    let recover_body = challenge_recover.body.as_ref().unwrap();
    assert_eq!(recover_body["previousAttemptId"], first_issue["attemptId"]);
    assert_eq!(recover_body["expectedRevision"], 1);
    assert_eq!(hub2.devices().len(), 1, "must keep the same installId");
    let device = &hub2.devices()[0];
    assert_eq!(device.revision, 2);
    assert_eq!(device.phase, "active");
    let partition2 = WorkerStorage::new(dir2.join("storage")).partition(HUB_BASE, OWNER_ID);
    assert!(partition2.load_pending_pairing().unwrap().is_none());
    let saved2 = partition2.load_credential().unwrap().unwrap();
    assert_eq!(saved2.install_id, device.install_id);
    assert_eq!(saved2.revision, 2);
    assert_eq!(saved2.credential.as_deref(), Some(device.credential.as_str()));
    let ticket_body = hub2.ticket_requests()[0].body.as_ref().unwrap().clone();
    assert_eq!(ticket_body["expectedRevision"], 2);
    assert_eq!(ui2.supervisor.status().state, "online");
    assert_eq!(ui2.supervisor.status().install_id.as_deref(), Some(device.install_id.as_str()));
    ui2.supervisor.shutdown();
}

#[test]
fn explicit_confirm_on_unresolved_pending_cancels_then_uses_successor_and_404_needs_confirm() {
    // 5.1 未决申请无 installId 且中枢 404：显式确认走取消裁决，取消后按前件申请唯一后继。
    let dir = TestDir::new("confirm-successor");
    let hub = FakeHub::new();
    let key = sample_signing_key();
    let partition = WorkerStorage::new(dir.join("storage")).partition(HUB_BASE, OWNER_ID);
    partition.save_signing_key(&key).unwrap();
    let (old_client_request_id, old_install_id) = hub.seed_pending_app_for_cancel_test(&key);
    let pending = PendingPairingRecord {
        client_request_id: old_client_request_id.clone(),
        attempt_id: uuid_n(301),
        intent: "initial".to_string(),
        install_id: None,
        expected_revision: None,
        previous_attempt_id: None,
        previous_client_request_id: None,
        data_epoch: DATA_EPOCH.to_string(),
        public_key_fingerprint: sha256_fingerprint(&key.public_key),
        public_key: key.public_key.clone(),
        hostname: HOSTNAME.to_string(),
    };
    partition.save_pending_pairing(&pending).unwrap();
    let (registry, fence) = registry_with_owner(&hub);
    let hooks = PairingHooks::default();
    let runtime = PairingRuntime::new(&partition, &registry, &hub, HOSTNAME, &hooks);
    let record = runtime
        .explicit_confirm_re_pair_for(&fence)
        .expect("explicit confirm should cancel and establish successor");
    assert_eq!(record.revision, 1);
    assert_ne!(record.install_id, old_install_id);
    assert_eq!(record.phase, "active");
    let paths: Vec<String> = hub
        .requests()
        .into_iter()
        .map(|r| format!("{} {}", r.method, r.path))
        .collect();
    let cancel_pos = paths
        .iter()
        .position(|p| p.ends_with("/challenges/cancel"))
        .expect("cancel request");
    let challenge_pos = paths
        .iter()
        .position(|p| p == "POST /api/v1/code/worker-devices/challenges")
        .expect("successor challenge");
    assert!(cancel_pos < challenge_pos);
    let cancel_body = hub
        .requests()
        .into_iter()
        .find(|r| r.path.ends_with("/challenges/cancel"))
        .and_then(|r| r.body)
        .unwrap();
    assert_eq!(cancel_body["clientRequestId"], old_client_request_id);
    let successor_challenge = hub.challenge_requests()[0].body.clone().unwrap();
    assert_eq!(
        successor_challenge["previousClientRequestId"],
        old_client_request_id
    );
    assert!(hub.devices().iter().all(|d| d.install_id != old_install_id));
    assert_eq!(hub.devices().len(), 1);
    assert!(partition.load_pending_pairing().unwrap().is_none());

    // 5.2 中枢回 404（无原申请记录）且数据代未变：不得自动开新号，返回待确认。
    let dir2 = TestDir::new("confirm-404");
    let hub2 = FakeHub::new();
    let partition2 = WorkerStorage::new(dir2.join("storage")).partition(HUB_BASE, OWNER_ID);
    let key2 = sample_signing_key();
    partition2.save_signing_key(&key2).unwrap();
    let pending2 = PendingPairingRecord {
        client_request_id: uuid_n(302),
        attempt_id: uuid_n(303),
        intent: "initial".to_string(),
        install_id: None,
        expected_revision: None,
        previous_attempt_id: None,
        previous_client_request_id: None,
        data_epoch: DATA_EPOCH.to_string(),
        public_key_fingerprint: sha256_fingerprint(&key2.public_key),
        public_key: key2.public_key.clone(),
        hostname: HOSTNAME.to_string(),
    };
    partition2.save_pending_pairing(&pending2).unwrap();
    let (registry2, fence2) = registry_with_owner(&hub2);
    let runtime2 = PairingRuntime::new(&partition2, &registry2, &hub2, HOSTNAME, &hooks);
    let failure = runtime2.explicit_confirm_re_pair_for(&fence2).err().expect("must fail");
    assert_eq!(failure.kind, PairingErrorKind::PairingPendingConfirm);
    assert!(hub2.challenge_requests().is_empty(), "must not open a new initial request on 404");
    assert!(hub2.devices().is_empty());
    assert_eq!(
        partition2.load_pending_pairing().unwrap().unwrap().client_request_id,
        pending2.client_request_id
    );
}

#[test]
fn verify_worker_session_rejects_family_web_and_mismatched_session_fields() {
    let hub = FakeHub::new();
    let snapshot = hub.owner_snapshot();
    assert!(verify_worker_session(&hub, &snapshot).is_ok());
    for (mode, expected) in [
        (AuthMode::Family, SessionVerifyFailure::NotOwner),
        (AuthMode::WebDevice, SessionVerifyFailure::NotOwner),
        (AuthMode::WrongEpoch, SessionVerifyFailure::SessionInvalid),
        (AuthMode::WrongSid, SessionVerifyFailure::SessionInvalid),
        (AuthMode::Unauthorized, SessionVerifyFailure::LoginExpired),
        (AuthMode::ServerError, SessionVerifyFailure::HubUnavailable),
    ] {
        hub.set_auth_mode(mode);
        assert_eq!(
            verify_worker_session(&hub, &snapshot).unwrap_err(),
            expected,
            "auth mode {mode:?}"
        );
    }
}

#[test]
fn supervisor_refuses_start_for_non_owner_or_unverified_hub_sessions() {
    for (mode, expected_state, expected_reason) in [
        (AuthMode::Family, "needs_owner", "owner_required"),
        (AuthMode::WebDevice, "needs_owner", "owner_required"),
        (AuthMode::WrongEpoch, "needs_owner", "session_mismatch"),
        (AuthMode::WrongSid, "needs_owner", "session_mismatch"),
        (AuthMode::Unauthorized, "needs_owner", "login_expired"),
        (AuthMode::ServerError, "offline", "hub_unavailable"),
    ] {
        let dir = TestDir::new("auth-gate");
        let hub = Arc::new(FakeHub::new());
        hub.set_auth_mode(mode);
        let control = write_worker_control(dir.path(), CONNECTION_ID, 1, "register");
        let supervisor = test_supervisor(
            dir.path(),
            Arc::clone(&hub),
            fixed_launch(dir.path(), &control),
            PairingHooks::default(),
            SupervisorHooks::default(),
            None,
            None,
        );
        let mut ui = ShellUi::new(supervisor);
        let envelope = ui.sync(&hub, "owner").expect("sync returns sanitized status");
        assert!(ui.wait_state(expected_state, Duration::from_secs(5)), "mode {mode:?} status={:?}", ui.supervisor.status());
        let status = ui.supervisor.status();
        assert_eq!(status.reason_code.as_deref(), Some(expected_reason), "mode {mode:?}");
        assert!(status.install_id.is_none());
        assert!(status.connection_id.is_none());
        assert!(status.last_confirmed_at.is_none());
        assert!(!dir.join("worker-state").join("starts.jsonl").exists());
        assert!(hub.challenge_requests().is_empty());
        assert!(hub.issue_requests().is_empty());
        assert!(hub.ticket_requests().is_empty());
        let serialized = serde_json::to_string(&envelope).unwrap();
        assert!(!serialized.contains(ACCESS_TOKEN));
        assert!(!serialized.contains("family"));
        assert!(!serialized.contains("displayName"));
        // 家人快照在本地即拒绝，不向中枢发任何请求。
        if mode == AuthMode::Family {
            let local_dir = TestDir::new("auth-local-family");
            let local_hub = Arc::new(FakeHub::new());
            let control = write_worker_control(local_dir.path(), CONNECTION_ID, 1, "register");
            let supervisor = test_supervisor(
                local_dir.path(),
                Arc::clone(&local_hub),
                fixed_launch(local_dir.path(), &control),
                PairingHooks::default(),
                SupervisorHooks::default(),
                None,
                None,
            );
            let mut ui = ShellUi::new(supervisor);
            let envelope = ui.sync(&local_hub, "family").unwrap();
            assert_eq!(envelope.status.state, "needs_owner");
            assert_eq!(envelope.status.reason_code.as_deref(), Some("owner_required"));
            assert!(envelope.status.install_id.is_none());
            assert!(local_hub.requests().is_empty(), "family snapshot rejected locally");
        }
    }
}

#[test]
fn supervisor_sync_renewal_and_stale_window_handles() {
    let dir = TestDir::new("renewal");
    let hub = Arc::new(FakeHub::new());
    let control = write_worker_control(dir.path(), CONNECTION_ID, 1, "register");
    let supervisor = test_supervisor(
        dir.path(),
        Arc::clone(&hub),
        fixed_launch(dir.path(), &control),
        PairingHooks::default(),
        SupervisorHooks::default(),
        None,
        None,
    );
    let mut ui = ShellUi::new(supervisor.clone());
    let first = ui.sync(&hub, "owner").unwrap();
    assert!(ui.wait_state("online", Duration::from_secs(8)));
    assert_eq!(hub.tickets().len(), 1);
    assert_eq!(read_jsonl(&dir.join("worker-state").join("starts.jsonl")).len(), 1);
    let generation = ui.supervisor.status().generation;
    let old_token = ui.bridge.clone().unwrap();
    // 1) 同窗口续期：只更新 token 并重新核验 /auth/me，不重启 Worker、不换安装号。
    let renewal = ui.sync(&hub, "owner").unwrap();
    assert_eq!(renewal.status.state, "online");
    assert_eq!(renewal.status.generation, generation);
    assert_eq!(renewal.bridge_handle, first.bridge_handle);
    assert!(renewal.bridge_sequence > first.bridge_sequence);
    assert_eq!(hub.tickets().len(), 1);
    assert_eq!(read_jsonl(&dir.join("worker-state").join("starts.jsonl")).len(), 1);
    assert_eq!(
        hub.requests()
            .iter()
            .filter(|r| r.method == "GET" && r.path == "/api/v1/auth/me")
            .count(),
        2
    );
    // 2) 过期/重放/跳号/缺少窗口句柄的命令一律拒绝。
    assert!(supervisor
        .get_worker_runtime_status(Some(old_token.clone()))
        .is_err());
    assert!(supervisor.get_worker_runtime_status(None).is_err());
    assert!(supervisor
        .get_worker_runtime_status(Some(BridgeToken {
            handle: first.bridge_handle.clone(),
            sequence: first.bridge_sequence + 7,
        }))
        .is_err());
    assert!(supervisor
        .restart_worker_runtime(Some(old_token.clone()))
        .is_err());
    assert!(supervisor.confirm_worker_pairing(Some(old_token)).is_err());
    assert!(ui.supervisor.status().state == "online");
    // 3) 第二个窗口握手后旧窗口全部调用失效；重复 sync 仍为同主体续期，不重复启动 Worker。
    let mut second_window = ShellUi::new(supervisor.clone());
    let second = second_window.sync(&hub, "owner").unwrap();
    assert_ne!(second.bridge_handle, first.bridge_handle);
    assert!(ui.status().is_err(), "old window token must be invalidated by new handshake");
    assert!(second_window.status().is_ok());
    let status_after = second_window.status().unwrap();
    assert_eq!(status_after.status.state, "online");
    assert_eq!(read_jsonl(&dir.join("worker-state").join("starts.jsonl")).len(), 1);
    assert_eq!(hub.tickets().len(), 1);
    second_window.supervisor.shutdown();
}

// ---------------------------------------------------------------------------
// 5. 切代挂起：配对写入/请求/签发回执/启动/注册确认/票据写入的晚到结果零写入
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug)]
enum BlockPoint {
    CommitPending,
    RequestChallenge,
    RequestIssue,
    CommitCredential,
}

fn run_pairing_block_case(point: BlockPoint) {
    let dir = TestDir::new("pairing-fence");
    let hub = Arc::new(FakeHub::new());
    let partition = WorkerStorage::new(dir.join("storage")).partition(HUB_BASE, OWNER_ID);
    let (registry, fence) = registry_with_owner(&hub);
    let registry = Arc::new(registry);
    let gate = Gate::new();
    let commit_gate = Arc::clone(&gate);
    let request_gate = Arc::clone(&gate);
    gate.arm();
    let hub_thread = Arc::clone(&hub);
    let registry_thread = Arc::clone(&registry);
    let partition_thread = partition.clone();
    let fence_thread = fence.clone();
    let handle = thread::spawn(move || {
        let hooks = PairingHooks {
            before_commit: Some(Arc::new(move |phase| {
                let target = match point {
                    BlockPoint::CommitPending => phase == "save-pending",
                    BlockPoint::CommitCredential => phase == "save-credential",
                    _ => false,
                };
                if target {
                    commit_gate.enter_if_armed();
                }
            })),
            before_request: Some(Arc::new(move |phase| {
                let target = match point {
                    BlockPoint::RequestChallenge => phase == "challenge-request",
                    BlockPoint::RequestIssue => phase == "issue-request",
                    _ => false,
                };
                if target {
                    request_gate.enter_if_armed();
                }
            })),
        };
        let runtime = PairingRuntime::new(
            &partition_thread,
            registry_thread.as_ref(),
            hub_thread.as_ref(),
            HOSTNAME,
            &hooks,
        );
        match runtime.ensure_ready_for(&fence_thread) {
            Ok(record) => format!("ok:{}", record.revision),
            Err(error) => format!("{:?}", error.kind),
        }
    });
    assert!(
        gate.wait_entered(Duration::from_secs(5)),
        "gate not reached at {point:?}"
    );
    // 挂起期间切换代际（模拟登出/换号/切服）；新主体使用另一分区。
    registry.with_write(|st| {
        st.generation = st.generation.saturating_add(1);
        st.session = None;
    });
    gate.release();
    let outcome = handle.join().expect("pairing thread");
    assert_eq!(outcome, "Superseded", "blocked point {point:?}");

    let other_dir = WorkerStorage::new(dir.join("storage"))
        .partition(HUB_BASE, OTHER_OWNER_ID)
        .dir()
        .to_path_buf();
    assert!(!other_dir.exists(), "new owner's partition must receive zero writes");
    match point {
        BlockPoint::CommitPending => {
            assert!(hub.requests().is_empty(), "no HTTP before pending persisted");
            assert!(partition.load_pending_pairing().unwrap().is_none());
            assert!(partition.load_credential().unwrap().is_none());
            assert!(partition.load_signing_key().unwrap().is_some(), "earlier key save allowed");
        }
        BlockPoint::RequestChallenge => {
            assert!(hub.requests().is_empty(), "challenge request must be abandoned after switch");
            assert!(partition.load_pending_pairing().unwrap().is_some());
            assert!(partition.load_credential().unwrap().is_none());
        }
        BlockPoint::RequestIssue => {
            assert_eq!(hub.challenge_requests().len(), 1);
            assert!(hub.issue_requests().is_empty(), "issue request must not be sent after switch");
            let pending = partition.load_pending_pairing().unwrap().unwrap();
            assert!(pending.install_id.is_some(), "installId saved before issue");
            assert!(partition.load_credential().unwrap().is_none());
        }
        BlockPoint::CommitCredential => {
            assert_eq!(hub.challenge_requests().len(), 1);
            assert_eq!(hub.issue_requests().len(), 1, "server issued before response");
            assert_eq!(hub.devices().len(), 1);
            assert!(
                partition.load_credential().unwrap().is_none(),
                "late issue receipt must not write credential after switch"
            );
            assert!(
                partition.load_identity_marker().unwrap().is_none(),
                "identity marker and credential persist atomically behind fence"
            );
            assert!(partition.load_pending_pairing().unwrap().is_some());
        }
    }
}

#[test]
fn pairing_late_writes_and_requests_are_discarded_after_generation_switch() {
    run_pairing_block_case(BlockPoint::CommitPending);
    run_pairing_block_case(BlockPoint::RequestChallenge);
    run_pairing_block_case(BlockPoint::RequestIssue);
    run_pairing_block_case(BlockPoint::CommitCredential);
}

// ---------------------------------------------------------------------------
// 6. Windows Job：挂起创建、先分配后恢复、只回收托管进程树、独立进程不受影响
// ---------------------------------------------------------------------------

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

fn node_env() -> Vec<(String, String)> {
    let allowed = [
        "PATH",
        "SYSTEMROOT",
        "WINDIR",
        "PATHEXT",
        "COMSPEC",
        "TEMP",
        "TMP",
        "USERPROFILE",
        "HOMEDRIVE",
        "HOMEPATH",
        "APPDATA",
        "LOCALAPPDATA",
        "PROGRAMDATA",
        "PROGRAMFILES",
        "PROGRAMFILES(X86)",
        "COMMONPROGRAMFILES",
        "COMMONPROGRAMFILES(X86)",
        "SYSTEMDRIVE",
        "NUMBER_OF_PROCESSORS",
        "PROCESSOR_ARCHITECTURE",
        "OS",
        "COMPUTERNAME",
        "USERNAME",
    ];
    std::env::vars()
        .filter(|(key, _)| allowed.iter().any(|name| name.eq_ignore_ascii_case(key)))
        .collect()
}

fn write_job_child_script(dir: &Path) -> PathBuf {
    let script = dir.join("job_child.cjs");
    write_text(
        &script,
        r#"'use strict';
const fs = require('fs');
const { spawn } = require('child_process');
const marker = process.argv[2];
const pidsFile = process.argv[3];
fs.writeFileSync(marker, 'started');
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 500)'], { stdio: 'ignore' });
fs.appendFileSync(pidsFile, JSON.stringify({ parent: process.pid, child: child.pid }) + '\n');
setInterval(() => {}, 500);
"#,
    );
    script
}

#[test]
fn windows_job_suspends_assigns_and_reaps_only_managed_tree() {
    let dir = TestDir::new("job");
    let script = write_job_child_script(dir.path());
    let marker = dir.join("marker.txt");
    let pids_file = dir.join("pids.jsonl");
    let spec = SpawnSpec {
        executable: node_executable(),
        args: vec![
            script.to_string_lossy().into_owned(),
            marker.to_string_lossy().into_owned(),
            pids_file.to_string_lossy().into_owned(),
        ],
        env: node_env(),
        current_dir: Some(dir.path().to_path_buf()),
    };
    let job = JobObject::new().expect("create job");
    assert!(!job.is_handle_inheritable().expect("query job handle inheritance"));
    assert_eq!(job.active_processes().unwrap(), 0);

    let mut suspended = SuspendedProcess::spawn(&spec).expect("spawn suspended");
    let suspended_pid = suspended.pid();
    thread::sleep(Duration::from_millis(350));
    assert!(!marker.exists(), "suspended process must not run before resume");
    assert!(suspended.is_running().unwrap(), "suspended process is still alive");
    assert_eq!(job.active_processes().unwrap(), 0, "not assigned yet");
    suspended.assign_to(&job).expect("assign suspended process to job");
    assert!(!marker.exists(), "assignment alone must not resume execution");
    let managed = suspended.resume(job).expect("resume after assignment");
    assert!(wait_until(Duration::from_secs(5), || {
        marker.exists() && !read_jsonl(&pids_file).is_empty()
    }));
    let pids = read_jsonl(&pids_file)[0].clone();
    let parent_pid = pids["parent"].as_u64().unwrap() as u32;
    let child_pid = pids["child"].as_u64().unwrap() as u32;
    assert_eq!(parent_pid, suspended_pid);
    assert!(process_alive(parent_pid));
    assert!(process_alive(child_pid));
    assert!(wait_until(Duration::from_secs(3), || {
        managed.active_processes().map(|n| n >= 2).unwrap_or(false)
    }));

    // 独立 CLI 风格进程：不进入本产品 Job，Job 终止时不得受影响。
    let mut independent = std::process::Command::new(node_executable())
        .args(["-e", "setInterval(() => {}, 500)"])
        .env_clear()
        .envs(node_env())
        .spawn()
        .expect("spawn independent node");
    let independent_pid = independent.id();
    assert!(process_alive(independent_pid));

    // 未分配进 Job 就恢复必须被拒绝并终止未运行子进程。
    let bad = SuspendedProcess::spawn(&spec).expect("second suspended");
    let bad_pid = bad.pid();
    let rejected = bad.resume(JobObject::new().expect("second job"));
    assert!(rejected.is_err(), "resume without assignment must fail");
    assert!(wait_until(Duration::from_secs(3), || !process_alive(bad_pid)));

    // 终止单一 Job：托管父进程、后代进程数归零，独立进程仍存活。
    assert!(managed.terminate_and_wait(Duration::from_secs(5)));
    assert!(managed.wait_for_exit(Duration::from_secs(5)));
    assert_eq!(managed.active_processes().unwrap(), 0);
    assert!(wait_until(Duration::from_secs(3), || {
        !process_alive(parent_pid) && !process_alive(child_pid)
    }));
    assert!(
        process_alive(independent_pid),
        "independent CLI-like process must survive desktop Job termination"
    );
    let _ = independent.kill();
    let _ = independent.wait();
}

// ---------------------------------------------------------------------------
// 7. 私有管道协议：只回传一次性短票/脱敏错误，严格字段集合与长度限制
// ---------------------------------------------------------------------------

struct RecordingPipeHandler {
    req_ok: String,
    req_deny: String,
    req_err: String,
    events: Arc<Mutex<Vec<String>>>,
    registered: Mutex<Vec<RegisteredPayload>>,
    unregistered: AtomicU64,
    violations: Mutex<Vec<String>>,
    closed: AtomicBool,
}

impl PipeEventHandler for RecordingPipeHandler {
    fn on_ticket_request(&self, request_id: &str) -> Result<String, String> {
        self.events
            .lock()
            .unwrap()
            .push(format!("request:{request_id}"));
        if request_id == self.req_ok {
            Ok("T".repeat(43))
        } else if request_id == self.req_deny {
            Ok("S".repeat(43))
        } else if request_id == self.req_err {
            Err("错误\u{0007}\n含控制".to_string())
        } else {
            Err("未知请求".to_string())
        }
    }

    fn confirm_ticket_writable(&self, request_id: &str) -> bool {
        self.events
            .lock()
            .unwrap()
            .push(format!("confirm:{request_id}"));
        request_id != self.req_deny
    }

    fn on_registered(&self, payload: RegisteredPayload) {
        self.registered.lock().unwrap().push(payload);
    }

    fn on_unregistered(&self) {
        self.unregistered.fetch_add(1, Ordering::SeqCst);
    }

    fn on_protocol_violation(&self, reason: &str) {
        self.violations.lock().unwrap().push(reason.to_string());
    }

    fn on_channel_closed(&self) {
        self.closed.store(true, Ordering::SeqCst);
    }
}

#[test]
fn private_pipe_protocol_only_returns_single_line_ticket_or_sanitized_error() {
    let dir = TestDir::new("pipe");
    let u1 = uuid_n(401);
    let u2 = uuid_n(402);
    let u3 = uuid_n(403);
    let install_id = uuid_n(404);
    let node_id = WORKER_NODE_ID.to_string();
    let connection_id = CONNECTION_ID.to_string();
    let request = |id: &str| format!("{{\"type\":\"ticket.request\",\"requestId\":\"{id}\"}}\n");
    let payload = RegisteredPayload {
        install_id: install_id.clone(),
        worker_node_id: node_id.clone(),
        revision: 1,
        connection_id: connection_id.clone(),
    };
    let valid_registered = format!(
        "{}\n",
        json!({"type":"worker.registered","payload":{
            "installId": install_id,
            "workerNodeId": node_id,
            "revision": 1,
            "connectionId": connection_id
        }})
    );
    let invalid_registered_revision = format!(
        "{}\n",
        json!({"type":"worker.registered","payload":{
            "installId": install_id,
            "workerNodeId": node_id,
            "revision": 0,
            "connectionId": connection_id
        }})
    );
    let extra_field_registered = format!(
        "{}\n",
        json!({"type":"worker.registered","payload":{
            "installId": install_id,
            "workerNodeId": node_id,
            "revision": 1,
            "connectionId": connection_id,
            "extra": true
        }})
    );
    let oversized = format!(
        "{{\"type\":\"ticket.request\",\"requestId\":\"{}\"}}\n",
        "a".repeat(17_000)
    );
    let input_text = format!(
        "{}{}{}{}{}{}{}{}{}{}",
        request(&u1),
        "not-json\n",
        request(&u2),
        "{\"type\":\"ticket.request\",\"requestId\":\"bad\"}\n",
        invalid_registered_revision,
        valid_registered,
        "{\"type\":\"worker.unregistered\"}\n",
        request(&u3),
        oversized,
        extra_field_registered,
    );
    let input_path = dir.join("pipe_in.txt");
    let output_path = dir.join("pipe_out.txt");
    write_text(&input_path, &input_text);
    let reader = fs::File::open(&input_path).expect("open input fixture");
    let writer_file = fs::File::create(&output_path).expect("create output fixture");
    let events = Arc::new(Mutex::new(Vec::new()));
    let handler = Arc::new(RecordingPipeHandler {
        req_ok: u1.clone(),
        req_deny: u2.clone(),
        req_err: u3.clone(),
        events: Arc::clone(&events),
        registered: Mutex::new(Vec::new()),
        unregistered: AtomicU64::new(0),
        violations: Mutex::new(Vec::new()),
        closed: AtomicBool::new(false),
    });
    let join = spawn_pipe_reader(
        reader,
        Arc::new(PipeWriter::new(writer_file)),
        handler.clone() as Arc<dyn PipeEventHandler>,
    );
    join.join().expect("reader thread");
    assert!(handler.closed.load(Ordering::SeqCst));
    assert_eq!(handler.unregistered.load(Ordering::SeqCst), 1);
    assert_eq!(*handler.registered.lock().unwrap(), vec![payload]);
    assert!(
        handler.violations.lock().unwrap().len() >= 5,
        "violations={:?}",
        handler.violations.lock().unwrap()
    );
    let out_text = read_to_string(&output_path);
    assert!(
        out_text.matches(&"T".repeat(43)).count() == 1,
        "only the first request may receive a ticket"
    );
    assert!(
        !out_text.contains(&"S".repeat(43)),
        "ticket must not be delivered after writable fence fails"
    );
    assert!(
        !out_text.contains("not-json") && !out_text.contains(&"a".repeat(17_000)),
        "echo of raw input must not happen"
    );
    let lines: Vec<Value> = out_text
        .lines()
        .filter(|l| !l.trim().is_empty())
        .map(|line| serde_json::from_str(line).expect("valid response line"))
        .collect();
    assert_eq!(lines.len(), 3);
    assert_eq!(lines[0].as_object().unwrap().len(), 3);
    assert_eq!(lines[0]["type"], "ticket.response");
    assert_eq!(lines[0]["requestId"], u1);
    assert_eq!(lines[0]["ticket"], "T".repeat(43));
    assert_eq!(lines[1]["type"], "ticket.error");
    assert_eq!(lines[1]["requestId"], u2);
    assert_eq!(lines[1]["error"], "会话已切换，请重试");
    assert!(lines[1].get("ticket").is_none());
    assert_eq!(lines[2]["type"], "ticket.error");
    assert_eq!(lines[2]["requestId"], u3);
    assert_eq!(lines[2]["error"], "错误含控制");
    let events_snapshot = events.lock().unwrap().clone();
    assert!(events_snapshot.contains(&format!("confirm:{u1}")));
    assert!(events_snapshot.contains(&format!("confirm:{u2}")));
    assert!(!events_snapshot.contains(&format!("confirm:{u3}")));

    // 直接契约校验：响应仅允许 43 位短票；错误文本去控制字符并截断。
    assert!(encode_ticket_response("not-uuid", &"T".repeat(43)).is_err());
    assert!(encode_ticket_response(&u1, "short").is_err());
    assert_eq!(
        parse_worker_line(&format!(
            "{{\"type\":\"ticket.request\",\"requestId\":\"{u1}\",\"extra\":1}}"
        ))
        .unwrap_err(),
        PipeError::InvalidFields("keys")
    );
    let long_error = encode_ticket_error(&u1, &format!("line1\nline2\r{}", "x".repeat(500)));
    assert_eq!(long_error.lines().count(), 1);
    let parsed: Value = serde_json::from_str(long_error.trim()).unwrap();
    let text = parsed["error"].as_str().unwrap();
    assert!(!text.contains('\n') && !text.contains('\r'));
    assert!(text.chars().count() <= 200);
}

// ---------------------------------------------------------------------------
// 8. WinHTTP 传输：不跟随跨源重定向、仅向所选中枢发送凭据头
// ---------------------------------------------------------------------------

#[test]
fn winhttp_transport_does_not_follow_redirects_and_sends_auth_header() {
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use worker_pairing::HttpTimeouts;

    let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
    let port = listener.local_addr().unwrap().port();
    let server = thread::spawn(move || {
        let mut seen_requests = Vec::new();
        for _ in 0..2 {
            let (mut stream, _) = listener.accept().expect("accept loopback");
            let _ = stream.set_read_timeout(Some(Duration::from_secs(3)));
            let mut data = Vec::new();
            let mut chunk = [0u8; 2048];
            loop {
                match stream.read(&mut chunk) {
                    Ok(0) => break,
                    Ok(n) => {
                        data.extend_from_slice(&chunk[..n]);
                        if data.windows(4).any(|window| window == b"\r\n\r\n") {
                            break;
                        }
                    }
                    Err(_) => break,
                }
            }
            let text = String::from_utf8_lossy(&data).into_owned();
            let first_line = text.lines().next().unwrap_or("").to_string();
            seen_requests.push(text);
            if first_line.contains("/start ") {
                let _ = stream.write_all(
                    b"HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1/redirected\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                );
            } else {
                let body = b"{\"ok\":true}";
                let head = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                let _ = stream.write_all(head.as_bytes());
                let _ = stream.write_all(body);
            }
            let _ = stream.flush();
        }
        seen_requests.join("\n---\n")
    });
    let transport = worker_pairing::WinHttpTransport::with_timeouts(HttpTimeouts {
        resolve_ms: 2_000,
        connect_ms: 2_000,
        send_ms: 2_000,
        receive_ms: 2_000,
    });
    let redirect_request = HttpRequest {
        method: "GET",
        url: format!("http://127.0.0.1:{port}/start"),
        headers: vec![("Authorization".to_string(), "Bearer loopback-fixture".to_string())],
        body: None,
    };
    let first = transport.send(&redirect_request).expect("first loopback response");
    assert_eq!(first.status, 302, "redirect response must be returned as-is, not followed");
    let ok_request = HttpRequest {
        method: "GET",
        url: format!("http://127.0.0.1:{port}/ok"),
        headers: vec![("Authorization".to_string(), "Bearer loopback-fixture".to_string())],
        body: None,
    };
    let second = transport.send(&ok_request).expect("second loopback response");
    assert_eq!(second.status, 200);
    assert_eq!(String::from_utf8_lossy(&second.body), "{\"ok\":true}");
    let seen = server.join().expect("server thread");
    assert!(seen.contains("GET /start HTTP"), "seen={seen}");
    assert!(seen.contains("GET /ok HTTP"), "seen={seen}");
    assert!(!seen.contains("/redirected"), "redirect target must never be contacted");
    assert!(seen.to_ascii_lowercase().contains("authorization: bearer loopback-fixture"));
}

// ---------------------------------------------------------------------------
// 9. 壳级切代挂起：建进程 / 注册确认 / 票据写入提交点复核
// ---------------------------------------------------------------------------

fn preseed_active_partition(dir: &Path, hub: &FakeHub, secret: &str) -> (PartitionStorage, String) {
    let key = sample_signing_key();
    let install_id = hub.seed_active_device(&key.public_key, secret, 1);
    let partition = WorkerStorage::new(dir.join("storage")).partition(HUB_BASE, OWNER_ID);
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
        .save_credential(&sample_credential(&install_id, 1, secret))
        .unwrap();
    (partition, install_id)
}

#[test]
fn supervisor_before_spawn_switch_prevents_process_creation() {
    let dir = TestDir::new("spawn-fence");
    let hub = Arc::new(FakeHub::new());
    let (_, _install_id) = preseed_active_partition(dir.path(), &hub, &fixture_43('s', 5001));
    let gate = Gate::new();
    let hook_gate = Arc::clone(&gate);
    let supervisor_hooks = SupervisorHooks {
        before_spawn: Some(Arc::new(move |phase| {
            if phase == "before-spawn" {
                hook_gate.enter_if_armed();
            }
        })),
        ..Default::default()
    };
    let control = write_worker_control(dir.path(), CONNECTION_ID, 1, "register");
    gate.arm();
    let supervisor = test_supervisor(
        dir.path(),
        Arc::clone(&hub),
        fixed_launch(dir.path(), &control),
        PairingHooks::default(),
        supervisor_hooks,
        None,
        None,
    );
    let mut ui = ShellUi::new(supervisor);
    let envelope = ui.sync(&hub, "owner").unwrap();
    assert!(gate.wait_entered(Duration::from_secs(5)), "must pause before spawn");
    let old_generation = envelope.status.generation;
    let invalidation = ui.invalidate().expect("invalidate while spawn blocked");
    assert_eq!(invalidation.status.state, "needs_owner");
    assert!(invalidation.status.generation > old_generation);
    gate.release();
    thread::sleep(Duration::from_millis(250));
    assert!(
        !dir.join("worker-state").join("starts.jsonl").exists(),
        "no process may be spawned after generation switch"
    );
    assert_eq!(ui.supervisor.active_hosted_processes(), Some(0));
    assert!(hub.ticket_requests().is_empty());
    assert_eq!(ui.supervisor.status().state, "needs_owner");
}

#[test]
fn supervisor_register_commit_after_switch_never_marks_online() {
    let dir = TestDir::new("register-fence");
    let hub = Arc::new(FakeHub::new());
    preseed_active_partition(dir.path(), &hub, &fixture_43('s', 5002));
    let gate = Gate::new();
    let hook_gate = Arc::clone(&gate);
    let statuses = Arc::new(Mutex::new(Vec::new()));
    let supervisor_hooks = SupervisorHooks {
        before_register_commit: Some(Arc::new(move |phase| {
            if phase == "before-register-commit" {
                hook_gate.enter_if_armed();
            }
        })),
        ..Default::default()
    };
    let control = write_worker_control(dir.path(), CONNECTION_ID, 1, "register");
    gate.arm();
    let supervisor = test_supervisor(
        dir.path(),
        Arc::clone(&hub),
        fixed_launch(dir.path(), &control),
        PairingHooks::default(),
        supervisor_hooks,
        None,
        Some(Arc::clone(&statuses)),
    );
    let mut ui = ShellUi::new(supervisor);
    ui.sync(&hub, "owner").unwrap();
    assert!(gate.wait_entered(Duration::from_secs(8)), "must pause before register commit");
    assert_eq!(hub.tickets().len(), 1);
    assert_eq!(ui.supervisor.status().state, "connecting");
    let invalidation = ui.invalidate().unwrap();
    assert_eq!(invalidation.status.state, "needs_owner");
    assert_eq!(ui.supervisor.active_hosted_processes(), Some(0));
    gate.release();
    thread::sleep(Duration::from_millis(300));
    assert_eq!(ui.supervisor.status().state, "needs_owner");
    assert_eq!(
        ui.supervisor.status().reason_code.as_deref(),
        Some("login_required")
    );
    assert!(
        statuses.lock().unwrap().iter().all(|s| s.state != "online"),
        "late register receipt must not publish online for switched generation"
    );
}

#[test]
fn supervisor_ticket_commit_after_switch_never_delivers_ticket() {
    let dir = TestDir::new("ticket-fence");
    let hub = Arc::new(FakeHub::new());
    preseed_active_partition(dir.path(), &hub, &fixture_43('s', 5003));
    let gate = Gate::new();
    let hook_gate = Arc::clone(&gate);
    let statuses = Arc::new(Mutex::new(Vec::new()));
    let supervisor_hooks = SupervisorHooks {
        before_ticket_write: Some(Arc::new(move |phase| {
            if phase == "before-ticket-write" {
                hook_gate.enter_if_armed();
            }
        })),
        ..Default::default()
    };
    let control = write_worker_control(dir.path(), CONNECTION_ID, 1, "register");
    gate.arm();
    let supervisor = test_supervisor(
        dir.path(),
        Arc::clone(&hub),
        fixed_launch(dir.path(), &control),
        PairingHooks::default(),
        supervisor_hooks,
        None,
        Some(Arc::clone(&statuses)),
    );
    let mut ui = ShellUi::new(supervisor);
    ui.sync(&hub, "owner").unwrap();
    assert!(gate.wait_entered(Duration::from_secs(8)), "must pause before ticket write");
    assert_eq!(hub.tickets().len(), 1, "ticket issued by hub before commit");
    assert_eq!(ui.supervisor.status().state, "connecting");
    let events_path = dir.join("worker-state").join("events.jsonl");
    assert!(!read_jsonl(&events_path).iter().any(|e| e["event"] == "ticket"));
    let invalidation = ui.invalidate().unwrap();
    assert_eq!(invalidation.status.state, "needs_owner");
    assert_eq!(ui.supervisor.active_hosted_processes(), Some(0));
    gate.release();
    thread::sleep(Duration::from_millis(350));
    let events = read_jsonl(&events_path);
    assert!(
        !events.iter().any(|e| e["event"] == "ticket"),
        "late ticket must never reach the worker after generation switch"
    );
    assert_eq!(ui.supervisor.status().state, "needs_owner");
    assert!(statuses.lock().unwrap().iter().all(|s| s.state != "online"));
    assert_eq!(hub.tickets().len(), 1);
}

// ---------------------------------------------------------------------------
// 10. 端到端生命周期：在线、续期、CAS 重启收敛、家人清场、恢复、撤销与显式重配
// ---------------------------------------------------------------------------

#[test]
fn supervisor_lifecycle_online_restart_converge_family_and_revocation() {
    struct EnvGuard {
        saved: Vec<(String, Option<String>)>,
    }
    impl EnvGuard {
        fn set(vars: &[(&str, &str)]) -> Self {
            let mut saved = Vec::new();
            for (key, value) in vars {
                saved.push(((*key).to_string(), std::env::var(key).ok()));
                std::env::set_var(key, value);
            }
            Self { saved }
        }
    }
    impl Drop for EnvGuard {
        fn drop(&mut self) {
            for (key, value) in &self.saved {
                match value {
                    Some(original) => std::env::set_var(key, original),
                    None => std::env::remove_var(key),
                }
            }
        }
    }
    let _env_guard = EnvGuard::set(&[
        ("NBOT_WORKER_TOKEN", "cli-parent-legacy-token"),
        ("WORKER_TOKEN", "cli-parent-legacy-token-2"),
        ("NBOT_AUTHORIZED_DIRS", "C:\\secret-parent-dir"),
        ("NBOT_S3_FORBIDDEN_ENV", "forbidden-parent-value"),
    ]);

    let dir = TestDir::new("lifecycle");
    let hub = Arc::new(FakeHub::new());
    let gate = Gate::new();
    let hook_gate = Arc::clone(&gate);
    let statuses = Arc::new(Mutex::new(Vec::new()));
    let supervisor_hooks = SupervisorHooks {
        before_spawn: Some(Arc::new(move |phase| {
            if phase == "before-spawn" {
                hook_gate.enter_if_armed();
            }
        })),
        ..Default::default()
    };
    let control = write_worker_control(dir.path(), CONNECTION_ID, 1, "register");
    let supervisor = test_supervisor(
        dir.path(),
        Arc::clone(&hub),
        fixed_launch(dir.path(), &control),
        PairingHooks::default(),
        supervisor_hooks,
        None,
        Some(Arc::clone(&statuses)),
    );
    let mut ui = ShellUi::new(supervisor);

    // 10.1 初始同步并上线
    let first = ui.sync(&hub, "owner").unwrap();
    assert!(ui.wait_state("online", Duration::from_secs(10)), "initial online: {:?}", ui.supervisor.status());
    let online = ui.supervisor.status();
    assert_eq!(online.state, "online");
    assert_eq!(online.reason_code, None);
    let device = hub.devices()[0].clone();
    assert_eq!(online.install_id.as_deref(), Some(device.install_id.as_str()));
    assert_eq!(online.connection_id.as_deref(), Some(CONNECTION_ID));
    assert!(online.last_confirmed_at.as_deref().map(|v| v.ends_with('Z')).unwrap_or(false));
    assert_eq!(device.phase, "active");
    assert_eq!(device.revision, 1);
    let tickets = hub.tickets();
    assert_eq!(tickets.len(), 1);
    assert_eq!(tickets[0].connection_id, CONNECTION_ID);
    assert_eq!(tickets[0].revision, 1);
    assert_eq!(hub.verified_proofs(), 1);
    assert!(!first.bridge_handle.is_empty());

    // 10.2 子进程环境与传入数据：私有短票只在管道；环境无 CLI 令牌/长凭证/父进程测试变量。
    let starts_path = dir.join("worker-state").join("starts.jsonl");
    let starts = read_jsonl(&starts_path);
    assert_eq!(starts.len(), 1);
    let start0 = &starts[0];
    assert_eq!(start0["NBOT_WORKER_AUTH_MODE"], "device-ticket");
    assert_eq!(start0["NBOT_HUB_WS_URL"], "wss://hub.example.test/ws/worker");
    assert_eq!(start0["NBOT_WORKER_INSTALL_ID"], device.install_id);
    assert_eq!(start0["NBOT_NODE_KEY"], "desktop-fixture");
    assert!(start0["NBOT_HOME"].as_str().unwrap().ends_with("worker-home"));
    assert_eq!(start0["hasWorkerToken"], false);
    assert_eq!(start0["hasAuthorizedDirs"], false);
    assert_eq!(start0["hasNodeOptions"], false);
    assert_eq!(start0["hasTestForbidden"], false);
    let nbot_keys: Vec<String> = start0["keys"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|v| v.as_str())
        .filter(|k| k.starts_with("NBOT_"))
        .map(str::to_string)
        .collect();
    let mut expected_keys = vec![
        "NBOT_HOME".to_string(),
        "NBOT_HUB_WS_URL".to_string(),
        "NBOT_NODE_KEY".to_string(),
        "NBOT_WORKER_AUTH_MODE".to_string(),
        "NBOT_WORKER_INSTALL_ID".to_string(),
    ];
    expected_keys.sort();
    assert_eq!(nbot_keys, expected_keys);
    let argv_text = start0["argv"].to_string();
    assert!(!argv_text.contains(&device.credential));
    assert!(!argv_text.contains(ACCESS_TOKEN));
    assert!(!argv_text.contains(&tickets[0].ticket));
    let events_path = dir.join("worker-state").join("events.jsonl");
    let events = read_jsonl(&events_path);
    let ticket_events: Vec<&Value> = events.iter().filter(|e| e["event"] == "ticket").collect();
    assert_eq!(ticket_events.len(), 1);
    assert_eq!(ticket_events[0]["len"], 43);
    assert_eq!(ticket_events[0]["pattern"], true);
    assert!(events.iter().any(|e| e["event"] == "registered_sent"));
    let envelope_json = serde_json::to_string(&first).unwrap();
    assert!(!envelope_json.contains(ACCESS_TOKEN));
    assert!(!envelope_json.contains(&device.credential));
    assert!(!envelope_json.contains(&tickets[0].ticket));
    assert!(!envelope_json.contains("accessToken"));
    assert!(!envelope_json.contains("credential"));
    assert!(!envelope_json.contains("ticket"));

    // 10.3 同窗口续期与重复状态查询：不重启 Worker
    let renewal = ui.sync(&hub, "owner").unwrap();
    assert_eq!(renewal.status.state, "online");
    assert_eq!(renewal.status.generation, online.generation);
    assert_eq!(read_jsonl(&starts_path).len(), 1);
    assert_eq!(hub.tickets().len(), 1);

    // 10.4 CAS 重复重启：挂起第一次重启的建进程提交点，第二次重启收敛到进行中的启动。
    let old_pid = ui.supervisor.worker_pid().expect("worker pid");
    assert!(process_alive(old_pid));
    gate.arm();
    let first_restart = ui.restart().unwrap();
    assert_eq!(first_restart.status.state, "connecting");
    assert!(gate.wait_entered(Duration::from_secs(6)), "restart should pause before spawn");
    let converged = ui.restart().expect("concurrent restart converges");
    assert_eq!(converged.status.state, "connecting");
    assert!(hub.tickets().len() <= 2);
    gate.release();
    assert!(wait_until(Duration::from_secs(10), || {
        ui.supervisor.status().state == "online" && hub.tickets().len() == 2
    }), "restarted worker should register once; status={:?}", ui.supervisor.status());
    assert_eq!(read_jsonl(&starts_path).len(), 2, "duplicate restart must not double-spawn");
    let tickets = hub.tickets();
    let new_pid = ui.supervisor.worker_pid().expect("new worker pid");
    assert_ne!(new_pid, old_pid);
    assert!(!process_alive(old_pid), "old worker must be reaped");
    assert!(process_alive(new_pid));
    let online_after_restart = ui.supervisor.status();
    assert_eq!(online_after_restart.generation, online.generation);
    assert_eq!(online_after_restart.connection_id.as_deref(), Some(CONNECTION_ID));
    assert_eq!(tickets[1].revision, 1);

    // 10.5 家人登录：同步清场、停止托管进程、返回通俗脱敏原因
    let family = ui.sync(&hub, "family").unwrap();
    assert_eq!(family.status.state, "needs_owner");
    assert_eq!(family.status.reason_code.as_deref(), Some("owner_required"));
    assert!(family.status.install_id.is_none());
    assert!(family.status.connection_id.is_none());
    assert!(family.status.last_confirmed_at.is_none());
    assert!(process_alive(new_pid) == false || wait_until(Duration::from_secs(3), || !process_alive(new_pid)));
    assert!(wait_until(Duration::from_secs(3), || {
        ui.supervisor.active_hosted_processes() == Some(0)
    }));
    assert_eq!(hub.tickets().len(), 2);
    assert_eq!(read_jsonl(&starts_path).len(), 2);

    // 10.6 主人重新登录：同分区凭证复用、重新派生子进程上线
    let reentry = ui.sync(&hub, "owner").unwrap();
    assert!(ui.wait_state("online", Duration::from_secs(10)), "owner re-entry should come online");
    assert!(reentry.status.generation > family.status.generation);
    assert_eq!(read_jsonl(&starts_path).len(), 3);
    assert_eq!(hub.tickets().len(), 3);
    assert_eq!(ui.supervisor.status().install_id.as_deref(), Some(device.install_id.as_str()));
    assert_eq!(hub.device(&device.install_id).unwrap().phase, "active");

    // 10.7 中枢撤销：重启取票被拒 → 写撤销墓碑、终止 Worker、不自动重试
    hub.revoke_device(&device.install_id);
    let ticket_requests_before = hub.ticket_requests().len();
    ui.restart().unwrap();
    assert!(ui.wait_state("revoked", Duration::from_secs(10)), "revoked expected, got {:?}", ui.supervisor.status());
    assert_eq!(ui.supervisor.status().reason_code.as_deref(), Some("credential_revoked"));
    assert!(ui.supervisor.status().install_id.is_some());
    assert!(wait_until(Duration::from_secs(3), || {
        ui.supervisor.active_hosted_processes() == Some(0)
    }));
    thread::sleep(Duration::from_millis(600));
    assert_eq!(ui.supervisor.status().state, "revoked");
    assert_eq!(read_jsonl(&starts_path).len(), 4, "no automatic restart after revocation");
    assert_eq!(hub.tickets().len(), 3, "revoked device gets no ticket");
    assert_eq!(hub.ticket_requests().len(), ticket_requests_before + 1);
    let partition = WorkerStorage::new(dir.path().join("storage")).partition(HUB_BASE, OWNER_ID);
    let tombstone = partition.load_credential().unwrap().expect("revoked tombstone");
    assert!(tombstone.is_revoked());
    assert!(tombstone.credential.is_none());
    // 清理托管状态（不触发新的权限或配对）
    ui.supervisor.shutdown();
    assert_eq!(ui.supervisor.active_hosted_processes(), Some(0));
}

#[test]
fn supervisor_explicit_confirm_repairs_lost_credential_and_pairs_fresh_after_revoke() {
    let dir = TestDir::new("confirm-repair");
    let hub = Arc::new(FakeHub::new());
    let control = write_worker_control(dir.path(), CONNECTION_ID, 1, "register");
    let supervisor = test_supervisor(
        dir.path(),
        Arc::clone(&hub),
        fixed_launch(dir.path(), &control),
        PairingHooks::default(),
        SupervisorHooks::default(),
        None,
        None,
    );
    let mut ui = ShellUi::new(supervisor);
    ui.sync(&hub, "owner").unwrap();
    assert!(ui.wait_state("online", Duration::from_secs(10)));
    let device = hub.devices()[0].clone();
    let original_install = device.install_id.clone();
    let original_public_key = device.public_key.clone();
    let partition = WorkerStorage::new(dir.path().join("storage")).partition(HUB_BASE, OWNER_ID);
    let starts_path = dir.path().join("worker-state").join("starts.jsonl");
    assert_eq!(read_jsonl(&starts_path).len(), 1);
    assert_eq!(hub.tickets().len(), 1);

    // 10.8 本地凭证丢失：普通重启不得自动新配对，进入 needs_repair / credential_lost。
    fs::remove_file(partition.dir().join("credential.dpapi")).unwrap();
    ui.restart().unwrap();
    assert!(ui.wait_state("needs_repair", Duration::from_secs(6)), "expected needs_repair, got {:?}", ui.supervisor.status());
    assert_eq!(ui.supervisor.status().reason_code.as_deref(), Some("credential_lost"));
    assert_eq!(read_jsonl(&starts_path).len(), 1, "normal path must not auto-repair or spawn");
    assert_eq!(hub.tickets().len(), 1);
    assert!(hub.challenge_requests().len() == 1, "no new automatic initial pairing");
    assert_eq!(hub.devices().len(), 1);

    // 10.9 主人显式确认 → 原安装密钥 repair（同 installId，新版本凭证）→ 上线。
    write_worker_control(dir.path(), CONNECTION_ID, 2, "register");
    ui.confirm().unwrap();
    assert!(ui.wait_state("online", Duration::from_secs(10)), "repair should come online: {:?}", ui.supervisor.status());
    let repaired = hub.device(&original_install).expect("same device repaired");
    assert_eq!(repaired.revision, 2);
    assert_eq!(repaired.phase, "active");
    assert_eq!(repaired.public_key, original_public_key, "repair must keep original public key");
    let local = partition.load_credential().unwrap().unwrap();
    assert_eq!(local.install_id, original_install);
    assert_eq!(local.revision, 2);
    assert_eq!(local.credential.as_deref(), Some(repaired.credential.as_str()));
    assert_eq!(read_jsonl(&starts_path).len(), 2);
    assert_eq!(hub.tickets().len(), 2);
    assert_eq!(hub.verified_proofs(), 2);
    let intents: Vec<String> = hub
        .issue_requests()
        .iter()
        .filter_map(|r| r.body.as_ref().and_then(|b| b["intent"].as_str().map(str::to_string)))
        .collect();
    assert_eq!(intents, vec!["initial".to_string(), "repair".to_string()]);

    // 10.10 中枢撤销该设备并重启：取票 403 → revoked 墓碑，不自动重试。
    hub.revoke_device(&original_install);
    ui.restart().unwrap();
    assert!(ui.wait_state("revoked", Duration::from_secs(10)), "revoked expected: {:?}", ui.supervisor.status());
    assert_eq!(ui.supervisor.status().reason_code.as_deref(), Some("credential_revoked"));
    assert!(wait_until(Duration::from_secs(3), || {
        ui.supervisor.active_hosted_processes() == Some(0)
    }));
    let tombstone = partition.load_credential().unwrap().unwrap();
    assert!(tombstone.is_revoked());
    assert!(tombstone.credential.is_none());
    thread::sleep(Duration::from_millis(500));
    assert_eq!(read_jsonl(&starts_path).len(), 3);
    assert_eq!(hub.tickets().len(), 2);

    // 10.11 主人显式确认重新配对：撤销后清本机分区，以全新密钥和 Hub 新分配 installId 首次配对。
    write_worker_control(dir.path(), CONNECTION_ID, 1, "register");
    ui.confirm().unwrap();
    assert!(ui.wait_state("online", Duration::from_secs(10)), "fresh pairing should come online: {:?}", ui.supervisor.status());
    let devices = hub.devices();
    assert_eq!(devices.len(), 2);
    let old_device = hub.device(&original_install).expect("old revoked device");
    assert_eq!(old_device.phase, "revoked");
    let fresh = devices
        .iter()
        .find(|d| d.install_id != original_install)
        .expect("fresh device allocated");
    assert_eq!(fresh.phase, "active");
    assert_eq!(fresh.revision, 1);
    assert_ne!(fresh.public_key, original_public_key);
    let fresh_local = partition.load_credential().unwrap().unwrap();
    assert_eq!(fresh_local.install_id, fresh.install_id);
    assert_eq!(fresh_local.revision, 1);
    assert_eq!(fresh_local.credential.as_deref(), Some(fresh.credential.as_str()));
    assert_eq!(read_jsonl(&starts_path).len(), 4);
    assert_eq!(hub.tickets().len(), 3);
    assert_eq!(hub.verified_proofs(), 3);
    assert_eq!(ui.supervisor.status().install_id.as_deref(), Some(fresh.install_id.as_str()));
    ui.supervisor.shutdown();
}
